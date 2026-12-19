/**
 * Browser-safe constants for stored files (F-12, design §9–§10). The console
 * imports this subpath, never the package root, which re-exports the logger.
 */

/** Lifetime of a signed `/files/` link, in seconds; the console refetches at 80 %. */
export const SIGNED_LINK_TTL_S = 300;
