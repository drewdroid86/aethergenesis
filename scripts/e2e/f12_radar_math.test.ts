import test from 'node:test';
import assert from 'node:assert';
import * as THREE from 'three';
import { calculateRadarContacts } from '../../src/utils/navigationMath.ts';
import type { HeroStarSystem } from '../../src/rendering/systems/HeroStarSystem.ts';

// ==========================================
// F12: Tactical radar mirror fix.
// The old yaw transform had determinant -1 (a reflection), mirroring
// left/right. These pin the true-rotation contract (determinant +1):
// relX > 0 = camera-right, relY < 0 = ahead (screen y points down).
// Pure math — no server needed.
// ==========================================

function cameraFacing(target: THREE.Vector3): THREE.PerspectiveCamera {
  const cam = new THREE.PerspectiveCamera();
  cam.position.set(0, 0, 0);
  cam.lookAt(target);
  cam.updateMatrixWorld();
  return cam;
}

function starAt(x: number, y: number, z: number, id: string): HeroStarSystem {
  return {
    position: new THREE.Vector3(x, y, z),
    currentTemp: 5778,
    physicsId: id,
  } as unknown as HeroStarSystem;
}

test('F12-1: facing -Z, a star at +X plots camera-right (relX > 0)', () => {
  const cam = cameraFacing(new THREE.Vector3(0, 0, -1));
  const contacts = calculateRadarContacts(cam, [starAt(10, 0, 0, 'f12-right')], null, 100);
  assert.equal(contacts.length, 1);
  assert.ok(contacts[0].relX > 0, `star at +X must plot right, got relX=${contacts[0].relX}`);
});

test('F12-2: facing +X, a star directly ahead plots up-screen (relY < 0)', () => {
  const cam = cameraFacing(new THREE.Vector3(1, 0, 0));
  const contacts = calculateRadarContacts(cam, [starAt(10, 0, 0, 'f12-ahead')], null, 100);
  assert.equal(contacts.length, 1);
  assert.ok(contacts[0].relY < 0, `star ahead must plot up-screen, got relY=${contacts[0].relY}`);
});

test('F12-3: calculateRadarContacts prefers star.displayName when present', () => {
  const cam = cameraFacing(new THREE.Vector3(0, 0, -1));
  const namedStar = {
    position: new THREE.Vector3(10, 0, 0),
    currentTemp: 3600,
    physicsId: 'star-betelgeuse-uuid',
    displayName: 'Betelgeuse',
  } as unknown as HeroStarSystem;
  const contacts = calculateRadarContacts(cam, [namedStar], null, 100);
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].name, 'Betelgeuse');
});

test('F12-4: SpatialLabelsLayer projects all visible stars before sorting (no pre-sort break)', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync('src/ui/navigation/SpatialLabelsLayer.tsx', 'utf8');
  assert.doesNotMatch(
    src,
    /if\s*\(\s*projected\.length\s*>=\s*maxLabels\s*\*\s*3\s*\)\s*break/,
    'SpatialLabelsLayer must not break out of projection loop before sorting by selected/distance'
  );
  assert.match(src, /s\.displayName/, 'SpatialLabelsLayer should prefer star displayName');
});

test('F12-5: useSimulation stops engine on fatal tick error and syncs cosmicAge on global scrub start', async () => {
  const { readFileSync } = await import('node:fs');
  const src = readFileSync('src/utils/hooks/useSimulation.ts', 'utf8');
  assert.match(
    src,
    /console\.error\('\[AetherGenesis\] Tick callback error:', err\);\s*engine\.stop\(\);\s*setFatalError/,
    'Tick callback error handler must call engine.stop() before setFatalError'
  );
  assert.match(
    src,
    /wrappedOnGlobalScrubStart[\s\S]*?onGlobalScrubStart\(e\);\s*if\s*\(engineRef\.current\)\s*\{\s*engineRef\.current\.cosmicAge\s*=\s*cosmicAgeRef\.current;/,
    'wrappedOnGlobalScrubStart must sync engineRef.current.cosmicAge after onGlobalScrubStart(e)'
  );
});

test('F12-6: InspectPanel uses LIFECYCLE_MAX for aria-valuenow and all clipboard writes catch rejections', async () => {
  const { readFileSync } = await import('node:fs');
  const inspectSrc = readFileSync('src/ui/InspectPanel.tsx', 'utf8');
  assert.match(
    inspectSrc,
    /selectedStar\.t\s*\/\s*STELLAR_CONSTANTS\.PHASE_BOUNDARIES\.LIFECYCLE_MAX/,
    'InspectPanel slider aria-valuenow must divide by LIFECYCLE_MAX'
  );
  const clipboardFiles = [
    'src/ui/InspectPanel.tsx',
    'src/ui/Hud.tsx',
    'src/ui/AstrobiologyPanel.tsx',
    'src/ui/navigation/AttitudeIndicator.tsx',
    'src/ui/navigation/YouAreHereBadge.tsx',
  ];
  for (const file of clipboardFiles) {
    const content = readFileSync(file, 'utf8');
    const calls = content.match(/navigator\.clipboard\??\.writeText\(.+?\)\.then\([\s\S]*?\)\s*\.catch\(/g) || [];
    const total = (content.match(/clipboard\??\.writeText\(/g) || []).length;
    assert.ok(total > 0 && calls.length === total, `${file} must guard every clipboard.writeText promise with .catch()`);
  }
});
