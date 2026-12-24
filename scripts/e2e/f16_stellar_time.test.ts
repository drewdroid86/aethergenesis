import test from 'node:test';
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { createServer } from 'vite';

test('remote age changes persist through paused frames at different gravity values', async () => {
    const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
    try {
        const [{ HeroStarSystem }, { Engine }, { DEFAULT_CONSTANTS }] = await Promise.all([
            vite.ssrLoadModule('/src/rendering/systems/HeroStarSystem.ts'),
            vite.ssrLoadModule('/src/core/engine.ts'),
            vite.ssrLoadModule('/src/types/physics.ts'),
        ]);
        for (const gravity of [0.5, 2]) {
            const physics = { ...DEFAULT_CONSTANTS, G: gravity };
            const star = new HeroStarSystem(5, physics);
            Object.assign(star, { mass: 1, lifespanReal: 10000, currentRealAge: 1000, t: 0.1, _activePhase: 2 });
            const engine = Object.create(Engine.prototype);
            Object.assign(engine, { selectedStar: star, heroStars: [star], cosmicAge: 5, physicsConstants: physics });
            const frame = () => star.update(0, 0, new THREE.Vector3(0, 0, 100), physics, undefined, 5, { intersectsSphere: () => false });

            engine.advanceTime(1e9);
            for (let i = 0; i < 3; i++) frame();
            assert.ok(Math.abs(star.currentRealAge - 2000) < 0.001);

            engine.forceSupernova();
            const forcedAge = star.currentRealAge;
            for (let i = 0; i < 3; i++) frame();
            assert.ok(Math.abs(star.currentRealAge - forcedAge) < 0.001);
            assert.equal(star.phase, 4);
        }

        const previousRequest = globalThis.requestAnimationFrame;
        const previousCancel = globalThis.cancelAnimationFrame;
        try {
            let nextFrame: FrameRequestCallback | undefined;
            globalThis.requestAnimationFrame = (callback) => { nextFrame = callback; return 1; };
            globalThis.cancelAnimationFrame = () => {};
            const clock = Object.create(Engine.prototype);
            let respawns = 0;
            Object.assign(clock, { _frameId: null, renderer: null, isPaused: true, isPlayingCosmic: true,
                isGlobalScrubbing: false, timeScale: 'cosmic', cosmicAge: 13.9999999, simulatedTimeYears: 0,
                update: () => {}, respawnAllStars: () => { respawns++; }, onTick: null });
            clock.start();
            for (let i = 0; i < 3; i++) nextFrame!(0);
            assert.equal(clock.cosmicAge, 13.9999999);
            assert.equal(clock.simulatedTimeYears, 0);
            assert.equal(respawns, 0);
            clock.isPaused = false;
            nextFrame!(0);
            assert.equal(clock.cosmicAge, 0);
            assert.equal(respawns, 1);
            clock.stop();
        } finally {
            globalThis.requestAnimationFrame = previousRequest;
            globalThis.cancelAnimationFrame = previousCancel;
        }
    } finally {
        await vite.close();
    }
});

test('recycle budget: stars that finish together recycle at most MAX_RECYCLES_PER_FRAME per frame', async () => {
    const vite = await createServer({ server: { middlewareMode: true, hmr: false }, appType: 'custom' });
    try {
        const [{ HeroStarSystem, beginRecycleFrame, MAX_RECYCLES_PER_FRAME }, { DEFAULT_CONSTANTS }, { STELLAR_CONSTANTS }] = await Promise.all([
            vite.ssrLoadModule('/src/rendering/systems/HeroStarSystem.ts'),
            vite.ssrLoadModule('/src/types/physics.ts'),
            vite.ssrLoadModule('/src/core/constants.ts'),
        ]);
        assert.equal(MAX_RECYCLES_PER_FRAME, 2);
        const physics = { ...DEFAULT_CONSTANTS, G: 1 };
        const offscreen = { intersectsSphere: () => false };
        const camera = new THREE.Vector3(0, 0, 100);
        const recycled: unknown[] = [];
        const stars = Array.from({ length: 5 }, () => {
            const star = new HeroStarSystem(5, physics);
            // Sub-black-hole remnant one frame from LIFECYCLE_MAX (no cosmicAge: t += delta*200/lifespan).
            // Pin _activePhase/phase to REMNANT (5) so stars do not randomly start in RED_GIANT
            // and fire an extra onRecycle transition on exiting RED_GIANT during frame 1.
            Object.assign(star, { mass: 1, lifespanReal: 10000, t: STELLAR_CONSTANTS.PHASE_BOUNDARIES.LIFECYCLE_MAX - 0.001, _activePhase: 5, phase: 5 });
            star.onRecycle = (s: unknown) => { recycled.push(s); };
            return star;
        });
        // Only stars that have not recycled yet are stepped. A recycled star is
        // reborn with a freshly sampled (random) mass; with delta = 1 a short-lived
        // newborn can reach LIFECYCLE_MAX again within two frames and recycle a
        // second time, which made this test fail ~1 run in 4.
        const frame = () => {
            beginRecycleFrame();
            for (const star of stars) {
                if (!recycled.includes(star)) star.update(1, 0, camera, physics, undefined, undefined, offscreen);
            }
        };

        frame();
        assert.equal(recycled.length, 2, 'first frame recycles only the budget');
        const held = stars.filter(s => !recycled.includes(s));
        for (const s of held) {
            assert.equal(s.t, STELLAR_CONSTANTS.PHASE_BOUNDARIES.LIFECYCLE_MAX, 'stars over budget hold at LIFECYCLE_MAX');
        }

        frame();
        assert.equal(recycled.length, 4, 'second frame recycles the next two');
        frame();
        assert.equal(recycled.length, 5, 'third frame recycles the last one');
        assert.equal(new Set(recycled).size, 5, 'every star recycles exactly once');
    } finally {
        await vite.close();
    }

    const fs = await import('node:fs');
    const engineSrc = fs.readFileSync('src/core/engine.ts', 'utf8');
    assert.ok(engineSrc.includes('beginRecycleFrame();'), 'Engine.update must reset the recycle budget every frame');
});
