#!/usr/bin/env node
// One version in package.json, its lock file and the Xcode project: npm run version:bump -- <x.y.z> [--build <n>].
// The build number is one more than the last unless given.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROJECT = path.join(ROOT, 'macos', 'Poly.xcodeproj', 'project.pbxproj');
const { values, positionals: [version, ...rest] } = parseArgs({ allowPositionals: true, options: { build: { type: 'string' } } });
if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || rest.length > 0 || !/^\d+$/.test(values.build ?? '0')) {
  console.error('Usage: npm run version:bump -- <x.y.z> [--build <integer>]');
  process.exit(1);
}
const project = fs.readFileSync(PROJECT, 'utf8');
const build = values.build ?? Math.max(...project.matchAll(/CURRENT_PROJECT_VERSION = (\d+);/g).map(match => Number(match[1]))) + 1;
execFileSync('npm', ['version', version, '--no-git-tag-version', '--allow-same-version'], { cwd: ROOT, stdio: 'ignore' });
fs.writeFileSync(PROJECT, project
  .replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${version};`)
  .replace(/CURRENT_PROJECT_VERSION = \d+;/g, `CURRENT_PROJECT_VERSION = ${build};`));
console.log(`${version} (${build})`);
