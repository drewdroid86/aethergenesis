import test from 'node:test';
import assert from 'node:assert/strict';

// ==========================================
// F31: a body dropped at rest (spawn mode 'drop') has h = 0, e = 1 and
// periapsis q = 0. The adaptive substepper used to size the shared substep
// to that periapsis (the 1e-4 AU softening length, ~5e-8 yr per substep),
// so the 2000-substep cap let each tick advance ~1e-4 yr instead of dt_yr:
// every other orbit in the system slowed by hundreds of times. A periapsis
// inside the star is an impact, so it must not set the system timestep.
// ==========================================

const posted: any[] = [];
(globalThis as any).self = {
    onmessage: null as any,
    postMessage: (msg: any) => { posted.push(msg); },
};

const worker = await import('../../src/simulation/nbodyWorker.ts');
const { buildSpawnBody } = await import('../../src/simulation/spawnBody.ts');

function dispatch(type: string, payload: any): void {
    (globalThis as any).self.onmessage({ data: { type, payload } });
}

function lastUpdateBuffer(): Float32Array {
    const found = [...posted].reverse().find((m) => m.type === 'UPDATE');
    assert.ok(found, 'expected at least one UPDATE message');
    return found.buffer as Float32Array;
}

const MU = 4 * Math.PI * Math.PI;

function earth(): any {
    return {
        id: 'earth', type: 'planet', mass_solar: 3e-6, radius_km: 6371,
        position_au: { x: 1, y: 0, z: 0 },
        velocity_au_yr: { x: 0, y: Math.sqrt(MU), z: 0 },
    };
}

/** Earth's orbital phase after `ticks` ticks, in years (one orbit = 1 yr). */
function earthPhaseYears(dt_yr: number, ticks: number, extra: any[]): number {
    posted.length = 0;
    dispatch('INIT', { bodies: [earth(), ...extra], centralMass_solar: 1.0, dt_yr, isRunning: false });
    const origWarn = console.warn;
    console.warn = () => {};
    try {
        for (let t = 0; t < ticks; t++) worker.physicsTickInner();
    } finally {
        console.warn = origWarn;
    }
    const buf = lastUpdateBuffer();
    let angle = Math.atan2(buf[1], buf[0]);
    if (angle < 0) angle += 2 * Math.PI;
    return angle / (2 * Math.PI);
}

for (const dt_yr of [0.05, 0.3]) {
    test(`F31-1: a body dropped at rest does not slow other orbits (dt_yr=${dt_yr})`, () => {
        const ticks = 3;
        const expected = (dt_yr * ticks) % 1;
        const dropped = buildSpawnBody({
            id: 'dropped', position_au: { x: 0, y: 3, z: 0 }, centralMass_solar: 1.0, mode: 'drop',
        });
        assert.deepEqual(dropped.velocity_au_yr, { x: 0, y: 0, z: 0 });

        const baseline = earthPhaseYears(dt_yr, ticks, []);
        const withDrop = earthPhaseYears(dt_yr, ticks, [dropped]);
        assert.ok(Math.abs(baseline - expected) < 0.01, `baseline Earth phase ${baseline} should be ~${expected}`);
        assert.ok(
            Math.abs(withDrop - baseline) < 0.005,
            `Earth must advance the same simulated time with a dropped body present: ` +
            `baseline ${baseline.toFixed(4)} yr, with drop ${withDrop.toFixed(4)} yr`
        );
    });
}

test('F31-2: a dropped body still falls toward the star and stays finite', () => {
    posted.length = 0;
    const dropped = buildSpawnBody({
        id: 'dropped', position_au: { x: 2, y: 0, z: 0 }, centralMass_solar: 1.0, mode: 'drop',
    });
    dispatch('INIT', { bodies: [dropped], centralMass_solar: 1.0, dt_yr: 0.05, isRunning: false });
    // Free-fall time from 2 AU is (π/2)·sqrt(r³/(2μ)) ≈ 0.50 yr; check mid-fall.
    for (let t = 0; t < 5; t++) worker.physicsTickInner();
    const buf = lastUpdateBuffer();
    for (let i = 0; i < 6; i++) assert.ok(Number.isFinite(buf[i]), `buffer[${i}] must stay finite`);
    const r = Math.hypot(buf[0], buf[1], buf[2]);
    assert.ok(r < 1.9 && r > 0, `dropped body must be falling inward, got r=${r}`);
    assert.ok(Math.abs(buf[1]) < 1e-6 && Math.abs(buf[2]) < 1e-6, 'radial drop must stay on its radial line');
});
