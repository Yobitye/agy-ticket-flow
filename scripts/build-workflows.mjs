#!/usr/bin/env node
// Assembles standalone Antigravity run_workflow Python scripts from:
//   - fast:     workflows/_prelude.py + workflows/templates/fast.py
//   - standard: workflows/_prelude.py + workflows/_dag_engine.py + workflows/templates/standard.py
//   - strict:   workflows/_prelude.py + workflows/_dag_engine.py + workflows/templates/strict.py
// Supports `--check` for byte-for-byte reproducibility verification.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOWS_DIR = path.join(ROOT, "workflows");
const PRELUDE_PATH = path.join(WORKFLOWS_DIR, "_prelude.py");
const DAG_ENGINE_PATH = path.join(WORKFLOWS_DIR, "_dag_engine.py");
const TEMPLATES_DIR = path.join(WORKFLOWS_DIR, "templates");
const PRESETS = [
  { name: "fast", includeDagEngine: false },
  { name: "standard", includeDagEngine: true },
  { name: "strict", includeDagEngine: true },
];

function assemble(preset, prelude, dagEngine, template) {
  const sources = preset.includeDagEngine
    ? `workflows/_prelude.py + workflows/_dag_engine.py + workflows/templates/${preset.name}.py`
    : `workflows/_prelude.py + workflows/templates/${preset.name}.py`;
  const header = [
    `# AUTO-GENERATED FILE — DO NOT EDIT DIRECTLY.`,
    `# Source: ${sources}`,
    `# Rebuild: node ./scripts/build-workflows.mjs`,
    "",
  ].join("\n");

  const sections = [prelude.trimEnd()];
  if (preset.includeDagEngine) {
    sections.push(`# === SHARED DAG ENGINE ===\n\n${dagEngine.trimEnd()}`);
  }
  sections.push(`# === PRESET: ${preset.name} ===\n\n${template.trimEnd()}`);
  return `${header}${sections.join("\n\n")}\n`;
}

function main() {
  const checkMode = process.argv.includes("--check");
  const prelude = fs.readFileSync(PRELUDE_PATH, "utf8");
  const dagEngine = fs.readFileSync(DAG_ENGINE_PATH, "utf8");
  const mismatched = [];

  for (const preset of PRESETS) {
    const templatePath = path.join(TEMPLATES_DIR, `${preset.name}.py`);
    const outputPath = path.join(WORKFLOWS_DIR, `${preset.name}.py`);
    const template = fs.readFileSync(templatePath, "utf8");
    const expected = assemble(preset, prelude, dagEngine, template);

    if (checkMode) {
      const actual = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8") : null;
      if (actual !== expected) {
        mismatched.push(`workflows/${preset.name}.py`);
      }
    } else {
      fs.writeFileSync(outputPath, expected, "utf8");
    }
  }

  if (checkMode) {
    if (mismatched.length > 0) {
      console.error(`Mismatch in generated workflow scripts: ${mismatched.join(", ")}. Run: npm run build:workflows`);
      process.exit(1);
    }
    console.log("OK: workflows/fast.py, workflows/standard.py, workflows/strict.py match _prelude.py + _dag_engine.py + templates/*.py byte-for-byte.");
    return;
  }

  console.log("Built workflows/fast.py, workflows/standard.py, workflows/strict.py.");
}

main();
