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

test('F32-2: worker wall-clock integration is tick-rate independent (halving tick rate < 2% drift)', () => {
    const origNow = performance.now.bind(performance);
    let fakeNow = 1000;
    performance.now = () => fakeNow;

    try {
        // Run 1: 16ms ticks over 1.6s wall time (100 ticks) at DYNAMICS_RATE.cosmic
        posted.length = 0;
        dispatch('INIT', { bodies: [circularEarth()], centralMass_solar: 1.0, yr_per_s: DYNAMICS_RATE.cosmic, isRunning: false });
        physicsTickInner(); // primes lastTickMs = 1000
        for (let i = 0; i < 100; i++) {
            fakeNow += 16;
            physicsTickInner();
        }
        const simTime60Hz = posted.filter(m => m.type === 'UPDATE').at(-1)?.sim_time_yr;

        // Run 2: 32ms ticks over 1.6s wall time (50 ticks — halved tick rate)
        fakeNow = 10000;
        posted.length = 0;
        dispatch('INIT', { bodies: [circularEarth()], centralMass_solar: 1.0, yr_per_s: DYNAMICS_RATE.cosmic, isRunning: false });
        physicsTickInner(); // primes lastTickMs = 10000
        for (let i = 0; i < 50; i++) {
            fakeNow += 32;
            physicsTickInner();
        }
        const simTime30Hz = posted.filter(m => m.type === 'UPDATE').at(-1)?.sim_time_yr;

        assert.ok(typeof simTime60Hz === 'number' && simTime60Hz > 3.0, `Expected ~3.2 yr at 60Hz, got ${simTime60Hz}`);
        assert.ok(typeof simTime30Hz === 'number' && simTime30Hz > 3.0, `Expected ~3.2 yr at 30Hz, got ${simTime30Hz}`);
        const relDiff = Math.abs(simTime60Hz - simTime30Hz) / simTime60Hz;
        assert.ok(relDiff < 0.02, `Halving tick rate drifted by ${(relDiff * 100).toFixed(2)}% (limit 2%)`);

        // Wall-clock stall (> 0.25s) must clamp to 0.25s per tick
        const beforeStall = simTime30Hz;
        fakeNow += 5000; // 5s stall
        physicsTickInner();
        const afterStall = posted.filter(m => m.type === 'UPDATE').at(-1)?.sim_time_yr;
        assert.ok(afterStall - beforeStall <= DYNAMICS_RATE.cosmic * 0.25 + 1e-6, 'Stall must clamp to 0.25s wall time');
    } finally {
        performance.now = origNow;
    }
});

test('F32-3: no remaining orbitSpeedScale, yearsPerSecond, or UPDATE_TIMESTEP in src/', () => {
    const srcRoot = path.resolve(process.cwd(), 'src');
    const forbidden = ['orbitSpeedScale', 'yearsPerSecond', 'UPDATE_TIMESTEP'];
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
