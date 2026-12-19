import * as THREE from 'three';
import { resolveIncludes } from '../../utils/shaderLoader';

import nebulaFrag from '../../shaders/nebula.frag.glsl?raw';
import starSurfaceFrag from '../../shaders/starSurface.frag.glsl?raw';
import displacementVert from '../../shaders/displacement.vert.glsl?raw';
import subDisplacementVert from '../../shaders/subDisplacement.vert.glsl?raw';
import lifeGlowVert from '../../shaders/lifeGlow.vert.glsl?raw';
import lifeGlowFrag from '../../shaders/lifeGlow.frag.glsl?raw';
import basicVert from '../../shaders/basic.vert.glsl?raw';
import particleVert from '../../shaders/particle.vert.glsl?raw';
import particleFrag from '../../shaders/particle.frag.glsl?raw';
import ejectaVert from '../../shaders/ejecta.vert.glsl?raw';
import ejectaFrag from '../../shaders/ejecta.frag.glsl?raw';
import cinematicVert from '../../shaders/cinematic.vert.glsl?raw';
import cinematicFrag from '../../shaders/cinematic.frag.glsl?raw';

export const starVertexShader = resolveIncludes(lifeGlowVert);
export const starFragmentShader = resolveIncludes(lifeGlowFrag);

export const nebulaFS = resolveIncludes(nebulaFrag);
export const starSurfaceFS = resolveIncludes(starSurfaceFrag);
export const displacementVS = resolveIncludes(displacementVert);
export const subtleDisplacementVS = resolveIncludes(subDisplacementVert);
export const basicVS = resolveIncludes(basicVert);
export const particleVS = resolveIncludes(particleVert);
export const particleFS = resolveIncludes(particleFrag);
export const ejectaVS = resolveIncludes(ejectaVert);
export const ejectaFS = resolveIncludes(ejectaFrag);

export const glowVS = /* glsl */`
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec3 vLocalPos;
void main() {
    vLocalPos = position;
    vNormal = normalize(normalMatrix * normal);
    vec4 mv = modelViewMatrix * vec4(position, 1.0);
    vViewDir = normalize(-mv.xyz);
    gl_Position = projectionMatrix * mv;
}
`;

export const glowFS = resolveIncludes(/* glsl */`
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform float uTime;
uniform float uRotationRate;
uniform float uLowDetail;
uniform vec3 uColor;
uniform vec3 uHotColor;
uniform float uOpacity;
uniform float uSurfaceRatio;
varying vec3 vNormal;
varying vec3 vViewDir;
varying vec3 vLocalPos;

#include <noise>

void main() {
    float mu = clamp(abs(dot(normalize(vNormal), normalize(vViewDir))), 0.0, 1.0);
    // Projected height above the photosphere, normalized to the shell's outer edge.
    float projectedRadius = sqrt(max(0.0, 1.0 - mu * mu));
    float height = clamp((projectedRadius - uSurfaceRatio) / (1.0 - uSurfaceRatio), 0.0, 1.0);

    float streamerAmount = 1.0 - clamp(uLowDetail, 0.0, 1.0);
    float streamers = 0.61;
    float breath = 1.0;

    if (streamerAmount > 0.001) {
        // Coronal helmet-streamer radial structure (K-corona magnetic anisotropy) co-rotating at surface rate
        vec3 dir = normalize(vLocalPos);
        float rotAngle = uTime * uRotationRate;
        float rc = cos(rotAngle);
        float rs = sin(rotAngle);
        vec3 rotDir = vec3(dir.x * rc + dir.z * rs, dir.y, -dir.x * rs + dir.z * rc);
        float theta = length(rotDir.xz) > 1e-5 ? atan(rotDir.z, rotDir.x) : 0.0;
        float phi = asin(clamp(rotDir.y, -1.0, 1.0));

        float wobble = (noise_3d(rotDir * 3.5 + vec3(0.0, uTime * 0.12, uTime * 0.05)) - 0.5) * 1.4;
        float fineWobble = (noise_3d(rotDir * 7.5 - vec3(uTime * 0.07, 0.0, uTime * 0.11)) - 0.5) * 0.6;
        float wave = 0.5 + 0.5 * sin(theta * 8.0 + cos(phi * 4.0) * 2.0 + wobble + fineWobble);
        float fullStreamers = 0.54 + 0.46 * (wave * wave);
        fullStreamers *= 0.85 + 0.15 * cos(phi * 6.0 + wobble * 0.7);
        fullStreamers *= 0.82 + 0.36 * noise_3d(rotDir * 2.2 + vec3(3.1, uTime * 0.06, -1.7));

        streamers = mix(0.61, fullStreamers, streamerAmount);
        breath = 1.0 + 0.10 * streamerAmount * sin(uTime * 0.75 + phi * 1.5);
    }

    // AESTHETIC: not physics-derived, intentional optically thin profile, fading to zero.
    float glow = exp(-height * (9.0 - 3.0 * streamers)) * (1.0 - smoothstep(0.55, 1.0, height));
    // Optically thin continuum cue sampled from the stellar palette, not a coronal blackbody.
    vec3 col = mix(uColor, uHotColor, 0.75);
    gl_FragColor = vec4(col * 0.95, glow * streamers * breath * uOpacity * 0.065);
}
`);



export const CinematicPassShader = {
  uniforms: {
    tDiffuse: { value: null },
    time: { value: 0 },
    uBlackHoleScreenPos: { value: new THREE.Vector2(0.5, 0.5) },
    uBlackHoleRadius: { value: 0.0 },
    uLensingStrength: { value: 0.0 },
    uAspectRatio: { value: 1.0 },
    uShockwave: { value: 0.0 }
  },
  vertexShader: resolveIncludes(cinematicVert),
  fragmentShader: resolveIncludes(cinematicFrag)
};
