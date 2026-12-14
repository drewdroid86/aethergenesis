import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { applyStarLifecycleScrub } from '../../src/simulation/stellarAge.ts';
import { PHASES, STELLAR_CONSTANTS } from '../../src/core/constants.ts';

test('F30-1: applyStarLifecycleScrub syncs birthAge across gravity settings so next frame preserves star.t', () => {
    const maxT = STELLAR_CONSTANTS.PHASE_BOUNDARIES.LIFECYCLE_MAX;
    for (const effG of [0.5, 1.0, 2.0]) {
        const cosmicAge = 5.0;
        const star = {
            physicsId: 'sun_test',
            mass: 1.0,
            currentMass: 1.0,
            lifespanReal: 10000,
            currentRealAge: 4600,
            t: 0.46,
            birthAge: cosmicAge - (4600 / 1000) / effG,
            phase: PHASES.MAIN_SEQUENCE,
            syncBirthAge(ageGyr: number, g: number = 1.0) {
                this.currentRealAge = Math.max(0, this.t * this.lifespanReal);
                this.birthAge = ageGyr - (this.currentRealAge / 1000) / g;
            },
        };

        // Scrub via ArrowRight (+0.015) and then to Red Giant (t = 1.1) and End (t = maxT)
        for (const targetT of [star.t + 0.015, 1.1, maxT, 0]) {
            const { clampedT } = applyStarLifecycleScrub(star, targetT, cosmicAge, effG);
            assert.ok(Math.abs(star.t - clampedT) < 1e-12, `star.t must match clampedT=${clampedT}`);
            // Simulate HeroStarSystem.update() on the next frame (overrideT === undefined)
            const ageMyrNextFrame = (cosmicAge - star.birthAge) * 1000;
            const rawTNextFrame = ageMyrNextFrame / (star.lifespanReal / effG);
            assert.ok(
                Math.abs(rawTNextFrame - clampedT) < 1e-9,
                `next frame rawT (${rawTNextFrame}) must preserve scrubbed t (${clampedT}) at effG=${effG}`
            );
        }
    }
});

test('F30-2: applyStarLifecycleScrub updates phase, currentMass, and phaseName before ARIA readout', () => {
    const star = {
        physicsId: 'sun_test',
        mass: 1.0,
        currentMass: 1.0,
        lifespanReal: 10000,
        currentRealAge: 4600,
        t: 0.46,
        birthAge: 0.4,
        phase: PHASES.MAIN_SEQUENCE,
    };

    // Scrub to Red Giant (t = 1.1) -> mass loses envelope, phase becomes RED_GIANT ("Red Giant")
    const rg = applyStarLifecycleScrub(star, 1.1, 5.0, 1.0);
    assert.strictEqual(star.phase, PHASES.RED_GIANT);
    assert.strictEqual(rg.phaseName, 'Red Giant');
    assert.ok(star.currentMass < 1.0, `expected post-mass-loss red giant mass < 1.0, got ${star.currentMass}`);

    // Scrub to End (Remnant) -> phase becomes REMNANT ("Remnant"), white dwarf core mass
    const rem = applyStarLifecycleScrub(star, STELLAR_CONSTANTS.PHASE_BOUNDARIES.LIFECYCLE_MAX, 5.0, 1.0);
    assert.strictEqual(star.phase, PHASES.REMNANT);
    assert.strictEqual(rem.phaseName, 'Remnant');
    assert.strictEqual(rem.percentage, 100);
    assert.ok(star.currentMass < 0.6, `expected white dwarf remnant mass < 0.6, got ${star.currentMass}`);
});

test('F30-3: useSimulation onKeyDown and wrappedOnScrubEnd preserve live bodies and populate empty planetary phases', () => {
    const src = fs.readFileSync('src/utils/hooks/useSimulation.ts', 'utf8');
    const helperIdx = src.indexOf('const syncWorkerAfterScrub = useCallback(');
    assert.ok(helperIdx !== -1, 'syncWorkerAfterScrub helper must exist in useSimulation.ts');
    const scrubEndIdx = src.indexOf('const wrappedOnScrubEnd = useCallback(');
    assert.ok(scrubEndIdx !== -1 && scrubEndIdx > helperIdx, 'wrappedOnScrubEnd must follow syncWorkerAfterScrub');
    const helperBlock = src.slice(helperIdx, scrubEndIdx);
    assert.ok(
        helperBlock.includes("type: 'UPDATE_CENTRAL_MASS'"),
        'syncWorkerAfterScrub must post UPDATE_CENTRAL_MASS when live bodies already exist'
    );
    assert.ok(
        helperBlock.includes('const rosterSettled = rosterSeqAcked === rosterSeqPosted;') &&
            helperBlock.includes('const hasLiveBodies = !rosterSettled || (engine?.nbodyRoster?.length ?? 0) > 0;') &&
            helperBlock.includes('!hasLiveBodies') &&
            helperBlock.includes('star.phase === PHASES.MAIN_SEQUENCE') &&
            helperBlock.includes('rekeyNBodyForStar(star, engine.renderer, worker)'),
        'syncWorkerAfterScrub must gate rekeyNBodyForStar on an empty, settled roster scrubbing into MAIN_SEQUENCE'
    );

    // Codex P2 on #283: every roster-changing post carries a seq, and the
    // ROSTER handler acks it, so an in-flight ADD_BODY is never mistaken
    // for an empty roster.
    const rosterPosts = src.match(/type: 'ADD_BODY'[^\n]*\n?[^\n]*payload: \{[^}]*\}/g) ?? [];
    assert.ok(rosterPosts.length >= 3, `expected at least 3 ADD_BODY posts, found ${rosterPosts.length}`);
    for (const post of rosterPosts) {
        assert.ok(post.includes('seq: nextRosterSeq()'), `ADD_BODY post must carry a roster seq: ${post}`);
    }
    assert.strictEqual(
        (src.match(/generation: \+\+workerGeneration, seq: nextRosterSeq\(\)/g) ?? []).length, 2,
        'both RESET_BODIES posts (rekey and clear helpers) must carry a roster seq'
    );
    const initIdx = src.indexOf("type: 'INIT'");
    assert.ok(src.slice(initIdx, initIdx + 400).includes('seq: nextRosterSeq()'), 'INIT post must carry a roster seq');
    assert.ok(
        src.includes("if (typeof e.data.seq === 'number') rosterSeqAcked = e.data.seq;"),
        'ROSTER handler must ack the echoed seq'
    );

    const scrubEndEnd = src.indexOf('return {', scrubEndIdx);
    const scrubEndBlock = src.slice(scrubEndIdx, scrubEndEnd !== -1 ? scrubEndEnd : scrubEndIdx + 800);
    assert.ok(
        scrubEndBlock.includes('applyStarLifecycleScrub(star, star.t, cosmicAgeVal, effG)'),
        'wrappedOnScrubEnd must call applyStarLifecycleScrub'
    );
    assert.ok(
        scrubEndBlock.includes('syncWorkerAfterScrub(star)'),
        'wrappedOnScrubEnd must sync worker via syncWorkerAfterScrub'
    );
    assert.ok(
        !scrubEndBlock.includes('rekeyNBodyForStar(') && !scrubEndBlock.includes('invalidateNBodySnapshot'),
        'wrappedOnScrubEnd must not unconditionally call rekeyNBodyForStar or invalidateNBodySnapshot'
    );

    const keyIdx = src.indexOf('onKeyDown: (e: React.KeyboardEvent, global: boolean)');
    assert.ok(keyIdx !== -1, 'onKeyDown handler must exist in useSimulation.ts');
    const keyEnd = src.indexOf('currentSeed:', keyIdx);
    const keyBlock = src.slice(keyIdx, keyEnd !== -1 ? keyEnd : keyIdx + 2500);
    assert.ok(
        keyBlock.includes('applyStarLifecycleScrub(star, t, cosmicAgeVal, effG)'),
        'onKeyDown star branch must call applyStarLifecycleScrub to sync birthAge, phase, and mass'
    );
    assert.ok(
        keyBlock.includes('syncWorkerAfterScrub(star)'),
        'onKeyDown star branch must sync worker via syncWorkerAfterScrub'
    );
    assert.ok(
        !keyBlock.includes('rekeyNBodyForStar(') && !keyBlock.includes('invalidateNBodySnapshot'),
        'onKeyDown star branch must not unconditionally call rekeyNBodyForStar or invalidateNBodySnapshot'
    );
    assert.ok(
        keyBlock.includes('${perc}% of Stellar Lifecycle (${phaseName})'),
        'onKeyDown star branch must format aria-valuetext with the updated phaseName'
    );
});

test('F30-4: UPDATE_CENTRAL_MASS preserves procedural and spawned bodies without snapping to seed orbits', async () => {
    const posted: any[] = [];
    (globalThis as any).self = {
        onmessage: null as any,
        postMessage: (msg: any) => { posted.push(msg); },
    };
    const { physicsTickInner } = await import('../../src/simulation/nbodyWorker.ts');
    const dispatch = (type: string, payload: any) => {
        (globalThis as any).self.onmessage({ data: { type, payload } });
    };

    const twoPi = 2 * Math.PI;
    const seedProcedural = { x: 1.0, y: 0, z: 0 };
    const seedSpawned = { x: 0, y: 2.0, z: 0 };

    // INIT with fixed-step dt_yr (wall-clock independent)
    dispatch('INIT', {
        bodies: [],
        centralMass_solar: 1.0,
        dt_yr: 0.05,
        isRunning: false,
        generation: 1,
    });

    // Seed one procedural planet via RESET_BODIES
    dispatch('RESET_BODIES', {
        bodies: [{
            id: 'preset_body_0',
            type: 'planet',
            mass_solar: 3e-6,
            radius_km: 6371,
            position_au: { ...seedProcedural },
            velocity_au_yr: { x: 0, y: twoPi, z: 0 },
        }],
        centralMass_solar: 1.0,
        generation: 2,
    });

    // Add a user-spawned body via ADD_BODY
    dispatch('ADD_BODY', {
        body: {
            id: 'spawned_custom',
            type: 'planet',
            mass_solar: 3e-6,
            radius_km: 6371,
            position_au: { ...seedSpawned },
            velocity_au_yr: { x: -twoPi / Math.sqrt(2.0), y: 0, z: 0 },
        },
    });

    // Advance several fixed-step ticks so both bodies evolve away from their seed positions
    for (let i = 0; i < 5; i++) {
        physicsTickInner();
    }
    const beforeBuf = new Float32Array(posted.filter(m => m.type === 'UPDATE').at(-1).buffer);
    assert.strictEqual(beforeBuf.length, 14, 'UPDATE buffer must hold 2 bodies (14 floats) before mass update');

    // Sync a slightly different central mass (e.g. red-giant mass loss) and tick again
    posted.length = 0;
    dispatch('UPDATE_CENTRAL_MASS', { centralMass_solar: 0.85 });
    assert.strictEqual(posted.filter(m => m.type === 'ROSTER').length, 0, 'UPDATE_CENTRAL_MASS must not replace the roster');
    physicsTickInner();

    const afterBuf = new Float32Array(posted.filter(m => m.type === 'UPDATE').at(-1).buffer);
    assert.strictEqual(afterBuf.length, 14, 'UPDATE buffer must still hold 2 bodies (14 floats) after scrub mass sync');

    // Neither body may snap back to its seed position
    const distProcFromSeed = Math.hypot(afterBuf[0] - seedProcedural.x, afterBuf[1] - seedProcedural.y, afterBuf[2] - seedProcedural.z);
    const distSpawnFromSeed = Math.hypot(afterBuf[7] - seedSpawned.x, afterBuf[8] - seedSpawned.y, afterBuf[9] - seedSpawned.z);
    assert.ok(distProcFromSeed > 0.2, `procedural planet must not snap back to seed (dist=${distProcFromSeed})`);
    assert.ok(distSpawnFromSeed > 0.2, `spawned body must not snap back to seed (dist=${distSpawnFromSeed})`);
});

test('F30-5: every ROSTER echoes the seq of the last roster-changing message, including a rejected ADD_BODY', async () => {
    const posted: any[] = [];
    // The worker module is cached after F30-4 and its onmessage handler is
    // bound to the existing self object, so reuse that object if present.
    const existing = (globalThis as any).self;
    if (existing && typeof existing === 'object') {
        existing.postMessage = (msg: any) => { posted.push(msg); };
    } else {
        (globalThis as any).self = { onmessage: null as any, postMessage: (msg: any) => { posted.push(msg); } };
    }
    await import('../../src/simulation/nbodyWorker.ts');
    const dispatch = (type: string, payload: any) => {
        (globalThis as any).self.onmessage({ data: { type, payload } });
    };
    const lastRoster = () => posted.filter(m => m.type === 'ROSTER').at(-1);
    const body = (id: string, x: number) => ({
        id, type: 'planet', mass_solar: 3e-6, radius_km: 6371,
        position_au: { x, y: 0, z: 0 }, velocity_au_yr: { x: 0, y: 2 * Math.PI / Math.sqrt(x), z: 0 },
    });

    dispatch('INIT', { bodies: [], centralMass_solar: 1.0, dt_yr: 0.05, isRunning: false, generation: 10, seq: 1 });
    assert.strictEqual(lastRoster().seq, 1, 'INIT roster must echo seq 1');
    assert.strictEqual(lastRoster().bodies.length, 0);

    dispatch('ADD_BODY', { body: body('spawned_a', 1.0), seq: 2 });
    assert.strictEqual(lastRoster().seq, 2, 'ADD_BODY roster must echo seq 2');
    assert.deepStrictEqual(lastRoster().bodies.map((b: any) => b.id), ['spawned_a']);

    const before = posted.filter(m => m.type === 'ROSTER').length;
    dispatch('ADD_BODY', { body: { ...body('bad', 1.5), mass_solar: Number.NaN }, seq: 3 });
    assert.strictEqual(posted.filter(m => m.type === 'ROSTER').length, before + 1, 'a rejected ADD_BODY must still emit a ROSTER');
    assert.strictEqual(lastRoster().seq, 3, 'rejected ADD_BODY roster must echo seq 3');
    assert.deepStrictEqual(lastRoster().bodies.map((b: any) => b.id), ['spawned_a'], 'rejected body must not join the roster');

    dispatch('RESET_BODIES', { bodies: [], centralMass_solar: 1.0, generation: 11, seq: 4 });
    assert.strictEqual(lastRoster().seq, 4, 'RESET_BODIES roster must echo seq 4');
    assert.strictEqual(lastRoster().bodies.length, 0);

    posted.length = 0;
    dispatch('UPDATE_CENTRAL_MASS', { centralMass_solar: 0.9 });
    assert.strictEqual(posted.filter(m => m.type === 'ROSTER').length, 0, 'UPDATE_CENTRAL_MASS must not emit a ROSTER');
});
