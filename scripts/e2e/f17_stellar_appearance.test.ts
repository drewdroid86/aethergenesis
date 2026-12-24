import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { colorTempToRGB } from '../../src/physics/math';
import {
    createStellarSurfaceUniforms, updateStellarSurfaceUniforms,
    thermalPalette, THERMAL_PALETTE_MIN_K, THERMAL_PALETTE_MAX_K, THERMAL_PALETTE_SIZE,
    GRANULE_SCALE_MAIN_SEQUENCE, GRANULE_SCALE_RED_GIANT, GRANULE_SCALE_PROTOSTAR,
    computeStellarRotationRate, updateStellarRotationMatrix,
} from '../../src/rendering/stellarAppearance';
import {
    RemnantPhase, BLACK_HOLE_PRESETS, DEFAULT_BLACK_HOLE_PRESET, BH_MAX_SPIN,
    kerrIscoRadius, kerrHorizonRadius, blackHoleImpactParameter, blackHoleEmissionRadius,
    novikovThorneShape, novikovThorneTemperatureRatio, blackHoleDiskRedshift,
    kerrShadowProfile, BH_SHADOW_PROFILE_SAMPLES,
} from '../../src/simulation/phases/RemnantPhase';
import { DEFAULT_CONSTANTS } from '../../src/types/physics';
import {
    parseShotParam, formatShotFilename, createShotHook, SHOT_MIN_STABLE_FRAMES,
} from '../../src/utils/shotHook';
import { DYNAMICS_RATE } from '../../src/constants/simulation';
import { PHASES } from '../../src/core/constants';
import {
    computeStarFocusDistance,
    computeDefaultStarCameraOffset,
    snapCameraToTarget,
} from '../../src/utils/hooks/useStarSelection';
import { calculateRadarContacts } from '../../src/utils/navigationMath';
import type { HeroStarSystem } from '../../src/rendering/systems/HeroStarSystem';
import { createServer } from 'vite';
import {
    GEOMETRIES,
    HZ_INNER_AU_AT_UNIT_LUM,
    HZ_OUTER_AU_AT_UNIT_LUM,
} from '../../src/simulation/phases/geometries';
import {
    AsteroidBeltSystem,
    ASTEROID_BELT_CAPACITY,
    ASTEROID_BELT_TIER_COUNTS,
} from '../../src/rendering/systems/AsteroidBeltSystem';

const source = (path: string) => readFileSync(path, 'utf8');

test('F17: cool and hot stellar palettes follow temperature, including their limb colors', () => {
    const cool = createStellarSurfaceUniforms(3600); // Betelgeuse
    const hot = createStellarSurfaceUniforms(9940); // Sirius A
    assert.ok(cool.uColor.value.r > cool.uColor.value.b);
    assert.ok(hot.uColor.value.b > hot.uColor.value.r);
    for (const palette of [cool, hot]) {
        const { x: red, y: green, z: blue } = palette.uLimbDarkening.value;
        assert.ok(red < green && green < blue, 'limb darkens more strongly at shorter wavelengths');
        const coolRatio = palette.uCoolColor.value.b / palette.uCoolColor.value.r;
        const hotRatio = palette.uHotColor.value.b / palette.uHotColor.value.r;
        assert.ok(hotRatio > coolRatio, 'granules and lanes must be different temperatures');
    }
    assert.ok(cool.uLimbDarkening.value.z > hot.uLimbDarkening.value.z, 'hot limbs retain more blue');
});

test('F17: temperature updates reuse objects, ignore invalid input, and stay bounded', () => {
    const uniforms = createStellarSurfaceUniforms(3600);
    const colors = [uniforms.uColor.value, uniforms.uHotColor.value, uniforms.uCoolColor.value];
    const limb = uniforms.uLimbDarkening.value;
    for (const temperature of [1000, 2400, 3600, 5778, 9940, 20000, 40000, 1e9]) {
        updateStellarSurfaceUniforms(uniforms, temperature);
        assert.equal(uniforms.uColor.value, colors[0]);
        assert.equal(uniforms.uHotColor.value, colors[1]);
        assert.equal(uniforms.uCoolColor.value, colors[2]);
        assert.equal(uniforms.uLimbDarkening.value, limb);
        for (const value of [...colors.flatMap(c => c.toArray()), ...limb.toArray()]) {
            assert.ok(Number.isFinite(value) && value >= 0 && value <= 1);
        }
        assert.ok(limb.toArray().every(c => c < 1), 'no completely black limb');
    }
    const snapshot = JSON.stringify(uniforms);
    for (const invalid of [NaN, Infinity, -1, 0]) updateStellarSurfaceUniforms(uniforms, invalid);
    assert.equal(JSON.stringify(uniforms), snapshot);
    updateStellarSurfaceUniforms(uniforms, uniforms.uTemperatureK.value);
    assert.equal(JSON.stringify(uniforms), snapshot, 'unchanged temperature is idempotent');
});

test('F17: thermal palette preserves the existing linear-light blackbody colors', () => {
    assert.equal(thermalPalette.colorSpace, THREE.SRGBColorSpace);
    assert.equal(thermalPalette.minFilter, THREE.LinearFilter);
    assert.equal(thermalPalette.image.width, THERMAL_PALETTE_SIZE);
    const bytes = thermalPalette.image.data;
    assert.ok(bytes instanceof Uint8Array);
    for (const i of [0, 8, 20, THERMAL_PALETTE_SIZE - 1]) {
        const temperatureK = THREE.MathUtils.lerp(THERMAL_PALETTE_MIN_K, THERMAL_PALETTE_MAX_K, i / (THERMAL_PALETTE_SIZE - 1));
        const expected = colorTempToRGB(temperatureK);
        const decoded = new THREE.Color().setRGB(bytes[i * 4] / 255, bytes[i * 4 + 1] / 255, bytes[i * 4 + 2] / 255, THREE.SRGBColorSpace);
        for (const channel of ['r', 'g', 'b'] as const) assert.ok(Math.abs(expected[channel] - decoded[channel]) < 0.005);
        assert.equal(bytes[i * 4 + 3], 255);
    }
});

test('F17: both black-hole disk images share the temperature palette and shadow scale', () => {
    const phase = new RemnantPhase(21.2);
    const parent = new THREE.Group();
    phase.init(parent);
    phase.update(0.016, 12, new THREE.Vector3(0, 3, 8), DEFAULT_CONSTANTS, 1.55, false, 1);
    const disk = phase.blackHoleGroup.getObjectByName('bhDisk') as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
    const wrap = phase.blackHoleGroup.getObjectByName('bhWrap') as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
    for (const mesh of [disk, wrap]) {
        assert.equal(mesh.material.uniforms.uThermalPalette.value, thermalPalette);
        // One g drives colour and brightness; the primary and the wrap
        // image run the same evaluation so the over/under arcs match.
        assert.ok(mesh.material.fragmentShader.includes('float temperatureK = uPeakTemperatureK * tRatio * freqShift'));
        assert.ok(mesh.material.fragmentShader.includes('float beaming = pow(doppler, 3.0)'));
        assert.ok(mesh.material.fragmentShader.includes('smoothstep(uInner, uInner + 0.05, dist)'));
    }
    assert.equal(disk.scale.x, wrap.scale.x);
    assert.equal(disk.material.blending, THREE.NormalBlending);
    phase.dispose();
    assert.equal(parent.children.length, 0);
});

// Gargantua report, Phase 1: fake Kerr on the existing disk + wrap images.
const near = (actual: number, expected: number, tol: number, label: string) =>
    assert.ok(Math.abs(actual - expected) <= tol, `${label}: ${actual} vs ${expected}`);

test('F17: Kerr ISCO and horizon follow Bardeen-Press-Teukolsky', () => {
    near(kerrIscoRadius(0), 6, 1e-9, 'ISCO a=0');
    near(kerrIscoRadius(0.6), 3.829, 1e-3, 'ISCO a=0.6 (film)');
    near(kerrIscoRadius(0.9), 2.321, 1e-3, 'ISCO a=0.9');
    near(kerrIscoRadius(0.998), 1.237, 1e-3, 'ISCO a=0.998');
    near(kerrIscoRadius(5), kerrIscoRadius(BH_MAX_SPIN), 1e-12, 'spin clamps to the physical limit');
    near(kerrHorizonRadius(0), 2, 1e-12, 'horizon a=0');
    near(kerrHorizonRadius(0.6), 1.8, 1e-12, 'horizon a=0.6');
});

test('F17: disk impact parameter maps back to the emitting radius', () => {
    near(blackHoleEmissionRadius(Math.sqrt(27)), 3, 1e-9, 'shadow limb b_c is the photon sphere');
    near(blackHoleEmissionRadius(1), 3, 1e-9, 'inside the shadow clamps to the photon sphere');
    for (const r of [3.5, 3.829, 6, 12, 21.6]) {
        near(blackHoleEmissionRadius(blackHoleImpactParameter(r)), r, 1e-9, `round trip r=${r}`);
    }
    // Film ISCO sits just outside the limb (thin dark gap); a=0 leaves a wide one.
    const filmGap = blackHoleImpactParameter(kerrIscoRadius(0.6)) / Math.sqrt(27);
    near(filmGap, 1.066, 2e-3, 'film gap edge in b_c');
    near(blackHoleImpactParameter(6) / Math.sqrt(27), 1.414, 2e-3, 'Schwarzschild gap edge in b_c');
});

test('F17: Novikov-Thorne profile is zero at the ISCO and peaks at 49/36 r_in', () => {
    const rin = kerrIscoRadius(0.6);
    assert.equal(novikovThorneShape(rin, rin), 0);
    assert.equal(novikovThorneShape(rin * 0.9, rin), 0, 'no disk inside the ISCO');
    near(novikovThorneTemperatureRatio((49 / 36) * rin, rin), 1, 1e-12, 'peak');
    for (const k of [1.2, 1.3, 1.42, 1.6]) {
        assert.ok(novikovThorneTemperatureRatio(k * rin, rin) < 1, `peak beats r=${k} r_in`);
    }
    // Outer mesh edge (b ≈ 21.7 r_g): about half the peak, ~2.8 kK at film's 5.8 kK.
    const outer = novikovThorneTemperatureRatio(blackHoleEmissionRadius(4.8 / (1.15 / Math.sqrt(27))), rin);
    assert.ok(outer > 0.4 && outer < 0.6, `outer temperature ratio ${outer}`);
});

test('F17: Cunningham redshift matches the Schwarzschild ISCO numbers and the Doppler dial', () => {
    const b = blackHoleImpactParameter(6);
    near(blackHoleDiskRedshift(6, 0, b, 1), 1.414, 2e-3, 'approaching edge-on');
    near(blackHoleDiskRedshift(6, 0, b, -1), 0.471, 2e-3, 'receding edge-on');
    near(blackHoleDiskRedshift(6, 0, b, 0), Math.sqrt(0.5), 1e-9, 'face-on: gravitational + transverse only');
    near(blackHoleDiskRedshift(6, 0, b, 1, 0), blackHoleDiskRedshift(6, 0, b, -1, 0), 1e-12, 'strength 0 is symmetric');
    const film = BLACK_HOLE_PRESETS.film.dopplerStrength;
    const filmRatio = blackHoleDiskRedshift(6, 0, b, 1, film) / blackHoleDiskRedshift(6, 0, b, -1, film);
    assert.ok(filmRatio > 1 && filmRatio < 1.6, `film limb ratio ${filmRatio} stays near symmetric`);
});

test('F17: film is the default Gargantua look; physics is a switch', () => {
    assert.equal(DEFAULT_BLACK_HOLE_PRESET, 'film');
    assert.deepEqual(BLACK_HOLE_PRESETS.film, { spin: 0.6, dopplerStrength: 0.4, peakTemperatureK: 5800, showJets: false });
    assert.equal(BLACK_HOLE_PRESETS.physics.dopplerStrength, 1);
    assert.ok(BLACK_HOLE_PRESETS.physics.spin > 0.9 && BLACK_HOLE_PRESETS.physics.spin <= BH_MAX_SPIN);

    const phase = new RemnantPhase(21.2);
    const parent = new THREE.Group();
    phase.init(parent);
    phase.update(0.016, 12, new THREE.Vector3(0, 3, 8), DEFAULT_CONSTANTS, 1.55, false, 1);
    const disk = phase.blackHoleGroup.getObjectByName('bhDisk') as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
    const wrap = phase.blackHoleGroup.getObjectByName('bhWrap') as THREE.Mesh<THREE.BufferGeometry, THREE.ShaderMaterial>;
    const jets = phase.blackHoleGroup.children.filter((c) => (c as THREE.Mesh).material === (phase as any).bhJetMaterial);
    assert.equal(jets.length, 2, 'north and south jets exist');
    assert.equal(phase.blackHolePreset, 'film');
    assert.ok(jets.every((j) => !j.visible), 'film Gargantua has no jets');
    for (const mesh of [disk, wrap]) {
        near(mesh.material.uniforms.uSpin.value, 0.6, 0, 'film spin');
        near(mesh.material.uniforms.uIscoRg.value, kerrIscoRadius(0.6), 1e-12, 'film ISCO');
        near(mesh.material.uniforms.uPeakTemperatureK.value, 5800, 0, 'film peak temperature');
    }

    phase.setBlackHolePreset('physics');
    assert.equal(phase.blackHolePreset, 'physics');
    assert.ok(jets.every((j) => j.visible), 'physics preset shows jets');
    for (const mesh of [disk, wrap]) {
        near(mesh.material.uniforms.uDopplerStrength.value, 1, 0, 'physics Doppler');
        near(mesh.material.uniforms.uIscoRg.value, kerrIscoRadius(BLACK_HOLE_PRESETS.physics.spin), 1e-12, 'physics ISCO');
    }
    phase.setBlackHolePreset('nonsense' as any);
    assert.equal(phase.blackHolePreset, 'physics', 'unknown preset is ignored');
    phase.dispose();
});

test('F17: all shared-surface phases wire the temperature palette', () => {
    for (const phase of ['MainSequence', 'RedGiant', 'Protostar']) {
        const code = source(`src/simulation/phases/${phase}Phase.ts`);
        assert.ok(code.includes('...this.surfaceUniforms'));
        assert.ok(code.includes('updateStellarSurfaceUniforms(this.surfaceUniforms,'));
    }
    const shader = source('src/shaders/starSurface.frag.glsl');
    assert.ok(shader.includes('uLimbDarkening * (1.0 - mu)'));
    assert.ok(shader.includes('uHotColor * 1.18'));
});

test('F17: display grade follows output conversion and never lifts the shadow', () => {
    const pipeline = source('src/rendering/pipeline.ts');
    const output = pipeline.indexOf('this.composer.addPass(this.outputPass)');
    const grade = pipeline.indexOf('this.composer.addPass(this.gradePass)');
    assert.ok(output > pipeline.indexOf('this.composer.addPass(this.cinematicPass)'));
    assert.ok(grade > output);
    assert.ok(pipeline.includes('this.gradePass.material.toneMapped = false'));
    assert.ok(pipeline.includes('this.gradePass.dispose()'));
    const cinematic = source('src/shaders/cinematic.frag.glsl');
    assert.ok(!cinematic.includes('color += grain'));
    assert.ok(!cinematic.includes('float vignette'));
    const shader = source('src/shaders/grade.frag.glsl');
    assert.ok(shader.includes('smoothstep(0.02, 0.15,'));
    assert.ok(shader.includes('0.004 * grainMask'));
});

test('F17: Kerr shadow profile is a D that only cuts into the b_c circle', () => {
    assert.equal(BH_SHADOW_PROFILE_SAMPLES, 17);
    assert.ok(Array.from(kerrShadowProfile(0, Math.PI / 2)).every((r) => r === 1), 'spin 0 is the Schwarzschild circle');
    for (const spin of [0.6, 0.95, 0.998]) {
        const p = Array.from(kerrShadowProfile(spin, Math.PI / 2));
        assert.equal(p.length, BH_SHADOW_PROFILE_SAMPLES);
        near(Math.max(...p), 1, 1e-9, `a=${spin}: outline touches the core limb`);
        assert.ok(p.every((r) => r > 0.8 && r <= 1 + 1e-9), `a=${spin}: radii stay inside the core sphere`);
    }
    // Film spin: modest (~2%), the reason Interstellar used a = 0.6.
    assert.ok(Math.min(...kerrShadowProfile(0.6, Math.PI / 2)) > 0.97, 'film D stays subtle');
    // Near-maximal spin, edge-on: the prograde side (ψ = 0) is a near-vertical
    // chord, so its horizontal reach ρ cos ψ holds while ψ grows; the receding
    // side (ψ = π) is round, so its reach falls away.
    const hi = kerrShadowProfile(0.998, Math.PI / 2);
    const step = Math.PI / (BH_SHADOW_PROFILE_SAMPLES - 1);
    const reach = (k: number) => hi[k] * Math.abs(Math.cos(k * step));
    const last = BH_SHADOW_PROFILE_SAMPLES - 1;
    for (const k of [1, 2]) {
        const prograde = reach(k) / reach(0);
        const receding = reach(last - k) / reach(last);
        assert.ok(prograde > 0.97, `prograde chord at k=${k}: ${prograde}`);
        assert.ok(prograde > receding, `prograde side flatter than receding at k=${k}: ${prograde} vs ${receding}`);
    }
    assert.ok(reach(last - 2) / reach(last) < 0.95, `receding side is round: ${reach(last - 2) / reach(last)}`);
    // Face-on the outline is nearly round whatever the spin.
    assert.ok(Math.min(...kerrShadowProfile(0.95, 0.05)) > 0.98, 'face-on stays round');
});

test('F17: cinematic pass draws the D outline and an n = 1 sub-ring from the hole spin', () => {
    const cinematic = source('src/shaders/cinematic.frag.glsl');
    assert.ok(cinematic.includes('uniform float uShadowProfile[17]'));
    assert.ok(cinematic.includes('float rS = rE * shadowProfileAt(dirN)'));
    assert.ok(cinematic.includes('horizonMask = smoothstep(rS - edge, rS, dist)'));
    assert.ok(cinematic.includes('float dRing = dist - rS'), 'knife-edge ring follows the D');
    assert.ok(cinematic.includes('abs(dist - rS * 1.075)'), 'n = 1 sub-ring sits just outside');
    assert.ok(cinematic.includes('if (dist < rE) theta = 2.0 * rE - dist'), 'the cut side mirrors light outward, continuous at the core edge');
    const pipeline = source('src/rendering/pipeline.ts');
    assert.ok(pipeline.includes('kerrShadowProfile(spin, inclination, profile)'));
    assert.ok(pipeline.includes("getObjectByName('bhDisk')"), 'spin comes from the disk preset');
    assert.ok(pipeline.includes('crossVectors(normal, toCamera)'), 'D faces the approaching limb');
});

test('F17: ?shot query parser and filename formatter', () => {
    assert.equal(parseShotParam(''), null);
    assert.equal(parseShotParam('?seed=abc'), null);
    assert.equal(parseShotParam('?shot=false'), null);
    assert.equal(parseShotParam('?shot=OFF'), null);
    assert.equal(parseShotParam('?shot=no'), null);

    assert.deepEqual(parseShotParam('?shot'), { delayMs: 0 });
    assert.deepEqual(parseShotParam('?shot='), { delayMs: 0 });
    assert.deepEqual(parseShotParam('?shot=true'), { delayMs: 0 });
    assert.deepEqual(parseShotParam('?shot=0'), { delayMs: 0 });
    assert.deepEqual(parseShotParam('?shot=1'), { delayMs: 1000 });
    assert.deepEqual(parseShotParam('?foo=bar&shot=2.5'), { delayMs: 2500 });
    assert.deepEqual(parseShotParam('?shot=-3'), { delayMs: 0 });
    assert.deepEqual(parseShotParam('?shot=invalid'), { delayMs: 0 });

    const fixedDate = new Date('2026-12-17T05:30:00.123Z');
    const filename = formatShotFilename(fixedDate);
    assert.equal(filename, 'aethergenesis-shot-2026-12-17T05-30-00-123Z.png');
    assert.ok(!filename.includes(':'), 'filename must be filesystem-safe across OSes');
});

test('F17: ?shot hook waits for stable frames + optional delay, renders composer before readback, and captures once', () => {
    assert.equal(createShotHook(''), null, 'disabled when ?shot is absent');

    const callOrder: string[] = [];
    const captures: { dataUrl: string; filename: string }[] = [];
    const samplePng = 'data:image/png;base64,iVBORw0KGgo=';
    const fixedDate = new Date('2026-12-17T06:00:00.000Z');

    const hook = createShotHook('?shot=1.5', {
        minFrames: 3,
        createDate: () => fixedDate,
        onCapture: (dataUrl, filename) => {
            callOrder.push('download');
            captures.push({ dataUrl, filename });
        },
    });
    assert.ok(hook, 'hook activates for ?shot=1.5');
    assert.equal(SHOT_MIN_STABLE_FRAMES, 15);

    const target = {
        appTime: 4.25,
        pipeline: {
            render(appTime: number, delta: number) {
                callOrder.push(`pipeline.render(${appTime},${delta})`);
            },
        },
        renderer: {
            domElement: {
                width: 0,
                height: 0,
                toDataURL(type?: string) {
                    callOrder.push(`toDataURL(${type})`);
                    return samplePng;
                },
            },
        },
    };

    // Zero-size canvas frames are ignored until layout produces a backing store.
    assert.equal(hook.onFrame(target, 100), false);
    assert.equal(hook.captured, false);

    target.renderer.domElement.width = 1280;
    target.renderer.domElement.height = 720;

    // Wait for minFrames (3) AND delayMs (1500ms from first valid frame at t=1000).
    assert.equal(hook.onFrame(target, 1000), false);
    assert.equal(hook.onFrame(target, 1500), false);
    assert.equal(hook.onFrame(target, 2400), false); // 3 frames reached, only 1400ms elapsed
    assert.equal(captures.length, 0);

    // Threshold met at t=2500 -> forces full composer render then synchronous readback.
    assert.equal(hook.onFrame(target, 2500), true);
    assert.equal(hook.captured, true);
    assert.deepEqual(callOrder, [
        'pipeline.render(4.25,0)',
        'toDataURL(image/png)',
        'download',
    ]);
    assert.deepEqual(captures, [{
        dataUrl: samplePng,
        filename: 'aethergenesis-shot-2026-12-17T06-00-00-000Z.png',
    }]);

    // Subsequent frames are no-ops (one-shot).
    assert.equal(hook.onFrame(target, 3000), false);
    assert.equal(captures.length, 1);

    // Cancelled hook never captures.
    const cancelled = createShotHook('?shot', { minFrames: 1, onCapture: () => { throw new Error('must not fire'); } });
    assert.ok(cancelled);
    cancelled.cancel();
    assert.equal(cancelled.onFrame(target, 0), false);

    // Wiring & preserveDrawingBuffer invariants.
    const engineSrc = source('src/core/engine.ts');
    assert.ok(!engineSrc.includes('preserveDrawingBuffer'), 'must not flip preserveDrawingBuffer globally');
    const simSrc = source('src/utils/hooks/useSimulation.ts');
    assert.ok(simSrc.includes('createShotHook(window.location.search)'));
    assert.ok(simSrc.includes('shotHook.onFrame(engine)'));
    assert.ok(simSrc.includes('shotHook?.cancel()'));
});

test('F17: Stage 1 per-star rotation rates, orthogonal Matrix3 updater, and red-giant granule scale', () => {
    const sunRate = computeStellarRotationRate('main_sequence', 1.0);
    const proximaRate = computeStellarRotationRate('main_sequence', 0.122);
    const siriusRate = computeStellarRotationRate('main_sequence', 2.063);
    const rgRate = computeStellarRotationRate('red_giant', 1.5);
    const protoRate = computeStellarRotationRate('protostar', 1.0);

    for (const rate of [sunRate, proximaRate, siriusRate, rgRate, protoRate]) {
        assert.ok(Number.isFinite(rate) && rate > 0, `rotation rate must be positive and finite: ${rate}`);
    }
    assert.ok(siriusRate > sunRate, 'stars above Kraft break rotate faster than solar-type dwarfs');
    assert.ok(sunRate > rgRate, 'expanded red giants rotate more slowly than main-sequence dwarfs');
    assert.ok(Number.isFinite(computeStellarRotationRate('main_sequence', NaN)));
    assert.ok(Number.isFinite(computeStellarRotationRate('red_giant', -5)));

    const ratio = GRANULE_SCALE_RED_GIANT / GRANULE_SCALE_MAIN_SEQUENCE;
    assert.ok(ratio >= 4 && ratio <= 6, `red giant granule scale ratio ${ratio} must be 4-6x`);
    assert.ok(GRANULE_SCALE_PROTOSTAR > 0);

    const mat = new THREE.Matrix3();
    updateStellarRotationMatrix(mat, 0);
    const identity = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    mat.elements.forEach((v, idx) => near(v, identity[idx], 1e-12, `identity[${idx}]`));

    const angle = Math.PI / 3;
    updateStellarRotationMatrix(mat, angle);
    near(mat.determinant(), 1, 1e-12, 'pure rotation matrix preserves volume');
    const rotated = new THREE.Vector3(1, 0, 0).applyMatrix3(mat);
    near(rotated.length(), 1, 1e-12, 'preserves unit vector length');
    // uRotationMatrix * pos rotates by -angle around Y so surface features co-rotate with corona (theta - angle)
    near(rotated.x, Math.cos(angle), 1e-12, 'rotated x');
    near(rotated.y, 0, 1e-12, 'rotated y');
    near(rotated.z, -Math.sin(angle), 1e-12, 'rotated z');

    updateStellarRotationMatrix(mat, NaN);
    mat.elements.forEach((v, idx) => near(v, identity[idx], 1e-12, `NaN fallback identity[${idx}]`));
});

test('F17: Stage 1 starSurface shader implements domain rotation, 3D F2-F1 granulation, temperature gating, and honest lowDetail', () => {
    const shader = source('src/shaders/starSurface.frag.glsl');

    assert.ok(shader.includes('uniform float uTemperatureK;'));
    assert.ok(shader.includes('uniform float uGranuleScale;'));
    assert.ok(shader.includes('uniform mat3 uRotationMatrix;'));

    // Domain rotation + ~15% convective +Y evolution (0.042 vs old 0.28)
    assert.ok(shader.includes('uRotationMatrix * vLocalPosition'));
    assert.ok(shader.includes('uTime * 0.042'));
    assert.ok(!shader.includes('uTime * 0.28'));

    // 3D Worley F2-F1 reusing hash() instead of thresholded FBM granulation
    assert.ok(shader.includes('worleyGranulation('));
    assert.ok(shader.includes('hash(cell)'));
    assert.ok(shader.includes('sqrt(d2) - sqrt(d1)'));
    assert.ok(!shader.includes('granulation = fbm('));

    // Honest lowDetail: no constant flattening; contrast derived from existing noise
    assert.ok(!shader.includes('granulation = 0.5'));
    assert.ok(!shader.includes('fineCell = 0.5'));
    assert.ok(shader.includes('cellContrast = smoothstep(0.18, 0.62, n2)'));

    // Spots & faculae fade smoothly over 6200-7800 K
    assert.ok(shader.includes('smoothstep(6200.0, 7800.0, uTemperatureK)'));
    assert.ok(shader.includes('* magneticActivity'));
    assert.ok(shader.includes('15.0 / max(uGranuleScale, 0.25)'));
});

test('F17: Stage 1 corona glowFS animates with surface rate and phases wire all Stage 1 uniforms', () => {
    const stellar = source('src/rendering/shaders/stellar.ts');
    assert.ok(stellar.includes('export const glowFS = resolveIncludes('));
    assert.ok(stellar.includes('#include <noise>'));
    assert.ok(stellar.includes('uniform float uTime;'));
    assert.ok(stellar.includes('uniform float uRotationRate;'));
    assert.ok(stellar.includes('uniform float uLowDetail;'));
    assert.ok(stellar.includes('uTime * uRotationRate'));
    assert.ok(stellar.includes('noise_3d('));
    assert.ok(stellar.includes('0.10 * streamerAmount'));
    assert.ok(stellar.includes('if (streamerAmount > 0.001)'));
    assert.ok(stellar.includes('mix(0.61, fullStreamers, streamerAmount)'));

    for (const phase of ['MainSequence', 'RedGiant', 'Protostar']) {
        const code = source(`src/simulation/phases/${phase}Phase.ts`);
        assert.ok(code.includes('uGranuleScale:'), `${phase}: binds uGranuleScale`);
        assert.ok(code.includes('uRotationMatrix:'), `${phase}: binds uRotationMatrix`);
        assert.ok(code.includes('updateStellarRotationMatrix('), `${phase}: updates rotation matrix`);
        assert.ok(code.includes('computeStellarRotationRate('), `${phase}: computes per-star rotation rate`);
    }

    for (const coronaPhase of ['MainSequence', 'RedGiant']) {
        const code = source(`src/simulation/phases/${coronaPhase}Phase.ts`);
        assert.ok(code.includes('uRotationRate: { value: this.rotationRate }'), `${coronaPhase}: shares surface rotation rate with corona`);
        assert.ok(code.includes('.uniforms.uTime.value = appTime'), `${coronaPhase}: updates corona uTime`);
        assert.ok(code.includes('.uniforms.uLowDetail.value = lowDetailVal'), `${coronaPhase}: updates corona uLowDetail`);
    }
});

test('F17: clean-load timescale defaults to slow orbital motion with steady cosmic age', () => {
    assert.ok(DYNAMICS_RATE.orbital > 0 && DYNAMICS_RATE.orbital < DYNAMICS_RATE.cosmic);
    assert.equal(DYNAMICS_RATE.orbital, 0.04);

    // Over 60 real seconds in orbital mode, planets visibly advance (~2.4 yr) while cosmicAge stays steady.
    const seconds = 60;
    const dynYr = seconds * DYNAMICS_RATE.orbital;
    const cosmicAgeAfter60s = 5.0 + (seconds * DYNAMICS_RATE.orbital) / 1e9;
    assert.ok(dynYr >= 2.0, `Expected visible orbital progress after 60s, got ${dynYr} yr`);
    assert.equal(cosmicAgeAfter60s.toFixed(2), '5.00', 'cosmicAge must not race in orbital mode');

    const engineSrc = source('src/core/engine.ts');
    assert.ok(engineSrc.includes("timeScale: TimeScaleMode = 'orbital';"));
    assert.ok(engineSrc.includes('delta * DYNAMICS_RATE.orbital'));

    const simSrc = source('src/utils/hooks/useSimulation.ts');
    assert.ok(simSrc.includes("useState<TimeScaleMode>('orbital')"));

    const keysSrc = source('src/utils/hooks/useKeyboardShortcuts.ts');
    assert.ok(keysSrc.includes("prev === 'orbital' ? 'cosmic' : prev === 'cosmic' ? 'realtime' : 'orbital'"));
});

test('F17: clean-load framing, Focus-3x, Reset, and star tracking keep hero star centered', () => {
    const sol = {
        phase: PHASES.MAIN_SEQUENCE,
        baseRadius: 0.8,
        currentRadius: 1.0,
        position: new THREE.Vector3(0, 0, 0),
        blackHoleFocusOffset: () => null,
    } as unknown as HeroStarSystem;
    const giant = {
        phase: PHASES.RED_GIANT,
        baseRadius: 0.8,
        currentRadius: 50,
        position: new THREE.Vector3(10, 0, -5),
        blackHoleFocusOffset: () => null,
    } as unknown as HeroStarSystem;

    near(computeStarFocusDistance(sol), 6.0, 1e-9, 'solar focus distance');
    assert.ok(computeStarFocusDistance(giant) > 100, 'red giant focus stays outside expanded envelope');

    const cam = new THREE.PerspectiveCamera(75, 16 / 9, 0.1, 8000);
    const defaultOffset = computeDefaultStarCameraOffset(sol, cam);
    near(defaultOffset.length(), 6.0, 1e-6, 'default offset length matches focus distance');
    assert.ok(defaultOffset.y > 0, 'default offset elevates above ecliptic');

    const dampingDuringUpdates: boolean[] = [];
    const fakeControls = {
        enableDamping: true,
        target: new THREE.Vector3(999, -200, 450),
        update() {
            dampingDuringUpdates.push(this.enableDamping);
        },
    } as any;

    // Focus 3 times in a row from lost/panned positions.
    for (const lostPos of [
        new THREE.Vector3(400, 120, -300),
        new THREE.Vector3(-250, -80, 190),
        new THREE.Vector3(0, 500, 0),
    ]) {
        cam.position.copy(lostPos);
        fakeControls.target.copy(lostPos).add(new THREE.Vector3(50, 0, 50));
        snapCameraToTarget(cam, fakeControls, sol.position, defaultOffset);
        assert.equal(fakeControls.enableDamping, true, 'damping restored after snap');
        near(fakeControls.target.distanceTo(sol.position), 0, 1e-9, 'target locked on star');
        near(cam.position.distanceTo(sol.position), 6.0, 1e-6, 'camera at framed distance');
        assert.ok(cam.position.toArray().every(Number.isFinite), 'camera coordinates finite');
    }
    assert.deepEqual(dampingDuringUpdates, [false, false, false], 'damping disabled during every snap to clear inertia');

    const selectionSrc = source('src/utils/hooks/useStarSelection.ts');
    assert.ok(selectionSrc.includes('selectedStarRef.current ?? engine?.heroStars[0] ?? null'));
    const keysSrc = source('src/utils/hooks/useKeyboardShortcuts.ts');
    assert.ok(keysSrc.includes('resetCamera();'), '[R] shortcut routes through resetCamera');
    const simSrc = source('src/utils/hooks/useSimulation.ts');
    assert.ok(simSrc.includes('controls.saveState()'), 'clean load saves framed hero star state');
    assert.ok(simSrc.includes('engine.camera.position.add(_trackDelta)'), 'camera tracks moving focus star');
    assert.ok(simSrc.includes('controls.target.add(_trackDelta)'), 'controls target tracks moving focus star');
    assert.ok(simSrc.includes('engine.selectedStar = initialHero;'), 'clean load selects heroStars[0] on engine');
    assert.ok(simSrc.includes('setSelectedStar(initialHero);'), 'clean load selects heroStars[0] in React state');
    const engineSrc = source('src/core/engine.ts');
    assert.ok(engineSrc.includes('if (this.heroStars.length === 0)'), 'heroStars[0] anchored at origin');
    assert.ok(engineSrc.includes('star.position.set(0, 0, 0)'), 'heroStars[0] placed at origin');
});

test('F17: exposure, bloom, photosphere HDR, corona, and diffraction prevent white blowout', () => {
    const engineSrc = source('src/core/engine.ts');
    const expMatch = engineSrc.match(/toneMappingExposure\s*=\s*([0-9.]+)/);
    assert.ok(expMatch && Number(expMatch[1]) < 1.0, 'default exposure pulled below 1.0');

    const pipelineSrc = source('src/rendering/pipeline.ts');
    const threshMatch = pipelineSrc.match(/_bloomThreshold\s*=\s*([0-9.]+)/);
    const strengthMatch = pipelineSrc.match(/_bloomStrength\s*=\s*([0-9.]+)/);
    const radiusMatch = pipelineSrc.match(/_bloomRadius\s*=\s*([0-9.]+)/);
    assert.ok(threshMatch && Number(threshMatch[1]) > 1.0, 'bloom threshold raised above 1.0');
    assert.ok(strengthMatch && Number(strengthMatch[1]) <= 0.35, 'bloom strength pulled back');
    assert.ok(radiusMatch && Number(radiusMatch[1]) <= 0.18, 'bloom radius tightened');

    const surface = source('src/shaders/starSurface.frag.glsl');
    assert.ok(surface.includes('uHotColor * 1.18'));
    assert.ok(surface.includes('uCoolColor * 0.22'));

    const stellar = source('src/rendering/shaders/stellar.ts');
    assert.ok(stellar.includes('0.065'));
    assert.ok(stellar.includes('col * 0.95'));

    const ms = source('src/simulation/phases/MainSequencePhase.ts');
    assert.ok(ms.includes('opacity * 0.04'));
});

test('F17: tactical radar default range (500) detects galaxy stars and keeps nearest 24', () => {
    const cam = new THREE.PerspectiveCamera();
    cam.position.set(0, 0, 0);
    cam.lookAt(0, 0, -1);
    cam.updateMatrixWorld();

    const stars: HeroStarSystem[] = [];
    for (let i = 0; i < 30; i++) {
        const dist = i < 5 ? 420 + i * 5 : 120 + i * 8;
        stars.push({
            position: new THREE.Vector3(dist, 0, 0),
            currentTemp: 5778,
            physicsId: `star-${i}`,
            visible: true,
            t: 0.5,
        } as unknown as HeroStarSystem);
    }

    const contacts = calculateRadarContacts(cam, stars, null);
    assert.equal(contacts.length, 24, 'capped at 24 nearest contacts');
    assert.ok(contacts[0].distance < contacts[contacts.length - 1].distance, 'sorted nearest-first');
    assert.equal(contacts[0].id, 'star-5', 'nearest star at 160 units ranks first despite array order');

    const deckSrc = source('src/ui/navigation/NavigationDeck.tsx');
    assert.ok(deckSrc.includes('useState(500)'), 'NavigationDeck defaults radar range to 500');
    const radarSrc = source('src/ui/navigation/TacticalRadar.tsx');
    assert.ok(radarSrc.includes('rangeAU = 500'), 'TacticalRadar defaults rangeAU to 500');
});

test('F17 (F1): habitable-zone annulus is coplanar 192-tri RingGeometry, default OFF, fades smoothly, rescales >5% lum, hides in lowDetail', async () => {
    // 1. Shared geometry check: 192 triangles, XZ ecliptic coplanar, unit-lum Kopparapu radii
    const hzGeo = GEOMETRIES.habitableZone;
    const index = hzGeo.getIndex();
    assert.ok(index, 'GEOMETRIES.habitableZone must be indexed RingGeometry');
    assert.equal(index.count / 3, 192, 'HZ RingGeometry must be 192 triangles (down from 1024-tri TorusGeometry)');

    const pos = hzGeo.getAttribute('position');
    let minR = Infinity;
    let maxR = -Infinity;
    for (let i = 0; i < pos.count; i++) {
        const x = pos.getX(i);
        const y = pos.getY(i);
        const z = pos.getZ(i);
        assert.ok(Math.abs(y) < 1e-6, `HZ vertex ${i} must lie in XZ ecliptic (y=${y})`);
        const r = Math.hypot(x, z);
        if (r < minR) minR = r;
        if (r > maxR) maxR = r;
    }
    near(minR, HZ_INNER_AU_AT_UNIT_LUM, 1e-5, 'HZ inner radius = sqrt(1/1.1)');
    near(maxR, HZ_OUTER_AU_AT_UNIT_LUM, 1e-5, 'HZ outer radius = sqrt(1/0.53)');

    // 2. Runtime phase behavior via Vite SSR loader (resolves ?raw GLSL imports)
    const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
    try {
        const { MainSequencePhase, computeHabitableZoneScale } = await vite.ssrLoadModule('/src/simulation/phases/MainSequencePhase.ts');
        const { GEOMETRIES: ssrGeometries } = await vite.ssrLoadModule('/src/simulation/phases/geometries.ts');
        const parent = new THREE.Group();
        const phase = new MainSequencePhase(1.0, 0.8);
        phase.init(parent);
        phase.show();

        const hzMesh: THREE.Mesh = phase.hzMesh;
        const hzMat = hzMesh.material as THREE.ShaderMaterial;

        assert.equal(hzMesh.geometry, ssrGeometries.habitableZone, 'hzMesh must share GEOMETRIES.habitableZone');
        assert.equal(hzMesh.rotation.x, 0, 'hzMesh must have no X tilt');
        assert.equal(hzMesh.rotation.y, 0, 'hzMesh must have no random Y tilt');
        assert.equal(hzMesh.rotation.z, 0, 'hzMesh must have no random Z tilt');
        near(hzMesh.scale.x, 12.0, 1e-6, 'Sol (1 L_sun) HZ scale matches 12 u/AU');
        near(hzMesh.scale.x * HZ_INNER_AU_AT_UNIT_LUM, Math.sqrt(1 / 1.1) * 12, 1e-5, 'Sol rIn scene units');
        near(hzMesh.scale.x * HZ_OUTER_AU_AT_UNIT_LUM, Math.sqrt(1 / 0.53) * 12, 1e-5, 'Sol rOut scene units');

        // Material & shader contracts
        assert.equal(hzMat.blending, THREE.AdditiveBlending);
        assert.equal(hzMat.depthWrite, false);
        assert.equal(hzMat.side, THREE.DoubleSide);
        assert.equal(hzMat.transparent, true);
        assert.equal(hzMat.customProgramCacheKey(), 'main_sequence_hz_material_v1');
        assert.ok(hzMat.fragmentShader.includes('smoothstep(0.0, 0.12'));
        assert.ok(hzMat.fragmentShader.includes('smoothstep(0.05, 0.35, abs(dot(viewDir, planeNormal)))'));
        assert.ok(hzMat.fragmentShader.includes('mix(uColor, vec3(0.45, 0.85, 0.55), 0.35)'));
        assert.ok(!hzMat.fragmentShader.includes('00ff88'));

        // Default OFF after show() and update(showHabitableZone = false)
        assert.equal(hzMesh.visible, false, 'HZ must default OFF after show()');
        phase.update(0.1, 1.0, new THREE.Vector3(0, 5, 10), DEFAULT_CONSTANTS, 0.5, false, 5778, 1.0, false);
        assert.equal(hzMesh.visible, false, 'HZ must remain OFF when gate is false');
        assert.equal(hzMat.uniforms.uOpacity.value, 0);

        // Reveal fade (~0.4s)
        phase.update(0.2, 1.2, new THREE.Vector3(0, 5, 10), DEFAULT_CONSTANTS, 0.5, false, 5778, 1.0, true);
        assert.equal(hzMesh.visible, true);
        near(hzMat.uniforms.uOpacity.value, 0.5, 1e-4, 'half-faded at 0.2s of 0.4s');
        phase.update(0.25, 1.45, new THREE.Vector3(0, 5, 10), DEFAULT_CONSTANTS, 0.5, false, 5778, 1.0, true);
        near(hzMat.uniforms.uOpacity.value, 1.0, 1e-4, 'full reveal after >=0.4s');

        // Smooth distance fade across 25..35u
        phase.update(0.016, 1.5, new THREE.Vector3(0, 0, 20), DEFAULT_CONSTANTS, 0.5, false, 5778, 1.0, true);
        near(hzMat.uniforms.uOpacity.value, 1.0, 1e-4, 'full opacity inside 25u');
        phase.update(0.016, 1.52, new THREE.Vector3(0, 0, 30), DEFAULT_CONSTANTS, 0.5, false, 5778, 1.0, true);
        near(hzMat.uniforms.uOpacity.value, 0.5, 1e-4, 'midpoint distance fade at 30u');
        phase.update(0.016, 1.54, new THREE.Vector3(0, 0, 36), DEFAULT_CONSTANTS, 0.5, false, 5778, 1.0, true);
        assert.equal(hzMat.uniforms.uOpacity.value, 0, 'faded to 0 beyond 35u');
        assert.equal(hzMesh.visible, false, 'hidden beyond 35u');

        // Rescale only when currentLum drifts > 5%
        const scaleBefore = hzMesh.scale.x;
        phase.update(0.016, 1.6, new THREE.Vector3(0, 5, 10), DEFAULT_CONSTANTS, 0.5, false, 5778, 1.03, true);
        assert.equal(hzMesh.scale.x, scaleBefore, '3% lum drift must not trigger rescale');
        phase.update(0.016, 1.62, new THREE.Vector3(0, 5, 10), DEFAULT_CONSTANTS, 0.5, false, 5778, 1.12, true);
        near(hzMesh.scale.x, computeHabitableZoneScale(1.12), 1e-6, '12% lum drift must rescale HZ');

        // lowDetail hides HZ entirely
        phase.update(0.016, 1.64, new THREE.Vector3(0, 5, 10), DEFAULT_CONSTANTS, 0.5, true, 5778, 1.12, true);
        assert.equal(hzMesh.visible, false, 'lowDetail must hide HZ entirely');
        assert.equal(hzMat.uniforms.uOpacity.value, 0);

        // Dispose must not dispose shared GEOMETRIES.habitableZone
        let sharedGeoDisposed = false;
        const origDispose = ssrGeometries.habitableZone.dispose.bind(ssrGeometries.habitableZone);
        ssrGeometries.habitableZone.dispose = () => { sharedGeoDisposed = true; };
        try {
            phase.dispose();
            assert.equal(sharedGeoDisposed, false, 'MainSequencePhase.dispose must never dispose shared HZ geometry');
        } finally {
            ssrGeometries.habitableZone.dispose = origDispose;
        }
    } finally {
        await vite.close();
    }

    // Engine & UI gate wiring checks
    const msSrc = source('src/simulation/phases/MainSequencePhase.ts');
    assert.ok(!msSrc.includes('0x00ff88'), 'pure neon 0x00ff88 must be removed from MainSequencePhase');
    const engineSrc = source('src/core/engine.ts');
    assert.ok(engineSrc.includes('showHabitableZone: boolean = false;'), 'Engine HZ gate defaults OFF');
    const appSrc = source('src/components/AetherGenesis.tsx');
    assert.ok(appSrc.includes('engineRef.current.showHabitableZone = showHabitableZoneOverlay || isAstrobiologyOpen;'));
    const keysSrc = source('src/utils/hooks/useKeyboardShortcuts.ts');
    assert.ok(keysSrc.includes("case 'h':") && keysSrc.includes('setShowHabitableZoneOverlay'));
});

test('F17 (F1): habitable-zone annulus inner/outer radii match PlanetarySystem at L = 0.0007 L_sun and L = 1 L_sun', async () => {
    const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
    try {
        const {
            MainSequencePhase,
            computeHabitableZoneBounds,
            computeHabitableZoneScale,
        } = await vite.ssrLoadModule('/src/simulation/phases/MainSequencePhase.ts');

        const parent = new THREE.Group();
        const phase = new MainSequencePhase(1.0, 0.8);
        phase.init(parent);
        phase.show();

        const hzMesh: THREE.Mesh = phase.hzMesh;
        const hzMat = hzMesh.material as THREE.ShaderMaterial;

        // Vertex shader remaps the shared RingGeometry inner edge via uInnerRadiusLocal
        assert.ok(hzMat.uniforms.uInnerRadiusLocal, 'hzMat must expose uInnerRadiusLocal uniform');
        assert.ok(hzMat.vertexShader.includes('uniform float uInnerRadiusLocal;'));
        assert.ok(hzMat.vertexShader.includes('mix(uInnerRadiusLocal,'));

        const planetarySystemBoundsAU = (lum: number) => ({
            innerAU: Math.sqrt(Math.max(0.001, lum / 1.1)),
            outerAU: Math.sqrt(Math.max(0.001, lum / 0.53)),
        });

        // 1. Common path: L = 1.0 L_sun unchanged
        const solExpected = planetarySystemBoundsAU(1.0);
        near(solExpected.innerAU, 0.9534625892, 1e-6, 'Sol PlanetarySystem rIn AU');
        near(solExpected.outerAU, 1.3736056395, 1e-6, 'Sol PlanetarySystem rOut AU');
        near(computeHabitableZoneScale(1.0), 12.0, 1e-6, 'Sol uniform scale = 12');
        near(hzMesh.scale.x, 12.0, 1e-6, 'Sol mesh scale');
        near(hzMat.uniforms.uInnerRadiusLocal.value, HZ_INNER_AU_AT_UNIT_LUM, 1e-6, 'Sol inner local radius unchanged');
        near((hzMesh.scale.x * hzMat.uniforms.uInnerRadiusLocal.value) / 12, solExpected.innerAU, 1e-6, 'Sol rendered rIn AU');
        near((hzMesh.scale.x * HZ_OUTER_AU_AT_UNIT_LUM) / 12, solExpected.outerAU, 1e-6, 'Sol rendered rOut AU');

        // 2. Low-luminosity split-clamp regime: L = 0.0007 L_sun
        // PlanetarySystem: rIn = sqrt(0.001) ≈ 0.031623 AU, rOut = sqrt(0.0007 / 0.53) ≈ 0.036342 AU
        const lowExpected = planetarySystemBoundsAU(0.0007);
        near(lowExpected.innerAU, 0.0316227766, 1e-6, 'L=0.0007 PlanetarySystem rIn AU');
        near(lowExpected.outerAU, 0.0363421892, 1e-6, 'L=0.0007 PlanetarySystem rOut AU');

        phase.update(0.016, 1.0, new THREE.Vector3(0, 2, 5), DEFAULT_CONSTANTS, 0.5, false, 2900, 0.0007, true);
        const lowBounds = computeHabitableZoneBounds(0.0007);
        near(lowBounds.innerAU, lowExpected.innerAU, 1e-6, 'L=0.0007 helper rIn AU');
        near(lowBounds.outerAU, lowExpected.outerAU, 1e-6, 'L=0.0007 helper rOut AU');
        near(hzMesh.scale.x, lowBounds.scale, 1e-6, 'L=0.0007 mesh scale');
        near((hzMesh.scale.x * hzMat.uniforms.uInnerRadiusLocal.value) / 12, lowExpected.innerAU, 1e-6, 'L=0.0007 rendered rIn AU matches PlanetarySystem');
        near((hzMesh.scale.x * HZ_OUTER_AU_AT_UNIT_LUM) / 12, lowExpected.outerAU, 1e-6, 'L=0.0007 rendered rOut AU matches PlanetarySystem');

        // 3. Ultra-low-luminosity both-clamped regime: L = 0.0002 L_sun
        // PlanetarySystem: rIn = rOut = sqrt(0.001) ≈ 0.031623 AU
        const ultraLowExpected = planetarySystemBoundsAU(0.0002);
        phase.update(0.016, 1.1, new THREE.Vector3(0, 2, 5), DEFAULT_CONSTANTS, 0.5, false, 2500, 0.0002, true);
        const renderedUltraInAU = (hzMesh.scale.x * hzMat.uniforms.uInnerRadiusLocal.value) / 12;
        const renderedUltraOutAU = (hzMesh.scale.x * HZ_OUTER_AU_AT_UNIT_LUM) / 12;
        near(renderedUltraInAU, ultraLowExpected.innerAU, 1e-6, 'L=0.0002 rendered rIn AU matches PlanetarySystem');
        near(renderedUltraOutAU, ultraLowExpected.outerAU, 1e-6, 'L=0.0002 rendered rOut AU matches PlanetarySystem');
        assert.ok(renderedUltraInAU <= renderedUltraOutAU + 1e-9, 'annulus must never invert');

        phase.dispose();
    } finally {
        await vite.close();
    }
});


test('F17 (F2): asteroid belt uses 12 u/AU (24-42u), 3000 capacity with tier .count switching, carbonaceous albedo, uStarColor, 0.4-1.3 scale', () => {
    const scene = new THREE.Scene();
    const belt = new AsteroidBeltSystem(scene);
    const rings = (belt as any).rings as { mesh: THREE.InstancedMesh; mid: number; maxCount: number }[];
    const mat = (belt as any).material as THREE.ShaderMaterial;

    // 3000 allocated once; default high tier active = 2600 (208k tris at 80 tris/rock)
    const allocatedTotal = rings.reduce((sum, r) => sum + r.maxCount, 0);
    assert.equal(allocatedTotal, ASTEROID_BELT_CAPACITY);
    assert.equal(ASTEROID_BELT_CAPACITY, 3000);
    const sumActive = () => rings.reduce((sum, r) => sum + r.mesh.count, 0);
    assert.equal(sumActive(), ASTEROID_BELT_TIER_COUNTS.high);
    assert.equal(sumActive(), 2600);

    // Non-rebuilding tier switching via .count
    const origMeshes = rings.map(r => r.mesh);
    const origMatrices = rings.map(r => r.mesh.instanceMatrix);
    belt.setPerformanceTier('medium');
    assert.equal(sumActive(), 900, 'medium/phone tier draws 900 instances (72k tris)');
    belt.setPerformanceTier('low');
    assert.equal(sumActive(), 300, 'low tier draws 300 instances (within 0-300)');
    belt.setLowDetail(true);
    assert.equal(sumActive(), 0, 'distant lowDetail draws 0 instances');
    belt.setLowDetail(false);
    belt.setPerformanceTier('ultra');
    assert.equal(sumActive(), 2600, 'ultra desktop tier draws 2600 instances (208k tris)');
    rings.forEach((r, idx) => {
        assert.equal(r.mesh, origMeshes[idx], 'tier changes must not rebuild InstancedMesh');
        assert.equal(r.mesh.instanceMatrix, origMatrices[idx], 'tier changes must not rebuild instanceMatrix');
    });

    // Band radii in 24-42u (2.0-3.5 AU * 12) and instance scale in [0.4, 1.3]
    const matrix = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    for (const ring of rings) {
        for (let i = 0; i < ring.maxCount; i++) {
            ring.mesh.getMatrixAt(i, matrix);
            matrix.decompose(pos, quat, scale);
            const r = Math.hypot(pos.x, pos.y, pos.z);
            assert.ok(r >= 23.8 && r <= 42.3, `asteroid radius ${r} must lie in 24-42u (2.0-3.5 AU * 12)`);
            assert.ok(scale.x >= 0.4 - 1e-5 && scale.x <= 1.3 + 1e-5, `instance scale ${scale.x} must lie in [0.4, 1.3]`);
        }
    }

    // Material contracts: opaque, cache key _v2, carbonaceous mix, albedo * 0.55, uStarColor from colorTempToRGB
    assert.equal(mat.transparent, false, 'belt material stays opaque');
    assert.equal(mat.customProgramCacheKey(), 'asteroid_belt_material_v2');
    assert.ok(mat.fragmentShader.includes('albedo *= 0.55;'));
    assert.ok(mat.fragmentShader.includes('smoothstep(0.65, 0.85, family)'));
    assert.ok(mat.fragmentShader.includes('uniform vec3 uStarColor;'));
    assert.ok(!mat.fragmentShader.includes('sunCol'), 'hardcoded sunCol must be replaced by uStarColor');

    const starColorRef = mat.uniforms.uStarColor.value as THREE.Color;
    belt.update(1.0, new THREE.Vector3(), 1.0, 3200);
    assert.equal(mat.uniforms.uStarColor.value, starColorRef, 'uStarColor updates in-place');
    const coolExpected = colorTempToRGB(3200);
    near(starColorRef.r, coolExpected.r, 1e-5, 'cool star red channel');
    near(starColorRef.b, coolExpected.b, 1e-5, 'cool star blue channel');
    belt.update(2.0, new THREE.Vector3(), 1.0, 12000);
    assert.ok(starColorRef.b > starColorRef.r, 'hot star shifts uStarColor blue');

    belt.dispose();

    const engineSrc = source('src/core/engine.ts');
    assert.ok(engineSrc.includes('new AsteroidBeltSystem(this.scene, ASTEROID_BELT_CAPACITY, initialTier)'));
    assert.ok(engineSrc.includes('this.asteroidBeltSystem.setVisible(!focusedBlackHole && focusedPlanetaryPhase)'));
    assert.ok(engineSrc.includes('this.asteroidBeltSystem.update(this.dynamicsTimeYears,'));
    assert.ok(engineSrc.includes('this.asteroidBeltSystem.setPerformanceTier(tier)'));
});

test('F17 (A1): SupernovaPhase low-mass planetary nebula uses desaturated OIII shell and H-alpha ejecta fringe', async () => {
    const snSrc = source('src/simulation/phases/SupernovaPhase.ts');
    assert.ok(!snSrc.includes('0x00ffaa'), 'neon 0x00ffaa must be removed from SupernovaPhase');

    const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
    try {
        const {
            SupernovaPhase,
            LOW_MASS_SHELL_OIII_COLOR,
            LOW_MASS_EJECTA_HALPHA_COLOR,
        } = await vite.ssrLoadModule('/src/simulation/phases/SupernovaPhase.ts');

        const parent = new THREE.Group();
        const sn = new SupernovaPhase(1.0, 0.8);
        sn.init(parent);
        sn.update(0.016, 1.0, new THREE.Vector3(0, 0, 20), DEFAULT_CONSTANTS, 1.35, false, 1.0);

        const shellColor = (sn.snRing.material as THREE.ShaderMaterial).uniforms.uColor.value as THREE.Color;
        const ejectaColor = sn.ejectaMat.uniforms.uColor.value as THREE.Color;

        near(shellColor.r, 0.35, 1e-6, 'OIII shell r');
        near(shellColor.g, 0.85, 1e-6, 'OIII shell g');
        near(shellColor.b, 0.72, 1e-6, 'OIII shell b');
        near(shellColor.r, LOW_MASS_SHELL_OIII_COLOR.r, 1e-6, 'shell matches OIII constant');

        near(ejectaColor.r, LOW_MASS_EJECTA_HALPHA_COLOR.r, 1e-6, 'ejecta matches H-alpha fringe constant');
        near(ejectaColor.g, LOW_MASS_EJECTA_HALPHA_COLOR.g, 1e-6, 'ejecta g');
        near(ejectaColor.b, LOW_MASS_EJECTA_HALPHA_COLOR.b, 1e-6, 'ejecta b');
        assert.ok(ejectaColor.r > ejectaColor.g && ejectaColor.r > ejectaColor.b, 'H-alpha fringe is red-dominant');

        sn.dispose();
    } finally {
        await vite.close();
    }
});


