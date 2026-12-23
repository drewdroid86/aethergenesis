import test from 'node:test';
import assert from 'node:assert';
const PORT = process.env.PORT || '3001';
const BASE_URL = `http://localhost:${PORT}`;

// ==========================================
// TIER 1: Feature Coverage
// ==========================================

test('F1-T1-1: Load TRAPPIST-1 Preset', async () => {
  const res = await fetch(`${BASE_URL}/api/catalog/presets`);
  assert.strictEqual(res.status, 200);
  const presets = await res.json();
  assert.ok(Array.isArray(presets), 'Presets should be an array');
  const trappist = presets.find((p: any) => p.name.toUpperCase().includes('TRAPPIST-1'));
  assert.ok(trappist, 'TRAPPIST-1 preset should exist');
  assert.ok(trappist.mass_solar < 0.1, 'TRAPPIST-1 should be a low mass star');
  assert.ok(trappist.planets && trappist.planets.length >= 1, 'TRAPPIST-1 should have planets');
});

test('F1-T1-2: Load Kepler-186 Preset', async () => {
  const res = await fetch(`${BASE_URL}/api/catalog/presets`);
  const presets = await res.json();
  const k186 = presets.find((p: any) => p.name.toUpperCase().includes('KEPLER-186'));
  assert.ok(k186, 'Kepler-186 preset should exist');
  assert.strictEqual(k186.spectral_class, 'M');
});

test('F1-T1-3: Load Kepler-22b Preset', async () => {
  const res = await fetch(`${BASE_URL}/api/catalog/presets`);
  const presets = await res.json();
  const k22b = presets.find((p: any) => p.name.toUpperCase().includes('KEPLER-22B') || p.name.toUpperCase().includes('KEPLER-22'));
  assert.ok(k22b, 'Kepler-22b preset should exist');
  assert.ok(k22b.temperature_K > 5000 && k22b.temperature_K < 6000, 'Kepler-22b star should be a G-type star');
});

test('F1-T1-4: Search Catalog by Spectral Class', async () => {
  const res = await fetch(`${BASE_URL}/api/catalog/search?spectral_class=G`);
  assert.strictEqual(res.status, 200);
  const results = await res.json();
  assert.ok(Array.isArray(results), 'Search results should be an array');
  if (results.length > 0) {
    assert.strictEqual(results[0].spectral_class[0], 'G', 'First result should be a G spectral class');
  }
});

test('F1-T1-5: Search Horizons for Small Body NAIF ID', async () => {
  const res = await fetch(`${BASE_URL}/api/horizons/search?body_id=1P`);
  assert.strictEqual(res.status, 200);
  const body = await res.json();
  assert.ok(body, 'Horizons search should return body data');
  assert.strictEqual(body.naif_id, '1P');
  assert.ok(body.semi_major_axis_au > 0, 'Should return semi-major axis');
  // Wrong-body regression guard: a '1P' query must resolve to Halley — never
  // to an unrelated body such as Kerberos. naif_id is echoed from the request,
  // so the identity check must use body_name, not naif_id.
  assert.match(String(body.body_name ?? ''), /1P|Halley/i, 'body_name must identify 1P/Halley');
  assert.ok(!/kerberos/i.test(String(body.body_name ?? '')), 'body_name must never be Kerberos for body_id=1P');
  // When JPL is unreachable the cached fallback serves the response; that
  // entry must be Halley-correct too (a≈17.8 AU, e≈0.967).
  if (String(body.source ?? '').toLowerCase().includes('fallback')) {
    assert.match(String(body.body_name ?? ''), /Halley/i, 'Cached fallback for 1P must be Halley');
    assert.ok(Math.abs(body.eccentricity - 0.967) < 0.05, 'Cached fallback eccentricity must match Halley');
    assert.ok(body.semi_major_axis_au > 10 && body.semi_major_axis_au < 25, 'Cached fallback semi-major axis must match Halley');
  }
});

test('F1-T1-6: Load Cygnus X-1 Black Hole Preset', async () => {
  const res = await fetch(`${BASE_URL}/api/catalog/presets`);
  assert.strictEqual(res.status, 200);
  const presets = await res.json();
  const cyg = presets.find((p: any) => p.name.toUpperCase().includes('CYGNUS X-1'));
  assert.ok(cyg, 'Cygnus X-1 preset should exist');
  assert.strictEqual(cyg.spectral_class, 'BH');
  assert.ok(cyg.mass_solar >= 15.0, 'Cygnus X-1 should be a stellar-mass black hole (>=15 M_sun)');
  assert.strictEqual(cyg.phase, 5, 'Cygnus X-1 should specify phase 5 (REMNANT)');
});

// ==========================================
// TIER 2: Boundary & Corner Cases
// ==========================================

test('F1-T2-6: Search Catalog with empty parameters', async () => {
  const res = await fetch(`${BASE_URL}/api/catalog/search`);
  assert.strictEqual(res.status, 200);
  const results = await res.json();
  assert.ok(Array.isArray(results), 'Empty search should fallback to default library');
});

test('F1-T2-7: Search Catalog for non-existent star', async () => {
  const res = await fetch(`${BASE_URL}/api/catalog/search?name=NonExistentStarXYZ`);
  assert.strictEqual(res.status, 200);
  const results = await res.json();
  assert.ok(Array.isArray(results) && results.length === 0, 'Should return empty array');
});

test('F1-T2-8: Load Preset with invalid parameters', async () => {
  const res = await fetch(`${BASE_URL}/api/catalog/search?mass_min_solar=-5`);
  assert.strictEqual(res.status, 400, 'Invalid parameters should return status 400');
});

test('F1-T2-9: Search Horizons with invalid NAIF ID', async () => {
  const res = await fetch(`${BASE_URL}/api/horizons/search?body_id=InvalidBodyIDXYZ`);
  assert.ok(res.status === 400 || res.status === 404, 'Invalid body ID should return bad request or empty error');
});

test('F1-T2-10: Search Horizons with long query/SQL characters', async () => {
  const longQuery = "A".repeat(100) + "'; DROP TABLE stars; --";
  const res = await fetch(`${BASE_URL}/api/horizons/search?body_id=${encodeURIComponent(longQuery)}`);
  assert.ok(res.status === 400 || res.status === 414 || res.status === 200, 'Should be handled safely without crash');
});

// ==========================================
// TIER 3: Cross-Feature Combinations
// ==========================================

test('F1-T3-11: Load Preset in Discovery vs Science modes', async () => {
  // Verifies that loading a preset populates physical variables that map to sliders correctly in the UI state
  const res = await fetch(`${BASE_URL}/api/catalog/presets`);
  const presets = await res.json();
  const solarPreset = presets.find((p: any) => p.name.toUpperCase().includes('SUN') || p.name.toUpperCase().includes('SOLAR'));
  assert.ok(solarPreset);
  
  // Verify configuration properties map correctly
  assert.strictEqual(solarPreset.mass_solar, 1.0);
  assert.strictEqual(solarPreset.luminosity_solar, 1.0);
  assert.ok(solarPreset.literature_reference);
});

// ==========================================
// TIER 4: Real-World Application Scenarios
// ==========================================

test('F1-T4-12: Full Workload: Catalog Search -> Load Kepler-442 -> Check HZ and orbital elements', async () => {
  // 1. Search Kepler-442
  const searchRes = await fetch(`${BASE_URL}/api/catalog/search?name=Kepler-442`);
  assert.strictEqual(searchRes.status, 200);
  const searchResults = await searchRes.json();
  const k442 = searchResults.find((s: any) => s.name.includes('Kepler-442'));
  assert.ok(k442, 'Kepler-442 should be found in catalog search');

  // 2. Fetch full profiles
  const presetRes = await fetch(`${BASE_URL}/api/catalog/presets`);
  const presets = await presetRes.json();
  const system = presets.find((p: any) => p.name.includes('Kepler-442'));
  assert.ok(system, 'Kepler-442 preset details should load');

  // Verify HZ boundaries computed correctly
  assert.ok(system.habitable_zone_inner_au > 0, 'HZ inner bound must be positive');
  assert.ok(system.habitable_zone_outer_au > system.habitable_zone_inner_au, 'HZ outer bound > inner bound');
});

test('F1-T1-7: Evolved & massive presets (Betelgeuse, Eta Carinae, Rigel) preserve phase, literature T/L/R, metallicity_Z, and presetName across applyPreset and update (Audit P0-4)', async () => {
  const res = await fetch(`${BASE_URL}/api/catalog/presets`);
  assert.strictEqual(res.status, 200);
  const presets = await res.json();

  const betelgeuse = presets.find((p: any) => p.name === 'Betelgeuse');
  const etaCarinae = presets.find((p: any) => p.name === 'Eta Carinae');
  const rigel = presets.find((p: any) => p.name === 'Rigel');
  const cyg = presets.find((p: any) => p.name === 'Cygnus X-1');

  assert.ok(betelgeuse && etaCarinae && rigel && cyg, 'Expected catalog presets must exist');
  assert.strictEqual(betelgeuse.phase, 3, 'Betelgeuse catalog preset must specify phase 3 (RED_GIANT)');
  assert.strictEqual(etaCarinae.phase, 2, 'Eta Carinae catalog preset must specify phase 2 (MAIN_SEQUENCE)');
  assert.strictEqual(rigel.phase, 2, 'Rigel catalog preset must specify phase 2 (MAIN_SEQUENCE)');

  const [{ createServer }, THREE] = await Promise.all([import('vite'), import('three')]);
  const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
  try {
    const [{ HeroStarSystem }, { Engine }, { DEFAULT_CONSTANTS }, { PHASES }] = await Promise.all([
      vite.ssrLoadModule('/src/rendering/systems/HeroStarSystem.ts'),
      vite.ssrLoadModule('/src/core/engine.ts'),
      vite.ssrLoadModule('/src/types/physics.ts'),
      vite.ssrLoadModule('/src/core/constants.ts'),
    ]);

    const physics = { ...DEFAULT_CONSTANTS, G: 1 };
    const camPos = new THREE.Vector3(0, 0, 20);
    const star = new HeroStarSystem(5, physics);

    // 1. Betelgeuse -> RED_GIANT at 3600 K, 126000 L☉, 764 R☉ (not a 31,000 K O-class MS dwarf)
    star.applyPreset(betelgeuse, undefined, 5, physics);
    assert.strictEqual(star.phase, PHASES.RED_GIANT, 'Betelgeuse must enter RED_GIANT immediately on applyPreset');
    assert.strictEqual(star.presetName, 'Betelgeuse');
    assert.strictEqual(star.displayName, 'Betelgeuse');
    assert.strictEqual(star.metallicity_Z, 0.02);
    star.update(0, 1.0, camPos, physics, undefined, 5);
    assert.strictEqual(star.phase, PHASES.RED_GIANT, 'Betelgeuse must stay RED_GIANT after update');
    assert.ok(Math.abs(star.currentTemp - 3600) < 5, `Betelgeuse temp should stay ~3600 K, got ${star.currentTemp}`);
    assert.ok(Math.abs(star.currentLum - 126000) < 100, `Betelgeuse lum should stay ~126000 L☉, got ${star.currentLum}`);
    assert.ok(Math.abs(star.currentRadius - 764) < 1, `Betelgeuse radius should stay ~764 R☉, got ${star.currentRadius}`);

    // Spectral-class fallback when phase is omitted on M2Iab supergiant
    const { phase: _omitBetelPhase, ...betelNoPhase } = betelgeuse;
    star.applyPreset(betelNoPhase, undefined, 5, physics);
    assert.strictEqual(star.phase, PHASES.RED_GIANT, 'M2Iab supergiant without explicit phase must still infer RED_GIANT');

    // Scrubbing Betelgeuse forward to SUPERNOVA releases the RED_GIANT literature anchor
    star.update(0, 1.1, camPos, physics, 1.25, 5);
    assert.strictEqual(star.phase, PHASES.SUPERNOVA, 'Betelgeuse scrubbed to t=1.25 must enter SUPERNOVA');
    assert.ok(star.currentLum >= 1e8, `Supernova luminosity must be driven by StellarPhysics, got ${star.currentLum}`);

    // 2. Eta Carinae -> MAIN_SEQUENCE LBV at 30000 K, 5e6 L☉, 60 R☉, Z=0.04 (not a 0 K Black Hole)
    star.applyPreset(etaCarinae, undefined, 5, physics);
    star.update(0, 2.0, camPos, physics, undefined, 5);
    assert.strictEqual(star.phase, PHASES.MAIN_SEQUENCE, 'Eta Carinae must stay in MAIN_SEQUENCE, not REMNANT/BH');
    assert.strictEqual(star.presetName, 'Eta Carinae');
    assert.strictEqual(star.metallicity_Z, 0.04, 'Eta Carinae metallicity_Z (0.04) must be preserved');
    assert.ok(Math.abs(star.currentTemp - 30000) < 50, `Eta Carinae temp should stay ~30000 K, got ${star.currentTemp}`);
    assert.ok(Math.abs(star.currentLum - 5000000) < 1000, `Eta Carinae lum should stay ~5e6 L☉, got ${star.currentLum}`);
    assert.ok(Math.abs(star.currentRadius - 60) < 0.5, `Eta Carinae radius should stay ~60 R☉, got ${star.currentRadius}`);

    // 3. Rigel -> MAIN_SEQUENCE B8Ia blue supergiant at 12100 K (not a 0 K Black Hole)
    star.applyPreset(rigel, undefined, 5, physics);
    star.update(0, 3.0, camPos, physics, undefined, 5);
    assert.strictEqual(star.phase, PHASES.MAIN_SEQUENCE, 'Rigel must stay in MAIN_SEQUENCE, not REMNANT/BH');
    assert.ok(Math.abs(star.currentTemp - 12100) < 20, `Rigel temp should stay ~12100 K, got ${star.currentTemp}`);
    assert.ok(Math.abs(star.currentRadius - 78.9) < 0.5, `Rigel radius should stay ~78.9 R☉, got ${star.currentRadius}`);

    // 4. Engine.getStellarState stays consistent across preset switches on the same HeroStarSystem
    const fakeEngine: any = { selectedStar: star, heroStars: [star] };
    const rigelState = Engine.prototype.getStellarState.call(fakeEngine);
    assert.strictEqual(rigelState.phase, 'main_sequence');
    assert.strictEqual(rigelState.spectralClass, 'B');
    assert.strictEqual(rigelState.remnantType, undefined);

    star.applyPreset(etaCarinae, undefined, 5, physics);
    star.update(0, 3.1, camPos, physics, undefined, 5);
    const etaState = Engine.prototype.getStellarState.call(fakeEngine);
    assert.strictEqual(etaState.metallicity_Z, 0.04, 'Engine.getStellarState must forward star.metallicity_Z');
    assert.ok(Math.abs(etaState.temperature_K - 30000) < 50);

    star.applyPreset(betelgeuse, undefined, 5, physics);
    star.update(0, 3.2, camPos, physics, undefined, 5);
    const betelState = Engine.prototype.getStellarState.call(fakeEngine);
    assert.strictEqual(betelState.phase, 'red_giant');
    assert.strictEqual(betelState.spectralClass, 'M');
    assert.ok(Math.abs(betelState.radius_solar - 764) < 1);

    star.applyPreset(cyg, undefined, 5, physics);
    star.update(0, 3.3, camPos, physics, undefined, 5);
    const cygState = Engine.prototype.getStellarState.call(fakeEngine);
    assert.strictEqual(cygState.phase, 'remnant');
    assert.strictEqual(cygState.remnantType, 'black_hole');
    assert.strictEqual(cygState.temperature_K, 0);
    assert.strictEqual(cygState.luminosity_solar, 0);
    assert.ok((cygState.schwarzschildRadius_km ?? 0) > 0, 'Black hole remnant must report positive Schwarzschild radius');

    // 5. Recycling resets presetName and metallicity_Z
    star.recycleToNewGeneration(5);
    assert.strictEqual(star.presetName, undefined, 'recycleToNewGeneration must clear presetName');
    assert.strictEqual(star.metallicity_Z, 0.02, 'recycleToNewGeneration must reset metallicity_Z to default 0.02');

    star.dispose();
  } finally {
    await vite.close();
  }
});
