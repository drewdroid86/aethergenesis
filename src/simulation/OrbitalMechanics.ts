export interface Vector3 {
    x: number;
    y: number;
    z: number;
}

export interface OrbitalBody {
    id: string;
    catalogId?: string;
    type: 'star' | 'planet' | 'comet' | 'asteroid';
    mass_solar: number;
    radius_km: number;
    position_au: Vector3;
    velocity_au_yr: Vector3;
    color?: string;
    texture?: string;
    // For comets
    comaActive?: boolean;
    tailActive?: boolean;
}

export interface KeplerianElements {
    semiMajorAxis_au: number;
    eccentricity: number;
    inclination_deg: number;
    longitudeOfAscendingNode_deg: number;
    argumentOfPeriapsis_deg: number;
    meanAnomaly_deg: number;
}

/**
 * Solves Kepler's Equation M = E - e*sin(E) for Eccentric Anomaly (E)
 * using the Newton-Raphson method.
 * @param M Mean Anomaly in radians
 * @param e Eccentricity
 * @param tolerance Max error tolerance
 * @param maxIter Maximum iterations
 * @returns Eccentric Anomaly (E) in radians
 */
export function solveKepler(M: number, e: number, tolerance: number = 1e-6, maxIter: number = 30): number {
    if (!Number.isFinite(M) || !Number.isFinite(e) || !Number.isFinite(tolerance) || tolerance <= 0) return NaN;
    const ecc = Math.max(0, Math.min(0.9999, e));
    // Normalize M to [-PI, PI] so large accumulated anomalies converge
    // instead of silently exiting at maxIter with a stale estimate.
    let Mn = M % (2.0 * Math.PI);
    if (Mn > Math.PI) Mn -= 2.0 * Math.PI;
    if (Mn < -Math.PI) Mn += 2.0 * Math.PI;
    // Initial guess for E (match Mn sign so Newton-Raphson stays on the monotone side of E = 0)
    let E = ecc < 0.8 ? Mn : (Mn < 0 ? -Math.PI : Math.PI);
    let F = E - ecc * Math.sin(E) - Mn;
    let i = 0;

    while (Math.abs(F) > tolerance && i < maxIter) {
        const denom = 1.0 - ecc * Math.cos(E);
        if (Math.abs(denom) < 1e-12) break;
        E = E - F / denom;
        F = E - ecc * Math.sin(E) - Mn;
        i++;
    }

    return E;
}

/**
 * Solves Hyperbolic Kepler's Equation M = e*sinh(H) - H for Hyperbolic Anomaly (H)
 * using the Newton-Raphson method.
 * @param M Hyperbolic Mean Anomaly in radians
 * @param e Eccentricity (e > 1)
 * @param tolerance Max error tolerance
 * @param maxIter Maximum iterations
 * @returns Hyperbolic Anomaly (H) in radians
 */
export function solveHyperbolicKepler(M: number, e: number, tolerance: number = 1e-6, maxIter: number = 30): number {
    if (!Number.isFinite(M) || !Number.isFinite(e) || e <= 1 || !Number.isFinite(tolerance) || tolerance <= 0) return NaN;
    let H = Math.asinh(M / e);
    let F = e * Math.sinh(H) - H - M;
    let i = 0;

    while (Math.abs(F) > tolerance && i < maxIter) {
        const denom = e * Math.cosh(H) - 1.0;
        if (Math.abs(denom) < 1e-12) break;
        H = H - F / denom;
        F = e * Math.sinh(H) - H - M;
        i++;
    }

    return H;
}

const NAN_CARTESIAN: { position: Vector3; velocity: Vector3 } = {
    position: { x: NaN, y: NaN, z: NaN },
    velocity: { x: NaN, y: NaN, z: NaN },
};

/**
 * Converts Keplerian orbital elements to Cartesian state vectors (position and velocity).
 * Supports both elliptical (0 <= e < 1, a > 0) and hyperbolic (e > 1, a < 0) trajectories.
 * @param elements Keplerian elements (angles in degrees, distance in AU)
 * @param centralMass_solar Mass of the central body in solar masses
 * @returns Object containing position (AU) and velocity (AU/yr) vectors
 */
export function keplerianToCartesian(elements: KeplerianElements, centralMass_solar: number): { position: Vector3, velocity: Vector3 } {
    const a = elements.semiMajorAxis_au;
    const rawE = elements.eccentricity;
    if (
        !Number.isFinite(a) || a === 0 ||
        !Number.isFinite(rawE) || rawE < 0 ||
        !Number.isFinite(centralMass_solar) || centralMass_solar <= 0 ||
        !Number.isFinite(elements.inclination_deg) ||
        !Number.isFinite(elements.longitudeOfAscendingNode_deg) ||
        !Number.isFinite(elements.argumentOfPeriapsis_deg) ||
        !Number.isFinite(elements.meanAnomaly_deg)
    ) {
        return {
            position: { ...NAN_CARTESIAN.position },
            velocity: { ...NAN_CARTESIAN.velocity },
        };
    }

    const i = elements.inclination_deg * (Math.PI / 180.0);
    const Omega = elements.longitudeOfAscendingNode_deg * (Math.PI / 180.0);
    const omega = elements.argumentOfPeriapsis_deg * (Math.PI / 180.0);
    const M = elements.meanAnomaly_deg * (Math.PI / 180.0);

    // Standard gravitational parameter in AU^3 / yr^2
    // G = 4 * pi^2 (approx 39.478)
    const mu = 4.0 * Math.PI * Math.PI * centralMass_solar;

    const isHyperbolic = rawE > 1.0 || (rawE >= 0.9999 && a < 0);
    let r: number;
    let nu: number;
    let p: number;
    let e: number;

    if (isHyperbolic) {
        e = Math.max(1.0001, rawE);
        const absA = Math.abs(a);
        const H = solveHyperbolicKepler(M, e);
        nu = 2.0 * Math.atan2(
            Math.sqrt(e + 1.0) * Math.sinh(H / 2.0),
            Math.sqrt(e - 1.0) * Math.cosh(H / 2.0)
        );
        r = absA * (e * Math.cosh(H) - 1.0);
        p = absA * (e * e - 1.0);
    } else {
        if (a <= 0) {
            return {
                position: { ...NAN_CARTESIAN.position },
                velocity: { ...NAN_CARTESIAN.velocity },
            };
        }
        e = Math.max(0, Math.min(0.9999, rawE));
        // 1. Solve Kepler's equation for Eccentric Anomaly E
        const E = solveKepler(M, e);
        // 2. Compute True Anomaly nu using stable atan2
        nu = 2.0 * Math.atan2(Math.sqrt(1.0 + e) * Math.sin(E / 2.0), Math.sqrt(1.0 - e) * Math.cos(E / 2.0));
        // 3. Distance to central body
        r = a * (1.0 - e * Math.cos(E));
        // Semi-latus rectum
        p = a * (1.0 - e * e);
    }

    // 4. Position and velocity in orbital plane (P, Q, W)
    // P points towards periapsis, Q is orthogonal in orbital plane
    const p_x = r * Math.cos(nu);
    const p_y = r * Math.sin(nu);

    const vScale = Math.sqrt(mu / p);
    const v_x = vScale * -Math.sin(nu);
    const v_y = vScale * (e + Math.cos(nu));

    // 5. Transform to 3D space (Euler rotations)
    // Rotation matrices: Rz(-Omega) * Rx(-i) * Rz(-omega)
    
    const cosOmega = Math.cos(Omega);
    const sinOmega = Math.sin(Omega);
    const cosomega = Math.cos(omega);
    const sinomega = Math.sin(omega);
    const cosi = Math.cos(i);
    const sini = Math.sin(i);

    // Transformation matrix components
    const Px = cosOmega * cosomega - sinOmega * sinomega * cosi;
    const Py = sinOmega * cosomega + cosOmega * sinomega * cosi;
    const Pz = sinomega * sini;

    const Qx = -cosOmega * sinomega - sinOmega * cosomega * cosi;
    const Qy = -sinOmega * sinomega + cosOmega * cosomega * cosi;
    const Qz = cosomega * sini;

    return {
        position: {
            x: Px * p_x + Qx * p_y,
            y: Py * p_x + Qy * p_y,
            z: Pz * p_x + Qz * p_y
        },
        velocity: {
            x: Px * v_x + Qx * v_y,
            y: Py * v_x + Qy * v_y,
            z: Pz * v_x + Qz * v_y
        }
    };
}

/**
 * Minimal structural view of a procedurally generated planet orbit, as produced
 * by PlanetarySystem.proceduralOrbits. Kept structural (not imported) so this
 * pure module stays free of rendering dependencies.
 */
export interface GeneratedPlanetOrbit {
    semiMajorAxis_au: number;
    phaseOffset: number;
    type: number;
}

/**
 * Rebuilds n-body worker bodies from a star's generated planets, with
 * velocities computed under the given central mass. Whenever the central mass
 * changes, bodies MUST be rebuilt through here (or equivalent) — keeping old
 * velocities under a new mass leaves every orbit at the wrong energy
 * (stale-velocity bug). Callers must pass the phase-aware currentMass
 * (post-mass-loss), not the birth mass.
 * @param orbits Generated planet orbits to convert
 * @param centralMass_solar Mass of the central body in solar masses
 * @returns Worker-ready bodies with circular-orbit state vectors
 */
export function buildWorkerBodiesFromOrbits(orbits: GeneratedPlanetOrbit[], centralMass_solar: number): OrbitalBody[] {
    return orbits.map((orbit, i) => {
        const cartesian = keplerianToCartesian({
            semiMajorAxis_au: orbit.semiMajorAxis_au,
            eccentricity: 0,
            inclination_deg: 0,
            longitudeOfAscendingNode_deg: 0,
            argumentOfPeriapsis_deg: 0,
            meanAnomaly_deg: (orbit.phaseOffset * 180 / Math.PI) % 360
        }, centralMass_solar);
        const isGasGiant = orbit.type === 1;
        return {
            id: `preset_body_${i}`,
            type: 'planet' as const,
            mass_solar: isGasGiant ? 0.00095 : 0.000003,
            radius_km: isGasGiant ? 71492 : 6371,
            position_au: cartesian.position,
            velocity_au_yr: cartesian.velocity
        };
    });
}

/**
 * Computes Habitable Zone boundaries based on Kopparapu et al. 2013 (simplified).
 * @param luminositySolar Luminosity of the star in solar units
 * @returns Inner and Outer boundaries in AU
 */
export function computeHabitableZone(luminositySolar: number): { innerAU: number, outerAU: number } {
    if (luminositySolar <= 0) return { innerAU: 0, outerAU: 0 };
    return {
        innerAU: Math.sqrt(luminositySolar / 1.1),
        outerAU: Math.sqrt(luminositySolar / 0.53)
    };
}

/**
 * Checks comet activity thresholds based on solar distance.
 * @param distanceAU Distance to the star in AU
 * @returns Coma and Tail activity status
 */
export function computeCometActivity(distanceAU: number): { comaActive: boolean, tailActive: boolean } {
    return {
        comaActive: distanceAU < 3.0,
        tailActive: distanceAU < 2.5
    };
}
