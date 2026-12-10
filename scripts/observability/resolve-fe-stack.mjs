#!/usr/bin/env node
/**
 * Local SourceMap stack-trace resolver for minified frontend errors.
 *
 * Uses Node.js 22+ built-in `node:module` `SourceMap` (zero external dependencies)
 * to resolve Chrome/V8, Safari/WebKit, Firefox, or bare `file:line:col` frames
 * against local hidden `.map` files archived under `.local-dev/sourcemaps/<version>`
 * or in `frontend/dist`.
 *
 * Usage:
 *   node scripts/observability/resolve-fe-stack.mjs --dir frontend/dist/assets "index-abc.js:1:1234"
 *   node scripts/observability/resolve-fe-stack.mjs --version 36b4af4 --stack "<stack>"
 *   cat vl-errors.jsonl | node scripts/observability/resolve-fe-stack.mjs --version 36b4af4
 *
 * Options:
 *   --version <sha>   App version / short SHA (searches .local-dev/sourcemaps/<sha> and frontend/dist)
 *   --dir <path>      Explicit directory containing .map files (searched recursively; repeatable)
 *   --stack <text>    Raw stack trace text (supports literal \n escapes)
 *   --json            Emit machine-readable JSON output
 *   --no-snippet      Omit source line preview from sourcesContent
 *   -h, --help        Show this help
 */

import fs from "node:fs";
import { SourceMap } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../..");

function usage() {
  console.log(`Usage: node scripts/observability/resolve-fe-stack.mjs [options] [frame ...]

Options:
  --version <sha>   App version / short SHA (auto-searches .local-dev/sourcemaps/<sha> and frontend/dist)
  --dir <path>      Directory containing hidden .map files (repeatable, searched recursively)
  --stack <text>    Raw stack trace string (also reads stdin when piped)
  --json            Output structured JSON
  --no-snippet      Do not print source code line preview
  -h, --help        Show this help

Examples:
  node scripts/observability/resolve-fe-stack.mjs --dir frontend/dist/assets "index-abc.js:1:420"
  node scripts/observability/resolve-fe-stack.mjs --version 36b4af4 --stack "TypeError: ...\\n    at fn (https://cdn.maiscorehub.bakapiano.com/assets/index-abc.js:1:420)"
  cat vl-errors.jsonl | node scripts/observability/resolve-fe-stack.mjs`);
}

export function parseArgs(argv) {
  const opts = {
    version: "",
    dirs: [],
    stack: "",
    frames: [],
    json: false,
    snippet: true,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--version" && argv[i + 1]) {
      opts.version = argv[++i].trim();
    } else if (arg === "--dir" && argv[i + 1]) {
      opts.dirs.push(argv[++i]);
    } else if (arg === "--stack" && argv[i + 1]) {
      opts.stack = argv[++i];
    } else if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--no-snippet") {
      opts.snippet = false;
    } else if (!arg.startsWith("-")) {
      opts.frames.push(arg);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

/**
 * Extract `{ fn, file, basename, line, column }` from Chrome/V8, Safari/Firefox,
 * or bare `file:line:col` stack lines. Returns null if the line has no JS frame.
 */
export function parseStackFrame(rawLine) {
  const line = String(rawLine ?? "").trim();
  if (!line) {
    return null;
  }

  // Chrome/V8: "at fn (https://.../assets/foo.js:1:234)" or "at https://.../foo.js:1:234"
  const v8Match =
    line.match(/^at\s+(?:async\s+)?(?:(.+?)\s+\()?((?:https?:\/\/|\/|\.\/)?[^\s()]+?\.(?:m?js|cjs)):(\d+):(\d+)\)?$/) ??
    line.match(/^at\s+(?:async\s+)?(?:(.+?)\s+\()?([^\s():]+?\.(?:m?js|cjs)):(\d+):(\d+)\)?$/);
  if (v8Match) {
    const [, fn, file, ln, col] = v8Match;
    return buildFrame(fn || "", file, Number(ln), Number(col), line);
  }

  // Safari / Firefox: "fn@https://.../assets/foo.js:1:234" or "@https://.../foo.js:1:234"
  const webkitMatch = line.match(
    /^([^@\s]*)@((?:https?:\/\/|\/|\.\/)?[^\s]+?\.(?:m?js|cjs)):(\d+):(\d+)$/,
  );
  if (webkitMatch) {
    const [, fn, file, ln, col] = webkitMatch;
    return buildFrame(fn || "", file, Number(ln), Number(col), line);
  }

  // Bare location: "assets/index-abc.js:3:36557" or "https://.../index-abc.js:3:36557"
  const bareMatch = line.match(
    /^((?:https?:\/\/|\/|\.\/)?[^\s]+?\.(?:m?js|cjs)):(\d+):(\d+)$/,
  );
  if (bareMatch) {
    const [, file, ln, col] = bareMatch;
    return buildFrame("", file, Number(ln), Number(col), line);
  }

  return null;
}

function buildFrame(fn, file, line, column, raw) {
  let cleanPath = file;
  try {
    if (/^https?:\/\//i.test(file)) {
      cleanPath = new URL(file).pathname;
    }
  } catch {
    // Keep raw file string if URL parsing fails.
  }
  cleanPath = cleanPath.split(/[?#]/, 1)[0];
  return {
    fn,
    file,
    basename: path.posix.basename(cleanPath.replace(/\\/g, "/")),
    line,
    column,
    raw,
  };
}

export function discoverSearchDirs(version, explicitDirs = [], repoRoot = REPO_ROOT) {
  const candidates = [];
  for (const dir of explicitDirs) {
    candidates.push(path.resolve(dir));
  }
  if (version) {
    const shortVer = version.slice(0, 7);
    candidates.push(
      path.join(repoRoot, ".local-dev", "sourcemaps", version),
      path.join(repoRoot, ".local-dev", "sourcemaps", shortVer),
    );
    // If invoked from inside a git worktree (e.g. <main>/.local-dev/<wt>), also check main repo's .local-dev/sourcemaps.
    const parentLocalDev = path.resolve(repoRoot, "..", "sourcemaps");
    candidates.push(
      path.join(parentLocalDev, version),
      path.join(parentLocalDev, shortVer),
    );
  }
  candidates.push(
    path.join(repoRoot, "frontend", "dist", "assets"),
    path.join(repoRoot, "frontend", "dist"),
  );

  const seen = new Set();
  return candidates.filter((dir) => {
    const norm = path.normalize(dir);
    if (seen.has(norm)) return false;
    seen.add(norm);
    return fs.existsSync(norm) && fs.statSync(norm).isDirectory();
  });
}

export function buildSourceMapIndex(dirs) {
  const index = new Map();
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!entry.isFile() || !entry.name.endsWith(".map")) {
        continue;
      }
      const jsName = entry.name.slice(0, -4);
      if (!index.has(jsName)) {
        index.set(jsName, fullPath);
      }
    }
  };
  for (const dir of dirs) {
    if (fs.existsSync(dir)) {
      walk(dir);
    }
  }
  return index;
}

function loadSourceMap(mapPath, cache) {
  if (cache.has(mapPath)) {
    return cache.get(mapPath);
  }
  const payload = JSON.parse(fs.readFileSync(mapPath, "utf8"));
  const map = new SourceMap(payload);
  const entry = { map, payload };
  cache.set(mapPath, entry);
  return entry;
}

function normalizeSourcePath(sourcePath) {
  if (!sourcePath) return "";
  return sourcePath
    .replace(/\\/g, "/")
    .replace(/^(?:\.\.\/)+/, "")
    .replace(/^webpack:\/\/[^/]*\//, "");
}

function extractSnippet(payload, originalFileName, line1Based) {
  if (!Array.isArray(payload.sources) || !Array.isArray(payload.sourcesContent)) {
    return null;
  }
  const idx = payload.sources.indexOf(originalFileName);
  if (idx < 0) return null;
  const content = payload.sourcesContent[idx];
  if (typeof content !== "string") return null;
  const lines = content.split(/\r?\n/);
  const target = lines[line1Based - 1];
  return typeof target === "string" ? target.trim().slice(0, 160) : null;
}

export function resolveFrame(frame, mapIndex, cache = new Map(), includeSnippet = true) {
  const mapPath = mapIndex.get(frame.basename);
  if (!mapPath) {
    return {
      ...frame,
      resolved: false,
      reason: `No sourcemap found for ${frame.basename}`,
    };
  }

  const { map, payload } = loadSourceMap(mapPath, cache);
  const origin =
    typeof map.findOrigin === "function"
      ? map.findOrigin(frame.line, frame.column)
      : {};

  let originalFile = origin?.fileName || "";
  let originalLine = typeof origin?.lineNumber === "number" ? origin.lineNumber : null;
  let originalColumn =
    typeof origin?.columnNumber === "number" ? origin.columnNumber : null;
  let originalName = origin?.name || "";

  if (!originalFile) {
    const entry = map.findEntry(
      Math.max(0, frame.line - 1),
      Math.max(0, frame.column - 1),
    );
    if (entry && entry.originalSource) {
      originalFile = entry.originalSource;
      originalLine = entry.originalLine + 1;
      originalColumn = entry.originalColumn + 1;
      originalName = entry.name || "";
    }
  }

  if (!originalFile || originalLine === null) {
    return {
      ...frame,
      resolved: false,
      mapPath,
      reason: `No mapping entry for ${frame.basename}:${frame.line}:${frame.column}`,
    };
  }

  return {
    ...frame,
    resolved: true,
    mapPath,
    originalFile: normalizeSourcePath(originalFile),
    originalLine,
    originalColumn: originalColumn ?? 1,
    originalName,
    snippet: includeSnippet
      ? extractSnippet(payload, originalFile, originalLine)
      : null,
  };
}

export function resolveStackTrace(stackText, mapIndex, options = {}) {
  const cache = options.cache ?? new Map();
  const includeSnippet = options.snippet !== false;
  const normalized = String(stackText ?? "").replace(/\\n/g, "\n");
  const lines = normalized.split(/\r?\n/);
  return lines.map((line) => {
    const frame = parseStackFrame(line);
    if (!frame) {
      return { raw: line, isFrame: false };
    }
    return {
      isFrame: true,
      ...resolveFrame(frame, mapIndex, cache, includeSnippet),
    };
  });
}

function formatResolvedLine(item) {
  if (!item.isFrame) {
    return item.raw;
  }
  if (!item.resolved) {
    return `  ${item.raw}  [unresolved: ${item.reason}]`;
  }
  const fnLabel = item.originalName || item.fn || "<anonymous>";
  const loc = `${item.originalFile}:${item.originalLine}:${item.originalColumn}`;
  const snippetPart = item.snippet ? `\n      > ${item.snippet}` : "";
  return `  at ${fnLabel} (${loc})  [from ${item.basename}:${item.line}:${item.column}]${snippetPart}`;
}

function parseInputRecords(rawInput, defaultVersion) {
  const trimmed = rawInput.trim();
  if (!trimmed) return [];
  const lines = trimmed.split(/\r?\n/).filter(Boolean);
  const jsonRecords = [];
  let allJson = true;
  for (const line of lines) {
    if (!line.trim().startsWith("{")) {
      allJson = false;
      break;
    }
    try {
      const obj = JSON.parse(line);
      if (obj && typeof obj === "object" && ("errorStack" in obj || "errorMessage" in obj)) {
        jsonRecords.push({
          version: String(obj.appVersion || defaultVersion || ""),
          header: [
            obj._time ? `[${obj._time}]` : "",
            obj.route ? `route=${obj.route}` : "",
            obj.appVersion ? `appVersion=${obj.appVersion}` : "",
            obj.errorName || obj.errorMessage
              ? `${obj.errorName || "Error"}: ${obj.errorMessage || ""}`
              : "",
          ]
            .filter(Boolean)
            .join(" "),
          stack: String(obj.errorStack || ""),
        });
      } else {
        allJson = false;
        break;
      }
    } catch {
      allJson = false;
      break;
    }
  }
  if (allJson && jsonRecords.length > 0) {
    return jsonRecords;
  }
  return [{ version: defaultVersion, header: "", stack: rawInput }];
}

function readStdinIfPiped() {
  if (process.stdin.isTTY) {
    return "";
  }
  return fs.readFileSync(0, "utf8");
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    usage();
    process.exit(0);
  }

  const rawText =
    opts.stack ||
    (opts.frames.length > 0 ? opts.frames.join("\n") : readStdinIfPiped());

  if (!rawText.trim()) {
    usage();
    process.exit(1);
  }

  const records = parseInputRecords(rawText, opts.version);
  const cache = new Map();
  const outputs = [];

  for (const rec of records) {
    const dirs = discoverSearchDirs(rec.version || opts.version, opts.dirs);
    const mapIndex = buildSourceMapIndex(dirs);
    const resolved = resolveStackTrace(rec.stack, mapIndex, {
      cache,
      snippet: opts.snippet,
    });
    outputs.push({
      version: rec.version || opts.version || null,
      header: rec.header,
      searchDirs: dirs,
      mapCount: mapIndex.size,
      lines: resolved,
    });
  }

  if (opts.json) {
    console.log(JSON.stringify(outputs.length === 1 ? outputs[0] : outputs, null, 2));
    return;
  }

  for (const out of outputs) {
    if (out.header) {
      console.log(`\n=== ${out.header} ===`);
    }
    if (out.mapCount === 0) {
      console.warn(
        `[warn] No .map files found (searched: ${out.searchDirs.join(", ") || "none"})`,
      );
    }
    for (const line of out.lines) {
      console.log(formatResolvedLine(line));
    }
  }
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntrypoint) {
  main();
}
