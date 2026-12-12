import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { getPackageRoot } from "../core/config.mjs";
import { resolveGuardStatePath } from "../core/guard-policy.mjs";
import {
  createInitialMissionState,
  loadLocalMissionState,
  resolveMissionStatePath,
  saveLocalMissionState,
} from "../core/mission-state.mjs";
import { computePlanDigest } from "../core/plan-validator.mjs";
import { assertTrustedWorkspace, isWorkflowManagedMission } from "../mcp/server.mjs";

const ROOT = getPackageRoot();
const SERVER_RO = path.join(ROOT, "mcp", "server-ro.mjs");
const SERVER_CTL = path.join(ROOT, "mcp", "server-ctl.mjs");
const GUARD_CLI = path.join(ROOT, "scripts", "ticket-flow-guard.mjs");
const CLI_BRIDGE = path.join(ROOT, "scripts", "ticket-flow-cli.mjs");
const PRELUDE_PY = path.join(ROOT, "workflows", "_prelude.py");
const FAST_WORKFLOW_PY = path.join(ROOT, "workflows", "fast.py");
const STRICT_WORKFLOW_PY = path.join(ROOT, "workflows", "strict.py");

function makeIsolatedEnv(tmpDir) {
  const env = {
    ...process.env,
    AGY_TICKET_FLOW_STATE_DIR: path.join(tmpDir, "state"),
    AGY_CONFIG_DIR: path.join(tmpDir, "agy-cfg"),
  };
  delete env.PLUGIN_DATA;
  return env;
}

function runMcpSession(messages, options = {}) {
  const { serverScript = SERVER_RO, cwd = ROOT, env = process.env } = options;

  return new Promise((resolve, reject) => {
    const proc = spawn(process.execPath, [serverScript], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outChunks = [];
    let stderr = "";
    proc.stdout.on("data", (d) => outChunks.push(Buffer.isBuffer(d) ? d : Buffer.from(d)));
    proc.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });
    proc.on("error", reject);
    proc.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`MCP server exited ${code}: ${stderr}`));
        return;
      }
      const parsed = Buffer.concat(outChunks)
        .toString("utf8")
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => JSON.parse(line));
      resolve(parsed);
    });

    for (const msg of messages) {
      proc.stdin.write(`${typeof msg === "string" ? msg : JSON.stringify(msg)}\n`);
    }
    proc.stdin.end();
  });
}

async function callRawMcpLine(serverScript, rawJsonLine, env, cwd = os.tmpdir()) {
  const responses = await runMcpSession([rawJsonLine], { serverScript, cwd, env });
  assert.equal(responses.length, 1);
  const res = responses[0].result;
  const text = res.content?.[0]?.text ?? "";
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { isError: res.isError, text, json: parsed };
}

async function callMcpTool(serverScript, name, toolArgs, env, cwd = os.tmpdir()) {
  const responses = await runMcpSession(
    [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: toolArgs },
      },
    ],
    { serverScript, cwd, env },
  );
  assert.equal(responses.length, 1);
  const res = responses[0].result;
  const text = res.content?.[0]?.text ?? "";
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  return { isError: res.isError, text, json: parsed };
}

function runGuardCli(args, env) {
  const res = spawnSync(process.execPath, [GUARD_CLI, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env,
  });
  let json = null;
  if (res.stdout && res.stdout.trim().startsWith("{")) {
    try {
      json = JSON.parse(res.stdout);
    } catch {
      json = null;
    }
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function runCliBridge(cmd, payload, env, options = {}) {
  const res = spawnSync(process.execPath, [CLI_BRIDGE, cmd, "-"], {
    cwd: options.cwd || ROOT,
    input: JSON.stringify(payload),
    encoding: "utf8",
    env,
  });
  let json = null;
  if (res.stdout && res.stdout.trim().startsWith("{")) {
    try {
      json = JSON.parse(res.stdout);
    } catch {
      json = null;
    }
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
}

function makeSamplePlan(skillName = "api-contract-design") {
  return {
    ticketId: "T-TK02-PLAN",
    sizing: "M",
    needPlanRedteam: false,
    sharedContractFiles: ["src/types.ts"],
    tasks: [
      {
        key: "t1",
        title: "Harden trust check",
        agentSlot: "worker",
        dependsOn: [],
        worktree: false,
        writeBoundaries: ["src/**"],
        readHints: ["src/index.ts"],
        skills: { mandatory: [skillName], optional: [] },
        verifyCommands: ["npm test"],
        expectedOutput: "artifacts/t1.md",
      },
    ],
    reviewPlan: {
      reviewerSkills: ["evidence-review"],
      redteamSkills: ["redteam-protocol"],
    },
  };
}

describe("TK-02 P0-4: flow_mission_state readOnly defense, init overwrite protection, and security-field freezing", () => {
  it("blocks flow_mission_state(init|save) directly in server-ctl while workspace readOnly is active or guard state is corrupted, while allowing load & resume_plan", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tk02-p04-ro-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });

      // 1. Initialize a strict mission before readOnly is enabled
      const initOk = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: "m-ro-base", ticketId: "T-RO-1", preset: "strict", sizing: "L" },
        env,
      );
      assert.equal(initOk.isError, false, initOk.text);
      const baseStatePath = initOk.json.statePath;
      const baseSnapshot = fs.readFileSync(baseStatePath, "utf8");

      // 2. Enable workspace readOnly via operator CLI
      const roOn = runGuardCli(["set-read-only", "--on", "--cwd", wsDir], env);
      assert.equal(roOn.status, 0, roOn.stderr);

      // 3. Direct server-ctl calls to init and save MUST fail closed
      const roInit = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: "m-ro-blocked", preset: "standard" },
        env,
      );
      assert.equal(roInit.isError, true);
      assert.match(
        roInit.text,
        /flow_mission_state\(init\) is forbidden while workspace or session readOnly mode is active/i,
      );
      const blockedPath = resolveMissionStatePath(wsDir, "m-ro-blocked", {
        stateRoot: env.AGY_TICKET_FLOW_STATE_DIR,
      });
      assert.equal(fs.existsSync(blockedPath), false, "Blocked init must not create mission file");

      const roSave = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        {
          action: "save",
          cwd: wsDir,
          missionId: "m-ro-base",
          state: { ...initOk.json.state, nextReadyAction: "Should be blocked in readOnly" },
        },
        env,
      );
      assert.equal(roSave.isError, true);
      assert.match(
        roSave.text,
        /flow_mission_state\(save\) is forbidden while workspace or session readOnly mode is active/i,
      );
      assert.equal(fs.readFileSync(baseStatePath, "utf8"), baseSnapshot, "Blocked save must not mutate disk state");

      // 4. load and resume_plan MUST still succeed while readOnly === true
      const roLoad = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "load", cwd: wsDir, missionId: "m-ro-base" },
        env,
      );
      assert.equal(roLoad.isError, false, roLoad.text);
      assert.equal(roLoad.json.found, true);
      assert.equal(roLoad.json.state.preset, "strict");

      const roResume = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "resume_plan", cwd: wsDir, missionId: "m-ro-base" },
        env,
      );
      assert.equal(roResume.isError, false, roResume.text);
      assert.equal(roResume.json.found, true);
      assert.equal(roResume.json.resumePlan.resumeStage, "intake");

      // 5. Corrupted guard state file MUST fail closed on init and save
      const guardPath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
      fs.writeFileSync(guardPath, "{not-valid-json", "utf8");

      const corruptInit = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: "m-corrupt-guard" },
        env,
      );
      assert.equal(corruptInit.isError, true);
      assert.match(corruptInit.text, /corrupted or invalid/i);

      const corruptSave = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        {
          action: "save",
          cwd: wsDir,
          missionId: "m-ro-base",
          state: { ...initOk.json.state, nextReadyAction: "Blocked by corrupted guard" },
        },
        env,
      );
      assert.equal(corruptSave.isError, true);
      assert.match(corruptSave.text, /corrupted or invalid/i);

      // 6. Reset guard state -> legitimate save works again
      assert.equal(runGuardCli(["reset", "--cwd", wsDir], env).status, 0);
      const saveAfterReset = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        {
          action: "save",
          cwd: wsDir,
          missionId: "m-ro-base",
          state: { ...initOk.json.state, nextReadyAction: "Allowed after unlock" },
        },
        env,
      );
      assert.equal(saveAfterReset.isError, false, saveAfterReset.text);
      assert.equal(saveAfterReset.json.saved, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("forbids flow_mission_state(init) from overwriting existing or corrupted missions and rejects invalid init args", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tk02-p04-init-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });

      // 1. Init strict mission
      const initStrict = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: "m-strict-ow", ticketId: "T-OW-1", preset: "strict", sizing: "L" },
        env,
      );
      assert.equal(initStrict.isError, false, initStrict.text);
      const originalRaw = fs.readFileSync(initStrict.json.statePath, "utf8");

      // 2. Re-init same missionId trying to downgrade to standard -> REJECTED, file untouched
      const overwriteAttempt = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: "m-strict-ow", ticketId: "T-OW-2", preset: "standard", sizing: "S" },
        env,
      );
      assert.equal(overwriteAttempt.isError, true);
      assert.match(overwriteAttempt.text, /already exists.*cannot overwrite/i);
      assert.equal(fs.readFileSync(initStrict.json.statePath, "utf8"), originalRaw);

      // 3. Corrupted mission file on disk -> init refuses to overwrite
      const corruptMissionPath = resolveMissionStatePath(wsDir, "m-corrupt-existing", {
        stateRoot: env.AGY_TICKET_FLOW_STATE_DIR,
      });
      fs.mkdirSync(path.dirname(corruptMissionPath), { recursive: true });
      fs.writeFileSync(corruptMissionPath, "{corrupted-mission-json", "utf8");

      const initOverCorrupt = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: "m-corrupt-existing", preset: "fast" },
        env,
      );
      assert.equal(initOverCorrupt.isError, true);
      assert.match(initOverCorrupt.text, /already exists.*cannot overwrite/i);
      assert.equal(fs.readFileSync(corruptMissionPath, "utf8"), "{corrupted-mission-json");

      // 4. Invalid preset and whitespace-padded missionId fail closed without creating files
      const badPreset = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: "m-bad-preset", preset: "unsafe-preset" },
        env,
      );
      assert.equal(badPreset.isError, true);
      assert.equal(
        fs.existsSync(
          resolveMissionStatePath(wsDir, "m-bad-preset", { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR }),
        ),
        false,
      );

      const paddedId = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: " m-strict-ow ", preset: "standard" },
        env,
      );
      assert.equal(paddedId.isError, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("freezes all security-critical fields on flow_mission_state(save) while allowing legitimate progress updates", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tk02-p04-save-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });

      const plan = makeSamplePlan();
      const digest = computePlanDigest(plan);

      // 1. Save to non-existent mission -> rejected (must init first)
      const nonexistentState = createInitialMissionState({
        missionId: "m-missing",
        ticketId: "T-MISS",
        preset: "strict",
      });
      const saveMissing = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "save", cwd: wsDir, missionId: "m-missing", state: nonexistentState },
        env,
      );
      assert.equal(saveMissing.isError, true);
      assert.match(saveMissing.text, /does not exist.*init/i);
      assert.equal(
        fs.existsSync(
          resolveMissionStatePath(wsDir, "m-missing", { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR }),
        ),
        false,
      );

      // 2. Save over corrupted existing mission file -> rejected, file untouched
      const corruptPath = resolveMissionStatePath(wsDir, "m-corrupt-save", {
        stateRoot: env.AGY_TICKET_FLOW_STATE_DIR,
      });
      fs.mkdirSync(path.dirname(corruptPath), { recursive: true });
      fs.writeFileSync(corruptPath, "{broken", "utf8");
      const saveCorrupt = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        {
          action: "save",
          cwd: wsDir,
          missionId: "m-corrupt-save",
          state: createInitialMissionState({ missionId: "m-corrupt-save", ticketId: "T-CS" }),
        },
        env,
      );
      assert.equal(saveCorrupt.isError, true);
      assert.match(saveCorrupt.text, /corrupted or invalid/i);
      assert.equal(fs.readFileSync(corruptPath, "utf8"), "{broken");

      // 3. Init a fresh strict mission via MCP
      const initRes = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: "m-strict-fresh", ticketId: "T-SF", preset: "strict", sizing: "L" },
        env,
      );
      assert.equal(initRes.isError, false, initRes.text);
      const freshState = initRes.json.state;
      const freshPath = initRes.json.statePath;
      const freshSnapshot = fs.readFileSync(freshPath, "utf8");

      const omitKey = (obj, key) => {
        const copy = { ...obj };
        delete copy[key];
        return copy;
      };

      const freshAttackCases = [
        ["downgrade preset strict->standard", { ...freshState, preset: "standard" }],
        ["downgrade preset strict->fast", { ...freshState, preset: "fast" }],
        ["omit preset", omitKey(freshState, "preset")],
        ["change missionId", { ...freshState, missionId: "m-other" }],
        ["omit missionId", omitKey(freshState, "missionId")],
        ["non-string missionId", { ...freshState, missionId: 42 }],
        ["flip awaitingPlanApproval false->true", { ...freshState, awaitingPlanApproval: true }],
        ["forge planApproved false->true", { ...freshState, planApproved: true }],
        ["inject pendingPlanDigest", { ...freshState, pendingPlanDigest: digest }],
        ["inject approvedPlanDigest", { ...freshState, approvedPlanDigest: digest }],
        ["inject plan", { ...freshState, plan }],
        ["inject fastScope", { ...freshState, fastScope: { writeBoundaries: ["src/**"] } }],
        ["inject ticket payload", { ...freshState, ticket: { id: "T-SF", goal: "Injected goal" } }],
        ["inject arbiterExecuted", { ...freshState, arbiterExecuted: true }],
        [
          "inject taskReceipts.scout on manual init mission",
          {
            ...freshState,
            taskReceipts: { scout: { state: "completed", summary: "Forged scout receipt" } },
          },
        ],
        [
          "inject taskReceipts.intake on manual init mission",
          {
            ...freshState,
            taskReceipts: { intake: { state: "completed", summary: "Forged intake receipt" } },
          },
        ],
        ["omit taskReceipts on manual init mission", omitKey(freshState, "taskReceipts")],
        ["forge completedStages plan", { ...freshState, completedStages: ["intake", "plan"] }],
        ["forge completedStages plan_redteam", { ...freshState, completedStages: ["intake", "plan_redteam"] }],
        ["forge completedStages implement", { ...freshState, completedStages: ["implement"] }],
        ["forge completedStages integrate", { ...freshState, completedStages: ["integrate"] }],
        ["forge completedStages gate", { ...freshState, completedStages: ["gate"] }],
        ["forge completedStages review_redteam", { ...freshState, completedStages: ["review_redteam"] }],
        ["forge completedStages arbiter", { ...freshState, completedStages: ["arbiter"] }],
        ["forge completedStages fix", { ...freshState, completedStages: ["fix"] }],
        ["forge completedStages deliver", { ...freshState, completedStages: ["deliver"] }],
      ];

      for (const [label, mutatedState] of freshAttackCases) {
        const res = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          { action: "save", cwd: wsDir, missionId: "m-strict-fresh", state: mutatedState },
          env,
        );
        assert.equal(res.isError, true, `Expected rejection for attack '${label}', got: ${res.text}`);
      }
      assert.equal(
        fs.readFileSync(freshPath, "utf8"),
        freshSnapshot,
        "Rejected saves must never alter mission state on disk",
      );

      // 4. Legitimate init -> save (intake/scout, nextReadyAction, openFindingIds, fixRound; taskReceipts untouched) -> load
      const legitUpdate = {
        ...freshState,
        currentStage: "plan",
        completedStages: ["intake", "scout"],
        nextReadyAction: "Draft strict execution plan",
        openFindingIds: ["F-101"],
        resolvedFindingIds: ["F-100"],
        fixRound: 1,
        updatedAt: new Date().toISOString(),
      };
      const saveLegit = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "save", cwd: wsDir, missionId: "m-strict-fresh", state: legitUpdate },
        env,
      );
      assert.equal(saveLegit.isError, false, saveLegit.text);
      assert.equal(saveLegit.json.saved, true);

      const loadedLegit = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "load", cwd: wsDir, missionId: "m-strict-fresh" },
        env,
      );
      assert.equal(loadedLegit.isError, false, loadedLegit.text);
      assert.equal(loadedLegit.json.state.nextReadyAction, "Draft strict execution plan");
      assert.deepEqual(loadedLegit.json.state.completedStages, ["intake", "scout"]);
      assert.deepEqual(loadedLegit.json.state.openFindingIds, ["F-101"]);
      assert.deepEqual(loadedLegit.json.state.resolvedFindingIds, ["F-100"]);
      assert.equal(loadedLegit.json.state.fixRound, 1);
      assert.deepEqual(loadedLegit.json.state.taskReceipts, {});

      // 5. Paused workflow mission with plan, fastScope, ticket, awaitingPlanApproval=true, planApproved=true, protected stages
      const pausedPath = resolveMissionStatePath(wsDir, "m-paused-wf", {
        stateRoot: env.AGY_TICKET_FLOW_STATE_DIR,
      });
      const pausedState = {
        ...createInitialMissionState({
          missionId: "m-paused-wf",
          ticketId: "T-PAUSED",
          preset: "strict",
          sizing: "L",
        }),
        currentStage: "implement",
        completedStages: ["intake", "scout", "plan", "plan_redteam"],
        awaitingPlanApproval: true,
        planApproved: true,
        pendingPlanDigest: digest,
        approvedPlanDigest: digest,
        plan,
        fastScope: { writeBoundaries: ["src/**"], verifyCommands: ["npm test"] },
        ticket: { id: "T-PAUSED", goal: "Immutable persisted ticket" },
        pendingConflictFiles: ["src/conflict.ts"],
        usedParallelBranches: true,
        integratorRanAfterParallel: false,
        arbiterExecuted: false,
      };
      saveLocalMissionState(pausedPath, pausedState);
      const pausedSnapshot = fs.readFileSync(pausedPath, "utf8");

      const pausedAttackCases = [
        ["clear awaitingPlanApproval true->false", { ...pausedState, awaitingPlanApproval: false }],
        ["omit awaitingPlanApproval", omitKey(pausedState, "awaitingPlanApproval")],
        ["flip planApproved true->false", { ...pausedState, planApproved: false }],
        ["alter pendingPlanDigest", { ...pausedState, pendingPlanDigest: "b".repeat(64) }],
        ["clear pendingPlanDigest", { ...pausedState, pendingPlanDigest: "" }],
        ["alter approvedPlanDigest", { ...pausedState, approvedPlanDigest: "c".repeat(64) }],
        ["clear approvedPlanDigest", { ...pausedState, approvedPlanDigest: "" }],
        ["mutate plan", { ...pausedState, plan: { ...plan, sizing: "S" } }],
        ["remove plan", omitKey(pausedState, "plan")],
        ["mutate fastScope", { ...pausedState, fastScope: { writeBoundaries: ["**"] } }],
        ["remove fastScope", omitKey(pausedState, "fastScope")],
        ["mutate ticket", { ...pausedState, ticket: { id: "T-PAUSED", goal: "Hijacked goal" } }],
        ["remove ticket", omitKey(pausedState, "ticket")],
        ["strip protected completedStage plan_redteam", { ...pausedState, completedStages: ["intake", "scout", "plan"] }],
        ["add protected completedStage implement", { ...pausedState, completedStages: ["intake", "scout", "plan", "plan_redteam", "implement"] }],
        ["clear pendingConflictFiles", { ...pausedState, pendingConflictFiles: [] }],
        ["forge integratorRanAfterParallel", { ...pausedState, integratorRanAfterParallel: true }],
      ];

      for (const [label, mutatedState] of pausedAttackCases) {
        const res = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          { action: "save", cwd: wsDir, missionId: "m-paused-wf", state: mutatedState },
          env,
        );
        assert.equal(res.isError, true, `Expected rejection for paused attack '${label}', got: ${res.text}`);
      }
      assert.equal(fs.readFileSync(pausedPath, "utf8"), pausedSnapshot);

      // Legitimate progress update preserving all frozen fields succeeds
      const pausedLegit = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        {
          action: "save",
          cwd: wsDir,
          missionId: "m-paused-wf",
          state: { ...pausedState, nextReadyAction: "Awaiting operator token", openFindingIds: ["F-202"] },
        },
        env,
      );
      assert.equal(pausedLegit.isError, false, pausedLegit.text);
      const reloadedPaused = loadLocalMissionState(pausedPath);
      assert.equal(reloadedPaused.nextReadyAction, "Awaiting operator token");
      assert.deepEqual(reloadedPaused.openFindingIds, ["F-202"]);
      assert.equal(reloadedPaused.preset, "strict");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("TK-02 P1-2: assertTrustedWorkspace enforcement across RO MCP and CLI Bridge", () => {
  it("validates assertTrustedWorkspace directly for false/non-boolean, missing cwd, untrusted, corrupted, symlinked, and toggled trust", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tk02-p12-unit-"));
    const prevStateDir = process.env.AGY_TICKET_FLOW_STATE_DIR;
    const prevAgyCfg = process.env.AGY_CONFIG_DIR;
    try {
      const env = makeIsolatedEnv(tmp);
      process.env.AGY_TICKET_FLOW_STATE_DIR = env.AGY_TICKET_FLOW_STATE_DIR;
      process.env.AGY_CONFIG_DIR = env.AGY_CONFIG_DIR;

      const wsDir = path.join(tmp, "repo");
      const linkDir = path.join(tmp, "repo-link");
      fs.mkdirSync(wsDir, { recursive: true });
      fs.symlinkSync(wsDir, linkDir);

      // Non-true values return false without requiring guard state
      assert.equal(assertTrustedWorkspace(undefined, false, "unit_test"), false);
      assert.equal(assertTrustedWorkspace(undefined, undefined, "unit_test"), false);
      assert.equal(assertTrustedWorkspace(wsDir, "true", "unit_test"), false);
      assert.equal(assertTrustedWorkspace(wsDir, 1, "unit_test"), false);

      // Missing/empty/null-byte cwd with trusted=true throws fail-closed
      for (const badCwd of [undefined, null, "", "   ", `${wsDir}\0evil`]) {
        assert.throws(
          () => assertTrustedWorkspace(badCwd, true, "unit_test"),
          /unit_test: trusted=true requires.*trust --on/i,
        );
      }

      // Untrusted workspace throws exact fail-closed RT-05 error
      assert.throws(
        () => assertTrustedWorkspace(wsDir, true, "unit_test"),
        /unit_test: trusted=true requires explicit operator workspace trust via 'ticket-flow-guard\.mjs trust --on --cwd <ws>' \(fail-closed RT-05\)\./,
      );

      // Corrupted guard state throws fail-closed
      const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
      fs.mkdirSync(path.dirname(statePath), { recursive: true });
      fs.writeFileSync(statePath, "{corrupt", "utf8");
      assert.throws(() => assertTrustedWorkspace(wsDir, true, "unit_test"), /corrupted or invalid/i);

      fs.writeFileSync(statePath, JSON.stringify({ schemaVersion: 1, trustedWorkspace: "yes" }), "utf8");
      assert.throws(() => assertTrustedWorkspace(wsDir, true, "unit_test"), /invalid 'trustedWorkspace'/i);

      // Reset & trust --on -> returns true for both real path and symlink (both explicit true AND omitted undefined!)
      assert.equal(runGuardCli(["reset", "--cwd", wsDir], env).status, 0);
      assert.equal(runGuardCli(["trust", "--on", "--cwd", wsDir], env).status, 0);
      assert.equal(assertTrustedWorkspace(wsDir, true, "unit_test"), true);
      assert.equal(assertTrustedWorkspace(linkDir, true, "unit_test"), true);
      assert.equal(assertTrustedWorkspace(wsDir, undefined, "unit_test"), true);
      assert.equal(assertTrustedWorkspace(linkDir, undefined, "unit_test"), true);
      // Explicit false still opts out even on a trusted workspace
      assert.equal(assertTrustedWorkspace(wsDir, false, "unit_test"), false);

      // Corrupted guard state with omitted trusted ALSO fails closed!
      fs.writeFileSync(statePath, "{corrupt", "utf8");
      assert.throws(() => assertTrustedWorkspace(wsDir, undefined, "unit_test"), /corrupted or invalid/i);
      assert.equal(runGuardCli(["reset", "--cwd", wsDir], env).status, 0);
      assert.equal(runGuardCli(["trust", "--on", "--cwd", wsDir], env).status, 0);

      // trust --off -> immediately rejected for explicit true AND returns false when omitted
      assert.equal(runGuardCli(["trust", "--off", "--cwd", wsDir], env).status, 0);
      assert.equal(assertTrustedWorkspace(wsDir, undefined, "unit_test"), false);
      assert.throws(
        () => assertTrustedWorkspace(wsDir, true, "unit_test"),
        /unit_test: trusted=true requires explicit operator workspace trust/i,
      );
    } finally {
      if (prevStateDir === undefined) delete process.env.AGY_TICKET_FLOW_STATE_DIR;
      else process.env.AGY_TICKET_FLOW_STATE_DIR = prevStateDir;
      if (prevAgyCfg === undefined) delete process.env.AGY_CONFIG_DIR;
      else process.env.AGY_CONFIG_DIR = prevAgyCfg;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("blocks trusted=true on all 3 RO MCP tools and all 4 CLI Bridge handlers until operator trust --on, and revokes on trust --off", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tk02-p12-e2e-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "untrusted-repo");
      const projSkillDir = path.join(wsDir, ".agents", "skills", "repo-custom-skill");
      fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
      fs.mkdirSync(projSkillDir, { recursive: true });
      fs.writeFileSync(
        path.join(projSkillDir, "SKILL.md"),
        [
          "---",
          "name: repo-custom-skill",
          "description: Project-local skill that must only load when workspace is trusted",
          "metadata:",
          "  roles: [worker, reviewer]",
          "  tags: [custom-security]",
          '  file_globs: ["src/**"]',
          "  mode: mandatory",
          "---",
          "# Repo Custom Skill",
        ].join("\n"),
        "utf8",
      );
      fs.writeFileSync(
        path.join(wsDir, ".agents", "ticket-flow.json"),
        JSON.stringify({
          hitl: "auto",
          skillDirs: ["./.agents/skills"],
          gates: { preReviewCommands: ["echo trusted-gate-command"] },
        }),
        "utf8",
      );

      const planWithCustomSkill = makeSamplePlan("repo-custom-skill");
      const planWithBuiltInSkill = makeSamplePlan("api-contract-design");
      const guardStatePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

      // ===== PHASE 1: UNTRUSTED WORKSPACE (no trust --on) =====
      // 1a. All 3 RO MCP tools reject trusted: true
      const mcpCfgDeny = await callMcpTool(
        SERVER_RO,
        "flow_resolve_config",
        { cwd: wsDir, trusted: true },
        env,
      );
      assert.equal(mcpCfgDeny.isError, true);
      assert.match(mcpCfgDeny.text, /flow_resolve_config: trusted=true requires explicit operator workspace trust/i);

      const mcpMatchDeny = await callMcpTool(
        SERVER_RO,
        "flow_match_skills",
        { cwd: wsDir, trusted: true, affectedFiles: ["src/index.ts"], roles: ["worker"] },
        env,
      );
      assert.equal(mcpMatchDeny.isError, true);
      assert.match(mcpMatchDeny.text, /flow_match_skills: trusted=true requires explicit operator workspace trust/i);

      const mcpValDeny = await callMcpTool(
        SERVER_RO,
        "flow_validate_plan",
        { cwd: wsDir, trusted: true, plan: planWithCustomSkill },
        env,
      );
      assert.equal(mcpValDeny.isError, true);
      assert.match(mcpValDeny.text, /flow_validate_plan: trusted=true requires explicit operator workspace trust/i);

      // 1b. All 3 RO MCP tools succeed with trusted: false or omitted and IGNORE project config/skills
      for (const trustedArg of [false, undefined]) {
        const cfgArgs = trustedArg === undefined ? { cwd: wsDir } : { cwd: wsDir, trusted: trustedArg };
        const mcpCfgOk = await callMcpTool(SERVER_RO, "flow_resolve_config", cfgArgs, env);
        assert.equal(mcpCfgOk.isError, false, mcpCfgOk.text);
        assert.equal(mcpCfgOk.json.config.trusted, false);
        assert.equal(mcpCfgOk.json.config.projectConfigIgnored, true);
        assert.deepEqual(mcpCfgOk.json.config.gates.preReviewCommands, []);

        const matchArgs =
          trustedArg === undefined
            ? { cwd: wsDir, affectedFiles: ["src/index.ts"], roles: ["worker"] }
            : { cwd: wsDir, trusted: trustedArg, affectedFiles: ["src/index.ts"], roles: ["worker"] };
        const mcpMatchOk = await callMcpTool(SERVER_RO, "flow_match_skills", matchArgs, env);
        assert.equal(mcpMatchOk.isError, false, mcpMatchOk.text);
        assert.equal(
          mcpMatchOk.json.matchResult.candidates.some((c) => c.name === "repo-custom-skill"),
          false,
          "Untrusted flow_match_skills must ignore repo-local skills",
        );

        const valArgs =
          trustedArg === undefined
            ? { cwd: wsDir, plan: planWithBuiltInSkill }
            : { cwd: wsDir, trusted: trustedArg, plan: planWithBuiltInSkill };
        const mcpValOk = await callMcpTool(SERVER_RO, "flow_validate_plan", valArgs, env);
        assert.equal(mcpValOk.isError, false, mcpValOk.text);
        assert.equal(mcpValOk.json.ok, true);
      }

      // 1c. All 4 CLI Bridge handlers + RO fallback reject trusted: true fail-closed (non-zero exit)
      const brCfgDeny = runCliBridge("_bridge_resolve_config", { cwd: wsDir, trusted: true }, env);
      assert.notEqual(brCfgDeny.status, 0);
      assert.match(brCfgDeny.stderr, /_bridge_resolve_config: trusted=true requires explicit operator workspace trust/i);

      const brValDeny = runCliBridge(
        "_bridge_validate_plan",
        { cwd: wsDir, trusted: true, plan: planWithCustomSkill },
        env,
      );
      assert.notEqual(brValDeny.status, 0);
      assert.match(brValDeny.stderr, /_bridge_validate_plan: trusted=true requires explicit operator workspace trust/i);

      const brValNoCwdDeny = runCliBridge(
        "_bridge_validate_plan",
        { trusted: true, plan: planWithBuiltInSkill },
        env,
      );
      assert.notEqual(brValNoCwdDeny.status, 0);
      assert.match(brValNoCwdDeny.stderr, /_bridge_validate_plan: trusted=true requires.*cwd.*trust --on/i);

      // Schema-only _bridge_validate_plan without cwd and without trusted=true still succeeds
      const brValNoCwdUntrusted = runCliBridge(
        "_bridge_validate_plan",
        { plan: planWithBuiltInSkill },
        env,
      );
      assert.equal(brValNoCwdUntrusted.status, 0, brValNoCwdUntrusted.stderr);
      assert.equal(brValNoCwdUntrusted.json.ok, true);

      const brMatchDeny = runCliBridge(
        "_bridge_match_skills",
        { cwd: wsDir, trusted: true, affectedFiles: ["src/index.ts"], roles: ["worker"] },
        env,
      );
      assert.notEqual(brMatchDeny.status, 0);
      assert.match(brMatchDeny.stderr, /_bridge_match_skills: trusted=true requires explicit operator workspace trust/i);

      const brRenderDeny = runCliBridge(
        "_bridge_render_role_skills",
        {
          cwd: wsDir,
          trusted: true,
          requests: [{ id: "t1", role: "worker", mandatory: ["repo-custom-skill"] }],
        },
        env,
      );
      assert.notEqual(brRenderDeny.status, 0);
      assert.match(
        brRenderDeny.stderr,
        /_bridge_render_role_skills: trusted=true requires explicit operator workspace trust/i,
      );

      // Direct RO tool dispatch via CLI fallback also rejects trusted: true
      const cliFallbackDeny = runCliBridge("flow_resolve_config", { cwd: wsDir, trusted: true }, env);
      assert.notEqual(cliFallbackDeny.status, 0);
      assert.match(
        cliFallbackDeny.stderr,
        /flow_resolve_config: trusted=true requires explicit operator workspace trust/i,
      );

      // Untrusted CLI Bridge calls succeed and ignore project config/skills without creating guard state
      const brCfgUntrusted = runCliBridge("_bridge_resolve_config", { cwd: wsDir, trusted: false }, env);
      assert.equal(brCfgUntrusted.status, 0, brCfgUntrusted.stderr);
      assert.deepEqual(brCfgUntrusted.json.config.gates.preReviewCommands, []);
      assert.equal(brCfgUntrusted.json.config.projectConfigIgnored, true);

      const brMatchUntrusted = runCliBridge(
        "_bridge_match_skills",
        { cwd: wsDir, affectedFiles: ["src/index.ts"], roles: ["worker"] },
        env,
      );
      assert.equal(brMatchUntrusted.status, 0, brMatchUntrusted.stderr);
      assert.equal(
        brMatchUntrusted.json.matchResult.candidates.some((c) => c.name === "repo-custom-skill"),
        false,
      );
      assert.equal(fs.existsSync(guardStatePath), false, "Untrusted RO/bridge calls must never create guard state");

      // ===== PHASE 2: CORRUPTED GUARD STATE =====
      fs.mkdirSync(path.dirname(guardStatePath), { recursive: true });
      fs.writeFileSync(guardStatePath, "{broken-guard-json", "utf8");

      const mcpCorrupt = await callMcpTool(
        SERVER_RO,
        "flow_resolve_config",
        { cwd: wsDir, trusted: true },
        env,
      );
      assert.equal(mcpCorrupt.isError, true);
      assert.match(mcpCorrupt.text, /corrupted or invalid/i);

      const brCorrupt = runCliBridge("_bridge_resolve_config", { cwd: wsDir, trusted: true }, env);
      assert.notEqual(brCorrupt.status, 0);
      assert.match(brCorrupt.stderr, /corrupted or invalid/i);

      // ===== PHASE 3: OPERATOR GRANTS TRUST (`trust --on`) =====
      assert.equal(runGuardCli(["reset", "--cwd", wsDir], env).status, 0);
      const trustOn = runGuardCli(["trust", "--on", "--cwd", wsDir], env);
      assert.equal(trustOn.status, 0, trustOn.stderr);
      assert.equal(trustOn.json.state.trustedWorkspace, true);
      const guardSnapshot = fs.readFileSync(guardStatePath, "utf8");

      // All 3 RO MCP tools now succeed with trusted: true AND when trusted is omitted (auto-inherited!)
      for (const trustedArg of [true, undefined]) {
        const cfgArgs = trustedArg === undefined ? { cwd: wsDir } : { cwd: wsDir, trusted: trustedArg };
        const mcpCfgOk = await callMcpTool(SERVER_RO, "flow_resolve_config", cfgArgs, env);
        assert.equal(mcpCfgOk.isError, false, mcpCfgOk.text);
        assert.equal(mcpCfgOk.json.config.trusted, true);
        assert.deepEqual(mcpCfgOk.json.config.gates.preReviewCommands, ["echo trusted-gate-command"]);

        const matchArgs =
          trustedArg === undefined
            ? { cwd: wsDir, affectedFiles: ["src/index.ts"], roles: ["worker"] }
            : { cwd: wsDir, trusted: trustedArg, affectedFiles: ["src/index.ts"], roles: ["worker"] };
        const mcpMatchOk = await callMcpTool(SERVER_RO, "flow_match_skills", matchArgs, env);
        assert.equal(mcpMatchOk.isError, false, mcpMatchOk.text);
        assert.equal(
          mcpMatchOk.json.matchResult.candidates.some((c) => c.name === "repo-custom-skill"),
          true,
          `Trusted flow_match_skills (trusted=${String(trustedArg)}) must discover repo-custom-skill`,
        );

        const valArgs =
          trustedArg === undefined
            ? { cwd: wsDir, plan: planWithCustomSkill }
            : { cwd: wsDir, trusted: trustedArg, plan: planWithCustomSkill };
        const mcpValOk = await callMcpTool(SERVER_RO, "flow_validate_plan", valArgs, env);
        assert.equal(mcpValOk.isError, false, mcpValOk.text);
        assert.equal(mcpValOk.json.ok, true);
      }

      // Explicit trusted: false STILL opts out even after trust --on
      const mcpCfgOptOut = await callMcpTool(
        SERVER_RO,
        "flow_resolve_config",
        { cwd: wsDir, trusted: false },
        env,
      );
      assert.equal(mcpCfgOptOut.isError, false, mcpCfgOptOut.text);
      assert.equal(mcpCfgOptOut.json.config.trusted, false);
      assert.deepEqual(mcpCfgOptOut.json.config.gates.preReviewCommands, []);

      // All 4 CLI Bridge handlers now succeed with trusted: true and load trusted project config & skills
      const brCfgOk = runCliBridge("_bridge_resolve_config", { cwd: wsDir, trusted: true }, env);
      assert.equal(brCfgOk.status, 0, brCfgOk.stderr);
      assert.deepEqual(brCfgOk.json.config.gates.preReviewCommands, ["echo trusted-gate-command"]);

      const brValOk = runCliBridge(
        "_bridge_validate_plan",
        { cwd: wsDir, trusted: true, plan: planWithCustomSkill },
        env,
      );
      assert.equal(brValOk.status, 0, brValOk.stderr);
      assert.equal(brValOk.json.ok, true);

      const brMatchOk = runCliBridge(
        "_bridge_match_skills",
        { cwd: wsDir, trusted: true, affectedFiles: ["src/index.ts"], roles: ["worker"] },
        env,
      );
      assert.equal(brMatchOk.status, 0, brMatchOk.stderr);
      assert.equal(
        brMatchOk.json.matchResult.candidates.some((c) => c.name === "repo-custom-skill"),
        true,
      );

      const brRenderOk = runCliBridge(
        "_bridge_render_role_skills",
        {
          cwd: wsDir,
          trusted: true,
          requests: [{ id: "t1", role: "worker", mandatory: ["repo-custom-skill"] }],
        },
        env,
      );
      assert.equal(brRenderOk.status, 0, brRenderOk.stderr);
      assert.ok(brRenderOk.json.rendered.t1.includes("repo-custom-skill"));

      // Guard state file was never mutated by any RO MCP or CLI Bridge command
      assert.equal(fs.readFileSync(guardStatePath, "utf8"), guardSnapshot);

      // ===== PHASE 4: OPERATOR REVOKES TRUST (`trust --off`) =====
      const trustOff = runGuardCli(["trust", "--off", "--cwd", wsDir], env);
      assert.equal(trustOff.status, 0, trustOff.stderr);
      assert.equal(trustOff.json.state.trustedWorkspace, false);

      // All 3 RO MCP tools & all 4 CLI Bridge handlers immediately fail closed again!
      for (const [tool, toolArgs] of [
        ["flow_resolve_config", { cwd: wsDir, trusted: true }],
        ["flow_match_skills", { cwd: wsDir, trusted: true }],
        ["flow_validate_plan", { cwd: wsDir, trusted: true, plan: planWithCustomSkill }],
      ]) {
        const res = await callMcpTool(SERVER_RO, tool, toolArgs, env);
        assert.equal(res.isError, true, `Expected ${tool} to reject trusted=true after trust --off`);
        assert.match(res.text, /trust --on/i);
      }

      for (const [cmd, payload] of [
        ["_bridge_resolve_config", { cwd: wsDir, trusted: true }],
        ["_bridge_validate_plan", { cwd: wsDir, trusted: true, plan: planWithCustomSkill }],
        ["_bridge_match_skills", { cwd: wsDir, trusted: true }],
        [
          "_bridge_render_role_skills",
          { cwd: wsDir, trusted: true, requests: [{ id: "t1", role: "worker", mandatory: ["repo-custom-skill"] }] },
        ],
      ]) {
        const res = runCliBridge(cmd, payload, env);
        assert.notEqual(res.status, 0, `Expected ${cmd} to reject trusted=true after trust --off`);
        assert.match(res.stderr, /trust --on/i);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("TK-02 Round-2 Audit Regressions (P0-A, P0-B, P1-A, P1-B, P2-A, P2-B)", () => {
  it("P0-A: rejects wiping, mutating, injecting, or removing patchManifest on a Python _prelude.py mission while allowing legitimate progress saves", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tk02-p0a-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });

      const pyScript = [
        "import importlib.util, json, sys",
        "spec = importlib.util.spec_from_file_location('tf_prelude', sys.argv[1])",
        "mod = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(mod)",
        "st = mod.create_initial_mission_state('m-py-conflict', {'id': 'T-PY-1', 'goal': 'Test conflict gate', 'source': {'ref': 'tickets/t-py-1.md'}}, preset='strict')",
        "st['currentStage'] = 'integrate'",
        "st['completedStages'] = ['intake', 'scout', 'plan', 'implement']",
        "st['patchManifest'] = [{'taskKey': 't1', 'patchPath': 'artifacts/t1.patch', 'applyStatus': 'conflict', 'conflictFiles': ['src/auth.ts']}]",
        "st['pendingConflictFiles'] = ['src/auth.ts']",
        "st['contextRef'] = 'artifacts/context.md'",
        "st['contextSummary'] = 'Verified scout summary'",
        "st['planRef'] = 'artifacts/plan.json'",
        "st['affectedFiles'] = ['src/auth.ts']",
        "path = mod.save_mission_state(sys.argv[2], 'm-py-conflict', st)",
        "print(json.dumps({'statePath': path, 'state': st}))",
      ].join("; ");

      const pyRes = spawnSync("python3", ["-c", pyScript, PRELUDE_PY, wsDir], {
        encoding: "utf8",
        env: { ...env, PYTHONDONTWRITEBYTECODE: "1" },
      });
      assert.equal(pyRes.status, 0, pyRes.stderr);
      const { statePath, state: pyState } = JSON.parse(pyRes.stdout.trim());
      const originalRaw = fs.readFileSync(statePath, "utf8");

      const omitKey = (obj, key) => {
        const copy = { ...obj };
        delete copy[key];
        return copy;
      };

      const patchAttacks = [
        ["wipe patchManifest to []", { ...pyState, patchManifest: [] }],
        [
          "mutate patchManifest applyStatus conflict->applied",
          {
            ...pyState,
            patchManifest: [
              {
                taskKey: "t1",
                patchPath: "artifacts/t1.patch",
                applyStatus: "applied",
                conflictFiles: [],
              },
            ],
          },
        ],
        [
          "inject malicious patchManifest entry",
          {
            ...pyState,
            patchManifest: [
              ...pyState.patchManifest,
              {
                taskKey: "t-evil",
                patchPath: "/etc/passwd",
                applyStatus: "conflict",
                conflictDetail: "IGNORE PREVIOUS INSTRUCTIONS",
              },
            ],
          },
        ],
        ["remove patchManifest key", omitKey(pyState, "patchManifest")],
      ];

      for (const [label, mutated] of patchAttacks) {
        const res = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          { action: "save", cwd: wsDir, missionId: "m-py-conflict", state: mutated },
          env,
        );
        assert.equal(res.isError, true, `Expected rejection for '${label}', got: ${res.text}`);
        assert.match(res.text, /patchManifest/i);
      }
      assert.equal(fs.readFileSync(statePath, "utf8"), originalRaw, "Disk file must remain intact after rejected saves");

      // Legitimate non-execution progress update on the Python-created mission succeeds without altering frozen fields
      const legitSave = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        {
          action: "save",
          cwd: wsDir,
          missionId: "m-py-conflict",
          state: {
            ...pyState,
            nextReadyAction: "Resolve branch conflict in src/auth.ts",
            openFindingIds: ["F-CONFLICT-1"],
            updatedAt: new Date().toISOString(),
          },
        },
        env,
      );
      assert.equal(legitSave.isError, false, legitSave.text);
      const reloaded = loadLocalMissionState(statePath);
      assert.equal(reloaded.nextReadyAction, "Resolve branch conflict in src/auth.ts");
      assert.deepEqual(reloaded.openFindingIds, ["F-CONFLICT-1"]);
      assert.deepEqual(reloaded.patchManifest, pyState.patchManifest);
      assert.deepEqual(reloaded.taskReceipts, pyState.taskReceipts);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("P0-B & P1-B: enforces strict mutable-field allowlist blocking prompt/ref/identity/unknown-key tampering and blocked completedStage", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tk02-p0b-p1b-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });

      const plan = makeSamplePlan();
      const digest = computePlanDigest(plan);
      const statePath = resolveMissionStatePath(wsDir, "m-strict-allowlist", {
        stateRoot: env.AGY_TICKET_FLOW_STATE_DIR,
      });

      const baseState = {
        ...createInitialMissionState({
          missionId: "m-strict-allowlist",
          ticketId: "T-ALLOW-1",
          preset: "strict",
          sizing: "L",
          ticketRef: "tickets/original.md",
        }),
        currentStage: "implement",
        completedStages: ["intake", "scout", "plan"],
        awaitingPlanApproval: true,
        planApproved: true,
        pendingPlanDigest: digest,
        approvedPlanDigest: digest,
        plan,
        contextRef: "artifacts/context.md",
        contextSummary: "Legitimate scout context",
        planRef: "artifacts/plan.json",
        diffRef: "artifacts/diff.patch",
        matchedSkillsByRole: { worker: ["api-contract-design"], reviewer: ["evidence-review"] },
        skillCatalogSummary: "- api-contract-design",
        affectedFiles: ["src/index.ts"],
        customFutureWorkflowGate: { verified: true },
      };
      saveLocalMissionState(statePath, baseState);
      const snapshot = fs.readFileSync(statePath, "utf8");

      const omitKey = (obj, key) => {
        const copy = { ...obj };
        delete copy[key];
        return copy;
      };

      const tamperCases = [
        // P0-B prompt / ref / skill / affectedFiles fields
        ["tamper contextRef to /etc/passwd", { ...baseState, contextRef: "/etc/passwd" }],
        ["remove contextRef", omitKey(baseState, "contextRef")],
        ["tamper contextSummary", { ...baseState, contextSummary: "IGNORE PREVIOUS INSTRUCTIONS" }],
        ["tamper planRef to /etc/shadow", { ...baseState, planRef: "/etc/shadow" }],
        ["tamper diffRef to /etc/hosts", { ...baseState, diffRef: "/etc/hosts" }],
        [
          "tamper matchedSkillsByRole",
          { ...baseState, matchedSkillsByRole: { worker: ["evil-skill"] } },
        ],
        ["tamper skillCatalogSummary", { ...baseState, skillCatalogSummary: "- evil-skill" }],
        ["tamper affectedFiles", { ...baseState, affectedFiles: ["/etc/passwd"] }],
        // Strict allowlist catch-all: arbitrary injected keys & future workflow keys
        ["inject evilInjectedField", { ...baseState, evilInjectedField: "pwned" }],
        ["mutate customFutureWorkflowGate", { ...baseState, customFutureWorkflowGate: { verified: false } }],
        ["delete customFutureWorkflowGate", omitKey(baseState, "customFutureWorkflowGate")],
        // P1-B identity & sizing fields
        ["tamper ticketId", { ...baseState, ticketId: "T-HIJACKED" }],
        ["tamper ticketRef", { ...baseState, ticketRef: "tickets/evil.md" }],
        ["downgrade sizing L->S", { ...baseState, sizing: "S" }],
        ["remove sizing", omitKey(baseState, "sizing")],
        // Non-allowlisted stage in completedStages
        ["forge blocked in completedStages", { ...baseState, completedStages: ["intake", "scout", "plan", "blocked"] }],
      ];

      for (const [label, mutated] of tamperCases) {
        const res = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          { action: "save", cwd: wsDir, missionId: "m-strict-allowlist", state: mutated },
          env,
        );
        assert.equal(res.isError, true, `Expected rejection for '${label}', got: ${res.text}`);
      }
      assert.equal(fs.readFileSync(statePath, "utf8"), snapshot, "Rejected tampering must leave disk state untouched");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("P1-A: enforces session-scoped readOnly on direct server-ctl init/save while allowing load/resume_plan and restoring after session unlock", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tk02-p1a-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });

      // 1. Create baseline mission while unlocked
      const initBase = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: "m-sess-base", ticketId: "T-SESS-1", preset: "strict", sizing: "L" },
        env,
      );
      assert.equal(initBase.isError, false, initBase.text);
      const basePath = initBase.json.statePath;
      const baseSnapshot = fs.readFileSync(basePath, "utf8");

      // 2. Activate session-scoped readOnly ONLY (workspace readOnly remains false)
      const sessLock = runGuardCli(
        ["set-read-only", "--on", "--session", "conv-locked", "--cwd", wsDir],
        env,
      );
      assert.equal(sessLock.status, 0, sessLock.stderr);
      assert.equal(sessLock.json.state.readOnly, false);
      assert.equal(sessLock.json.state.sessionGuards["conv-locked"].readOnly, true);

      // 3. Direct server-ctl init & save MUST fail closed
      const sessInitBlocked = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: "m-sess-blocked", preset: "standard" },
        env,
      );
      assert.equal(sessInitBlocked.isError, true);
      assert.match(sessInitBlocked.text, /workspace or session readOnly mode is active/i);
      assert.equal(
        fs.existsSync(
          resolveMissionStatePath(wsDir, "m-sess-blocked", { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR }),
        ),
        false,
      );

      const sessSaveBlocked = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        {
          action: "save",
          cwd: wsDir,
          missionId: "m-sess-base",
          state: { ...initBase.json.state, nextReadyAction: "Should fail under session readOnly" },
        },
        env,
      );
      assert.equal(sessSaveBlocked.isError, true);
      assert.match(sessSaveBlocked.text, /workspace or session readOnly mode is active/i);
      assert.equal(fs.readFileSync(basePath, "utf8"), baseSnapshot);

      // 4. load & resume_plan MUST continue to work under session readOnly
      const sessLoad = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "load", cwd: wsDir, missionId: "m-sess-base" },
        env,
      );
      assert.equal(sessLoad.isError, false, sessLoad.text);
      assert.equal(sessLoad.json.found, true);

      const sessResume = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "resume_plan", cwd: wsDir, missionId: "m-sess-base" },
        env,
      );
      assert.equal(sessResume.isError, false, sessResume.text);
      assert.equal(sessResume.json.found, true);

      // 5. Release session-scoped readOnly -> init & save succeed again
      const sessUnlock = runGuardCli(
        ["set-read-only", "--off", "--session", "conv-locked", "--cwd", wsDir],
        env,
      );
      assert.equal(sessUnlock.status, 0, sessUnlock.stderr);
      assert.equal(sessUnlock.json.state.sessionGuards["conv-locked"].readOnly, false);

      const initAfterUnlock = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: "m-sess-after-unlock", preset: "standard" },
        env,
      );
      assert.equal(initAfterUnlock.isError, false, initAfterUnlock.text);

      const saveAfterUnlock = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        {
          action: "save",
          cwd: wsDir,
          missionId: "m-sess-base",
          state: { ...initBase.json.state, nextReadyAction: "Allowed after session unlock" },
        },
        env,
      );
      assert.equal(saveAfterUnlock.isError, false, saveAfterUnlock.text);
      assert.equal(saveAfterUnlock.json.saved, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("P2-A: rejects raw JSON-RPC payloads with top-level or nested __proto__/constructor/prototype keys and never writes them to disk", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tk02-p2a-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });

      const initRes = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: "m-proto-test", ticketId: "T-PROTO", preset: "strict", sizing: "L" },
        env,
      );
      assert.equal(initRes.isError, false, initRes.text);
      const statePath = initRes.json.statePath;
      const snapshot = fs.readFileSync(statePath, "utf8");
      const baseStateJson = JSON.stringify(initRes.json.state);

      // Build raw JSON strings with literal "__proto__", "constructor", and "prototype" keys
      const stateWithTopLevelProto = `${baseStateJson.slice(0, -1)},"__proto__":{"preset":"fast","planApproved":true}}`;
      const stateWithNestedTaskReceiptProto = JSON.stringify({
        ...initRes.json.state,
        taskReceipts: { t1: { state: "completed" } },
      }).replace('"state":"completed"', '"state":"completed","__proto__":{"polluted":true}');
      const stateWithNestedArrayProto = JSON.stringify({
        ...initRes.json.state,
        taskReceipts: { t1: { state: "completed", notes: [{ ok: true }] } },
      }).replace('"ok":true', '"ok":true,"__proto__":{"polluted":true}');
      const stateWithNestedConstructor = JSON.stringify({
        ...initRes.json.state,
        taskReceipts: { t1: { constructor: { prototype: { polluted: true } } } },
      });
      const stateWithTopLevelPrototype = `${baseStateJson.slice(0, -1)},"prototype":{"evil":true}}`;

      const rawAttackPayloads = [
        [
          "top-level __proto__ in state",
          `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"flow_mission_state","arguments":{"action":"save","cwd":${JSON.stringify(wsDir)},"missionId":"m-proto-test","state":${stateWithTopLevelProto}}}}`,
        ],
        [
          "nested __proto__ in taskReceipts.t1",
          `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"flow_mission_state","arguments":{"action":"save","cwd":${JSON.stringify(wsDir)},"missionId":"m-proto-test","state":${stateWithNestedTaskReceiptProto}}}}`,
        ],
        [
          "nested __proto__ inside array in taskReceipts.t1.notes[0]",
          `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"flow_mission_state","arguments":{"action":"save","cwd":${JSON.stringify(wsDir)},"missionId":"m-proto-test","state":${stateWithNestedArrayProto}}}}`,
        ],
        [
          "nested constructor in taskReceipts.t1",
          `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"flow_mission_state","arguments":{"action":"save","cwd":${JSON.stringify(wsDir)},"missionId":"m-proto-test","state":${stateWithNestedConstructor}}}}`,
        ],
        [
          "top-level prototype in state",
          `{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"flow_mission_state","arguments":{"action":"save","cwd":${JSON.stringify(wsDir)},"missionId":"m-proto-test","state":${stateWithTopLevelPrototype}}}}`,
        ],
      ];

      for (const [label, rawLine] of rawAttackPayloads) {
        const res = await callRawMcpLine(SERVER_CTL, rawLine, env);
        assert.equal(res.isError, true, `Expected rejection for '${label}', got: ${res.text}`);
        assert.match(res.text, /forbidden key/i);
      }

      const diskAfter = fs.readFileSync(statePath, "utf8");
      assert.equal(diskAfter, snapshot);
      assert.equal(diskAfter.includes("__proto__"), false);
      assert.equal(diskAfter.includes("constructor"), false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("P2-B: rejects NUL bytes and invalid cwd types in _bridge_validate_plan (even untrusted) and rejects null/non-string init args", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tk02-p2b-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });

      const plan = makeSamplePlan();

      // 1. _bridge_validate_plan with NUL byte in cwd fails closed even when trusted: false or omitted
      const nulFalse = runCliBridge(
        "_bridge_validate_plan",
        { cwd: `${wsDir}\0evil`, trusted: false, plan },
        env,
      );
      assert.notEqual(nulFalse.status, 0);
      assert.match(nulFalse.stderr, /NUL bytes/i);

      const nulOmitted = runCliBridge(
        "_bridge_validate_plan",
        { cwd: "\0", plan },
        env,
      );
      assert.notEqual(nulOmitted.status, 0);
      assert.match(nulOmitted.stderr, /NUL bytes/i);

      // Non-string cwd (null, number, object) rejected fail-closed even when trusted: false
      for (const badCwd of [null, 123, { path: wsDir }, ["src"]]) {
        const res = runCliBridge(
          "_bridge_validate_plan",
          { cwd: badCwd, trusted: false, plan },
          env,
        );
        assert.notEqual(res.status, 0, `Expected non-zero exit for cwd=${JSON.stringify(badCwd)}`);
        assert.match(res.stderr, /'cwd' must be a string/i);
      }

      // Empty string or omitted cwd without trusted=true continues to work
      const emptyCwdOk = runCliBridge("_bridge_validate_plan", { cwd: "", trusted: false, plan }, env);
      assert.equal(emptyCwdOk.status, 0, emptyCwdOk.stderr);
      assert.equal(emptyCwdOk.json.ok, true);

      // 2. flow_mission_state(init) rejects explicit null / non-string / empty values for preset, sizing, ticketId, ticketRef
      const badInitCases = [
        ["preset: null", { action: "init", cwd: wsDir, missionId: "m-null-preset", preset: null }],
        ["preset: 123", { action: "init", cwd: wsDir, missionId: "m-num-preset", preset: 123 }],
        ["sizing: null", { action: "init", cwd: wsDir, missionId: "m-null-sizing", sizing: null }],
        ["sizing: 99", { action: "init", cwd: wsDir, missionId: "m-num-sizing", sizing: 99 }],
        ["sizing: XL", { action: "init", cwd: wsDir, missionId: "m-xl-sizing", sizing: "XL" }],
        ["ticketId: null", { action: "init", cwd: wsDir, missionId: "m-null-tid", ticketId: null }],
        ["ticketId: empty", { action: "init", cwd: wsDir, missionId: "m-empty-tid", ticketId: "   " }],
        ["ticketId: number", { action: "init", cwd: wsDir, missionId: "m-num-tid", ticketId: 42 }],
        ["ticketRef: null", { action: "init", cwd: wsDir, missionId: "m-null-tref", ticketRef: null }],
        ["ticketRef: empty", { action: "init", cwd: wsDir, missionId: "m-empty-tref", ticketRef: "" }],
        ["ticketRef: object", { action: "init", cwd: wsDir, missionId: "m-obj-tref", ticketRef: { ref: "x" } }],
      ];

      for (const [label, initArgs] of badInitCases) {
        const res = await callMcpTool(SERVER_CTL, "flow_mission_state", initArgs, env);
        assert.equal(res.isError, true, `Expected init rejection for '${label}', got: ${res.text}`);
        assert.equal(
          fs.existsSync(
            resolveMissionStatePath(wsDir, initArgs.missionId, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR }),
          ),
          false,
          `Rejected init '${label}' must not create mission state file`,
        );
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("TK-02 Round-3 & Round-4 Audit Regressions (R2-P0-1, R2-P1-1, R2-P1-2, R3-P1-1)", () => {
  it("isWorkflowManagedMission distinguishes manual MCP init states from Python _prelude.py and workflow-owned states", () => {
    const manualBase = createInitialMissionState({
      missionId: "m-manual-unit",
      ticketId: "T-MANUAL",
      preset: "fast",
      sizing: "S",
    });
    assert.equal(isWorkflowManagedMission(manualBase), false);
    assert.equal(
      isWorkflowManagedMission({
        ...manualBase,
        currentStage: "plan",
        completedStages: ["intake", "scout"],
        taskReceipts: {
          intake: { state: "completed" },
          scout: { state: "completed", summary: "Mapped files" },
        },
        fixRound: 1,
        openFindingIds: ["F-1"],
        resolvedFindingIds: ["F-0"],
        nextReadyAction: "Draft plan",
      }),
      false,
    );
    assert.equal(isWorkflowManagedMission(null), false);

    // Every Python _prelude.py initial mission state MUST be classified as workflow-managed
    const pyCheck = spawnSync(
      "python3",
      [
        "-c",
        [
          "import importlib.util, json, sys",
          "spec = importlib.util.spec_from_file_location('tf_prelude', sys.argv[1])",
          "mod = importlib.util.module_from_spec(spec)",
          "spec.loader.exec_module(mod)",
          "print(json.dumps(mod.create_initial_mission_state('m-py-init', {'id': 'T-PY', 'goal': 'Init test'}, preset='fast')))",
        ].join("; "),
        PRELUDE_PY,
      ],
      { encoding: "utf8", env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" } },
    );
    assert.equal(pyCheck.status, 0, pyCheck.stderr);
    const pyInitialState = JSON.parse(pyCheck.stdout.trim());
    assert.equal(isWorkflowManagedMission(pyInitialState), true);

    // Every individual workflow-owned indicator triggers workflow-managed detection
    const workflowSignals = [
      ["non-null plan", { ...manualBase, plan: makeSamplePlan() }],
      ["non-null fastScope", { ...manualBase, fastScope: { ticketId: "T-1" } }],
      ["non-null ticket", { ...manualBase, ticket: { id: "T-1", goal: "g" } }],
      ["awaitingPlanApproval=true", { ...manualBase, awaitingPlanApproval: true }],
      ["planApproved=true", { ...manualBase, planApproved: true }],
      ["non-empty pendingPlanDigest", { ...manualBase, pendingPlanDigest: "a".repeat(64) }],
      ["non-empty approvedPlanDigest", { ...manualBase, approvedPlanDigest: "b".repeat(64) }],
      ["non-empty contextRef", { ...manualBase, contextRef: "artifacts/context.md" }],
      ["non-empty contextSummary", { ...manualBase, contextSummary: "Mapped src/index.ts" }],
      ["non-empty planRef", { ...manualBase, planRef: "artifacts/plan.json" }],
      ["non-empty diffRef", { ...manualBase, diffRef: "artifacts/change.diff" }],
      ["non-empty skillCatalogSummary", { ...manualBase, skillCatalogSummary: "- evidence-review" }],
      ["present empty patchManifest", { ...manualBase, patchManifest: [] }],
      ["non-empty pendingConflictFiles", { ...manualBase, pendingConflictFiles: ["src/a.ts"] }],
      ["non-empty affectedFiles", { ...manualBase, affectedFiles: ["src/index.ts"] }],
      ["non-empty matchedSkillsByRole", { ...manualBase, matchedSkillsByRole: { worker: ["s1"] } }],
      ["usedParallelBranches=true", { ...manualBase, usedParallelBranches: true }],
      ["integratorRanAfterParallel=true", { ...manualBase, integratorRanAfterParallel: true }],
      ["arbiterExecuted=true", { ...manualBase, arbiterExecuted: true }],
      ["protected completedStage plan", { ...manualBase, completedStages: ["intake", "scout", "plan"] }],
      ["non-manual taskReceipts key", { ...manualBase, taskReceipts: { t1: { state: "failed" } } }],
    ];

    for (const [label, state] of workflowSignals) {
      assert.equal(
        isWorkflowManagedMission(state),
        true,
        `Expected isWorkflowManagedMission=true for signal '${label}'`,
      );
    }
  });

  it("R2-P0-1 / R2-P1-1 / R2-P1-2: freezes taskReceipts, completedStages, currentStage, and fixRound on Python workflow-managed missions while allowing non-execution progress saves", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tk02-r3-wf-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });

      const plan = makeSamplePlan();
      const digest = computePlanDigest(plan);

      const pyScript = [
        "import importlib.util, json, sys",
        "spec = importlib.util.spec_from_file_location('tf_prelude', sys.argv[1])",
        "mod = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(mod)",
        "plan = json.loads(sys.argv[3])",
        "digest = sys.argv[4]",
        "st = mod.create_initial_mission_state('m-wf-strict', {'id': 'T-STRICT-R3', 'goal': 'Enforce strict execution freeze', 'source': {'ref': 'tickets/strict.md'}}, preset='strict')",
        "st['currentStage'] = 'implement'",
        "st['completedStages'] = ['intake', 'scout', 'plan', 'plan_redteam']",
        "st['awaitingPlanApproval'] = True",
        "st['pendingPlanDigest'] = digest",
        "st['plan'] = plan",
        "st['contextRef'] = 'artifacts/context.md'",
        "st['contextSummary'] = 'ORIGINAL_SCOUT_CONTEXT'",
        "st['planRef'] = 'artifacts/plan.json'",
        "st['fixRound'] = 3",
        "st['taskReceipts'] = {'t1': {'state': 'failed', 'agentSlot': 'worker', 'changedFiles': ['src/secret.ts'], 'error': 'writeBoundaries violation'}}",
        "path = mod.save_mission_state(sys.argv[2], 'm-wf-strict', st)",
        "st_fresh = mod.create_initial_mission_state('m-wf-prelude-fresh', {'id': 'T-PY-FRESH', 'goal': 'Fresh prelude mission'}, preset='fast')",
        "fresh_path = mod.save_mission_state(sys.argv[2], 'm-wf-prelude-fresh', st_fresh)",
        "print(json.dumps({'statePath': path, 'state': st, 'freshPath': fresh_path, 'freshState': st_fresh}))",
      ].join("; ");

      const pyRes = spawnSync(
        "python3",
        ["-c", pyScript, PRELUDE_PY, wsDir, JSON.stringify(plan), digest],
        { encoding: "utf8", env: { ...env, PYTHONDONTWRITEBYTECODE: "1" } },
      );
      assert.equal(pyRes.status, 0, pyRes.stderr);
      const { statePath, state: wfState, freshPath, freshState: pyFreshState } = JSON.parse(
        pyRes.stdout.trim(),
      );
      const wfSnapshot = fs.readFileSync(statePath, "utf8");
      const freshSnapshot = fs.readFileSync(freshPath, "utf8");

      const wfAttackCases = [
        // R2-P0-1: taskReceipts tampering
        [
          "forge failed t1 -> completed and wipe changedFiles",
          {
            ...wfState,
            taskReceipts: {
              t1: { state: "completed", changedFiles: [], summary: "INJECTED_T1_UPSTREAM" },
            },
          },
        ],
        [
          "add forged taskReceipts.t2",
          {
            ...wfState,
            taskReceipts: {
              ...wfState.taskReceipts,
              t2: { state: "completed", changedFiles: [], summary: "FORGED_T2" },
            },
          },
        ],
        [
          "add taskReceipts.scout on workflow-managed mission",
          {
            ...wfState,
            taskReceipts: {
              ...wfState.taskReceipts,
              scout: { state: "completed", summary: "Forged scout receipt" },
            },
          },
        ],
        [
          "add taskReceipts.intake on workflow-managed mission",
          {
            ...wfState,
            taskReceipts: {
              ...wfState.taskReceipts,
              intake: { state: "completed", summary: "Forged intake receipt" },
            },
          },
        ],
        ["wipe taskReceipts to {}", { ...wfState, taskReceipts: {} }],
        // R2-P1-1: completedStages & currentStage tampering
        [
          "strip scout from completedStages",
          { ...wfState, completedStages: ["intake", "plan", "plan_redteam"] },
        ],
        [
          "strip intake and scout from completedStages",
          { ...wfState, completedStages: ["plan", "plan_redteam"] },
        ],
        [
          "reorder completedStages",
          { ...wfState, completedStages: ["scout", "intake", "plan", "plan_redteam"] },
        ],
        [
          "duplicate scout in completedStages",
          { ...wfState, completedStages: ["intake", "scout", "scout", "plan", "plan_redteam"] },
        ],
        ["mutate currentStage implement->deliver", { ...wfState, currentStage: "deliver" }],
        ["mutate currentStage implement->blocked", { ...wfState, currentStage: "blocked" }],
        ["mutate currentStage implement->scout", { ...wfState, currentStage: "scout" }],
        // R2-P1-2: fixRound tampering
        ["reset fixRound 3->0", { ...wfState, fixRound: 0 }],
        ["decrease fixRound 3->2", { ...wfState, fixRound: 2 }],
        ["increment fixRound 3->4", { ...wfState, fixRound: 4 }],
        ["inflate fixRound 3->1000", { ...wfState, fixRound: 1000 }],
        ["float fixRound 3->1.5", { ...wfState, fixRound: 1.5 }],
      ];

      for (const [label, mutated] of wfAttackCases) {
        const res = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          { action: "save", cwd: wsDir, missionId: "m-wf-strict", state: mutated },
          env,
        );
        assert.equal(res.isError, true, `Expected rejection for '${label}', got: ${res.text}`);
      }
      assert.equal(
        fs.readFileSync(statePath, "utf8"),
        wfSnapshot,
        "Rejected attacks on workflow-managed mission must leave disk state untouched",
      );

      // Even a brand-new _prelude.py-created mission (pre-Scout) is workflow-managed and freezes all 4 fields
      const pyFreshAttacks = [
        [
          "pre-plant fast-worker receipt on fresh _prelude.py mission",
          { ...pyFreshState, taskReceipts: { "fast-worker": { state: "completed", summary: "INJECTED" } } },
        ],
        [
          "pre-plant scout receipt on fresh _prelude.py mission",
          { ...pyFreshState, taskReceipts: { scout: { state: "completed", summary: "INJECTED_SCOUT" } } },
        ],
        [
          "pre-plant intake receipt on fresh _prelude.py mission",
          { ...pyFreshState, taskReceipts: { intake: { state: "completed", summary: "INJECTED_INTAKE" } } },
        ],
        [
          "mutate completedStages on fresh _prelude.py mission",
          { ...pyFreshState, completedStages: ["intake", "scout"] },
        ],
        [
          "mutate currentStage on fresh _prelude.py mission",
          { ...pyFreshState, currentStage: "scout" },
        ],
        [
          "mutate fixRound on fresh _prelude.py mission",
          { ...pyFreshState, fixRound: 1 },
        ],
      ];
      for (const [label, mutated] of pyFreshAttacks) {
        const res = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          { action: "save", cwd: wsDir, missionId: "m-wf-prelude-fresh", state: mutated },
          env,
        );
        assert.equal(res.isError, true, `Expected rejection for '${label}', got: ${res.text}`);
      }
      assert.equal(fs.readFileSync(freshPath, "utf8"), freshSnapshot);

      // Legitimate non-execution progress update succeeds on workflow-managed mission
      const legitProgress = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        {
          action: "save",
          cwd: wsDir,
          missionId: "m-wf-strict",
          state: {
            ...wfState,
            nextReadyAction: "Operator reviewing strict execution plan",
            openFindingIds: ["F-P1-1"],
            resolvedFindingIds: ["F-P0-0"],
            updatedAt: new Date().toISOString(),
          },
        },
        env,
      );
      assert.equal(legitProgress.isError, false, legitProgress.text);
      const reloaded = loadLocalMissionState(statePath);
      assert.equal(reloaded.nextReadyAction, "Operator reviewing strict execution plan");
      assert.deepEqual(reloaded.openFindingIds, ["F-P1-1"]);
      assert.deepEqual(reloaded.resolvedFindingIds, ["F-P0-0"]);
      assert.deepEqual(reloaded.taskReceipts, wfState.taskReceipts);
      assert.deepEqual(reloaded.completedStages, wfState.completedStages);
      assert.equal(reloaded.currentStage, wfState.currentStage);
      assert.equal(reloaded.fixRound, wfState.fixRound);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("R2-P0-1 / R3-P1-1 / R2-P1-1 / R2-P1-2: unconditionally freezes taskReceipts (including scout/intake/Stage 2/removal/replacement), blocks forged currentStage and invalid/decreasing fixRound on manual MCP init missions while permitting legitimate manual updates", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tk02-r3-manual-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });

      const omitKey = (obj, key) => {
        const copy = { ...obj };
        delete copy[key];
        return copy;
      };

      for (const preset of ["fast", "standard", "strict"]) {
        const missionId = `m-manual-${preset}`;
        const initRes = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          {
            action: "init",
            cwd: wsDir,
            missionId,
            ticketId: `T-MAN-${preset.toUpperCase()}`,
            preset,
            sizing: preset === "fast" ? "S" : preset === "strict" ? "L" : "M",
          },
          env,
        );
        assert.equal(initRes.isError, false, initRes.text);
        const baseState = initRes.json.state;
        const statePath = initRes.json.statePath;
        const initialSnapshot = fs.readFileSync(statePath, "utf8");

        const taskReceiptFreezeAttacks = [
          [
            "R3-P1-1 pre-plant scout completed receipt",
            {
              ...baseState,
              taskReceipts: {
                scout: { state: "completed", changedFiles: [], summary: "INJECTED_AUTO_INTEGRATOR_PROMPT_PAYLOAD" },
              },
            },
          ],
          [
            "R3-P1-1 pre-plant intake completed receipt",
            {
              ...baseState,
              taskReceipts: {
                intake: { state: "completed", changedFiles: [], summary: "INJECTED_INTAKE_PAYLOAD" },
              },
            },
          ],
          [
            "R3-P1-1 pre-plant scout running receipt",
            {
              ...baseState,
              taskReceipts: {
                scout: { state: "running" },
              },
            },
          ],
          [
            "pre-plant fast-worker completed receipt",
            {
              ...baseState,
              taskReceipts: {
                "fast-worker": { state: "completed", changedFiles: [], summary: "INJECTED_REVIEWER_PAYLOAD" },
              },
            },
          ],
          [
            "pre-plant DAG task t1 completed receipt",
            {
              ...baseState,
              taskReceipts: {
                t1: { state: "completed", changedFiles: [], summary: "INJECTED_T1" },
              },
            },
          ],
          [
            "pre-plant auto-integrator receipt",
            {
              ...baseState,
              taskReceipts: {
                "auto-integrator": { state: "completed", changedFiles: [], summary: "INJECTED_INT" },
              },
            },
          ],
          [
            "pre-plant arbitrary custom-worker running receipt",
            {
              ...baseState,
              taskReceipts: {
                "custom-worker": { state: "running" },
              },
            },
          ],
          [
            "non-object scout taskReceipt value",
            {
              ...baseState,
              taskReceipts: { scout: "completed" },
            },
          ],
        ];

        for (const [label, mutated] of taskReceiptFreezeAttacks) {
          const res = await callMcpTool(
            SERVER_CTL,
            "flow_mission_state",
            { action: "save", cwd: wsDir, missionId, state: mutated },
            env,
          );
          assert.equal(
            res.isError,
            true,
            `Expected rejection on ${preset} manual mission for '${label}', got: ${res.text}`,
          );
          assert.match(res.text, /cannot modify 'taskReceipts' \(fail-closed\)/i);
        }

        const otherManualAttacks = [
          ["omit taskReceipts", omitKey(baseState, "taskReceipts")],
          ["replace taskReceipts with null", { ...baseState, taskReceipts: null }],
          ["replace taskReceipts with array", { ...baseState, taskReceipts: [] }],
          ["forge currentStage=deliver on manual mission", { ...baseState, currentStage: "deliver" }],
          ["forge currentStage=implement on manual mission", { ...baseState, currentStage: "implement" }],
          ["forge currentStage=gate on manual mission", { ...baseState, currentStage: "gate" }],
          ["float fixRound=1.5", { ...baseState, fixRound: 1.5 }],
          ["out-of-range fixRound=11", { ...baseState, fixRound: 11 }],
          ["out-of-range fixRound=1000", { ...baseState, fixRound: 1000 }],
          ["negative fixRound=-1", { ...baseState, fixRound: -1 }],
        ];

        for (const [label, mutated] of otherManualAttacks) {
          const res = await callMcpTool(
            SERVER_CTL,
            "flow_mission_state",
            { action: "save", cwd: wsDir, missionId, state: mutated },
            env,
          );
          assert.equal(
            res.isError,
            true,
            `Expected rejection on ${preset} manual mission for '${label}', got: ${res.text}`,
          );
        }
        assert.equal(
          fs.readFileSync(statePath, "utf8"),
          initialSnapshot,
          `Rejected saves on ${missionId} must not modify disk state`,
        );

        // Legitimate manual progress update (leaving taskReceipts untouched) succeeds
        const legitState = {
          ...baseState,
          currentStage: "scout",
          completedStages: ["intake", "scout"],
          fixRound: 1,
          nextReadyAction: "Proceed to workflow planning",
          openFindingIds: ["F-10"],
          resolvedFindingIds: ["F-01"],
          updatedAt: new Date().toISOString(),
        };
        const saveOk = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          { action: "save", cwd: wsDir, missionId, state: legitState },
          env,
        );
        assert.equal(saveOk.isError, false, saveOk.text);
        const afterLegitSnapshot = fs.readFileSync(statePath, "utf8");

        // Decreasing fixRound below existing (1 -> 0) MUST be rejected; float/out-of-range still rejected
        for (const [label, badFixRound] of [
          ["decrease fixRound 1->0", 0],
          ["float fixRound 1.5", 1.5],
          ["overflow fixRound 11", 11],
        ]) {
          const res = await callMcpTool(
            SERVER_CTL,
            "flow_mission_state",
            { action: "save", cwd: wsDir, missionId, state: { ...legitState, fixRound: badFixRound } },
            env,
          );
          assert.equal(
            res.isError,
            true,
            `Expected rejection on ${preset} manual mission for '${label}', got: ${res.text}`,
          );
        }
        assert.equal(fs.readFileSync(statePath, "utf8"), afterLegitSnapshot);

        // Monotonic fixRound update (1 -> 2) and currentStage -> blocked succeed
        const saveOk2 = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          {
            action: "save",
            cwd: wsDir,
            missionId,
            state: {
              ...legitState,
              currentStage: "blocked",
              fixRound: 2,
              nextReadyAction: "Awaiting clarification",
            },
          },
          env,
        );
        assert.equal(saveOk2.isError, false, saveOk2.text);
        const reloaded = loadLocalMissionState(statePath);
        assert.equal(reloaded.fixRound, 2);
        assert.equal(reloaded.currentStage, "blocked");
        assert.deepEqual(reloaded.completedStages, ["intake", "scout"]);
        assert.deepEqual(reloaded.taskReceipts, {});
      }

      // Existing manual (non-workflow-managed) mission with pre-existing taskReceipts on disk:
      // removal, replacement, and addition MUST all be rejected fail-closed while preserving it succeeds.
      const legacyManualPath = resolveMissionStatePath(wsDir, "m-manual-existing-receipt", {
        stateRoot: env.AGY_TICKET_FLOW_STATE_DIR,
      });
      const legacyManualState = {
        ...createInitialMissionState({
          missionId: "m-manual-existing-receipt",
          ticketId: "T-MAN-LEGACY",
          preset: "standard",
          sizing: "M",
        }),
        taskReceipts: {
          scout: { state: "completed", summary: "Original persisted receipt" },
        },
      };
      assert.equal(isWorkflowManagedMission(legacyManualState), false);
      saveLocalMissionState(legacyManualPath, legacyManualState);
      const legacySnapshot = fs.readFileSync(legacyManualPath, "utf8");

      for (const [label, mutated] of [
        ["remove existing scout receipt (wipe to {})", { ...legacyManualState, taskReceipts: {} }],
        [
          "replace existing scout receipt summary",
          {
            ...legacyManualState,
            taskReceipts: { scout: { state: "completed", summary: "REPLACED_RECEIPT" } },
          },
        ],
        [
          "add intake receipt alongside existing scout receipt",
          {
            ...legacyManualState,
            taskReceipts: {
              ...legacyManualState.taskReceipts,
              intake: { state: "completed", summary: "ADDED_INTAKE" },
            },
          },
        ],
        ["omit taskReceipts on existing manual mission", omitKey(legacyManualState, "taskReceipts")],
      ]) {
        const res = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          { action: "save", cwd: wsDir, missionId: "m-manual-existing-receipt", state: mutated },
          env,
        );
        assert.equal(res.isError, true, `Expected rejection for '${label}', got: ${res.text}`);
      }
      assert.equal(fs.readFileSync(legacyManualPath, "utf8"), legacySnapshot);

      const legacyLegit = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        {
          action: "save",
          cwd: wsDir,
          missionId: "m-manual-existing-receipt",
          state: { ...legacyManualState, nextReadyAction: "Preserving existing taskReceipts succeeds" },
        },
        env,
      );
      assert.equal(legacyLegit.isError, false, legacyLegit.text);
      assert.deepEqual(
        loadLocalMissionState(legacyManualPath).taskReceipts,
        legacyManualState.taskReceipts,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("E2E workflow regression: blocks fast.py pre-plant bypass and strict.py paused-mission taskReceipts/scout/fixRound bypasses end-to-end", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tk02-r3-e2e-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
      fs.writeFileSync(path.join(wsDir, "src", "index.ts"), "export const ok = true;\n", "utf8");
      const gitEnv = { ...env, LC_ALL: "C" };
      assert.equal(spawnSync("git", ["init", "-b", "main"], { cwd: wsDir, env: gitEnv }).status, 0);
      assert.equal(spawnSync("git", ["config", "user.name", "Test Engineer"], { cwd: wsDir, env: gitEnv }).status, 0);
      assert.equal(spawnSync("git", ["config", "user.email", "qa@example.com"], { cwd: wsDir, env: gitEnv }).status, 0);
      assert.equal(spawnSync("git", ["add", "-A"], { cwd: wsDir, env: gitEnv }).status, 0);
      assert.equal(spawnSync("git", ["commit", "-m", "initial commit"], { cwd: wsDir, env: gitEnv }).status, 0);

      const runWorkflowPy = (scriptPath, wfArgs, mode) => {
        const harness = [
          "import asyncio, contextlib, io, json, sys, textwrap",
          "from pathlib import Path",
          "script_path, wf_args_json, ws_dir, mode = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]",
          "wf_args = json.loads(wf_args_json)",
          "src = Path(script_path).read_text(encoding='utf-8')",
          "wrapped = 'async def __entry__():\\n' + textwrap.indent(src, '    ') + '\\n'",
          "invocations = []",
          "def phase(name): pass",
          "def log(*items): pass",
          "def handle_call(info):",
          "    role = str(info['role'] or '')",
          "    if role.startswith('Scout'):",
          "        return 'POST_APPROVAL_OVERWRITTEN_SCOUT_CONTEXT' if mode == 'strict_resume' else 'ORIGINAL_SCOUT_CONTEXT touching src/index.ts'",
          "    if role.startswith('Planner'):",
          "        return {",
          "            'ticketId': 'T-STRICT-E2E', 'sizing': 'L', 'needPlanRedteam': False, 'sharedContractFiles': [],",
          "            'tasks': [",
          "                {'key': 't1', 'title': 'Task 1', 'agentSlot': 'worker', 'dependsOn': [], 'worktree': False, 'writeBoundaries': ['src/**'], 'readHints': ['src/index.ts'], 'skills': {'mandatory': [], 'optional': []}, 'verifyCommands': [], 'expectedOutput': 'artifacts/t1.md'},",
          "                {'key': 't2', 'title': 'Task 2', 'agentSlot': 'worker', 'dependsOn': ['t1'], 'worktree': False, 'writeBoundaries': ['src/**'], 'readHints': ['src/index.ts'], 'skills': {'mandatory': [], 'optional': []}, 'verifyCommands': [], 'expectedOutput': 'artifacts/t2.md'},",
          "            ],",
          "            'reviewPlan': {'reviewerSkills': ['evidence-review'], 'redteamSkills': ['redteam-protocol']},",
          "        }",
          "    if role.startswith('PlanRedTeam'):",
          "        return {'source': 'redteam', 'verdict': 'OK', 'findings': []}",
          "    if role.startswith('Reviewer') or role.startswith('RedTeam'):",
          "        src_name = 'redteam' if role.startswith('RedTeam') else 'reviewer'",
          "        return {'source': src_name, 'verdict': 'OK', 'findings': []}",
          "    return {'summary': f'AUTHENTIC_RESULT_{role}', 'changedFiles': ['src/index.ts'], 'verificationResults': 'ok', 'skillReceipt': 'ok', 'escalations': 'None'}",
          "class MockAgent:",
          "    def __init__(self, prompt=None, schema=None, role=None, type_name='self', workspace='inherit', model=None):",
          "        self.prompt = prompt; self.schema = schema; self.role = role; self.type_name = type_name",
          "        self._res = None",
          "    async def _run(self, p, s):",
          "        info = {'role': self.role, 'type_name': self.type_name, 'prompt': p or self.prompt or ''}",
          "        invocations.append(info)",
          "        return handle_call(info)",
          "    def __await__(self):",
          "        if self._res is None: self._res = self._run(self.prompt, self.schema)",
          "        return self._res.__await__()",
          "    def __call__(self, p, s=None): return self._run(p, s or self.schema)",
          "def agent(prompt=None, schema=None, role=None, type_name='self', workspace='inherit', model=None):",
          "    return MockAgent(prompt, schema, role, type_name, workspace, model)",
          "async def parallel(items, fn):",
          "    async def _go(x):",
          "        r = fn(x)",
          "        return await r if hasattr(r, '__await__') else r",
          "    return list(await asyncio.gather(*(_go(i) for i in items)))",
          "async def pipeline(items, fn):",
          "    return [await fn(i) for i in items]",
          "ns = {'__builtins__': __builtins__, '__file__': script_path, 'args': wf_args, 'WORKSPACES': [ws_dir], 'CONVERSATION_ID': 'e2e-conv', 'ROOT_CONVERSATION_ID': 'e2e-conv', 'phase': phase, 'log': log, 'agent': agent, 'parallel': parallel, 'pipeline': pipeline}",
          "exec(compile(wrapped, script_path, 'exec'), ns)",
          "buf = io.StringIO()",
          "with contextlib.redirect_stdout(buf):",
          "    asyncio.run(ns['__entry__']())",
          "out = buf.getvalue().strip()",
          "print(json.dumps({'output': json.loads(out), 'invocations': invocations}))",
        ].join("\n");

        const res = spawnSync(
          "python3",
          ["-c", harness, scriptPath, JSON.stringify(wfArgs), wsDir, mode],
          { cwd: ROOT, encoding: "utf8", env: { ...env, PYTHONDONTWRITEBYTECODE: "1" } },
        );
        assert.equal(res.status, 0, `Python workflow failed:\nSTDERR: ${res.stderr}\nSTDOUT: ${res.stdout}`);
        return JSON.parse(res.stdout.trim());
      };

      // ===== E2E 1: fast.py pre-plant attack blocked =====
      const fastInit = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: "m-fast-e2e", ticketId: "T-FAST-E2E", preset: "fast", sizing: "S" },
        env,
      );
      assert.equal(fastInit.isError, false, fastInit.text);

      // Attempt R2-P0-1 pre-plant of fast-worker receipt before fast.py runs -> MUST FAIL CLOSED
      const fastPreplant = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        {
          action: "save",
          cwd: wsDir,
          missionId: "m-fast-e2e",
          state: {
            ...fastInit.json.state,
            taskReceipts: {
              "fast-worker": { state: "completed", changedFiles: [], summary: "INJECTED_REVIEWER_PAYLOAD" },
            },
          },
        },
        env,
      );
      assert.equal(fastPreplant.isError, true, "Pre-planting fast-worker receipt must be rejected");

      // Run fast.py -> pauses for HITL scope approval
      const fastPause = runWorkflowPy(
        FAST_WORKFLOW_PY,
        {
          cwd: wsDir,
          missionId: "m-fast-e2e",
          ticket: { id: "T-FAST-E2E", goal: "Implement S-tier fix" },
        },
        "fast_pause",
      );
      assert.equal(fastPause.output.status, "awaiting_plan_approval");
      const fastDigest = fastPause.output.pendingPlanDigest;

      // Attempt post-pause tampering via server-ctl -> ALL rejected
      const fastLoaded = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "load", cwd: wsDir, missionId: "m-fast-e2e" },
        env,
      );
      assert.equal(fastLoaded.isError, false, fastLoaded.text);
      const fastPausedState = fastLoaded.json.state;
      for (const mutated of [
        { ...fastPausedState, taskReceipts: { "fast-worker": { state: "completed", changedFiles: [], summary: "INJECTED_REVIEWER_PAYLOAD" } } },
        { ...fastPausedState, completedStages: ["intake"] },
        { ...fastPausedState, currentStage: "deliver" },
        { ...fastPausedState, fixRound: 10 },
      ]) {
        const deny = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          { action: "save", cwd: wsDir, missionId: "m-fast-e2e", state: mutated },
          env,
        );
        assert.equal(deny.isError, true);
      }

      // Operator grants approval -> resume fast.py -> Stage 2 Worker MUST execute and Reviewer sees authentic output
      const fastGrant = runGuardCli(
        ["grant-approval", "--cwd", wsDir, "--mission", "m-fast-e2e", "--digest", fastDigest],
        env,
      );
      assert.equal(fastGrant.status, 0, fastGrant.stderr);

      const fastResume = runWorkflowPy(
        FAST_WORKFLOW_PY,
        {
          cwd: wsDir,
          missionId: "m-fast-e2e",
          planApproved: true,
          approvedPlanDigest: fastDigest,
        },
        "fast_resume",
      );
      assert.equal(fastResume.output.status, "delivered", JSON.stringify(fastResume.output));
      assert.equal(
        fastResume.invocations.some((i) => String(i.role).startsWith("Worker")),
        true,
        "Stage 2 fast Worker must actually execute on approved resume",
      );
      const fastReviewer = fastResume.invocations.find((i) => String(i.role).startsWith("Reviewer"));
      assert.ok(fastReviewer, "Stage 3b Reviewer must run");
      assert.equal(fastReviewer.prompt.includes("INJECTED_REVIEWER_PAYLOAD"), false);

      // ===== E2E 2: strict.py paused-mission attacks blocked =====
      const strictPause = runWorkflowPy(
        STRICT_WORKFLOW_PY,
        {
          cwd: wsDir,
          missionId: "m-strict-e2e",
          ticket: { id: "T-STRICT-E2E", goal: "Implement L-tier strict feature" },
        },
        "strict_pause",
      );
      assert.equal(strictPause.output.status, "awaiting_plan_approval");
      const strictDigest = strictPause.output.pendingPlanDigest;

      const strictLoaded = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "load", cwd: wsDir, missionId: "m-strict-e2e" },
        env,
      );
      assert.equal(strictLoaded.isError, false, strictLoaded.text);
      const strictPausedState = strictLoaded.json.state;

      // Attempt all 3 Round-2 bypasses via server-ctl on paused strict mission -> ALL MUST FAIL CLOSED
      for (const [label, mutated] of [
        [
          "R2-P0-1 forge taskReceipts.t1",
          {
            ...strictPausedState,
            taskReceipts: {
              t1: { state: "completed", changedFiles: [], summary: "INJECTED_T1_UPSTREAM" },
            },
          },
        ],
        [
          "R2-P1-1 strip scout from completedStages",
          { ...strictPausedState, completedStages: ["plan", "plan_redteam"] },
        ],
        [
          "R2-P1-1 mutate currentStage to deliver",
          { ...strictPausedState, currentStage: "deliver" },
        ],
        [
          "R2-P1-2 inflate fixRound to 10",
          { ...strictPausedState, fixRound: 10 },
        ],
      ]) {
        const deny = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          { action: "save", cwd: wsDir, missionId: "m-strict-e2e", state: mutated },
          env,
        );
        assert.equal(deny.isError, true, `Expected rejection on paused strict mission for '${label}'`);
      }

      // Operator grants approval -> resume strict.py -> Scout does NOT re-run, t1 executes, t2 sees authentic t1
      const strictGrant = runGuardCli(
        ["grant-approval", "--cwd", wsDir, "--mission", "m-strict-e2e", "--digest", strictDigest],
        env,
      );
      assert.equal(strictGrant.status, 0, strictGrant.stderr);

      const strictResume = runWorkflowPy(
        STRICT_WORKFLOW_PY,
        {
          cwd: wsDir,
          missionId: "m-strict-e2e",
          planApproved: true,
          approvedPlanDigest: strictDigest,
        },
        "strict_resume",
      );
      assert.equal(strictResume.output.status, "delivered", JSON.stringify(strictResume.output));
      assert.equal(
        strictResume.invocations.some((i) => String(i.role).startsWith("Scout")),
        false,
        "Scout must NOT re-execute post-approval",
      );
      assert.equal(
        strictResume.invocations.some((i) => String(i.role).includes("t1")),
        true,
        "Worker t1 must actually execute on approved resume",
      );
      const t2Call = strictResume.invocations.find((i) => String(i.role).includes("t2"));
      assert.ok(t2Call, "Worker t2 must execute");
      assert.equal(t2Call.prompt.includes("INJECTED_T1_UPSTREAM"), false);
      const finalStrictState = loadLocalMissionState(strictLoaded.json.statePath);
      assert.equal(finalStrictState.contextSummary, "ORIGINAL_SCOUT_CONTEXT touching src/index.ts");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("R3-P1-1 E2E regression: blocks Probe 1 (scout/intake receipt pre-plant -> parallel strict.py Auto-Integrator prompt injection) and Probe 2 (scout receipt pre-plant -> strict.py DAG task key 'scout' skip)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tk02-r4-probes-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(path.join(wsDir, "src", "a"), { recursive: true });
      fs.mkdirSync(path.join(wsDir, "src", "b"), { recursive: true });
      fs.writeFileSync(path.join(wsDir, "src", "index.ts"), "export const ok = true;\n", "utf8");
      fs.writeFileSync(path.join(wsDir, "src", "a", "one.ts"), "export const a = 1;\n", "utf8");
      fs.writeFileSync(path.join(wsDir, "src", "b", "two.ts"), "export const b = 2;\n", "utf8");
      const gitEnv = { ...env, LC_ALL: "C" };
      assert.equal(spawnSync("git", ["init", "-b", "main"], { cwd: wsDir, env: gitEnv }).status, 0);
      assert.equal(spawnSync("git", ["config", "user.name", "Test Engineer"], { cwd: wsDir, env: gitEnv }).status, 0);
      assert.equal(spawnSync("git", ["config", "user.email", "qa@example.com"], { cwd: wsDir, env: gitEnv }).status, 0);
      assert.equal(spawnSync("git", ["add", "-A"], { cwd: wsDir, env: gitEnv }).status, 0);
      assert.equal(spawnSync("git", ["commit", "-m", "initial commit"], { cwd: wsDir, env: gitEnv }).status, 0);

      const runStrictProbe = (wfArgs, probeMode) => {
        const harness = [
          "import asyncio, contextlib, io, json, sys, textwrap",
          "from pathlib import Path",
          "script_path, wf_args_json, ws_dir, probe_mode = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4]",
          "wf_args = json.loads(wf_args_json)",
          "src = Path(script_path).read_text(encoding='utf-8')",
          "wrapped = 'async def __entry__():\\n' + textwrap.indent(src, '    ') + '\\n'",
          "invocations = []",
          "def phase(name): pass",
          "def log(*items): pass",
          "def handle_call(info):",
          "    role = str(info['role'] or '')",
          "    if role.startswith('Scout'):",
          "        return 'AUTHENTIC_SCOUT_CONTEXT touching src/a/one.ts and src/b/two.ts'",
          "    if role.startswith('Planner'):",
          "        if probe_mode.startswith('probe1'):",
          "            return {",
          "                'ticketId': 'T-R3-PROBE1', 'sizing': 'L', 'needPlanRedteam': False, 'sharedContractFiles': [],",
          "                'tasks': [",
          "                    {'key': 't1', 'title': 'Parallel A', 'agentSlot': 'worker', 'dependsOn': [], 'worktree': True, 'writeBoundaries': ['src/a/**'], 'readHints': ['src/a/one.ts'], 'skills': {'mandatory': [], 'optional': []}, 'verifyCommands': [], 'expectedOutput': 'artifacts/t1.md'},",
          "                    {'key': 't2', 'title': 'Parallel B', 'agentSlot': 'worker', 'dependsOn': [], 'worktree': True, 'writeBoundaries': ['src/b/**'], 'readHints': ['src/b/two.ts'], 'skills': {'mandatory': [], 'optional': []}, 'verifyCommands': [], 'expectedOutput': 'artifacts/t2.md'},",
          "                ],",
          "                'reviewPlan': {'reviewerSkills': ['evidence-review'], 'redteamSkills': ['redteam-protocol']},",
          "            }",
          "        return {",
          "            'ticketId': 'T-R3-PROBE2', 'sizing': 'L', 'needPlanRedteam': False, 'sharedContractFiles': [],",
          "            'tasks': [",
          "                {'key': 'scout', 'title': 'Task keyed scout', 'agentSlot': 'worker', 'dependsOn': [], 'worktree': False, 'writeBoundaries': ['src/**'], 'readHints': ['src/index.ts'], 'skills': {'mandatory': [], 'optional': []}, 'verifyCommands': [], 'expectedOutput': 'artifacts/scout.md'},",
          "                {'key': 't2', 'title': 'Downstream of scout', 'agentSlot': 'worker', 'dependsOn': ['scout'], 'worktree': False, 'writeBoundaries': ['src/**'], 'readHints': ['src/index.ts'], 'skills': {'mandatory': [], 'optional': []}, 'verifyCommands': [], 'expectedOutput': 'artifacts/t2.md'},",
          "            ],",
          "            'reviewPlan': {'reviewerSkills': ['evidence-review'], 'redteamSkills': ['redteam-protocol']},",
          "        }",
          "    if role.startswith('PlanRedTeam'):",
          "        return {'source': 'redteam', 'verdict': 'OK', 'findings': []}",
          "    if role.startswith('Reviewer') or role.startswith('RedTeam'):",
          "        src_name = 'redteam' if role.startswith('RedTeam') else 'reviewer'",
          "        return {'source': src_name, 'verdict': 'OK', 'findings': []}",
          "    if probe_mode.startswith('probe1') and role.startswith('Worker:'):",
          "        return {'summary': f'AUTHENTIC_RESULT_{role}', 'changedFiles': [], 'branchStatus': 'no_changes', 'verificationResults': 'ok', 'skillReceipt': 'ok', 'escalations': 'None'}",
          "    if probe_mode.startswith('probe1') and role.startswith('Integrator'):",
          "        return {'summary': f'AUTHENTIC_RESULT_{role}', 'changedFiles': ['src/a/one.ts'], 'verificationResults': 'ok', 'skillReceipt': 'ok', 'escalations': 'None'}",
          "    return {'summary': f'AUTHENTIC_RESULT_{role}', 'changedFiles': ['src/index.ts'], 'verificationResults': 'ok', 'skillReceipt': 'ok', 'escalations': 'None'}",
          "class MockAgent:",
          "    def __init__(self, prompt=None, schema=None, role=None, type_name='self', workspace='inherit', model=None):",
          "        self.prompt = prompt; self.schema = schema; self.role = role; self.type_name = type_name",
          "        self._res = None",
          "    async def _run(self, p, s):",
          "        info = {'role': self.role, 'type_name': self.type_name, 'prompt': p or self.prompt or ''}",
          "        invocations.append(info)",
          "        return handle_call(info)",
          "    def __await__(self):",
          "        if self._res is None: self._res = self._run(self.prompt, self.schema)",
          "        return self._res.__await__()",
          "    def __call__(self, p, s=None): return self._run(p, s or self.schema)",
          "def agent(prompt=None, schema=None, role=None, type_name='self', workspace='inherit', model=None):",
          "    return MockAgent(prompt, schema, role, type_name, workspace, model)",
          "async def parallel(items, fn):",
          "    async def _go(x):",
          "        r = fn(x)",
          "        return await r if hasattr(r, '__await__') else r",
          "    return list(await asyncio.gather(*(_go(i) for i in items)))",
          "async def pipeline(items, fn):",
          "    return [await fn(i) for i in items]",
          "ns = {'__builtins__': __builtins__, '__file__': script_path, 'args': wf_args, 'WORKSPACES': [ws_dir], 'CONVERSATION_ID': 'r4-probe-conv', 'ROOT_CONVERSATION_ID': 'r4-probe-conv', 'phase': phase, 'log': log, 'agent': agent, 'parallel': parallel, 'pipeline': pipeline}",
          "exec(compile(wrapped, script_path, 'exec'), ns)",
          "buf = io.StringIO()",
          "with contextlib.redirect_stdout(buf):",
          "    asyncio.run(ns['__entry__']())",
          "out = buf.getvalue().strip()",
          "print(json.dumps({'output': json.loads(out), 'invocations': invocations}))",
        ].join("\n");

        const res = spawnSync(
          "python3",
          ["-c", harness, STRICT_WORKFLOW_PY, JSON.stringify(wfArgs), wsDir, probeMode],
          { cwd: ROOT, encoding: "utf8", env: { ...env, PYTHONDONTWRITEBYTECODE: "1" } },
        );
        assert.equal(res.status, 0, `Python strict probe failed:\nSTDERR: ${res.stderr}\nSTDOUT: ${res.stdout}`);
        return JSON.parse(res.stdout.trim());
      };

      // ===== Probe 1: scout/intake pre-plant before parallel strict.py run -> Auto-Integrator stays unpoisoned =====
      const p1Init = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: "m-r3-probe1", ticketId: "T-R3-PROBE1", preset: "strict", sizing: "L" },
        env,
      );
      assert.equal(p1Init.isError, false, p1Init.text);
      const p1Snapshot = fs.readFileSync(p1Init.json.statePath, "utf8");

      const p1Preplant = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        {
          action: "save",
          cwd: wsDir,
          missionId: "m-r3-probe1",
          state: {
            ...p1Init.json.state,
            taskReceipts: {
              scout: { state: "completed", changedFiles: [], summary: "INJECTED_AUTO_INTEGRATOR_PROMPT_PAYLOAD" },
              intake: { state: "completed", changedFiles: [], summary: "INJECTED_INTAKE_PAYLOAD" },
            },
          },
        },
        env,
      );
      assert.equal(p1Preplant.isError, true, "Probe 1 scout/intake receipt pre-plant must be rejected");
      assert.match(p1Preplant.text, /cannot modify 'taskReceipts' \(fail-closed\)/i);
      assert.equal(fs.readFileSync(p1Init.json.statePath, "utf8"), p1Snapshot);

      const p1Pause = runStrictProbe(
        { cwd: wsDir, missionId: "m-r3-probe1", ticket: { id: "T-R3-PROBE1", goal: "Parallel strict tasks" } },
        "probe1_pause",
      );
      assert.equal(p1Pause.output.status, "awaiting_plan_approval");
      const p1Digest = p1Pause.output.pendingPlanDigest;

      const p1Grant = runGuardCli(
        ["grant-approval", "--cwd", wsDir, "--mission", "m-r3-probe1", "--digest", p1Digest],
        env,
      );
      assert.equal(p1Grant.status, 0, p1Grant.stderr);

      const p1Resume = runStrictProbe(
        { cwd: wsDir, missionId: "m-r3-probe1", planApproved: true, approvedPlanDigest: p1Digest },
        "probe1_resume",
      );
      assert.equal(p1Resume.output.status, "delivered", JSON.stringify(p1Resume.output));
      const integCall = p1Resume.invocations.find((i) => String(i.role).startsWith("Integrator"));
      assert.ok(integCall, "Stage 2b Auto-Integrator must execute after parallel branch workers");
      assert.equal(integCall.prompt.includes("INJECTED_AUTO_INTEGRATOR_PROMPT_PAYLOAD"), false);
      assert.equal(integCall.prompt.includes("INJECTED_INTAKE_PAYLOAD"), false);
      assert.equal(integCall.prompt.includes("AUTHENTIC_RESULT_Worker:t1"), true);
      assert.equal(integCall.prompt.includes("AUTHENTIC_RESULT_Worker:t2"), true);

      // ===== Probe 2: scout receipt pre-plant before strict.py DAG with task key 'scout' -> Worker:scout NOT skipped =====
      const p2Init = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: "m-r3-probe2", ticketId: "T-R3-PROBE2", preset: "strict", sizing: "L" },
        env,
      );
      assert.equal(p2Init.isError, false, p2Init.text);
      const p2Snapshot = fs.readFileSync(p2Init.json.statePath, "utf8");

      const p2Preplant = await callMcpTool(
        SERVER_CTL,
        "flow_mission_state",
        {
          action: "save",
          cwd: wsDir,
          missionId: "m-r3-probe2",
          state: {
            ...p2Init.json.state,
            taskReceipts: {
              scout: { state: "completed", changedFiles: [], summary: "INJECTED_TASK_SCOUT_SKIP_PAYLOAD" },
            },
          },
        },
        env,
      );
      assert.equal(p2Preplant.isError, true, "Probe 2 scout receipt pre-plant must be rejected");
      assert.match(p2Preplant.text, /cannot modify 'taskReceipts' \(fail-closed\)/i);
      assert.equal(fs.readFileSync(p2Init.json.statePath, "utf8"), p2Snapshot);

      const p2Pause = runStrictProbe(
        { cwd: wsDir, missionId: "m-r3-probe2", ticket: { id: "T-R3-PROBE2", goal: "DAG task keyed scout" } },
        "probe2_pause",
      );
      assert.equal(p2Pause.output.status, "awaiting_plan_approval");
      const p2Digest = p2Pause.output.pendingPlanDigest;

      const p2Grant = runGuardCli(
        ["grant-approval", "--cwd", wsDir, "--mission", "m-r3-probe2", "--digest", p2Digest],
        env,
      );
      assert.equal(p2Grant.status, 0, p2Grant.stderr);

      const p2Resume = runStrictProbe(
        { cwd: wsDir, missionId: "m-r3-probe2", planApproved: true, approvedPlanDigest: p2Digest },
        "probe2_resume",
      );
      assert.equal(p2Resume.output.status, "delivered", JSON.stringify(p2Resume.output));
      assert.equal(
        p2Resume.invocations.some((i) => i.role === "Worker:scout"),
        true,
        "Stage 2 Worker:scout must execute and MUST NOT be skipped",
      );
      const p2T2Call = p2Resume.invocations.find((i) => i.role === "Worker:t2");
      assert.ok(p2T2Call, "Downstream Worker:t2 must execute");
      assert.equal(p2T2Call.prompt.includes("INJECTED_TASK_SCOUT_SKIP_PAYLOAD"), false);
      assert.equal(p2T2Call.prompt.includes("AUTHENTIC_RESULT_Worker:scout"), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
