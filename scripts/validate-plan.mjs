#!/usr/bin/env node
// Zero-dependency deterministic ExecutionPlan validator CLI for agy-ticket-flow.

import * as fs from "node:fs";
import * as path from "node:path";
import { resolveFlowConfig } from "../core/config.mjs";
import { checkGitCleanForWorktree, validatePlan } from "../core/plan-validator.mjs";
import { scanSkillCatalog } from "../core/skill-index.mjs";

function runSelfTest() {
  const validPlan = {
    ticketId: "T-SELF-1",
    sizing: "M",
    needPlanRedteam: false,
    sharedContractFiles: ["src/types.ts"],
    tasks: [
      {
        key: "freeze-types",
        title: "Freeze shared types",
        agentSlot: "worker",
        dependsOn: [],
        worktree: false,
        writeBoundaries: ["src/types.ts"],
        readHints: [],
        skills: { mandatory: [], optional: [] },
        verifyCommands: ["npm test"],
        expectedOutput: "artifact:freeze-types.md",
      },
      {
        key: "impl-a",
        title: "Implement A",
        agentSlot: "worker",
        dependsOn: ["freeze-types"],
        worktree: true,
        writeBoundaries: ["src/a.ts"],
        readHints: ["src/types.ts"],
        skills: { mandatory: [], optional: [] },
        verifyCommands: ["npm test"],
        expectedOutput: "artifact:impl-a.md",
      },
      {
        key: "impl-b",
        title: "Implement B",
        agentSlot: "worker",
        dependsOn: ["freeze-types"],
        worktree: true,
        writeBoundaries: ["src/b.ts"],
        readHints: ["src/types.ts"],
        skills: { mandatory: [], optional: [] },
        verifyCommands: ["npm test"],
        expectedOutput: "artifact:impl-b.md",
      },
    ],
    reviewPlan: { reviewerSkills: [], redteamSkills: [] },
  };

  const okRes = validatePlan(validPlan, null, { skillPolicy: { maxDynamicSkillsPerAgent: 4 } });
  if (!okRes.ok || okRes.topoLayers.length !== 2) {
    throw new Error(`Self-test failed on valid plan: ${JSON.stringify(okRes)}`);
  }

  const badPlan = structuredClone(validPlan);
  badPlan.tasks[2].worktree = false;
  badPlan.tasks[2].writeBoundaries = ["src/a.ts"];
  const badRes = validatePlan(badPlan, null, { skillPolicy: { maxDynamicSkillsPerAgent: 4 } });
  const codes = new Set(badRes.errors.map((e) => e.code));
  if (badRes.ok || !codes.has("PARALLEL_WITHOUT_WORKTREE") || !codes.has("WRITE_BOUNDARY_OVERLAP")) {
    throw new Error(`Self-test failed on invalid parallel plan: ${JSON.stringify(badRes)}`);
  }

  console.log(JSON.stringify({ ok: true, selfTest: "passed", planDigest: okRes.planDigest }, null, 2));
}

function main() {
  const argv = process.argv.slice(2);
  if (argv.includes("--self-test")) {
    runSelfTest();
    return;
  }

  const checkGit = argv.includes("--check-git");
  const skipCatalog = argv.includes("--no-catalog");
  const trusted = argv.includes("--trusted");
  const cwdFlagIdx = argv.indexOf("--cwd");
  const cwd = cwdFlagIdx !== -1 && argv[cwdFlagIdx + 1] ? path.resolve(argv[cwdFlagIdx + 1]) : process.cwd();
  const positional = argv.filter((arg, idx) => !arg.startsWith("--") && idx !== cwdFlagIdx + 1);

  if (positional.length === 0) {
    console.error("Usage: node scripts/validate-plan.mjs <plan.json> [--cwd <dir>] [--trusted] [--check-git] [--no-catalog] | --self-test");
    process.exit(2);
  }

  const planPath = path.resolve(positional[0]);
  const plan = JSON.parse(fs.readFileSync(planPath, "utf8"));
  const config = resolveFlowConfig(cwd, trusted);
  const catalog = skipCatalog ? null : scanSkillCatalog(cwd, config);
  const result = validatePlan(plan, catalog, config, { cwd });
  const gitStatus = checkGit ? checkGitCleanForWorktree(cwd) : undefined;

  console.log(JSON.stringify({ ...result, ...(gitStatus ? { gitWorktreeStatus: gitStatus } : {}) }, null, 2));
  process.exit(result.ok ? 0 : 1);
}

main();
