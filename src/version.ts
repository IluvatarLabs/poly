import fs from 'node:fs';

function readVersion(): string {
  try {
    const raw = fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    if (typeof parsed.version === 'string' && parsed.version.trim()) return parsed.version.trim();
  } catch {
    // Fall back when package.json cannot be read.
  }
  return '0.2.0';
}

/** Single runtime source of truth for Poly's SemVer version string. */
export const POLY_VERSION: string = readVersion();
