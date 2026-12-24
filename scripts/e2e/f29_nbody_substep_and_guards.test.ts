import test from 'node:test';
import assert from 'node:assert/strict';

const posted: any[] = [];
(globalThis as any).self = {
    onmessage: null as any,
    postMessage: (msg: any) => { posted.push(msg); },
};

const worker = await import('../../src/simulation/nbodyWorker.ts');

function dispatch(type: string, payload: any): void {
    (globalThis as any).self.onmessage({ data: { type, payload } });
}

function lastUpdateBuffer(): Float32Array {
    const found = [...posted].reverse().find((m) => m.type === 'UPDATE');
    assert.ok(found, 'expected at least one UPDATE message');
    return found.buffer as Float32Array;
}

test('F29-1: RESET_BODIES ignores non-finite centralMass_solar instead of poisoning gravity', () => {
    posted.length = 0;
    const mu1 = 4 * Math.PI * Math.PI * 1.0;
    const earth = {
        id: 'earth',
        type: 'planet',
        mass_solar: 3e-6,
        radius_km: 6371,
        position_au: { x: 1.0, y: 0, z: 0 },
        velocity_au_yr: { x: 0, y: Math.sqrt(mu1), z: 0 },
    };
    dispatch('INIT', { bodies: [], centralMass_solar: 1.0, dt_yr: 0.05, isRunning: false });
    dispatch('RESET_BODIES', { bodies: [earth], centralMass_solar: Infinity });
    worker.physicsTickInner();

    const buf = lastUpdateBuffer();
    for (let i = 0; i < buf.length; i++) {
        assert.ok(Number.isFinite(buf[i]), `buffer[${i}] must remain finite when RESET_BODIES passes Infinity mass`);
    }
    const r = Math.hypot(buf[0], buf[1], buf[2]);
    assert.ok(r > 0.98 && r < 1.02, `body must remain near 1 AU under preserved 1 M_sun mass, got r=${r}`);
});

test('F29-2: adaptive substepper resolves close-in comets and high-eccentricity perihelia', () => {
    posted.length = 0;
    const mu = 4 * Math.PI * Math.PI * 1.0;
    const closeComet = {
        id: 'close_comet',
        type: 'comet',
        mass_solar: 1e-12,
        radius_km: 5,
        position_au: { x: 0.05, y: 0, z: 0 },
        velocity_au_yr: { x: 0, y: Math.sqrt(mu / 0.05), z: 0 },
    };
    // Eccentric comet starting at aphelion r_a = 1.95 AU with perihelion q = 0.05 AU (a = 1.0 AU, e = 0.95)
    const q = 0.05;
    const a = 1.0;
    const rAphelion = 2 * a - q;
    const vAphelion = Math.sqrt(mu * (2 / rAphelion - 1 / a));
    const eccentricComet = {
        id: 'ecc_comet',
        type: 'comet',
        mass_solar: 1e-12,
        radius_km: 5,
        position_au: { x: rAphelion, y: 0, z: 0 },
        velocity_au_yr: { x: 0, y: vAphelion, z: 0 },
    };

    dispatch('INIT', { bodies: [closeComet], centralMass_solar: 1.0, dt_yr: 0.3, isRunning: false });
    for (let t = 0; t < 20; t++) worker.physicsTickInner();
    const closeBuf = lastUpdateBuffer();
    const rClose = Math.hypot(closeBuf[0], closeBuf[1], closeBuf[2]);
    assert.ok(Number.isFinite(rClose) && rClose > 0.03 && rClose < 0.08, `close 0.05 AU comet must stay bound, got r=${rClose}`);

    dispatch('RESET_BODIES', { bodies: [eccentricComet], centralMass_solar: 1.0 });
    // Integrate past a full 1.0 yr orbit (through q = 0.05 AU perihelion passage)
    for (let t = 0; t < 5; t++) worker.physicsTickInner();
    const eccBuf = lastUpdateBuffer();
    for (let i = 0; i < eccBuf.length; i++) {
        assert.ok(Number.isFinite(eccBuf[i]), `eccentric comet buffer[${i}] must stay finite through perihelion`);
    }
    const rEcc = Math.hypot(eccBuf[0], eccBuf[1], eccBuf[2]);
    const vEccSq = eccBuf[3] * eccBuf[3] + eccBuf[4] * eccBuf[4] + eccBuf[5] * eccBuf[5];
    const specificEnergy = 0.5 * vEccSq - mu / rEcc;
    assert.ok(specificEnergy < 0, `eccentric comet must remain gravitationally bound (E < 0), got E=${specificEnergy}`);
});

test('F29-3: NaN recovery velocity scales with sqrt(centralMass_solar)', () => {
    posted.length = 0;
    const lowMass = 0.089; // TRAPPIST-1 M_sun
    const target = {
        id: 'recover_me',
        type: 'planet',
        mass_solar: 3e-6,
        radius_km: 6371,
        position_au: { x: 2.0, y: 0, z: 0 },
        velocity_au_yr: { x: 0, y: 1.0, z: 0 },
    };
    dispatch('INIT', { bodies: [], centralMass_solar: lowMass, dt_yr: 0.0005, isRunning: false });
    dispatch('RESET_BODIES', { bodies: [target], centralMass_solar: lowMass });
    // Corrupt runtime state post-validation to trigger integrate() NaN recovery
    target.position_au.x = NaN;
    target.velocity_au_yr.y = NaN;
    worker.physicsTickInner();

    const buf = lastUpdateBuffer();
    assert.strictEqual(buf.length, 7, 'recovered body must emit 7-float state');
    const vx = buf[3];
    const vy = buf[4];
    const vz = buf[5];
    const speed = Math.hypot(vx, vy, vz);
    const expectedCircular = (2.0 * Math.PI * Math.sqrt(lowMass)) / Math.sqrt(2.0);
    const escapeSpeed = Math.SQRT2 * expectedCircular;
    assert.ok(Number.isFinite(speed) && speed < escapeSpeed, `recovered speed (${speed}) must be below escape speed (${escapeSpeed}) around 0.089 M_sun`);
    assert.ok(Math.abs(speed - expectedCircular) / expectedCircular < 0.05, `recovered speed (${speed}) must match circular speed (${expectedCircular})`);
});

test('F29-4: live mass loss (rescaleVelocities: false) unbinds >50% loss (Hills 1983) and expands slow wind loss adiabatically (Audit P1-10)', () => {
    posted.length = 0;
    const mu10 = 4 * Math.PI * Math.PI * 10.0;
    const planet = {
        id: 'outer_planet',
        type: 'planet',
        mass_solar: 3e-6,
        radius_km: 6371,
        position_au: { x: 2.0, y: 0, z: 0 },
        velocity_au_yr: { x: 0, y: Math.sqrt(mu10 / 2.0), z: 0 },
    };

    // Sudden >50% supernova mass loss (10 M_sun -> 2 M_sun) without velocity braking must unbind (E > 0)
    dispatch('INIT', { bodies: [{ ...planet, position_au: { ...planet.position_au }, velocity_au_yr: { ...planet.velocity_au_yr } }], centralMass_solar: 10.0, dt_yr: 0.02, isRunning: false });
    dispatch('UPDATE_CENTRAL_MASS', { centralMass_solar: 2.0, rescaleVelocities: false });
    const unboundBuf = lastUpdateBuffer();
    const rU = Math.hypot(unboundBuf[0], unboundBuf[1], unboundBuf[2]);
    const vSqU = unboundBuf[3] ** 2 + unboundBuf[4] ** 2 + unboundBuf[5] ** 2;
    const mu2 = 4 * Math.PI * Math.PI * 2.0;
    const energyU = 0.5 * vSqU - mu2 / rU;
    assert.ok(energyU > 0, `Sudden >50% mass loss with rescaleVelocities: false must unbind planet (E > 0), got E=${energyU}`);

    // Moderate mass loss (10 M_sun -> 7 M_sun) without velocity braking stays bound with expanded semi-major axis a > 2.0 AU
    dispatch('RESET_BODIES', { bodies: [{ ...planet, position_au: { ...planet.position_au }, velocity_au_yr: { ...planet.velocity_au_yr } }], centralMass_solar: 10.0 });
    dispatch('UPDATE_CENTRAL_MASS', { centralMass_solar: 7.0, rescaleVelocities: false });
    const expBuf = lastUpdateBuffer();
    const rE = Math.hypot(expBuf[0], expBuf[1], expBuf[2]);
    const vSqE = expBuf[3] ** 2 + expBuf[4] ** 2 + expBuf[5] ** 2;
    const mu7 = 4 * Math.PI * Math.PI * 7.0;
    const invA = 2.0 / rE - vSqE / mu7;
    assert.ok(invA > 0, `30% mass loss should remain bound, got invA=${invA}`);
    const newA = 1.0 / invA;
    assert.ok(newA > 2.5, `Orbit semi-major axis must expand beyond 2.0 AU under wind mass loss, got a=${newA}`);
});

test('F29-5: mid-substep blastRadius_au check retires engulfed planets before surviving substeps (Audit P1-10)', () => {
    posted.length = 0;
    const mu = 4 * Math.PI * Math.PI * 1.0;
    // Eccentric comet plunging from 1.5 AU down to perihelion 0.15 AU and back out
    const a = 0.825;
    const r0 = 1.5;
    const v0 = Math.sqrt(mu * (2 / r0 - 1 / a));
    const plunger = {
        id: 'blast_target',
        type: 'comet',
        mass_solar: 1e-12,
        radius_km: 5,
        position_au: { x: r0, y: 0, z: 0 },
        velocity_au_yr: { x: 0, y: v0, z: 0 },
    };
    dispatch('INIT', { bodies: [plunger], centralMass_solar: 1.0, dt_yr: 0.8, isRunning: false, generation: 77 });
    // Blast radius 0.35 AU > perihelion 0.15 AU, < initial aphelion 1.5 AU;
    // a single 0.8 yr tick traverses perihelion and returns outside 0.35 AU unless checked mid-substep.
    dispatch('UPDATE_DESTRUCTION', { generation: 77, blastRadius_au: 0.35, captureRadius_au: 0 });
    worker.physicsTickInner();
    const destroyed = posted.filter((m) => m.type === 'SIM_EVENT' && m.event?.type === 'DESTRUCTION');
    assert.strictEqual(destroyed.length, 1, 'mid-substep blastRadius_au must retire body passing through blast zone');
    assert.strictEqual(destroyed[0].event.actorId, 'blast_target');
    assert.strictEqual(lastUpdateBuffer().length, 0, 'retired body must be removed from UPDATE buffer');
});

test('F29-6: physicsTickInner refreshes recomputeTMin so hyperbolic flyby from 5 AU to 0.05 AU conserves energy (Audit P1-10)', () => {
    posted.length = 0;
    const mu = 4 * Math.PI * Math.PI * 1.0;
    // Hyperbolic flyby starting far out (r = 5 AU) heading inward toward q = 0.05 AU
    const q = 0.05;
    const e = 1.5;
    const absA = q / (e - 1); // 0.10 AU
    const p = absA * (e * e - 1); // 0.125 AU
    // Pick incoming true anomaly nu < 0 where r = p / (1 + e*cos(nu)) is 5 AU
    const targetR = 5.0;
    const cosNu = (p / targetR - 1) / e;
    const nu = -Math.acos(cosNu);
    const vScale = Math.sqrt(mu / p);
    const comet = {
        id: 'hyper_flyby',
        type: 'comet',
        mass_solar: 1e-12,
        radius_km: 5,
        position_au: { x: targetR * Math.cos(nu), y: targetR * Math.sin(nu), z: 0 },
        velocity_au_yr: { x: vScale * -Math.sin(nu), y: vScale * (e + Math.cos(nu)), z: 0 },
    };
    const initialEnergy = 0.5 * (comet.velocity_au_yr.x ** 2 + comet.velocity_au_yr.y ** 2) - mu / targetR;

    dispatch('INIT', { bodies: [comet], centralMass_solar: 1.0, dt_yr: 0.005, isRunning: false });
    let minR = targetR;
    for (let t = 0; t < 120; t++) {
        worker.physicsTickInner();
        const buf = lastUpdateBuffer();
        const r = Math.hypot(buf[0], buf[1], buf[2]);
        if (r < minR) minR = r;
    }
    const finalBuf = lastUpdateBuffer();
    const finalR = Math.hypot(finalBuf[0], finalBuf[1], finalBuf[2]);
    const finalVSq = finalBuf[3] ** 2 + finalBuf[4] ** 2 + finalBuf[5] ** 2;
    const finalEnergy = 0.5 * finalVSq - mu / finalR;
    assert.ok(minR < 0.12, `hyperbolic comet should plunge close to q=0.05 AU periapsis, got minR=${minR}`);
    const relErr = Math.abs(finalEnergy - initialEnergy) / Math.abs(initialEnergy);
    assert.ok(relErr < 0.05, `dynamic recomputeTMin must keep hyperbolic flyby energy error <5%, got ${(relErr * 100).toFixed(2)}%`);
});
