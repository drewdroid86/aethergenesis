import * as THREE from 'three';
import { PhaseComponent } from './types';
import { PhysicsConstants } from '../../types/physics';
import { subtleDisplacementVS, starSurfaceFS, glowVS, glowFS } from '../../rendering/shaders/stellar';
import { GEOMETRIES } from './geometries';
import { STELLAR_CONSTANTS } from '../../core/constants';
import { phaseCounters } from '../../utils/performance';
import { mulberry32 } from '../../physics/math';
import {
    createStellarSurfaceUniforms,
    updateStellarSurfaceUniforms,
    GRANULE_SCALE_RED_GIANT,
    computeStellarRotationRate,
    updateStellarRotationMatrix,
} from '../../rendering/stellarAppearance';

// TODO: Expand seeded determinism across all visual phases when star/universe seeds are propagated to phase inits.
export const DEFAULT_RED_GIANT_SEED = 1337;

export class RedGiantPhase implements PhaseComponent {
    public redGiantGroup!: THREE.Group;
    public redGiantMat!: THREE.ShaderMaterial;
    public redGiantMesh!: THREE.Mesh;
    public flareMesh!: THREE.InstancedMesh;
    public flareMat!: THREE.ShaderMaterial;
    private _haloMesh!: THREE.Mesh;
    private _haloMat!: THREE.ShaderMaterial;
    private surfaceUniforms = createStellarSurfaceUniforms();
    private parent!: THREE.Group;
    private baseRadius: number;
    private tHeat: number;
    private seed: number;
    private rotationRate: number;

    private initialized = false;

    constructor(baseRadius: number, tHeat: number, seed: number = DEFAULT_RED_GIANT_SEED) {
        this.baseRadius = baseRadius;
        this.tHeat = tHeat;
        this.seed = seed;
        this.rotationRate = computeStellarRotationRate('red_giant', baseRadius);
        phaseCounters.inits++;
    }

    setSeed(seed: number): void {
        this.seed = seed;
    }

    init(parent: THREE.Group): void {
        if (this.initialized) {
            phaseCounters.blockedDoubleInits++;
            console.warn('[Diagnostics] RedGiantPhase already initialized for this star! Guarding duplicate init.');
            return;
        }
        this.initialized = true;
        this.parent = parent;
        this.redGiantGroup = new THREE.Group();
        this.redGiantMat = new THREE.ShaderMaterial({
            vertexShader: subtleDisplacementVS,
            fragmentShader: starSurfaceFS,
            uniforms: {
                ...this.surfaceUniforms,
                uTime: { value: 0 },
                uTurbulence: { value: 0.8 },
                uGranuleScale: { value: GRANULE_SCALE_RED_GIANT },
                uRotationMatrix: { value: new THREE.Matrix3() },
                uOpacity: { value: 0.0 },
                uHbar: { value: 1.0 },
                uLowDetail: { value: 0.0 }
            },
            transparent: true, blending: THREE.NormalBlending
        });
        this.redGiantMat.name = 'RedGiantPhaseMaterial';
        this.redGiantMat.customProgramCacheKey = () => 'red_giant_star_material_v3';
        this.redGiantMesh = new THREE.Mesh(GEOMETRIES.redGiant, this.redGiantMat);
        this.redGiantGroup.add(this.redGiantMesh);

        // Replace the flat halo with the shared structured corona, at the same draw count.
        this._haloMat = new THREE.ShaderMaterial({
            uniforms: {
                uTime: { value: 0 },
                uRotationRate: { value: this.rotationRate },
                uLowDetail: { value: 0.0 },
                uColor: this.surfaceUniforms.uColor,
                uHotColor: this.surfaceUniforms.uHotColor,
                uOpacity: { value: 0.0 },
                uSurfaceRatio: { value: 1 / 1.35 },
            },
            vertexShader: glowVS,
            fragmentShader: glowFS,
            transparent: true,
            depthWrite: false,
            side: THREE.BackSide,
            blending: THREE.AdditiveBlending
        });
        this._haloMat.name = 'RedGiantCoronaMaterial';
        this._haloMat.customProgramCacheKey = () => 'red_giant_corona_material_v3';
        this._haloMesh = new THREE.Mesh(GEOMETRIES.redGiant, this._haloMat);
        this.redGiantGroup.add(this._haloMesh);

        // Solar Flares
        const flareGeo = GEOMETRIES.flare;
        this.flareMat = new THREE.ShaderMaterial({
            uniforms: {
                uTime: { value: 0 },
                uColor: { value: new THREE.Color(0xff3300) },
                uOpacity: { value: 0.0 }
            },
            vertexShader: `
                varying vec2 vUv;
                void main() {
                    vUv = uv;
                    gl_Position = projectionMatrix * viewMatrix * modelMatrix * instanceMatrix * vec4(position, 1.0);
                }
            `,
            fragmentShader: `
                uniform float uTime;
                uniform vec3 uColor;
                uniform float uOpacity;
                varying vec2 vUv;
                void main() {
                    float archEnv = sin(vUv.x * 3.14159265);
                    float tubeCore = pow(max(0.0, sin(vUv.y * 3.14159265)), 1.6);
                    float plasmaStream = sin(vUv.x * 12.0 - uTime * 2.5) * 0.35 + 0.65;
                    float intensity = archEnv * tubeCore * plasmaStream;
                    vec3 hotCol = mix(uColor * 1.25, vec3(1.0, 0.85, 0.55), tubeCore * 0.45);
                    gl_FragColor = vec4(hotCol, intensity * uOpacity);
                }
            `,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false
        });
        this.flareMat.name = 'RedGiantPhaseFlareMaterial';
        this.flareMat.customProgramCacheKey = () => 'red_giant_flare_material';
        
        this.flareMesh = new THREE.InstancedMesh(flareGeo, this.flareMat, 4);
        const rng = mulberry32(this.seed);
        for(let i=0; i<4; i++) {
            const matrix = new THREE.Matrix4();
            matrix.makeRotationFromEuler(new THREE.Euler(
                rng() * Math.PI * 2,
                rng() * Math.PI * 2,
                rng() * Math.PI * 2
            ));
            const s = 0.5 + rng() * 0.5;
            matrix.scale(new THREE.Vector3(s * this.baseRadius, s * this.baseRadius, s * this.baseRadius));
            this.flareMesh.setMatrixAt(i, matrix);
        }
        this.redGiantGroup.add(this.flareMesh);

        this.parent.add(this.redGiantGroup);
        
        this.hide();
    }

    update(delta: number, appTime: number, cameraPos: THREE.Vector3, physics: PhysicsConstants, t: number, lowDetail?: boolean, currentTemp?: number, currentRadiusSolar?: number): void {
        const giantScale = this.getCurrentScale(t, appTime, currentRadiusSolar);
        this.redGiantMesh.scale.setScalar(giantScale);
        if (this._haloMesh) {
            this._haloMesh.scale.setScalar(giantScale * 1.35);
        }
        if (this.flareMesh) {
            this.flareMesh.scale.setScalar(giantScale / this.baseRadius);
        }
        
        const lowDetailVal = (lowDetail || false) ? 1.0 : 0.0;
        this.redGiantMat.uniforms.uTime.value = appTime;
        this.redGiantMat.uniforms.uHbar.value = physics.hbar || 1.0;
        this.redGiantMat.uniforms.uLowDetail.value = lowDetailVal;
        updateStellarRotationMatrix(this.redGiantMat.uniforms.uRotationMatrix.value, appTime * this.rotationRate);
        if (this._haloMat) {
            this._haloMat.uniforms.uTime.value = appTime;
            this._haloMat.uniforms.uLowDetail.value = lowDetailVal;
        }
        this.flareMat.uniforms.uTime.value = appTime;

        const effectiveTemp = currentTemp ?? this.getCurrentTemp(t);
        updateStellarSurfaceUniforms(this.surfaceUniforms, effectiveTemp);

        if (this.flareMat) {
            this.flareMat.uniforms.uColor.value.copy(this.surfaceUniforms.uHotColor.value);
        }
    }

    /**
     * Returns the current world-space radius of the red giant mesh.
     * Extracted from update() so HeroStarSystem can pass it to
     * PlanetarySystem.updateFromBuffer() without duplicating the formula.
     *
     * PH4 fix: when the authoritative StellarPhysics radius (in R☉) is provided,
     * it is used directly — mapped to world units with the same
     * WORLD_UNITS_PER_R_SUN factor as the main-sequence mesh — instead of the
     * old rederived linear approximation (baseRadius × (1 + 6·t)), which topped
     * out at ~5.6× r_ms while physics expands up to 100× r_ms. The legacy
     * formula remains only as a fallback when no physics radius is supplied.
     */
    getCurrentScale(t: number, appTime: number, radiusSolar?: number): number {
        const pulsation = Math.sin(appTime * STELLAR_CONSTANTS.VISUALS.RED_GIANT_PULSATION_SPEED) * STELLAR_CONSTANTS.VISUALS.RED_GIANT_PULSATION_AMP;
        if (radiusSolar !== undefined && Number.isFinite(radiusSolar) && radiusSolar > 0) {
            return radiusSolar * STELLAR_CONSTANTS.VISUALS.WORLD_UNITS_PER_R_SUN + pulsation;
        }
        const normT = (t - STELLAR_CONSTANTS.PHASE_BOUNDARIES.RED_GIANT_START) / STELLAR_CONSTANTS.PHASE_BOUNDARIES.RED_GIANT_DURATION;
        return this.baseRadius * (1.0 + normT * STELLAR_CONSTANTS.VISUALS.RED_GIANT_MAX_SCALE_FACTOR)
            + pulsation;
    }

    getCurrentTemp(t: number): number {
        const normT = (t - STELLAR_CONSTANTS.PHASE_BOUNDARIES.RED_GIANT_START) / STELLAR_CONSTANTS.PHASE_BOUNDARIES.RED_GIANT_DURATION;
        return this.tHeat - normT * (this.tHeat - STELLAR_CONSTANTS.TEMPERATURES.RED_GIANT_TARGET);
    }

    // PH4: getCurrentLum removed — it had zero callers and rederived luminosity as
    // computeLuminosity(mass) × (1 + 5·t) (max 6×), far from the authoritative
    // StellarPhysics red-giant curve (10× → 100×). HeroStarSystem already carries
    // the authoritative value as currentLum from createStellarState; any future
    // visual needing luminosity must use that, not a local rederivation.

    setOpacity(opacity: number): void {
        this.redGiantMat.uniforms.uOpacity.value = opacity;
        // AESTHETIC: not physics-derived, intentional restrained prominence emission.
        this.flareMat.uniforms.uOpacity.value = opacity * 0.35;
        if (this._haloMat) {
            this._haloMat.uniforms.uOpacity.value = opacity;
        }
    }

    show(): void {
        this.redGiantGroup.visible = true;
    }

    hide(): void {
        this.redGiantGroup.visible = false;
    }

    dispose(): void {
        phaseCounters.disposals++;
        // BOLT: redGiantMesh and flareMesh use shared GEOMETRIES, do NOT dispose
        this.redGiantMat.dispose();
        this.flareMat.dispose();
        this.flareMesh?.dispose();
        if (this._haloMat) {
            this._haloMat.dispose();
        }
        this.parent.remove(this.redGiantGroup);
    }
}
