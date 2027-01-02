#!/usr/bin/env node
// One version in package.json, its lock file and the two Xcode projects, the Mac's and the iPhone's: npm run version:bump -- <x.y.z> [--build <n>].
// The build number is one more than the Mac's last unless given.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(import.meta.dirname, '..');
const PROJECTS = [['macos', 'Poly.xcodeproj'], ['ios', 'PolyMobile.xcodeproj']].map(at => path.join(ROOT, ...at, 'project.pbxproj')).filter(file => fs.existsSync(file));
const { values, positionals: [version, ...rest] } = parseArgs({ allowPositionals: true, options: { build: { type: 'string' } } });
if (!/^\d+\.\d+\.\d+$/.test(version ?? '') || rest.length > 0 || !/^\d+$/.test(values.build ?? '0')) {
  console.error('Usage: npm run version:bump -- <x.y.z> [--build <integer>]');
  process.exit(1);
}
const build = values.build ?? Math.max(...fs.readFileSync(PROJECTS[0], 'utf8').matchAll(/CURRENT_PROJECT_VERSION = (\d+);/g).map(match => Number(match[1]))) + 1;
execFileSync('npm', ['version', version, '--no-git-tag-version', '--allow-same-version'], { cwd: ROOT, stdio: 'ignore' });
for (const project of PROJECTS) {
  fs.writeFileSync(project, fs.readFileSync(project, 'utf8')
    .replace(/MARKETING_VERSION = [^;]+;/g, `MARKETING_VERSION = ${version};`)
    .replace(/CURRENT_PROJECT_VERSION = \d+;/g, `CURRENT_PROJECT_VERSION = ${build};`));
}
console.log(`${version} (${build})`);
