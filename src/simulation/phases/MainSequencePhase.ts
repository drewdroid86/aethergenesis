import * as THREE from 'three';
import { PhaseComponent } from './types';
import { PhysicsConstants } from '../../types/physics';
import { subtleDisplacementVS, starSurfaceFS, glowVS, glowFS } from '../../rendering/shaders/stellar';
import { GEOMETRIES, HZ_INNER_AU_AT_UNIT_LUM, HZ_OUTER_AU_AT_UNIT_LUM } from './geometries';
import { STELLAR_CONSTANTS } from '../../core/constants';
import { phaseCounters } from '../../utils/performance';
import {
    createStellarSurfaceUniforms,
    updateStellarSurfaceUniforms,
    GRANULE_SCALE_MAIN_SEQUENCE,
    computeStellarRotationRate,
    updateStellarRotationMatrix,
} from '../../rendering/stellarAppearance';
import { computeLuminosity } from '../StellarPhysics';

// BOLT: Static scratchpad to eliminate per-frame allocations
const _scratchPos = new THREE.Vector3();

export const HZ_FADE_DURATION = 0.4;
export const HZ_DIST_FADE_START = 25;
export const HZ_DIST_FADE_END = 35;
export const HZ_LUM_RESCALE_THRESHOLD = 0.05;

export interface HabitableZoneBounds {
    innerAU: number;
    outerAU: number;
    innerScene: number;
    outerScene: number;
    scale: number;
    innerRadiusLocal: number;
}

/**
 * Effective habitable-zone radii and shared-RingGeometry placement matching
 * PlanetarySystem's separate max(0.001, L / flux) clamps on each edge.
 */
export function computeHabitableZoneBounds(luminositySolar: number): HabitableZoneBounds {
    const safeLum = Number.isFinite(luminositySolar) && luminositySolar > 0 ? luminositySolar : 1.0;
    const { SCENE_UNITS_PER_AU, HZ_INNER_FLUX, HZ_OUTER_FLUX } = STELLAR_CONSTANTS.VISUALS;
    const innerAU = Math.sqrt(Math.max(0.001, safeLum / HZ_INNER_FLUX));
    const outerAU = Math.sqrt(Math.max(0.001, safeLum / HZ_OUTER_FLUX));
    const innerScene = innerAU * SCENE_UNITS_PER_AU;
    const outerScene = outerAU * SCENE_UNITS_PER_AU;
    const scale = outerScene / HZ_OUTER_AU_AT_UNIT_LUM;
    const innerRadiusLocal = innerScene / scale;
    return { innerAU, outerAU, innerScene, outerScene, scale, innerRadiusLocal };
}

/**
 * Scene-unit uniform scale factor for GEOMETRIES.habitableZone placing its outer
 * edge at rOut = sqrt(max(0.001, L / 0.53)) * 12, matching PlanetarySystem.
 */
export function computeHabitableZoneScale(luminositySolar: number): number {
    return computeHabitableZoneBounds(luminositySolar).scale;
}

const HZ_VS = `
uniform float uInnerRadiusLocal;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying float vBandT;
void main() {
    float r = length(position.xz);
    float bandT = clamp((r - ${HZ_INNER_AU_AT_UNIT_LUM.toFixed(6)}) / ${(HZ_OUTER_AU_AT_UNIT_LUM - HZ_INNER_AU_AT_UNIT_LUM).toFixed(6)}, 0.0, 1.0);
    vBandT = bandT;
    float targetR = mix(uInnerRadiusLocal, ${HZ_OUTER_AU_AT_UNIT_LUM.toFixed(6)}, bandT);
    vec2 radialXZ = position.xz * (targetR / max(r, 0.000001));
    vec3 localPos = vec3(radialXZ.x, position.y, radialXZ.y);
    vec4 worldPos = modelMatrix * vec4(localPos, 1.0);
    vWorldPos = worldPos.xyz;
    vWorldNormal = normalize(mat3(modelMatrix) * normal);
    gl_Position = projectionMatrix * viewMatrix * worldPos;
}
`;

const HZ_FS = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform vec3 uColor;
uniform float uOpacity;
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
varying float vBandT;

void main() {
    float t = clamp(vBandT, 0.0, 1.0);
    float innerEdge = smoothstep(0.0, 0.12, t);
    float outerEdge = smoothstep(0.0, 0.12, 1.0 - t);
    float bandMask = innerEdge * outerEdge;
    float innerRim = innerEdge * (1.0 - smoothstep(0.12, 0.24, t));
    float outerRim = outerEdge * (1.0 - smoothstep(0.12, 0.24, 1.0 - t));
    float rimMask = max(innerRim, outerRim);
    // AESTHETIC: not physics-derived, intentional restrained fill (0.10) with legible boundary rims (0.16)
    float edgeFalloff = bandMask * 0.10 + rimMask * 0.06;

    vec3 viewDir = normalize(cameraPosition - vWorldPos);
    vec3 planeNormal = normalize(vWorldNormal);
    float grazingFade = smoothstep(0.05, 0.35, abs(dot(viewDir, planeNormal)));

    float alpha = edgeFalloff * grazingFade * uOpacity;
    vec3 col = mix(uColor, vec3(0.45, 0.85, 0.55), 0.35);
    gl_FragColor = vec4(col, alpha);
}
`;

export class MainSequencePhase implements PhaseComponent {
    public mainSeqGroup!: THREE.Group;
    public starMat!: THREE.ShaderMaterial;
    public starMesh!: THREE.Mesh;
    public coronaMesh!: THREE.Mesh;
    public flareMesh!: THREE.InstancedMesh;
    public flareMat!: THREE.ShaderMaterial;
    public hzMesh!: THREE.Mesh;
    public diffractionMesh!: THREE.Mesh;
    public diffractionMat!: THREE.ShaderMaterial;
    
    private parent!: THREE.Group;
    private mass: number;
    private baseRadius: number;
    private rotationRate: number;

    private _coronaMat?: THREE.ShaderMaterial;
    private _hzMat?: THREE.ShaderMaterial;
    private _hzFade: number = 0;
    private _hzPhaseOpacity: number = 1.0;
    private _lastHzLum: number = 0;
    private surfaceUniforms = createStellarSurfaceUniforms();

    private initialized = false;

    private flareState = Array.from({ length: 6 }, () => ({
        phase: Math.random() * Math.PI * 2,   // where in the rise/fall cycle
        speed: 0.15 + Math.random() * 0.25,
        rot: new THREE.Euler(Math.random() * Math.PI * 2, Math.random() * Math.PI * 2, Math.random() * Math.PI * 2),
        scale: 0.6 + Math.random() * 0.5,
    }));
    private _m4 = new THREE.Matrix4();
    private _q = new THREE.Quaternion();
    private _s = new THREE.Vector3();
    private _p = new THREE.Vector3();

    constructor(mass: number, baseRadius: number) {
        this.mass = mass;
        this.baseRadius = baseRadius;
        this.rotationRate = computeStellarRotationRate('main_sequence', mass);
        phaseCounters.inits++;
    }

    init(parent: THREE.Group): void {
        if (this.initialized) {
            phaseCounters.blockedDoubleInits++;
            console.warn('[Diagnostics] MainSequencePhase already initialized for this star! Guarding duplicate init.');
            return;
        }
        this.initialized = true;
        this.parent = parent;
        this.mainSeqGroup = new THREE.Group();
        
        let msColor: number;
        if (this.mass < 0.08)      msColor = 0xcc44bb;  // Brown dwarf — magenta
        else if (this.mass < 0.45) msColor = 0xff3300;  // M class — deep red
        else if (this.mass < 0.75) msColor = 0xff7722;  // K class — orange
        else if (this.mass < 1.5)  msColor = 0xfff5cc;  // F class — yellow-white
        else if (this.mass < 2.1)  msColor = 0xddeeff;  // A class — white-blue
        else if (this.mass < STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_SUPERNOVA) msColor = 0xaabbff; // B class — blue-white
        else                       msColor = 0x8899ff;  // O class — deep blue
        
        this.starMat = new THREE.ShaderMaterial({
            vertexShader: subtleDisplacementVS,
            fragmentShader: starSurfaceFS,
            uniforms: {
                ...this.surfaceUniforms,
                uTime: { value: 0 },
                uTurbulence: { value: 1.0 },
                uGranuleScale: { value: GRANULE_SCALE_MAIN_SEQUENCE },
                uRotationMatrix: { value: new THREE.Matrix3() },
                uOpacity: { value: 0.0 },
                uHbar: { value: 1.0 },
                uLowDetail: { value: 0.0 }
            },
            transparent: true, blending: THREE.NormalBlending
        });
        this.starMat.name = 'MainSequenceStarMaterial';
        this.starMat.customProgramCacheKey = () => 'main_sequence_star_material_v3';
        this.starMesh = new THREE.Mesh(GEOMETRIES.mainSeq, this.starMat);
        this.starMesh.scale.setScalar(this.baseRadius); // BOLT: Set scale once

        this.mainSeqGroup.add(this.starMesh);

        // Atmospheric corona glow
        const coronaMat = new THREE.ShaderMaterial({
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
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            side: THREE.BackSide
        });
        coronaMat.name = 'MainSequenceCoronaShaderMaterial';
        coronaMat.customProgramCacheKey = () => 'main_sequence_corona_material_v3';
        this.coronaMesh = new THREE.Mesh(GEOMETRIES.corona, coronaMat);
        // AESTHETIC: not physics-derived, intentional 35% corona envelope.
        this.coronaMesh.scale.setScalar(this.baseRadius * 1.35 / 1.15);
        this._coronaMat = coronaMat;
        this.mainSeqGroup.add(this.coronaMesh);
        
        // Solar Flares / Magnetic Prominence Loops
        const flareGeo = GEOMETRIES.flare;
        this.flareMat = new THREE.ShaderMaterial({
            uniforms: {
                uTime: { value: 0 },
                uColor: { value: new THREE.Color(msColor) },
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
                    float plasmaStream = sin(vUv.x * 14.0 - uTime * 3.5) * 0.35 + 0.65;
                    float fineKnots = sin(vUv.x * 28.0 + uTime * 5.0) * 0.2 + 0.8;
                    float intensity = archEnv * tubeCore * plasmaStream * fineKnots;
                    vec3 hotCol = mix(uColor * 1.2, vec3(1.0, 0.96, 0.88), tubeCore * 0.55);
                    gl_FragColor = vec4(hotCol, intensity * uOpacity);
                }
            `,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false
        });
        this.flareMat.name = 'MainSequenceFlareMaterial';
        this.flareMat.customProgramCacheKey = () => 'main_sequence_flare_material';
        
        this.flareMesh = new THREE.InstancedMesh(flareGeo, this.flareMat, this.flareState.length);
        this.updateProminences(0);
        this.mainSeqGroup.add(this.flareMesh);
        
        // Diffraction Spikes (telescope optical bloom artifact)
        this.diffractionMat = new THREE.ShaderMaterial({
            uniforms: {
                uColor: { value: new THREE.Color(msColor) },
                uOpacity: { value: 0.0 }
            },
            vertexShader: `
                varying vec2 vUv;
                void main() {
                    vUv = uv;
                    // Camera-aligned billboard
                    vec4 mvPos = modelViewMatrix * vec4(0.0, 0.0, 0.0, 1.0);
                    mvPos.xy += position.xy;
                    gl_Position = projectionMatrix * mvPos;
                }
            `,
            fragmentShader: `
                #ifdef GL_FRAGMENT_PRECISION_HIGH
                precision highp float;
                #else
                precision mediump float;
                #endif

                uniform vec3 uColor;
                uniform float uOpacity;
                varying vec2 vUv;
                void main() {
                    vec2 p = vUv * 2.0 - 1.0;
                    float angle = 0.2;
                    float s = sin(angle), c = cos(angle);
                    mat2 rot = mat2(c, -s, s, c);
                    p = rot * p;
                    float d1 = exp(-abs(p.x) * 60.0) * exp(-abs(p.y) * 2.0);
                    float d2 = exp(-abs(p.y) * 60.0) * exp(-abs(p.x) * 2.0);
                    float d = clamp(d1 + d2, 0.0, 1.0);
                    gl_FragColor = vec4(uColor, d * uOpacity);
                }
            `,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            side: THREE.DoubleSide
        });
        this.diffractionMat.name = 'MainSequenceDiffractionMaterial';
        this.diffractionMat.customProgramCacheKey = () => 'main_sequence_diffraction_material';
        this.diffractionMesh = new THREE.Mesh(new THREE.PlaneGeometry(this.baseRadius * 6.0, this.baseRadius * 6.0), this.diffractionMat);
        this.diffractionMesh.renderOrder = 1;
        this.mainSeqGroup.add(this.diffractionMesh);
        
        this.parent.add(this.mainSeqGroup);

        // Habitable Zone — coplanar ecliptic annulus, default OFF until revealed
        const lum = computeLuminosity(this.mass);
        const hzMat = new THREE.ShaderMaterial({
            uniforms: {
                uColor: this.surfaceUniforms.uColor,
                uOpacity: { value: 0.0 },
                uInnerRadiusLocal: { value: HZ_INNER_AU_AT_UNIT_LUM },
            },
            vertexShader: HZ_VS,
            fragmentShader: HZ_FS,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            side: THREE.DoubleSide,
        });
        hzMat.name = 'MainSequenceHabitableZoneMaterial';
        hzMat.customProgramCacheKey = () => 'main_sequence_hz_material_v1';
        this._hzMat = hzMat;
        this.hzMesh = new THREE.Mesh(GEOMETRIES.habitableZone, hzMat);
        this._applyHzScale(lum);
        this.hzMesh.visible = false;
        this.parent.add(this.hzMesh);
        
        this.hide();
    }

    private _applyHzScale(lum: number): void {
        if (!this.hzMesh) return;
        const safeLum = Number.isFinite(lum) && lum > 0 ? lum : 1.0;
        this._lastHzLum = safeLum;
        const bounds = computeHabitableZoneBounds(safeLum);
        this.hzMesh.scale.setScalar(bounds.scale);
        if (this._hzMat) {
            this._hzMat.uniforms.uInnerRadiusLocal.value = bounds.innerRadiusLocal;
        }
    }

    update(
        delta: number,
        appTime: number,
        cameraPos: THREE.Vector3,
        physics: PhysicsConstants,
        _t: number,
        lowDetail?: boolean,
        currentTemp?: number,
        currentLum?: number,
        showHabitableZone: boolean = false
    ): void {
        // BOLT: Removed redundant scale assignment
        const lowDetailVal = (lowDetail || false) ? 1.0 : 0.0;
        this.starMat.uniforms.uTime.value = appTime;
        this.starMat.uniforms.uHbar.value = physics.hbar || 1.0;
        this.starMat.uniforms.uLowDetail.value = lowDetailVal;
        updateStellarRotationMatrix(this.starMat.uniforms.uRotationMatrix.value, appTime * this.rotationRate);
        if (this._coronaMat) {
            this._coronaMat.uniforms.uTime.value = appTime;
            this._coronaMat.uniforms.uLowDetail.value = lowDetailVal;
        }
        if (this.flareMesh) {
            this.flareMesh.visible = !lowDetail;
        }
        if (!lowDetail && delta > 0) {
            this.flareMat.uniforms.uTime.value = appTime;
            this.updateProminences(appTime, delta);
        }

        // The shared palette follows the authoritative StellarPhysics temperature.
        if (currentTemp) {
            updateStellarSurfaceUniforms(this.surfaceUniforms, currentTemp);
            if (this.flareMat) {
                this.flareMat.uniforms.uColor.value.copy(this.surfaceUniforms.uHotColor.value);
            }
            if (this.diffractionMat) {
                this.diffractionMat.uniforms.uColor.value.copy(this.surfaceUniforms.uColor.value);
            }
        }

        if (this.hzMesh && this._hzMat) {
            if (currentLum !== undefined && Number.isFinite(currentLum) && currentLum > 0) {
                if (this._lastHzLum <= 0 || Math.abs(currentLum - this._lastHzLum) / this._lastHzLum > HZ_LUM_RESCALE_THRESHOLD) {
                    this._applyHzScale(currentLum);
                }
            }

            if (lowDetail) {
                this._hzFade = 0;
                this._hzMat.uniforms.uOpacity.value = 0;
                this.hzMesh.visible = false;
            } else {
                const hzTarget = (showHabitableZone && this.mainSeqGroup.visible) ? 1.0 : 0.0;
                const fadeDt = delta > 0 ? delta : (1 / 60);
                const fadeStep = fadeDt / HZ_FADE_DURATION;
                if (this._hzFade < hzTarget) {
                    this._hzFade = Math.min(hzTarget, this._hzFade + fadeStep);
                } else if (this._hzFade > hzTarget) {
                    this._hzFade = Math.max(hzTarget, this._hzFade - fadeStep);
                }

                let distFade = 1.0;
                if (cameraPos) {
                    const distSq = cameraPos.distanceToSquared(this.parent.position ?? _scratchPos);
                    const endSq = HZ_DIST_FADE_END * HZ_DIST_FADE_END;
                    const startSq = HZ_DIST_FADE_START * HZ_DIST_FADE_START;
                    if (distSq >= endSq) {
                        distFade = 0.0;
                    } else if (distSq > startSq) {
                        const dist = Math.sqrt(distSq);
                        const u = (dist - HZ_DIST_FADE_START) / (HZ_DIST_FADE_END - HZ_DIST_FADE_START);
                        distFade = 1.0 - u * u * (3.0 - 2.0 * u);
                    }
                }

                const finalHzOpacity = this._hzFade * distFade * this._hzPhaseOpacity;
                this._hzMat.uniforms.uOpacity.value = finalHzOpacity;
                this.hzMesh.visible = this.mainSeqGroup.visible && finalHzOpacity > 0.001;
            }
        }
    }

    private updateProminences(appTime: number, delta: number = 1 / 60): void {
        if (!this.flareMesh) return;
        this._p.set(0, 0, 0);
        for (let i = 0; i < this.flareState.length; i++) {
            const f = this.flareState[i];
            const life = (Math.sin(appTime * f.speed + f.phase) + 1.0) * 0.5; // 0..1 rise & fall
            const s = f.scale * (0.4 + 0.6 * life) * this.baseRadius;
            this._q.setFromEuler(f.rot);
            this._s.set(s, s, s);
            this._m4.compose(this._p, this._q, this._s);
            this.flareMesh.setMatrixAt(i, this._m4);
            f.rot.z += 0.024 * delta; // slow drift with stellar rotation
        }
        this.flareMesh.instanceMatrix.needsUpdate = true;
    }

    setOpacity(opacity: number): void {
        this.starMat.uniforms.uOpacity.value = opacity;
        // AESTHETIC: not physics-derived, intentional restraint around resolved surfaces.
        this.flareMat.uniforms.uOpacity.value = opacity * 0.35;
        if (this._coronaMat) {
            this._coronaMat.uniforms.uOpacity.value = opacity;
        }
        if (this.diffractionMat) {
            this.diffractionMat.uniforms.uOpacity.value = opacity * 0.04;
        }
        this._hzPhaseOpacity = opacity;
        if (opacity <= 0.001 && this._hzMat && this.hzMesh) {
            this._hzMat.uniforms.uOpacity.value = 0;
            this.hzMesh.visible = false;
        }
    }

    show(): void {
        this.mainSeqGroup.visible = true;
        // HZ annulus defaults OFF; revealed only when Astrobiology panel or overlay toggle is active.
        this.hzMesh.visible = false;
    }

    hide(): void {
        this.mainSeqGroup.visible = false;
        this.hzMesh.visible = false;
        this._hzFade = 0;
        if (this._hzMat) {
            this._hzMat.uniforms.uOpacity.value = 0;
        }
    }

    dispose(): void {
        if (!this.initialized) return;
        phaseCounters.disposals++;
        // BOLT: Star, corona, flares, and HZ use shared GEOMETRIES, do NOT dispose
        this.starMat.dispose();
        this.flareMat.dispose();
        this.flareMesh?.dispose();
        if (this.diffractionMat) {
            this.diffractionMat.dispose();
            this.diffractionMesh.geometry.dispose();
        }
        if (this._coronaMat) {
            this._coronaMat.dispose();
        }
        if (this._hzMat) {
            this._hzMat.dispose();
        } else {
            (this.hzMesh.material as THREE.Material).dispose();
        }
        this.parent.remove(this.mainSeqGroup);
        this.parent.remove(this.hzMesh);
    }
}
