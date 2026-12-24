import * as THREE from 'three';
import { PhaseComponent } from './types';
import { PhysicsConstants } from '../../types/physics';
import { GEOMETRIES } from './geometries';
import { ejectaVS, ejectaFS } from '../../rendering/shaders/stellar';
import { STELLAR_CONSTANTS } from '../../core/constants';
import { phaseCounters } from '../../utils/performance';
import { mulberry32 } from '../../physics/math';

// TODO: Expand seeded determinism across all visual phases when star/universe seeds are propagated to phase inits.
export const DEFAULT_SUPERNOVA_SEED = 4242;

// AESTHETIC: not physics-derived, intentional planetary-nebula narrowband palette
// ([O III] 500.7 nm inner shell + H-alpha 656.3 nm outer ejecta fringe).
export const LOW_MASS_SHELL_OIII_COLOR = new THREE.Color(0.35, 0.85, 0.72);
export const LOW_MASS_EJECTA_HALPHA_COLOR = new THREE.Color(0.85, 0.35, 0.42);

export class SupernovaPhase implements PhaseComponent {
    public supernovaGroup!: THREE.Group;
    public coreFlashMesh!: THREE.Mesh;
    public snRing!: THREE.Mesh;
    public ejectaMat!: THREE.ShaderMaterial;
    public ejectaMesh!: THREE.Points;
    
    private parent!: THREE.Group;
    private mass: number;
    private baseRadius: number;
    private seed: number;
    public isFlashing: boolean = false;
    private flashOpacity = 0;
    private _shellOpacityScale = 1.0;

    private initialized = false;

    constructor(mass: number, baseRadius: number, seed: number = DEFAULT_SUPERNOVA_SEED) {
        this.mass = mass;
        this.baseRadius = baseRadius;
        this.seed = seed;
        phaseCounters.inits++;
    }

    setSeed(seed: number): void {
        this.seed = seed;
    }

    setMass(mass: number, baseRadius?: number): void {
        if (Number.isFinite(mass) && mass > 0) {
            this.mass = mass;
        }
        if (baseRadius !== undefined && Number.isFinite(baseRadius) && baseRadius > 0) {
            this.baseRadius = baseRadius;
        }
    }

    init(parent: THREE.Group): void {
        if (this.initialized) {
            phaseCounters.blockedDoubleInits++;
            console.warn('[Diagnostics] SupernovaPhase already initialized for this star! Guarding duplicate init.');
            return;
        }
        this.initialized = true;
        this.parent = parent;
        this.supernovaGroup = new THREE.Group();
        const coreFlashMat = new THREE.MeshBasicMaterial({color: 0xffffff, transparent: true, opacity: 0, blending: THREE.AdditiveBlending});
        coreFlashMat.name = 'SupernovaPhaseCoreFlashMaterial';
        this.coreFlashMesh = new THREE.Mesh(
            GEOMETRIES.supernovaCore,
            coreFlashMat
        );
        this.supernovaGroup.add(this.coreFlashMesh);
        this.parent.add(this.supernovaGroup);

        const snShellMat = new THREE.ShaderMaterial({
            uniforms: {
                uExp: { value: 0 },
                uColor: { value: new THREE.Color(0xffffff) },
                uOpacity: { value: 0.0 }
            },
            vertexShader: `
                varying vec3 vNormal;
                varying vec3 vLocalPos;
                varying vec3 vWorldPos;
                void main() {
                    vNormal = normalize(mat3(modelMatrix) * normal);
                    vLocalPos = position;
                    vWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
                    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
                }
            `,
            fragmentShader: `
                #ifdef GL_FRAGMENT_PRECISION_HIGH
                precision highp float;
                #else
                precision mediump float;
                #endif

                uniform float uExp;
                uniform vec3 uColor;
                uniform float uOpacity;
                varying vec3 vNormal;
                varying vec3 vLocalPos;
                varying vec3 vWorldPos;

                float hash(vec3 p) {
                    p = fract(p * 0.3183099 + .1);
                    p *= 17.0;
                    return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
                }
                float noise(vec3 x) {
                    vec3 i = floor(x);
                    vec3 f = fract(x);
                    f = f * f * (3.0 - 2.0 * f);
                    return mix(mix(mix(hash(i + vec3(0,0,0)), hash(i + vec3(1,0,0)), f.x),
                                   mix(hash(i + vec3(0,1,0)), hash(i + vec3(1,1,0)), f.x), f.y),
                               mix(mix(hash(i + vec3(0,0,1)), hash(i + vec3(1,0,1)), f.x),
                                   mix(hash(i + vec3(0,1,1)), hash(i + vec3(1,1,1)), f.x), f.y), f.z);
                }
                float fbm(vec3 p) {
                    float f = 0.0;
                    f += 0.5000 * noise(p); p *= 2.02;
                    f += 0.2500 * noise(p); p *= 2.03;
                    f += 0.1250 * noise(p); p *= 2.01;
                    return f;
                }

                void main() {
                    vec3 viewDir = normalize(cameraPosition - vWorldPos);
                    float rim = max(0.0, 1.0 - dot(viewDir, normalize(vNormal)));
                    
                    float n = fbm(vLocalPos * 4.0 - vec3(0.0, uExp * 2.0, 0.0));
                    
                    // Creates a fiery, torn shell structure
                    float shell = pow(rim, 2.0) + n * 0.5;
                    shell *= smoothstep(0.1, 0.5, n);
                    
                    vec3 col = uColor * (1.0 + shell * 2.0);
                    
                    // Fade aggressively at the end of expansion
                    float fade = 1.0 - pow(clamp(uExp, 0.0, 1.0), 3.0);
                    
                    gl_FragColor = vec4(col, clamp(shell * fade * uOpacity, 0.0, 1.0));
                }
            `,
            transparent: true,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            side: THREE.DoubleSide
        });
        snShellMat.name = 'SupernovaPhaseShellMaterial';
        snShellMat.customProgramCacheKey = () => 'supernova_shell_material';
        this.snRing = new THREE.Mesh(
            GEOMETRIES.supernovaCore,
            snShellMat
        );
        this.parent.add(this.snRing);
        
        const ejectaGeo = new THREE.BufferGeometry();
        const ejectaPos = new Float32Array(1500 * 3);
        const ejectaVel = new Float32Array(1500 * 3);
        const rng = mulberry32(this.seed);
        for(let i=0; i<1500; i++) {
            const v = new THREE.Vector3(rng()-0.5, rng()-0.5, rng()-0.5).normalize();
            const speed = 1.0 + rng() * 2.0;
            ejectaVel[i*3] = v.x * speed;
            ejectaVel[i*3+1] = v.y * speed;
            ejectaVel[i*3+2] = v.z * speed;
        }
        ejectaGeo.setAttribute('position', new THREE.BufferAttribute(ejectaPos, 3));
        ejectaGeo.setAttribute('velocity', new THREE.BufferAttribute(ejectaVel, 3));
        this.ejectaMat = new THREE.ShaderMaterial({
            uniforms: {
                uExp: { value: 0 },
                uColor: { value: new THREE.Color(0xff4411) },
                uOpacity: { value: 1.0 }
            },
            vertexShader: ejectaVS,
            fragmentShader: ejectaFS,
            transparent: true, depthWrite: false, blending: THREE.AdditiveBlending
        });
        this.ejectaMat.name = 'SupernovaPhaseEjectaMaterial';
        this.ejectaMat.customProgramCacheKey = () => 'supernova_ejecta_material';
        this.ejectaMesh = new THREE.Points(ejectaGeo, this.ejectaMat);
        this.parent.add(this.ejectaMesh);
        
        this.hide();
    }

    update(delta: number, appTime: number, cameraPos: THREE.Vector3, physics: PhysicsConstants, t: number, _lowDetail?: boolean, globalFade: number = 1.0): void {
        this.isFlashing = false;
        if (!this.ejectaMat?.uniforms?.uColor) return;
        const rawNormT = (t - STELLAR_CONSTANTS.PHASE_BOUNDARIES.SUPERNOVA_START) / STELLAR_CONSTANTS.PHASE_BOUNDARIES.SUPERNOVA_DURATION;
        const normT = Math.max(0, Math.min(1, rawNormT));
        const fade = typeof globalFade === 'number' ? globalFade : 1.0;
        // AESTHETIC: not physics-derived, intentional brief flash envelope.
        // A full-phase opaque core hid every planet and its destruction.
        this.flashOpacity = Math.exp(-Math.max(0, normT) * 35);
        
        if (this.mass > STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_SUPERNOVA) {
            if (normT < STELLAR_CONSTANTS.VISUALS.SUPERNOVA_FLASH_DURATION) this.isFlashing = true;
            this._shellOpacityScale = 1.0;

            this.snRing.visible = true;
            this.snRing.scale.setScalar((1.0 + normT * STELLAR_CONSTANTS.VISUALS.SUPERNOVA_RING_SCALE_HIGH_MASS) * (physics.strongForce || 1.0));
            const shellMat = this.snRing.material as THREE.ShaderMaterial;
            shellMat.uniforms.uOpacity.value = fade;
            shellMat.uniforms.uExp.value = normT;
            shellMat.uniforms.uColor.value.setHex(normT < 0.2 ? 0xffffff : 0xff5500);
            
            this.ejectaMesh.visible = true;
            this.ejectaMat.uniforms.uExp.value = normT * (physics.strongForce || 1.0);
            this.ejectaMat.uniforms.uColor.value.setHex(normT < 0.2 ? 0xffffff : 0xff4411);
            if (this.ejectaMat.uniforms.uOpacity) this.ejectaMat.uniforms.uOpacity.value = fade;

            this.coreFlashMesh.scale.setScalar(this.baseRadius * (0.18 + 1.2 * this.flashOpacity));
        } else {
            // Smooth planetary-nebula dissipation envelope as normT approaches 1 (t -> 1.5)
            const tailT = Math.max(0, Math.min(1, (normT - 0.75) / 0.25));
            const tailFade = 1.0 - tailT * tailT * (3.0 - 2.0 * tailT);
            this._shellOpacityScale = 0.5 * tailFade;
            const pnOpacity = this._shellOpacityScale * fade;

            this.snRing.visible = true;
            this.snRing.scale.setScalar((1.0 + normT * STELLAR_CONSTANTS.VISUALS.SUPERNOVA_RING_SCALE_LOW_MASS) * (physics.strongForce || 1.0));
            const shellMat = this.snRing.material as THREE.ShaderMaterial;
            shellMat.uniforms.uOpacity.value = pnOpacity;
            shellMat.uniforms.uExp.value = normT;
            shellMat.uniforms.uColor.value.copy(LOW_MASS_SHELL_OIII_COLOR);
            
            this.ejectaMesh.visible = true;
            this.ejectaMat.uniforms.uExp.value = normT * STELLAR_CONSTANTS.VISUALS.SUPERNOVA_EJECTA_EXP_SPEED * (physics.strongForce || 1.0);
            this.ejectaMat.uniforms.uColor.value.copy(LOW_MASS_EJECTA_HALPHA_COLOR);
            if (this.ejectaMat.uniforms.uOpacity) this.ejectaMat.uniforms.uOpacity.value = pnOpacity;

            this.coreFlashMesh.scale.setScalar(this.baseRadius * (1.0 - normT * 0.8));
        }
    }

    setOpacity(rawOpacity: number): void {
        const opacity = rawOpacity * this._shellOpacityScale;
        const coreOpacity = this.mass > STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_SUPERNOVA
            ? rawOpacity * this.flashOpacity
            : 0;
        (this.coreFlashMesh.material as THREE.MeshBasicMaterial).opacity = coreOpacity;
        if (this.snRing?.material) {
            const shellMat = this.snRing.material as THREE.ShaderMaterial;
            if (shellMat.uniforms?.uOpacity) {
                shellMat.uniforms.uOpacity.value = opacity;
            }
        }
        if (this.ejectaMat?.uniforms?.uOpacity) {
            this.ejectaMat.uniforms.uOpacity.value = opacity;
        }
    }

    show(): void {
        this.supernovaGroup.visible = true;
        this.snRing.visible = true;
        this.ejectaMesh.visible = true;
    }

    hide(): void {
        this.supernovaGroup.visible = false;
        this.snRing.visible = false;
        this.ejectaMesh.visible = false;
        this.isFlashing = false;
    }

    dispose(): void {
        phaseCounters.disposals++;
        // BOLT: flash and ring use shared GEOMETRIES, do NOT dispose
        (this.coreFlashMesh.material as THREE.Material).dispose();
        (this.snRing.material as THREE.Material).dispose();
        this.ejectaMesh.geometry.dispose(); // Unique per star
        this.ejectaMat.dispose();
        this.parent.remove(this.supernovaGroup);
        this.parent.remove(this.snRing);
        this.parent.remove(this.ejectaMesh);
    }
}
