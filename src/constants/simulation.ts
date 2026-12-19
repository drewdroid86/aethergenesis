export const NUM_STARS = 1000;
// Reserved for Phase 2 galaxy simulation
export const GALAXY_MAX_RADIUS = 300;
export const GALAXY_ARMS = 4;
export const GALAXY_SPIN = 0.005;
export const CORE_RADIUS = 20;

export type TimeScaleMode = 'orbital' | 'cosmic' | 'realtime';

/**
 * Unified dynamics clock rates (simulated orbital years per real second).
 * Separate from the stellar evolution clock (2e8 yr/s cosmic, 1 s/s realtime)
 * so inner orbits remain readable without aliasing.
 */
export const DYNAMICS_RATE = {
    orbital: 0.04,
    cosmic: 2.0,
    realtime: 1 / 31557600,
} as const;

/** Temporary slow-motion dynamics rate override during staged encounters (yr/s). */
export const ENCOUNTER_DYNAMICS_RATE = 0.021875;
