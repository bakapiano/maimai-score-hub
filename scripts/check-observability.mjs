#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const VLG_ROOT = path.join(REPO_ROOT, "deploy", "observability", "vlg");
const DASHBOARD_DIR = path.join(
  VLG_ROOT,
  "grafana",
  "provisioning",
  "dashboards",
  "json",
);

const errors = [];

function fail(file, msg) {
  errors.push(`${path.relative(REPO_ROOT, file)}: ${msg}`);
}

function collectPanels(panels, out = []) {
  if (!Array.isArray(panels)) return out;
  for (const p of panels) {
    if (!p || typeof p !== "object") continue;
    out.push(p);
    if (Array.isArray(p.panels)) {
      collectPanels(p.panels, out);
    }
  }
  return out;
}

function validateDashboards() {
  if (!fs.existsSync(DASHBOARD_DIR)) {
    fail(DASHBOARD_DIR, "dashboard directory missing");
    return 0;
  }
  const files = fs
    .readdirSync(DASHBOARD_DIR)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .map((f) => path.join(DASHBOARD_DIR, f));

  if (files.length === 0) {
    fail(DASHBOARD_DIR, "no dashboard JSON files found");
    return 0;
  }

  const seenUids = new Map();

  for (const file of files) {
    let data;
    try {
      data = JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      fail(file, `invalid JSON: ${err.message}`);
      continue;
    }

    if (typeof data.uid !== "string" || !data.uid.trim()) {
      fail(file, "missing non-empty top-level `uid`");
    } else if (seenUids.has(data.uid)) {
      fail(
        file,
        `duplicate dashboard uid "${data.uid}" (already used in ${seenUids.get(data.uid)})`,
      );
    } else {
      seenUids.set(data.uid, path.basename(file));
    }

    if (typeof data.title !== "string" || !data.title.trim()) {
      fail(file, "missing non-empty top-level `title`");
    }
    if (
      !data.time ||
      typeof data.time.from !== "string" ||
      typeof data.time.to !== "string"
    ) {
      fail(file, "missing top-level `time.from` / `time.to`");
    }
    if (!Array.isArray(data.panels) || data.panels.length === 0) {
      fail(file, "top-level `panels` must be a non-empty array");
      continue;
    }

    const allPanels = collectPanels(data.panels);
    const seenPanelIds = new Set();

    for (const panel of allPanels) {
      const label = `panel id=${panel.id ?? "?"} (${panel.title ?? panel.type ?? "untitled"})`;
      if (typeof panel.id !== "number" || !Number.isInteger(panel.id)) {
        fail(file, `${label}: missing integer id`);
      } else if (seenPanelIds.has(panel.id)) {
        fail(file, `${label}: duplicate panel id ${panel.id}`);
      } else {
        seenPanelIds.add(panel.id);
      }

      if (typeof panel.type !== "string" || !panel.type.trim()) {
        fail(file, `${label}: missing panel type`);
      }

      const gp = panel.gridPos;
      if (
        !gp ||
        typeof gp.x !== "number" ||
        typeof gp.y !== "number" ||
        typeof gp.w !== "number" ||
        typeof gp.h !== "number"
      ) {
        fail(file, `${label}: missing numeric gridPos {x,y,w,h}`);
      } else if (gp.x < 0 || gp.w <= 0 || gp.h <= 0 || gp.x + gp.w > 24) {
        fail(
          file,
          `${label}: invalid gridPos (${JSON.stringify(gp)}; must satisfy x>=0, w>0, h>0, x+w<=24)`,
        );
      }

      if (panel.type !== "row" && Array.isArray(panel.targets)) {
        const seenRefIds = new Set();
        for (const t of panel.targets) {
          if (!t || typeof t.refId !== "string" || !t.refId.trim()) {
            fail(file, `${label}: target missing refId`);
          } else if (seenRefIds.has(t.refId)) {
            fail(file, `${label}: duplicate target refId "${t.refId}"`);
          } else {
            seenRefIds.add(t.refId);
          }
          if (
            panel.datasource?.type === "prometheus" &&
            (typeof t?.expr !== "string" || !t.expr.trim())
          ) {
            fail(file, `${label}: prometheus target ${t?.refId ?? "?"} missing expr`);
          }
        }
      }
    }
  }

  return files.length;
}

function collectYamlFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectYamlFiles(full, out);
    } else if (entry.isFile() && /\.(ya?ml)$/i.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

async function validateYamlFiles() {
  const yamlFiles = collectYamlFiles(VLG_ROOT).sort();
  if (yamlFiles.length === 0) return 0;

  // Prefer local yaml parser from backend/node_modules if installed; fallback to python3 PyYAML.
  const backendYamlPkg = path.join(
    REPO_ROOT,
    "backend",
    "node_modules",
    "yaml",
    "dist",
    "index.js",
  );
  if (fs.existsSync(backendYamlPkg)) {
    const yamlMod = await import(`file://${backendYamlPkg.replace(/\\/g, "/")}`);
    for (const file of yamlFiles) {
      try {
        yamlMod.parse(fs.readFileSync(file, "utf8"));
      } catch (err) {
        fail(file, `invalid YAML: ${err.message}`);
      }
    }
    return yamlFiles.length;
  }

  const pyCmd = process.platform === "win32" ? "python" : "python3";
  const pyCheck = spawnSync(
    pyCmd,
    [
      "-c",
      `
import sys, yaml
for p in sys.argv[1:]:
    with open(p, 'r', encoding='utf-8') as f:
        yaml.safe_load(f)
`,
      ...yamlFiles,
    ],
    { encoding: "utf8" },
  );
  if (pyCheck.error) {
    console.warn(
      "[WARN] Skipping YAML parse check (neither backend/node_modules/yaml nor python3+PyYAML found)",
    );
    return 0;
  }
  if (pyCheck.status !== 0) {
    fail(VLG_ROOT, `YAML validation failed:\n${pyCheck.stderr || pyCheck.stdout}`);
  }
  return yamlFiles.length;
}

const dashboardCount = validateDashboards();
const yamlCount = await validateYamlFiles();

if (errors.length > 0) {
  console.error("❌ Observability validation failed:");
  for (const e of errors) {
    console.error(`  - ${e}`);
  }
  process.exit(1);
}

console.log(
  `✅ Observability validation passed (${dashboardCount} Grafana dashboard JSONs, ${yamlCount} YAML configs)`,
);
