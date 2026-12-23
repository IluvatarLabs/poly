import manifest from '../package.json' with { type: 'json' };

/** Poly's version, package.json's. */
export const POLY_VERSION: string = manifest.version;
