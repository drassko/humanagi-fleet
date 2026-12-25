/**
 * Position history derivations (F-14b): what the history read computes from
 * stored samples, state changes and events. Browser-safe: the console imports
 * the types and limits; the api runs the functions.
 */
export * from "./limits.js";
export * from "./types.js";
export { gaps, placementRuns } from "./gaps.js";
export { findStops } from "./stops.js";
export { inScope, stateSpans } from "./states.js";
export { orderEvents } from "./events.js";
