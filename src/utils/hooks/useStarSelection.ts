import { useState, useRef, useCallback } from 'react';
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { Engine } from '../../core/engine';
import { HeroStarSystem } from '../../rendering/systems/HeroStarSystem';
import { PHASES, PHASE_NAMES, STELLAR_CONSTANTS } from '../../core/constants';

/** Computes a radius-safe camera focus distance for non-black-hole stars. */
export function computeStarFocusDistance(star: HeroStarSystem): number {
    const radius = star.phase === PHASES.RED_GIANT
        ? Math.max(star.baseRadius || 0.8, (star.currentRadius ?? 1) * STELLAR_CONSTANTS.VISUALS.WORLD_UNITS_PER_R_SUN)
        : Math.max(0.4, star.baseRadius || 0.8);
    return Math.max(4.0, Math.min(800, radius * 7.5));
}

/** Default elevated framing offset so orbital rings read clearly as ellipses. */
export function computeDefaultStarCameraOffset(
    star: HeroStarSystem,
    camera: THREE.PerspectiveCamera
): THREE.Vector3 {
    const bhOffset = star.blackHoleFocusOffset(camera);
    if (bhOffset) return bhOffset;
    return new THREE.Vector3(0, 0.34, 0.94).normalize().multiplyScalar(computeStarFocusDistance(star));
}

/** Snaps camera and OrbitControls cleanly to a target without residual damping drift. */
export function snapCameraToTarget(
    camera: THREE.PerspectiveCamera,
    controls: OrbitControls,
    targetPos: THREE.Vector3,
    offset: THREE.Vector3
): void {
    const prevDamping = controls.enableDamping;
    controls.enableDamping = false;
    controls.target.copy(targetPos);
    camera.position.copy(targetPos).add(offset);
    camera.lookAt(targetPos);
    controls.update();
    camera.updateMatrixWorld();
    controls.enableDamping = prevDamping;
}

interface UseStarSelectionProps {
    engineRef: React.MutableRefObject<Engine | null>;
    controlsRef: React.MutableRefObject<OrbitControls | null>;
}

export function useStarSelection({ engineRef, controlsRef }: UseStarSelectionProps) {
    const [selectedStar, setSelectedStarState] = useState<HeroStarSystem | null>(null);
    const selectedStarRef = useRef<HeroStarSystem | null>(null);
    const isScrubbingRef = useRef(false);

    const setSelectedStar = useCallback((s: HeroStarSystem | null) => {
        selectedStarRef.current = s;
        setSelectedStarState(s);
    }, []);

    const centerOnStar = useCallback(() => {
        const engine = engineRef.current;
        const controls = controlsRef.current;
        const targetStar = selectedStarRef.current ?? engine?.heroStars[0] ?? null;
        if (targetStar && controls && engine) {
            const targetPos = targetStar.position.clone();
            const bhOffset = targetStar.blackHoleFocusOffset(engine.camera);
            const diff = engine.camera.position.clone().sub(controls.target);
            const fallbackDir = new THREE.Vector3(0, 0, 40);
            const focusDist = computeStarFocusDistance(targetStar);
            const camOffset = bhOffset
                ? bhOffset
                : (diff.lengthSq() > 1e-6 ? diff : fallbackDir).normalize().multiplyScalar(focusDist);
            snapCameraToTarget(engine.camera, controls, targetPos, camOffset);
        }
    }, [engineRef, controlsRef]);

    const resetCamera = useCallback(() => {
        const engine = engineRef.current;
        const controls = controlsRef.current;
        const targetStar = selectedStarRef.current ?? engine?.heroStars[0] ?? null;
        if (targetStar && engine && controls) {
            const offset = computeDefaultStarCameraOffset(targetStar, engine.camera);
            snapCameraToTarget(engine.camera, controls, targetStar.position.clone(), offset);
            controls.saveState();
            return;
        }
        controls?.reset();
    }, [engineRef, controlsRef]);

    const handleScrub = useCallback((e: React.PointerEvent) => {
        if (!selectedStarRef.current || !isScrubbingRef.current) return;
        const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
        const x = Math.max(0, Math.min(e.clientX - rect.left, rect.width));
        const percentage = x / rect.width;
        const maxT = STELLAR_CONSTANTS.PHASE_BOUNDARIES.LIFECYCLE_MAX;
        selectedStarRef.current.t = percentage * maxT;
        const perc = Math.round(percentage * 100);
        e.currentTarget.setAttribute('aria-valuenow', perc.toString());
        e.currentTarget.setAttribute('aria-valuetext', `${perc}% of Stellar Lifecycle (${PHASE_NAMES[selectedStarRef.current.phase]})`);
    }, []);

    const onScrubStart = useCallback((e: React.PointerEvent) => {
        try {
            (e.currentTarget as HTMLDivElement).setPointerCapture(e.pointerId);
        } catch {
            // Ignore pointer capture errors
        }
        isScrubbingRef.current = true;
        handleScrub(e);
    }, [handleScrub]);

    const onScrubMove = useCallback((e: React.PointerEvent) => {
        if (isScrubbingRef.current) handleScrub(e);
    }, [handleScrub]);

    const onScrubEnd = useCallback(() => {
        isScrubbingRef.current = false;
        if (selectedStarRef.current && engineRef.current) {
            const cosmicAge = engineRef.current.cosmicAge ?? 5.0;
            const effG = Math.max(0.01, engineRef.current.physicsConstants?.G ?? 1.0);
            selectedStarRef.current.syncBirthAge(cosmicAge, effG);
        }
    }, [engineRef]);

    return {
        selectedStar,
        setSelectedStar,
        selectedStarRef,
        isScrubbingRef,
        centerOnStar,
        resetCamera,
        onScrubStart,
        onScrubMove,
        onScrubEnd
    };
}
