import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DYNAMICS_RATE } from '../../src/constants/simulation';

// Minimal Web Worker harness for nbodyWorker.ts
const posted: any[] = [];
(globalThis as any).self = {
    postMessage(msg: any) {
        posted.push(msg);
    },
    onmessage: null as ((e: any) => void) | null,
};

const { physicsTickInner } = await import('../../src/simulation/nbodyWorker');

function dispatch(type: string, payload: any) {
    (globalThis as any).self.onmessage({ data: { type, payload } });
}

function circularEarth() {
    return {
        id: 'earth',
        type: 'planet',
        mass_solar: 3e-6,
        position_au: { x: 1.0, y: 0, z: 0 },
        velocity_au_yr: { x: 0, y: 2 * Math.PI, z: 0 },
    };
}

test('F32-1: DYNAMICS_RATE defines cosmic and realtime rates in one place', () => {
    assert.equal(DYNAMICS_RATE.cosmic, 2.0);
    assert.ok(Math.abs(DYNAMICS_RATE.realtime - 1 / 31557600) < 1e-15);
});

test('F32-2: engine-driven ADVANCE integration is tick-rate independent (halving tick rate < 2% drift)', () => {
    const MAX_PHYSICS_DT = 0.002;
    const expectedTotalYr = DYNAMICS_RATE.cosmic * 1.6; // 3.2 yr

    // Run 1: 100 rounds of 16ms engine steps
    posted.length = 0;
    dispatch('INIT', { bodies: [circularEarth()], centralMass_solar: 1.0, clock: 'engine', isRunning: false });
    for (let i = 0; i < 100; i++) {
        dispatch('ADVANCE', { dt_yr: DYNAMICS_RATE.cosmic * 0.016 });
        physicsTickInner();
    }
    const simTime60Hz = posted.filter(m => m.type === 'UPDATE').at(-1)?.sim_time_yr;

    // Run 2: 50 rounds of 32ms engine steps (halved tick rate)
    posted.length = 0;
    dispatch('INIT', { bodies: [circularEarth()], centralMass_solar: 1.0, clock: 'engine', isRunning: false });
    for (let i = 0; i < 50; i++) {
        dispatch('ADVANCE', { dt_yr: DYNAMICS_RATE.cosmic * 0.032 });
        physicsTickInner();
    }
    const simTime30Hz = posted.filter(m => m.type === 'UPDATE').at(-1)?.sim_time_yr;

    assert.ok(
        typeof simTime60Hz === 'number' && Math.abs(simTime60Hz - expectedTotalYr) <= MAX_PHYSICS_DT + 1e-9,
        `Expected 60Hz sim_time_yr within ${MAX_PHYSICS_DT} of ${expectedTotalYr}, got ${simTime60Hz}`
    );
    assert.ok(
        typeof simTime30Hz === 'number' && Math.abs(simTime30Hz - expectedTotalYr) <= MAX_PHYSICS_DT + 1e-9,
        `Expected 30Hz sim_time_yr within ${MAX_PHYSICS_DT} of ${expectedTotalYr}, got ${simTime30Hz}`
    );
    const relDiff = Math.abs(simTime60Hz - simTime30Hz) / simTime60Hz;
    assert.ok(relDiff < 0.02, `Halving tick rate drifted by ${(relDiff * 100).toFixed(2)}% (limit 2%)`);
});

test('F32-3: no remaining legacy or wall-clock worker tokens in src/', () => {
    const srcRoot = path.resolve(process.cwd(), 'src');
    const forbidden = [
        'orbitSpeedScale',
        'yearsPerSecond',
        'UPDATE_TIMESTEP',
        'yr_per_s',
        'SET_DYNAMICS_RATE',
        'MAX_WALL_DT_SEC',
    ];
    const hits: string[] = [];

    function walk(dir: string) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) walk(full);
            else if (/\.(ts|tsx|js|mjs)$/.test(entry.name)) {
                const text = fs.readFileSync(full, 'utf8');
                for (const token of forbidden) {
                    if (text.includes(token)) hits.push(`${path.relative(process.cwd(), full)}: ${token}`);
                }
            }
        }
    }
    walk(srcRoot);
    assert.deepEqual(hits, [], `Forbidden legacy clock tokens found: ${hits.join(', ')}`);
});

test('F32-4: in engine mode the worker ignores wall time when no ADVANCE arrives', () => {
    const origNow = performance.now.bind(performance);
    let fakeNow = 1000;
    performance.now = () => fakeNow;

    try {
        posted.length = 0;
        dispatch('INIT', { bodies: [circularEarth()], centralMass_solar: 1.0, clock: 'engine', isRunning: false });
        physicsTickInner();
        const beforeJump = posted.filter(m => m.type === 'UPDATE').at(-1)?.sim_time_yr;

        fakeNow += 5000; // 5s wall-clock stall with no ADVANCE
        physicsTickInner();
        const afterJump = posted.filter(m => m.type === 'UPDATE').at(-1)?.sim_time_yr;

        assert.equal(beforeJump, 0, `Expected initial sim_time_yr=0, got ${beforeJump}`);
        assert.equal(afterJump, beforeJump, `Worker must ignore wall time in engine mode (got ${afterJump})`);
    } finally {
        performance.now = origNow;
    }
});

test('F32-5: Engine.start forwards dynDeltaYr to onDynamicsAdvance and useSimulation drives worker via ADVANCE', () => {
    const engineSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/core/engine.ts'), 'utf8');
    const startIdx = engineSrc.indexOf('start() {');
    const stopIdx = engineSrc.indexOf('stop() {', startIdx);
    assert.ok(startIdx !== -1 && stopIdx > startIdx, 'Engine.start() must exist');
    const startBlock = engineSrc.slice(startIdx, stopIdx);
    assert.ok(
        startBlock.includes('const dynDeltaYr = delta * dynamicsRate;') &&
            startBlock.includes('this.dynamicsTimeYears += dynDeltaYr;') &&
            startBlock.includes('this.onDynamicsAdvance?.(dynDeltaYr);'),
        'Engine.start() must pass the same dynDeltaYr to dynamicsTimeYears and onDynamicsAdvance'
    );

    const disposeIdx = engineSrc.indexOf('dispose() {');
    assert.ok(disposeIdx !== -1, 'Engine.dispose() must exist');
    assert.ok(
        engineSrc.slice(disposeIdx, disposeIdx + 250).includes('this.onDynamicsAdvance = null;'),
        'Engine.dispose() must clear onDynamicsAdvance'
    );

    const hookSrc = fs.readFileSync(path.resolve(process.cwd(), 'src/utils/hooks/useSimulation.ts'), 'utf8');
    assert.ok(hookSrc.includes("clock: 'engine'"), 'useSimulation INIT must configure engine clock mode');
    assert.ok(
        hookSrc.includes("type: 'ADVANCE'") && hookSrc.includes('engine.onDynamicsAdvance = (dtYr)'),
        'useSimulation must wire engine.onDynamicsAdvance to post ADVANCE messages'
    );
});

test('F32-6: idle engine-mode ticks without ADVANCE do not advance collision cooldowns or emit repeat COLLISION events', () => {
    const overlapping = [
        {
            id: 'body_a',
            type: 'planet',
            mass_solar: 3e-6,
            radius_km: 6371,
            position_au: { x: 1.0, y: 0, z: 0 },
            velocity_au_yr: { x: 0, y: 2 * Math.PI, z: 0 },
        },
        {
            id: 'body_b',
            type: 'planet',
            mass_solar: 3e-6,
            radius_km: 6371,
            position_au: { x: 1.0, y: 1e-6, z: 0 },
            velocity_au_yr: { x: 0, y: 2 * Math.PI, z: 0 },
        },
    ];

    posted.length = 0;
    dispatch('INIT', { bodies: overlapping, centralMass_solar: 1.0, clock: 'engine', isRunning: false });

    // One real advance emits the initial COLLISION event
    dispatch('ADVANCE', { dt_yr: 1e-6 });
    physicsTickInner();
    const initialCollisions = posted.filter(m => m.type === 'SIM_EVENT' && m.event?.type === 'COLLISION');
    assert.equal(initialCollisions.length, 1, 'Expected initial COLLISION after first real ADVANCE');

    // 700 idle ticks (> 600-tick cooldown) with no ADVANCE must not emit repeat COLLISION events
    posted.length = 0;
    for (let i = 0; i < 700; i++) {
        physicsTickInner();
    }
    const idleCollisions = posted.filter(m => m.type === 'SIM_EVENT' && m.event?.type === 'COLLISION');
    assert.equal(idleCollisions.length, 0, `Expected 0 COLLISION events during idle ticks, got ${idleCollisions.length}`);
});

test('F32-7: pausing in engine mode keeps ADVANCE time that has not been integrated yet', () => {
    posted.length = 0;
    dispatch('INIT', { bodies: [circularEarth()], centralMass_solar: 1.0, clock: 'engine', isRunning: false });
    dispatch('ADVANCE', { dt_yr: 1e-4 });
    dispatch('SET_RUNNING', { isRunning: false });
    physicsTickInner();
    const t = posted.filter(m => m.type === 'UPDATE').at(-1)?.sim_time_yr;
    assert.ok(typeof t === 'number' && Math.abs(t - 1e-4) < 1e-9,
        `Expected the pre-pause ADVANCE (1e-4 yr) to be integrated, got sim_time_yr=${t}`);
});
