import { OrbitalBody } from './OrbitalMechanics';
import type { SimulationEventType } from './ActionLog';

// Web worker state
let bodies: OrbitalBody[] = [];
let centralMass_solar: number = 1.0;
let isRunning = false;
const centralSofteningSq = 1e-8; // minimal central softening (1e-4 AU) preserves close-in exoplanet gravity
const pairSofteningSq = 0.0001; // pairwise softening prevents close-approach slingshot tunneling
let dt_yr = 1.0 / 365.25; // fallback fixed step for deterministic unit tests
let engineDriven = false;
let simTime_yr = 0;
let tickTimeout: any = null;
let dtAccumulator = 0;
let generation = 0;
// Seq of the last roster-changing message handled (INIT / ADD_BODY /
// RESET_BODIES), echoed on every ROSTER so the main thread knows when its
// view of the roster has caught up (Codex P2 on #283).
let lastRosterSeq = 0;
// AESTHETIC: scene-scale interaction boundaries supplied by the stellar renderer.
// Capture is deliberately enlarged to the visible shadow; this is not a GR solver.
let blastRadius_au = 0;
let captureRadius_au = 0;

function retireDestroyedBodies(): void {
    if (blastRadius_au <= 0 && captureRadius_au <= 0) return;
    const survivors: OrbitalBody[] = [];
    for (const body of bodies) {
        const r = Math.hypot(body.position_au.x, body.position_au.y, body.position_au.z);
        const captured = captureRadius_au > 0 && r <= captureRadius_au;
        if (captured || (blastRadius_au > 0 && r <= blastRadius_au)) {
            emitSimEvent(captured ? 'ACCRETION' : 'DESTRUCTION', {
                actorId: body.id, targetIds: [body.id], masses: [body.mass_solar],
                positions: [{ ...body.position_au }],
                note: captured ? 'Captured at the visible black-hole boundary' : 'Struck by the supernova shock front',
            });
        } else survivors.push(body);
    }
    if (survivors.length !== bodies.length) {
        bodies = survivors;
        accelsValid = false;
        recomputeTMin();
        emitRoster();
    }
}

// ─── Stable-id roster (Phase B) ─────────────────────────────────────────────
// Every body carries a stable string id from creation. Bodies that arrive
// without one (legacy callers) get a worker-side monotonic `spawned_N` id —
// deterministic: the counter resets on INIT/RESET_BODIES, so replaying the
// same message sequence yields the same ids. No Math.random (determinism pass).
let nextWorkerId = 1;
const knownIds = new Set<string>();

function claimId(id: string): void {
    knownIds.add(id);
}

function ensureStableIds(list: OrbitalBody[]): void {
    knownIds.clear();
    nextWorkerId = 1;
    for (const b of list) {
        if (typeof b.id === 'string' && b.id.length > 0 && !knownIds.has(b.id)) {
            claimId(b.id);
            continue;
        }
        let candidate: string;
        do {
            candidate = `spawned_${nextWorkerId++}`;
        } while (knownIds.has(candidate));
        b.id = candidate;
        claimId(candidate);
    }
}

function assignStableId(body: OrbitalBody): void {
    if (typeof body.id === 'string' && body.id.length > 0 && !knownIds.has(body.id)) {
        claimId(body.id);
        return;
    }
    let candidate: string;
    do {
        candidate = `spawned_${nextWorkerId++}`;
    } while (knownIds.has(candidate));
    body.id = candidate;
    claimId(candidate);
}

export interface RosterEntry {
    id: string;
    type: string;
    catalogId?: string;
}

/**
 * Announce the stable roster (id + type per body, worker order) to the main
 * thread. Emitted on every roster change (INIT / ADD_BODY / RESET_BODIES) and
 * on any future remove/merge — the renderer resolves UPDATE buffer rows
 * through this, never by bare array index. Designed for retire+introduce:
 * a future MERGE retires ids here and introduces the merged body's id.
 */
function emitRoster(): void {
    const roster: RosterEntry[] = bodies.map((b) => ({ id: b.id, type: b.type, ...(b.catalogId ? { catalogId: b.catalogId } : {}) }));
    (self as any).postMessage({ type: 'ROSTER', bodies: roster, generation, seq: lastRosterSeq });
}

// ─── Worker→main physics events (Phase A) ───────────────────────────────────
// SIM_EVENT is a dedicated postMessage channel OUTSIDE the per-frame UPDATE
// stream, so physics events are never dropped or reordered relative to each
// other (postMessage preserves FIFO order per sender). The main-thread hook
// feeds them into the action log.
let workerEventSeq = 1;
let tickCounter = 0;
const collisionCooldown = new Map<string, number>(); // pairKey -> tick of last report
const COLLISION_COOLDOWN_TICKS = 600; // ~10 s of ticks: bounds event rate without dropping first contact
const AU_KM = 1.495978707e8;

function emitSimEvent(
    type: SimulationEventType,
    fields: {
        actorId?: string;
        targetIds?: string[];
        masses?: number[];
        positions?: { x: number; y: number; z: number }[];
        note?: string;
    }
): void {
    (self as any).postMessage({
        type: 'SIM_EVENT', generation,
        event: { type, seq: workerEventSeq++, wallTimestamp: Date.now(), cosmicAge: 0, ...fields },
    });
}

function resetEventState(): void {
    workerEventSeq = 1;
    tickCounter = 0;
    collisionCooldown.clear();
}

/**
 * Close-approach detector. Emits COLLISION (event only — no merge physics,
 * which is a later build) when two bodies come within the sum of their
 * physical radii. Per-pair cooldown keeps a resting contact from spamming;
 * first contact is always reported. Reads positions only — the NaN guards
 * below are untouched.
 */
function detectCollisions(): void {
    tickCounter++;
    const n = bodies.length;
    for (let i = 0; i < n; i++) {
        const a = bodies[i];
        if (!isFiniteVec3(a.position_au)) continue;
        for (let j = i + 1; j < n; j++) {
            const b = bodies[j];
            if (!isFiniteVec3(b.position_au)) continue;
            const dx = b.position_au.x - a.position_au.x;
            const dy = b.position_au.y - a.position_au.y;
            const dz = b.position_au.z - a.position_au.z;
            if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) continue;
            const ra_km = Number.isFinite(a.radius_km) && (a.radius_km as number) > 0
                ? (a.radius_km as number) : 6371;
            const rb_km = Number.isFinite(b.radius_km) && (b.radius_km as number) > 0
                ? (b.radius_km as number) : 6371;
            const thresh_au = Math.max((ra_km + rb_km) / AU_KM, 1e-4);
            const distSq = dx * dx + dy * dy + dz * dz;
            if (!(distSq <= thresh_au * thresh_au)) continue;
            const key = a.id < b.id ? `${a.id}|${b.id}` : `${b.id}|${a.id}`;
            const last = collisionCooldown.get(key);
            if (last !== undefined && tickCounter - last < COLLISION_COOLDOWN_TICKS) continue;
            collisionCooldown.set(key, tickCounter);
            // Bound the map: prune cooled-down pairs once it grows large.
            if (collisionCooldown.size > 4096) {
                for (const [k, t] of collisionCooldown) {
                    if (tickCounter - t >= COLLISION_COOLDOWN_TICKS) collisionCooldown.delete(k);
                }
            }
            emitSimEvent('COLLISION', {
                actorId: a.id,
                targetIds: [a.id, b.id],
                masses: [a.mass_solar, b.mass_solar],
                positions: [
                    { x: a.position_au.x, y: a.position_au.y, z: a.position_au.z },
                    { x: b.position_au.x, y: b.position_au.y, z: b.position_au.z },
                ],
                note: `close approach ${Math.sqrt(distSq).toExponential(2)} AU`,
            });
        }
    }
}

// BOLT: Persistent buffers for zero-allocation (float64 avoids 32-bit truncation across substeps)
let accelBuffer = new Float64Array(0);
let accelsValid = false;

// Double buffering with per-tick reallocation for thread transfers (one-way
// transfer detaches the buffer; true zero-alloc would require SharedArrayBuffer or return-transfer)
let bufferA = new Float32Array(0);
let bufferB = new Float32Array(0);
let useA = true;

const G_mu = 4.0 * Math.PI * Math.PI;

// PH2 fix: validate inbound bodies — a malformed payload (NaN/Infinity fields)
// would poison the integration and freeze the worker's tick loop.
function isFiniteVec3(v: any): boolean {
    return !!v && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}

function isValidBody(body: any): body is OrbitalBody {
    // Only physics-relevant fields are required: mass, position, velocity.
    // id / radius_km are render metadata unused by the integrator, so a body
    // missing them is still integrable and must not be rejected.
    return !!body
        && (body.id === undefined || typeof body.id === 'string')
        && Number.isFinite(body.mass_solar) && body.mass_solar >= 0
        && (body.radius_km === undefined || Number.isFinite(body.radius_km))
        && isFiniteVec3(body.position_au)
        && isFiniteVec3(body.velocity_au_yr);
}

self.onmessage = (e) => {
    const { type, payload } = e.data;
    if (type === 'INIT') {
        generation = payload.generation ?? 0;
        if (typeof payload.seq === 'number') lastRosterSeq = payload.seq;
        blastRadius_au = captureRadius_au = 0;
        // Validate inbound bodies — same poison guard as ADD_BODY (a single
        // NaN field used to freeze the integration loop forever).
        const inbound = Array.isArray(payload.bodies) ? payload.bodies : [];
        const rejectedInit = inbound.filter((b: any) => !isValidBody(b)).length;
        if (rejectedInit > 0) {
            console.warn(`[nbody] INIT rejected ${rejectedInit} malformed bodie(s)`);
        }
        bodies = inbound.filter(isValidBody);
        ensureStableIds(bodies);
        if (typeof payload.centralMass_solar === 'number' && Number.isFinite(payload.centralMass_solar) && payload.centralMass_solar > 0) {
            centralMass_solar = payload.centralMass_solar;
        } else {
            centralMass_solar = 1.0;
        }
        if (payload.clock === 'engine') {
            engineDriven = true;
        } else {
            engineDriven = false;
            if (Number.isFinite(payload.dt_yr) && payload.dt_yr > 0) {
                dt_yr = payload.dt_yr;
            } else {
                dt_yr = 1.0 / 365.25;
            }
        }
        simTime_yr = 0;
        recomputeTMin();
        resetEventState();
        emitRoster();
        accelsValid = false; // BOLT: Reset cache on re-init
        dtAccumulator = 0;
        emitBuffer();
        const shouldRun = payload.isRunning !== undefined ? payload.isRunning : true;
        isRunning = shouldRun;
        if (isRunning && !tickTimeout) {
            physicsTick();
        } else if (!isRunning && tickTimeout) {
            clearTimeout(tickTimeout);
            tickTimeout = null;
        }
    } else if (type === 'UPDATE_DESTRUCTION') {
        if (payload.generation !== generation) return;
        const blast = payload.blastRadius_au;
        const capture = payload.captureRadius_au;
        if (!Number.isFinite(blast) || blast < 0 || !Number.isFinite(capture) || capture < 0) return;
        blastRadius_au = blast;
        captureRadius_au = capture;
        retireDestroyedBodies();
        emitBuffer();
    } else if (type === 'ADD_BODY') {
        if (typeof payload?.seq === 'number') lastRosterSeq = payload.seq;
        // PH2 fix: reject malformed bodies instead of letting them poison the
        // integration (a single NaN field used to freeze the loop forever).
        if (isValidBody(payload.body)) {
            assignStableId(payload.body);
            bodies.push(payload.body);
            recomputeTMin();
            emitRoster();
            accelsValid = false; // BOLT: Invalidate cache when body added
            emitBuffer();
        } else {
            console.warn('[nbody] ADD_BODY rejected: malformed body payload', payload.body);
            // Still ack the seq so the main thread does not wait forever.
            emitRoster();
        }
    } else if (type === 'SET_RUNNING') {
        const nextRunning = payload.isRunning !== undefined ? payload.isRunning : payload.running;
        isRunning = Boolean(nextRunning);
        // In engine mode, time already sent by ADVANCE is also counted in the
        // engine's dynamicsTimeYears, so keep it for the next tick after resume
        // instead of dropping it (Codex P2 on #285). The wall-clock fallback
        // has nothing pending between ticks, so clearing it there is safe.
        if (!isRunning && tickTimeout) {
            clearTimeout(tickTimeout);
            tickTimeout = null;
            if (!engineDriven) dtAccumulator = 0;
        } else if (!isRunning) {
            if (!engineDriven) dtAccumulator = 0;
        } else if (isRunning && !tickTimeout) {
            physicsTick();
        }
    } else if (type === 'ADVANCE') {
        const dt = payload?.dt_yr;
        if (engineDriven && typeof dt === 'number' && Number.isFinite(dt) && dt > 0) {
            dtAccumulator += dt;
        }
    } else if (type === 'UPDATE_CENTRAL_MASS') {
        const nextMass = payload?.centralMass_solar ?? e.data?.centralMass_solar;
        const rescaleVelocities = payload?.rescaleVelocities !== false;
        if (typeof nextMass === 'number' && Number.isFinite(nextMass) && nextMass > 0) {
            if (rescaleVelocities && centralMass_solar > 0 && Number.isFinite(centralMass_solar)) {
                const vScale = Math.sqrt(nextMass / centralMass_solar);
                for (let i = 0; i < bodies.length; i++) {
                    const b = bodies[i];
                    b.velocity_au_yr.x *= vScale;
                    b.velocity_au_yr.y *= vScale;
                    b.velocity_au_yr.z *= vScale;
                }
            }
            centralMass_solar = nextMass;
            recomputeTMin();
            accelsValid = false;
            emitBuffer();
        }
    } else if (type === 'RESET_BODIES') {
        generation = payload.generation ?? generation;
        if (typeof payload.seq === 'number') lastRosterSeq = payload.seq;
        blastRadius_au = captureRadius_au = 0;
        const inboundReset = Array.isArray(payload.bodies) ? payload.bodies : [];
        const rejectedReset = inboundReset.filter((b: any) => !isValidBody(b)).length;
        if (rejectedReset > 0) {
            console.warn(`[nbody] RESET_BODIES rejected ${rejectedReset} malformed bodie(s)`);
        }
        bodies = inboundReset.filter(isValidBody);
        ensureStableIds(bodies);
        if (typeof payload.centralMass_solar === 'number' && Number.isFinite(payload.centralMass_solar) && payload.centralMass_solar > 0) {
            centralMass_solar = payload.centralMass_solar;
        }
        recomputeTMin();
        resetEventState();
        emitRoster();
        accelsValid = false;
        dtAccumulator = 0;
        emitBuffer();
    }
};

/**
 * BOLT: Optimized zero-allocation acceleration calculation
 * Writes directly into targetBuffer to avoid object creation.
 */
function calculateAccelerations(targetBuffer: Float64Array): void {
    const n = bodies.length;
    targetBuffer.fill(0, 0, n * 3);

    // Central star gravity
    for (let i = 0; i < n; i++) {
        const b = bodies[i];
        const px = b.position_au.x;
        const py = b.position_au.y;
        const pz = b.position_au.z;

        if (!Number.isFinite(px) || !Number.isFinite(py) || !Number.isFinite(pz)) continue;

        const rSoftSq = px * px + py * py + pz * pz + centralSofteningSq;
        const r = Math.sqrt(rSoftSq);
        const r3 = r * rSoftSq;
        if (r3 < 1e-12 || !Number.isFinite(r3)) continue;

        // aMag = -G * M / r^3. Use r * rSoftSq to save one multiplication.
        const aMag = -(G_mu * centralMass_solar) / r3;
        if (!Number.isFinite(aMag)) continue;

        targetBuffer[i * 3 + 0] += aMag * px;
        targetBuffer[i * 3 + 1] += aMag * py;
        targetBuffer[i * 3 + 2] += aMag * pz;
    }

    // N-Body gravity
    for (let i = 0; i < n; i++) {
        const bi = bodies[i];
        const pix = bi.position_au.x;
        const piy = bi.position_au.y;
        const piz = bi.position_au.z;
        const mi = bi.mass_solar;

        for (let j = i + 1; j < n; j++) {
            const bj = bodies[j];
            const dx = bj.position_au.x - pix;
            const dy = bj.position_au.y - piy;
            const dz = bj.position_au.z - piz;

            if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) continue;
            
            const distSoftSq = dx*dx + dy*dy + dz*dz + pairSofteningSq;
            const dist = Math.sqrt(distSoftSq);
            const dist3 = dist * distSoftSq;

            if (dist3 < 1e-12 || !Number.isFinite(dist3)) continue;

            // Acceleration on i due to j: a_i = G * m_j * dir / dist^3
            const aMag_i = (G_mu * bj.mass_solar) / dist3;
            // Acceleration on j due to i: a_j = -G * m_i * dir / dist^3
            const aMag_j = (G_mu * mi) / dist3;

            if (!Number.isFinite(aMag_i) || !Number.isFinite(aMag_j)) continue;

            targetBuffer[i * 3 + 0] += aMag_i * dx;
            targetBuffer[i * 3 + 1] += aMag_i * dy;
            targetBuffer[i * 3 + 2] += aMag_i * dz;

            targetBuffer[j * 3 + 0] -= aMag_j * dx;
            targetBuffer[j * 3 + 1] -= aMag_j * dy;
            targetBuffer[j * 3 + 2] -= aMag_j * dz;
        }
    }
}

const MAX_PHYSICS_DT = 0.002; // Max physics timestep in years (~17.5 hrs) to maintain Verlet stability
// FIX-06: the substep budget must also resolve the innermost orbit (see
// tMin_yr): a close-in planet (e.g. 0.05 AU, T ~ 0.011 yr) advances ~T/5.6 per
// fixed 0.002-yr step and goes unstable — strobing/teleporting. 2000 steps ×
// O(n²) over a handful of bodies is still far below the 16 ms tick budget,
// and the hard cap below keeps a pathological system from freezing the loop.
const MAX_SUBSTEPS = 2000;      // Hard cap on substeps per tick (freeze protection)
// PH1: diagnostic for time dropped by the accumulator cap (stall protection).
// Steady-state drops should now be zero; any drop is logged, not silent.
let discardedTime_yr = 0;
let lastDiscardWarn_yr = 0;

// FIX-06: smallest orbital timescale (yr) among ALL bodies in the worker
// (planets, comets, asteroids, stars, black holes), derived from osculating
// periapsis q = a * (1 - e) (bounded by softening and current radius r) so
// close-in non-planet bodies and high-eccentricity comets resolve perihelion
// passages instead of falling back to MAX_PHYSICS_DT.
let tMin_yr = Number.POSITIVE_INFINITY;
let lastSubstepCapWarn_ms = 0;
// Periapsis below ~1 R☉ (0.00465 AU) means the body plunges into the central
// star. Such orbits are not resolved at q; see recomputeTMin.
const PLUNGE_PERIAPSIS_AU = 0.00465;
// Characteristic radius for a plunging body's substep (matches the minimum
// tap-spawn radius, MIN_SPAWN_RADIUS_AU in spawnBody.ts).
const PLUNGE_RESOLUTION_AU = 0.05;

function computeCurrentTMin(): number {
    const mu = G_mu * centralMass_solar;
    if (!(mu > 0) || !Number.isFinite(mu)) {
        return Number.POSITIVE_INFINITY;
    }
    const rSoft = Math.sqrt(centralSofteningSq);
    let tMin = Number.POSITIVE_INFINITY;
    for (const b of bodies) {
        const px = b.position_au.x;
        const py = b.position_au.y;
        const pz = b.position_au.z;
        const rSq = px * px + py * py + pz * pz;
        if (!(rSq > 0) || !Number.isFinite(rSq)) continue;
        const r = Math.sqrt(rSq);
        const vx = b.velocity_au_yr.x;
        const vy = b.velocity_au_yr.y;
        const vz = b.velocity_au_yr.z;
        const vSq = vx * vx + vy * vy + vz * vz;
        if (!Number.isFinite(vSq)) continue;
        const invA = 2.0 / r - vSq / mu; // vis-viva: 1/a
        let rChar: number;
        if (invA > 0) {
            const a = 1.0 / invA;
            const hx = py * vz - pz * vy;
            const hy = pz * vx - px * vz;
            const hz = px * vy - py * vx;
            const hSq = hx * hx + hy * hy + hz * hz;
            const eSq = Math.max(0, 1.0 - (hSq * invA) / mu);
            const e = Math.min(1.0, Math.sqrt(eSq));
            const q = a * (1.0 - e);
            if (q < PLUNGE_PERIAPSIS_AU) {
                // A periapsis inside the star (e.g. a body dropped at rest:
                // h = 0, e = 1, q = 0) is an impact, not an orbit. Resolving
                // it would size the shared substep to the softening length
                // (~1e-6 yr) and the substep cap would then slow every orbit
                // in the system by hundreds of times. Resolve the infall at
                // its current radius floored at PLUNGE_RESOLUTION_AU.
                rChar = Math.max(PLUNGE_RESOLUTION_AU, r);
            } else {
                rChar = Math.min(r, q);
            }
        } else {
            // Unbound/parabolic/hyperbolic: resolve instantaneous close flyby
            rChar = Math.max(rSoft, r);
        }
        const T = 2.0 * Math.PI * Math.sqrt((rChar * rChar * rChar) / mu);
        if (Number.isFinite(T) && T < tMin) tMin = T;
    }
    return tMin;
}

function recomputeTMin(): void {
    tMin_yr = computeCurrentTMin();
}

/**
 * Perform a single Velocity-Verlet integration step of size subDt
 */
function integrate(subDt: number): void {
    const n = bodies.length;
    if (accelBuffer.length !== n * 3) {
        accelBuffer = new Float64Array(n * 3);
        accelsValid = false;
    }
    const dt_half = subDt * 0.5;

    // 1. If we don't have valid accelerations from last step/tick, calculate them now
    if (!accelsValid) {
        calculateAccelerations(accelBuffer);
        accelsValid = true;
    }

    // 2. First half-step: v(t + dt/2) = v(t) + a(t) * dt/2
    //    And full-step position: r(t + dt) = r(t) + v(t + dt/2) * dt
    for (let i = 0; i < n; i++) {
        const b = bodies[i];

        // NaN guard: reset if calculation exploded (all components —
        // a poisoned y/z used to slip through the x-only check and re-poison
        // the accelerations on the next substep).
        if (!isFiniteVec3(b.position_au) || !isFiniteVec3(b.velocity_au_yr)) {
            const safeMass = Number.isFinite(centralMass_solar) && centralMass_solar > 0 ? centralMass_solar : 1.0;
            const r0 = (i + 1) * 2.0;
            b.position_au.x = r0;
            b.position_au.y = 0.0;
            b.position_au.z = 0.0;
            b.velocity_au_yr.x = 0.0;
            b.velocity_au_yr.y = (2.0 * Math.PI * Math.sqrt(safeMass)) / Math.sqrt(r0);
            b.velocity_au_yr.z = 0.0;
            accelsValid = false;
            continue;
        }

        const ax = accelBuffer[i * 3 + 0];
        const ay = accelBuffer[i * 3 + 1];
        const az = accelBuffer[i * 3 + 2];

        b.velocity_au_yr.x += ax * dt_half;
        b.velocity_au_yr.y += ay * dt_half;
        b.velocity_au_yr.z += az * dt_half;

        const oldX = b.position_au.x, oldY = b.position_au.y, oldZ = b.position_au.z;
        const dx = b.velocity_au_yr.x * subDt, dy = b.velocity_au_yr.y * subDt, dz = b.velocity_au_yr.z * subDt;
        b.position_au.x += dx;
        b.position_au.y += dy;
        b.position_au.z += dz;
        if (captureRadius_au > 0) {
            // Swept segment check prevents fast plunges tunnelling through the shadow.
            const lengthSq = dx * dx + dy * dy + dz * dz;
            const u = lengthSq > 0 ? Math.max(0, Math.min(1, -(oldX * dx + oldY * dy + oldZ * dz) / lengthSq)) : 0;
            const nearX = oldX + dx * u, nearY = oldY + dy * u, nearZ = oldZ + dz * u;
            if (nearX * nearX + nearY * nearY + nearZ * nearZ <= captureRadius_au * captureRadius_au) {
                b.position_au.x = nearX; b.position_au.y = nearY; b.position_au.z = nearZ;
            }
        }

        // Clamp maximum distance to 1000 AU to prevent infinity propagation
        const distSq = b.position_au.x * b.position_au.x + b.position_au.y * b.position_au.y + b.position_au.z * b.position_au.z;
        if (distSq > 1000000.0) { // 1000 AU squared
            const dist = Math.sqrt(distSq);
            console.warn(`[nbody] Position clamp triggered: body index ${i} at ${dist.toFixed(1)} AU, clamped to 1000 AU`);
            const scale = Math.sqrt(1000000.0 / distSq);
            b.position_au.x *= scale;
            b.position_au.y *= scale;
            b.position_au.z *= scale;
            b.velocity_au_yr.x *= 0.1;
            b.velocity_au_yr.y *= 0.1;
            b.velocity_au_yr.z *= 0.1;
            accelsValid = false;
        }
    }

    // 3. Recalculate accelerations at new positions: a(t + dt)
    calculateAccelerations(accelBuffer);
    accelsValid = true;

    // 4. Second half-step: v(t + dt) = v(t + dt/2) + a(t + dt) * dt/2
    for (let i = 0; i < n; i++) {
        const b = bodies[i];

        const ax = accelBuffer[i * 3 + 0];
        const ay = accelBuffer[i * 3 + 1];
        const az = accelBuffer[i * 3 + 2];

        if (Number.isFinite(ax)) b.velocity_au_yr.x += ax * dt_half;
        if (Number.isFinite(ay)) b.velocity_au_yr.y += ay * dt_half;
        if (Number.isFinite(az)) b.velocity_au_yr.z += az * dt_half;
    }
}

export function physicsTick() {
    if (!isRunning) {
        tickTimeout = null;
        return;
    }

    // PH2 fix: an uncaught exception here used to abort the setTimeout chain
    // forever, silently freezing every planet with no user-visible error.
    // Log it and always reschedule.
    try {
        physicsTickInner();
    } catch (err) {
        console.error('[nbody] physicsTick failed; rescheduling tick loop:', err);
    }

    // Schedule next tick (60Hz targeting)
    tickTimeout = setTimeout(physicsTick, 16);
}

export function physicsTickInner() {
    const n = bodies.length;
    if (accelBuffer.length !== n * 3) {
        accelBuffer = new Float64Array(n * 3);
        accelsValid = false;
    }

    // Accumulate requested timestep and consume in fixed MAX_PHYSICS_DT chunks.
    // Cap accumulator at 5x max batch size to prevent unbounded accumulation on
    // long tab stalls. PH1: drops are now logged instead of silent.
    if (!engineDriven) dtAccumulator += dt_yr;
    const accumulatorCap = MAX_PHYSICS_DT * MAX_SUBSTEPS * 5;
    if (dtAccumulator > accumulatorCap) {
        discardedTime_yr += dtAccumulator - accumulatorCap;
        // Throttle the warning: at most one per simulated year of dropped time.
        if (discardedTime_yr - lastDiscardWarn_yr >= 1.0) {
            console.warn(`[nbody] accumulator cap discarded ${(dtAccumulator - accumulatorCap).toFixed(3)} yr ` +
                `(total ${discardedTime_yr.toFixed(2)} yr) — tab stall or dt_yr exceeds the substep budget`);
            lastDiscardWarn_yr = discardedTime_yr;
        }
        dtAccumulator = accumulatorCap;
    }

    // FIX-06 + P1-10: refresh tMin_yr with a hysteresis band so steady bound
    // orbits keep a constant Velocity-Verlet substep (preserving symplecticity
    // and zero secular drift), while scattered close perihelia and plunging
    // hyperbolic flybys dynamically tighten subDt as their timescale drops.
    if (bodies.length > 0) {
        const liveTMin = computeCurrentTMin();
        if (!Number.isFinite(tMin_yr) || liveTMin < tMin_yr * 0.75 || liveTMin > tMin_yr * 1.5) {
            tMin_yr = liveTMin;
        }
    }

    // FIX-06: adaptive substep — at most 1/20th of the innermost planet period
    // (substep count = ceil(dt_yr / (T_min/20))), never above the Verlet
    // stability cap. The total simulated time per tick is unchanged: the
    // accumulator still consumes the full dt_yr, only the resolution changes.
    let subDt = MAX_PHYSICS_DT;
    if (Number.isFinite(tMin_yr) && tMin_yr > 0) {
        subDt = Math.min(MAX_PHYSICS_DT, tMin_yr / 20);
    }
    if (!(subDt > 0)) subDt = MAX_PHYSICS_DT;

    let steps = 0;
    let advanced = false;
    while (dtAccumulator >= subDt && steps < MAX_SUBSTEPS) {
        integrate(subDt);
        simTime_yr += subDt;
        if (captureRadius_au > 0 || blastRadius_au > 0) retireDestroyedBodies();
        dtAccumulator -= subDt;
        steps++;
        advanced = true;
    }

    // If accumulator has a non-zero residual smaller than subDt and no full step ran,
    // execute a single micro-step for low-framerate responsiveness when dt_yr < subDt
    if (steps === 0 && dtAccumulator > 0) {
        integrate(dtAccumulator);
        simTime_yr += dtAccumulator;
        if (captureRadius_au > 0 || blastRadius_au > 0) retireDestroyedBodies();
        dtAccumulator = 0;
        advanced = true;
    }

    // FIX-06: substep-cap guard — a pathological innermost orbit needing more
    // than MAX_SUBSTEPS gets slight undersampling instead of freezing the tick
    // loop (the residual drains through later ticks or the accumulator cap
    // above). Throttled log, not per-tick spam.
    if (steps >= MAX_SUBSTEPS && dtAccumulator >= subDt) {
        const now_ms = Date.now();
        if (now_ms - lastSubstepCapWarn_ms >= 5000) {
            lastSubstepCapWarn_ms = now_ms;
            console.warn(`[nbody] substep cap hit: ${steps} steps of ${subDt.toExponential(2)} yr ` +
                `could not consume the full tick (tMin_yr=${tMin_yr.toExponential(2)} yr) — ` +
                `undersampling this system until its innermost orbit widens`);
        }
    }

    // Close-approach physics events (COLLISION) ride the dedicated SIM_EVENT
    // channel — never the UPDATE buffer. Event-only: no merge physics here.
    // Gate on actual integration advancement so idle engine-mode ticks (e.g.
    // backgrounded tab with no ADVANCE) do not tick down cooldowns or emit
    // duplicate COLLISION entries while frozen.
    if (advanced) {
        detectCollisions();
    }

    emitBuffer();
}

function emitBuffer(): void {
    const n = bodies.length;
    // Pack state for rendering main thread
    const size = n * 7;
    if (bufferA.length !== size) {
        bufferA = new Float32Array(size);
        bufferB = new Float32Array(size);
    }
    const buffer = useA ? bufferA : bufferB;
    for (let i = 0; i < n; i++) {
        const b = bodies[i];
        const offset = i * 7;
        buffer[offset + 0] = b.position_au.x;
        buffer[offset + 1] = b.position_au.y;
        buffer[offset + 2] = b.position_au.z;
        buffer[offset + 3] = b.velocity_au_yr.x;
        buffer[offset + 4] = b.velocity_au_yr.y;
        buffer[offset + 5] = b.velocity_au_yr.z;
        // TODO(spawn-phase): the type slot is binary (planet ? 0 : 1) — a
        // spawned STAR or BLACK HOLE participates in worker gravity today but
        // has no rich renderer hookup (HeroStarSystem / RemnantPhase bridging
        // lands in a later build — do not half-build it here).
        buffer[offset + 6] = b.type === 'planet' ? 0 : 1;
    }

    // Pass buffer via transferable interface (one-way transfer detaches the buffer,
    // requiring per-tick reallocation below; true zero-alloc would require SharedArrayBuffer or return-transfer)
    (self as any).postMessage({ type: 'UPDATE', buffer, generation, sim_time_yr: simTime_yr }, [buffer.buffer]);

    // Reallocate the transferred buffer since it was detached/neutered
    if (useA) {
        bufferA = new Float32Array(size);
    } else {
        bufferB = new Float32Array(size);
    }
    useA = !useA;
}
