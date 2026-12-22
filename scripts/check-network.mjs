#!/usr/bin/env node
/**
 * Network and socket call-site allowlist guard (`npm run check:network`).
 *
 * Scans first-party engine, server, UI, and macOS source files for outbound network APIs, socket/server binds,
 * and Node network module imports. Every call site must belong to the explicit allowlist below matching Poly's
 * settled architecture, and every allowlist entry must remain active on disk so the list never goes stale.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const JS_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs']);
const SWIFT_EXTS = new Set(['.swift']);

const SCAN_ROOTS = [
  { dir: 'src', exts: JS_EXTS, skipDirs: new Set(['node_modules']), skipFiles: new Set() },
  { dir: 'server', exts: JS_EXTS, skipDirs: new Set(['node_modules']), skipFiles: new Set() },
  { dir: 'public', exts: JS_EXTS, skipDirs: new Set(['vendor', 'node_modules']), skipFiles: new Set(['public/final-conversation/diagrams.js']) },
  { dir: 'macos', exts: SWIFT_EXTS, skipDirs: new Set(['.build', 'DerivedData']), skipFiles: new Set() },
];

// Node's network/socket built-in module specifiers checked via the TypeScript AST (`net-import`).
const NET_MODULES = new Set([
  'http', 'node:http', 'https', 'node:https', 'http2', 'node:http2',
  'net', 'node:net', 'tls', 'node:tls', 'dgram', 'node:dgram',
]);

const JS_LINE_PATTERNS = [
  ['fetch(', /(?<![.\w$])fetch\s*\(|\b(?:globalThis|window)\.fetch\s*\(/],
  ['http.request', /\bhttp\.request\b/],
  ['https.request', /\bhttps\.request\b/],
  ['http.get', /\bhttp\.get\b/],
  ['https.get', /\bhttps\.get\b/],
  ['createServer', /\bcreateServer\b/],
  ['new WebSocket', /\bnew\s+WebSocket\b/],
  ['net.connect', /\bnet\.connect\b/],
  ['net.createConnection', /\bnet\.createConnection\b/],
  ['tls.connect', /\btls\.connect\b/],
  ['dgram.createSocket', /\bdgram\.createSocket\b/],
  ['EventSource', /\bEventSource\b/],
];

const SWIFT_PATTERNS = [
  ['URLSession', /\bURLSession\b/],
  ['NWListener', /\bNWListener\b/],
  ['NWConnection', /\bNWConnection\b/],
  ['SPUStandardUpdaterController', /\bSPUStandardUpdaterController\b/],
  ['bind(', /(?<![.\w])bind\s*\(/],
  ['connect(', /(?<![.\w])connect\s*\(/],
];

// Explicit allowlist of every permitted network or socket call site, keyed by repo-relative POSIX path.
const ALLOWLIST = {
  'server/http-server.ts': {
    patterns: ['createServer', 'net-import'],
    reason: 'Shared HTTP+SSE server for `npm start` backup (127.0.0.1) and opt-in Remote Access listener',
  },
  'src/services/web-push.ts': {
    patterns: ['https.request', 'net-import'],
    reason: 'Opt-in content-free encrypted Web Push POSTs to allowlisted browser push services (public IPs only)',
  },
  'server/remote-holder.ts': {
    patterns: ['createServer', 'net-import'],
    reason: 'Local mode-0600 AF_UNIX socket server (zero TCP/UDP ports) for persistent remote engine holder',
  },
  'server/remote-bridge.ts': {
    patterns: ['net.createConnection', 'net-import'],
    reason: 'Local AF_UNIX socket client (zero TCP/UDP ports) from SSH stdio bridge to persistent remote engine holder',
  },
  'src/providers.ts': {
    patterns: ['fetch('],
    reason: 'Keyless HTTPS read of OpenRouter model catalog when OpenRouter is configured for Codex',
  },
  'src/speech/catalog.ts': {
    patterns: ['fetch('],
    reason: 'Opt-in SHA-256-verified Hugging Face GGUF speech model and Silero VAD downloads',
  },
  'src/speech/cloud.ts': {
    patterns: ['fetch('],
    reason: 'Opt-in BYOK cloud speech-to-text and cloud dictation cleanup LLM requests',
  },
  'src/services/settings-service.ts': {
    patterns: ['net-import'],
    reason: 'Opt-in SITREP HTTP/HTTPS reads when SITREP is enabled in Settings',
  },
  'src/cli-server.ts': {
    patterns: ['http.request', 'net-import'],
    reason: 'Loopback HTTP requests to short-lived local `opencode serve` / `kilo serve` instances',
  },
  'src/final-machines/cua.ts': {
    patterns: ['net.createConnection', 'net-import'],
    reason: 'Local AF_UNIX socket client to the PolyCUA helper (`cua.sock`)',
  },
  'src/final-machines/cua-mcp.ts': {
    patterns: ['net.createConnection', 'net-import'],
    reason: 'Local AF_UNIX socket client for the PolyCUA MCP bridge (`cua.sock`)',
  },
  'src/final-machines/noca-mcp.ts': {
    patterns: ['https.request', 'net-import'],
    reason: 'Opt-in stdio MCP bridge (agent child) making authenticated TLS-verified HTTPS requests to user-configured NOCA controllers',
  },
  'public/core.js': {
    patterns: ['fetch(', 'EventSource'],
    reason: 'Page-to-engine API requests (`/api/...`) and SSE event stream (`/api/events`)',
  },
  'public/composer.js': {
    patterns: ['fetch('],
    reason: 'Page-to-engine file staging upload (`/api/files/stage`)',
  },
  'public/pair.js': {
    patterns: ['fetch('],
    reason: 'Remote device pairing claim POST (`/api/remote-access/claim`)',
  },
  'macos/Poly/FinalMac/Updates.swift': {
    patterns: ['SPUStandardUpdaterController'],
    reason: 'Sparkle release updater (HTTPS appcast check in signed release builds)',
  },
  'macos/PolyCUA/CuaHost.swift': {
    patterns: ['bind(', 'connect('],
    reason: 'Local mode-0600 AF_UNIX socket listener and liveness probe for the PolyCUA helper',
  },
  'macos/PolyCUA/CuaMcp.swift': {
    patterns: ['connect('],
    reason: 'Local AF_UNIX socket client from the PolyCUA MCP bridge to the PolyCUA helper',
  },
};

const toPosix = file => relative(ROOT, file).split('\\').join('/');

function walk(dir, exts, skipDirs, skipFiles, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (skipDirs.has(name)) continue;
      walk(full, exts, skipDirs, skipFiles, out);
    } else if (exts.has(extname(name))) {
      const rel = toPosix(full);
      if (!skipFiles.has(rel)) out.push(full);
    }
  }
  return out;
}

/**
 * Parse a JS/TS file once with TypeScript's parser, returning both the AST (`sf`) and a comment-blanked string
 * preserving exact UTF-16 offsets and newlines so regex literals (`/\/*\/`, ``/`+/g``), template literals, and JSX
 * never desync comment stripping.
 */
function parseJs(source, filePath) {
  const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX
    : filePath.endsWith('.ts') ? ts.ScriptKind.TS
    : ts.ScriptKind.JS;
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, kind);
  const ranges = [];
  const seen = new Set();
  const add = list => {
    for (const r of list || []) {
      const k = `${r.pos}:${r.end}`;
      if (seen.has(k)) continue;
      seen.add(k);
      ranges.push(r);
    }
  };
  const visit = node => {
    add(ts.getLeadingCommentRanges(source, node.getFullStart()));
    add(ts.getTrailingCommentRanges(source, node.getEnd()));
    for (const child of node.getChildren(sf)) visit(child);
  };
  visit(sf);
  if (ranges.length === 0) return { cleaned: source, sf };
  ranges.sort((a, b) => a.pos - b.pos || a.end - b.end);
  let out = '';
  let cursor = 0;
  for (const { pos, end } of ranges) {
    if (end <= cursor) continue;
    const from = Math.max(pos, cursor);
    if (from > cursor) out += source.slice(cursor, from);
    out += source.slice(from, end).replace(/[^\n]/g, ' ');
    cursor = end;
  }
  if (cursor < source.length) out += source.slice(cursor);
  return { cleaned: out, sf };
}

/** Static string specifier of an import/export/call argument, or null. */
function staticSpecifier(node) {
  if (!node) return null;
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;
  return null;
}

/** Walk a TypeScript AST and record every runtime value import/re-export/require/dynamic import of a network built-in. */
function scanJsNetImports(sf, record) {
  const lineOf = node => sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
  const walkNode = node => {
    if (ts.isImportDeclaration(node)) {
      const spec = staticSpecifier(node.moduleSpecifier);
      if (spec && NET_MODULES.has(spec)) {
        const clause = node.importClause;
        const typeOnly = Boolean(
          clause?.isTypeOnly
          || (clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings)
            && clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every(el => el.isTypeOnly)),
        );
        if (!typeOnly) record('net-import', lineOf(node));
      }
    } else if (ts.isExportDeclaration(node)) {
      const spec = staticSpecifier(node.moduleSpecifier);
      if (spec && NET_MODULES.has(spec)) {
        const typeOnly = Boolean(
          node.isTypeOnly
          || (node.exportClause && ts.isNamedExports(node.exportClause)
            && node.exportClause.elements.length > 0 && node.exportClause.elements.every(el => el.isTypeOnly)),
        );
        if (!typeOnly) record('net-import', lineOf(node));
      }
    } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
      const spec = staticSpecifier(node.moduleReference.expression);
      if (spec && NET_MODULES.has(spec) && !node.isTypeOnly) record('net-import', lineOf(node));
    } else if (ts.isCallExpression(node)) {
      const isDynImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if ((isDynImport || isRequire) && node.arguments.length >= 1) {
        const spec = staticSpecifier(node.arguments[0]);
        if (spec && NET_MODULES.has(spec)) record('net-import', lineOf(node));
      }
    }
    ts.forEachChild(node, walkNode);
  };
  walkNode(sf);
}

/**
 * Blank Swift single-line (`//`) and nested block (`/* ... *\/`) comments while preserving newlines and string literals
 * (including `"""` multi-line strings).
 */
function stripSwiftComments(source) {
  let out = '';
  let i = 0;
  let quote = null;
  let tripleQuote = false;
  let blockDepth = 0;
  const len = source.length;
  while (i < len) {
    const ch = source[i];
    const next = source[i + 1];
    if (blockDepth > 0) {
      if (ch === '/' && next === '*') { blockDepth += 1; out += '  '; i += 2; continue; }
      if (ch === '*' && next === '/') { blockDepth -= 1; out += '  '; i += 2; continue; }
      out += ch === '\n' ? '\n' : ' ';
      i += 1;
      continue;
    }
    if (tripleQuote) {
      if (ch === '"' && next === '"' && source[i + 2] === '"') { tripleQuote = false; out += '"""'; i += 3; continue; }
      if (ch === '\\' && i + 1 < len) { out += ch + next; i += 2; continue; }
      out += ch;
      i += 1;
      continue;
    }
    if (quote) {
      if (ch === '\\' && i + 1 < len) { out += ch + next; i += 2; continue; }
      if (ch === quote || ch === '\n') quote = null;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"' && next === '"' && source[i + 2] === '"') { tripleQuote = true; out += '"""'; i += 3; continue; }
    if (ch === '"') { quote = ch; out += ch; i += 1; continue; }
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') { out += ' '; i += 1; }
      continue;
    }
    if (ch === '/' && next === '*') {
      blockDepth = 1;
      out += '  ';
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

/**
 * Scan one source file and return `{ label, line, snippet }` matches.
 */
export function scanSource(raw, filePath) {
  const isSwift = extname(filePath) === '.swift';
  const parsed = isSwift ? null : parseJs(raw, filePath);
  const cleaned = isSwift ? stripSwiftComments(raw) : parsed.cleaned;
  const cleanedLines = cleaned.split('\n');
  const rawLines = raw.split('\n');
  const linePatterns = isSwift ? SWIFT_PATTERNS : JS_LINE_PATTERNS;
  const hits = [];
  const seenHits = new Set();

  const record = (label, lineNum) => {
    const key = `${lineNum}:${label}`;
    if (seenHits.has(key)) return;
    seenHits.add(key);
    const snippet = (rawLines[lineNum - 1] ?? '').trim().slice(0, 120);
    hits.push({ label, line: lineNum, snippet });
  };

  for (let index = 0; index < cleanedLines.length; index += 1) {
    const line = cleanedLines[index];
    for (const [label, re] of linePatterns) {
      if (re.test(line)) record(label, index + 1);
    }
  }
  if (parsed) scanJsNetImports(parsed.sf, record);
  return hits;
}

function main() {
  const errors = [];
  const seenByFile = new Map();
  let filesScanned = 0;
  let callSitesAllowed = 0;

  for (const { dir, exts, skipDirs, skipFiles } of SCAN_ROOTS) {
    const fullRoot = join(ROOT, dir);
    if (!existsSync(fullRoot)) {
      errors.push(`[scan] Expected scan directory missing: ${dir}`);
      continue;
    }
    for (const file of walk(fullRoot, exts, skipDirs, skipFiles).sort()) {
      filesScanned += 1;
      const rel = toPosix(file);
      const raw = readFileSync(file, 'utf8');
      const entry = ALLOWLIST[rel];
      const allowedSet = entry ? new Set(entry.patterns) : null;

      for (const { label, line, snippet } of scanSource(raw, file)) {
        if (!seenByFile.has(rel)) seenByFile.set(rel, new Set());
        seenByFile.get(rel).add(label);
        if (allowedSet && allowedSet.has(label)) {
          callSitesAllowed += 1;
        } else {
          errors.push(`[unallowlisted] ${rel}:${line} [${label}]: ${snippet}`);
        }
      }
    }
  }

  for (const [rel, entry] of Object.entries(ALLOWLIST)) {
    if (!existsSync(join(ROOT, rel))) {
      errors.push(`[stale-allowlist] ${rel}: file does not exist`);
      continue;
    }
    const seen = seenByFile.get(rel);
    if (!seen || seen.size === 0) {
      errors.push(`[stale-allowlist] ${rel}: no network or socket call sites matched (remove stale entry)`);
      continue;
    }
    for (const label of entry.patterns) {
      if (!seen.has(label)) {
        errors.push(`[stale-allowlist] ${rel}: pattern "${label}" no longer matches (update allowlist)`);
      }
    }
  }

  if (errors.length > 0) {
    console.error(`check:network FAILED (${errors.length} issue${errors.length === 1 ? '' : 's'}):`);
    for (const err of errors) console.error(`  - ${err}`);
    process.exit(1);
  }

  console.log(
    `check:network OK: ${filesScanned} files scanned; ${Object.keys(ALLOWLIST).length} allowlisted files (${callSitesAllowed} call sites verified, 0 unallowlisted, 0 stale).`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
