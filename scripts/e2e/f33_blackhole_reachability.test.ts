import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import * as THREE from 'three';
import { createServer } from 'vite';
import {
    BH_DISK_TILT_X,
    BH_FOCUS_ELEVATION_RAD,
    blackHoleFocusOffsetFromDisk,
    blackHoleShadowRadius,
} from '../../src/simulation/phases/RemnantPhase.ts';
import { BH_CORE_FILL } from '../../src/simulation/phases/RemnantPhase.ts';
import { BH_DISK_INNER, BH_DISK_OUTER } from '../../src/simulation/phases/geometries.ts';

function smoothstep(edge0: number, edge1: number, x: number): number {
    const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
    return t * t * (3 - 2 * t);
}

function makeMockPipeline(Pipeline: any, width: number, height: number) {
    const pipeline = Object.create(Pipeline.prototype);
    const uBlackHoleScreenPos = { value: new THREE.Vector2(0.5, 0.5) };
    const uBlackHoleRadius = { value: 0 };
    const uLensingStrength = { value: 0 };
    const uAspectRatio = { value: 1.0 };
    Object.assign(pipeline, {
        _tempV: new THREE.Vector3(),
        _screenPos: new THREE.Vector2(0.5, 0.5),
        _viewportAspect: width / height,
        _viewportHeight: height,
        lensingStrength: 0,
        _bloomStrength: 0.28,
        _bloomRadius: 0.14,
        _bloomThreshold: 1.18,
        bloomPass: {
            threshold: 1.18,
            strength: 0.28,
            radius: 0.14,
            resolution: new THREE.Vector2(width, height),
        },
        composer: { setSize: () => {} },
        cinematicPass: {
            uniforms: {
                uShockwave: { value: 0 },
                uLensingStrength,
                uBlackHoleScreenPos,
                uBlackHoleRadius,
                uAspectRatio,
            },
        },
    });
    return pipeline;
}

function tiltedDiskNormal(): THREE.Vector3 {
    return new THREE.Vector3(0, 1, 0).applyAxisAngle(new THREE.Vector3(1, 0, 0), BH_DISK_TILT_X).normalize();
}

test('F33-1: old (0, 9, 24) encounter offset at 75 deg FOV yields screenRadius ~0.02924 (< 0.05) and new pixel gate is smooth & device-independent', async () => {
    const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
    try {
        const mod = await vite.ssrLoadModule('/src/rendering/pipeline.ts');
        const {
            BH_LENS_MIN_RADIUS_PX,
            BH_LENS_FULL_RADIUS_PX,
            blackHoleScreenRadius,
            blackHoleShadowRadiusPx,
            blackHoleCinematicTarget,
        } = mod;

        assert.equal(BH_LENS_MIN_RADIUS_PX, 8, 'lower pixel bound must be 8 px');
        assert.equal(BH_LENS_FULL_RADIUS_PX, 24, 'full pixel bound must be 24 px');

        const oldDist = Math.hypot(0, 9, 24);
        const oldScreenRadius = blackHoleScreenRadius(21.2, 1, oldDist, 75);
        assert.ok(
            Math.abs(oldScreenRadius - 0.029235) < 1e-4,
            `expected actual screenRadius ~0.029235 at fov=75 & (0,9,24), got ${oldScreenRadius}`
        );
        assert.ok(oldScreenRadius < 0.05, 'old (0,9,24) framing fell below the old 0.05 height-fraction gate');

        // Shadow radius in pixels scales linearly with viewport height
        assert.ok(Math.abs(blackHoleShadowRadiusPx(0.05, 800) - 40) < 1e-9);
        assert.equal(blackHoleShadowRadiusPx(NaN, 800), 0);

        // Smooth pixel gate: 0 at or below 8 px (and NaN), strictly increasing inside (8, 24), 1 at >= 24 px
        for (const r of [0, 6, 8, -5, NaN]) {
            assert.equal(blackHoleCinematicTarget(r), 0, `expected gate 0 at rPx=${r}`);
        }
        const t10 = blackHoleCinematicTarget(10);
        const t16 = blackHoleCinematicTarget(16);
        const t22 = blackHoleCinematicTarget(22);
        assert.ok(t10 > 0 && t10 < t16 && t16 < t22 && t22 < 1, `expected smooth ramp across (8, 24), got ${t10}, ${t16}, ${t22}`);
        assert.equal(blackHoleCinematicTarget(24), 1);
        assert.equal(blackHoleCinematicTarget(40), 1);
    } finally {
        await vite.close();
    }
});

test('F33-2: portrait-aware encounter framing activates cinematic layer and keeps disk centered & unclipped across viewports', async () => {
    const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
    try {
        const [{ Pipeline }, { PHASES }] = await Promise.all([
            vite.ssrLoadModule('/src/rendering/pipeline.ts'),
            vite.ssrLoadModule('/src/core/constants.ts'),
        ]);

        const viewports: Array<[string, number, number]> = [
            ['Pixel 9 Pro portrait', 412, 915],
            ['Small phone portrait', 360, 800],
            ['Narrow phone portrait', 320, 740],
            ['Pixel landscape', 915, 412],
            ['Tablet portrait', 768, 1024],
            ['Desktop HD', 1280, 720],
            ['Desktop FHD', 1920, 1080],
            ['Ultrawide', 2560, 1080],
        ];

        const normal = tiltedDiskNormal();
        const blackHole = {
            phase: PHASES.REMNANT,
            mass: 21.2,
            position: new THREE.Vector3(0, 0, 0),
            scale: new THREE.Vector3(1, 1, 1),
            isSupernovaFlashing: false,
        };

        for (const [label, w, h] of viewports) {
            const aspect = w / h;
            const offset = blackHoleFocusOffsetFromDisk(21.2, 1, normal, 75, aspect);
            const camera = new THREE.PerspectiveCamera(75, aspect, 0.1, 8000);
            camera.position.copy(offset);
            camera.lookAt(0, 0, 0);
            camera.updateMatrixWorld();

            // Check all 64 samples of outer disk ring stay inside NDC bounds & in front of camera
            let maxAbsX = 0;
            let maxAbsY = 0;
            let minViewZ = Infinity;
            const sample = new THREE.Vector3();
            for (let i = 0; i < 64; i++) {
                const a = (i / 64) * Math.PI * 2;
                sample.set(Math.cos(a) * BH_DISK_OUTER, 0, Math.sin(a) * BH_DISK_OUTER);
                sample.applyAxisAngle(new THREE.Vector3(1, 0, 0), BH_DISK_TILT_X);
                sample.applyMatrix4(camera.matrixWorldInverse);
                minViewZ = Math.min(minViewZ, -sample.z);
                sample.applyMatrix4(camera.projectionMatrix);
                maxAbsX = Math.max(maxAbsX, Math.abs(sample.x));
                maxAbsY = Math.max(maxAbsY, Math.abs(sample.y));
            }
            assert.ok(minViewZ > 1.0, `${label}: disk front edge too close (minViewZ=${minViewZ.toFixed(2)})`);
            assert.ok(maxAbsX <= 0.95, `${label}: disk horizontally clipped (maxAbsX=${maxAbsX.toFixed(3)})`);
            assert.ok(maxAbsY <= 0.95, `${label}: disk vertically clipped (maxAbsY=${maxAbsY.toFixed(3)})`);

            // Verify low elevation keeps oblique plateau >= 0.99
            const sinElev = Math.abs(offset.clone().normalize().dot(normal));
            const elevRad = Math.asin(Math.min(1, sinElev));
            const oblique = 1 - smoothstep(0.18, 0.94, sinElev);
            assert.ok(Math.abs(elevRad - BH_FOCUS_ELEVATION_RAD) < 1e-3, `${label}: elevation ${elevRad} !== ${BH_FOCUS_ELEVATION_RAD}`);
            assert.ok(oblique >= 0.99, `${label}: oblique ${oblique} must stay on plateau >= 0.99`);

            // Verify both over-arc and under-arc inner peak (r=1.30) clear the bhCore limb at Desktop HD and Pixel portrait
            if (label === 'Desktop HD' || label === 'Pixel 9 Pro portrait') {
                const dist = offset.length();
                const rCore = BH_DISK_INNER * BH_CORE_FILL;
                const coreTopNdc = (rCore / Math.sqrt(dist * dist - rCore * rCore)) / Math.tan((75 * Math.PI) / 360);
                const camLocal = offset.clone().applyAxisAngle(new THREE.Vector3(1, 0, 0), -BH_DISK_TILT_X);
                const camXZLen = Math.hypot(camLocal.x, camLocal.z);
                const camX = camLocal.x / camXZLen;
                const camZ = camLocal.z / camXZLen;
                const rPeak = 1.30;
                const inner = 1 - smoothstep(BH_DISK_INNER * 1.04, BH_DISK_INNER * 3.15, rPeak);
                const curl = 0.5 + 0.5 * inner;
                const lift = (0.48 * curl + 1.05 * inner) * BH_DISK_INNER * oblique;
                const gathered = Math.max(rPeak * (1 - 0.05 * curl), BH_DISK_INNER * 1.06);

                const overPt = new THREE.Vector3(-camX * gathered, lift, -camZ * gathered)
                    .applyAxisAngle(new THREE.Vector3(1, 0, 0), BH_DISK_TILT_X)
                    .project(camera);
                const underPt = new THREE.Vector3(-camX * gathered, -lift, -camZ * gathered)
                    .applyAxisAngle(new THREE.Vector3(1, 0, 0), BH_DISK_TILT_X)
                    .project(camera);

                assert.ok(overPt.y / coreTopNdc > 1.0, `${label}: over-arc buried behind core (${(overPt.y / coreTopNdc).toFixed(2)})`);
                assert.ok(underPt.y / coreTopNdc < -1.0, `${label}: under-arc buried behind core (${(underPt.y / coreTopNdc).toFixed(2)})`);
            }

            // Step Pipeline.updateLensing across 12 frames
            const pipeline = makeMockPipeline(Pipeline, w, h);
            pipeline.setSize(w, h);
            for (let i = 0; i < 12; i++) {
                pipeline.updateLensing(blackHole, camera, 0.1);
            }
            const screenPos = pipeline.cinematicPass.uniforms.uBlackHoleScreenPos.value;
            assert.ok(
                Math.abs(screenPos.x - 0.5) < 1e-4 && Math.abs(screenPos.y - 0.5) < 1e-4,
                `${label}: black hole not centered (${screenPos.x}, ${screenPos.y})`
            );
            assert.ok(pipeline.lensingStrength > 0.95, `${label}: expected lensingStrength > 0.95, got ${pipeline.lensingStrength}`);
            assert.ok(pipeline.cinematicPass.uniforms.uBlackHoleRadius.value > 0, `${label}: expected uBlackHoleRadius > 0`);
            assert.ok(pipeline.bloomPass.strength < pipeline._bloomStrength, `${label}: bloom must tighten at encounter framing`);
        }
    } finally {
        await vite.close();
    }
});

test('F33-3: smooth fade-out below lower pixel bound and immediate snap when behind camera', async () => {
    const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
    try {
        const [{ Pipeline }, { PHASES }] = await Promise.all([
            vite.ssrLoadModule('/src/rendering/pipeline.ts'),
            vite.ssrLoadModule('/src/core/constants.ts'),
        ]);

        const w = 412;
        const h = 915;
        const aspect = w / h;
        const normal = tiltedDiskNormal();
        const camera = new THREE.PerspectiveCamera(75, aspect, 0.1, 8000);
        const blackHole = {
            phase: PHASES.REMNANT,
            mass: 21.2,
            position: new THREE.Vector3(0, 0, 0),
            scale: new THREE.Vector3(1, 1, 1),
            isSupernovaFlashing: false,
        };

        const pipeline = makeMockPipeline(Pipeline, w, h);
        pipeline.setSize(w, h);
        camera.position.copy(blackHoleFocusOffsetFromDisk(21.2, 1, normal, 75, aspect));
        camera.lookAt(0, 0, 0);
        camera.updateMatrixWorld();

        for (let i = 0; i < 12; i++) pipeline.updateLensing(blackHole, camera, 0.1);
        assert.ok(pipeline.lensingStrength > 0.95, 'warmed encounter lensing must exceed 0.95');

        // Move to distant speck (dist = 160 -> shadowRadiusPx ≈ 4.28 px < 8 px)
        camera.position.set(0, 0, 160);
        camera.lookAt(0, 0, 0);
        camera.updateMatrixWorld();
        pipeline.updateLensing(blackHole, camera, 0.016);
        assert.ok(
            pipeline.lensingStrength > 0.5 && pipeline.lensingStrength < 0.95,
            `expected smooth damp after 16ms below 8px, got ${pipeline.lensingStrength}`
        );

        for (let i = 0; i < 20; i++) pipeline.updateLensing(blackHole, camera, 0.1);
        assert.equal(pipeline.lensingStrength, 0, 'distant speck must settle cleanly to 0');
        assert.equal(pipeline.cinematicPass.uniforms.uBlackHoleRadius.value, 0, 'distant speck must zero uBlackHoleRadius');

        // Warm again, then turn camera away so black hole is behind camera
        camera.position.copy(blackHoleFocusOffsetFromDisk(21.2, 1, normal, 75, aspect));
        camera.lookAt(0, 0, 0);
        camera.updateMatrixWorld();
        for (let i = 0; i < 12; i++) pipeline.updateLensing(blackHole, camera, 0.1);
        assert.ok(pipeline.lensingStrength > 0.95, 're-warmed lensing must exceed 0.95');

        camera.position.set(0, 0, 10);
        camera.lookAt(0, 0, 100);
        camera.updateMatrixWorld();
        pipeline.updateLensing(blackHole, camera, 0.016);
        assert.equal(pipeline.lensingStrength, 0, 'behind-camera must hard-snap lensingStrength to 0');
        assert.equal(pipeline.cinematicPass.uniforms.uBlackHoleRadius.value, 0, 'behind-camera must hard-snap uBlackHoleRadius to 0');
    } finally {
        await vite.close();
    }
});

test('F33-4: mass invariance (15-40 Msun) and Feed Black Hole encounter wiring contract', async () => {
    const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
    try {
        const {
            blackHoleScreenRadius,
            blackHoleShadowRadiusPx,
            blackHoleCinematicTarget,
        } = await vite.ssrLoadModule('/src/rendering/pipeline.ts');

        const normal = tiltedDiskNormal();
        for (const [w, h] of [[412, 915], [1280, 720]]) {
            const aspect = w / h;
            for (const mass of [15, 21.2, 40]) {
                for (const heroScale of [1, 1.5]) {
                    const offset = blackHoleFocusOffsetFromDisk(mass, heroScale, normal, 75, aspect);
                    const sr = blackHoleScreenRadius(mass, heroScale, offset.length(), 75);
                    const rPx = blackHoleShadowRadiusPx(sr, h);
                    assert.equal(
                        blackHoleCinematicTarget(rPx),
                        1,
                        `${w}x${h} mass=${mass} scale=${heroScale}: rPx=${rPx.toFixed(1)} must hit full target 1`
                    );
                    assert.ok(offset.length() > blackHoleShadowRadius(mass) * heroScale * 4, 'camera stays outside shadow');
                }
            }
        }
    } finally {
        await vite.close();
    }

    const simSrc = fs.readFileSync('src/utils/hooks/useSimulation.ts', 'utf8');
    const playStart = simSrc.indexOf('const playDestruction =');
    const playEnd = simSrc.indexOf('const adjustStarfieldTier =', playStart);
    const playBody = simSrc.slice(playStart, playEnd);
    assert.ok(playBody.includes('star.blackHoleFocusOffset(engine.camera)'), 'playDestruction must frame via star.blackHoleFocusOffset(engine.camera)');
    assert.ok(playBody.includes('snapCameraToTarget(engine.camera, controlsRef.current,'), 'playDestruction must use snapCameraToTarget to clear damping drift');
    assert.ok(playBody.includes('body.velocity_au_yr.x *= 0.18;'), 'encounter plunging orbit velocity factor must remain untouched');
    assert.ok(
        simSrc.includes('nebulaSystemRef.current.setFocusDim(bhFramed ? engine.pipeline.lensingStrength : 0)'),
        'nebula focus dimming must be driven by engine.pipeline.lensingStrength rather than hardcoded distance'
    );
});
