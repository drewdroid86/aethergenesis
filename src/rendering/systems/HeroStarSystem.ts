import * as THREE from 'three';
import { PHASES, STELLAR_CONSTANTS } from '../../core/constants';
import {
    computeLuminosity,
    computeMainSequenceLifetime,
    computePhase,
    computeRadius,
    computeRedGiantLuminosity,
    computeRemnantType,
    computeTemperature,
    sampleKroupaMass,
    createStellarState,
    StellarPhase,
} from '../../simulation/StellarPhysics';
import { PhysicsConstants, DEFAULT_CONSTANTS } from '../../types/physics';
import { colorTempToRGB } from '../../physics/math';
import { NebulaPhase } from '../../simulation/phases/NebulaPhase';
import { ProtostarPhase } from '../../simulation/phases/ProtostarPhase';
import { MainSequencePhase } from '../../simulation/phases/MainSequencePhase';
import { RedGiantPhase } from '../../simulation/phases/RedGiantPhase';
import { SupernovaPhase } from '../../simulation/phases/SupernovaPhase';
import { RemnantPhase, blackHoleFocusOffsetFromDisk } from '../../simulation/phases/RemnantPhase';
import { GEOMETRIES } from '../../simulation/phases/geometries';
import { PlanetarySystem, PlanetarySystemQueue } from './PlanetarySystem';
import { audioEngine } from '../../audio/AudioEngine';
/**
 * Generational recycle budget (Jul-Sep audit: recycle burst). The pacing
 * governor holds late-life stars together near t = 1.2 and moves them at the
 * same rate, so many reach LIFECYCLE_MAX on the same frame and all run
 * recycleToNewGeneration (new PlanetarySystem, worker re-key) at once. The
 * Engine calls beginRecycleFrame() once per frame; stars past the budget hold
 * at LIFECYCLE_MAX and recycle on a later frame. Unlimited until the first
 * beginRecycleFrame() call, so standalone star updates behave as before.
 */
export const MAX_RECYCLES_PER_FRAME = 2;
let recycleBudgetThisFrame = Number.POSITIVE_INFINITY;
export function beginRecycleFrame(budget: number = MAX_RECYCLES_PER_FRAME): void {
    recycleBudgetThisFrame = budget;
}

/** Below this loudness a supernova flash plays no sound (far-away stars). */
export const SUPERNOVA_MIN_VOLUME = 0.05;

/**
 * Supernova loudness 0..1 from squared camera distance: 1 up close, 0.5 at the
 * LOD fade distance (STELLAR_CONSTANTS.TRANSITIONS.FADE_THRESHOLD), then
 * falling off with distance squared.
 */
export function supernovaVolumeForDistanceSq(distSq: number): number {
    if (!Number.isFinite(distSq) || distSq < 0) return 0;
    return 1 / (1 + distSq / STELLAR_CONSTANTS.TRANSITIONS.FADE_THRESHOLD);
}

// BOLT: Module-level helper to avoid closure overhead
const stepOp = (current: number, target: number, speed: number) => {
    if (current < target) return Math.min(target, current + speed);
    if (current > target) return Math.max(target, current - speed);
    return current;
};

const STELLAR_PHASE_TO_NUM: Record<StellarPhase, number> = {
    'nebula': PHASES.NEBULA,
    'protostar': PHASES.PROTOSTAR,
    'main_sequence': PHASES.MAIN_SEQUENCE,
    'red_giant': PHASES.RED_GIANT,
    'supernova': PHASES.SUPERNOVA,
    'remnant': PHASES.REMNANT,
};

const _frustumSphere = new THREE.Sphere();
const _bhFocusNormal = new THREE.Vector3();
const _bhFocusQuat = new THREE.Quaternion();

/**
 * Catalog star preset (mirrors the server catalog shape in server.ts).
 * All fields optional here: applyPreset falls back to derived values for
 * anything the preset omits, and keeps procedural planets when `planets`
 * is absent or empty.
 */
export interface StarPreset {
    name?: string;
    spectral_class?: string;
    mass_solar?: number;
    mass?: number;
    luminosity_solar?: number;
    temperature_K?: number;
    temperature?: number;
    radius_solar?: number;
    metallicity_Z?: number;
    distance_ly?: number | null;
    age_gyr?: number | null;
    known_planets?: number;
    habitable_zone_inner_au?: number;
    habitable_zone_outer_au?: number;
    chandrasekhar_relevant?: boolean;
    literature_reference?: string;
    planets?: { name: string; distance_au: number; mass_earth: number; radius_earth: number; type: string }[];
    phase?: number | string;
}

export class HeroStarSystem extends THREE.Group {
    physicsId: string;
    /** Optional catalog preset display name (e.g. "Sol", "Betelgeuse", "Eta Carinae"). */
    presetName?: string;
    /** Authoritative stellar metallicity mass fraction Z (Solar ≈ 0.02). */
    metallicity_Z: number = 0.02;
    velocity: THREE.Vector3 = new THREE.Vector3();
    acceleration: THREE.Vector3 = new THREE.Vector3();
    mass: number;
    lifespanReal: number;
    loopDuration: number;
    t: number;
    
    currentTemp: number = 3000;
    currentLum: number = 1;
    currentRealAge: number = 0;
    /** Authoritative current mass (M☉) from StellarPhysics — accounts for wind/mass loss. M3. */
    currentMass: number = 1;
    /** Authoritative current radius (R☉) from StellarPhysics — phase-aware. M3/PH4. */
    currentRadius: number = 1;
    phase: number = 0;
    isSupernovaFlashing: boolean = false;
    /** True while a low-mass star (<= 8 M☉) is shedding its planetary nebula shell (1.2 <= t < 1.5). */
    isPlanetaryNebula: boolean = false;
    private _wasSupernovaFlashing: boolean = false;
    /** True when this star's phase would normally emit a PointLight */
    wantsLight: boolean = false;
    /** Tracks whether the engine has culled this star's PointLight */
    private _lightCulled: boolean = false;

    private _activePhase: number = -1;
    private _lastL: number = -1;
    private _msLuminosity: number;
    /** Literature anchor for catalog presets so evolved/massive stars preserve published T/L/R at their loaded epoch while evolving naturally when scrubbed or aged. */
    private _presetAnchor: {
        phase: number;
        t: number;
        temperature_K?: number;
        luminosity_solar?: number;
        radius_solar?: number;
    } | null = null;

    get displayName(): string {
        return this.presetName || (this.physicsId ? `Star ${this.physicsId.substring(0, 6)}` : 'Host Star');
    }

    // BOLT: State guards to prevent redundant Three.js updates
    private _lastOpP: number = -1;
    private _lastVisP: boolean = false;
    private _lastOpM: number = -1;
    private _lastVisM: boolean = false;
    private _lastOpR: number = -1;
    private _lastVisR: boolean = false;
    private _lastOpS: number = -1;
    private _lastVisS: boolean = false;

    private _opP: number = 0;
    private _opM: number = 0;
    private _opR: number = 0;
    private _opS: number = 0;
    private _opNs: number = 0;

    private _nebulaPhase: NebulaPhase;
    private _protostarPhase: ProtostarPhase;
    private _mainSequencePhase: MainSequencePhase;
    private _redGiantPhase: RedGiantPhase;
    private _supernovaPhase: SupernovaPhase;
    private _remnantPhase: RemnantPhase;

    private get nebulaPhase(): NebulaPhase {
        return this._nebulaPhase;
    }

    private get protostarPhase(): ProtostarPhase {
        return this._protostarPhase;
    }

    private get mainSequencePhase(): MainSequencePhase {
        return this._mainSequencePhase;
    }

    private get redGiantPhase(): RedGiantPhase {
        return this._redGiantPhase;
    }

    private get supernovaPhase(): SupernovaPhase {
        return this._supernovaPhase;
    }

    private get remnantPhase(): RemnantPhase {
        return this._remnantPhase;
    }

    syncMass(mass: number, baseRadius: number): void {
        if (Number.isFinite(mass) && mass > 0) {
            this.mass = mass;
        }
        if (Number.isFinite(baseRadius) && baseRadius > 0) {
            this.baseRadius = baseRadius;
        }
        const baryonFactor = (DEFAULT_CONSTANTS.baryon || 0.05) / 0.05;
        this.tHeat = 5778 * Math.pow(this.mass, 0.5) * baryonFactor;
        this._msLuminosity = computeLuminosity(this.mass);
        this._presetAnchor = null;

        // Rebuild pre-supernova phases as well so scrubbing backward after forceSupernova
        // renders the updated mass and baseRadius consistently across every phase.
        const protoVis = this._protostarPhase?.protostarGroup?.visible ?? false;
        const msVis = this._mainSequencePhase?.mainSeqGroup?.visible ?? false;
        const rgVis = this._redGiantPhase?.redGiantGroup?.visible ?? false;

        this._protostarPhase?.dispose();
        this._protostarPhase = new ProtostarPhase(this.baseRadius);
        this._protostarPhase.init(this);
        this._protostarPhase.protostarGroup.visible = protoVis;

        this._mainSequencePhase?.dispose();
        this._mainSequencePhase = new MainSequencePhase(this.mass, this.baseRadius);
        this._mainSequencePhase.init(this);
        this._mainSequencePhase.mainSeqGroup.visible = msVis;

        this._redGiantPhase?.dispose();
        this._redGiantPhase = new RedGiantPhase(this.baseRadius, this.tHeat);
        this._redGiantPhase.init(this);
        this._redGiantPhase.redGiantGroup.visible = rgVis;

        this._supernovaPhase?.setMass(this.mass, this.baseRadius);
        this._remnantPhase?.setMass(this.mass);
    }

    public hitMesh: THREE.Mesh;

    /**
     * Offset from the star that frames a black hole: disk plus outer rim near
     * half the viewport width, outside the shadow, and above the disk plane.
     * Null for every other phase. The returned vector is a fresh copy.
     */
    public blackHoleFocusOffset(camera: THREE.PerspectiveCamera): THREE.Vector3 | null {
        if (this.phase !== PHASES.REMNANT || this.mass < STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_BLACK_HOLE) {
            return null;
        }
        const group = this._remnantPhase?.blackHoleGroup;
        if (!group) return null;
        this.updateWorldMatrix(true, true);
        const normal = _bhFocusNormal.set(0, 1, 0).applyQuaternion(group.getWorldQuaternion(_bhFocusQuat));
        const aspect = camera.aspect > 0.05 ? camera.aspect : 1;
        const scale = Number.isFinite(this.scale.x) ? Math.abs(this.scale.x) : 1;
        return blackHoleFocusOffsetFromDisk(this.mass, scale || 1, normal, camera.fov, aspect);
    }

    public planetarySystem?: PlanetarySystem;
    public starLight?: THREE.PointLight;

    /**
     * Invoked on every real phase change as (oldPhase, newPhase) with numeric
     * PHASES values. Wired by the Engine to the action log (PHASE_TRANSITION)
     * — the single bridge from this transition path into the log, so the
     * transition logic itself is never duplicated. Guards: same-phase and
     * unborn (from < 0 / to < 0, e.g. respawn resets) transitions do not fire.
     */
    public onPhaseTransition: ((from: number, to: number) => void) | null = null;

    /**
     * M2: invoked at the end of recycleToNewGeneration / respawn, after the
     * mass resample and phase reset. Wired by the Engine to the hook's worker
     * re-key — the star itself never posts to the worker. Same bridge pattern
     * as onPhaseTransition, so late-created stars are covered too. The hook
     * re-keys only when this star is the focused one (the worker holds exactly
     * one roster); background-star recycles must not clobber the focus star's
     * simulation.
     */
    public onRecycle: ((star: HeroStarSystem) => void) | null = null;

    public baseRadius: number;
    private tHeat: number;
    public birthAge: number;

    constructor(cosmicAge: number = 5.0, physics: PhysicsConstants = DEFAULT_CONSTANTS) {
        super();
        this.physicsId = THREE.MathUtils.generateUUID();
        this.mass = sampleKroupaMass();
        // 10000 Myr is approximately the Sun's ~10 Gyr main-sequence lifetime (mass^-2.5 scaling).
        this.lifespanReal = 10000 * Math.pow(this.mass, -2.5);
        this.loopDuration = 40 + Math.random() * 20; 
        
        // BOLT: Baryon ratio affects base heat distribution
        const baryonFactor = (DEFAULT_CONSTANTS.baryon || 0.05) / 0.05; 
        this.tHeat = 5778 * Math.pow(this.mass, 0.5) * baryonFactor;
        this.baseRadius = Math.pow(this.mass, 0.8) * STELLAR_CONSTANTS.VISUALS.WORLD_UNITS_PER_R_SUN;
        this._msLuminosity = computeLuminosity(this.mass);

        const effG = Math.max(0.01, physics.G);
        this.birthAge = Math.random() * Math.max(0.1, cosmicAge);
        const ageMyr = Math.max(0, (cosmicAge - this.birthAge) * 1000);
        const rawInitT = ageMyr / (this.lifespanReal / effG);
        if (this.mass >= STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_BLACK_HOLE && rawInitT >= STELLAR_CONSTANTS.PHASE_BOUNDARIES.REMNANT_START) {
            this.t = 1.55;
        } else if (rawInitT >= STELLAR_CONSTANTS.PHASE_BOUNDARIES.LIFECYCLE_MAX) {
            this.t = rawInitT % STELLAR_CONSTANTS.PHASE_BOUNDARIES.LIFECYCLE_MAX;
        } else {
            this.t = Math.max(0, rawInitT);
        }
        const cosmicAgeMyr = Math.max(0.01, cosmicAge) * 1000;
        this.currentRealAge = (this.t >= STELLAR_CONSTANTS.PHASE_BOUNDARIES.REMNANT_START)
            ? this.t * this.lifespanReal
            : Math.min(this.t * this.lifespanReal, cosmicAgeMyr);
        this.birthAge = cosmicAge - (this.currentRealAge / 1000) / effG;

        const age_yr = this.currentRealAge * 1e6;
        const metallicity = (physics as any)?.metallicity ?? (DEFAULT_CONSTANTS as any).metallicity ?? 0.02;
        const initState = createStellarState(this.physicsId, this.mass, metallicity, age_yr);
        this.phase = STELLAR_PHASE_TO_NUM[initState.phase];
        this.currentTemp = initState.temperature_K;
        this.currentLum = initState.luminosity_solar;
        this.currentMass = initState.mass_solar;
        this.currentRadius = initState.radius_solar;

        // Hit mesh for raycaster
        const hitMat = new THREE.MeshBasicMaterial({visible: false});
        hitMat.name = 'HeroStarHitMeshMaterial';
        this.hitMesh = new THREE.Mesh(
            GEOMETRIES.hit,
            hitMat
        );
        this.add(this.hitMesh);

        // PointLight representing star radiation
        this.starLight = new THREE.PointLight(0xffffff, 1.0, 500);
        this.add(this.starLight);

        // Eagerly initialize all 6 phases
        this._nebulaPhase = new NebulaPhase();
        this._nebulaPhase.init(this);

        this._protostarPhase = new ProtostarPhase(this.baseRadius);
        this._protostarPhase.init(this);

        this._mainSequencePhase = new MainSequencePhase(this.mass, this.baseRadius);
        this._mainSequencePhase.init(this);

        this._redGiantPhase = new RedGiantPhase(this.baseRadius, this.tHeat);
        this._redGiantPhase.init(this);

        this._supernovaPhase = new SupernovaPhase(this.mass, this.baseRadius);
        this._supernovaPhase.init(this);

        this._remnantPhase = new RemnantPhase(this.mass);
        this._remnantPhase.init(this);

        this.applyInitialCosmicAge(cosmicAge, physics);
    }

    applyInitialCosmicAge(cosmicAge: number = 5.0, physics: PhysicsConstants = DEFAULT_CONSTANTS, renderer?: THREE.WebGLRenderer): void {
        const effG = Math.max(0.01, physics.G);
        let globalFade = 1.0;
        if (cosmicAge > 13.0) {
            globalFade = Math.max(0, 1.0 - (cosmicAge - 13.0) / 1.0);
        } else if (cosmicAge < 1.0) {
            globalFade = Math.max(0, cosmicAge / 1.0);
        }

        this.birthAge = Math.random() * Math.max(0.1, cosmicAge);
        const ageMyr = Math.max(0, (cosmicAge - this.birthAge) * 1000);
        const rawInitT = ageMyr / (this.lifespanReal / effG);
        if (this.mass >= STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_BLACK_HOLE && rawInitT >= STELLAR_CONSTANTS.PHASE_BOUNDARIES.REMNANT_START) {
            this.t = 1.55;
        } else if (rawInitT >= STELLAR_CONSTANTS.PHASE_BOUNDARIES.LIFECYCLE_MAX) {
            this.t = rawInitT % STELLAR_CONSTANTS.PHASE_BOUNDARIES.LIFECYCLE_MAX;
        } else {
            this.t = Math.max(0, rawInitT);
        }
        const cosmicAgeMyr = Math.max(0.01, cosmicAge) * 1000;
        this.currentRealAge = (this.t >= STELLAR_CONSTANTS.PHASE_BOUNDARIES.REMNANT_START)
            ? this.t * this.lifespanReal
            : Math.min(this.t * this.lifespanReal, cosmicAgeMyr);
        this.birthAge = cosmicAge - (this.currentRealAge / 1000) / effG;
        this.visible = globalFade > 0.01;

        if (this.t >= 0) {
            const age_yr = this.currentRealAge * 1e6;
            const metallicity = (physics as any)?.metallicity ?? (DEFAULT_CONSTANTS as any).metallicity ?? 0.02;
            const initState = createStellarState(this.physicsId, this.mass, metallicity, age_yr);
            const initialPhase = STELLAR_PHASE_TO_NUM[initState.phase];
            this.phase = initialPhase;
            this.currentTemp = initState.temperature_K;
            this.currentLum = initState.luminosity_solar;
            this.currentMass = initState.mass_solar;
            this.currentRadius = initState.radius_solar;
            this.transitionToPhase(initialPhase, renderer);
        }
    }

    public transitionToPhase(newPhase: number, renderer?: THREE.WebGLRenderer): void {
        if (this._activePhase === newPhase) return;
        const exitingPhase = this._activePhase;

        // Hide previous active phase (full-reset path: always dispose planets)
        this._exitPhase(this._activePhase, /* keepPlanetsForRedGiant */ false);

        // Show new active phase
        if (newPhase === PHASES.NEBULA) {
            this.nebulaPhase.show();
        } else if (newPhase === PHASES.PROTOSTAR) {
            this.protostarPhase.show();
            this._lastVisP = true;
        } else if (newPhase === PHASES.MAIN_SEQUENCE) {
            this.mainSequencePhase.show();
            this._lastVisM = true;
            PlanetarySystemQueue.enqueueCreation(this, renderer);
        } else if (newPhase === PHASES.RED_GIANT) {
            this.redGiantPhase.show();
            this._lastVisR = true;
        } else if (newPhase === PHASES.SUPERNOVA) {
            this.supernovaPhase.show();
            this._lastVisS = true;
        } else if (newPhase === PHASES.REMNANT) {
            this.remnantPhase.show();
        }

        this._activePhase = newPhase;
        if (newPhase >= 0) {
            this.phase = newPhase;
        }
        if (exitingPhase >= 0 && newPhase >= 0) {
            this.onPhaseTransition?.(exitingPhase, newPhase);
        }
    }

    /** Preserve bodies across forward evolution; dispose them on resets/rewinds. */
    private _exitPhase(exitingPhase: number, keepPlanets: boolean): void {
        if (!keepPlanets) {
            PlanetarySystemQueue.cancelCreation(this);
            if (this.planetarySystem) {
                PlanetarySystemQueue.enqueueDisposal(this.planetarySystem);
                this.planetarySystem = undefined;
            }
        }
        if (exitingPhase === PHASES.NEBULA) {
            this._nebulaPhase?.hide();
        } else if (exitingPhase === PHASES.PROTOSTAR) {
            this._protostarPhase?.hide();
            this._lastVisP = false;
            this._nebulaPhase?.hide();
        } else if (exitingPhase === PHASES.MAIN_SEQUENCE) {
            this._mainSequencePhase?.hide();
            this._lastVisM = false;
        } else if (exitingPhase === PHASES.RED_GIANT) {
            this._redGiantPhase?.hide();
            this._lastVisR = false;
        } else if (exitingPhase === PHASES.SUPERNOVA) {
            this._supernovaPhase?.hide();
            this._lastVisS = false;
        } else if (exitingPhase === PHASES.REMNANT) {
            this._remnantPhase?.hide();
            this._opNs = 0;
        }
    }

    public syncBirthAge(cosmicAge: number, effG: number = 1.0): void {
        this.currentRealAge = Math.max(0, this.t * this.lifespanReal);
        this.birthAge = cosmicAge - (this.currentRealAge / 1000) / effG;
    }

    public recycleToNewGeneration(cosmicAge: number, renderer?: THREE.WebGLRenderer): void {
        this.presetName = undefined;
        this.metallicity_Z = 0.02;
        this._presetAnchor = null;
        this.mass = sampleKroupaMass();
        // M2: the re-key must integrate under the post-resample mass, never
        // the stale pre-recycle value — a newborn star has no mass loss yet.
        // (The next update frame recomputes this from StellarPhysics anyway;
        // this keeps the synchronous onRecycle re-key honest in between.)
        this.currentMass = this.mass;
        // 10000 Myr is approximately the Sun's ~10 Gyr main-sequence lifetime (mass^-2.5 scaling).
        this.lifespanReal = 10000 * Math.pow(this.mass, -2.5);
        const baryonFactor = (DEFAULT_CONSTANTS.baryon || 0.05) / 0.05;
        this.tHeat = 5778 * Math.pow(this.mass, 0.5) * baryonFactor;
        this.baseRadius = Math.pow(this.mass, 0.8) * STELLAR_CONSTANTS.VISUALS.WORLD_UNITS_PER_R_SUN;
        this._msLuminosity = computeLuminosity(this.mass);

        this.t = 0.0;
        this.currentRealAge = 0.0;
        this.birthAge = cosmicAge;

        // Reset transition opacities
        this._opP = 0;
        this._opM = 0;
        this._opR = 0;
        this._opS = 0;
        this._opNs = 0;
        this._lastOpP = -1;
        this._lastOpM = -1;
        this._lastOpR = -1;
        this._lastOpS = -1;
        this._lastVisP = false;
        this._lastVisM = false;
        this._lastVisR = false;
        this._lastVisS = false;
        this.isSupernovaFlashing = false;
        this._wasSupernovaFlashing = false;

        // Dispose old phase components
        this._nebulaPhase?.dispose();
        this._protostarPhase?.dispose();
        this._mainSequencePhase?.dispose();
        this._redGiantPhase?.dispose();
        this._supernovaPhase?.dispose();
        this._remnantPhase?.dispose();

        PlanetarySystemQueue.cancelCreation(this);
        if (this.planetarySystem) {
            PlanetarySystemQueue.enqueueDisposal(this.planetarySystem);
            this.planetarySystem = undefined;
        }

        // Re-initialize phases with updated mass and baseRadius
        this._nebulaPhase = new NebulaPhase();
        this._nebulaPhase.init(this);
        this._protostarPhase = new ProtostarPhase(this.baseRadius);
        this._protostarPhase.init(this);
        this._mainSequencePhase = new MainSequencePhase(this.mass, this.baseRadius);
        this._mainSequencePhase.init(this);
        this._redGiantPhase = new RedGiantPhase(this.baseRadius, this.tHeat);
        this._redGiantPhase.init(this);
        this._supernovaPhase = new SupernovaPhase(this.mass, this.baseRadius);
        this._supernovaPhase.init(this);
        this._remnantPhase = new RemnantPhase(this.mass);
        this._remnantPhase.init(this);

        this._activePhase = -1;
        this.transitionToPhase(PHASES.NEBULA, renderer);
        // M2: mass + roster were resampled out from under the worker —
        // hand the (possibly focus-gated) re-key to the hook.
        this.onRecycle?.(this);
    }

    respawn(renderer?: THREE.WebGLRenderer, cosmicAge: number = 0.0, physics: PhysicsConstants = DEFAULT_CONSTANTS): void {
        this.presetName = undefined;
        this.metallicity_Z = 0.02;
        this._presetAnchor = null;
        this.mass = sampleKroupaMass();
        // M2: same post-resample sync as recycleToNewGeneration — respawn can
        // leave t < 0, in which case no StellarPhysics refresh runs before the
        // synchronous onRecycle re-key below.
        this.currentMass = this.mass;
        // 10000 Myr is approximately the Sun's ~10 Gyr main-sequence lifetime (mass^-2.5 scaling).
        this.lifespanReal = 10000 * Math.pow(this.mass, -2.5);
        const baryonFactor = (DEFAULT_CONSTANTS.baryon || 0.05) / 0.05;
        this.tHeat = 5778 * Math.pow(this.mass, 0.5) * baryonFactor;
        this.baseRadius = Math.pow(this.mass, 0.8) * STELLAR_CONSTANTS.VISUALS.WORLD_UNITS_PER_R_SUN;
        this._msLuminosity = computeLuminosity(this.mass);

        this.t = -0.1;
        this.visible = false;
        
        this.transitionToPhase(-1, renderer);
        this.phase = 0;
        
        this._opP = 0;
        this._opM = 0;
        this._opR = 0;
        this._opS = 0;
        this._opNs = 0;

        this._lastOpP = -1;
        this._lastOpM = -1;
        this._lastOpR = -1;
        this._lastOpS = -1;

        this._lastVisP = false;
        this._lastVisM = false;
        this._lastVisR = false;
        this._lastVisS = false;
        this.isSupernovaFlashing = false;
        this._wasSupernovaFlashing = false;

        if (this.starLight) {
            this.starLight.visible = false;
        }

        // Dispose old phase components
        this._nebulaPhase?.dispose();
        this._protostarPhase?.dispose();
        this._mainSequencePhase?.dispose();
        this._redGiantPhase?.dispose();
        this._supernovaPhase?.dispose();
        this._remnantPhase?.dispose();

        PlanetarySystemQueue.cancelCreation(this);
        if (this.planetarySystem) {
            PlanetarySystemQueue.enqueueDisposal(this.planetarySystem);
            this.planetarySystem = undefined;
        }

        this._nebulaPhase = new NebulaPhase();
        this._nebulaPhase.init(this);
        this._protostarPhase = new ProtostarPhase(this.baseRadius);
        this._protostarPhase.init(this);
        this._mainSequencePhase = new MainSequencePhase(this.mass, this.baseRadius);
        this._mainSequencePhase.init(this);
        this._redGiantPhase = new RedGiantPhase(this.baseRadius, this.tHeat);
        this._redGiantPhase.init(this);
        this._supernovaPhase = new SupernovaPhase(this.mass, this.baseRadius);
        this._supernovaPhase.init(this);
        this._remnantPhase = new RemnantPhase(this.mass);
        this._remnantPhase.init(this);

        this.applyInitialCosmicAge(cosmicAge, physics, renderer);
        // M2: same worker re-key handoff as recycleToNewGeneration.
        this.onRecycle?.(this);
    }

    applyPreset(preset: StarPreset, renderer?: THREE.WebGLRenderer, cosmicAge: number = 5.0, physics: PhysicsConstants = DEFAULT_CONSTANTS): void {
        this.presetName = typeof preset.name === 'string' && preset.name.trim() ? preset.name.trim() : undefined;
        const massVal = preset.mass_solar ?? preset.mass;
        if (typeof massVal === 'number' && Number.isFinite(massVal) && massVal > 0) {
            this.mass = massVal;
        }

        const tempVal = preset.temperature_K ?? preset.temperature;
        const hasValidTemp = typeof tempVal === 'number' && Number.isFinite(tempVal) && tempVal > 0;
        if (hasValidTemp) {
            this.tHeat = tempVal;
        } else {
            const baryonFactor = (physics?.baryon ?? DEFAULT_CONSTANTS.baryon ?? 0.05) / 0.05;
            this.tHeat = 5778 * Math.pow(this.mass, 0.5) * baryonFactor;
        }
        this.currentTemp = this.tHeat;

        // 10000 Myr is approximately the Sun's ~10 Gyr main-sequence lifetime (mass^-2.5 scaling).
        this.lifespanReal = 10000 * Math.pow(this.mass, -2.5);
        this.baseRadius = Math.pow(this.mass, 0.8) * STELLAR_CONSTANTS.VISUALS.WORLD_UNITS_PER_R_SUN;
        const hasValidLum = typeof preset.luminosity_solar === 'number' && Number.isFinite(preset.luminosity_solar) && preset.luminosity_solar > 0;
        const hasValidRadius = typeof preset.radius_solar === 'number' && Number.isFinite(preset.radius_solar) && preset.radius_solar > 0;
        this._msLuminosity = hasValidLum ? preset.luminosity_solar! : computeLuminosity(this.mass);
        this.currentLum = this._msLuminosity;

        // Dispose old phase components
        this._nebulaPhase?.dispose();
        this._protostarPhase?.dispose();
        this._mainSequencePhase?.dispose();
        this._redGiantPhase?.dispose();
        this._supernovaPhase?.dispose();
        this._remnantPhase?.dispose();

        PlanetarySystemQueue.cancelCreation(this);
        if (this.planetarySystem) {
            PlanetarySystemQueue.enqueueDisposal(this.planetarySystem);
            this.planetarySystem = undefined;
        }

        // Re-initialize phases with updated mass and baseRadius
        this._nebulaPhase = new NebulaPhase();
        this._nebulaPhase.init(this);

        this._protostarPhase = new ProtostarPhase(this.baseRadius);
        this._protostarPhase.init(this);

        this._mainSequencePhase = new MainSequencePhase(this.mass, this.baseRadius);
        this._mainSequencePhase.init(this);

        this._redGiantPhase = new RedGiantPhase(this.baseRadius, this.tHeat);
        this._redGiantPhase.init(this);

        this._supernovaPhase = new SupernovaPhase(this.mass, this.baseRadius);
        this._supernovaPhase.init(this);

        this._remnantPhase = new RemnantPhase(this.mass);
        this._remnantPhase.init(this);

        // Reset phase tracking
        this._activePhase = -1;
        this.phase = 0;
        this._lastVisP = false;
        this._lastVisM = false;
        this._lastVisR = false;
        this._lastVisS = false;
        this._lastOpP = -1;
        this._lastOpM = -1;
        this._lastOpR = -1;
        this._lastOpS = -1;
        this._opP = 0;
        this._opM = 0;
        this._opR = 0;
        this._opS = 0;
        this._opNs = 0;
        this.isSupernovaFlashing = false;
        this._wasSupernovaFlashing = false;

        // Reset real age / progress — honor explicit preset.phase and evolved spectral classes
        // first so presets like Cygnus X-1 (BH), Betelgeuse (M2Iab), Rigel (B8Ia), and
        // Eta Carinae (LBV) enter their true evolutionary phase instead of being misclassified
        // by the simplified mass^-2.5 lifetime approximation.
        const sp = typeof preset.spectral_class === 'string' ? preset.spectral_class.trim() : '';
        let inferredPhase: number | undefined;
        if (preset.phase === undefined) {
            if (preset.spectral_class === 'BH') {
                inferredPhase = PHASES.REMNANT;
            } else if (/^LBV$/i.test(sp)) {
                inferredPhase = PHASES.MAIN_SEQUENCE;
            } else if (/^[OBAFGKM]\d*(?:\.\d+)?(?:Ia\+|Ia0|Ia|Iab|Ib|II)\b/i.test(sp)) {
                const isCoolGiant = hasValidTemp ? tempVal < 5200 : /^[KM]/i.test(sp);
                inferredPhase = isCoolGiant ? PHASES.RED_GIANT : PHASES.MAIN_SEQUENCE;
            }
        }
        const effectivePhase = preset.phase !== undefined ? preset.phase : inferredPhase;
        const hasExplicitPhase = effectivePhase !== undefined || preset.spectral_class === 'BH';
        const maxT = STELLAR_CONSTANTS.PHASE_BOUNDARIES.LIFECYCLE_MAX;

        if (hasExplicitPhase) {
            if (effectivePhase === 5 || effectivePhase === 'remnant' || preset.spectral_class === 'BH') {
                this.t = 1.55;
            } else if (effectivePhase === 4 || effectivePhase === 'supernova') {
                this.t = 1.25;
            } else if (effectivePhase === 3 || effectivePhase === 'red_giant') {
                this.t = 1.12;
            } else if (effectivePhase === 2 || effectivePhase === 'main_sequence') {
                if (typeof preset.age_gyr === 'number' && Number.isFinite(preset.age_gyr)) {
                    const rawT = Math.max(0, preset.age_gyr * 1000) / this.lifespanReal;
                    this.t = rawT >= 0.001 && rawT < 0.99 ? rawT : (rawT >= 0.99 ? 0.85 : 0.45);
                } else {
                    this.t = 0.45;
                }
            } else if (effectivePhase === 1 || effectivePhase === 'protostar') {
                this.t = 0.0005;
            } else if (effectivePhase === 0 || effectivePhase === 'nebula') {
                this.t = 0.0;
            } else if (typeof preset.age_gyr === 'number' && Number.isFinite(preset.age_gyr)) {
                const presetAgeMyr = Math.max(0, preset.age_gyr * 1000);
                this.t = Math.max(0.0, Math.min(maxT, presetAgeMyr / this.lifespanReal));
            } else {
                this.t = 0.0;
            }
        } else if (typeof preset.age_gyr === 'number' && Number.isFinite(preset.age_gyr)) {
            const presetAgeMyr = Math.max(0, preset.age_gyr * 1000);
            this.t = Math.max(0.0, Math.min(maxT, presetAgeMyr / this.lifespanReal));
        } else {
            this.t = 0.0;
        }
        const cosmicAgeMyr = Math.max(0.01, cosmicAge) * 1000;
        this.currentRealAge = hasExplicitPhase
            ? this.t * this.lifespanReal
            : Math.min(this.t * this.lifespanReal, cosmicAgeMyr);
        this.t = this.lifespanReal > 0 ? this.currentRealAge / this.lifespanReal : this.t;
        const effG = Math.max(0.01, physics?.G ?? 1.0);
        this.birthAge = cosmicAge - (this.currentRealAge / 1000) / effG;

        const age_yr = this.currentRealAge * 1e6;
        const presetMetallicity = preset.metallicity_Z;
        const metallicity = (typeof presetMetallicity === 'number' && Number.isFinite(presetMetallicity) && presetMetallicity > 0)
            ? presetMetallicity
            : ((physics as any)?.metallicity ?? (DEFAULT_CONSTANTS as any).metallicity ?? 0.02);
        this.metallicity_Z = metallicity;
        const initState = createStellarState(this.physicsId, this.mass, metallicity, age_yr);
        const initialPhase = STELLAR_PHASE_TO_NUM[initState.phase];
        this.phase = initialPhase;
        this.currentTemp = initState.temperature_K;
        this.currentLum = initState.luminosity_solar;
        this.currentMass = initState.mass_solar;
        this.currentRadius = initState.radius_solar;

        if (initialPhase !== PHASES.REMNANT && (hasValidTemp || hasValidLum || hasValidRadius)) {
            this._presetAnchor = {
                phase: initialPhase,
                t: this.t,
                ...(hasValidTemp ? { temperature_K: tempVal } : {}),
                ...(hasValidLum ? { luminosity_solar: preset.luminosity_solar } : {}),
                ...(hasValidRadius ? { radius_solar: preset.radius_solar } : {}),
            };
            if (hasValidTemp) this.currentTemp = tempVal;
            if (hasValidLum) this.currentLum = preset.luminosity_solar!;
            if (hasValidRadius) this.currentRadius = preset.radius_solar!;
        } else {
            this._presetAnchor = null;
        }
        this.transitionToPhase(initialPhase, renderer);

        // H-N2 fix — seed orbits from catalog literature distances when the
        // preset ships them (e.g. Proxima b/c/d). Materialized synchronously
        // so the re-key in loadStarPreset consumes the seeded orbits instead
        // of RNG planets; the queued async creation is cancelled so it cannot
        // overwrite them with a procedural system. Presets without planets
        // keep procedural generation (untouched path). Planets only exist for
        // MAIN_SEQUENCE, mirroring the re-key materialization guard.
        const literatureDistances = (preset.planets ?? [])
            .map((p) => p?.distance_au)
            .filter((d): d is number => typeof d === 'number' && Number.isFinite(d) && d > 0);
        if (literatureDistances.length > 0 && this.phase === PHASES.MAIN_SEQUENCE) {
            PlanetarySystemQueue.cancelCreation(this);
            this.planetarySystem = new PlanetarySystem(this, renderer, literatureDistances);
        }
    }



    update(delta: number, appTime: number, cameraPos: THREE.Vector3, physics: PhysicsConstants, overrideT?: number, cosmicAge?: number, frustum?: THREE.Frustum, flicker: number = 1.0, nbodyBuffer: Float32Array | null = null, renderer?: THREE.WebGLRenderer, dynamicsTimeYears: number = appTime, showHabitableZone: boolean = false): void {
        let targetProto = 0, targetMain = 0, targetRed = 0, targetSuper = 0, targetNs = 0;
        const effG = Math.max(0.01, physics.G);
        const expL = Math.max(0.1, physics.lambda);

        // BOLT: Guarded scale update
        if (this._lastL !== expL) {
            this.scale.setScalar(expL);
            this._lastL = expL;
        }
        
        const ignites = effG > 0.3;

        let globalFade = 1.0;
        if (cosmicAge !== undefined) {
            if (cosmicAge > 13.0) {
                globalFade = Math.max(0, 1.0 - (cosmicAge - 13.0) / 1.0);
            } else if (cosmicAge < 1.0) {
                globalFade = Math.max(0, cosmicAge / 1.0);
            }
        }

        if (overrideT !== undefined) {
             this.t = overrideT;
             if (cosmicAge !== undefined) {
                 this.syncBirthAge(cosmicAge, effG);
             }
        } else if (cosmicAge !== undefined) {
             const ageMyr = (cosmicAge - this.birthAge) * 1000;
             if (ageMyr < 0) this.t = -0.1;
             else {
                 const rawT = ageMyr / (this.lifespanReal / effG);
                 // Pacing governor for short-lived high-mass supernovas and remnants:
                 // In cosmic mode (200 Myr/s), massive stars (tau_ms ~ 5-10 Myr) cross
                 // Supernova (t=1.2..1.5) and Remnant (t=1.5..1.65) in under 0.02s (<1 frame).
                 // Gate on rawT >= SUPERNOVA_START (clamping baseT to SUPERNOVA_START) so a single
                 // frame cannot jump from t < 1.2 straight past 1.65 and skip both phases.
                 if (rawT >= STELLAR_CONSTANTS.PHASE_BOUNDARIES.SUPERNOVA_START) {
                     const maxRatePerSec = 0.04; // ~7.5s for supernova, ~3.75s for remnant
                     const baseT = Math.max(this.t, STELLAR_CONSTANTS.PHASE_BOUNDARIES.SUPERNOVA_START);
                     this.t = Math.min(rawT, baseT + delta * maxRatePerSec);
                     this.syncBirthAge(cosmicAge, effG);
                 } else {
                     this.t = rawT;
                 }
             }
        } else {
             this.t += (delta * 200) / (this.lifespanReal / effG);
        }

        // Generational matter recycling when remnant phase completes.
        // Black holes (M >= MASS_THRESHOLD_BLACK_HOLE) do not evaporate on cosmic timescales —
        // they persist in the REMNANT phase rather than recycling into low-mass nebulae.
        if (overrideT === undefined && this.t >= STELLAR_CONSTANTS.PHASE_BOUNDARIES.LIFECYCLE_MAX) {
            if (this.mass >= STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_BLACK_HOLE || recycleBudgetThisFrame <= 0) {
                // Black holes persist; other stars past this frame's recycle
                // budget hold at the end of their remnant phase for a frame.
                this.t = STELLAR_CONSTANTS.PHASE_BOUNDARIES.LIFECYCLE_MAX;
                if (cosmicAge !== undefined) {
                    this.syncBirthAge(cosmicAge, effG);
                }
            } else {
                recycleBudgetThisFrame--;
                this.recycleToNewGeneration(cosmicAge ?? 5.0, renderer);
            }
        }

        if (this.t < 0) {
            this.visible = false;
            this.wantsLight = false;
            if (this.starLight) {
                this.starLight.intensity = 0;
                this.starLight.visible = false;
            }
            return;
        } else {
            this.visible = globalFade > 0.01;
        }

        if (!ignites && this.t >= STELLAR_CONSTANTS.PHASE_BOUNDARIES.PROTOSTAR_LIMIT) {
            this.t = STELLAR_CONSTANTS.PHASE_BOUNDARIES.PROTOSTAR_LIMIT * 0.999;
        }
        if (this.t > STELLAR_CONSTANTS.PHASE_BOUNDARIES.REMNANT_START) {
            this.t = Math.min(1.65, this.t);
            this.isSupernovaFlashing = false;
        }
        if (overrideT !== undefined && cosmicAge !== undefined) {
            this.syncBirthAge(cosmicAge, effG);
        }

        // Explicit per-star time advances may place birthAge before the simulation epoch.
        this.currentRealAge = Math.max(0, this.t * this.lifespanReal);
        const age_yr = this.currentRealAge * 1e6;

        // [SIM-H3]: Compute scalar stellar state directly without per-frame object allocations
        const tau_ms = computeMainSequenceLifetime(this.mass);
        const phaseStr = computePhase(this.mass, age_yr, tau_ms);
        const newPhase = STELLAR_PHASE_TO_NUM[phaseStr];

        let mass_solar = this.mass;
        if (phaseStr === 'red_giant') {
            const rgFraction = Math.min((age_yr - tau_ms) / (tau_ms * 0.2), 1.0);
            mass_solar = this.mass * (1 - rgFraction * 0.4);
        } else if (phaseStr === 'supernova' || phaseStr === 'remnant') {
            if (this.mass <= STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_SUPERNOVA) {
                mass_solar = Math.min(this.mass, Math.max(0.5, 0.394 + 0.109 * this.mass));
            } else {
                mass_solar = Math.min(this.mass, Math.max(1.4, this.mass * 0.2));
            }
        }

        const radius_solar = computeRadius(mass_solar, phaseStr, age_yr, tau_ms, this.mass);

        let luminosity_solar: number;
        if (phaseStr === 'nebula') {
            luminosity_solar = computeLuminosity(this.mass) * 0.001;
        } else if (phaseStr === 'protostar') {
            luminosity_solar = computeLuminosity(this.mass) * 0.1;
        } else if (phaseStr === 'main_sequence') {
            luminosity_solar = computeLuminosity(mass_solar);
        } else if (phaseStr === 'red_giant') {
            const rgProgress = Math.max(0, Math.min((age_yr - tau_ms) / (tau_ms * 0.2), 1.0));
            luminosity_solar = computeRedGiantLuminosity(this.mass, radius_solar, rgProgress);
        } else if (phaseStr === 'supernova') {
            luminosity_solar = 1e9;
        } else {
            const remnant = computeRemnantType(mass_solar);
            luminosity_solar = remnant === 'black_hole' ? 0 : remnant === 'neutron_star' ? 0.1 : 0.01;
        }

        let finalRadius = radius_solar;
        let finalLum = luminosity_solar;
        let finalTemp = computeTemperature(luminosity_solar, radius_solar);

        const anchor = this._presetAnchor;
        if (anchor && newPhase === anchor.phase) {
            const dtAnchor = Math.abs(this.t - anchor.t);
            const width = newPhase === PHASES.RED_GIANT ? 0.04 : 0.15;
            const weight = dtAnchor < 1e-6 ? 1.0 : Math.exp(-Math.pow(dtAnchor / width, 2));
            if (weight > 1e-4) {
                if (anchor.temperature_K !== undefined) {
                    finalTemp = finalTemp + (anchor.temperature_K - finalTemp) * weight;
                }
                if (anchor.luminosity_solar !== undefined) {
                    finalLum = finalLum + (anchor.luminosity_solar - finalLum) * weight;
                }
                if (anchor.radius_solar !== undefined) {
                    finalRadius = finalRadius + (anchor.radius_solar - finalRadius) * weight;
                }
            }
        }

        this.currentTemp = finalTemp;
        this.currentLum = finalLum;
        this.currentMass = mass_solar;
        this.currentRadius = finalRadius;

        // BOLT: Determine current phase and handle transitions
        if (this._activePhase !== newPhase) {
            // Preserve the same bodies through forward evolution and its aftermath.
            const exitingPhase = this._activePhase;
            const keepPlanets = newPhase > exitingPhase && exitingPhase >= PHASES.MAIN_SEQUENCE;
            this._exitPhase(exitingPhase, keepPlanets);

            if (newPhase === PHASES.NEBULA) this.nebulaPhase.show();
            else if (newPhase === PHASES.PROTOSTAR) {
                this.protostarPhase.show();
                this._lastVisP = true;
            }
            else if (newPhase === PHASES.MAIN_SEQUENCE) {
                this.mainSequencePhase.show();
                this._lastVisM = true;
                PlanetarySystemQueue.enqueueCreation(this, renderer);
            }
            else if (newPhase === PHASES.RED_GIANT) {
                this.redGiantPhase.show();
                this._lastVisR = true;
            }
            else if (newPhase === PHASES.SUPERNOVA) {
                this.supernovaPhase.show();
                this._lastVisS = true;
            }
            else if (newPhase === PHASES.REMNANT) this.remnantPhase.show();

            this._activePhase = newPhase;
            this.phase = newPhase;
            if (exitingPhase >= 0) {
                this.onPhaseTransition?.(exitingPhase, newPhase);
                if (
                    overrideT === undefined &&
                    (exitingPhase === PHASES.RED_GIANT ||
                        (exitingPhase === PHASES.MAIN_SEQUENCE && !keepPlanets))
                ) {
                    this.onRecycle?.(this);
                }
            }
        }

        const inPlanetaryNebulaWindow =
            this.phase === PHASES.REMNANT &&
            this.mass <= STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_SUPERNOVA &&
            this.t >= STELLAR_CONSTANTS.PHASE_BOUNDARIES.SUPERNOVA_START &&
            this.t < STELLAR_CONSTANTS.PHASE_BOUNDARIES.REMNANT_START;
        this.isPlanetaryNebula = inPlanetaryNebulaWindow;

        // BOLT: Frustum culling early return with bounding radius padding for expanded phases
        let boundRadius = this.baseRadius * 4.0;
        if (this.phase === PHASES.RED_GIANT) {
            boundRadius = Math.max(boundRadius, this.currentRadius * STELLAR_CONSTANTS.VISUALS.WORLD_UNITS_PER_R_SUN * 1.35);
        } else if (this.phase === PHASES.SUPERNOVA) boundRadius = this.baseRadius * 60.0;
        else if (inPlanetaryNebulaWindow) boundRadius = Math.max(boundRadius, this.baseRadius * 20.0);
        else if (this.phase === PHASES.NEBULA) boundRadius = 15.0;
        _frustumSphere.center.copy(this.position);
        _frustumSphere.radius = boundRadius * expL;
        const isVisible = frustum ? frustum.intersectsSphere(_frustumSphere) : true;
        if (!isVisible && overrideT === undefined) {
            this._updateStarLight(globalFade);
            if (this.planetarySystem && nbodyBuffer != null) {
                this.planetarySystem.update(delta, appTime, nbodyBuffer, false, globalFade, undefined, 1, dynamicsTimeYears);
            }
            return;
        }

        // BOLT: LOD Logic (only for visible or selected stars)
        const distSq = this.position.distanceToSquared(cameraPos);
        const lowDetail = distSq > STELLAR_CONSTANTS.TRANSITIONS.FADE_THRESHOLD;

        let isFlashingNow = false;

        if (this.phase === PHASES.NEBULA) {
            this.nebulaPhase.update(delta, appTime, cameraPos, physics, this.t, lowDetail, globalFade);
        } else if (this.phase === PHASES.PROTOSTAR) {
            targetProto = 1;
            if (this.t < STELLAR_CONSTANTS.PHASE_BOUNDARIES.PROTOSTAR_START + STELLAR_CONSTANTS.PHASE_BOUNDARIES.PROTOSTAR_DURATION * STELLAR_CONSTANTS.PHASE_BOUNDARIES.NEBULA_SECONDARY_LIMIT) {
                // M1: updateAsSecondary's 4th parameter is normalized (0 → 1
                // across PROTOSTAR) — raw this.t spans only a tiny range
                // here, which pinned the dust fade-out at ~full opacity.
                const protostarNormT = (this.t - STELLAR_CONSTANTS.PHASE_BOUNDARIES.PROTOSTAR_START) / STELLAR_CONSTANTS.PHASE_BOUNDARIES.PROTOSTAR_DURATION;
                this.nebulaPhase.updateAsSecondary(delta, appTime, cameraPos, protostarNormT, globalFade);
            }
            this.protostarPhase.update(delta, appTime, cameraPos, physics, this.t, lowDetail, this.currentTemp);
        } else if (this.phase === PHASES.MAIN_SEQUENCE) {
            targetMain = 1;
            this.mainSequencePhase.update(delta, appTime, cameraPos, physics, this.t, lowDetail, this.currentTemp, this.currentLum, showHabitableZone);
            this.planetarySystem?.update(delta, appTime, nbodyBuffer, lowDetail, globalFade, undefined, 1, dynamicsTimeYears);
        } else if (this.phase === PHASES.RED_GIANT) {
            targetRed = 1;
            this.redGiantPhase.update(delta, appTime, cameraPos, physics, this.t, lowDetail, this.currentTemp, this.currentRadius);
            // Thread the live giant radius into update for per-planet scorch computation.
            if (this.planetarySystem) {
                const redGiantScale = this.redGiantPhase.getCurrentScale(this.t, appTime, this.currentRadius);
                this.planetarySystem.update(delta, appTime, nbodyBuffer, lowDetail, globalFade, redGiantScale, 1, dynamicsTimeYears);
            }
        } else if (this.phase === PHASES.SUPERNOVA) {
            targetSuper = 1;
            this.supernovaPhase.update(delta, appTime, cameraPos, physics, this.t, lowDetail, globalFade);
            this.planetarySystem?.update(delta, appTime, nbodyBuffer, lowDetail, globalFade, undefined, physics.strongForce || 1, dynamicsTimeYears);
            isFlashingNow = this.supernovaPhase?.isFlashing ?? false;
            if (isFlashingNow && !this._wasSupernovaFlashing) {
                // Oct 16 review P2-4: attenuate by camera distance so every
                // on-screen star going supernova no longer blasts at full
                // gain. Half volume at the LOD fade distance; inaudible
                // (skipped) beyond roughly 4x that distance.
                const volume = supernovaVolumeForDistanceSq(distSq);
                if (volume >= SUPERNOVA_MIN_VOLUME) audioEngine.playSupernovaSound(volume);
            }
        } else {
            this.remnantPhase.update(delta, appTime, cameraPos, physics, this.t, lowDetail, globalFade);
            this.planetarySystem?.update(delta, appTime, nbodyBuffer, lowDetail, globalFade, undefined, 1, dynamicsTimeYears);
            // Sub-BH remnants (< 15 Msun): targetNs drives remnant sphere opacity (reused for both WD <= 8 and NS > 8)
            if (this.mass < STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_BLACK_HOLE) {
                targetNs = 1;
            }
            // Audit P1-5: low-mass remnants (<= 8 Msun) shed an expanding OIII/H-alpha
            // planetary nebula shell during 1.2 <= t < 1.5 around the hot White Dwarf core.
            if (inPlanetaryNebulaWindow) {
                targetSuper = 1;
                this.supernovaPhase.update(delta, appTime, cameraPos, physics, this.t, lowDetail, globalFade);
            }
        }
        
        this.isSupernovaFlashing = isFlashingNow;
        this._wasSupernovaFlashing = isFlashingNow;
        
        // BOLT: Optimize transition opacities with state-guarded assignments to reduce Three.js overhead
        const speed = delta > 0 ? delta * STELLAR_CONSTANTS.TRANSITIONS.DEFAULT_SPEED : 1.0;
        const visGroup = globalFade > 0.01;

        // 1. Protostar Transition
        this._opP = stepOp(this._opP, targetProto, speed);
        if (this._opP > STELLAR_CONSTANTS.TRANSITIONS.VISIBILITY_THRESHOLD) {
            const finalOpP = (targetProto > 0 ? this._opP * (flicker ?? 1.0) : this._opP) * globalFade;
            // Always update if targetProto > 0 because of flicker, else use guard
            if (targetProto > 0 || this._lastOpP !== finalOpP) {
                this.protostarPhase.setOpacity(finalOpP);
                this._lastOpP = finalOpP;
            }
            if (this._lastVisP !== visGroup) {
                this.protostarPhase.protostarGroup.visible = visGroup;
                this._lastVisP = visGroup;
            }
        } else if (this._protostarPhase) {
            if (this._lastOpP !== 0) {
                this.protostarPhase.setOpacity(0);
                this._lastOpP = 0;
            }
            if (this._lastVisP) {
                this.protostarPhase.protostarGroup.visible = false;
                this._lastVisP = false;
            }
        }

        // 2. Main Sequence Transition
        this._opM = stepOp(this._opM, targetMain, speed);
        if (this._opM > STELLAR_CONSTANTS.TRANSITIONS.VISIBILITY_THRESHOLD) {
            const finalOpM = this._opM * globalFade;
            if (this._lastOpM !== finalOpM) {
                this.mainSequencePhase.setOpacity(finalOpM);
                this._lastOpM = finalOpM;
            }
            if (this._lastVisM !== visGroup) {
                this.mainSequencePhase.mainSeqGroup.visible = visGroup;
                this._lastVisM = visGroup;
            }
        } else if (this._mainSequencePhase) {
            if (this._lastOpM !== 0) {
                this.mainSequencePhase.setOpacity(0);
                this._lastOpM = 0;
            }
            if (this._lastVisM) {
                this.mainSequencePhase.mainSeqGroup.visible = false;
                this._lastVisM = false;
            }
        }

        // 3. Red Giant Transition
        this._opR = stepOp(this._opR, targetRed, speed);
        if (this._opR > STELLAR_CONSTANTS.TRANSITIONS.VISIBILITY_THRESHOLD) {
            const finalOpR = this._opR * globalFade;
            if (this._lastOpR !== finalOpR) {
                this.redGiantPhase.setOpacity(finalOpR);
                this._lastOpR = finalOpR;
            }
            if (this._lastVisR !== visGroup) {
                this.redGiantPhase.redGiantGroup.visible = visGroup;
                this._lastVisR = visGroup;
            }
        } else if (this._redGiantPhase) {
            if (this._lastOpR !== 0) {
                this.redGiantPhase.setOpacity(0);
                this._lastOpR = 0;
            }
            if (this._lastVisR) {
                this.redGiantPhase.redGiantGroup.visible = false;
                this._lastVisR = false;
            }
        }

        // 4. Supernova / Planetary Nebula Shell Transition
        this._opS = stepOp(this._opS, targetSuper, speed);
        if (this._opS > STELLAR_CONSTANTS.TRANSITIONS.VISIBILITY_THRESHOLD) {
            const finalOpS = this._opS * globalFade;
            if (inPlanetaryNebulaWindow || this._lastOpS !== finalOpS) {
                this.supernovaPhase.setOpacity(finalOpS);
                this._lastOpS = finalOpS;
            }
            if (this._lastVisS !== visGroup) {
                this.supernovaPhase.supernovaGroup.visible = visGroup;
                this._lastVisS = visGroup;
            }
        } else if (this._supernovaPhase) {
            if (this._lastOpS !== 0) {
                this.supernovaPhase.setOpacity(0);
                this._lastOpS = 0;
            }
            if (this._lastVisS || this._supernovaPhase.snRing?.visible || this._supernovaPhase.ejectaMesh?.visible) {
                this.supernovaPhase.hide();
                this._lastVisS = false;
            }
        }

        if (targetNs > 0 || (this._remnantPhase && this._opNs > 0)) {
            this._opNs = this.remnantPhase.updateRemnantOpacity(delta, targetNs, globalFade);
        }

        // Dynamic update of star light color and intensity based on temperature and luminosity
        // NOTE: starLight.visible is now controlled by Engine._cullStarLights(), not here.
        this._updateStarLight(globalFade);

        // Dynamic hitMesh scaling per phase to match visual radius with a minimum click target of 2.0 (GEOMETRIES.hit radius is 8.0)
        if (this.hitMesh) {
            let targetRadius = this.baseRadius;
            if (this.phase === PHASES.RED_GIANT) {
                targetRadius = Math.max(this.baseRadius * 4.0, this.currentRadius * STELLAR_CONSTANTS.VISUALS.WORLD_UNITS_PER_R_SUN);
            } else if (this.phase === PHASES.SUPERNOVA) {
                targetRadius = this.baseRadius * 6.0;
            } else if (this.phase === PHASES.REMNANT) {
                targetRadius = Math.max(2.0, this.baseRadius * 0.5);
            } else if (this.phase === PHASES.NEBULA) {
                targetRadius = 15.0;
            }
            const hitScale = Math.max(0.25, targetRadius / 8.0);
            this.hitMesh.scale.setScalar(hitScale);
        }
    }

    private _updateStarLight(globalFade: number): void {
        if (!this.starLight) return;
        const emitsLight =
            this.phase === PHASES.MAIN_SEQUENCE ||
            this.phase === PHASES.RED_GIANT ||
            this.phase === PHASES.PROTOSTAR ||
            this.phase === PHASES.SUPERNOVA;
        if (emitsLight) {
            if (this.phase === PHASES.SUPERNOVA) {
                this.starLight.color.setHex(0xffffff);
                this.starLight.intensity = 100.0 * globalFade;
            } else {
                this.starLight.intensity = Math.min(50.0, this.currentLum * 2.0) * globalFade;
                colorTempToRGB(this.currentTemp, this.starLight.color);
            }
            this.wantsLight = globalFade > 0.01;
        } else {
            this.wantsLight = false;
            this.starLight.intensity = 0;
        }
        this.starLight.visible = !this._lightCulled && this.wantsLight;
    }

    /**
     * Called by Engine._cullStarLights() each frame.
     * When culled, the PointLight is hidden.
     */
    setLightCulled(culled: boolean): void {
        if (this._lightCulled === culled) return;
        this._lightCulled = culled;
        if (this.starLight) {
            this.starLight.visible = !culled && this.wantsLight;
        }
    }

    dispose(_renderer?: THREE.WebGLRenderer) {
        this._nebulaPhase?.dispose();
        this._protostarPhase?.dispose();
        this._mainSequencePhase?.dispose();
        this._redGiantPhase?.dispose();
        this._supernovaPhase?.dispose();
        this._remnantPhase?.dispose();

        PlanetarySystemQueue.cancelCreation(this);
        if (this.planetarySystem) {
            PlanetarySystemQueue.enqueueDisposal(this.planetarySystem);
            this.planetarySystem = undefined;
        }

        if (this.hitMesh) {
            if (this.hitMesh.material instanceof THREE.Material) {
                this.hitMesh.material.dispose();
            }
            this.remove(this.hitMesh);
            // hitMesh geometry is GEOMETRIES.hit, do NOT dispose
        }

        if (this.starLight) {
            this.remove(this.starLight);
        }
    }
}
