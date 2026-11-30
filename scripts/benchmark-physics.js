import fs from 'node:fs';
import { performance } from 'node:perf_hooks';
import { createStellarState, advanceStellarState } from '../src/simulation/StellarPhysics.ts';
import { keplerianToCartesian } from '../src/simulation/OrbitalMechanics.ts';
import { buildSpawnBody } from '../src/simulation/spawnBody.ts';

// The n-body worker assigns self.onmessage at import time; stub the worker scope.
const workerMessages = [];
globalThis.self = { onmessage: null, postMessage: (msg) => { workerMessages.push(msg); } };
const nbody = await import('../src/simulation/nbodyWorker.ts');

/**
 * Times the real n-body worker tick on a planetary system plus one body
 * dropped at rest, and checks that a tick still advances the full dt_yr.
 * A dropped body once shrank the shared substep and slowed every orbit.
 */
function benchmarkNBodyWorker() {
  const ticks = 200;
  const dt_yr = 0.05;
  const mu = 4 * Math.PI * Math.PI;
  const bodies = [];
  for (let i = 0; i < 8; i++) {
    const a = 0.4 + i * 0.6;
    bodies.push({
      id: `planet_${i}`, type: 'planet', mass_solar: 3e-6, radius_km: 6371,
      position_au: { x: a, y: 0, z: 0 },
      velocity_au_yr: { x: 0, y: Math.sqrt(mu / a), z: 0 },
    });
  }
  bodies.push(buildSpawnBody({
    id: 'dropped', position_au: { x: 0, y: 6, z: 0 }, centralMass_solar: 1.0, mode: 'drop',
  }));
  self.onmessage({ data: { type: 'INIT', payload: { bodies, centralMass_solar: 1.0, dt_yr, isRunning: false } } });

  const startTime = performance.now();
  for (let i = 0; i < ticks; i++) {
    workerMessages.length = 0;
    nbody.physicsTickInner();
  }
  const avgTickTimeMs = (performance.now() - startTime) / ticks;

  // Planet 3 sits at 2.2 AU (period 3.263 yr); its phase must match the full dt_yr per tick.
  const update = workerMessages.find((m) => m.type === 'UPDATE');
  if (!update) throw new Error('n-body worker produced no UPDATE');
  const buf = update.buffer;
  const a = 0.4 + 3 * 0.6;
  let angle = Math.atan2(buf[3 * 7 + 1], buf[3 * 7]);
  if (angle < 0) angle += 2 * Math.PI;
  const simulated_yr = (angle / (2 * Math.PI)) * Math.sqrt(a ** 3);
  const expected_yr = (ticks * dt_yr) % Math.sqrt(a ** 3);
  if (!(Math.abs(simulated_yr - expected_yr) < 0.05)) {
    throw new Error(`n-body worker lost simulated time: ${simulated_yr.toFixed(3)} yr after ${ticks} ticks, expected ${expected_yr.toFixed(3)} yr`);
  }
  return avgTickTimeMs;
}

function runBenchmark() {
  const steps = 1000;
  const numBodies = 500;

  // Setup isolated simulation state
  const stars = [];
  const bodies = [];

  for (let i = 0; i < numBodies; i++) {
    stars.push(createStellarState(`star_${i}`, 0.5 + (i % 25) * 0.1, 0.0134, (i % 10) * 1e9));
    bodies.push({
      elements: {
        semiMajorAxis_au: 0.5 + (i % 100) * 0.1,
        eccentricity: (i % 50) * 0.01,
        inclination_deg: i % 30,
        longitudeOfAscendingNode_deg: i % 360,
        argumentOfPeriapsis_deg: i % 360,
        meanAnomaly_deg: 0,
      },
      centralMass: 1.0,
    });
  }

  if (global.gc) {
    global.gc();
  }

  const startMemory = process.memoryUsage().heapUsed;
  const startTime = performance.now();

  for (let i = 0; i < steps; i++) {
    const deltaYr = 1e5;
    // Step 1: Physics engine tick (stellar evolution)
    for (let j = 0; j < numBodies; j++) {
      stars[j] = advanceStellarState(stars[j], deltaYr).state;
    }
    // Step 2: Orbital mechanics calculation
    for (let j = 0; j < numBodies; j++) {
      bodies[j].elements.meanAnomaly_deg = (bodies[j].elements.meanAnomaly_deg + 0.1) % 360;
      keplerianToCartesian(bodies[j].elements, bodies[j].centralMass);
    }
  }

  const totalTimeMs = performance.now() - startTime;
  const avgTickTimeMs = totalTimeMs / steps;
  const heapUsedMb = Math.max(0, (process.memoryUsage().heapUsed - startMemory) / 1024 / 1024);

  const nbodyTickMs = benchmarkNBodyWorker();

  // Custom JSON schema accepted by github-action-benchmark
  const results = [
    {
      name: "Physics Loop - Avg Tick Time",
      unit: "ms/tick",
      value: parseFloat(avgTickTimeMs.toFixed(4)),
      biggerIsBetter: false
    },
    {
      name: "Physics Loop - Heap Delta",
      unit: "MB",
      value: parseFloat(heapUsedMb.toFixed(2)),
      biggerIsBetter: false
    },
    {
      name: "N-body Worker - Avg Tick Time (8 planets + dropped body)",
      unit: "ms/tick",
      value: parseFloat(nbodyTickMs.toFixed(4)),
      biggerIsBetter: false
    }
  ];

  fs.writeFileSync('benchmark-output.json', JSON.stringify(results, null, 2));
  console.log(`Benchmark Complete: ${avgTickTimeMs.toFixed(3)}ms avg per tick; n-body worker ${nbodyTickMs.toFixed(3)}ms avg per tick`);
}

runBenchmark();
