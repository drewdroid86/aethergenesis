import * as THREE from 'three';
import { PhaseComponent } from './types';
import { PhysicsConstants } from '../../types/physics';
import { subtleDisplacementVS, starSurfaceFS, glowVS, glowFS } from '../../rendering/shaders/stellar';
import { GEOMETRIES } from './geometries';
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
        this.diffractionMesh = new THREE.Mesh(new THREE.PlaneGeometry(this.baseRadius * 12.0, this.baseRadius * 12.0), this.diffractionMat);
        this.diffractionMesh.renderOrder = 1;
        this.mainSeqGroup.add(this.diffractionMesh);
        
        this.parent.add(this.mainSeqGroup);

        // Habitable Zone
        const lum = computeLuminosity(this.mass);
        const hzRadius = Math.max(STELLAR_CONSTANTS.VISUALS.HZ_RADIUS_BASE, Math.sqrt(lum) * STELLAR_CONSTANTS.VISUALS.HZ_LUM_FACTOR);
        const hzMat = new THREE.MeshBasicMaterial({ 
            color: 0x00ff88, 
            transparent: true, 
            opacity: 0.3, 
            side: THREE.DoubleSide
        });
        hzMat.name = 'MainSequenceHabitableZoneMaterial';
        this.hzMesh = new THREE.Mesh(GEOMETRIES.habitableZone, hzMat);
        this.hzMesh.scale.setScalar(hzRadius);
        this.hzMesh.rotation.x = Math.PI / 2;
        this.hzMesh.rotation.y = Math.random() * Math.PI * 0.2;
        this.hzMesh.rotation.z = Math.random() * Math.PI * 0.2;
        this.parent.add(this.hzMesh);
        
        this.hide();
    }

    update(delta: number, appTime: number, cameraPos: THREE.Vector3, physics: PhysicsConstants, _t: number, lowDetail?: boolean, currentTemp?: number): void {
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

        if (cameraPos) {
            const distSq = cameraPos.distanceToSquared(this.parent.position ?? _scratchPos);
            // BOLT: Use distanceToSquared for performance (35 * 35 = 1225)
            if (this.hzMesh) this.hzMesh.visible = this.mainSeqGroup.visible && distSq < 1225;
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
            this.diffractionMat.uniforms.uOpacity.value = opacity * 0.12;
        }
    }

    show(): void {
        this.mainSeqGroup.visible = true;
        this.hzMesh.visible = true;
    }

    hide(): void {
        this.mainSeqGroup.visible = false;
        this.hzMesh.visible = false;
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
        (this.hzMesh.material as THREE.Material).dispose();
        this.parent.remove(this.mainSeqGroup);
        this.parent.remove(this.hzMesh);
    }
}
