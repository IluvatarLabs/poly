#!/usr/bin/env node
// Single-command SemVer bumper syncing package.json, lockfiles, ui/, and Xcode MARKETING_VERSION + CURRENT_PROJECT_VERSION.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const args = process.argv.slice(2);
let nextVersion = '';
let explicitBuild = null;

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--build') {
    const raw = args[i + 1];
    if (!raw || !/^\d+$/.test(raw)) {
      console.error('Usage: node scripts/version.mjs <x.y.z> [--build <integer>]');
      process.exit(1);
    }
    explicitBuild = Number(raw);
    i += 1;
  } else if (!arg.startsWith('-') && !nextVersion) {
    nextVersion = arg;
  } else {
    console.error(`Unknown argument: ${arg}`);
    process.exit(1);
  }
}

if (!SEMVER.test(nextVersion)) {
  console.error('Usage: node scripts/version.mjs <x.y.z> [--build <integer>]');
  console.error(`Invalid SemVer version: "${nextVersion}"`);
  process.exit(1);
}

function updateJsonVersion(relPath, isLockfile = false) {
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) return null;
  const raw = fs.readFileSync(full, 'utf8');
  const data = JSON.parse(raw);
  const prev = data.version;
  data.version = nextVersion;
  if (isLockfile && data.packages && data.packages['']) {
    data.packages[''].version = nextVersion;
  }
  fs.writeFileSync(full, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  return `${relPath}: ${prev ?? 'unset'} -> ${nextVersion}`;
}

function updatePbxproj(relPath) {
  const full = path.join(ROOT, relPath);
  if (!fs.existsSync(full)) return null;
  const raw = fs.readFileSync(full, 'utf8');
  const buildMatches = [...raw.matchAll(/CURRENT_PROJECT_VERSION = (\d+);/g)];
  const prevBuild = buildMatches.length ? Math.max(...buildMatches.map(m => Number(m[1]))) : 0;
  const nextBuild = explicitBuild !== null ? explicitBuild : prevBuild + 1;
  const next = raw
    .replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${nextVersion};`)
    .replace(/CURRENT_PROJECT_VERSION = \d+;/g, `CURRENT_PROJECT_VERSION = ${nextBuild};`);
  fs.writeFileSync(full, next, 'utf8');
  return `${relPath}: MARKETING_VERSION -> ${nextVersion}, CURRENT_PROJECT_VERSION ${prevBuild} -> ${nextBuild}`;
}

const updates = [
  updateJsonVersion('package.json', false),
  updateJsonVersion('package-lock.json', true),
  updateJsonVersion('ui/package.json', false),
  updateJsonVersion('ui/package-lock.json', true),
  updatePbxproj('macos/Poly.xcodeproj/project.pbxproj'),
].filter(Boolean);

for (const line of updates) console.log(line);
