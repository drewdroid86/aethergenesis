/**
 * StellarPhysics.ts — Authoritative Physics Engine for AetherGenesis
 *
 * Pure TypeScript math. Zero Three.js imports. Zero rendering imports.
 * Every equation is cited to peer-reviewed literature.
 *
 * This module is the single source of truth for all stellar state.
 * All rendering uniforms must trace back to a StellarState field
 * computed here. No physical quantity may be invented in a rendering file.
 *
 * @module StellarPhysics
 */

import { STELLAR_CONSTANTS } from '../core/constants';

// ─── Types ────────────────────────────────────────────────────────────────────

export type StellarPhase =
  | 'nebula'
  | 'protostar'
  | 'main_sequence'
  | 'red_giant'
  | 'supernova'
  | 'remnant';

export type SpectralClass = 'O' | 'B' | 'A' | 'F' | 'G' | 'K' | 'M';

export type RemnantType = 'white_dwarf' | 'neutron_star' | 'black_hole';

export interface StellarState {
  id: string;
  initialMass_solar: number;
  metallicity_Z: number;
  age_yr: number;
  mass_solar: number;
  luminosity_solar: number;
  radius_solar: number;
  temperature_K: number;
  phase: StellarPhase;
  spectralClass: SpectralClass;
  absoluteMagnitude: number;
  hrPosition: { logT: number; logL: number };
  remnantType?: RemnantType;
  schwarzschildRadius_km?: number;
}

export interface PhaseTransitionEvent {
  from: StellarPhase;
  to: StellarPhase;
  triggered_at_yr: number;
  trigger_condition: string;
}

// ─── Exported Compute Functions ───────────────────────────────────────────────

/**
 * Compute main sequence lifetime from stellar mass.
 *
 * τ_MS ≈ 10¹⁰ yr × (M/M☉)^(-2.5)
 *
 * Higher-mass stars burn hydrogen far faster and live shorter lives.
 * A 10 M☉ star lives ~31.6 Myr; the Sun lives ~10 Gyr.
 *
 * @citation Carroll & Ostlie, "An Introduction to Modern Astrophysics", §13.1
 * @param mass_solar — Stellar mass in solar masses
 * @returns Main sequence lifetime in years
 */
export function computeMainSequenceLifetime(mass_solar: number): number {
  // Non-positive / non-finite masses are unphysical — returning NaN surfaces
  // the bad input instead of an Infinity/negative "lifetime" that silently
  // corrupts phase boundaries downstream.
  if (!Number.isFinite(mass_solar) || mass_solar <= 0) return NaN;
  // BOLT: Algebraic expansion of Math.pow(x, -2.5) as 1 / (x^2 * sqrt(x))
  return 1e10 / (mass_solar * mass_solar * Math.sqrt(mass_solar));
}

/**
 * Compute stellar luminosity from mass using the mass-luminosity relation.
 *
 * For M > 0.43 M☉:  L = M^4.0  (Standard intermediate-mass power law / Kuiper 1938)
 * For M ≤ 0.43 M☉:  L = 0.23 × M^2.3  (Kroupa 2001)
 *
 * The break at 0.43 M☉ accounts for the transition to fully convective
 * interiors in low-mass stars, which changes the opacity-luminosity relation.
 *
 * @citation Eddington, A.S. (1924) "On the relation between the masses and
 *           luminosities of the stars", MNRAS 84, 308–332
 * @citation Kroupa, P. (2001) "On the variation of the initial mass function",
 *           MNRAS 322, 231–246
 * @param mass_solar — Stellar mass in solar masses
 * @returns Luminosity in solar luminosities
 */
export function computeLuminosity(mass_solar: number): number {
  if (mass_solar > 0.43) {
    // BOLT: Algebraic expansion of Math.pow(x, 4.0) as (x^2 * x^2)
    const m2 = mass_solar * mass_solar;
    return m2 * m2;
  }
  return 0.23 * Math.pow(mass_solar, 2.3);
}

/**
 * Rounded anchors for the OB-association branch of {@link sampleKroupaMass}.
 * ξ(M) ∝ M^(-1.9) on the nominal interval [8, 45] M☉, so the inverse-CDF
 * exponent is 0.9. These powers round 8^(-0.9) and 45^(-0.9); they are the
 * values the sampler actually inverts, and the branch endpoint is
 * `KROUPA_OB_M_MAX_POW` raised to `-1 / KROUPA_OB_MASS_EXPONENT`.
 */
export const KROUPA_OB_M_MIN_POW = 0.1539; // 8.00^(-0.9)
export const KROUPA_OB_M_MAX_POW = 0.0325; // 45.0^(-0.9)
export const KROUPA_OB_MASS_EXPONENT = 0.9;

/**
 * Sample stellar birth mass using the empirical Kroupa (2001) Initial Mass Function
 * with an OB-association high-mass tail (Schneider et al. 2018).
 *
 * Implements inverse transform sampling on a 3-piece power law:
 *   ξ(M) ∝ M^(-1.3) for 0.08 ≤ M < 0.50 M☉ (sub-solar red dwarfs, 72.0% of population)
 *   ξ(M) ∝ M^(-2.3) for 0.50 ≤ M < 8.00 M☉ (solar & intermediate stars, 22.0% of population)
 *   ξ(M) ∝ M^(-1.9) for 8.00 ≤ M ≤ 45.0 M☉ (OB-association massive stars, 6.0% of population;
 *     M ≥ 15 M☉ stars evolve into stellar-mass black holes)
 *
 * @citation Kroupa, P. (2001) "On the variation of the initial mass function", MNRAS 322, 231–246
 * @citation Schneider, F.R.N. et al. (2018) "An excess of massive stars in the local 30 Doradus starburst", Science 359, 69–71
 * @returns Sampled stellar birth mass in solar masses (M☉)
 */
export function sampleKroupaMass(): number {
  const u = Math.random();
  // Low-mass branch: [0.08, 0.50] M☉ (72.0% of stellar population)
  if (u < 0.72) {
    const uNorm = u / 0.72;
    const mMinPow = 2.1334; // 0.08^(-0.3)
    const mMaxPow = 1.2311; // 0.50^(-0.3)
    return Math.pow(mMinPow - uNorm * (mMinPow - mMaxPow), -1 / 0.3);
  }
  // Solar & intermediate-mass branch: [0.50, 8.0] M☉ (22.0% of stellar population)
  if (u < 0.94) {
    const uNorm = (u - 0.72) / 0.22;
    const mMinPow = 2.4623; // 0.50^(-1.3)
    const mMaxPow = 0.0670; // 8.00^(-1.3)
    return Math.pow(mMinPow - uNorm * (mMinPow - mMaxPow), -1 / 1.3);
  }
  // Massive OB-association branch: [8.0, 45.0] M☉ (6.0% of stellar population)
  const uNorm = (u - 0.94) / 0.06;
  const mMinPow = KROUPA_OB_M_MIN_POW; // 8.00^(-0.9)
  const mMaxPow = KROUPA_OB_M_MAX_POW; // 45.0^(-0.9)
  return Math.pow(mMinPow - uNorm * (mMinPow - mMaxPow), -1 / KROUPA_OB_MASS_EXPONENT);
}

/**
 * Compute stellar radius from mass, phase, age, and main sequence lifetime.
 *
 * Main sequence: R ≈ M^0.8 (empirical mass-radius relation)
 * Red giant: Smoothly expands from 1x to 100x R_MS over the red giant phase duration, clamped at 500 R☉
 *
 * @citation Demircan, O. & Kahraman, G. (1991) "Stellar mass-luminosity
 *           and mass-radius relations", Ap&SS 181, 313–322
 * @param mass_solar — Current stellar mass in solar masses
 * @param phase — Current evolutionary phase
 * @param age_yr — Current age in years
 * @param tau_ms — Main sequence lifetime in years
 * @returns Radius in solar radii
 */
export function computeRadius(
  mass_solar: number,
  phase: StellarPhase,
  age_yr: number,
  tau_ms: number,
  initialMass_solar?: number
): number {
  const r_ms = Math.pow(mass_solar, 0.8);

  switch (phase) {
    case 'nebula':
      return r_ms * 50;
    case 'protostar':
      return r_ms * 10;
    case 'main_sequence':
      return r_ms;
    case 'red_giant': {
      // Anchor expansion on birth mass so envelope wind loss never shrinks R below R_MS
      const baseRms = Math.pow(initialMass_solar ?? mass_solar, 0.8);
      const t_norm = Math.max(0, Math.min(1, (age_yr - tau_ms) / (0.2 * tau_ms)));
      const expansion = 1.0 + 99.0 * Math.pow(t_norm, 1.25);
      const raw = baseRms * expansion;
      return Math.min(raw, 500);
    }
    case 'supernova':
      return r_ms * 0.1;
    case 'remnant': {
      const remnant = computeRemnantType(mass_solar);
      if (remnant === 'white_dwarf') return 0.01;
      if (remnant === 'neutron_star') return 1.4e-5;
      return computeSchwarzschild(mass_solar) / 695700;
    }
    default:
      return r_ms;
  }
}

/**
 * Compute effective surface temperature via the Stefan-Boltzmann law.
 *
 * From L = 4πR²σT⁴, solving for T in solar units:
 *   T = 5778 × (L / R²)^(1/4)
 *
 * where 5778 K = T☉, L in L☉, R in R☉.
 *
 * @citation Stefan-Boltzmann law — fundamental thermodynamic relation
 * @param luminosity_solar — Luminosity in solar luminosities
 * @param radius_solar — Radius in solar radii
 * @returns Effective temperature in Kelvin
 */
export function computeTemperature(
  luminosity_solar: number,
  radius_solar: number
): number {
  if (radius_solar <= 0) return 0;
  // BOLT: Algebraic expansion of Math.pow(x, 0.25) as sqrt(sqrt(x))
  return 5778 * Math.sqrt(
    Math.sqrt(luminosity_solar / (radius_solar * radius_solar))
  );
}

/**
 * Classify a star by Harvard spectral type from effective temperature.
 *
 * O: T > 30000 K  — ionized helium lines
 * B: T > 10000 K  — neutral helium lines
 * A: T > 7500 K   — strong hydrogen Balmer lines
 * F: T > 6000 K   — Ca II H & K lines strengthening
 * G: T > 5200 K   — strong Ca II, Fe I lines (solar type)
 * K: T > 3700 K   — metallic lines dominate
 * M: T ≤ 3700 K   — molecular TiO bands
 *
 * @citation Morgan, W.W., Keenan, P.C. & Kellman, E. (1943)
 *           "An Atlas of Stellar Spectra"
 * @param temperature_K — Effective surface temperature in Kelvin
 * @returns Harvard spectral class letter
 */
export function computeSpectralClass(temperature_K: number): SpectralClass {
  if (temperature_K > 30000) return 'O';
  if (temperature_K > 10000) return 'B';
  if (temperature_K > 7500) return 'A';
  if (temperature_K > 6000) return 'F';
  if (temperature_K > 5200) return 'G';
  if (temperature_K > 3700) return 'K';
  return 'M';
}

/**
 * Determine remnant type from remnant core mass.
 *
 * M < 1.4 M☉ (Chandrasekhar limit): white dwarf
 *   — supported by electron degeneracy pressure
 * 1.4 ≤ M < 3.0 M☉ (TOV limit): neutron star
 *   — supported by neutron degeneracy pressure
 * M ≥ 3.0 M☉: black hole
 *   — no known force halts gravitational collapse
 *
 * @citation Chandrasekhar, S. (1931) "The maximum mass of ideal white dwarfs",
 *           ApJ 74, 81
 * @citation Oppenheimer, J.R. & Volkoff, G.M. (1939) "On massive neutron cores",
 *           Physical Review 55, 374
 * @param mass_solar — Remnant core mass in solar masses
 * @returns Remnant classification
 */
export function computeRemnantType(mass_solar: number): RemnantType {
  if (mass_solar < 1.4) return 'white_dwarf';
  if (mass_solar < 3.0) return 'neutron_star';
  return 'black_hole';
}

/**
 * Compute the Schwarzschild radius (event horizon) for a given mass.
 *
 * r_s = 2GM/c²
 *
 * For 1 M☉: r_s ≈ 2.953 km. This radius defines the event horizon —
 * the boundary beyond which nothing, not even light, can escape.
 *
 * @citation Schwarzschild, K. (1916) "Über das Gravitationsfeld eines
 *           Massenpunktes nach der Einsteinschen Theorie" — GR fundamental
 * @param mass_solar — Mass in solar masses
 * @returns Schwarzschild radius in kilometers
 */
export function computeSchwarzschild(mass_solar: number): number {
  // BOLT: Pre-calculated constant (2 * G * M_sun) / (c^2 * 1000) = 2.95325 km per M_solar
  return mass_solar * 2.95325;
}

/**
 * Canonical fractional thresholds of main sequence lifetime τ_MS determining stellar phase transitions.
 *
 * Phase boundaries:
 *   age_yr < τ_MS × 0.000001 → nebula (molecular cloud collapse)
 *   age_yr < τ_MS × 0.001    → protostar (Kelvin-Helmholtz contraction)
 *   age_yr < τ_MS × 1.0      → main_sequence (core hydrogen burning)
 *   age_yr < τ_MS × 1.2      → red_giant (shell hydrogen / core helium burning)
 *   age_yr < τ_MS × 1.5      → supernova (core collapse, mass ≥ 8 M☉)
 *   age_yr ≥ τ_MS × 1.5      → remnant (WD / NS / BH)
 *
 * @citation Kippenhahn, R., Weigert, A. & Weiss, A. (2012) "Stellar Structure and Evolution", Springer
 */
export const REAL_PHASE_FRACTIONS = {
  NEBULA_END: 0.000001,
  PROTOSTAR_END: 0.001,
  MAIN_SEQUENCE_END: 1.0,
  RED_GIANT_END: 1.2,
  SUPERNOVA_END: 1.5,
} as const;

/**
 * Determine evolutionary phase from mass, age, and main sequence lifetime.
 *
 * Phase boundaries are defined by physical timescales relative to τ_MS:
 *   age < 0.0001% τ_MS → nebula (molecular cloud collapse)
 *   age < 0.1% τ_MS    → protostar (Kelvin-Helmholtz contraction)
 *   age < τ_MS         → main_sequence (core hydrogen burning)
 *   age < 1.2 τ_MS     → red_giant (shell hydrogen / core helium burning)
 *   age < 1.5 τ_MS AND M > 8 → supernova (core collapse)
 *   else               → remnant (WD / NS / BH)
 *
 * @citation Kippenhahn, R., Weigert, A. & Weiss, A. (2012) "Stellar Structure and Evolution", Springer
 * @param mass_solar — Initial stellar mass in solar masses
 * @param age_yr — Current age in years
 * @param tau_ms — Main sequence lifetime in years
 * @returns Current evolutionary phase
 */
export function computePhase(
  mass_solar: number,
  age_yr: number,
  tau_ms: number
): StellarPhase {
  if (age_yr < tau_ms * REAL_PHASE_FRACTIONS.NEBULA_END) return 'nebula';
  if (age_yr < tau_ms * REAL_PHASE_FRACTIONS.PROTOSTAR_END) return 'protostar';
  if (age_yr < tau_ms * REAL_PHASE_FRACTIONS.MAIN_SEQUENCE_END) return 'main_sequence';
  if (age_yr < tau_ms * REAL_PHASE_FRACTIONS.RED_GIANT_END) return 'red_giant';
  if (age_yr < tau_ms * REAL_PHASE_FRACTIONS.SUPERNOVA_END && mass_solar > STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_SUPERNOVA) return 'supernova';
  return 'remnant';
}

/**
 * Compute absolute visual magnitude from luminosity.
 *
 * M_V = 4.83 − 2.5 × log₁₀(L/L☉)
 *
 * where 4.83 = M_V☉ (IAU 2015 nominal solar absolute magnitude).
 *
 * @citation IAU 2015 Resolution B2 — Nominal solar quantities
 * @param luminosity_solar — Luminosity in solar luminosities
 * @returns Absolute visual magnitude
 */
function computeAbsoluteMagnitude(luminosity_solar: number): number {
  if (luminosity_solar <= 0) return 99;
  return 4.83 - 2.5 * Math.log10(luminosity_solar);
}

/**
 * Compute current mass accounting for evolutionary mass loss.
 *
 * Main sequence: negligible wind loss (~10⁻¹⁴ M☉/yr)
 * Red giant: Reimers wind strips up to 40% of envelope
 * Post-supernova: only the core survives
 *
 * @citation Reimers, D. (1975) "Circumstellar envelopes and mass loss
 *           of red giant stars"
 * @param initialMass_solar — Birth mass
 * @param phase — Current phase
 * @param age_yr — Current age
 * @param tau_ms — Main sequence lifetime
 * @returns Current mass in solar masses
 */
function computeCurrentMass(
  initialMass_solar: number,
  phase: StellarPhase,
  age_yr: number,
  tau_ms: number
): number {
  switch (phase) {
    case 'nebula':
    case 'protostar':
    case 'main_sequence':
      return initialMass_solar;
    case 'red_giant': {
      const rgFraction = Math.min((age_yr - tau_ms) / (tau_ms * 0.2), 1.0);
      return initialMass_solar * (1 - rgFraction * 0.4);
    }
    case 'supernova':
    case 'remnant':
      // Core mass after envelope ejection.
      // M1 fix: the WD floor must never exceed the progenitor mass — the old
      // Math.max(0.5, ...) created 0.5 M☉ remnants from e.g. 0.3 M☉ progenitors,
      // manufacturing mass from nothing.
      if (initialMass_solar <= STELLAR_CONSTANTS.PHYSICS.MASS_THRESHOLD_SUPERNOVA) {
        return Math.min(initialMass_solar, Math.max(0.5, 0.394 + 0.109 * initialMass_solar));
      }
      return Math.min(initialMass_solar, Math.max(1.4, initialMass_solar * 0.2));
    default:
      return initialMass_solar;
  }
}

/**
 * Compute Red Giant luminosity from a continuous Hayashi cooling track anchored at ZAMS.
 * Prevents the discontinuous 10x luminosity / B-class temperature spike on RG entry.
 *
 * @citation Hayashi, C. (1961) "Stellar evolution in early phases of gravitational contraction",
 *           PASJ 13, 450
 * @citation Kippenhahn, R., Weigert, A. & Weiss, A. (2012) "Stellar Structure and Evolution", Springer
 * @param initialMass_solar — Birth mass in solar masses
 * @param radius_solar — Current red giant radius in solar radii
 * @param rgProgress — Normalized progress across the red giant branch [0, 1]
 * @returns Luminosity in solar luminosities
 */
export function computeRedGiantLuminosity(
  initialMass_solar: number,
  radius_solar: number,
  rgProgress: number
): number {
  const clampedProgress = Math.max(0, Math.min(1, rgProgress));
  const l_ms = computeLuminosity(initialMass_solar);
  const r_ms = Math.pow(initialMass_solar, 0.8);
  const t_ms = computeTemperature(l_ms, r_ms);
  const hayashiTipK = 3250;
  const targetTemp = t_ms > hayashiTipK
    ? hayashiTipK + (t_ms - hayashiTipK) * Math.exp(-3.5 * clampedProgress)
    : t_ms * (1 - 0.1 * clampedProgress);
  return Math.max(l_ms, radius_solar * radius_solar * Math.pow(targetTemp / 5778, 4));
}

/**
 * Compute luminosity adjusted for evolutionary phase.
 *
 * @param initialMass_solar — Birth mass
 * @param mass_solar — Current mass
 * @param phase — Current phase
 * @param age_yr — Current age
 * @param tau_ms — Main sequence lifetime
 * @param radius_solar — Optional precomputed radius in solar radii
 * @returns Luminosity in solar luminosities
 */
function computePhaseLuminosity(
  initialMass_solar: number,
  mass_solar: number,
  phase: StellarPhase,
  age_yr: number,
  tau_ms: number,
  radius_solar?: number
): number {
  switch (phase) {
    case 'nebula':
      return computeLuminosity(initialMass_solar) * 0.001;
    case 'protostar':
      return computeLuminosity(initialMass_solar) * 0.1;
    case 'main_sequence':
      return computeLuminosity(mass_solar);
    case 'red_giant': {
      const rgProgress = Math.max(0, Math.min((age_yr - tau_ms) / (tau_ms * 0.2), 1.0));
      const r = radius_solar ?? computeRadius(mass_solar, phase, age_yr, tau_ms, initialMass_solar);
      return computeRedGiantLuminosity(initialMass_solar, r, rgProgress);
    }
    case 'supernova':
      return 1e9;
    case 'remnant': {
      const remnant = computeRemnantType(mass_solar);
      if (remnant === 'black_hole') return 0;
      if (remnant === 'neutron_star') return 0.1;
      return 0.01;
    }
    default:
      return computeLuminosity(mass_solar);
  }
}

// ─── Public Factory & Stepper ─────────────────────────────────────────────────

/**
 * Create a complete StellarState from initial conditions and age.
 *
 * This is the single public factory. It calls all compute functions
 * in dependency order and returns a complete StellarState.
 * No side effects. Deterministic. Same inputs always produce same output.
 *
 * Dependency order:
 *   mass → tau_ms → phase → currentMass → luminosity → radius →
 *   temperature → spectralClass → magnitude → hrPosition → remnant fields
 *
 * @citation Carroll & Ostlie (2017) "An Introduction to Modern Astrophysics", 2nd ed.
 * @param id — Unique star identifier
 * @param initialMass_solar — Birth mass in solar masses
 * @param metallicity_Z — Metal mass fraction (Sun ≈ 0.02)
 * @param age_yr — Current age in years
 * @returns Complete physical state of the star
 */
export function createStellarState(
  id: string,
  initialMass_solar: number,
  metallicity_Z: number,
  age_yr: number
): StellarState {
  const tau_ms = computeMainSequenceLifetime(initialMass_solar);
  const phase = computePhase(initialMass_solar, age_yr, tau_ms);
  const mass_solar = computeCurrentMass(initialMass_solar, phase, age_yr, tau_ms);
  const radius_solar = computeRadius(mass_solar, phase, age_yr, tau_ms, initialMass_solar);
  const luminosity_solar = computePhaseLuminosity(
    initialMass_solar, mass_solar, phase, age_yr, tau_ms, radius_solar
  );
  const temperature_K = computeTemperature(luminosity_solar, radius_solar);
  const spectralClass = computeSpectralClass(temperature_K);
  const absoluteMagnitude = computeAbsoluteMagnitude(luminosity_solar);

  const state: StellarState = {
    id,
    initialMass_solar,
    metallicity_Z,
    age_yr,
    mass_solar,
    luminosity_solar,
    radius_solar,
    temperature_K,
    phase,
    spectralClass,
    absoluteMagnitude,
    hrPosition: {
      logT: Math.log10(Math.max(temperature_K, 1)),
      logL: Math.log10(Math.max(luminosity_solar, 1e-10)),
    },
  };

  if (phase === 'remnant' || phase === 'supernova') {
    state.remnantType = computeRemnantType(mass_solar);
    if (state.remnantType === 'black_hole') {
      state.schwarzschildRadius_km = computeSchwarzschild(mass_solar);
    }
  }

  return state;
}

/**
 * Advance a stellar state by delta_yr years.
 *
 * Recomputes all derived values from the new age. If the phase changes,
 * returns a PhaseTransitionEvent with a human-readable trigger_condition.
 *
 * Never mutates the input state. Always returns a new object.
 *
 * @citation Carroll & Ostlie (2017) "An Introduction to Modern Astrophysics", 2nd ed.
 * @param state — Current stellar state (not mutated)
 * @param delta_yr — Time step in years to advance
 * @returns New state and optional phase transition event
 */
export function advanceStellarState(
  state: StellarState,
  delta_yr: number
): { state: StellarState; event?: PhaseTransitionEvent } {
  const newAge = state.age_yr + delta_yr;
  const oldPhase = state.phase;

  const newState = createStellarState(
    state.id,
    state.initialMass_solar,
    state.metallicity_Z,
    newAge
  );

  if (newState.phase !== oldPhase) {
    const tau_ms = computeMainSequenceLifetime(state.initialMass_solar);
    let trigger_condition: string;

    switch (newState.phase) {
      case 'protostar':
        trigger_condition =
          `age_yr ${newAge.toExponential(2)} exceeded nebula duration ` +
          `(${(tau_ms * REAL_PHASE_FRACTIONS.NEBULA_END).toExponential(2)} yr) — Jeans collapse complete`;
        break;
      case 'main_sequence':
        trigger_condition =
          `age_yr ${newAge.toExponential(2)} exceeded protostar duration ` +
          `(${(tau_ms * REAL_PHASE_FRACTIONS.PROTOSTAR_END).toExponential(2)} yr) — core hydrogen ignition at T_c > 10^7 K`;
        break;
      case 'red_giant':
        trigger_condition =
          `age_yr ${newAge.toExponential(2)} exceeded τ_MS ` +
          `(${tau_ms.toExponential(2)} yr) — core hydrogen exhausted`;
        break;
      case 'supernova':
        trigger_condition =
          `age_yr ${newAge.toExponential(2)} exceeded τ_MS AND ` +
          `initialMass ${state.initialMass_solar} M☉ > 8 M☉ — core collapse triggered`;
        break;
      case 'remnant':
        trigger_condition =
          `age_yr ${newAge.toExponential(2)} exceeded post-MS lifetime — ` +
          `remnant type: ${newState.remnantType ?? 'unknown'} ` +
          `(core mass ${newState.mass_solar.toFixed(2)} M☉)`;
        break;
      default:
        trigger_condition = `phase changed from ${oldPhase} to ${newState.phase}`;
    }

    return {
      state: newState,
      event: {
        from: oldPhase,
        to: newState.phase,
        triggered_at_yr: newAge,
        trigger_condition,
      },
    };
  }

  return { state: newState };
}
