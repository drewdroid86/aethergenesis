import { useEffect, useRef, useState, useCallback, type RefObject } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Engine } from '../../core/engine';
import { HeroStarSystem } from '../../rendering/systems/HeroStarSystem';
import { NebulaSystem } from '../../rendering/systems/NebulaSystem';
import { PHASES, STELLAR_CONSTANTS } from '../../core/constants';
import { ENCOUNTER_DYNAMICS_RATE, type TimeScaleMode } from '../../constants/simulation';
import { PhysicsConstants, DEFAULT_CONSTANTS } from '../../types/physics';
import { getNumStarsForTier, PerformanceTier } from '../../utils/performance';
import { OrbitalBody, buildWorkerBodiesFromOrbits, keplerianToCartesian } from '../../simulation/OrbitalMechanics';
import { PlanetarySystem, PlanetarySystemQueue } from '../../rendering/systems/PlanetarySystem';
import { SimulationCoordinator } from '../../simulation/SimulationCoordinator';
import { actionLog, ingestWorkerEvent } from '../../simulation/ActionLog';
import { buildSpawnBody, nextCatalogId, type SpawnMode } from '../../simulation/spawnBody';
import { applyStarLifecycleScrub } from '../../simulation/stellarAge';
import { createShotHook } from '../shotHook';
import { formatHudPhaseLabel } from '../../ui/phaseLabel';

// Sub-hooks
import { useWebSocket } from './useWebSocket';
import { useCosmicAge } from './useCosmicAge';
import { usePerformanceAutoTuning } from './usePerformanceAutoTuning';
import {
    useStarSelection,
    computeStarFocusDistance,
    computeDefaultStarCameraOffset,
    snapCameraToTarget,
} from './useStarSelection';
import { useKeyboardShortcuts } from './useKeyboardShortcuts';

let workerGeneration = 0;

/**
 * Roster sequence (Codex P2 on #283). Every roster-changing post (INIT,
 * ADD_BODY, RESET_BODIES) carries a seq; the worker echoes the seq of the
 * last one it handled on each ROSTER. Until the acked seq catches up with
 * the posted seq, engine.nbodyRoster is stale (e.g. an ADD_BODY is still in
 * flight), so a scrub must not treat an empty roster as "no live bodies".
 */
let rosterSeqPosted = 0;
let rosterSeqAcked = 0;
function nextRosterSeq(): number {
    return ++rosterSeqPosted;
}

/**
 * H-N1 fix — shared n-body re-key for every star-selection path.
 * Rebuilds the worker's bodies with velocities computed under the star's
 * CURRENT phase-aware mass (currentMass ?? mass), materializing a
 * MAIN_SEQUENCE PlanetarySystem synchronously when the creation queue
 * budget left it undefined (e.g. fast cosmic-age scrubs). Extracted
 * verbatim from loadStarPreset so click-select and preset-select share
 * one path and cannot drift apart.
 */
export function rekeyNBodyForStar(star: HeroStarSystem, renderer: THREE.WebGLRenderer | undefined, nbodyWorker: Worker): void {
    // Authoritative phase-aware mass, not the birth mass: remnants
    // and giants must integrate under currentMass (post-mass-loss).
    const rawMass = star.currentMass ?? star.mass;
    const centralMass = Number.isFinite(rawMass) && rawMass > 0 ? rawMass : 1.0;
    // applyPreset() disposes the old PlanetarySystem and only
    // queue-creates its replacement asynchronously, so the fresh
    // proceduralOrbits are not attached yet at this point. Without
    // this step the re-key below always falls through to the
    // mass-only update, keeping stale velocities under the new
    // gravity. Materialize the generated planets synchronously
    // (cancelling the queued duplicate) so the rebuild runs.
    if (!star.planetarySystem && star.phase === PHASES.MAIN_SEQUENCE) {
        PlanetarySystemQueue.cancelCreation(star);
        star.planetarySystem = new PlanetarySystem(star, renderer);
    }
    // Re-key bodies so velocities match the new gravity. Keeping
    // old velocities under a new central mass leaves every orbit
    // at the wrong energy (stale-velocity bug).
    const orbits = star.planetarySystem?.proceduralOrbits;
    if (orbits && orbits.length > 0) {
        const bodies: OrbitalBody[] = buildWorkerBodiesFromOrbits(orbits, centralMass)
            .filter(body => !star.planetarySystem?.isBodyDestroyed(body.id));
        nbodyWorker.postMessage({
            type: 'RESET_BODIES',
            payload: { bodies, centralMass_solar: centralMass, generation: ++workerGeneration, seq: nextRosterSeq() }
        });
    } else {
        // M4 fix — the target star has no generated planets (e.g. remnant):
        // RESET with an EMPTY body list so the previous star's bodies cannot
        // persist as phantom planets. Central mass still updates via the
        // RESET payload, so integration continues under the new gravity.
        clearNBodyWorker(nbodyWorker, centralMass);
    }
}

/**
 * Shared clear-worker helper (Fix A #13 deselect path + Fix D M4 planet-less
 * re-key). Posts RESET_BODIES with an EMPTY body list so the worker roster
 * empties instead of retaining the previous star's bodies. The worker applies
 * centralMass_solar when it is positive and emits the (empty) roster, which
 * the feed renders as no planets. Exactly one helper — both paths use this.
 */
export function clearNBodyWorker(nbodyWorker: Worker, centralMass_solar: number = 1.0): void {
    const centralMass = Number.isFinite(centralMass_solar) && centralMass_solar > 0 ? centralMass_solar : 1.0;
    nbodyWorker.postMessage({
        type: 'RESET_BODIES',
        payload: { bodies: [], centralMass_solar: centralMass, generation: ++workerGeneration, seq: nextRosterSeq() }
    });
}

/**
 * Dedicated XYZ coordinate refs for one HUD consumer.
 * See the H1 fix note at the ref declarations inside useSimulation.
 */
export interface HudCoordRefs {
    hudX: RefObject<HTMLSpanElement | null>;
    hudY: RefObject<HTMLSpanElement | null>;
    hudZ: RefObject<HTMLSpanElement | null>;
}

export function useSimulation(containerRef: React.RefObject<HTMLDivElement | null>) {
    const engineRef = useRef<Engine | null>(null);
    const nebulaSystemRef = useRef<NebulaSystem | null>(null);
    const controlsRef = useRef<OrbitControls | null>(null);
    const coordinatorRef = useRef<SimulationCoordinator | null>(null);
    const [isPaused, setIsPaused] = useState(false);
    const isPausedRef = useRef(isPaused);
    useEffect(() => { 
        isPausedRef.current = isPaused; 
        if (engineRef.current) engineRef.current.isPaused = isPaused;
        if (nbodyWorkerRef.current) {
            nbodyWorkerRef.current.postMessage({
                type: 'SET_RUNNING',
                payload: { running: !isPaused, isRunning: !isPaused }
            });
        }
    }, [isPaused]);
    const [fatalError, setFatalError] = useState<string | null>(null);

    // Physics Constants State
    const [physics, setPhysics] = useState<PhysicsConstants>(() => {
        const params = new URLSearchParams(window.location.search);
        const seed = params.get('seed');
        if (seed) return decodeSeed(seed);
        return DEFAULT_CONSTANTS;
    });
    const physicsRef = useRef(physics);
    useEffect(() => { 
        physicsRef.current = physics; 
        if (engineRef.current) engineRef.current.physicsConstants = physics;
    }, [physics]);

    // Cosmic Age & Time Scale State
    const [timeScale, setTimeScale] = useState<TimeScaleMode>('orbital');
    const timeScaleRef = useRef(timeScale);
    const encounterStarRef = useRef<HeroStarSystem | null>(null);
    useEffect(() => { 
        timeScaleRef.current = timeScale; 
        if (engineRef.current) engineRef.current.timeScale = timeScale;
    }, [timeScale]);

    const restoreDynamicsRate = useCallback(() => {
        encounterStarRef.current = null;
        if (engineRef.current) engineRef.current.dynamicsRateOverride = null;
    }, []);

    // Sync worker dynamics rate when timeScale state changes
    useEffect(() => {
        restoreDynamicsRate();
    }, [timeScale, restoreDynamicsRate]);

    // Astrobiology UI State
    const [astrobiologyData, setAstrobiologyData] = useState<any[]>([]);

    // UI Panel State
    const [isConstantsOpen, setIsConstantsOpen] = useState(false);
    const [isCatalogOpen, setIsCatalogOpen] = useState(false);
    const [showHabitableZoneOverlay, setShowHabitableZoneOverlay] = useState(false);



    // HUD & UI Refs
    const hudRefs = {
        hudX: useRef<HTMLSpanElement>(null),
        hudY: useRef<HTMLSpanElement>(null),
        hudZ: useRef<HTMLSpanElement>(null),
        hudAge: useRef<HTMLSpanElement>(null),
        globalTimelineFill: useRef<HTMLDivElement>(null),
        globalSlider: useRef<HTMLDivElement>(null),
        tierDownIndicator: useRef<HTMLDivElement>(null),
    };

    // H1 fix — dedicated coordinate refs per consumer. Attaching the same ref
    // object to elements in Hud, YouAreHereBadge, and AttitudeIndicator meant
    // React nulled the shared ref whenever any one of them unmounted (e.g.
    // closing the coordinates drawer), permanently freezing the tick-loop
    // updates for the still-mounted consumers. Each consumer now gets its own
    // set, and the tick loop updates all of them.
    const badgeCoordRefs: HudCoordRefs = {
        hudX: useRef<HTMLSpanElement>(null),
        hudY: useRef<HTMLSpanElement>(null),
        hudZ: useRef<HTMLSpanElement>(null),
    };
    const attitudeCoordRefs: HudCoordRefs = {
        hudX: useRef<HTMLSpanElement>(null),
        hudY: useRef<HTMLSpanElement>(null),
        hudZ: useRef<HTMLSpanElement>(null),
    };

    const uiRefs = {
        phase: useRef<HTMLSpanElement>(null),
        temp: useRef<HTMLSpanElement>(null),
        mass: useRef<HTMLSpanElement>(null),
        age: useRef<HTMLSpanElement>(null),
        lum: useRef<HTMLSpanElement>(null),
        timelineFill: useRef<HTMLDivElement>(null),
        stellarSlider: useRef<HTMLDivElement>(null),
    };

    const nbodyBufferRef = useRef<Float32Array | null>(null);
    const nbodyWorkerRef = useRef<Worker | null>(null);
    const lastSyncedWorkerMassRef = useRef<number>(1.0);

    // Initialize sub-hooks (selection first so rebuild can clear it safely)
    const {
        cosmicAge,
        setCosmicAge,
        cosmicAgeRef,
        isPlayingCosmic,
        setIsPlayingCosmic,
        isPlayingCosmicRef,
        isGlobalScrubbingRef,
        onGlobalScrubStart,
        onGlobalScrubMove,
        onGlobalScrubEnd
    } = useCosmicAge();

    const {
        selectedStar,
        setSelectedStar,
        selectedStarRef,
        centerOnStar,
        resetCamera,
        onScrubStart,
        onScrubMove,
        onScrubEnd
    } = useStarSelection({
        engineRef,
        controlsRef
    });

    const invalidateNBodySnapshot = useCallback(() => {
        nbodyBufferRef.current = null;
        if (engineRef.current) {
            engineRef.current.nbodyBuffer = null;
            engineRef.current.nbodyRoster = null;
        }
    }, []);

    const selectStarFromUi = useCallback((star: HeroStarSystem | null) => {
        const engine = engineRef.current;
        const worker = nbodyWorkerRef.current;
        if (star && star !== selectedStarRef.current && engine && worker) {
            invalidateNBodySnapshot();
            rekeyNBodyForStar(star, engine.renderer, worker);
            const mass = star.currentMass ?? star.mass;
            lastSyncedWorkerMassRef.current = Number.isFinite(mass) && mass > 0 ? mass : 1;
        }
        if (engine) engine.selectedStar = star;
        setSelectedStar(star);
    }, [selectedStarRef, setSelectedStar, invalidateNBodySnapshot]);

    const loadStarPreset = useCallback((preset: any) => {
        setIsCatalogOpen(false);
        if (!preset) return;
        restoreDynamicsRate();
        const star = selectedStarRef.current || engineRef.current?.heroStars[0];
        if (star) {
            star.applyPreset(preset, engineRef.current?.renderer, engineRef.current?.cosmicAge, engineRef.current?.physicsConstants);
            if (coordinatorRef.current) {
                coordinatorRef.current.clearHistory(star.physicsId);
            }
            if (nbodyWorkerRef.current) {
                invalidateNBodySnapshot();
                rekeyNBodyForStar(star, engineRef.current?.renderer, nbodyWorkerRef.current);
                const rawMass = star.currentMass ?? star.mass;
                lastSyncedWorkerMassRef.current = Number.isFinite(rawMass) && rawMass > 0 ? rawMass : 1.0;
            }
            // Mirror Tactical Radar contact + Focus [F]: select the preset
            // star so its panels open, then fly the camera to it. Tap and
            // click share this path, so phone and desktop behave the same.
            setSelectedStar(star);
            centerOnStar();
        }
    }, [selectedStarRef, setSelectedStar, centerOnStar, invalidateNBodySnapshot, restoreDynamicsRate]);

    const addBodyToSimulation = useCallback((elements: any) => {
        setIsCatalogOpen(false);
        if (!elements || !nbodyWorkerRef.current) return;

        const numericFields = ['eccentricity', 'semi_major_axis_au', 'perihelion_au', 'inclination_deg',
            'longitude_ascending_node_deg', 'longitudeOfAscendingNode_deg', 'argument_perihelion_deg',
            'argumentOfPeriapsis_deg', 'mean_anomaly_deg', 'meanAnomaly_deg', 'mass_solar', 'radius_km'];
        if (numericFields.some(key => elements[key] != null && !Number.isFinite(elements[key]))) return;

        const selected = selectedStarRef.current ?? engineRef.current?.heroStars[0];
        const centralMass = selected?.currentMass ?? selected?.mass ?? 1.0;
        const rawEcc = Math.max(0, elements.eccentricity ?? 0);
        const eccentricity = Math.abs(rawEcc - 1.0) < 1e-4 ? (elements.semi_major_axis_au != null && elements.semi_major_axis_au < 0 ? 1.0001 : 0.9999) : rawEcc;
        const semiMajorAxis_au = elements.semi_major_axis_au ?? (elements.perihelion_au != null ? (elements.perihelion_au / (1 - eccentricity)) : 1.0);
        const inclination_deg = elements.inclination_deg ?? 0;
        const longitudeOfAscendingNode_deg = elements.longitude_ascending_node_deg ?? elements.longitudeOfAscendingNode_deg ?? 0;
        const argumentOfPeriapsis_deg = elements.argument_perihelion_deg ?? elements.argumentOfPeriapsis_deg ?? 0;
        const meanAnomaly_deg = elements.mean_anomaly_deg ?? elements.meanAnomaly_deg ?? 0;

        const isValidOrbit = eccentricity > 1 ? semiMajorAxis_au < 0 : semiMajorAxis_au > 0;
        if (![centralMass, eccentricity, semiMajorAxis_au, inclination_deg, longitudeOfAscendingNode_deg, argumentOfPeriapsis_deg, meanAnomaly_deg].every(Number.isFinite)
            || centralMass <= 0 || !isValidOrbit) return;

        const cartesian = keplerianToCartesian({
            semiMajorAxis_au,
            eccentricity,
            inclination_deg,
            longitudeOfAscendingNode_deg,
            argumentOfPeriapsis_deg,
            meanAnomaly_deg
        }, centralMass);

        const bodyType: 'comet' | 'asteroid' | 'planet' =
            elements.type === 'asteroid' || elements.type === 'comet' || elements.type === 'planet'
                ? elements.type
                : (eccentricity > 0.8 ? 'comet' : 'planet');

        const newBody: OrbitalBody = {
            id: nextCatalogId(),
            catalogId: String(elements.naif_id ?? elements.name ?? ''),
            type: bodyType,
            mass_solar: elements.mass_solar ?? (bodyType === 'comet' ? 1e-12 : (bodyType === 'asteroid' ? 1e-10 : 0.000003)),
            radius_km: elements.radius_km ?? (bodyType === 'comet' ? 5.0 : 10.0),
            color: bodyType === 'comet' ? '#aaddff' : '#aaaaaa',
            position_au: cartesian.position,
            velocity_au_yr: cartesian.velocity
        };

        if (!Number.isFinite(newBody.mass_solar) || newBody.mass_solar < 0 || !Number.isFinite(newBody.radius_km) || newBody.radius_km < 0
            || !Object.values(newBody.position_au).every(Number.isFinite) || !Object.values(newBody.velocity_au_yr).every(Number.isFinite)) return;

        if (nbodyWorkerRef.current) {
            nbodyWorkerRef.current.postMessage({
                type: 'ADD_BODY',
                payload: { body: newBody, seq: nextRosterSeq() }
            });
        }

        // Phase A producer: every catalog spawn is announced to the action log.
        actionLog.logEvent('SPAWN', {
            actorId: newBody.id,
            cosmicAge: engineRef.current?.cosmicAge ?? 0,
            wallTimestamp: Date.now(),
            masses: [newBody.mass_solar],
            positions: [{ ...newBody.position_au }],
            note: `catalog:${newBody.type}:${String(elements.naif_id ?? elements.name ?? '')}`,
        });
    }, [selectedStarRef]);

    /**
     * Phase B producer: spawn a live, gravitating body at a worker-frame AU
     * position (tap-to-spawn path). Defaults to circular-orbit velocity intent;
     * pass mode 'drop' for the Solar Smash straight-in fall (toolbar hookup
     * comes in a later build — no UI for the choice yet). Planet-type spawns
     * render fully; star/black-hole types participate in worker gravity with
     * a default visual (see the TODO in PlanetarySystem.applyRoster).
     * Every spawn emits a SPAWN event with actorId, position, mass, cosmicAge.
     */
    const spawnBodyAt = useCallback((position_au: { x: number; y: number; z: number }, opts?: {
        mode?: SpawnMode;
        bodyType?: OrbitalBody['type'];
        mass_solar?: number;
        radius_km?: number;
    }) => {
        const star = selectedStarRef.current ?? engineRef.current?.heroStars[0];
        if (!star || !nbodyWorkerRef.current) return null;
        if (!star.planetarySystem && star.phase === PHASES.REMNANT) {
            star.planetarySystem = new PlanetarySystem(star, engineRef.current?.renderer);
            star.planetarySystem.proceduralOrbits.length = 0;
        }
        // Authoritative phase-aware mass, not the birth mass (stale-velocity bug).
        const rawMass = star.currentMass ?? star.mass;
        const centralMass = Number.isFinite(rawMass) && (rawMass as number) > 0 ? (rawMass as number) : 1.0;
        const body = buildSpawnBody({
            position_au,
            centralMass_solar: centralMass,
            mode: opts?.mode ?? 'orbit',
            bodyType: opts?.bodyType ?? 'planet',
            mass_solar: opts?.mass_solar,
            radius_km: opts?.radius_km,
        });
        nbodyWorkerRef.current.postMessage({
            type: 'ADD_BODY',
            payload: { body, seq: nextRosterSeq() }
        });
        actionLog.logEvent('SPAWN', {
            actorId: body.id,
            cosmicAge: engineRef.current?.cosmicAge ?? 0,
            wallTimestamp: Date.now(),
            masses: [body.mass_solar],
            positions: [{ ...body.position_au }],
            note: `tap:${opts?.mode ?? 'orbit'}:${body.type}`,
        });
        return body.id;
    }, [selectedStarRef]);

    // Ref-stable handle so the mount-once pointer handlers below can spawn
    // without re-subscribing (same pattern as registerFrameDeltaRef).
    const spawnBodyAtRef = useRef(spawnBodyAt);
    useEffect(() => {
        spawnBodyAtRef.current = spawnBodyAt;
    }, [spawnBodyAt]);

    /**
     * UI spawn trigger: spawn a gravitating body at a default location
     * (1 AU in worker frame relative to the currently selected star, or the
     * first hero star if none selected). Uses the exact same clamping logic
     * (0.05–100 AU) and worker flow as the tap handler.
     */
    const spawnDefaultBody = useCallback((position_au?: { x: number; y: number; z: number }) => {
        const star = selectedStarRef.current ?? engineRef.current?.heroStars[0];
        if (!star || !nbodyWorkerRef.current) return null;

        let px = position_au?.x ?? 1.0;
        let py = position_au?.y ?? 0.0;
        let pz = position_au?.z ?? 0.0;

        const MAX_SPAWN_AU = 100;
        const MIN_SPAWN_AU = 0.05;
        const r = Math.sqrt(px * px + py * py + pz * pz);
        if (r > MAX_SPAWN_AU) {
            const s = MAX_SPAWN_AU / r;
            px *= s; py *= s; pz *= s;
        } else if (r < MIN_SPAWN_AU) {
            if (r > 1e-9) {
                const s = MIN_SPAWN_AU / r;
                px *= s; py *= s; pz *= s;
            } else {
                px = MIN_SPAWN_AU; py = 0; pz = 0;
            }
        }
        return spawnBodyAtRef.current({ x: px, y: py, z: pz });
    }, [selectedStarRef]);

    // User-triggered scenarios: use real worker trajectories with slowed
    // display time so the encounter remains readable instead of crossing in one frame.
    const playDestruction = useCallback((kind: 'supernova' | 'black-hole') => {
        const engine = engineRef.current;
        const worker = nbodyWorkerRef.current;
        const star = selectedStarRef.current ?? engine?.heroStars[0];
        if (!engine || !worker || !star) return;
        const blackHole = kind === 'black-hole';
        encounterStarRef.current = star;
        star.applyPreset({ name: blackHole ? 'Black-hole encounter' : 'Supernova encounter',
            mass_solar: 21.2, age_gyr: 0.001,
            ...(blackHole ? { phase: 'remnant' } : {}),
            planets: [0.35, 0.7, 1.2, 2.0].map((distance_au, i) => ({ name: `World ${i + 1}`,
                distance_au, mass_earth: 1, radius_earth: 1, type: 'rocky' })),
        }, engine.renderer, engine.cosmicAge, engine.physicsConstants);
        PlanetarySystemQueue.cancelCreation(star);
        star.planetarySystem ??= new PlanetarySystem(star, engine.renderer);
        star.planetarySystem.spectacleScale = 3;
        engine.selectedStar = star;
        setSelectedStar(star);
        invalidateNBodySnapshot();
        rekeyNBodyForStar(star, engine.renderer, worker);
        if (blackHole) {
            clearNBodyWorker(worker, star.currentMass);
            for (let i = 0; i < 4; i++) {
                const angle = i * 1.7;
                const radius = 0.55 + i * 0.24;
                const body = buildSpawnBody({ id: nextCatalogId(), centralMass_solar: star.currentMass,
                    position_au: { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius, z: 0.015 * i } });
                // Sub-circular angular momentum produces a plunging orbit; no invented inward force.
                body.velocity_au_yr.x *= 0.18;
                body.velocity_au_yr.y *= 0.18;
                worker.postMessage({ type: 'ADD_BODY', payload: { body, seq: nextRosterSeq() } });
                actionLog.logEvent('SPAWN', { actorId: body.id, masses: [body.mass_solar], positions: [{ ...body.position_au }],
                    cosmicAge: engine.cosmicAge, wallTimestamp: Date.now(), note: 'Black-hole encounter: plunging orbit' });
            }
        } else engine.forceSupernova();
        lastSyncedWorkerMassRef.current = star.currentMass;
        engine.dynamicsRateOverride = ENCOUNTER_DYNAMICS_RATE;
        engine.isPaused = false;
        engine.isPlayingCosmic = true;
        setIsPaused(false);
        setIsPlayingCosmic(true);
        worker.postMessage({ type: 'SET_RUNNING', payload: { isRunning: true } });
        const cameraOffset = blackHole
            ? (star.blackHoleFocusOffset(engine.camera) ?? new THREE.Vector3(0, 9, 24))
            : new THREE.Vector3(0, 25, 75);
        if (controlsRef.current) {
            snapCameraToTarget(engine.camera, controlsRef.current, star.position.clone(), cameraOffset);
        } else {
            engine.camera.position.copy(star.position).add(cameraOffset);
            engine.camera.lookAt(star.position);
            engine.camera.updateMatrixWorld();
        }
    }, [selectedStarRef, setSelectedStar, invalidateNBodySnapshot, setIsPlayingCosmic]);

    const adjustStarfieldTier = useCallback((newTier: PerformanceTier) => {
        if (!engineRef.current || !engineRef.current.scene) return;
        const targetCount = getNumStarsForTier(newTier);
        const engine = engineRef.current;

        // If a star is selected, ensure it remains in the active pool [0 .. targetCount-1]
        const selected = selectedStarRef.current;
        if (selected) {
            const selectedIdx = engine.heroStars.indexOf(selected);
            if (selectedIdx >= targetCount) {
                // Swap selected star with index 0 so it stays active, visible, and selected
                const temp = engine.heroStars[0];
                engine.heroStars[0] = selected;
                engine.heroStars[selectedIdx] = temp;
            }
        }

        engine.setHeroStarCount(targetCount, physicsRef.current);
        engine.setPerformanceTier(newTier);
    }, [selectedStarRef]);

    const {
        currentTier,
        fps,
        showTierDownIndicator,
        registerFrameDelta,
        diagnosticsEnabled,
        setDiagnosticsEnabled,
        diagnostics,
        resetDiagnostics
    } = usePerformanceAutoTuning({
        adjustStarfieldTier,
        engineRef
    });

    const registerFrameDeltaRef = useRef(registerFrameDelta);
    useEffect(() => {
        registerFrameDeltaRef.current = registerFrameDelta;
    }, [registerFrameDelta]);

    const wsRef = useWebSocket({
        engineRef,
        selectedStarRef
    });

    useKeyboardShortcuts({
        selectedStarRef,
        setSelectedStar,
        setIsPlayingCosmic,
        setIsPaused,
        setIsConstantsOpen,
        setTimeScale,
        setPhysics,
        setShowHabitableZoneOverlay,
        controlsRef,
        engineRef,
        centerOnStar,
        resetCamera
    });

    // Universe Seed Logic
    function encodeSeed(p: PhysicsConstants): string {
        const values = [
            p.G, p.alpha, p.strongForce, p.weakForce,
            p.lambda, p.c, p.hbar, p.darkMatter,
            p.baryon, p.H0, p.softening
        ];
        return btoa(JSON.stringify(values.map(v => parseFloat((v || 0).toFixed(4)))));
    }

    function decodeSeed(seed: string): PhysicsConstants {
        try {
            const values = JSON.parse(atob(seed));
            if (!Array.isArray(values)) {
                throw new Error("Seed is not an array");
            }
            const getSafeVal = (val: any, min: number, max: number, fallback: number): number => {
                const num = Number(val);
                if (typeof num !== 'number' || isNaN(num) || !isFinite(num)) {
                    return fallback;
                }
                return Math.max(min, Math.min(max, num));
            };
            return {
                G: getSafeVal(values[0], 0.1, 5.0, 1.0),
                alpha: getSafeVal(values[1], 0.1, 2.0, 1.0),
                strongForce: getSafeVal(values[2], 0.1, 5.0, 1.0),
                weakForce: getSafeVal(values[3], 0.1, 5.0, 1.0),
                lambda: getSafeVal(values[4], 0.1, 3.0, 1.0),
                c: getSafeVal(values[5], 0.1, 3.0, 1.0),
                hbar: getSafeVal(values[6], 0.1, 3.0, 1.0), // slider min in UI is 0.0, but let's clamp at 0.1 for physical meaning
                darkMatter: getSafeVal(values[7], 0.0, 1.0, 0.25),
                baryon: getSafeVal(values[8], 0.01, 0.2, 0.05),
                H0: getSafeVal(values[9], 0.001, 1.0, 0.01),
                softening: getSafeVal(values[10], 0.01, 1.0, 0.1)
            };
        } catch (e) {
            console.error("Failed to decode seed:", e);
            return DEFAULT_CONSTANTS;
        }
    }

    useEffect(() => {
        if (!containerRef.current) return;
        if (engineRef.current) return; // Prevent double initialization

        try {
            const engine = new Engine(containerRef.current);
            engineRef.current = engine;
            engine.physicsConstants = physicsRef.current;
            engine.isPaused = isPausedRef.current;
            engine.timeScale = timeScaleRef.current;
            engine.isPlayingCosmic = isPlayingCosmicRef.current;
            engine.cosmicAge = cosmicAgeRef.current;

            const nebulaSystem = new NebulaSystem(engine.scene);
            nebulaSystemRef.current = nebulaSystem;

            const controls = new OrbitControls(engine.camera, engine.renderer.domElement);
            controls.enableDamping = true;
            controls.dampingFactor = 0.05;
            controls.maxDistance = 2500;
            controls.minDistance = 2;
            controlsRef.current = controls;

            const initialHero = engine.heroStars[0];
            if (initialHero) {
                engine.selectedStar = initialHero;
                setSelectedStar(initialHero);
                const initialOffset = computeDefaultStarCameraOffset(initialHero, engine.camera);
                snapCameraToTarget(engine.camera, controls, initialHero.position.clone(), initialOffset);
                controls.saveState();
            }

            if (!nbodyWorkerRef.current) {
                const worker = new Worker(new URL('../../simulation/nbodyWorker.ts', import.meta.url), { type: 'module' });
                nbodyWorkerRef.current = worker;
                
                let lastDriftWarnMs = 0;
                worker.onmessage = (e) => {
                    if ((e.data.type === 'UPDATE' || e.data.type === 'ROSTER') && e.data.generation !== workerGeneration) return;
                    if (e.data.type === 'UPDATE') {
                        nbodyBufferRef.current = e.data.buffer;
                        if (engineRef.current) {
                            engineRef.current.nbodyBuffer = e.data.buffer;
                            const workerSimYr = e.data.sim_time_yr;
                            const engineDynYr = engineRef.current.dynamicsTimeYears;
                            if (
                                typeof workerSimYr === 'number' &&
                                Number.isFinite(workerSimYr) &&
                                engineDynYr > 1.0 &&
                                Math.abs(workerSimYr - engineDynYr) / engineDynYr > 0.05
                            ) {
                                const nowMs = performance.now();
                                if (nowMs - lastDriftWarnMs >= 5000) {
                                    lastDriftWarnMs = nowMs;
                                    console.warn(
                                        `[nbody] dynamics clock drift >5%: worker=${workerSimYr.toFixed(3)} yr, engine=${engineDynYr.toFixed(3)} yr`
                                    );
                                }
                            }
                        }
                    } else if (e.data.type === 'ROSTER') {
                        if (typeof e.data.seq === 'number') rosterSeqAcked = e.data.seq;
                        // Stable-id roster channel (NOT the UPDATE stream):
                        // version-bumped so the engine applies it to the
                        // focused star's system, even a late-created one.
                        if (engineRef.current && Array.isArray(e.data.bodies)) {
                            nbodyBufferRef.current = null;
                            engineRef.current.nbodyBuffer = null;
                            engineRef.current.nbodyRoster = e.data.bodies;
                            engineRef.current.nbodyRosterVersion++;
                        }
                    } else if (e.data.type === 'SIM_EVENT') {
                        const event = e.data.event;
                        if (event?.type === 'DESTRUCTION' || event?.type === 'ACCRETION') {
                            if (e.data.generation !== workerGeneration) return;
                            const star = selectedStarRef.current ?? engineRef.current?.heroStars[0];
                            if (event.actorId && event.positions?.[0]) {
                                star?.planetarySystem?.destroyBody(event.actorId, event.positions[0], event.type === 'ACCRETION');
                            }
                        }
                        // Physics-event channel: worker arrival order is the
                        // log order — never dropped, never reordered.
                        ingestWorkerEvent(
                            actionLog,
                            e.data.event,
                            engineRef.current?.cosmicAge ?? 0
                        );
                    }
                };

                worker.onerror = (err) => {
                    console.error('[NBodyWorker] Uncaught error:', err);
                };

                // M3: INIT with an EMPTY roster (bodies: [] below) so no
                // hardcoded demo bodies (earth/jupiter/halley) leak into the
                // simulation. Because clean load selects heroStars[0] and
                // PlanetarySystem treats any non-null worker buffer (including
                // Float32Array(0)) as authoritative (isBufferDriven = buffer != null),
                // immediately re-key initialHero through the shared helper below
                // so its planets, orbit lines, and astrobiology telemetry populate
                // on frame 1. Gravity seed: the no-selection fallback star's
                // current mass (also accurate for any pre-rekey state).
                const hero0Mass = engine.heroStars[0]?.currentMass ?? engine.heroStars[0]?.mass;
                const centralMass = typeof hero0Mass === 'number' && Number.isFinite(hero0Mass) && hero0Mass > 0 ? hero0Mass : 1.0;
                lastSyncedWorkerMassRef.current = centralMass;
                
                worker.postMessage({
                    type: 'INIT',
                    payload: {
                        bodies: [],
                        generation: workerGeneration,
                        centralMass_solar: centralMass,
                        clock: 'engine',
                        isRunning: !isPausedRef.current,
                        seq: nextRosterSeq()
                    }
                });

                if (initialHero) {
                    invalidateNBodySnapshot();
                    rekeyNBodyForStar(initialHero, engine.renderer, worker);
                }

                engine.onDynamicsAdvance = (dtYr) =>
                    worker.postMessage({ type: 'ADVANCE', payload: { dt_yr: dtYr } });

                // M2: recycle/respawn re-key. A star that exhausts its lifecycle
                // resamples mass and rebuilds its roster out from under the
                // worker, which otherwise keeps integrating the PRE-recycle
                // roster under the old mass. Re-key through the SAME shared
                // helper as every selection path (RESET_BODIES with the exact
                // selection-path payload shape — no new message types), and
                // ONLY when the recycled star is the focused one: the worker
                // holds exactly one roster (the focus star's body set), so a
                // background star's recycle must not clobber the live
                // simulation. After a recycle the star is a NEBULA newborn with
                // no planets, so the helper takes its planet-less branch and
                // clears the worker to an empty roster under the post-resample
                // currentMass (synced in recycleToNewGeneration / respawn —
                // never the stale pre-recycle or birth mass, per the H1 fix).
                engine.onStarRecycled = (star) => {
                    const workerNow = nbodyWorkerRef.current;
                    const eng = engineRef.current;
                    if (!workerNow || !eng) return;
                    const focused = eng.selectedStar ?? eng.heroStars[0];
                    if (star === focused) {
                        invalidateNBodySnapshot();
                        rekeyNBodyForStar(star, eng.renderer, workerNow);
                        const rawMass = star.currentMass ?? star.mass;
                        lastSyncedWorkerMassRef.current = Number.isFinite(rawMass) && rawMass > 0 ? rawMass : 1.0;
                    }
                };
            }

            const raycaster = new THREE.Raycaster();
            const mouse = new THREE.Vector2();
            let isDragging = false;
            let mouseDownPos = { x: 0, y: 0 };

            const onPointerDown = (e: PointerEvent) => {
                isDragging = false;
                mouseDownPos = { x: e.clientX, y: e.clientY };
            };

            const onPointerMove = (e: PointerEvent) => {
                if (Math.abs(e.clientX - mouseDownPos.x) > 5 || Math.abs(e.clientY - mouseDownPos.y) > 5) {
                    isDragging = true;
                }
            };

            const onPointerUp = (e: PointerEvent) => {
                if (e.target !== engine.renderer.domElement) return;
                if (isDragging || e.button !== 0) return;

                mouse.x = (e.clientX / window.innerWidth) * 2 - 1;
                mouse.y = -(e.clientY / window.innerHeight) * 2 + 1;
                raycaster.setFromCamera(mouse, engine.camera);

                const hitMeshes = engine.heroStars.slice(0, engine.activeHeroStarCount).filter(h => h.visible && h.t >= 0).map(h => h.hitMesh);
                const intersects = raycaster.intersectObjects(hitMeshes);

                if (intersects.length > 0) {
                    const hit = intersects[0].object;
                    const system = hit.parent as HeroStarSystem;
                    if (nbodyWorkerRef.current) {
                        invalidateNBodySnapshot();
                        rekeyNBodyForStar(system, engine.renderer, nbodyWorkerRef.current);
                        const rawMass = system.currentMass ?? system.mass;
                        lastSyncedWorkerMassRef.current = Number.isFinite(rawMass) && rawMass > 0 ? rawMass : 1.0;
                    }
                    selectedStarRef.current = system;
                    setSelectedStar(system);
                    engine.selectedStar = system;

                    const targetPos = system.position.clone();
                    const bhOffset = system.blackHoleFocusOffset(engine.camera);
                    const diff = engine.camera.position.clone().sub(controls.target);
                    const focusDist = computeStarFocusDistance(system);
                    const camOffset = bhOffset
                        ? bhOffset
                        : (diff.lengthSq() > 1e-6 ? diff : new THREE.Vector3(0, 0, 40)).normalize().multiplyScalar(focusDist);
                    snapCameraToTarget(engine.camera, controls, targetPos, camOffset);
                } else {
                    // Empty-space tap → spawn a live n-body body (Phase B).
                    // Primary: intersect the tap ray with the ecliptic (y=0)
                    // plane. Fallback (camera edge-on, ray parallel to the
                    // plane): intersect a camera-facing plane through the
                    // focus star. Worker frame is AU at 12 world units per AU.
                    const focus = selectedStarRef.current ?? engine.heroStars[0];
                    if (focus && nbodyWorkerRef.current) {
                        const ecliptic = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
                        const hitPoint = new THREE.Vector3();
                        let world = raycaster.ray.intersectPlane(ecliptic, hitPoint);
                        if (!world) {
                            const camDir = engine.camera.getWorldDirection(new THREE.Vector3());
                            const facing = new THREE.Plane().setFromNormalAndCoplanarPoint(camDir, focus.position);
                            world = raycaster.ray.intersectPlane(facing, hitPoint);
                        }
                        if (world) {
                            const ORBIT_SCALE = 12.0;
                            const rel = world.clone().sub(focus.position);
                            // Renderer maps worker (x, y, z) -> world
                            // (x, z, y): invert it back to worker frame.
                            let px = rel.x / ORBIT_SCALE;
                            let py = rel.z / ORBIT_SCALE;
                            let pz = rel.y / ORBIT_SCALE;
                            // Clamp the spawn radius deterministically: past
                            // 100 AU a tap is a misclick, inside 0.05 AU the
                            // circular-orbit speed diverges.
                            const MAX_SPAWN_AU = 100;
                            const MIN_SPAWN_AU = 0.05;
                            const r = Math.sqrt(px * px + py * py + pz * pz);
                            if (r > MAX_SPAWN_AU) {
                                const s = MAX_SPAWN_AU / r;
                                px *= s; py *= s; pz *= s;
                            } else if (r < MIN_SPAWN_AU) {
                                if (r > 1e-9) {
                                    const s = MIN_SPAWN_AU / r;
                                    px *= s; py *= s; pz *= s;
                                } else {
                                    px = MIN_SPAWN_AU; py = 0; pz = 0;
                                }
                            }
                            spawnBodyAtRef.current({ x: px, y: py, z: pz });
                        }
                    }
                }
            };

            window.addEventListener('pointerdown', onPointerDown);
            window.addEventListener('pointermove', onPointerMove);
            window.addEventListener('pointerup', onPointerUp);

            // Instantiate Simulation Coordinator
            // H3 fix: pass a getter, not a snapshot — useWebSocket replaces
            // wsRef.current on reconnect, and a captured socket would silently
            // stop the 5 Hz sim-state feed after the first reconnect.
            const coordinator = new SimulationCoordinator(engine, () => wsRef.current);
            coordinatorRef.current = coordinator;
            coordinator.onAstrobiologyUpdate = (data) => {
                setAstrobiologyData(data);
            };

            const coordRefSets: HudCoordRefs[] = [hudRefs, badgeCoordRefs, attitudeCoordRefs];
            let lastDestructionKey = '';
            let lastTrackedStar: HeroStarSystem | null = engine.heroStars[0] ?? null;
            const lastTrackedPos = new THREE.Vector3();
            if (lastTrackedStar) lastTrackedPos.copy(lastTrackedStar.position);
            const _trackDelta = new THREE.Vector3();
            const shotHook = typeof window !== 'undefined' ? createShotHook(window.location.search) : null;

            coordinator.onTick = (cosmicAgeVal, delta) => {
                try {
                    registerFrameDeltaRef.current(delta, performance.now());

                    const focusedStar = selectedStarRef.current ?? engine.heroStars[0];
                    if (encounterStarRef.current && encounterStarRef.current !== focusedStar) {
                        restoreDynamicsRate();
                    }
                    if (focusedStar && nbodyWorkerRef.current) {
                        const bounds = focusedStar.planetarySystem?.destructionBounds(physicsRef.current.strongForce || 1);
                        const destructionKey = `${workerGeneration}:${bounds?.blastRadius_au ?? 0}:${bounds?.captureRadius_au ?? 0}`;
                        if (destructionKey !== lastDestructionKey) {
                            lastDestructionKey = destructionKey;
                            nbodyWorkerRef.current.postMessage({ type: 'UPDATE_DESTRUCTION', payload: {
                                generation: workerGeneration,
                                blastRadius_au: bounds?.blastRadius_au ?? 0,
                                captureRadius_au: bounds?.captureRadius_au ?? 0,
                            } });
                        }
                        const currentMass = focusedStar.currentMass ?? focusedStar.mass;
                        const lastSynced = lastSyncedWorkerMassRef.current;
                        if (
                            Number.isFinite(currentMass) &&
                            currentMass > 0 &&
                            (lastSynced <= 0 || Math.abs(currentMass - lastSynced) / lastSynced > 0.01)
                        ) {
                            lastSyncedWorkerMassRef.current = currentMass;
                            nbodyWorkerRef.current.postMessage({
                                type: 'UPDATE_CENTRAL_MASS',
                                payload: {
                                    centralMass_solar: currentMass,
                                    rescaleVelocities: Boolean(engine.isScrubbing),
                                }
                            });
                        }
                    }

                    if (isPlayingCosmicRef.current && !isGlobalScrubbingRef.current) {
                        cosmicAgeRef.current = cosmicAgeVal;
                        if (hudRefs.globalTimelineFill.current) {
                            hudRefs.globalTimelineFill.current.style.width = `${(cosmicAgeVal / 14.0) * 100}%`;
                        }
                        if (hudRefs.globalSlider.current) {
                            hudRefs.globalSlider.current.setAttribute('aria-valuenow', cosmicAgeVal.toFixed(2));
                            hudRefs.globalSlider.current.setAttribute('aria-valuetext', `${cosmicAgeVal.toFixed(2)} Billion Years`);
                        }
                        if (Math.floor(engine.appTime * 2) !== Math.floor((engine.appTime - delta) * 2)) {
                            setCosmicAge(cosmicAgeVal);
                        }
                    }

                    if (nebulaSystemRef.current) {
                        const focus = selectedStarRef.current;
                        const bhFramed = !!focus
                            && focus.phase === PHASES.REMNANT
                            && focus.mass >= STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_BLACK_HOLE;
                        nebulaSystemRef.current.setFocusDim(bhFramed ? engine.pipeline.lensingStrength : 0);
                        nebulaSystemRef.current.update(delta, engine.appTime);
                    }

                    const tracked = selectedStarRef.current ?? engine.heroStars[0] ?? null;
                    if (tracked) {
                        if (tracked === lastTrackedStar) {
                            _trackDelta.subVectors(tracked.position, lastTrackedPos);
                            if (_trackDelta.lengthSq() > 0) {
                                engine.camera.position.add(_trackDelta);
                                controls.target.add(_trackDelta);
                            }
                        }
                        lastTrackedStar = tracked;
                        lastTrackedPos.copy(tracked.position);
                    } else {
                        lastTrackedStar = null;
                    }

                    controls.update();

                    // H1 fix: update every consumer's dedicated coordinate refs.
                    // Sharing one ref object across conditionally-mounted
                    // elements lets React null it on unmount, permanently
                    // freezing these readouts for still-mounted consumers.
                    for (const coordRefs of coordRefSets) {
                        if (coordRefs.hudX.current) coordRefs.hudX.current.innerText = engine.camera.position.x.toFixed(4);
                        if (coordRefs.hudY.current) coordRefs.hudY.current.innerText = engine.camera.position.y.toFixed(4);
                        if (coordRefs.hudZ.current) coordRefs.hudZ.current.innerText = engine.camera.position.z.toFixed(4);
                    }
                    if (hudRefs.hudAge.current) hudRefs.hudAge.current.innerText = cosmicAgeVal.toFixed(2);

                    if (selectedStarRef.current) {
                        const s = selectedStarRef.current;
                        const phaseLabel = formatHudPhaseLabel(s);

                        if (uiRefs.phase.current && uiRefs.phase.current.innerText !== phaseLabel) {
                            uiRefs.phase.current.innerText = phaseLabel;
                        }
                        if (uiRefs.temp.current) uiRefs.temp.current.innerText = Math.round(s.currentTemp).toLocaleString();
                        if (uiRefs.mass.current) uiRefs.mass.current.innerText = (s.currentMass ?? s.mass).toFixed(2);
                        if (uiRefs.age.current) uiRefs.age.current.innerText = s.currentRealAge.toFixed(1);
                        if (uiRefs.lum.current) uiRefs.lum.current.innerText = s.currentLum.toFixed(3);
                        
                        const maxT = STELLAR_CONSTANTS.PHASE_BOUNDARIES.LIFECYCLE_MAX;
                        const perc = Math.min(100, Math.max(0, Math.round((s.t / maxT) * 100)));
                        if (uiRefs.timelineFill.current) uiRefs.timelineFill.current.style.width = `${perc}%`;
                        if (uiRefs.stellarSlider.current) {
                            uiRefs.stellarSlider.current.setAttribute('aria-valuenow', perc.toString());
                            uiRefs.stellarSlider.current.setAttribute('aria-valuetext', `${perc}% of Stellar Lifecycle (${phaseLabel})`);
                        }
                    }
                    if (shotHook && !shotHook.captured) {
                        shotHook.onFrame(engine);
                    }
                } catch (err: any) {
                    console.error('[AetherGenesis] Tick callback error:', err);
                    engine.stop();
                    setFatalError((prev) => prev || (err.message || 'Unknown render error'));
                }
            };

            // Start the engine playhead and rendering loop
            engine.start();

            const handleResize = () => {
                engine.resize(window.innerWidth, window.innerHeight);
            };

            window.addEventListener('resize', handleResize);

            return () => {
                shotHook?.cancel();
                window.removeEventListener('resize', handleResize);
                window.removeEventListener('pointerdown', onPointerDown);
                window.removeEventListener('pointermove', onPointerMove);
                window.removeEventListener('pointerup', onPointerUp);
                
                engine.stop();
                engine.onDynamicsAdvance = null;

                if (nbodyWorkerRef.current) {
                    nbodyWorkerRef.current.terminate();
                    nbodyWorkerRef.current = null;
                }
                nbodyBufferRef.current = null;

                if (controlsRef.current) {
                    controlsRef.current.dispose();
                    controlsRef.current = null;
                }

                if (nebulaSystemRef.current) {
                    nebulaSystemRef.current.dispose();
                    nebulaSystemRef.current = null;
                }

                if (coordinatorRef.current) {
                    coordinatorRef.current.dispose();
                    coordinatorRef.current = null;
                }

                engine.dispose();
                engineRef.current = null;
            };
        } catch (err: any) {
            setFatalError(err.message);
        }
    // Engine mount effect: run once. Dynamic values are read from refs
    // (selectedStarRef, physicsRef, etc.); re-running would dispose and
    // re-init Three.js incorrectly.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // #13 fix — deselect re-keys the worker to the coordinator's
    // no-selection fallback (heroStars[0]) so the previously selected
    // star's bodies cannot persist as stale state. Every deselect
    // affordance (Escape in useKeyboardShortcuts, the InspectPanel and
    // AstrobiologyPanel close buttons) funnels through
    // setSelectedStar(null), so this star->null transition is the single
    // deselect path. Select transitions are untouched: click-select and
    // preset-select already re-key with currentMass (H-N1) before this runs.
    const prevSelectedStarRef = useRef<HeroStarSystem | null>(null);
    useEffect(() => {
        if (engineRef.current) {
            engineRef.current.selectedStar = selectedStar;
        }
        if (prevSelectedStarRef.current !== null && selectedStar === null) {
            const engine = engineRef.current;
            const worker = nbodyWorkerRef.current;
            if (engine && worker) {
                invalidateNBodySnapshot();
                // Same shared re-key the selection path uses, targeting the
                // coordinator's fallback (SimulationCoordinator falls back to
                // engine.selectedStar || engine.heroStars[0]).
                const fallback = engine.heroStars[0];
                if (fallback) {
                    rekeyNBodyForStar(fallback, engine.renderer, worker);
                    const rawMass = fallback.currentMass ?? fallback.mass;
                    lastSyncedWorkerMassRef.current = Number.isFinite(rawMass) && rawMass > 0 ? rawMass : 1.0;
                } else {
                    clearNBodyWorker(worker);
                    lastSyncedWorkerMassRef.current = 1.0;
                }
            }
        }
        prevSelectedStarRef.current = selectedStar;
    }, [selectedStar, invalidateNBodySnapshot]);

    // Sync play/pause cosmic to engine
    useEffect(() => {
        if (engineRef.current) {
            engineRef.current.isPlayingCosmic = isPlayingCosmic;
        }
    }, [isPlayingCosmic]);

    // Wrapped scrub handlers to sync to engine properties
    const wrappedOnGlobalScrubStart = useCallback((e: React.PointerEvent) => {
        if (engineRef.current) engineRef.current.isGlobalScrubbing = true;
        onGlobalScrubStart(e);
        if (engineRef.current) {
            engineRef.current.cosmicAge = cosmicAgeRef.current;
        }
    }, [onGlobalScrubStart, cosmicAgeRef]);

    const wrappedOnGlobalScrubMove = useCallback((e: React.PointerEvent) => {
        onGlobalScrubMove(e);
        if (engineRef.current) {
            engineRef.current.cosmicAge = cosmicAgeRef.current;
        }
    }, [onGlobalScrubMove, cosmicAgeRef]);

    const wrappedOnGlobalScrubEnd = useCallback(() => {
        if (engineRef.current) engineRef.current.isGlobalScrubbing = false;
        onGlobalScrubEnd();
    }, [onGlobalScrubEnd]);

    const wrappedOnScrubStart = useCallback((e: React.PointerEvent) => {
        if (engineRef.current) engineRef.current.isScrubbing = true;
        onScrubStart(e);
    }, [onScrubStart]);

    const wrappedOnScrubMove = useCallback((e: React.PointerEvent) => {
        onScrubMove(e);
    }, [onScrubMove]);

    const syncWorkerAfterScrub = useCallback((star: HeroStarSystem) => {
        const worker = nbodyWorkerRef.current;
        if (!worker) return;
        const rawMass = star.currentMass ?? star.mass;
        const mass = Number.isFinite(rawMass) && rawMass > 0 ? rawMass : 1.0;
        const engine = engineRef.current;
        // An unacked roster post (e.g. an ADD_BODY still in flight) means the
        // empty roster is stale: treat it as live so the spawn is not wiped.
        const rosterSettled = rosterSeqAcked === rosterSeqPosted;
        const hasLiveBodies = !rosterSettled || (engine?.nbodyRoster?.length ?? 0) > 0;
        if (
            engine &&
            !hasLiveBodies &&
            star.phase === PHASES.MAIN_SEQUENCE &&
            (!star.planetarySystem || engine.nbodyRoster !== null)
        ) {
            invalidateNBodySnapshot();
            rekeyNBodyForStar(star, engine.renderer, worker);
            lastSyncedWorkerMassRef.current = mass;
            return;
        }
        worker.postMessage({
            type: 'UPDATE_CENTRAL_MASS',
            payload: { centralMass_solar: mass },
        });
        lastSyncedWorkerMassRef.current = mass;
    }, [invalidateNBodySnapshot]);

    const wrappedOnScrubEnd = useCallback(() => {
        if (engineRef.current) engineRef.current.isScrubbing = false;
        onScrubEnd();
        const star = selectedStarRef.current;
        if (star && engineRef.current) {
            const cosmicAgeVal = engineRef.current.cosmicAge ?? cosmicAgeRef.current ?? 5.0;
            const effG = Math.max(0.01, engineRef.current.physicsConstants?.G ?? physicsRef.current?.G ?? 1.0);
            applyStarLifecycleScrub(star, star.t, cosmicAgeVal, effG);
            syncWorkerAfterScrub(star);
        }
    }, [onScrubEnd, selectedStarRef, cosmicAgeRef, syncWorkerAfterScrub]);

    return {
        selectedStar,
        setSelectedStar: selectStarFromUi,
        isPaused,
        setIsPaused,
        fatalError,
        setFatalError,
        hudRefs,
        uiRefs,
        badgeCoordRefs,
        attitudeCoordRefs,
        physics,
        setPhysics,
        cosmicAge,
        setCosmicAge,
        isPlayingCosmic,
        setIsPlayingCosmic,
        isConstantsOpen,
        setIsConstantsOpen,
        currentTier, 
        fps, 
        showTierDownIndicator, 
        diagnosticsEnabled,
        setDiagnosticsEnabled,
        diagnostics,
        resetDiagnostics,
        numHeroStars: engineRef.current?.activeHeroStarCount ?? getNumStarsForTier(currentTier),
        onScrubStart: wrappedOnScrubStart,
        onScrubMove: wrappedOnScrubMove,
        onScrubEnd: wrappedOnScrubEnd,
        onGlobalScrubStart: wrappedOnGlobalScrubStart,
        onGlobalScrubMove: wrappedOnGlobalScrubMove,
        onGlobalScrubEnd: wrappedOnGlobalScrubEnd,
        onKeyDown: (e: React.KeyboardEvent, global: boolean) => {
            const k = e.key;
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(k)) return;
            e.preventDefault();
            if (global) {
                let a = k==='Home'?0 : k==='End'?14 : cosmicAgeRef.current+(k==='ArrowLeft'?-0.1:0.1);
                a = Math.max(0, Math.min(14, a));
                setCosmicAge(a); cosmicAgeRef.current = a;
                if (engineRef.current) {
                    engineRef.current.cosmicAge = a;
                }
                const formattedAge = a.toFixed(2);
                e.currentTarget.setAttribute('aria-valuenow', formattedAge);
                e.currentTarget.setAttribute('aria-valuetext', `${formattedAge} Billion Years`);
            } else if (selectedStarRef.current) {
                const star = selectedStarRef.current;
                const maxT = STELLAR_CONSTANTS.PHASE_BOUNDARIES.LIFECYCLE_MAX;
                const t = k==='Home'?0 : k==='End'?maxT : star.t+(k==='ArrowLeft'?-0.015:0.015);
                const cosmicAgeVal = engineRef.current?.cosmicAge ?? cosmicAgeRef.current ?? 5.0;
                const effG = Math.max(0.01, engineRef.current?.physicsConstants?.G ?? physicsRef.current?.G ?? 1.0);
                const { percentage: perc, phaseName } = applyStarLifecycleScrub(star, t, cosmicAgeVal, effG);
                syncWorkerAfterScrub(star);
                e.currentTarget.setAttribute('aria-valuenow', perc.toString());
                e.currentTarget.setAttribute('aria-valuetext', `${perc}% of Stellar Lifecycle (${phaseName})`);
            }
        },
        currentSeed: encodeSeed(physics),
        resetCamera,
        centerOnStar,
        timeScale,
        setTimeScale,
        astrobiologyData,
        isCatalogOpen,
        setIsCatalogOpen,
        showHabitableZoneOverlay,
        setShowHabitableZoneOverlay,
        loadStarPreset,
        addBodyToSimulation,
        spawnBodyAt,
        playDestruction,
        spawnDefaultBody,
        spawnBody: spawnDefaultBody,
        engineRef,
        camera: engineRef.current?.camera ?? null,
        heroStars: engineRef.current?.heroStars ?? []
    };
}

// Default export mirrors the named H-N1 helper so the e2e contract test can
// default-import it directly without mounting the hook.
export default rekeyNBodyForStar;
