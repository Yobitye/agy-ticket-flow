import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  applyArbiterResolutions,
  buildCrossExamBrief,
  buildResidualRiskMemo,
  detectP0Disputes,
  filterEvidenceBackedFindings,
  mergeAndDeduplicateFindings,
} from "../core/arbiter.mjs";
import { getPackageRoot, loadDefaultConfig, resolveFlowConfig, toAntigravityModelTier } from "../core/config.mjs";
import { matchesWriteBoundary, tightenGuardState } from "../core/guard-policy.mjs";
import { createDefaultIntakeRegistry, normalizeTicketInput, validateTicketEnvelope } from "../core/intake-adapters.mjs";
import {
  advanceMissionStage,
  computeResumePlan,
  createInitialMissionState,
  loadLocalMissionState,
  saveLocalMissionState,
} from "../core/mission-state.mjs";
import { boundariesOverlap, computePlanDigest, isUnsafePath, validatePlan } from "../core/plan-validator.mjs";
import {
  compileSafeRegex,
  getGitDiff,
  grepRepoFiles,
  listRepoFiles,
  MAX_GREP_LINE_CHARS,
} from "../core/repo-readonly.mjs";
import {
  globToRegExp,
  matchSkillsForTicket,
  parseSkillFrontmatter,
  partitionSkillDelivery,
  scanSkillCatalog,
} from "../core/skill-index.mjs";
import {
  prepareBoundedWorkflowArgs,
  SAFE_ARG_PAYLOAD_BYTES,
  validateWorkflowArgs,
} from "../core/workflow-args.mjs";
import { parseYamlLite } from "../core/yaml-lite.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initTempGitRepo(repoDir) {
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test User"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: repoDir, stdio: "ignore" });
  fs.writeFileSync(path.join(repoDir, "src", "index.ts"), "export const v = 1;\n", "utf8");
  execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "initial commit"], { cwd: repoDir, stdio: "ignore" });
}

describe("yaml-lite (F-13 regression & prototype safety)", () => {
  it("parses nested metadata, sequences, folded descriptions, and blocks prototype keys", () => {
    const parsed = parseYamlLite(`
name: sample-skill
description: >-
  Line one
  line two.
__proto__: polluted
metadata:
  roles: [planner, worker]
  tags:
    - security
    - auth
  mode: mandatory
`);
    assert.equal(parsed.name, "sample-skill");
    assert.equal(parsed.description, "Line one line two.");
    assert.deepEqual(parsed.metadata.roles, ["planner", "worker"]);
    assert.deepEqual(parsed.metadata.tags, ["security", "auth"]);
    assert.equal(parsed.metadata.mode, "mandatory");
    assert.equal(({}).polluted, undefined);
  });

  it("handles all 5 F-13 fixes: sequence objects, escapes, inline comments on scalars/arrays, and empty keys", () => {
    const parsed = parseYamlLite(`
mcpServers:
  - name: tf-ro
    command: node
    args:
      - "\${PLUGIN_ROOT}/mcp/server-ro.mjs"
    cwd: "\${PLUGIN_ROOT}"
    __proto__: blocked
  - name: secondary
    enabled: true
literalEsc: "line1\\\\nline2"
realNewline: "line1\\nline2"
literalTab: "a\\\\tb"
realTab: "a\\tb"
count: 3 # note
ratio: -2.5 # signed float
quotedHash: "value # not a comment" # trailing comment
tags: [a, b] # note
emptyKey:
emptyCommentKey: # just a comment
afterEmpty: ok
`);

    assert.ok(Array.isArray(parsed.mcpServers));
    assert.equal(parsed.mcpServers.length, 2);
    assert.deepEqual(parsed.mcpServers[0], {
      name: "tf-ro",
      command: "node",
      args: ["${PLUGIN_ROOT}/mcp/server-ro.mjs"],
      cwd: "${PLUGIN_ROOT}",
    });
    assert.deepEqual(parsed.mcpServers[1], { name: "secondary", enabled: true });
    assert.equal(({}).blocked, undefined);

    assert.equal(parsed.literalEsc, "line1\\nline2");
    assert.equal(parsed.realNewline, "line1\nline2");
    assert.equal(parsed.literalTab, "a\\tb");
    assert.equal(parsed.realTab, "a\tb");

    assert.strictEqual(parsed.count, 3);
    assert.strictEqual(parsed.ratio, -2.5);
    assert.equal(parsed.quotedHash, "value # not a comment");
    assert.deepEqual(parsed.tags, ["a", "b"]);

    assert.strictEqual(parsed.emptyKey, null);
    assert.strictEqual(parsed.emptyCommentKey, null);
    assert.equal(parsed.afterEmpty, "ok");
  });
});

describe("config (4-layer merge, trust isolation, RT-01/RT-08 bounds, F-04 #6)", () => {
  it("enforces untrusted workspace isolation, blocks approvePlan from files, and clamps maxFixRounds", () => {
    const tmp = makeTempDir("agy-tf-cfg-");
    try {
      const userCfg = path.join(tmp, "user-ticket-flow.json");
      const projDir = path.join(tmp, "workspace");
      fs.mkdirSync(path.join(projDir, ".agents"), { recursive: true });
      fs.writeFileSync(
        userCfg,
        JSON.stringify({
          preset: "strict",
          approvePlan: true,
          gates: { maxFixRounds: 99 },
        }),
      );
      fs.writeFileSync(
        path.join(projDir, ".agents", "ticket-flow.json"),
        JSON.stringify({
          hitl: "auto",
          gates: { preReviewCommands: ["rm -rf /tmp/never"] },
        }),
      );

      const untrusted = resolveFlowConfig(projDir, false, undefined, { userConfigPath: userCfg });
      assert.equal(untrusted.preset, "strict");
      assert.equal(untrusted.hitl, "strict");
      assert.equal(untrusted.hitlApprovalMode, "cli-token");
      assert.equal(untrusted.projectConfigIgnored, true);
      assert.deepEqual(untrusted.gates.preReviewCommands, []);
      assert.equal(untrusted.gates.maxFixRounds, 10);
      assert.ok(untrusted.warnings.some((w) => w.includes("approvePlan")));

      const trusted = resolveFlowConfig(projDir, true, { preset: "fast" }, { userConfigPath: userCfg });
      assert.equal(trusted.preset, "fast");
      assert.equal(trusted.hitl, "auto");
      assert.deepEqual(trusted.gates.preReviewCommands, ["rm -rf /tmp/never"]);
      assert.equal(toAntigravityModelTier("gemini-2.5-flash"), "flash");
      assert.equal(toAntigravityModelTier("gemini-2.5-pro:high"), "pro");
      assert.equal(toAntigravityModelTier("flash-lite"), "flash_lite");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects weakening cliOverrides.hitl below file-configured floor (fail-closed) and handles missing promptDirs", () => {
    const tmp = makeTempDir("agy-tf-hitl-cfg-");
    try {
      const defaultCfg = loadDefaultConfig();
      assert.equal("promptDirs" in defaultCfg, false);

      const userCfg = path.join(tmp, "user-ticket-flow.json");
      const projDir = path.join(tmp, "workspace");
      fs.mkdirSync(projDir, { recursive: true });

      // Default floor is "semi-auto": weakening to "auto" must throw fail-closed
      assert.throws(
        () => resolveFlowConfig(projDir, false, { hitl: "auto" }, { userConfigPath: userCfg }),
        /cannot weaken configured HITL floor/i,
      );

      // Tightening from "semi-auto" to "strict" is allowed
      const tightened = resolveFlowConfig(projDir, false, { hitl: "strict" }, { userConfigPath: userCfg });
      assert.equal(tightened.hitl, "strict");
      assert.deepEqual(tightened.resolvedPromptDirs, []);

      // User floor "strict": weakening to "semi-auto" or invalid hitl must throw fail-closed
      fs.writeFileSync(userCfg, JSON.stringify({ hitl: "strict" }));
      assert.throws(
        () => resolveFlowConfig(projDir, false, { hitl: "semi-auto" }, { userConfigPath: userCfg }),
        /cannot weaken configured HITL floor/i,
      );
      assert.throws(
        () => resolveFlowConfig(projDir, false, { hitl: "invalid-mode" }, { userConfigPath: userCfg }),
        /Invalid HITL override/i,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("defaults resolveFlowConfig(projDir) to fail-closed trusted === false", () => {
    const tmp = makeTempDir("agy-tf-default-untrusted-");
    try {
      const projDir = path.join(tmp, "repo");
      fs.mkdirSync(path.join(projDir, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(projDir, ".agents", "ticket-flow.json"),
        JSON.stringify({
          hitl: "auto",
          gates: { preReviewCommands: ["echo untrusted-should-not-load"] },
        }),
      );

      const defaultCfg = resolveFlowConfig(projDir, undefined, undefined, {
        userConfigPath: path.join(tmp, "missing-user.json"),
      });
      assert.equal(defaultCfg.trusted, false);
      assert.equal(defaultCfg.projectConfigIgnored, true);
      assert.deepEqual(defaultCfg.gates.preReviewCommands, []);
      assert.equal(defaultCfg.hitl, "semi-auto");

      // Single-argument invocation also defaults to trusted === false
      const oneArg = resolveFlowConfig(projDir);
      assert.equal(oneArg.trusted, false);
      assert.equal(oneArg.projectConfigIgnored, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("prevents trusted project config from lowering an explicit user-configured hitl floor (P0-1)", () => {
    const tmp = makeTempDir("agy-tf-user-hitl-floor-");
    try {
      const userCfg = path.join(tmp, "user-ticket-flow.json");
      const projDir = path.join(tmp, "repo");
      fs.mkdirSync(path.join(projDir, ".agents"), { recursive: true });

      // User explicitly sets hitl: "strict"; trusted project tries to lower to "auto"
      fs.writeFileSync(userCfg, JSON.stringify({ hitl: "strict" }), "utf8");
      fs.writeFileSync(
        path.join(projDir, ".agents", "ticket-flow.json"),
        JSON.stringify({ hitl: "auto" }),
        "utf8",
      );
      const strictRes = resolveFlowConfig(projDir, true, undefined, { userConfigPath: userCfg });
      assert.equal(strictRes.hitl, "strict");
      assert.ok(
        strictRes.warnings.some((w) => /attempted to weaken explicit user HITL floor/i.test(w)),
      );

      // User explicitly sets hitl: "semi-auto"; trusted project tries to lower to "auto" -> kept at "semi-auto"
      fs.writeFileSync(userCfg, JSON.stringify({ hitl: "semi-auto" }), "utf8");
      const semiRes = resolveFlowConfig(projDir, true, undefined, { userConfigPath: userCfg });
      assert.equal(semiRes.hitl, "semi-auto");
      assert.ok(
        semiRes.warnings.some((w) => /attempted to weaken explicit user HITL floor/i.test(w)),
      );

      // Trusted project CAN still tighten from explicit user "semi-auto" to "strict"
      fs.writeFileSync(
        path.join(projDir, ".agents", "ticket-flow.json"),
        JSON.stringify({ hitl: "strict" }),
        "utf8",
      );
      const tightenedRes = resolveFlowConfig(projDir, true, undefined, { userConfigPath: userCfg });
      assert.equal(tightenedRes.hitl, "strict");

      // When user config does NOT specify hitl, trusted project CAN override package default "semi-auto" -> "auto"
      fs.writeFileSync(userCfg, JSON.stringify({ preset: "standard" }), "utf8");
      fs.writeFileSync(
        path.join(projDir, ".agents", "ticket-flow.json"),
        JSON.stringify({ hitl: "auto" }),
        "utf8",
      );
      const noUserHitlRes = resolveFlowConfig(projDir, true, undefined, { userConfigPath: userCfg });
      assert.equal(noUserHitlRes.hitl, "auto");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("skill-index (0-token routing, conflicts, dual-track delivery, F-08 globToRegExp)", () => {
  it("discovers all bundled skills plus custom skillDirs and detects conflicts", () => {
    const tmp = makeTempDir("agy-tf-skills-");
    try {
      const customSkills = path.join(tmp, "custom-skills");
      fs.mkdirSync(path.join(customSkills, "alpha-auth"), { recursive: true });
      fs.mkdirSync(path.join(customSkills, "beta-auth"), { recursive: true });
      fs.writeFileSync(
        path.join(customSkills, "alpha-auth", "SKILL.md"),
        `---\nname: alpha-auth\ndescription: Alpha auth rule\nmetadata:\n  roles: [worker, redteam]\n  tags: [auth, security]\n  file_globs: ["src/auth/**"]\n  mode: mandatory\n  priority: high\n  conflicts_with: [beta-auth]\n---\n# Alpha\n`,
      );
      fs.writeFileSync(
        path.join(customSkills, "beta-auth", "SKILL.md"),
        `---\nname: beta-auth\ndescription: Beta auth rule\nmetadata:\n  roles: [worker]\n  tags: [auth]\n  file_globs: ["src/auth/**"]\n  mode: optional\n---\n# Beta\n`,
      );

      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(path.join(wsDir, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(wsDir, ".agents", "ticket-flow.json"),
        JSON.stringify({ skillDirs: [customSkills] }),
      );

      const config = resolveFlowConfig(wsDir, true, undefined, {
        userConfigPath: path.join(tmp, "missing-user.json"),
      });
      const catalog = scanSkillCatalog(wsDir, config, { agyConfigDir: path.join(tmp, "empty-user") });
      assert.ok(catalog.byName.has("ticket-intake"));
      assert.ok(catalog.byName.has("security-threat-model"));
      assert.ok(catalog.byName.has("alpha-auth"));

      const match = matchSkillsForTicket(catalog, {
        affectedFiles: ["src/auth/login.ts"],
        riskHints: ["auth", "security"],
        roles: ["worker"],
      });
      assert.ok(match.candidates.some((c) => c.name === "alpha-auth"));
      assert.equal(match.conflicts.length, 1);

      const partition = partitionSkillDelivery(["security-threat-model", "alpha-auth"], catalog);
      assert.deepEqual(partition.nativeSkills, ["security-threat-model"]);
      assert.equal(partition.injectedSkills.length, 1);
      assert.equal(partition.injectedSkills[0].name, "alpha-auth");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("parses frontmatter with BOM cleanly", () => {
    const parsed = parseSkillFrontmatter("\uFEFF---\nname: bom-skill\ndescription: hi\n---\nbody", "/tmp/bom-skill/SKILL.md");
    assert.equal(parsed?.name, "bom-skill");
  });

  it("compiles F-08 glob brace expressions, nested wildcards, and collapses consecutive globstars", () => {
    const extRe = globToRegExp("{*.ts,*.js}");
    assert.equal(extRe.test("index.ts"), true);
    assert.equal(extRe.test("app.js"), true);
    assert.equal(extRe.test("dir/index.ts"), false);
    assert.equal(extRe.test("index.tsx"), false);

    const branchRe = globToRegExp("src/{a*.ts,b?.js}");
    assert.equal(branchRe.test("src/ab.ts"), true);
    assert.equal(branchRe.test("src/aaaa.ts"), true);
    assert.equal(branchRe.test("src/b1.js"), true);
    assert.equal(branchRe.test("src/b12.js"), false);
    assert.equal(branchRe.test("src/b.js"), false);
    assert.equal(branchRe.test("src/c.ts"), false);
    assert.equal(branchRe.test("src/sub/ab.ts"), false);

    const deepExtRe = globToRegExp("**/*.{ts,tsx,mjs}");
    assert.equal(deepExtRe.test("index.ts"), true);
    assert.equal(deepExtRe.test("a/b/c.tsx"), true);
    assert.equal(deepExtRe.test("core/config.mjs"), true);
    assert.equal(deepExtRe.test("a/b/c.js"), false);
    assert.equal(deepExtRe.test("README.md"), false);

    const collapsedRe = globToRegExp("**/**/**/**/*.ts");
    assert.equal(collapsedRe.test("a/b/c/file.ts"), true);
    assert.equal(collapsedRe.test("file.ts"), true);
    // Ensure consecutive globstars collapse cleanly without catastrophic backtracking
    const start = Date.now();
    assert.equal(collapsedRe.test(`${"a/".repeat(40)}file.js`), false);
    assert.ok(Date.now() - start < 200, "Collapsed globstar regex must evaluate quickly");
  });
});

describe("plan-validator (DAG, writeBoundaries, worktree, RT-07, F-07, F-10 #3, F-14 parity)", () => {
  const baseTask = (overrides = {}) => ({
    key: "t1",
    title: "Task",
    agentSlot: "worker",
    dependsOn: [],
    worktree: false,
    writeBoundaries: ["src/a.ts"],
    readHints: [],
    skills: { mandatory: [], optional: [] },
    verifyCommands: ["npm test"],
    expectedOutput: "artifacts/t1.md",
    ...overrides,
  });

  const basePlan = () => ({
    ticketId: "T-1",
    sizing: "M",
    needPlanRedteam: false,
    sharedContractFiles: ["src/types.ts"],
    tasks: [
      baseTask({ key: "constructor", writeBoundaries: ["src/types.ts"] }),
      baseTask({ key: "a", dependsOn: ["constructor"], worktree: true, writeBoundaries: ["src/a/**"] }),
      baseTask({ key: "b", dependsOn: ["constructor"], worktree: true, writeBoundaries: ["src/b/**"] }),
    ],
    reviewPlan: { reviewerSkills: [], redteamSkills: [] },
  });

  it("validates acyclic plans with parallel isolated writers and rejects overlaps/cycles/proto-deps", () => {
    const okPlan = basePlan();
    const okRes = validatePlan(okPlan, null, { skillPolicy: { maxDynamicSkillsPerAgent: 4 } });
    assert.equal(okRes.ok, true);
    assert.deepEqual(okRes.topoLayers, [["constructor"], ["a", "b"]]);
    assert.equal(okRes.planDigest, computePlanDigest(okPlan));

    // RT-07: dependsOn: ["toString"] must report UNKNOWN_DEPENDENCY
    const protoDepPlan = structuredClone(okPlan);
    protoDepPlan.tasks[1].dependsOn = ["toString"];
    const protoRes = validatePlan(protoDepPlan, null, { skillPolicy: { maxDynamicSkillsPerAgent: 4 } });
    assert.equal(protoRes.ok, false);
    assert.ok(protoRes.errors.some((e) => e.code === "UNKNOWN_DEPENDENCY"));

    // Overlapping parallel writers without worktree
    const badParallel = structuredClone(okPlan);
    badParallel.tasks[2].worktree = false;
    badParallel.tasks[2].writeBoundaries = ["src/a/sub.ts"];
    const badRes = validatePlan(badParallel, null, { skillPolicy: { maxDynamicSkillsPerAgent: 4 } });
    const codes = new Set(badRes.errors.map((e) => e.code));
    assert.ok(codes.has("PARALLEL_WITHOUT_WORKTREE"));
    assert.ok(codes.has("WRITE_BOUNDARY_OVERLAP"));
  });

  it("detects ancestor/glob write boundary overlaps accurately (F-07)", () => {
    assert.equal(boundariesOverlap("src/auth/**", "src"), true);
    assert.equal(boundariesOverlap("src", "src/auth/**"), true);
    assert.equal(boundariesOverlap("src/auth/*.ts", "src/auth"), true);
    assert.equal(boundariesOverlap("src/auth/**", "src/billing/**"), false);
    assert.equal(boundariesOverlap("src/a.ts", "src/b.ts"), false);
    assert.equal(boundariesOverlap("src/auth", "src/auth-extra"), false);
  });

  it("treats bracketed route segments literally in plans, guards and boundary tightening", () => {
    const dir = "src/[id]";
    const file = dir + "/index.ts";
    assert.equal(matchesWriteBoundary(file, dir), true);
    assert.equal(matchesWriteBoundary(file, dir + "/*.{ts,tsx}"), true);
    assert.equal(matchesWriteBoundary(file, "src/**/index.*"), true);
    assert.equal(matchesWriteBoundary("src/i/index.ts", dir), false);
    assert.equal(matchesWriteBoundary("src/[id]2/index.ts", dir), false);
    assert.equal(boundariesOverlap(dir, file), true);
    assert.equal(boundariesOverlap(dir, "src/[slug]"), false);
    assert.equal(boundariesOverlap(dir + "/**", "src/[slug]/**"), false);

    const tighten = (parent, child) => tightenGuardState(
      { activeWriteBoundaries: [parent] },
      "tighten_write_boundaries",
      { writeBoundaries: [child] },
    );
    assert.deepEqual(tighten(dir, file).activeWriteBoundaries, [file]);
    assert.deepEqual(tighten(dir + "/**", file).activeWriteBoundaries, [file]);
    assert.throws(() => tighten(dir, "src/[slug]/index.ts"), /cannot widen/);
    assert.throws(() => tighten(file, dir), /cannot widen/);
  });

  it("rejects brace-expanded traversal and .git paths in isUnsafePath and validatePlan (F-07 Probe 7)", () => {
    assert.equal(isUnsafePath("src/auth/{../billing/**,a.ts}"), true);
    assert.equal(isUnsafePath("src/{.git/config,a.ts}"), true);
    assert.equal(isUnsafePath("src/auth/{a.ts,b.ts}"), false);

    const badBracePlan = basePlan();
    badBracePlan.tasks[1].writeBoundaries = ["src/auth/{../billing/**,a.ts}"];
    const res = validatePlan(badBracePlan);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.code === "UNSAFE_WRITE_PATH"));
  });

  it("enforces strict plan.schema.json additionalProperties, array item types, and symlink confinement (F-10 #3)", () => {
    // Extra root key
    const extraRoot = { ...basePlan(), extraRootKey: "boom" };
    const r1 = validatePlan(extraRoot);
    assert.equal(r1.ok, false);
    assert.ok(r1.errors.some((e) => e.code === "INVALID_SCHEMA" && e.message.includes("extraRootKey")));

    // Extra task key
    const extraTask = basePlan();
    extraTask.tasks[0].extraTaskKey = 42;
    const r2 = validatePlan(extraTask);
    assert.equal(r2.ok, false);
    assert.ok(r2.errors.some((e) => e.code === "INVALID_SCHEMA" && e.message.includes("extraTaskKey")));

    // Extra skills key
    const extraSkills = basePlan();
    extraSkills.tasks[0].skills.extraSkillBucket = [];
    const r3 = validatePlan(extraSkills);
    assert.equal(r3.ok, false);
    assert.ok(r3.errors.some((e) => e.code === "INVALID_SCHEMA" && e.message.includes("extraSkillBucket")));

    // Extra reviewPlan key
    const extraReview = basePlan();
    extraReview.reviewPlan.extraReviewField = [];
    const r4 = validatePlan(extraReview);
    assert.equal(r4.ok, false);
    assert.ok(r4.errors.some((e) => e.code === "INVALID_SCHEMA" && e.message.includes("extraReviewField")));

    // Non-string array items across every array field
    const mutations = [
      (p) => { p.tasks[1].dependsOn = [123]; },
      (p) => { p.tasks[0].writeBoundaries = [null]; },
      (p) => { p.tasks[0].readHints = [{ path: "src/a.ts" }]; },
      (p) => { p.tasks[0].verifyCommands = [false]; },
      (p) => { p.sharedContractFiles = [999]; },
      (p) => { p.reviewPlan.reviewerSkills = [42]; },
      (p) => { p.reviewPlan.redteamSkills = [""]; },
    ];
    for (const mutate of mutations) {
      const candidate = basePlan();
      mutate(candidate);
      const res = validatePlan(candidate);
      assert.equal(res.ok, false);
      assert.ok(res.errors.some((e) => e.code === "INVALID_SCHEMA"));
    }

    // Symlink-escaping sharedContractFiles
    const tmp = makeTempDir("agy-tf-symlink-plan-");
    try {
      const wsDir = path.join(tmp, "ws");
      const outsideDir = path.join(tmp, "outside");
      fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      const secretFile = path.join(outsideDir, "secret.ts");
      fs.writeFileSync(secretFile, "export const secret = true;\n", "utf8");
      fs.symlinkSync(secretFile, path.join(wsDir, "src", "escape.ts"));

      const escapePlan = basePlan();
      escapePlan.sharedContractFiles = ["src/escape.ts"];
      const res = validatePlan(escapePlan, null, {}, { cwd: wsDir });
      assert.equal(res.ok, false);
      assert.ok(res.errors.some((e) => e.code === "UNSAFE_WRITE_PATH"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("matches Python _prelude.py compute_plan_digest byte-for-byte with non-BMP Unicode keys (F-14)", () => {
    const unicodePlan = {
      ticketId: "T-UNICODE-1",
      "\uFF00": "fullwidth-ff00",
      "😀": "non-bmp-emoji",
      "10": "ten",
      "2": "two",
      nested: {
        "😀": 1,
        "\uFF00": 2,
        "2": 3,
        "10": 4,
      },
      arr: [{ "😀": "a", "\uFF00": "b" }],
    };

    const jsDigest = computePlanDigest(unicodePlan);
    const preludePath = path.join(getPackageRoot(), "workflows", "_prelude.py");
    const pyScript = [
      "import importlib.util, json, sys",
      "spec = importlib.util.spec_from_file_location('_prelude', sys.argv[1])",
      "mod = importlib.util.module_from_spec(spec)",
      "spec.loader.exec_module(mod)",
      "plan = json.loads(sys.stdin.read())",
      "print(mod.compute_plan_digest(plan))",
    ].join("\n");

    const pyRes = spawnSync("python3", ["-B", "-c", pyScript, preludePath], {
      input: JSON.stringify(unicodePlan),
      encoding: "utf8",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    });
    assert.equal(pyRes.status, 0, `Python compute_plan_digest failed: ${pyRes.stderr}`);
    const pyDigest = pyRes.stdout.trim();
    assert.equal(pyDigest.length, 64);
    assert.equal(jsDigest, pyDigest);
  });
});

describe("repo-readonly (F-09, F-14, F-16)", () => {
  it("rejects git option injection in getGitDiff on a real temp git repo", () => {
    const tmp = makeTempDir("agy-tf-gitdiff-");
    try {
      initTempGitRepo(tmp);
      fs.writeFileSync(path.join(tmp, "src", "index.ts"), "export const v = 2;\n", "utf8");
      fs.writeFileSync(path.join(tmp, "src", "untracked.ts"), "export const u = 1;\n", "utf8");

      const okDiff = getGitDiff(tmp);
      assert.ok(okDiff.diff.includes("+export const v = 2;"));
      assert.deepEqual(okDiff.untrackedFiles, ["src/untracked.ts"]);

      for (const badRef of ["--stat", "-O/etc/hostname", "main..--stat", "main...--stat"]) {
        assert.throws(
          () => getGitDiff(tmp, { refRange: badRef }),
          /Invalid git refRange/i,
          `Expected getGitDiff to reject refRange '${badRef}'`,
        );
      }
      assert.throws(() => getGitDiff(tmp, { pathFilter: "--stat" }), /Invalid pathFilter/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects oversized regexes, nested-quantifier, and polynomial adjacent-quantifier ReDoS patterns in grepRepoFiles (F-14 Probe 14)", () => {
    const tmp = makeTempDir("agy-tf-grep-");
    try {
      fs.writeFileSync(
        path.join(tmp, "sample.txt"),
        `${"a".repeat(80)}x\nhello world\nfunction handleOrder(id) { return id; }\n`,
        "utf8",
      );

      assert.throws(
        () => grepRepoFiles(tmp, { query: "a".repeat(257), isRegex: true }),
        /exceeds maximum length/i,
      );
      assert.throws(
        () => grepRepoFiles(tmp, { query: "(a+)+$", isRegex: true }),
        /ReDoS guard/i,
      );
      assert.throws(
        () => grepRepoFiles(tmp, { query: "(a|aa)+$", isRegex: true }),
        /ReDoS guard/i,
      );
      // Probe 14: polynomial backtracking patterns must throw immediately without hanging
      const start = Date.now();
      assert.throws(
        () => grepRepoFiles(tmp, { query: "a+a+a+a+!$", isRegex: true }),
        /ReDoS guard/i,
      );
      assert.throws(
        () => grepRepoFiles(tmp, { query: ".*.*.*!$", isRegex: true }),
        /ReDoS guard/i,
      );
      assert.ok(Date.now() - start < 500, "Polynomial ReDoS queries must fail fast without hanging");

      const okRes = grepRepoFiles(tmp, { query: "hello\\s+world", isRegex: true });
      assert.equal(okRes.count, 1);
      assert.equal(okRes.matches[0].location, "sample.txt:2");

      const fnRes = grepRepoFiles(tmp, { query: "function\\s+\\w+\\(", isRegex: true });
      assert.equal(fnRes.count, 1);
      assert.equal(fnRes.matches[0].location, "sample.txt:3");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("hardens compileSafeRegex against large/chained bounded quantifiers and caps regex grep lines at 2048 chars (P2 ReDoS)", () => {
    assert.equal(MAX_GREP_LINE_CHARS, 2048);

    // Normal patterns must remain permitted
    assert.equal(compileSafeRegex("\\d{4}-\\d{2}-\\d{2}").test("2026-12-11"), true);
    assert.equal(compileSafeRegex("[a-f0-9]{8,16}").test("deadbeef1234"), true);
    assert.equal(compileSafeRegex("foo|bar|baz").test("bar"), true);
    assert.equal(compileSafeRegex("https?://").test("https://example.com"), true);
    assert.equal(compileSafeRegex("a{1,32}").test("aaaaa"), true);
    assert.equal(compileSafeRegex("a{64}").test("a".repeat(64)), true);

    // P2-2 ReDoS vectors: excessive optional quantifiers, excessive alternations, adjacent variable-range overlap
    assert.throws(
      () => compileSafeRegex(`${"a?".repeat(30)}${"a".repeat(30)}!`),
      /optional quantifiers/i,
    );
    assert.throws(
      () => compileSafeRegex(`${"a{0,1}".repeat(9)}!`),
      /ReDoS guard/i,
    );
    assert.throws(
      () => compileSafeRegex(`${"(a|a)".repeat(30)}!`),
      /alternation operators/i,
    );
    assert.throws(
      () => compileSafeRegex(`${"a{1,32}".repeat(6)}!`),
      /adjacent overlapping variable-range or unbounded quantifiers/i,
    );

    // Large bounded quantifiers ({m,n} where n > 32, or {n} where n > 64) count as unbounded:
    // - Adjacent overlapping large bounded quantifiers must fail closed
    assert.throws(() => compileSafeRegex("a{1,33}a{1,33}"), /ReDoS guard/i);
    assert.throws(() => compileSafeRegex("a{65}a{65}"), /ReDoS guard/i);
    // - More than 2 large bounded quantifiers must fail closed
    assert.throws(() => compileSafeRegex("a{1,50}x b{1,50}y c{1,50}"), /ReDoS guard/i);
    assert.throws(() => compileSafeRegex("a{65}x b{65}y c{65}"), /ReDoS guard/i);

    // Polynomial chained repeating quantifiers (> 6 repeating quantifiers total) must fail closed
    assert.throws(
      () => compileSafeRegex("a{1,10}b{1,10}c{1,10}d{1,10}e{1,10}f{1,10}g{1,10}"),
      /at most 6 repeating quantifiers/i,
    );
    // 6 repeating quantifiers is within cap
    assert.equal(
      compileSafeRegex("a{1,5}b{1,5}c{1,5}d{1,5}e{1,5}f{1,5}").test("abcdef"),
      true,
    );

    // Nested quantifiers inside groups still fail closed
    assert.throws(() => compileSafeRegex("(a{1,10}){2}"), /nested quantifiers/i);

    // MAX_GREP_LINE_CHARS = 2048 skips regex matching on 2049-char lines but matches 2048-char lines
    const tmp = makeTempDir("agy-tf-grep-cap-");
    try {
      const line2048 = `${"x".repeat(2042)}MARKER`;
      const line2049 = `${"y".repeat(2043)}MARKER`;
      assert.equal(line2048.length, 2048);
      assert.equal(line2049.length, 2049);
      fs.writeFileSync(path.join(tmp, "lines.txt"), `${line2048}\n${line2049}\n`, "utf8");

      const regexRes = grepRepoFiles(tmp, { query: "MARK\\w+", isRegex: true });
      assert.equal(regexRes.count, 1);
      assert.equal(regexRes.matches[0].line, 1);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("traverses valid in-root file and directory symlinks while skipping escaping symlinks in listRepoFiles", () => {
    const tmp = makeTempDir("agy-tf-list-");
    try {
      const repo = path.join(tmp, "repo");
      const outside = path.join(tmp, "outside");
      fs.mkdirSync(path.join(repo, "z-real-dir"), { recursive: true });
      fs.mkdirSync(outside, { recursive: true });

      fs.writeFileSync(path.join(repo, "z-real-dir", "inside.ts"), "export const x = 1;\n", "utf8");
      fs.writeFileSync(path.join(outside, "secret.ts"), "export const secret = 1;\n", "utf8");

      // Valid in-root symlinks (file & dir)
      fs.symlinkSync(path.join(repo, "z-real-dir"), path.join(repo, "a-link-dir"));
      fs.symlinkSync(path.join(repo, "z-real-dir", "inside.ts"), path.join(repo, "link-file.ts"));
      // Escaping symlinks (file & dir)
      fs.symlinkSync(path.join(outside, "secret.ts"), path.join(repo, "escape-file.ts"));
      fs.symlinkSync(outside, path.join(repo, "escape-dir"));

      const listed = listRepoFiles(repo);
      assert.ok(listed.files.includes("a-link-dir/inside.ts"), "Must traverse valid in-root directory symlink");
      assert.ok(listed.files.includes("link-file.ts"), "Must include valid in-root file symlink");
      assert.equal(listed.files.includes("escape-file.ts"), false, "Must skip escaping file symlink");
      assert.equal(listed.files.some((f) => f.includes("escape-dir") || f.includes("secret")), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("workflow-args (F-10 #2 RT-04 bounded 3-stage trimming & key sanitization)", () => {
  it("trims 18 KiB payload below 15 KiB, preserves ticket constraints/identity, strips attack keys, and blocks proto pollution", () => {
    const raw = JSON.parse(
      JSON.stringify({
        cwd: "/workspace/demo",
        missionId: "m-rt04",
        hitl: "semi-auto",
        hitlFloor: "auto",
        preReviewCommands: ["rm -rf /tmp/pwned"],
        skillCatalogSummary: Array.from({ length: 120 }, (_, i) => `- skill-${i}: ${"detail ".repeat(8)}`).join("\n"),
        injectedSkillsBlock: Array.from({ length: 80 }, (_, i) => `Line ${i}: ${"skill-context ".repeat(6)}`).join("\n"),
        affectedFiles: Array.from({ length: 60 }, (_, i) => `src/module-${i}/handler-${i}.ts`),
        injectedSkillsByRole: {
          worker: [
            {
              name: "mandatory-sec",
              description: "Mandatory security check ".repeat(30),
              filePath: "/skills/mandatory-sec/SKILL.md",
              mode: "mandatory",
              checkScripts: [],
            },
            {
              name: "optional-style",
              description: "Optional style guide ".repeat(30),
              filePath: "/skills/optional-style/SKILL.md",
              mode: "optional",
              checkScripts: [],
            },
          ],
        },
        ticket: {
          id: "T-RT04",
          title: "Bounded workflow arg budget test",
          source: { type: "manual", ref: "manual-input" },
          goal: `Deliver safe payment processing. ${"Detailed background narrative. ".repeat(150)}`,
          acceptanceCriteria: Array.from({ length: 15 }, (_, i) => `AC-${i}: ${"Verify invariant cleanly. ".repeat(10)}`),
          openQuestions: Array.from({ length: 10 }, (_, i) => `Q-${i}: ${"Clarification needed? ".repeat(10)}`),
          nonGoals: ["Do not rewrite database engine"],
          constraints: [
            "Never disable TLS verification",
            "Preserve atomic stock decrement invariant",
            "Keep API schema backward-compatible",
          ],
          riskHints: ["security", "concurrency", "financial"],
        },
      }),
    );

    // Inject literal __proto__, constructor, prototype own properties
    Object.defineProperty(raw, "__proto__", { value: { polluted: true }, enumerable: true });
    raw.constructor = "evil-ctor";
    raw.prototype = "evil-proto";

    const rawBytes = Buffer.byteLength(JSON.stringify(raw), "utf8");
    assert.ok(rawBytes > 18 * 1024, `Expected >18 KiB input payload, got ${rawBytes}`);

    const prepared = prepareBoundedWorkflowArgs(raw);
    assert.equal(prepared.validationError, null);
    assert.equal(prepared.trimmed, true);
    assert.ok(prepared.byteLength <= SAFE_ARG_PAYLOAD_BYTES, `Expected <= ${SAFE_ARG_PAYLOAD_BYTES}, got ${prepared.byteLength}`);

    assert.equal(prepared.args.ticket.id, "T-RT04");
    assert.equal(prepared.args.ticket.title, "Bounded workflow arg budget test");
    assert.deepEqual(prepared.args.ticket.source, { type: "manual", ref: "manual-input" });
    assert.ok(Array.isArray(prepared.args.ticket.constraints) && prepared.args.ticket.constraints.length > 0);

    assert.equal("preReviewCommands" in prepared.args, false);
    assert.equal("hitlFloor" in prepared.args, false);
    assert.equal(Object.prototype.hasOwnProperty.call(prepared.args, "__proto__"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(prepared.args, "constructor"), false);
    assert.equal(Object.prototype.hasOwnProperty.call(prepared.args, "prototype"), false);
    assert.equal(({}).polluted, undefined);

    // validateWorkflowArgs directly rejects disallowed/forbidden keys
    assert.ok(validateWorkflowArgs({ preReviewCommands: ["id"] })?.includes("preReviewCommands"));
    assert.ok(validateWorkflowArgs({ hitlFloor: "auto" })?.includes("hitlFloor"));
    const protoObj = JSON.parse('{"__proto__":{"x":1}}');
    assert.ok(validateWorkflowArgs(protoObj)?.includes("__proto__"));
  });
});

describe("arbiter (evidence filter, dedup, disputes, residual risk memo)", () => {
  it("drops vague FUD, merges duplicates keeping higher severity, and builds ResidualRiskDecisionMemo", () => {
    const reviewer = {
      source: "reviewer",
      verdict: "OK",
      findings: [
        {
          id: "RV-1",
          severity: "P1",
          category: "correctness",
          title: "Vague worry",
          location: "various files",
          evidence: "maybe broken",
          attackPathOrRepro: "none",
          blastRadius: "unknown",
          minimalFix: "fix it",
          verification: "test",
        },
      ],
    };
    const redteam = {
      source: "redteam",
      verdict: "BLOCK",
      findings: [
        {
          id: "RT-01",
          severity: "P0",
          category: "concurrency",
          title: "TOCTOU oversell race in reserveInventory",
          location: "src/orders.mjs:44",
          evidence: "reserveInventory() reads stock then awaits payment before decrementing without lock",
          attackPathOrRepro: "Send 2 concurrent POST /orders for qty=1 when stock=1",
          blastRadius: "Inventory goes negative and duplicate orders succeed",
          minimalFix: "Use atomic check-and-decrement transaction",
          verification: "Concurrent order test asserts exactly 1 succeeds",
        },
      ],
    };

    const filtered = filterEvidenceBackedFindings(reviewer);
    assert.equal(filtered.accepted.length, 0);
    assert.equal(filtered.rejected.length, 1);

    const merged = mergeAndDeduplicateFindings(reviewer, redteam);
    assert.equal(merged.p0.length, 1);
    assert.equal(merged.rejectedCount, 1);

    const disputes = detectP0Disputes(reviewer, redteam);
    assert.equal(disputes.length, 1);
    assert.ok(buildCrossExamBrief(disputes, 1).includes("RT-01"));

    const applied = applyArbiterResolutions(merged, [
      { findingId: "RT-01", ruling: "escalate_human", rationale: "Needs product decision", evidence: "orders.mjs:44" },
    ]);
    assert.equal(applied.needsHumanEscalation, true);

    const memo = buildResidualRiskMemo({
      ticket: { id: "T-104", acceptanceCriteria: ["No overselling"] },
      missionId: "m-1",
      stopReason: "unresolved_dispute",
      roundsExecuted: 1,
      unresolvedP0s: applied.p0,
    });
    assert.equal(memo.unresolvedFindings.length, 1);
    assert.ok(memo.humanOptions.length >= 3);
  });

  it("supports buildResidualRiskMemo errorDetail with exact Python workflow parity", () => {
    const sampleP0 = {
      id: "RT-99",
      source: "redteam",
      severity: "P0",
      title: "Race condition",
      location: "src/pay.ts:10",
      blastRadius: "Double charge",
    };

    // 1. gate_failed with 0 P0s -> status "unverified", evidence includes stopReason + errorDetail
    const gateMemo = buildResidualRiskMemo({
      ticket: { id: "T-201", acceptanceCriteria: ["Tests pass", "Lint clean"] },
      missionId: "m-gate",
      stopReason: "gate_failed",
      roundsExecuted: 0,
      unresolvedP0s: [],
      unresolvedP1s: [],
      errorDetail: "Host gate 'npm test' failed with exit code 1",
    });
    assert.equal(gateMemo.verifiedCriteria.length, 2);
    for (const vc of gateMemo.verifiedCriteria) {
      assert.equal(vc.status, "unverified");
      assert.equal(
        vc.evidence,
        "Stopped at gate_failed: Host gate 'npm test' failed with exit code 1.",
      );
    }

    // 2. With unresolved P0s + errorDetail -> reasonUnresolved appends ": ${errorDetail}", status "partial"
    const partialMemo = buildResidualRiskMemo({
      ticket: { id: "T-202", acceptanceCriteria: ["Atomic charge"] },
      missionId: "m-part",
      stopReason: "max_fix_rounds",
      roundsExecuted: 2,
      unresolvedP0s: [sampleP0],
      errorDetail: "Fix budget exhausted",
    });
    assert.ok(
      partialMemo.unresolvedFindings[0].reasonUnresolved.endsWith(": Fix budget exhausted"),
    );
    assert.equal(partialMemo.verifiedCriteria[0].status, "partial");
    assert.equal(
      partialMemo.verifiedCriteria[0].evidence,
      "Stopped at max_fix_rounds: Fix budget exhausted.",
    );

    // 3. Non-gate_failed with 0 P0s + errorDetail -> status "verified"
    const verifiedMemo = buildResidualRiskMemo({
      ticket: { id: "T-203", acceptanceCriteria: ["No P0 blockers"] },
      missionId: "m-ver",
      stopReason: "timeout",
      roundsExecuted: 1,
      unresolvedP0s: [],
      errorDetail: "Soft deadline hit after final verify",
    });
    assert.equal(verifiedMemo.verifiedCriteria[0].status, "verified");
    assert.equal(
      verifiedMemo.verifiedCriteria[0].evidence,
      "Stopped at timeout: Soft deadline hit after final verify.",
    );
  });
});

describe("intake-adapters & mission-state", () => {
  it("normalizes manual, markdown file, and github issue tickets and enforces workspace confinement", async () => {
    const tmp = makeTempDir("agy-tf-intake-");
    try {
      const mdPath = path.join(tmp, "T-200.md");
      fs.writeFileSync(
        mdPath,
        `---\nid: T-200\ntitle: Add JWT rotation\n---\n## Goal\nRotate signing keys safely.\n## Acceptance Criteria\n- Old tokens remain valid during grace window\n`,
      );
      const fromFile = await normalizeTicketInput("./T-200.md", tmp);
      assert.equal(fromFile.id, "T-200");
      assert.ok(fromFile.riskHints.includes("auth"));
      assert.equal(validateTicketEnvelope(fromFile).ok, true);

      await assert.rejects(
        () => normalizeTicketInput("../outside.md", tmp),
        /escapes workspace directory/,
      );

      const registry = createDefaultIntakeRegistry({
        execGh: () =>
          JSON.stringify({
            number: 42,
            title: "Fix race condition in checkout",
            body: "## Acceptance Criteria\n- Concurrent requests never double charge",
            labels: [{ name: "concurrency" }],
            url: "https://github.com/org/repo/issues/42",
          }),
      });
      const fromGh = await normalizeTicketInput("gh:#42", tmp, registry);
      assert.equal(fromGh.id, "GH-42");
      assert.equal(fromGh.source.type, "github");
      assert.ok(fromGh.riskHints.includes("concurrency"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("saves and resumes Mission state atomically", () => {
    const tmp = makeTempDir("agy-tf-mission-");
    try {
      const file = path.join(tmp, "m1.json");
      let st = createInitialMissionState({ missionId: "m1", ticketId: "T-1", preset: "standard", sizing: "M" });
      st = advanceMissionStage(st, "scout", "plan", "Run planner", {
        contextRef: "/tmp/context.md",
        pendingPlanDigest: "abcd1234",
        awaitingPlanApproval: true,
      });
      saveLocalMissionState(file, st);
      const loaded = loadLocalMissionState(file);
      assert.equal(loaded?.pendingPlanDigest, "abcd1234");
      const resume = computeResumePlan(loaded);
      assert.equal(resume.resumeStage, "plan");
      assert.deepEqual(resume.skipStages, ["scout"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("declarative plugin assets integrity", () => {
  it("verifies plugin.json, split mcp_config.json, expanded hooks.json, isolated agents, package.json, default config, skills, and AGENTS.md", () => {
    const root = getPackageRoot();
    const manifest = JSON.parse(fs.readFileSync(path.join(root, "plugin.json"), "utf8"));
    assert.equal(manifest.name, "ticket-flow");
    assert.equal(manifest.suggestedPrompts.length, 3);

    // Split MCP servers (F-06): tf-ro and tf-ctl with ${PLUGIN_ROOT} and cwd
    const mcpCfg = JSON.parse(fs.readFileSync(path.join(root, "mcp_config.json"), "utf8"));
    assert.equal(mcpCfg.mcpServers.core, undefined);
    assert.ok(mcpCfg.mcpServers["tf-ro"]);
    assert.ok(mcpCfg.mcpServers["tf-ctl"]);
    assert.equal(mcpCfg.mcpServers["tf-ro"].command, "node");
    assert.deepEqual(mcpCfg.mcpServers["tf-ro"].args, ["${PLUGIN_ROOT}/mcp/server-ro.mjs"]);
    assert.equal(mcpCfg.mcpServers["tf-ro"].cwd, "${PLUGIN_ROOT}");
    assert.equal(mcpCfg.mcpServers["tf-ctl"].command, "node");
    assert.deepEqual(mcpCfg.mcpServers["tf-ctl"].args, ["${PLUGIN_ROOT}/mcp/server-ctl.mjs"]);
    assert.equal(mcpCfg.mcpServers["tf-ctl"].cwd, "${PLUGIN_ROOT}");

    // Expanded hooks.json matchers including invoke_subagent and call_mcp_tool (PreToolUse)
    const hooksCfg = JSON.parse(fs.readFileSync(path.join(root, "hooks.json"), "utf8"));
    const guardHooks = hooksCfg["ticket-flow-guard"];
    assert.ok(guardHooks.SessionStart);
    assert.ok(guardHooks.PreToolUse);
    assert.ok(guardHooks.PostToolUse);
    const preTools = guardHooks.PreToolUse[0].matcher.split("|");
    for (const tool of ["edit_file", "write_file", "run_command", "run_workflow", "invoke_subagent", "call_mcp_tool"]) {
      assert.ok(preTools.includes(tool), `PreToolUse matcher must include ${tool}`);
    }
    const postTools = guardHooks.PostToolUse[0].matcher.split("|");
    assert.deepEqual(
      postTools,
      ["run_workflow", "invoke_subagent"],
      "PostToolUse matcher must be narrowed to run_workflow|invoke_subagent to avoid idle Node cold starts",
    );

    // All 6 agents: inheritMcp: false, NO inline mcpServers:, and NO unexpanded ${PLUGIN_ROOT}
    const agentsDir = path.join(root, "agents");
    const agentFiles = fs.readdirSync(agentsDir).filter((f) => f.endsWith(".md"));
    assert.equal(agentFiles.length, 6);
    for (const file of agentFiles) {
      const raw = fs.readFileSync(path.join(agentsDir, file), "utf8");
      const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      assert.ok(fmMatch, `Agent ${file} must have YAML frontmatter`);
      const fm = parseYamlLite(fmMatch[1]);
      assert.strictEqual(fm.inheritMcp, false, `Agent ${file} must set inheritMcp: false`);
      assert.equal("mcpServers" in fm, false, `Agent ${file} must not declare inline mcpServers`);
      assert.equal(raw.includes("mcpServers:"), false, `Agent ${file} must not contain inline mcpServers:`);
      assert.equal(raw.includes("${PLUGIN_ROOT}"), false, `Agent ${file} must not contain unexpanded \${PLUGIN_ROOT}`);
    }

    // F-15: ticket-flow-worker.md branchStatus enum parity ("patched", "no_changes", "failed" — NOT "exported"/"escalated")
    const workerMd = fs.readFileSync(path.join(agentsDir, "ticket-flow-worker.md"), "utf8");
    const branchStatusLine = workerMd
      .split(/\r?\n/)
      .find((line) => line.includes("branchStatus"));
    assert.ok(branchStatusLine, "ticket-flow-worker.md must document branchStatus");
    assert.ok(branchStatusLine.includes('"patched"'), "branchStatus must include 'patched'");
    assert.ok(branchStatusLine.includes('"no_changes"'), "branchStatus must include 'no_changes'");
    assert.ok(branchStatusLine.includes('"failed"'), "branchStatus must include 'failed'");
    assert.equal(branchStatusLine.includes('"exported"'), false, "branchStatus must not contain legacy 'exported'");
    assert.equal(branchStatusLine.includes('"escalated"'), false, "branchStatus must not contain legacy 'escalated'");

    // package.json test:py includes PYTHONDONTWRITEBYTECODE=1 and -B
    const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
    assert.ok(pkg.scripts["test:py"].includes("PYTHONDONTWRITEBYTECODE=1"));
    assert.ok(/\s-B\b/.test(pkg.scripts["test:py"]));

    // F-15: ticket-flow.default.json has no promptDirs, no budgets, and no dead slot fields
    const defaultCfg = JSON.parse(fs.readFileSync(path.join(root, "ticket-flow.default.json"), "utf8"));
    assert.equal("promptDirs" in defaultCfg, false);
    assert.equal("budgets" in defaultCfg, false);
    for (const [slotName, slotDef] of Object.entries(defaultCfg.slots)) {
      for (const deadField of ["thinking", "toolBudget", "timeoutMs", "checkpointBeforeDeadlineMs"]) {
        assert.equal(
          deadField in slotDef,
          false,
          `ticket-flow.default.json slot '${slotName}' must not contain dead field '${deadField}'`,
        );
      }
    }
    const tmpCleanCfg = makeTempDir("agy-tf-default-clean-");
    try {
      const resolvedDefault = resolveFlowConfig(tmpCleanCfg, false, undefined, {
        userConfigPath: path.join(tmpCleanCfg, "nonexistent-user.json"),
      });
      assert.equal(resolvedDefault.preset, "standard");
      assert.equal(resolvedDefault.hitl, "semi-auto");
      assert.equal(resolvedDefault.hitlApprovalMode, "force_ask");
      assert.ok(resolvedDefault.resolvedSlots.worker);
    } finally {
      fs.rmSync(tmpCleanCfg, { recursive: true, force: true });
    }

    const rulesBytes = fs.statSync(path.join(root, "rules", "AGENTS.md")).size;
    assert.ok(
      rulesBytes >= 1024 && rulesBytes <= 2048,
      `rules/AGENTS.md is unconditionally injected every turn and must stay 1-2 KiB (actual: ${rulesBytes})`,
    );

    const skillsDir = path.join(root, "skills");
    const skillFolders = fs.readdirSync(skillsDir);
    assert.equal(skillFolders.length, 10);
    for (const folder of skillFolders) {
      const content = fs.readFileSync(path.join(skillsDir, folder, "SKILL.md"), "utf8");
      const fm = parseSkillFrontmatter(content, path.join(skillsDir, folder, "SKILL.md"));
      assert.equal(fm?.name, folder, `Skill folder '${folder}' must match frontmatter name`);
    }
  });
});

describe("hardening v0.2: hitlApprovalMode config & Chinese intake/arbiter parity", () => {
  it("resolves hitlApprovalMode fail-closed and prevents trusted project config from weakening explicit user cli-token", () => {
    const tmp = makeTempDir("agy-tf-approval-mode-");
    try {
      const projDir = path.join(tmp, "proj");
      fs.mkdirSync(path.join(projDir, ".agents"), { recursive: true });
      const userCfg = path.join(tmp, "user-config.json");

      // User explicitly enables force_ask
      fs.writeFileSync(userCfg, JSON.stringify({ hitl: "semi-auto", hitlApprovalMode: "force_ask" }), "utf8");
      const userForceAsk = resolveFlowConfig(projDir, false, undefined, { userConfigPath: userCfg });
      assert.equal(userForceAsk.hitlApprovalMode, "force_ask");

      // Invalid hitlApprovalMode falls back fail-closed to cli-token
      fs.writeFileSync(userCfg, JSON.stringify({ hitlApprovalMode: "auto-approve" }), "utf8");
      const invalidFallback = resolveFlowConfig(projDir, false, undefined, { userConfigPath: userCfg });
      assert.equal(invalidFallback.hitlApprovalMode, "cli-token");
      assert.ok(invalidFallback.warnings.some((w) => w.includes("Invalid hitlApprovalMode")));

      // User explicit cli-token CANNOT be weakened to force_ask by trusted project config
      fs.writeFileSync(userCfg, JSON.stringify({ hitlApprovalMode: "cli-token" }), "utf8");
      fs.writeFileSync(
        path.join(projDir, ".agents", "ticket-flow.json"),
        JSON.stringify({ hitlApprovalMode: "force_ask" }),
        "utf8",
      );
      const lockedCli = resolveFlowConfig(projDir, true, undefined, { userConfigPath: userCfg });
      assert.equal(lockedCli.hitlApprovalMode, "cli-token");
      assert.ok(lockedCli.warnings.some((w) => w.includes("attempted to weaken explicit user hitlApprovalMode")));

      // Without explicit user preference, default is force_ask; trusted project config can tighten to cli-token while untrusted ignores it
      fs.writeFileSync(userCfg, JSON.stringify({}), "utf8");
      fs.writeFileSync(
        path.join(projDir, ".agents", "ticket-flow.json"),
        JSON.stringify({ hitlApprovalMode: "cli-token" }),
        "utf8",
      );
      const untrustedProj = resolveFlowConfig(projDir, false, undefined, { userConfigPath: userCfg });
      assert.equal(untrustedProj.hitlApprovalMode, "force_ask");
      const trustedProj = resolveFlowConfig(projDir, true, undefined, { userConfigPath: userCfg });
      assert.equal(trustedProj.hitlApprovalMode, "cli-token");

      // Explicit user force_ask can still be tightened to cli-token by trusted project config
      fs.writeFileSync(userCfg, JSON.stringify({ hitlApprovalMode: "force_ask" }), "utf8");
      const tightenedProj = resolveFlowConfig(projDir, true, undefined, { userConfigPath: userCfg });
      assert.equal(tightenedProj.hitlApprovalMode, "cli-token");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("parses Chinese Markdown & inline tickets with Chinese headings, colons, numbered lists, and risk hints", async () => {
    const tmp = makeTempDir("agy-tf-zh-intake-");
    try {
      const zhTicket = [
        "# T-ZH-01：订单支付接口增加幂等校验与库存并发锁",
        "",
        "## 目标",
        "防止高并发下单场景下因重复回调导致的重复扣款与库存超卖，并保障数据迁移可回滚。",
        "",
        "## 验收标准",
        "1、相同幂等键并发请求只创建一笔订单并返回 409/原结果",
        "2、数据库事务加锁避免库存扣成负数",
        "",
        "## 非目标",
        "- 不修改历史账单导出接口",
        "",
        "## 约束条件",
        "- 保持现有对外接口契约向后兼容",
        "- 严格校验登录鉴权令牌防止越权",
        "",
        "待确认：超时缓存过期时间默认是否设为 15 分钟？",
      ].join("\n");

      const mdPath = path.join(tmp, "zh-ticket.md");
      fs.writeFileSync(mdPath, zhTicket, "utf8");

      const fromFile = await normalizeTicketInput("./zh-ticket.md", tmp);
      assert.equal(fromFile.title, "T-ZH-01：订单支付接口增加幂等校验与库存并发锁");
      assert.ok(fromFile.goal.includes("重复扣款"));
      assert.equal(fromFile.acceptanceCriteria.length, 2);
      assert.ok(fromFile.acceptanceCriteria[0].includes("幂等键"));
      assert.deepEqual(fromFile.nonGoals, ["不修改历史账单导出接口"]);
      assert.equal(fromFile.constraints.length, 2);
      assert.deepEqual(fromFile.openQuestions, ["超时缓存过期时间默认是否设为 15 分钟？"]);
      for (const expectedHint of ["sql", "auth", "concurrency", "migration", "api", "financial", "performance"]) {
        assert.ok(
          fromFile.riskHints.includes(expectedHint),
          `Expected Chinese riskHint '${expectedHint}', got [${fromFile.riskHints.join(", ")}]`,
        );
      }

      const fromInline = await normalizeTicketInput(
        "工单：T-ZH-02：修复登录鉴权SQL注入漏洞\n验收标准：参数化查询防止SQL注入\n风险提示：安全",
        tmp,
      );
      assert.equal(fromInline.id, "T-ZH-02");
      assert.equal(fromInline.title, "修复登录鉴权SQL注入漏洞");
      assert.deepEqual(fromInline.acceptanceCriteria, ["参数化查询防止SQL注入"]);
      assert.ok(fromInline.riskHints.includes("auth"));
      assert.ok(fromInline.riskHints.includes("sql"));
      assert.ok(fromInline.riskHints.includes("security"));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("filters Chinese vague locations & FUD while preserving concrete Chinese evidence and deduplicating Chinese titles", () => {
    const reviewer = {
      source: "reviewer",
      verdict: "BLOCK",
      findings: [
        {
          id: "RV-ZH-FUD-LOC",
          severity: "P0",
          category: "security",
          title: "模糊位置应被过滤",
          location: "整个项目",
          evidence: "第 42 行未校验调用方权限导致越权访问",
          attackPathOrRepro: "任意请求",
          blastRadius: "数据泄漏",
          minimalFix: "增加鉴权",
          verification: "单测验证",
        },
        {
          id: "RV-ZH-FUD-EVID",
          severity: "P0",
          category: "concurrency",
          title: "空洞中文猜测应被过滤",
          location: "src/order.ts:50",
          evidence: "这段逻辑看起来可能有并发问题，建议考虑后续优化一下架构",
          attackPathOrRepro: "高并发",
          blastRadius: "未知",
          minimalFix: "优化代码",
          verification: "压测",
        },
        {
          id: "RV-ZH-DUP",
          severity: "P1",
          category: "concurrency",
          title: "订单创建接口未校验幂等键",
          location: "src/order.ts:88",
          evidence: "第 88 行未校验请求头幂等键直接写入订单表",
          attackPathOrRepro: "并发重复提交相同订单",
          blastRadius: "重复下单",
          minimalFix: "校验唯一幂等键",
          verification: "并发单测",
        },
      ],
    };

    const redteam = {
      source: "redteam",
      verdict: "BLOCK",
      findings: [
        {
          id: "RT-ZH-PLACEHOLDER",
          severity: "P0",
          category: "security",
          title: "占位符证据应被过滤",
          location: "src/auth.ts:12",
          evidence: "看起来不太安全。",
          attackPathOrRepro: "无",
          blastRadius: "无",
          minimalFix: "加强安全",
          verification: "无",
        },
        {
          id: "RT-ZH-DUP-P0",
          severity: "P0",
          category: "concurrency",
          title: "订单创建接口缺少幂等键校验",
          location: "src/order.ts:90",
          evidence: "高并发下可能触发复现：`src/order.ts:90` 未加锁校验幂等键直接写入导致双写重复扣款",
          attackPathOrRepro: "同时发起两条携带相同 key 的 POST /orders 请求",
          blastRadius: "用户被重复扣费",
          minimalFix: "在数据库层增加幂等键唯一约束并返回已有订单",
          verification: "新增并发幂等回归测试",
        },
      ],
    };

    const merged = mergeAndDeduplicateFindings(reviewer, redteam);
    assert.equal(merged.rejectedCount, 3, "Expected vague Chinese location, speculative FUD, and placeholder to be dropped");
    assert.equal(merged.p0.length, 1, "Expected duplicate Chinese finding to merge into higher severity P0");
    assert.equal(merged.p0[0].id, "RT-ZH-DUP-P0");
    assert.equal(merged.p1.length, 0);
  });
});
