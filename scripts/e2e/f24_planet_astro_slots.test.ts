import test from 'node:test';
import assert from 'node:assert';
import * as THREE from 'three';
import { PlanetarySystem } from '../../src/rendering/systems/PlanetarySystem';
import { PHASES } from '../../src/core/constants';

test('F24-1: updateAstrobiology maps states by planet_id via slotById even when subset order differs', () => {
  const star = new THREE.Object3D() as any;
  star.mass = 1.0;
  star.phase = PHASES.MAIN_SEQUENCE;
  star.physicsId = 'f24_astro_slot_star';

  const system = new PlanetarySystem(star);
  system.applyRoster(
    [
      { id: 'barren_inner', type: 'planet' },
      { id: 'hab_world', type: 'planet' },
      { id: 'ice_outer', type: 'planet' },
    ],
    1,
  );

  // Pass only hab_world at index 0 of astrobiologyStates (mapped slot is 1!)
  system.updateAstrobiology([
    { planet_id: 'hab_world', biomass: 0.85, civilizationTier: 2 },
  ]);

  const biomassArray = (system as any).biomassAttr.array as Float32Array;
  const civArray = (system as any).civAttr.array as Float32Array;

  assert.strictEqual(biomassArray[0], 0, 'Slot 0 (barren_inner) must stay at 0 biomass');
  assert.strictEqual(civArray[0], 0, 'Slot 0 (barren_inner) must stay at 0 civ');
  assert.ok(Math.abs(biomassArray[1] - 0.85) < 1e-6, 'Slot 1 (hab_world) must receive biomass 0.85');
  assert.strictEqual(civArray[1], 2, 'Slot 1 (hab_world) must receive civ tier 2');
  assert.strictEqual(biomassArray[2], 0, 'Slot 2 (ice_outer) must stay at 0 biomass');

  system.dispose();
});

test('F24-2: applyRoster remaps cached astrobiology attributes and clears retired/compacted slots', () => {
  const star = new THREE.Object3D() as any;
  star.mass = 1.0;
  star.phase = PHASES.MAIN_SEQUENCE;
  star.physicsId = 'f24_astro_compact_star';

  const system = new PlanetarySystem(star);
  system.applyRoster(
    [
      { id: 'hab_world', type: 'planet' },
      { id: 'barren_b', type: 'planet' },
      { id: 'hab_c', type: 'planet' },
    ],
    1,
  );

  system.updateAstrobiology([
    { planet_id: 'hab_world', biomass: 0.75, civilizationTier: 1 },
    { planet_id: 'barren_b', biomass: 0.0, civilizationTier: 0 },
    { planet_id: 'hab_c', biomass: 0.4, civilizationTier: 0 },
  ]);

  const biomassArray = (system as any).biomassAttr.array as Float32Array;
  const civArray = (system as any).civAttr.array as Float32Array;
  assert.ok(Math.abs(biomassArray[0] - 0.75) < 1e-6);
  assert.ok(Math.abs(biomassArray[2] - 0.4) < 1e-6);

  // Retire hab_world and reorder: slot 0 becomes barren_b, slot 1 becomes hab_c, slot 2 is freed
  system.applyRoster(
    [
      { id: 'barren_b', type: 'planet' },
      { id: 'hab_c', type: 'planet' },
    ],
    2,
  );

  assert.strictEqual(biomassArray[0], 0, 'Compacted slot 0 (barren_b) must not inherit retired hab_world biomass');
  assert.strictEqual(civArray[0], 0, 'Compacted slot 0 (barren_b) must not inherit retired hab_world civ tier');
  assert.ok(Math.abs(biomassArray[1] - 0.4) < 1e-6, 'Slot 1 (hab_c) must carry its cached biomass 0.4');
  assert.strictEqual(biomassArray[2], 0, 'Freed slot 2 must be zeroed');

  // Empty roster clears remaining slots and uniforms
  system.applyRoster([], 3);
  assert.strictEqual(biomassArray[1], 0, 'Empty roster must zero all biomass slots');
  assert.strictEqual((system as any).material.uniforms.u_biomass.value, 0, 'Empty roster must zero u_biomass uniform');
  assert.strictEqual((system as any).material.uniforms.u_kardashevTier.value, 0, 'Empty roster must zero u_kardashevTier uniform');

  system.dispose();
});

test('F24-3: SimulationCoordinator excludes comets and asteroids from astrobiology scoring and Kardashev tiers while preserving orbital telemetry (Audit P1-6)', async () => {
  const { SimulationCoordinator } = await import('../../src/simulation/SimulationCoordinator');

  const star = new THREE.Object3D() as any;
  star.mass = 1.0;
  star.currentMass = 1.0;
  star.currentTemp = 5778;
  star.currentLum = 1.0;
  star.currentRadius = 1.0;
  star.currentRealAge = 4600;
  star.metallicity_Z = 0.02;
  star.phase = PHASES.MAIN_SEQUENCE;
  star.physicsId = 'f24_small_body_star';
  star.planetarySystem = new PlanetarySystem(star);

  const vCirc = 2 * Math.PI; // 1 AU circular orbital velocity around 1 M☉
  // 3 bodies all at 1 AU in the habitable zone: 1 planet, 1 comet, 1 asteroid
  const nbodyBuffer = new Float32Array([
    1.0, 0, 0, 0, vCirc, 0, 0, // planet_earth
    0, 1.0, 0, -vCirc, 0, 0, 1, // comet_halley
    -1.0, 0, 0, 0, -vCirc, 0, 1, // asteroid_ceres
  ]);
  const nbodyRoster = [
    { id: 'planet_earth', type: 'planet' as const },
    { id: 'comet_halley', type: 'comet' as const, catalogId: '1P' },
    { id: 'asteroid_ceres', type: 'asteroid' as const, catalogId: '1' },
  ];
  star.planetarySystem.applyRoster(nbodyRoster, 1);

  const sentPayloads: any[] = [];
  const fakeWs: any = {
    readyState: 1, // WebSocket.OPEN
    send: (raw: string) => sentPayloads.push(JSON.parse(raw)),
  };

  // Ensure global WebSocket.OPEN is defined in Node test environment
  if (typeof (globalThis as any).WebSocket === 'undefined') {
    (globalThis as any).WebSocket = { OPEN: 1 };
  }

  const fakeEngine: any = {
    selectedStar: star,
    heroStars: [star],
    nbodyBuffer,
    nbodyRoster,
    simulatedTimeYears: 0,
    highestKardashevTier: 0,
  };

  const astroUpdates: any[][] = [];
  const coordinator = new SimulationCoordinator(fakeEngine, () => fakeWs);
  coordinator.onAstrobiologyUpdate = (states) => astroUpdates.push(states);

  // Step 1: initial tick with planet + comet + asteroid
  fakeEngine.simulatedTimeYears = 4.5e9;
  (coordinator as any).processSimulationState(0.016, 2000);

  assert.strictEqual(astroUpdates.length, 1, 'astrobiology callback should fire');
  assert.strictEqual(astroUpdates[0].length, 1, 'only the planet should be evaluated by AstrobiologyEngine');
  assert.strictEqual(astroUpdates[0][0].planet_id, 'planet_earth');

  assert.strictEqual(sentPayloads.length, 1, 'WebSocket state payload should be sent');
  const orbital = sentPayloads[0].data.orbital;
  assert.strictEqual(orbital.length, 3, 'all 3 bodies (including comet and asteroid) must remain in orbital telemetry');
  const cometOrb = orbital.find((o: any) => o.body_id === 'comet_halley');
  const asteroidOrb = orbital.find((o: any) => o.body_id === 'asteroid_ceres');
  assert.strictEqual(cometOrb.body_type, 'comet');
  assert.strictEqual(cometOrb.coma_active, true, 'comet at 1 AU must keep coma_active = true');
  assert.ok(cometOrb.tail_vector !== null, 'comet at 1 AU must keep tail_vector');
  assert.strictEqual(asteroidOrb.body_type, 'asteroid');

  // Step 2: comet-only + asteroid-only system over 10 Gyr must never yield astrobiology states or Kardashev tier > 0
  fakeEngine.nbodyBuffer = new Float32Array([
    1.0, 0, 0, 0, vCirc, 0, 1,
    -1.0, 0, 0, 0, -vCirc, 0, 1,
  ]);
  fakeEngine.nbodyRoster = [
    { id: 'comet_only', type: 'comet' as const },
    { id: 'asteroid_only', type: 'asteroid' as const },
  ];
  fakeEngine.simulatedTimeYears = 1.45e10;
  (coordinator as any).processSimulationState(0.016, 4000);

  assert.strictEqual(astroUpdates.length, 2);
  assert.strictEqual(astroUpdates[1].length, 0, 'comet/asteroid-only system must produce 0 astrobiology states');
  assert.strictEqual(fakeEngine.highestKardashevTier, 0, 'comets and asteroids must never raise highestKardashevTier');

  // Step 3: pre-roster fallback (nbodyRoster undefined, bodyTypeVal === 1) must also exclude small bodies
  fakeEngine.nbodyRoster = undefined;
  fakeEngine.simulatedTimeYears = 2.0e10;
  (coordinator as any).processSimulationState(0.016, 6000);
  assert.strictEqual(astroUpdates.length, 3);
  assert.strictEqual(astroUpdates[2].length, 0, 'pre-roster bodyTypeVal !== 0 must also be excluded from astrobiology');
  assert.strictEqual(fakeEngine.highestKardashevTier, 0);

  star.planetarySystem.dispose();
});
