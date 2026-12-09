#!/usr/bin/env node
// Generates the Homebrew Cask definition (`Casks/poly.rb`) for `IluvatarLabs/homebrew-tap`
// (`brew install --cask iluvatarlabs/tap/poly`).
//
// Usage:
//   node scripts/homebrew-cask.mjs --zip <path/to/Poly-x.y.z.zip> [--version <x.y.z>] [--out <Casks/poly.rb>]
//   node scripts/homebrew-cask.mjs --version <x.y.z> --sha256 <64-hex> [--out <Casks/poly.rb>]
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const SHA256 = /^[0-9a-f]{64}$/;
const DEFAULT_REPOSITORY = 'IluvatarLabs/poly';

export function renderCask({ version, sha256, repository = DEFAULT_REPOSITORY }) {
  if (!SEMVER.test(version ?? '')) {
    throw new Error(`Invalid Poly version for Homebrew cask: "${version ?? ''}"`);
  }
  const normalizedSha = String(sha256 ?? '').trim().toLowerCase();
  if (!SHA256.test(normalizedSha)) {
    throw new Error(`Invalid SHA-256 digest for Homebrew cask: "${sha256 ?? ''}"`);
  }
  return `cask "poly" do
  version "${version}"
  sha256 "${normalizedSha}"

  url "https://github.com/${repository}/releases/download/v#{version}/Poly-#{version}.zip"
  name "Poly"
  desc "Native Mac IDE for Claude Code, Codex, Antigravity, and ACP coding agents"
  homepage "https://github.com/${repository}"

  livecheck do
    url "https://github.com/${repository}/releases/latest/download/appcast.xml"
    strategy :sparkle, &:short_version
  end

  auto_updates true
  depends_on arch: :arm64
  depends_on macos: ">= :tahoe"

  app "Poly.app"

  zap trash: [
    "~/Library/Caches/dev.poly.Poly",
    "~/Library/Caches/Poly",
    "~/Library/Logs/Poly",
    "~/Library/Preferences/dev.poly.Poly.plist",
    "~/Library/Saved Application State/dev.poly.Poly.savedState",
    "~/Library/WebKit/dev.poly.Poly",
  ]
end
`;
}

function fileSha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function main() {
  const usage = 'usage: node scripts/homebrew-cask.mjs (--zip <Poly-x.y.z.zip> | --version <x.y.z> --sha256 <hex>) [--version <x.y.z>] [--out <file>]';
  let version = '';
  let sha256 = '';
  let zipPath = '';
  let outPath = '';

  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--version' && args[i + 1]) version = args[(i += 1)];
    else if (arg === '--sha256' && args[i + 1]) sha256 = args[(i += 1)];
    else if (arg === '--zip' && args[i + 1]) zipPath = path.resolve(args[(i += 1)]);
    else if (arg === '--out' && args[i + 1]) outPath = path.resolve(args[(i += 1)]);
    else {
      console.error(`homebrew-cask: unknown argument ${arg}\n${usage}`);
      process.exit(1);
    }
  }

  if (zipPath) {
    if (!fs.existsSync(zipPath)) {
      console.error(`homebrew-cask: file not found: ${zipPath}`);
      process.exit(1);
    }
    sha256 ||= fileSha256(zipPath);
    if (!version) {
      const match = /^Poly-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\.zip$/.exec(path.basename(zipPath));
      if (match) version = match[1];
    }
  }

  if (!version || !sha256) {
    console.error(`homebrew-cask: --version and --sha256 (or --zip) are required.\n${usage}`);
    process.exit(1);
  }

  const content = renderCask({ version, sha256 });
  if (outPath) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, content, 'utf8');
    console.log(`Wrote ${outPath} (Poly ${version}, sha256 ${sha256})`);
  } else {
    process.stdout.write(content);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
