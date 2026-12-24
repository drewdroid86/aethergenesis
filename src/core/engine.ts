import * as THREE from 'three';
import { HeroStarSystem, beginRecycleFrame } from '../rendering/systems/HeroStarSystem';
import { PhysicsConstants, DEFAULT_CONSTANTS } from '../types/physics';
import { CometSystem } from '../rendering/systems/CometSystem';
import { DysonSwarmSystem } from '../rendering/systems/DysonSwarmSystem';
import { AsteroidBeltSystem, ASTEROID_BELT_CAPACITY } from '../rendering/systems/AsteroidBeltSystem';
import { detectPerformanceTier, getNumStarsForTier, type PerformanceTier } from '../utils/performance';
import { Pipeline } from '../rendering/pipeline';
import {
    createStellarState,
    StellarState,
    StellarPhase,
    PhaseTransitionEvent,
    computeMainSequenceLifetime,
    computeSpectralClass,
    computeRemnantType,
    computeSchwarzschild,
} from '../simulation/StellarPhysics';
import { PHASES, STELLAR_CONSTANTS } from './constants';
import { DYNAMICS_RATE, type TimeScaleMode } from '../constants/simulation';
import { PlanetarySystem, PlanetarySystemQueue } from '../rendering/systems/PlanetarySystem';
import type { BodyRosterEntry } from '../rendering/systems/PlanetarySystem';
import { actionLog } from '../simulation/ActionLog';
import { setStellarAge } from '../simulation/stellarAge';

/** Numeric PHASES value → StellarPhase name for log payloads. */
const PHASE_NUM_TO_NAME: Record<number, StellarPhase> = {
    0: 'nebula',
    1: 'protostar',
    2: 'main_sequence',
    3: 'red_giant',
    4: 'supernova',
    5: 'remnant',
};



/** Maximum number of simultaneous THREE.PointLights allowed in the scene.
 *  Prevents exceeding MAX_FRAGMENT_UNIFORM_VECTORS(1024) on MeshStandardMaterial planets. */
const MAX_ACTIVE_POINT_LIGHTS = 12;

export class Engine {
    scene: THREE.Scene;
    camera: THREE.PerspectiveCamera;
    renderer: THREE.WebGLRenderer;
    pipeline: Pipeline;
    cometSystem: CometSystem;
    dysonSwarmSystem: DysonSwarmSystem;
    asteroidBeltSystem: AsteroidBeltSystem;
    heroStars: HeroStarSystem[] = [];
    activeHeroStarCount: number = 0;
    appTime: number = 0;
    highestKardashevTier: number = 0;
    isPaused: boolean = false;
    container: HTMLElement;
    private phaseTransitionLog: PhaseTransitionEvent[] = [];

    // Decoupled Simulation States
    selectedStar: HeroStarSystem | null = null;
    isScrubbing: boolean = false;
    physicsConstants: PhysicsConstants = DEFAULT_CONSTANTS;
    cosmicAge: number = 5.0;
    simulatedTimeYears: number = 0;
    /** Unified orbital/comet dynamics clock (years), advanced once per unpaused frame. */
    dynamicsTimeYears: number = 0;
    /** Optional temporary dynamics rate override (e.g. staged encounter slow-motion), yr/s. */
    dynamicsRateOverride: number | null = null;
    timeScale: TimeScaleMode = 'orbital';
    nbodyBuffer: Float32Array | null = null;
    /**
     * Latest stable-id roster from the n-body worker (worker buffer order),
     * with a version bumped by the hook on every ROSTER message. Applied to
     * the focused star's PlanetarySystem in update() — the version check
     * covers systems (re)created after the roster arrived.
     */
    nbodyRoster: BodyRosterEntry[] | null = null;
    nbodyRosterVersion: number = 0;
    isPlayingCosmic: boolean = true;
    isGlobalScrubbing: boolean = false;
    showHabitableZone: boolean = false;

    private _frameId: number | null = null;
    private _lastFrameTime: number = 0;

    // Tick callback for decoupled integrations
    onTick: ((delta: number, appTime: number) => void) | null = null;
    onDynamicsAdvance: ((dtYr: number) => void) | null = null;

    /**
     * M2: forwarded from each HeroStarSystem's onRecycle (wired in
     * createHeroStars, so late-created stars are covered). The hook sets this
     * to the focus-gated worker re-key; the engine itself never posts.
     */
    onStarRecycled: ((star: HeroStarSystem) => void) | null = null;

    start() {
        if (this._frameId !== null) return;
        this._lastFrameTime = performance.now();
        const loop = () => {
            this._frameId = requestAnimationFrame(loop);
            if (this.renderer) {
                this.renderer.info.reset();
            }
            const now = performance.now();
            const delta = Math.max(0.001, Math.min((now - this._lastFrameTime) / 1000, 0.05));
            this._lastFrameTime = now;
            
            if (!this.isPaused) {
                const dynamicsRate = this.dynamicsRateOverride ?? DYNAMICS_RATE[this.timeScale];
                const dynDeltaYr = delta * dynamicsRate;
                this.dynamicsTimeYears += dynDeltaYr;
                if (dynDeltaYr > 0) this.onDynamicsAdvance?.(dynDeltaYr);
            }
            if (!this.isPaused && this.isPlayingCosmic && !this.isGlobalScrubbing) {
                const elapsedYears =
                    this.timeScale === 'cosmic'
                        ? delta * 200000000
                        : this.timeScale === 'orbital'
                            ? delta * DYNAMICS_RATE.orbital
                            : delta / 31557600;
                this.simulatedTimeYears += elapsedYears;
                this.cosmicAge += elapsedYears / 1e9;
                if (this.cosmicAge > 14) {
                    this.cosmicAge = 0;
                    this.respawnAllStars();
                }
            }

            this.update(delta);

            if (this.onTick) {
                this.onTick(delta, this.appTime);
            }
        };
        this._frameId = requestAnimationFrame(loop);
    }

    stop() {
        if (this._frameId !== null) {
            cancelAnimationFrame(this._frameId);
            this._frameId = null;
        }
    }

    private _cachedStellarState: StellarState | null = null;
    private _cachedStarId: string = '';
    private _cachedStarMass: number = -1;
    private _cachedStarAgeYr: number = -1;
    private _cachedStarPhase: number = -1;
    private _cachedStarMetallicity: number = -1;
    private _cachedStarTemp: number = -1;
    private _cachedStarLum: number = -1;
    private _cachedStarRadius: number = -1;
    private _cachedStarCurrentMass: number = -1;

    getStellarState(): StellarState {
        const star = this.selectedStar || this.heroStars[0];
        if (star) {
            const ageYr = star.currentRealAge * 1e6;
            const metallicity = star.metallicity_Z ?? 0.02;
            const liveMass = Number.isFinite(star.currentMass) && star.currentMass > 0 ? star.currentMass : star.mass;
            const liveTemp = Number.isFinite(star.currentTemp) && star.currentTemp >= 0 ? star.currentTemp : -1;
            const liveLum = Number.isFinite(star.currentLum) && star.currentLum >= 0 ? star.currentLum : -1;
            const liveRadius = Number.isFinite(star.currentRadius) && star.currentRadius > 0 ? star.currentRadius : -1;
            if (
                this._cachedStellarState &&
                this._cachedStarId === star.physicsId &&
                this._cachedStarMass === star.mass &&
                this._cachedStarAgeYr === ageYr &&
                this._cachedStarPhase === star.phase &&
                this._cachedStarMetallicity === metallicity &&
                this._cachedStarTemp === liveTemp &&
                this._cachedStarLum === liveLum &&
                this._cachedStarRadius === liveRadius &&
                this._cachedStarCurrentMass === liveMass
            ) {
                return this._cachedStellarState;
            }
            const state = createStellarState(
                star.physicsId,
                star.mass,
                metallicity,
                ageYr
            );
            const mappedPhase = PHASE_NUM_TO_NAME[star.phase];
            if (mappedPhase) {
                state.phase = mappedPhase;
            }
            state.mass_solar = liveMass;
            if (liveTemp >= 0) state.temperature_K = liveTemp;
            if (liveLum >= 0) state.luminosity_solar = liveLum;
            if (liveRadius > 0) state.radius_solar = liveRadius;
            state.spectralClass = computeSpectralClass(state.temperature_K);
            state.absoluteMagnitude = state.luminosity_solar <= 0 ? 99 : 4.83 - 2.5 * Math.log10(state.luminosity_solar);
            state.hrPosition = {
                logT: state.temperature_K > 0 ? Math.log10(state.temperature_K) : 0,
                logL: state.luminosity_solar > 0 ? Math.log10(state.luminosity_solar) : -10,
            };
            if (state.phase === 'remnant') {
                const remnantType = computeRemnantType(state.mass_solar);
                state.remnantType = remnantType;
                if (remnantType === 'black_hole') {
                    state.schwarzschildRadius_km = computeSchwarzschild(state.mass_solar);
                } else {
                    delete state.schwarzschildRadius_km;
                }
            } else {
                delete state.remnantType;
                delete state.schwarzschildRadius_km;
            }
            this._cachedStellarState = state;
            this._cachedStarId = star.physicsId;
            this._cachedStarMass = star.mass;
            this._cachedStarAgeYr = ageYr;
            this._cachedStarPhase = star.phase;
            this._cachedStarMetallicity = metallicity;
            this._cachedStarTemp = liveTemp;
            this._cachedStarLum = liveLum;
            this._cachedStarRadius = liveRadius;
            this._cachedStarCurrentMass = liveMass;
            return state;
        }
        return createStellarState('hero_star', 1.0, 0.02, 0);
    }
    getPhaseHistory() { return this.phaseTransitionLog; }

    forceSupernova() {
        const star = this.selectedStar || this.heroStars[0];
        if (!star) return;

        // Ensure mass >= 8.1 so supernova can physically occur across physics & phase renderers
        const mass = Math.max(star.mass, 8.1);
        star.lifespanReal = computeMainSequenceLifetime(mass) / 1e6;
        const nextBaseRadius = Math.pow(mass, 0.8) * 0.8;
        star.syncMass(mass, nextBaseRadius);
        star.phase = PHASES.SUPERNOVA;

        // Advance normalized timeline progress t to supernova phase start (1.2 τ_MS)
        setStellarAge(star, (STELLAR_CONSTANTS.PHASE_BOUNDARIES.SUPERNOVA_START + 0.01) * star.lifespanReal, this.cosmicAge, this.physicsConstants.G);
    }

    advanceTime(years: number) {
        const star = this.selectedStar || this.heroStars[0];
        if (!star) return;

        if (!Number.isFinite(years)) return;
        setStellarAge(star, star.currentRealAge + years / 1e6, this.cosmicAge, this.physicsConstants.G);
    }

    private _frustum = new THREE.Frustum();
    private _projScreenMatrix = new THREE.Matrix4();
    private _backgroundStarGeo: THREE.BufferGeometry;
    private _backgroundStarMat: THREE.ShaderMaterial;
    private _activeStarBuffer: HeroStarSystem[] = []; // BOLT: Persistent buffer to avoid per-frame slice()
    private _lightCandidates: HeroStarSystem[] = []; // Scratch buffer for light culling sort

    private _insertionSort(arr: HeroStarSystem[]): void {
        const len = arr.length;
        for (let i = 1; i < len; i++) {
            const key = arr[i];
            const keyX = key.position.x;
            let j = i - 1;
            while (j >= 0 && arr[j].position.x > keyX) {
                arr[j + 1] = arr[j];
                j--;
            }
            arr[j + 1] = key;
        }
    }

    constructor(container: HTMLElement) {
        this.container = container;
        this.scene = new THREE.Scene();
        const ambientLight = new THREE.AmbientLight(0xffffff, 0.05);
        this.scene.add(ambientLight);
        this.camera = new THREE.PerspectiveCamera(75, window.innerWidth / window.innerHeight, 0.1, 8000);
        this.camera.position.z = 5;



        this.renderer = new THREE.WebGLRenderer({ antialias: true, alpha: false });
        this.renderer.info.autoReset = false;
        this.renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2)); // BOLT: Clamp to 2 for performance
        this.renderer.setSize(window.innerWidth, window.innerHeight);
        this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
        this.renderer.toneMappingExposure = 0.88;
        this.renderer.shadowMap.enabled = false;
        this.renderer.outputColorSpace = THREE.SRGBColorSpace;
        this.scene.background = new THREE.Color(0x050510);
        this.renderer.setClearColor(0x050510, 1);
        container.appendChild(this.renderer.domElement);

        this._backgroundStarGeo = new THREE.BufferGeometry();
        const backgroundStarVS = `
            attribute vec3 color;
            attribute float aSize;
            attribute float aPhase;
            uniform float uTime;
            varying vec3 vColor;
            varying float vTwinkle;
            void main() {
                vColor = color;
                vTwinkle = sin(uTime * 2.5 + aPhase) * 0.35 + 0.65;
                vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
                // Clamp the maximum: if the camera ever nears the shell,
                // -mvPosition.z approaches 0 and points blow up to
                // fullscreen blobs. Normal far-field sizes are unaffected.
                gl_PointSize = min(aSize * (300.0 / max(-mvPosition.z, 1.0)), 9.0);
                gl_Position = projectionMatrix * mvPosition;
            }
        `;

        const backgroundStarFS = `
            uniform float uOpacity;
            varying vec3 vColor;
            varying float vTwinkle;
            void main() {
                vec2 coord = gl_PointCoord - vec2(0.5);
                float distSq = dot(coord, coord);
                if (distSq > 0.25) discard;
                float gaussian = exp(-distSq * 14.0);
                gl_FragColor = vec4(vColor, gaussian * vTwinkle * uOpacity);
            }
        `;

        this._backgroundStarMat = new THREE.ShaderMaterial({
            vertexShader: backgroundStarVS,
            fragmentShader: backgroundStarFS,
            uniforms: {
                uTime: { value: 0 },
                uOpacity: { value: 0.9 }
            },
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false
        });
        this._backgroundStarMat.name = 'BackgroundStarfieldMaterial';
        (this._backgroundStarMat as any).customProgramCacheKey = () => 'background_starfield_material';

        const starVertices: number[] = [];
        const starColors: number[] = [];
        const starSizes: number[] = [];
        const starPhases: number[] = [];
        const _bgStarPalette = [
            new THREE.Color(1.00, 1.00, 1.00),  // pure white
            new THREE.Color(0.90, 0.95, 1.00),  // blue-white
            new THREE.Color(1.00, 0.97, 0.88),  // warm white
            new THREE.Color(1.00, 0.88, 0.60),  // yellow
            new THREE.Color(1.00, 0.60, 0.35),  // orange
        ];
        for (let i = 0; i < 5000; i++) {
            const theta = Math.random() * Math.PI * 2;
            const phi = Math.acos(2 * Math.random() - 1);
            const c = _bgStarPalette[Math.floor(Math.random() * _bgStarPalette.length)];
            starVertices.push(
                4000 * Math.sin(phi) * Math.cos(theta),
                4000 * Math.sin(phi) * Math.sin(theta),
                4000 * Math.cos(phi)
            );
            starColors.push(c.r, c.g, c.b);
            starSizes.push(1.5 + Math.random() * 2.5);
            starPhases.push(Math.random() * Math.PI * 2);
        }
        this._backgroundStarGeo.setAttribute('position', new THREE.Float32BufferAttribute(starVertices, 3));
        this._backgroundStarGeo.setAttribute('color', new THREE.Float32BufferAttribute(starColors, 3));
        this._backgroundStarGeo.setAttribute('aSize', new THREE.Float32BufferAttribute(starSizes, 1));
        this._backgroundStarGeo.setAttribute('aPhase', new THREE.Float32BufferAttribute(starPhases, 1));
        this.scene.add(new THREE.Points(this._backgroundStarGeo, this._backgroundStarMat));

        this.pipeline = new Pipeline(this.renderer, this.scene, this.camera);
        this.cometSystem = new CometSystem(this.scene);
        this.dysonSwarmSystem = new DysonSwarmSystem(this.scene);
        const initialTier = detectPerformanceTier();
        this.asteroidBeltSystem = new AsteroidBeltSystem(this.scene, ASTEROID_BELT_CAPACITY, initialTier);
        
        const initialPhysics = { ...DEFAULT_CONSTANTS };
        this.setHeroStarCount(getNumStarsForTier(initialTier), initialPhysics);
        this.camera.position.set(0, 2.04, 5.64);
        this.camera.lookAt(0, 0, 0);
    }

    createHeroStars(count: number, physicsConstants: PhysicsConstants) {
        const MAX_WORLD_RADIUS = 800;
        for (let i = 0; i < count; i++) {
            const star = new HeroStarSystem(this.cosmicAge, physicsConstants);
            // Phase A bridge: forward this star's phase transitions into the
            // action log (and fill the previously write-only phaseTransitionLog
            // behind getPhaseHistory) — no duplicated transition logic.
            star.onPhaseTransition = (from, to) => {
                const fromName = PHASE_NUM_TO_NAME[from] ?? `phase_${from}`;
                const toName = PHASE_NUM_TO_NAME[to] ?? `phase_${to}`;
                this.phaseTransitionLog.push({
                    from: fromName as StellarPhase,
                    to: toName as StellarPhase,
                    triggered_at_yr: star.currentRealAge * 1e6,
                    trigger_condition: 'hero_star_update',
                });
                if (this.phaseTransitionLog.length > 2000) {
                    this.phaseTransitionLog.splice(0, this.phaseTransitionLog.length - 2000);
                }
                actionLog.logEvent('PHASE_TRANSITION', {
                    actorId: star.physicsId,
                    cosmicAge: this.cosmicAge,
                    wallTimestamp: Date.now(),
                    note: `${fromName} -> ${toName}`,
                });
            };
            // M2 bridge: forward per-star recycle/respawn into the hook's
            // worker re-key (same pattern as onPhaseTransition above).
            star.onRecycle = (s) => {
                this.onStarRecycled?.(s);
            };
            if (this.heroStars.length === 0) {
                star.applyPreset(
                    {
                        name: 'Sol',
                        spectral_class: 'G2V',
                        mass_solar: 1.0,
                        luminosity_solar: 1.0,
                        temperature_K: 5778,
                        radius_solar: 1.0,
                        age_gyr: 4.6,
                        phase: PHASES.MAIN_SEQUENCE,
                    },
                    this.renderer,
                    this.cosmicAge,
                    physicsConstants
                );
                PlanetarySystemQueue.cancelCreation(star);
                star.planetarySystem = new PlanetarySystem(star, this.renderer);
                star.position.set(0, 0, 0);
                star.velocity.set(0, 0, 0);
            } else {
                let _u1 = Math.max(1e-9, Math.random());
                const _u2 = Math.random();
                const _u3 = Math.max(1e-9, Math.random());
                const _u4 = Math.random();
                let _mag1 = Math.sqrt(-2.0 * Math.log(_u1)) * 700;
                // Rejection sample so no star spawns outside the world radius.
                for (let _attempt = 0; _attempt < 10 && _mag1 > MAX_WORLD_RADIUS; _attempt++) {
                    _u1 = Math.max(1e-9, Math.random());
                    _mag1 = Math.sqrt(-2.0 * Math.log(_u1)) * 700;
                }
                if (_mag1 < 30) {
                    _mag1 = 30 + Math.random() * 60;
                }
                const _mag2 = Math.sqrt(-2.0 * Math.log(_u3)) * 700;
                star.position.set(
                    _mag1 * Math.cos(2 * Math.PI * _u2),
                    _mag2 * Math.sin(2 * Math.PI * _u4) * 0.3,
                    _mag1 * Math.sin(2 * Math.PI * _u2)
                );
            }
            this.scene.add(star);
            this.heroStars.push(star);
        }
        // BOLT: Invalidate buffer when stars are added to ensure next update rebuilds it
        this._activeStarBuffer = [];
    }

    setHeroStarCount(count: number, physicsConstants: PhysicsConstants) {
        if (count > this.heroStars.length) {
            this.createHeroStars(count - this.heroStars.length, physicsConstants);
        }
        this.activeHeroStarCount = count;
        
        for (let i = 0; i < this.heroStars.length; i++) {
            this.heroStars[i].visible = i < this.activeHeroStarCount && this.heroStars[i].t >= 0;
        }
    }

    setPerformanceTier(tier: PerformanceTier) {
        this.asteroidBeltSystem.setPerformanceTier(tier);
    }

    update(delta: number) {
        if (!this.isPaused) {
            this.appTime += delta; 
        }

        const physics = this.physicsConstants;
        const selectedStar = this.selectedStar;
        const isScrubbing = this.isScrubbing;
        const cosmicAge = this.cosmicAge;
        const nbodyBuffer = this.nbodyBuffer;

        const activeCount = Math.min(this.activeHeroStarCount, this.heroStars.length);

        // Dark Matter affects background star visibility
        if (this._backgroundStarMat.uniforms?.uOpacity) {
            this._backgroundStarMat.uniforms.uOpacity.value = Math.min(1.0, Math.max(0.0, 0.1 + (physics.darkMatter || 0) * 2.0));
        }
        if (this._backgroundStarMat.uniforms?.uTime) {
            this._backgroundStarMat.uniforms.uTime.value = this.appTime;
        }

        // BOLT: Sweep and Prune (X-axis spatial pruning) for star repulsion
        const softening = physics.softening || 0.1;
        if (!this.isPaused && !isScrubbing) {
            const minDist = 20 * softening;
            const minDistSq = minDist * minDist;
            const invMinDist = 1.0 / minDist;

            // BOLT: Populate persistent buffer only if count changed or invalidated.
            // Keeping the buffer across frames allows insertion sort to run in O(N).
            if (this._activeStarBuffer.length !== activeCount) {
                this._activeStarBuffer = this.heroStars.slice(0, activeCount);
            }

            // BOLT: Sort active stars by X-axis for Sweep and Prune using custom O(N) insertion sort for nearly-sorted arrays
            this._insertionSort(this._activeStarBuffer);
            for (let i = 0; i < activeCount; i++) {
                const s1 = this._activeStarBuffer[i];
                const p1 = s1.position;
                const p1x = p1.x;
                const p1y = p1.y;
                const p1z = p1.z;

                for (let j = i + 1; j < activeCount; j++) {
                    const s2 = this._activeStarBuffer[j];
                    const p2 = s2.position;

                    // BOLT: X-axis spatial pruning - since we're sorted by X and j > i,
                    // p2.x >= p1x, so dx is p1x - p2.x (negative or zero).
                    const dx = p1x - p2.x;
                    if (dx < -minDist) break; // Break early as all subsequent p2.x will be even further

                    const dy = p1y - p2.y;
                    if (dy > minDist || dy < -minDist) continue;

                    const dz = p1z - p2.z;
                    if (dz > minDist || dz < -minDist) continue;

                    let distSq = dx * dx + dy * dy + dz * dz;
                    if (distSq < minDistSq) {
                        if (distSq === 0) distSq = 1e-6;
                        const dist = Math.sqrt(distSq);
                        const invDist = 1.0 / dist;
                        const rawMag = (minDist - dist) * invMinDist * delta * 30;
                        const f = Math.min(rawMag, 10.0) * invDist;

                        const fx = dx * f;
                        const fy = dy * f;
                        const fz = dz * f;
                        s1.velocity.x += fx;
                        s1.velocity.y += fy;
                        s1.velocity.z += fz;
                        s2.velocity.x -= fx;
                        s2.velocity.y -= fy;
                        s2.velocity.z -= fz;
                    }
                }
            }
        }

        // BOLT: Global frame calculations
        this.camera.updateMatrixWorld();
        this._frustum.setFromProjectionMatrix(this._projScreenMatrix.multiplyMatrices(this.camera.projectionMatrix, this.camera.matrixWorldInverse));
        const protostarFlicker = 0.8 + 0.2 * Math.sin(this.appTime * 20.0);

        // BOLT: Constant squared thresholds for zero-sqrt checks
        const MAX_WORLD_RADIUS = 800;
        const MAX_WORLD_RADIUS_SQ = MAX_WORLD_RADIUS * MAX_WORLD_RADIUS;
        const MAX_SPEED = 2.0;
        const MAX_SPEED_SQ = MAX_SPEED * MAX_SPEED;

        // Cap generational recycles per frame (see beginRecycleFrame).
        beginRecycleFrame();

        for (let i = 0; i < activeCount; i++) {
            const star = this.heroStars[i];
            if (!this.isPaused && !isScrubbing) {
                star.position.x += star.velocity.x * delta;
                star.position.y += star.velocity.y * delta;
                star.position.z += star.velocity.z * delta;

                const lSq = star.position.lengthSq();
                if (lSq > MAX_WORLD_RADIUS_SQ) {
                    // BOLT: Avoid normalize() which does redundant sqrt. Use pre-calc lSq.
                    // Keep velocity intact so a clamped star can drift back inward.
                    star.position.multiplyScalar(MAX_WORLD_RADIUS / Math.sqrt(lSq));
                }

                star.velocity.multiplyScalar(0.97); // Damping

                const vSq = star.velocity.lengthSq();
                if (vSq > MAX_SPEED_SQ) {
                    // BOLT: Avoid normalize() for speed capping
                    star.velocity.multiplyScalar(MAX_SPEED / Math.sqrt(vSq));
                }
            }

            const isFocused = star === selectedStar || (selectedStar === null && i === 0);
            // Stable-id roster sync: apply the latest worker roster to the
            // focused star's system (version-guarded, so late-created systems
            // pick up rosters that arrived before they existed).
            if (isFocused && this.nbodyRoster && star.planetarySystem
                && star.planetarySystem.rosterVersion !== this.nbodyRosterVersion) {
                star.planetarySystem.applyRoster(this.nbodyRoster, this.nbodyRosterVersion);
            }
            star.update(
                 this.isPaused ? 0 : delta, 
                 this.appTime,
                 this.camera.position, 
                 physics, 
                 star === selectedStar && isScrubbing ? selectedStar!.t : undefined, 
                 cosmicAge,
                 this._frustum,
                 protostarFlicker,
                 isFocused ? nbodyBuffer : null,
                 this.renderer,
                 this.dynamicsTimeYears,
                 this.showHabitableZone
             );
        }

        // Cull PointLights to top-N nearest to prevent uniform overflow
        this._cullStarLights();

        try {
            // Intentional: comet/belt/dyson systems are singletons showcasing the focus star's system.
            const targetStar = this.selectedStar || this.heroStars[0];
            const targetStarPos = targetStar?.position;
            const targetStarMass = targetStar?.currentMass ?? targetStar?.mass ?? 1.0;
            const targetStarTemp = targetStar?.currentTemp ?? STELLAR_CONSTANTS.PHYSICS.TEMPERATURE_SOLAR;
            // Comet phase visibility updates continuously during scrubber drags into non-MS phases
            this.cometSystem.update(this.getStellarState(), this.dynamicsTimeYears, targetStarPos);
            this.dysonSwarmSystem.update(this.highestKardashevTier, this.appTime, targetStarPos, this.isPaused || isScrubbing ? 0 : delta);
            // Hide the main-sequence asteroid belt (24–42u = 2.0–3.5 AU at 12 u/AU)
            // when focused on a black hole remnant or pre-/mid-explosion non-planetary
            // phase (Nebula, Protostar, Supernova) where no settled belt exists.
            const focusedBlackHole = !!targetStar
                && targetStar.phase === PHASES.REMNANT
                && targetStar.mass >= STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_BLACK_HOLE;
            const focusedPlanetaryPhase = !targetStar
                || (targetStar.phase !== PHASES.NEBULA
                    && targetStar.phase !== PHASES.PROTOSTAR
                    && targetStar.phase !== PHASES.SUPERNOVA);
            const beltLowDetail = !!targetStarPos
                && this.camera.position.distanceToSquared(targetStarPos) > STELLAR_CONSTANTS.TRANSITIONS.FADE_THRESHOLD;
            this.asteroidBeltSystem.setLowDetail(beltLowDetail);
            this.asteroidBeltSystem.setVisible(!focusedBlackHole && focusedPlanetaryPhase);
            this.asteroidBeltSystem.update(this.dynamicsTimeYears, targetStarPos, targetStarMass, targetStarTemp);
        } catch (error) {
            if (typeof (window as any).emitErrorOverlay === 'function') {
                (window as any).emitErrorOverlay(error);
            }
        }
        // Process queued planetary systems creation/disposal to prevent stutters
        PlanetarySystemQueue.process(this.renderer);

        // Update post-processing lensing uniforms
        this.pipeline.updateLensing(this.selectedStar || this.heroStars[0], this.camera, delta, this.isPaused);

        // Use pipeline for rendering with post-processing - still render when paused for camera movement
        this.pipeline.render(this.appTime, delta);
    }

    respawnAllStars() {
        this.heroStars.forEach(star => {
            star.respawn(this.renderer, this.cosmicAge, this.physicsConstants);
        });
    }

    /**
     * Each frame, collect hero stars that want their PointLight active,
     * sort by distance-to-camera (ascending, with luminosity as tiebreaker),
     * enable only the top MAX_ACTIVE_POINT_LIGHTS, and cull the rest.
     */
    private _cullStarLights(): void {
        const camPos = this.camera.position;
        const candidates = this._lightCandidates;
        let count = 0;
        const activeCount = Math.min(this.activeHeroStarCount, this.heroStars.length);

        // Collect stars that want their light on
        for (let i = 0; i < activeCount; i++) {
            const star = this.heroStars[i];
            if (star.wantsLight && star.visible) {
                candidates[count++] = star;
            } else {
                // Ensure hidden stars have their light off
                star.setLightCulled(true);
            }
        }
        candidates.length = count;

        if (count <= MAX_ACTIVE_POINT_LIGHTS) {
            // All candidates fit — enable all, no sorting needed
            for (let i = 0; i < count; i++) {
                candidates[i].setLightCulled(false);
            }
        } else {
            // Sort candidates by distance to camera (ascending).
            // For ties, prefer higher luminosity.
            const cx = camPos.x, cy = camPos.y, cz = camPos.z;
            // Compute distSq inline to avoid allocations
            for (let i = 0; i < count; i++) {
                const s = candidates[i];
                const dx = s.position.x - cx;
                const dy = s.position.y - cy;
                const dz = s.position.z - cz;
                (s as any).__lightDistSq = dx * dx + dy * dy + dz * dz;
            }

            // Full sort in-place on scratch buffer by distSq ascending, lum descending as tiebreaker
            candidates.sort((a, b) => {
                const da = (a as any).__lightDistSq;
                const db = (b as any).__lightDistSq;
                if (da !== db) return da - db;
                return b.currentLum - a.currentLum; // higher lum wins
            });

            for (let i = 0; i < count; i++) {
                candidates[i].setLightCulled(i >= MAX_ACTIVE_POINT_LIGHTS);
            }
        }

        // Truncate scratch buffer to avoid retaining stale references
        candidates.length = 0;
    }

    resize(width: number, height: number) {
        this.camera.aspect = width / height;
        this.camera.updateProjectionMatrix();
        this.renderer.setSize(width, height);
        this.pipeline.setSize(width, height);
    }

    dispose() {
        this.stop();
        this.onTick = null;
        this.onDynamicsAdvance = null;
        if (this.pipeline) {
            this.pipeline.dispose();
        }
        if (this.container.contains(this.renderer.domElement)) {
            this.container.removeChild(this.renderer.domElement);
        }

        for (let i = 0; i < this.heroStars.length; i++) {
            this.heroStars[i].dispose(this.renderer);
        }
        PlanetarySystemQueue.flushDisposals();
        this.cometSystem.dispose();
        this.dysonSwarmSystem.dispose();
        this.asteroidBeltSystem.dispose();
        this._backgroundStarGeo.dispose();
        this._backgroundStarMat.dispose();
        this.heroStars = [];

        this.scene.clear();
        this.renderer.dispose();
    }
}
