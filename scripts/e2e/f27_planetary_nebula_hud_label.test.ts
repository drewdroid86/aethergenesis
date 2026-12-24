import test from 'node:test';
import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, type ChildProcess } from 'node:child_process';
import { PHASES } from '../../src/core/constants.ts';
import { formatHudPhaseLabel } from '../../src/ui/phaseLabel.ts';

// ==========================================
// F27: U4 HUD phase label ("Planetary Nebula" vs "White Dwarf")
// For remnants <= 8 M_sun (star.phase === PHASES.REMNANT &&
// star.mass <= STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_SUPERNOVA):
//  - During the early shell window (star.isPlanetaryNebula === true, or
//    fallback star.t < STELLAR_CONSTANTS.PHASE_BOUNDARIES.REMNANT_START),
//    the HUD phase label reads "Planetary Nebula".
//  - After the shell fades (isPlanetaryNebula === false or t >= 1.5),
//    the HUD phase label reads "White Dwarf".
//  - Masses > 8 M_sun (Neutron Star / Black Hole) and non-remnant phases
//    keep their existing labels.
//  - Per-frame HUD updates write directly to DOM refs (uiRefs.phase.current)
//    rather than React state.
// ==========================================

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = (p: string) => readFileSync(join(root, p), 'utf8');

test('F27-1: formatHudPhaseLabel gates on PHASES.REMNANT, <= 8 M_sun, and isPlanetaryNebula / REMNANT_START', () => {
  const helper = src('src/ui/phaseLabel.ts');
  assert.ok(
    helper.includes('star.phase === PHASES.REMNANT') &&
      helper.includes('star.mass <= STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_SUPERNOVA'),
    'formatHudPhaseLabel must gate on PHASES.REMNANT and star.mass <= MASS_THRESHOLD_SUPERNOVA (8 M_sun)'
  );
  assert.ok(
    helper.includes('star.isPlanetaryNebula') &&
      helper.includes('star.t < STELLAR_CONSTANTS.PHASE_BOUNDARIES.REMNANT_START'),
    'formatHudPhaseLabel must read star.isPlanetaryNebula with fallback star.t < REMNANT_START'
  );

  // Low-mass remnant during shell window (explicit flag true)
  assert.strictEqual(
    formatHudPhaseLabel({ phase: PHASES.REMNANT, mass: 1.0, t: 1.25, isPlanetaryNebula: true }),
    'Planetary Nebula'
  );
  // Low-mass remnant during shell window (fallback t < 1.5 when flag omitted)
  assert.strictEqual(
    formatHudPhaseLabel({ phase: PHASES.REMNANT, mass: 8.0, t: 1.35 }),
    'Planetary Nebula'
  );
  // Low-mass remnant after shell fades (explicit flag false, even if t < 1.5)
  assert.strictEqual(
    formatHudPhaseLabel({ phase: PHASES.REMNANT, mass: 1.0, t: 1.35, isPlanetaryNebula: false }),
    'White Dwarf'
  );
  // Low-mass remnant after shell window (t >= 1.5, e.g. Sirius B / WD preset at t = 1.55)
  assert.strictEqual(
    formatHudPhaseLabel({ phase: PHASES.REMNANT, mass: 1.0, t: 1.55 }),
    'White Dwarf'
  );
  // Boundary 8.0 M_sun after shell fades -> White Dwarf
  assert.strictEqual(
    formatHudPhaseLabel({ phase: PHASES.REMNANT, mass: 8.0, t: 1.55, isPlanetaryNebula: false }),
    'White Dwarf'
  );
  // Neutron star (> 8 M_sun, < 15 M_sun) must NOT be labeled Planetary Nebula or White Dwarf
  assert.strictEqual(
    formatHudPhaseLabel({ phase: PHASES.REMNANT, mass: 10.0, t: 1.25, isPlanetaryNebula: false }),
    'Remnant'
  );
  // Black hole (>= 15 M_sun, e.g. Cygnus X-1) must NOT be labeled Planetary Nebula or White Dwarf
  assert.strictEqual(
    formatHudPhaseLabel({ phase: PHASES.REMNANT, mass: 21.2, t: 1.55, isPlanetaryNebula: false }),
    'Remnant'
  );
  // Non-remnant phase (Main Sequence)
  assert.strictEqual(
    formatHudPhaseLabel({ phase: PHASES.MAIN_SEQUENCE, mass: 1.0, t: 0.5 }),
    'Main Sequence'
  );
});

test('F27-2: InspectPanel writes HUD phase label directly to DOM ref (uiRefs.phase.current) without React state', () => {
  const inspect = src('src/ui/InspectPanel.tsx');
  assert.ok(
    inspect.includes("from './phaseLabel'") && inspect.includes('formatHudPhaseLabel(selectedStar)'),
    'InspectPanel must delegate to shared formatHudPhaseLabel helper'
  );
  assert.ok(
    inspect.includes('const phaseEl = uiRefs.phase.current') &&
      inspect.includes('phaseEl.innerText = label'),
    'InspectPanel must write formatHudPhaseLabel(selectedStar) directly to uiRefs.phase.current.innerText'
  );
  assert.ok(
    !/useState<[^>]*>\([^)]*formatHudPhaseLabel/.test(inspect),
    'Per-frame phase label must not be stored in React state'
  );
});

test('F27-3: TargetLockHUD uses shared formatHudPhaseLabel with PHASE_TITLES', () => {
  const lock = src('src/ui/navigation/TargetLockHUD.tsx');
  assert.ok(
    lock.includes("from '../phaseLabel'") &&
      lock.includes("formatHudPhaseLabel(star, PHASE_TITLES, 'Star')"),
    'TargetLockHUD must use shared formatHudPhaseLabel helper with PHASE_TITLES'
  );
  const PHASE_TITLES: Record<number, string> = {
    0: 'Nebula Cloud',
    1: 'Protostar',
    2: 'Main Sequence',
    3: 'Red Giant',
    4: 'Supernova',
    5: 'Stellar Remnant',
  };
  assert.strictEqual(
    formatHudPhaseLabel({ phase: PHASES.REMNANT, mass: 1.0, t: 1.3, isPlanetaryNebula: true }, PHASE_TITLES, 'Star'),
    'Planetary Nebula'
  );
  assert.strictEqual(
    formatHudPhaseLabel({ phase: PHASES.REMNANT, mass: 1.0, t: 1.55, isPlanetaryNebula: false }, PHASE_TITLES, 'Star'),
    'White Dwarf'
  );
  assert.strictEqual(
    formatHudPhaseLabel({ phase: PHASES.REMNANT, mass: 12.0, t: 1.3 }, PHASE_TITLES, 'Star'),
    'Stellar Remnant'
  );
  assert.strictEqual(
    formatHudPhaseLabel({ phase: PHASES.REMNANT, mass: 21.2, t: 1.55 }, PHASE_TITLES, 'Star'),
    'Stellar Remnant'
  );
});

test('F27-4: TargetLockHUD shows the current (post-mass-loss) mass, not the birth mass', () => {
  const lock = src('src/ui/navigation/TargetLockHUD.tsx');
  assert.ok(
    lock.includes('(star.currentMass ?? star.mass).toFixed(2)'),
    'TargetLockHUD Mass must read currentMass ?? mass like SpatialLabelsLayer and InspectPanel'
  );
  assert.ok(!lock.includes('{star.mass.toFixed(2)}'), 'TargetLockHUD must not show the birth mass');
});

test('F27-5: HUD phase label per-frame writes are single-sourced in useSimulation (no competing InspectPanel rAF loop)', () => {
  const sim = src('src/utils/hooks/useSimulation.ts');
  const inspect = src('src/ui/InspectPanel.tsx');
  assert.ok(
    sim.includes("from '../../ui/phaseLabel'") && sim.includes('const phaseLabel = formatHudPhaseLabel(s);'),
    'useSimulation tick must format uiRefs.phase via formatHudPhaseLabel'
  );
  assert.ok(
    !sim.includes("sPhase.replace('_', ' ').toUpperCase()"),
    'useSimulation must not overwrite uiRefs.phase with uppercase sPhase'
  );
  assert.ok(
    !inspect.includes('requestAnimationFrame'),
    'InspectPanel must not run a competing 60fps requestAnimationFrame loop for uiRefs.phase'
  );
});

test('F27-6: InspectPanel forwards HabitabilityState JSON and server.ts grounds Gemini prompt + GEMINI_MODEL override', () => {
  const genesis = src('src/components/AetherGenesis.tsx');
  const inspect = src('src/ui/InspectPanel.tsx');
  const server = src('server.ts');

  assert.ok(
    genesis.includes('astrobiologyData={astrobiologyData}'),
    'AetherGenesis must pass astrobiologyData to InspectPanel'
  );
  for (const field of ['compositeScore', 'isInHabitableZone', 'extinctionRiskLevel', 'triggered_at_yr']) {
    assert.ok(inspect.includes(field), `InspectPanel payload must include HabitabilityState field ${field}`);
    assert.ok(server.includes(field), `server.ts /api/analyze must sanitize and embed ${field} in the Gemini prompt`);
  }
  assert.ok(server.includes('"Planetary Nebula"') && server.includes('"White Dwarf"'), 'VALID_PHASES must include Planetary Nebula and White Dwarf');
  assert.ok(server.includes('process.env.GEMINI_MODEL'), 'server.ts must support GEMINI_MODEL env override');
  assert.ok(!server.includes('"gemini-2.0-flash"'), 'server.ts must not hardcode deprecated gemini-2.0-flash');
});

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function stopChild(child: ChildProcess | null): Promise<void> {
  if (!child?.pid || child.exitCode !== null) return;
  child.kill('SIGTERM');
  const exited = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => resolve(false), 1500);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
  if (!exited && child.pid) {
    try {
      process.kill(child.pid, 'SIGKILL');
    } catch {
      // already exited
    }
  }
}

test('F27-7: POST /api/analyze accepts White Dwarf, Planetary Nebula, Black Hole temp=0, M-dwarf age, and rejects malformed habitability', { timeout: 30_000 }, async () => {
  const port = await freePort();
  const logs: string[] = [];
  const child = spawn('node', ['--import', 'tsx', 'server.ts'], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      NODE_ENV: 'development',
      WS_TOKEN: 'analyze_test_token',
      GEMINI_API_KEY: 'invalid_local_test_key',
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout?.on('data', (chunk) => logs.push(String(chunk)));
  child.stderr?.on('data', (chunk) => logs.push(String(chunk)));

  const base = `http://127.0.0.1:${port}`;
  try {
    let ready = false;
    for (let i = 0; i < 40; i++) {
      try {
        const health = await fetch(`${base}/health`);
        if (health.status === 200) {
          ready = true;
          break;
        }
      } catch {
        // booting
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    assert.ok(ready, `analyze test server did not start\n${logs.join('')}`);

    const postAnalyze = async (body: Record<string, unknown>) => {
      const res = await fetch(`${base}/api/analyze`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    };

    // Invalid cases must still be rejected with 400 (and not consume rate limit)
    const zeroTempMs = await postAnalyze({ temp: 0, mass: 1, lum: 1, age: 4600, phase: 'Main Sequence', G: 1, alpha: 1 });
    assert.strictEqual(zeroTempMs.status, 400, 'Main Sequence with temp=0 must still be 400');

    const badHab = await postAnalyze({ temp: 5778, mass: 1, lum: 1, age: 4600, phase: 'Main Sequence', G: 1, alpha: 1, habitability: 'not-an-array' });
    assert.strictEqual(badHab.status, 400, 'non-array habitability must be 400');

    const proto = await postAnalyze({ temp: 1500, mass: 1, lum: 0.5, age: 1, phase: 'Protostar', G: 1, alpha: 1 });
    assert.strictEqual(proto.status, 400);
    assert.ok(String(proto.body.error).includes('No planets exist in this phase'));

    // Valid cases previously rejected with 400 must pass input validation (upstream dummy-key call yields 500/504, never 400)
    const validPayloads = [
      { label: 'White Dwarf', body: { temp: 100000, mass: 0.55, lum: 0.1, age: 15500, phase: 'White Dwarf', G: 1, alpha: 1 } },
      { label: 'Planetary Nebula', body: { temp: 100000, mass: 0.58, lum: 0.1, age: 12500, phase: 'Planetary Nebula', G: 1, alpha: 1 } },
      { label: 'Black Hole (temp=0)', body: { temp: 0, mass: 4.24, lum: 0, age: 15, phase: 'Remnant', G: 1, alpha: 1 } },
      {
        label: 'Evolved M-dwarf + HabitabilityState',
        body: {
          temp: 2566, mass: 0.09, lum: 0.001, age: 4200000, phase: 'Main Sequence', G: 1, alpha: 1,
          habitability: [{
            planet_id: 'trappist-1e',
            compositeScore: 0.88,
            orbitalScore: 1,
            thermalScore: 0.95,
            atmosphereScore: 0.9,
            stellarActivityScore: 0.9,
            ageScore: 1,
            isInHabitableZone: true,
            hasLiquidWater: true,
            surfaceTemperature_K: 285,
            extinctionRiskLevel: 'none',
            climateState: 'habitable',
            triggered_at_yr: null,
            biomass: 0.72,
            civilizationTier: 1,
          }],
        },
      },
    ];

    for (const item of validPayloads) {
      const res = await postAnalyze(item.body);
      assert.notStrictEqual(res.status, 400, `${item.label} must pass /api/analyze input validation (got 400: ${JSON.stringify(res.body)})`);
      assert.notStrictEqual(res.status, 429, `${item.label} should not hit rate limit in 4-request test`);
    }
  } finally {
    await stopChild(child);
  }
});

test('F27-8: Low-mass HeroStarSystem (<= 8 M_sun) activates planetary nebula visuals during 1.2 <= t < 1.5 and hides them at t >= 1.5 (Audit P1-5)', async () => {
  const [{ createServer }, THREE] = await Promise.all([import('vite'), import('three')]);
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  try {
    const [{ HeroStarSystem }, { DEFAULT_CONSTANTS }, { PHASES }, { LOW_MASS_SHELL_OIII_COLOR, LOW_MASS_EJECTA_HALPHA_COLOR }] = await Promise.all([
      vite.ssrLoadModule('/src/rendering/systems/HeroStarSystem.ts'),
      vite.ssrLoadModule('/src/types/physics.ts'),
      vite.ssrLoadModule('/src/core/constants.ts'),
      vite.ssrLoadModule('/src/simulation/phases/SupernovaPhase.ts'),
    ]);

    const physics = { ...DEFAULT_CONSTANTS, G: 1 };
    const camPos = new THREE.Vector3(0, 0, 20);
    const star = new HeroStarSystem(5, physics);
    star.applyPreset({ name: 'Sol', mass_solar: 1.0, luminosity_solar: 1.0, temperature_K: 5778, age_gyr: 4.6 }, undefined, 5, physics);

    // 1. In Main Sequence: not a planetary nebula
    star.update(0, 1.0, camPos, physics, 0.46, 5);
    assert.strictEqual(star.isPlanetaryNebula, false);

    // 2. Scrub into early low-mass remnant window (t = 1.30): planetary nebula shell & ejecta must render
    star.update(0, 1.1, camPos, physics, 1.30, 5);
    assert.strictEqual(star.phase, PHASES.REMNANT);
    assert.strictEqual(star.isPlanetaryNebula, true, '1 M_sun star at t=1.30 must set isPlanetaryNebula = true');
    assert.strictEqual(formatHudPhaseLabel(star), 'Planetary Nebula');

    const sn = (star as any)._supernovaPhase;
    const shellMat = sn.snRing.material as any;
    assert.strictEqual(sn.snRing.visible, true, 'planetary nebula shell mesh must be visible at t=1.30');
    assert.strictEqual(sn.ejectaMesh.visible, true, 'planetary nebula ejecta must be visible at t=1.30');
    assert.ok(shellMat.uniforms.uOpacity.value > 0 && shellMat.uniforms.uOpacity.value <= 0.5001, `shell uOpacity must stay in (0, 0.5], got ${shellMat.uniforms.uOpacity.value}`);
    assert.ok(sn.ejectaMat.uniforms.uOpacity.value > 0 && sn.ejectaMat.uniforms.uOpacity.value <= 0.5001, `ejecta uOpacity must stay in (0, 0.5], got ${sn.ejectaMat.uniforms.uOpacity.value}`);
    assert.ok(Math.abs(shellMat.uniforms.uColor.value.r - LOW_MASS_SHELL_OIII_COLOR.r) < 1e-5, 'shell must carry OIII tint');
    assert.ok(Math.abs(sn.ejectaMat.uniforms.uColor.value.r - LOW_MASS_EJECTA_HALPHA_COLOR.r) < 1e-5, 'ejecta must carry H-alpha tint');
    assert.strictEqual(sn.coreFlashMesh.material.opacity, 0, 'low-mass planetary nebula must not show a supernova core flash');

    // 3. Scrub past REMNANT_START (t = 1.55): planetary nebula fades out into bare White Dwarf
    star.update(0, 1.2, camPos, physics, 1.55, 5);
    assert.strictEqual(star.phase, PHASES.REMNANT);
    assert.strictEqual(star.isPlanetaryNebula, false, '1 M_sun star at t=1.55 must clear isPlanetaryNebula');
    assert.strictEqual(formatHudPhaseLabel(star), 'White Dwarf');
    assert.strictEqual(sn.snRing.visible, false, 'planetary nebula shell must hide once t >= 1.5');
    assert.strictEqual(sn.ejectaMesh.visible, false, 'planetary nebula ejecta must hide once t >= 1.5');

    star.dispose();
  } finally {
    await vite.close();
  }
});
