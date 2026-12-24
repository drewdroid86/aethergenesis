import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { CinematicPassShader } from './shaders/stellar';
import gradeFragmentShader from '../shaders/grade.frag.glsl?raw';
import { STELLAR_CONSTANTS, PHASES } from '../core/constants';
import {
    blackHoleInFrontOfCamera, blackHoleWorldShadowRadius,
    kerrShadowProfile, BH_SHADOW_PROFILE_SAMPLES,
} from '../simulation/phases/RemnantPhase';

const _shadowNormal = new THREE.Vector3();
const _shadowQuat = new THREE.Quaternion();
const _shadowView = new THREE.Vector3();
const _shadowAxisWorld = new THREE.Vector3();
const _shadowA = new THREE.Vector3();
const _shadowB = new THREE.Vector3();

export const BH_LENS_MIN_RADIUS_PX = 8;
export const BH_LENS_FULL_RADIUS_PX = 24;
export const DEFAULT_VIEWPORT_HEIGHT_PX = 720;

export function blackHoleScreenRadius(
    massSolar: number,
    groupScale: number,
    distance: number,
    fovDeg: number,
): number {
    const safeDist = Math.max(0.05, Number.isFinite(distance) ? distance : 0.05);
    const fovRad = ((Number.isFinite(fovDeg) ? fovDeg : 75) * Math.PI) / 180;
    const worldRadius = blackHoleWorldShadowRadius(massSolar, groupScale);
    const denom = 2 * safeDist * Math.tan(fovRad * 0.5);
    return denom > 0 ? Math.min(0.85, worldRadius / denom) : 0;
}

export function blackHoleShadowRadiusPx(screenRadius: number, viewportHeightPx: number): number {
    if (!Number.isFinite(screenRadius) || screenRadius <= 0) return 0;
    if (!Number.isFinite(viewportHeightPx) || viewportHeightPx <= 0) return 0;
    return screenRadius * viewportHeightPx;
}

export function blackHoleCinematicTarget(shadowRadiusPx: number): number {
    if (!Number.isFinite(shadowRadiusPx) || shadowRadiusPx <= BH_LENS_MIN_RADIUS_PX) return 0;
    return THREE.MathUtils.smoothstep(shadowRadiusPx, BH_LENS_MIN_RADIUS_PX, BH_LENS_FULL_RADIUS_PX);
}

export class Pipeline {
    composer: EffectComposer;
    bloomPass: UnrealBloomPass;
    cinematicPass: ShaderPass;
    private outputPass: OutputPass;
    private gradePass: ShaderPass;
    lensingStrength: number = 0.0;

    // BOLT: Cached vector instances to avoid per-frame allocations during 60/120fps render loop
    private _tempV: THREE.Vector3 = new THREE.Vector3();
    private _screenPos: THREE.Vector2 = new THREE.Vector2(0.5, 0.5);
    private _shadowSpin = 0;
    private _shadowInclination = Math.PI / 2;
    private _viewportAspect: number = 1.0;
    private _viewportHeight: number = DEFAULT_VIEWPORT_HEIGHT_PX;
    // Resting bloom. updateLensing tightens this while a black hole is in front
    // so the photon ring and disk don't bloom into a soft blob.
    // AESTHETIC: not physics-derived, intentional restrained stellar halo.
    private _bloomStrength = 0.28;
    private _bloomRadius = 0.14;
    private _bloomThreshold = 1.18;

    constructor(renderer: THREE.WebGLRenderer, scene: THREE.Scene, camera: THREE.PerspectiveCamera) {
        this.composer = new EffectComposer(renderer);
        this.composer.setPixelRatio(renderer.getPixelRatio());

        const renderSize = renderer.getSize(new THREE.Vector2());
        const width = renderSize.x > 0 ? renderSize.x : (typeof window !== 'undefined' && window.innerWidth > 0 ? window.innerWidth : 1);
        const height = renderSize.y > 0 ? renderSize.y : (typeof window !== 'undefined' && window.innerHeight > 0 ? window.innerHeight : 1);
        this._viewportAspect = height > 0
            ? width / height
            : (Number.isFinite(camera.aspect) && camera.aspect > 0 ? camera.aspect : 1.0);
        this._viewportHeight = height > 1 ? height : DEFAULT_VIEWPORT_HEIGHT_PX;

        const renderPass = new RenderPass(scene, camera);
        this.composer.addPass(renderPass);

        this.bloomPass = new UnrealBloomPass(
            new THREE.Vector2(width, height),
            this._bloomStrength, this._bloomRadius, this._bloomThreshold
        );
        this.composer.addPass(this.bloomPass);

        this.cinematicPass = new ShaderPass(CinematicPassShader);
        this.cinematicPass.material.name = 'CinematicPassMaterial';
        this.cinematicPass.material.customProgramCacheKey = () => 'cinematic_pass_material';
        // Kerr D-shadow inputs (cinematic.frag.glsl). Declared here so the
        // shared CinematicPassShader stays the plain lens; all 1 = circle.
        this.cinematicPass.uniforms.uShadowProfile = { value: new Float32Array(BH_SHADOW_PROFILE_SAMPLES).fill(1) };
        this.cinematicPass.uniforms.uShadowAxis = { value: new THREE.Vector2(1, 0) };
        this.composer.addPass(this.cinematicPass);

        this.outputPass = new OutputPass();
        this.composer.addPass(this.outputPass);

        // Lens/shockwave remain in linear light. Only grain/vignette run after ACES.
        this.gradePass = new ShaderPass({
            uniforms: { tDiffuse: { value: null }, time: { value: 0 } },
            vertexShader: CinematicPassShader.vertexShader,
            fragmentShader: gradeFragmentShader,
        });
        this.gradePass.material.name = 'DisplayGradeMaterial';
        this.gradePass.material.toneMapped = false;
        this.gradePass.material.customProgramCacheKey = () => 'display_grade_material_v1';
        this.composer.addPass(this.gradePass);
    }

    public updateLensing(selectedStar: any, camera: THREE.PerspectiveCamera, delta: number, isPaused: boolean = false) {
        camera.updateMatrixWorld();
        this._screenPos.set(0.5, 0.5);
        let screenRadius = 0.0;
        const viewportHeight = Number.isFinite(this._viewportHeight) && this._viewportHeight > 0
            ? this._viewportHeight
            : (this.bloomPass?.resolution?.y > 0 ? this.bloomPass.resolution.y : DEFAULT_VIEWPORT_HEIGHT_PX);

        let inFront = false;
        if (selectedStar && selectedStar.phase === PHASES.REMNANT && selectedStar.mass >= STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_BLACK_HOLE) {
            // View space first: the camera looks down -Z, so in-front points have
            // viewZ < 0. project() alone (`ndc.z <= 1`) still left lensingStrength
            // at 1 when the remnant was behind the camera (radius happened to be 0,
            // but chromatic and any later radius leak stayed live).
            this._tempV.copy(selectedStar.position);
            this._tempV.applyMatrix4(camera.matrixWorldInverse);
            const viewZ = this._tempV.z;
            this._tempV.applyMatrix4(camera.projectionMatrix);
            inFront = blackHoleInFrontOfCamera(viewZ, this._tempV.z);

            if (inFront) {
                this._screenPos.x = (this._tempV.x + 1.0) * 0.5;
                this._screenPos.y = (this._tempV.y + 1.0) * 0.5;

                const dist = Math.max(0.05, camera.position.distanceTo(selectedStar.position));
                // b_c in the hero group's local space, times that group's expansion
                // scale, so the post ring tracks the scaled 3D shadow.
                const groupScale = selectedStar.scale && Number.isFinite(selectedStar.scale.x)
                    ? selectedStar.scale.x
                    : 1;
                screenRadius = blackHoleScreenRadius(selectedStar.mass, groupScale, dist, camera.fov);
            }
        }

        const shadowRadiusPx = inFront ? blackHoleShadowRadiusPx(screenRadius, viewportHeight) : 0;
        let focus = 0;
        if (!inFront) {
            // Snap. A lerp would leave a frame of warp after the camera turns away.
            this.lensingStrength = 0;
            screenRadius = 0;
            this._screenPos.set(0.5, 0.5);
        } else {
            const targetLensing = blackHoleCinematicTarget(shadowRadiusPx);
            this.lensingStrength = THREE.MathUtils.damp(this.lensingStrength, targetLensing, 8.0, delta);
            if (targetLensing <= 0 && this.lensingStrength < 0.001) {
                this.lensingStrength = 0;
                screenRadius = 0;
            }
            focus = screenRadius <= 0 ? 0 : targetLensing;
        }
        
        const shockwaveUniform = this.cinematicPass.uniforms.uShockwave;
        if (shockwaveUniform) {
            const simDelta = isPaused ? 0 : Math.max(0, Number.isFinite(delta) ? delta : 0);
            if (simDelta > 0) {
                const currentW = Number.isFinite(shockwaveUniform.value) ? shockwaveUniform.value : 0;
                if (selectedStar && selectedStar.isSupernovaFlashing) {
                    shockwaveUniform.value = (currentW + simDelta * 1.5) % 1.0;
                } else if (currentW > 0) {
                    // Finish expanding outward so (1.0 - uShockwave) decays amplitude to 0
                    // instead of lerping backward toward screen center.
                    const nextW = currentW + simDelta * 1.5;
                    shockwaveUniform.value = nextW >= 1.0 ? 0.0 : nextW;
                }
            }
        }

        if (this.cinematicPass.uniforms.uLensingStrength) {
            this.cinematicPass.uniforms.uLensingStrength.value = this.lensingStrength;
        }
        if (this.cinematicPass.uniforms.uBlackHoleScreenPos) {
            this.cinematicPass.uniforms.uBlackHoleScreenPos.value.copy(this._screenPos);
        }
        if (this.cinematicPass.uniforms.uBlackHoleRadius) {
            this.cinematicPass.uniforms.uBlackHoleRadius.value = screenRadius;
        }
        if (this.cinematicPass.uniforms.uAspectRatio) {
            this.cinematicPass.uniforms.uAspectRatio.value =
                Number.isFinite(camera.aspect) && camera.aspect > 0
                    ? camera.aspect
                    : this._viewportAspect;
        }
        if (inFront && screenRadius > 0) this.updateShadowShape(selectedStar, camera);

        // Bloom tightens only while the shadow is large enough to read. A wide
        // speck keeps the resting bloom so the field is not regraded, and the
        // warp itself scales with b_c² so it is already negligible at that size.
        const k = this.lensingStrength * focus;
        // Tight halo on the hottest clumps only. A wide bloom washes the disk plane.
        this.bloomPass.threshold = THREE.MathUtils.lerp(this._bloomThreshold, 1.45, k);
        this.bloomPass.strength = THREE.MathUtils.lerp(this._bloomStrength, 0.12, k);
        this.bloomPass.radius = THREE.MathUtils.lerp(this._bloomRadius, 0.05, k);
    }

    public render(appTime: number, _delta: number): void {
        if (this.cinematicPass.uniforms.time) this.cinematicPass.uniforms.time.value = appTime;
        this.gradePass.uniforms.time.value = appTime;
        this.composer.render();
    }

    setSize(width: number, height: number) {
        if (width > 0 && height > 0) {
            this._viewportAspect = width / height;
            this._viewportHeight = height;
        }
        this.composer.setSize(width, height);
        this.bloomPass.resolution.set(width, height);
    }

    /**
     * Kerr D-shadow for the focused hole. Spin is the disk material's uSpin
     * (RemnantPhase preset); the spin axis is the disk normal. The disk orbits
     * about -normal (shader tangent (-sin, 0, cos)), so the approaching limb
     * lies along normal × toCamera. A star without a disk mesh keeps the circle.
     */
    private updateShadowShape(selectedStar: any, camera: THREE.PerspectiveCamera): void {
        const profile = this.cinematicPass.uniforms.uShadowProfile?.value as Float32Array | undefined;
        const axisUniform = this.cinematicPass.uniforms.uShadowAxis?.value as THREE.Vector2 | undefined;
        if (!profile || !axisUniform) return;
        const disk = typeof selectedStar?.getObjectByName === 'function'
            ? selectedStar.getObjectByName('bhDisk') as THREE.Mesh | undefined
            : undefined;
        const spinValue = (disk?.material as THREE.ShaderMaterial | undefined)?.uniforms?.uSpin?.value;
        const spin = typeof spinValue === 'number' && Number.isFinite(spinValue) ? spinValue : 0;
        if (!disk || spin <= 0) {
            if (this._shadowSpin !== 0) profile.fill(1);
            this._shadowSpin = 0;
            return;
        }
        disk.updateWorldMatrix(true, false);
        const normal = _shadowNormal.set(0, 1, 0).applyQuaternion(disk.getWorldQuaternion(_shadowQuat)).normalize();
        const center = disk.getWorldPosition(_shadowA);
        const toCamera = _shadowView.copy(camera.position).sub(center);
        if (toCamera.lengthSq() < 1e-12) return;
        toCamera.normalize();
        const inclination = Math.acos(Math.min(1, Math.abs(normal.dot(toCamera))));
        if (Math.abs(spin - this._shadowSpin) > 1e-4 || Math.abs(inclination - this._shadowInclination) > 0.01) {
            kerrShadowProfile(spin, inclination, profile);
            this._shadowSpin = spin;
            this._shadowInclination = inclination;
        }
        // Screen direction of the approaching limb, aspect-corrected like the shader's delta.
        const approach = _shadowAxisWorld.crossVectors(normal, toCamera);
        if (approach.lengthSq() < 1e-8) return; // face-on: the outline is round anyway
        const step = Math.max(1e-4, 0.01 * camera.position.distanceTo(center));
        const tip = _shadowB.copy(center).addScaledVector(approach.normalize(), step);
        center.project(camera);
        tip.project(camera);
        const aspect = this.cinematicPass.uniforms.uAspectRatio?.value || 1;
        axisUniform.set((tip.x - center.x) * aspect, tip.y - center.y);
        if (axisUniform.lengthSq() > 1e-12) axisUniform.normalize();
        else axisUniform.set(1, 0);
    }

    setBloomStrength(strength: number) {
        this._bloomStrength = strength;
        this.bloomPass.strength = strength;
    }

    dispose() {
        this.bloomPass.dispose();
        if (this.cinematicPass.material) {
            this.cinematicPass.material.dispose();
        }
        this.cinematicPass.dispose();
        this.outputPass.dispose();
        this.gradePass.dispose();
        this.composer.dispose();
    }
}
