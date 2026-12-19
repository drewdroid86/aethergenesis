#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform float uTime;
uniform vec3 uColor;
uniform vec3 uHotColor;
uniform vec3 uCoolColor;
uniform vec3 uLimbDarkening;
uniform float uTemperatureK;
uniform float uTurbulence;
uniform float uGranuleScale;
uniform mat3 uRotationMatrix;
uniform float uOpacity;
uniform float uLowDetail;

varying vec3 vLocalPosition;
varying vec3 vWorldPosition;
varying vec3 vNormal;
varying vec3 vViewDir;

#include <noise>

// 3D Worley F2-F1 cellular granulation reusing hash(): 0 along intergranular lanes, positive in cell interiors.
float worleyGranulation(vec3 x) {
    vec3 i = floor(x);
    vec3 f = fract(x);
    float d1 = 8.0;
    float d2 = 8.0;
    for (int z = -1; z <= 1; z++) {
        for (int y = -1; y <= 1; y++) {
            for (int w = -1; w <= 1; w++) {
                vec3 neighbor = vec3(float(w), float(y), float(z));
                vec3 cell = i + neighbor;
                vec3 jitter = vec3(
                    hash(cell),
                    hash(cell + vec3(37.0, 17.0, 29.0)),
                    hash(cell + vec3(11.0, 53.0, 41.0))
                );
                vec3 diff = neighbor + (0.14 + 0.72 * jitter) - f;
                float d = dot(diff, diff);
                if (d < d1) {
                    d2 = d1;
                    d1 = d;
                } else if (d < d2) {
                    d2 = d;
                }
            }
        }
    }
    return sqrt(d2) - sqrt(d1);
}

void main() {
    // Rotate the 3D noise domain on the sphere; keep ~15% +Y drift as slow convective evolution.
    vec3 rotPos = uRotationMatrix * vLocalPosition;
    vec3 convectDrift = vec3(0.0, uTime * 0.042, 0.0);
    vec3 p = rotPos * 5.0 * uTurbulence;

    // Convective-envelope dynamo gating: cool stars sustain spots/faculae; radiative envelopes (>~7000K) fade smooth.
    float magneticActivity = 1.0 - smoothstep(6200.0, 7800.0, uTemperatureK);

    float n1, n2, cellContrast;
    if (uLowDetail > 0.5) {
        // Honest lowDetail: normalize 3-octave fbm_3 (max 0.875) to 5-octave fbm (max 0.96875) and derive contrast from existing noise.
        n1 = fbm_3(p + convectDrift) * 1.10714;
        n2 = fbm_3(p * 2.2 - vec3(uTime * 0.068)) * 1.10714;
        cellContrast = smoothstep(0.18, 0.62, n2);
    } else {
        vec3 shift = vec3(
            fbm(p + convectDrift),
            fbm(p + vec3(1.7, 0.0, uTime * 0.042)),
            fbm(p + vec3(0.0, 3.1, uTime * 0.042))
        );
        vec3 warpedP = p + shift * 1.35;
        n1 = fbm(warpedP);
        n2 = fbm(warpedP * 2.4 - vec3(uTime * 0.068));

        // Bénard cellular convection granules: bright upwelling domes and turbulent dark intergranular lanes.
        float cellFreq = 15.0 / max(uGranuleScale, 0.25);
        vec3 cellPos = rotPos * cellFreq + vec3(0.0, uTime * 0.042 * (cellFreq / 5.0), 0.0) + (shift - 0.484) * 2.2;
        float cellEdge = worleyGranulation(cellPos);
        float cellBody = smoothstep(0.0, 0.30, cellEdge + (n2 - 0.484) * 0.08);
        float cellCore = smoothstep(0.14, 0.56, cellEdge);
        // Radiative envelopes (>~7000 K) lack deep dark convective lanes; preserve luminous fine mottling.
        float laneFloor = mix(0.06, 0.48, 1.0 - magneticActivity);
        cellContrast = mix(laneFloor, 1.0, cellBody * (0.58 + 0.42 * cellCore));
    }

    float noiseVal = n1 * 0.44 + n2 * 0.26 + cellContrast * 0.30;

    // Eddington viewing angle cosine mu = cos(theta)
    float mu = clamp(dot(normalize(vNormal), normalize(vViewDir)), 0.0, 1.0);

    // Solar sunspots: dark cool umbra core + filamentary penumbra surround (spec-compliant smoothstep)
    float sunspotUmbra = (1.0 - smoothstep(0.18, 0.225, n1)) * magneticActivity;
    float sunspotMask = (1.0 - smoothstep(0.22, 0.29, n1 + (n2 - 0.5) * 0.06)) * magneticActivity;

    // Bright magnetic faculae / plage networks ringing active regions (stronger near the limb)
    float faculaeBand = smoothstep(0.27, 0.34, n1) * (1.0 - smoothstep(0.34, 0.46, n1));
    float faculaeBoost = faculaeBand * smoothstep(0.42, 0.68, n2) * (0.45 + 0.85 * (1.0 - mu)) * magneticActivity;

    // Temperature-sampled convection palette: no fixed warm-white tint on hot stars.
    // AESTHETIC: not physics-derived, intentional HDR contrast for controlled bloom.
    vec3 hotCoreColor = uHotColor * 1.18;
    vec3 coolLaneColor = uCoolColor * 0.22;
    vec3 baseCol = mix(coolLaneColor, hotCoreColor, smoothstep(0.20, 0.82, noiseVal));

    // Add bright magnetic faculae filaments
    baseCol += uHotColor * faculaeBoost * 0.35;

    // Apply sunspot penumbra and deep umbra darkening
    vec3 penumbraCol = uCoolColor * 0.22;
    vec3 umbraCol = uCoolColor * 0.045;
    vec3 finalColor = mix(baseCol, penumbraCol, sunspotMask * 0.78);
    finalColor = mix(finalColor, umbraCol, sunspotUmbra * 0.92);

    // Cooler stars redden more at the limb; hot stars retain their blue-white identity.
    // Linear limb darkening stays finite at grazing angles instead of a black outline.
    finalColor *= vec3(1.0) - uLimbDarkening * (1.0 - mu);

    // Subtle chromospheric spicule emission ring at extreme grazing limb
    float spiculeRim = pow(max(1e-5, 1.0 - mu), 4.5) * (0.6 + 0.4 * n2);
    finalColor += uColor * spiculeRim * 0.10;

    gl_FragColor = vec4(finalColor, uOpacity);
}

