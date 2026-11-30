import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import { colorTempToRGB } from '../../src/physics/math';
import {
    createStellarSurfaceUniforms, updateStellarSurfaceUniforms,
    thermalPalette, THERMAL_PALETTE_MIN_K, THERMAL_PALETTE_MAX_K, THERMAL_PALETTE_SIZE,
} from '../../src/rendering/stellarAppearance';
import {
    RemnantPhase, BLACK_HOLE_PRESETS, DEFAULT_BLACK_HOLE_PRESET, BH_MAX_SPIN,
    kerrIscoRadius, kerrHorizonRadius, blackHoleImpactParameter, blackHoleEmissionRadius,
    novikovThorneShape, novikovThorneTemperatureRatio, blackHoleDiskRedshift,
} from '../../src/simulation/phases/RemnantPhase';
import { DEFAULT_CONSTANTS } from '../../src/types/physics';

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
    assert.ok(shader.includes('uHotColor * 1.65'));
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
