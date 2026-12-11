#!/usr/bin/env node
// Assembles standalone Antigravity run_workflow Python scripts from
// workflows/_prelude.py + workflows/templates/{fast,standard,strict}.py.
// Supports `--check` for byte-for-byte reproducibility verification.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOWS_DIR = path.join(ROOT, "workflows");
const PRELUDE_PATH = path.join(WORKFLOWS_DIR, "_prelude.py");
const TEMPLATES_DIR = path.join(WORKFLOWS_DIR, "templates");
const PRESETS = ["fast", "standard", "strict"];

function assemble(preset, prelude, template) {
  const header = [
    `# AUTO-GENERATED FILE — DO NOT EDIT DIRECTLY.`,
    `# Source: workflows/_prelude.py + workflows/templates/${preset}.py`,
    `# Rebuild: node ./scripts/build-workflows.mjs`,
    "",
  ].join("\n");
  return `${header}${prelude.trimEnd()}\n\n# === PRESET: ${preset} ===\n\n${template.trimEnd()}\n`;
}

function main() {
  const checkMode = process.argv.includes("--check");
  const prelude = fs.readFileSync(PRELUDE_PATH, "utf8");
  const mismatched = [];

  for (const preset of PRESETS) {
    const templatePath = path.join(TEMPLATES_DIR, `${preset}.py`);
    const outputPath = path.join(WORKFLOWS_DIR, `${preset}.py`);
    const template = fs.readFileSync(templatePath, "utf8");
    const expected = assemble(preset, prelude, template);

    if (checkMode) {
      const actual = fs.existsSync(outputPath) ? fs.readFileSync(outputPath, "utf8") : null;
      if (actual !== expected) {
        mismatched.push(`workflows/${preset}.py`);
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
    console.log("OK: workflows/fast.py, workflows/standard.py, workflows/strict.py match _prelude.py + templates/*.py byte-for-byte.");
    return;
  }

  console.log("Built workflows/fast.py, workflows/standard.py, workflows/strict.py.");
}

main();
