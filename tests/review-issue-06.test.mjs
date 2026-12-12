import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { getPackageRoot } from "../core/config.mjs";
import {
  createDefaultGuardState,
  evaluatePreToolUse,
  grantPlanApproval,
  loadGuardState,
  resolveGuardStatePath,
  saveGuardState,
} from "../core/guard-policy.mjs";
import {
  createInitialMissionState,
  isValidMissionFlowState,
  resolveMissionStatePath,
  saveLocalMissionState,
} from "../core/mission-state.mjs";
import { computePlanDigest } from "../core/plan-validator.mjs";
import { dispatchToolCall } from "../mcp/server.mjs";

const ROOT = getPackageRoot();
const GUARD_HOOK = path.join(ROOT, "hooks", "guard.mjs");
const FAST_PY = path.join(ROOT, "workflows", "fast.py");
const STANDARD_PY = path.join(ROOT, "workflows", "standard.py");

function makeIsolatedEnv(tmpDir) {
  const env = {
    ...process.env,
    AGY_TICKET_FLOW_STATE_DIR: path.join(tmpDir, "state"),
    AGY_CONFIG_DIR: path.join(tmpDir, "agy-cfg"),
  };
  delete env.PLUGIN_DATA;
  return env;
}

function invokeGuardHook(payload, env) {
  const res = spawnSync(process.execPath, [GUARD_HOOK], {
    cwd: ROOT,
    input: JSON.stringify(payload),
    encoding: "utf8",
    env,
  });
  assert.equal(res.status, 0, `guard hook failed:\n${res.stderr}\n${res.stdout}`);
  return JSON.parse(res.stdout.trim());
}

function makeSampleStandardPlan(ticketId = "T-I06") {
  return {
    ticketId,
    sizing: "M",
    needPlanRedteam: false,
    sharedContractFiles: [],
    tasks: [
      {
        key: "t1",
        title: "Update types",
        agentSlot: "worker",
        dependsOn: [],
        worktree: false,
        writeBoundaries: ["src/types.ts"],
        readHints: ["src/types.ts"],
        skills: { mandatory: [], optional: [] },
        verifyCommands: [],
        expectedOutput: "Updated types",
      },
    ],
    reviewPlan: { reviewerSkills: [], redteamSkills: [] },
  };
}

function makeSampleFastScope(ticketId = "T-I06-FAST") {
  return {
    preset: "fast",
    ticketId,
    goal: "Update types in fast mode",
    acceptanceCriteria: ["Keep types valid"],
    affectedFiles: ["src/types.ts"],
    contextSha256: "a".repeat(64),
  };
}

function writePausedMission(wsDir, stateRoot, { missionId, preset = "standard", extra = {} }) {
  const isFast = preset === "fast";
  const payload = isFast ? makeSampleFastScope(missionId) : makeSampleStandardPlan(missionId);
  const digest = computePlanDigest(payload);
  const statePath = resolveMissionStatePath(wsDir, missionId, { stateRoot });
  const state = {
    ...createInitialMissionState({
      missionId,
      ticketId: missionId,
      preset,
      sizing: isFast ? "S" : "M",
    }),
    currentStage: "implement",
    completedStages: isFast ? ["intake", "scout"] : ["intake", "scout", "plan"],
    awaitingPlanApproval: true,
    planApproved: false,
    pendingPlanDigest: digest,
    ...(isFast ? { fastScope: payload } : { plan: payload }),
    ...extra,
  };
  saveLocalMissionState(statePath, state);
  return { statePath, digest, state };
}

describe("Review Issue 06: persisted mission HITL & approvalMode enforcement", () => {
  it("validates requiredHitl, requiredApprovalMode, and approvalMode fail-closed in isValidMissionFlowState", () => {
    const base = createInitialMissionState({
      missionId: "m-schema",
      ticketId: "T-SCHEMA",
      preset: "standard",
    });
    assert.equal(isValidMissionFlowState(base), true);
    assert.equal(
      isValidMissionFlowState({
        ...base,
        requiredHitl: "",
        requiredApprovalMode: "",
        approvalMode: "",
      }),
      true,
    );
    assert.equal(
      isValidMissionFlowState({
        ...base,
        requiredHitl: "strict",
        requiredApprovalMode: "cli-token",
        approvalMode: "cli-token",
      }),
      true,
    );
    assert.equal(
      isValidMissionFlowState({
        ...base,
        requiredHitl: "semi-auto",
        requiredApprovalMode: "force_ask",
        approvalMode: "force_ask",
      }),
      true,
    );

    // Invalid types or enum values MUST fail closed
    for (const bad of [
      { requiredHitl: "bogus" },
      { requiredHitl: 123 },
      { requiredHitl: null },
      { requiredApprovalMode: "bogus" },
      { requiredApprovalMode: true },
      { requiredApprovalMode: null },
      { approvalMode: "bogus" },
      { approvalMode: 0 },
      { approvalMode: null },
    ]) {
      assert.equal(
        isValidMissionFlowState({ ...base, ...bad }),
        false,
        `Expected invalid mission state for ${JSON.stringify(bad)}`,
      );
    }
  });

  it("denies force_ask in evaluatePreToolUse and guard.mjs when persisted mission has requiredHitl='strict' or cli-token approvalMode", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-issue06-guard-"));
    try {
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });
      const env = makeIsolatedEnv(tmp);
      fs.mkdirSync(env.AGY_CONFIG_DIR, { recursive: true });
      const userConfigPath = path.join(env.AGY_CONFIG_DIR, "ticket-flow.json");
      fs.writeFileSync(
        userConfigPath,
        JSON.stringify({ hitl: "semi-auto", hitlApprovalMode: "force_ask" }),
        "utf8",
      );

      const cases = [
        {
          label: "standard requiredHitl='strict'",
          missionId: "m-std-req-strict",
          preset: "standard",
          scriptPath: STANDARD_PY,
          extra: { requiredHitl: "strict", requiredApprovalMode: "cli-token", approvalMode: "cli-token" },
        },
        {
          label: "standard requiredHitl='strict' alone (even if approvalMode empty)",
          missionId: "m-std-req-strict-only",
          preset: "standard",
          scriptPath: STANDARD_PY,
          extra: { requiredHitl: "strict" },
        },
        {
          label: "standard requiredApprovalMode='cli-token'",
          missionId: "m-std-req-cli",
          preset: "standard",
          scriptPath: STANDARD_PY,
          extra: { requiredHitl: "semi-auto", requiredApprovalMode: "cli-token" },
        },
        {
          label: "standard approvalMode='cli-token' alias",
          missionId: "m-std-alias-cli",
          preset: "standard",
          scriptPath: STANDARD_PY,
          extra: { requiredHitl: "semi-auto", approvalMode: "cli-token" },
        },
        {
          label: "fast requiredHitl='strict'",
          missionId: "m-fast-req-strict",
          preset: "fast",
          scriptPath: FAST_PY,
          extra: { requiredHitl: "strict", requiredApprovalMode: "cli-token", approvalMode: "cli-token" },
        },
        {
          label: "fast requiredApprovalMode='cli-token'",
          missionId: "m-fast-req-cli",
          preset: "fast",
          scriptPath: FAST_PY,
          extra: { requiredHitl: "semi-auto", requiredApprovalMode: "cli-token" },
        },
      ];

      for (const tc of cases) {
        const { digest } = writePausedMission(wsDir, env.AGY_TICKET_FLOW_STATE_DIR, {
          missionId: tc.missionId,
          preset: tc.preset,
          extra: tc.extra,
        });

        // Direct evaluatePreToolUse check
        const directRes = evaluatePreToolUse(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-i06",
            toolCall: {
              id: `tc-direct-${tc.missionId}`,
              name: "run_workflow",
              args: {
                ScriptPath: tc.scriptPath,
                Args: {
                  missionId: tc.missionId,
                  planApproved: true,
                  approvedPlanDigest: digest,
                },
              },
            },
          },
          createDefaultGuardState(),
          {
            stateRoot: env.AGY_TICKET_FLOW_STATE_DIR,
            userConfigPath,
            packageRoot: ROOT,
          },
        );
        assert.equal(
          directRes.decision,
          "deny",
          `${tc.label}: evaluatePreToolUse must deny force_ask, got ${JSON.stringify(directRes)}`,
        );
        assert.match(directRes.reason || "", /cli|force_ask/i);

        // Full hook process check (guard.mjs)
        const hookRes = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-i06",
            toolCall: {
              id: `tc-hook-${tc.missionId}`,
              name: "run_workflow",
              args: {
                ScriptPath: tc.scriptPath,
                Args: {
                  missionId: tc.missionId,
                  planApproved: true,
                  approvedPlanDigest: digest,
                },
              },
            },
          },
          env,
        );
        assert.equal(
          hookRes.decision,
          "deny",
          `${tc.label}: guard.mjs must deny force_ask, got ${JSON.stringify(hookRes)}`,
        );
      }

      // Control: semi-auto + force_ask mission STILL returns force_ask
      const { digest: faDigest } = writePausedMission(wsDir, env.AGY_TICKET_FLOW_STATE_DIR, {
        missionId: "m-std-fa-ok",
        preset: "standard",
        extra: { requiredHitl: "semi-auto", requiredApprovalMode: "force_ask", approvalMode: "force_ask" },
      });
      const allowFa = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-i06",
          toolCall: {
            id: "tc-fa-control",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: {
                missionId: "m-std-fa-ok",
                planApproved: true,
                approvedPlanDigest: faDigest,
              },
            },
          },
        },
        env,
      );
      assert.equal(allowFa.decision, "force_ask", JSON.stringify(allowFa));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("denies weakening wfArgs.hitl against persisted requiredHitl without burning an offline CLI token, while allowing missionId-only inspection and CLI-approved resume", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-issue06-hitl-"));
    try {
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });
      const env = makeIsolatedEnv(tmp);
      fs.mkdirSync(env.AGY_CONFIG_DIR, { recursive: true });
      fs.writeFileSync(
        path.join(env.AGY_CONFIG_DIR, "ticket-flow.json"),
        JSON.stringify({ hitl: "semi-auto", hitlApprovalMode: "force_ask" }),
        "utf8",
      );

      const { digest } = writePausedMission(wsDir, env.AGY_TICKET_FLOW_STATE_DIR, {
        missionId: "m-strict-guard",
        preset: "standard",
        extra: { requiredHitl: "strict", requiredApprovalMode: "cli-token", approvalMode: "cli-token" },
      });

      // Plant a valid offline CLI approval grant
      const guardPath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
      const granted = grantPlanApproval(createDefaultGuardState(), {
        missionId: "m-strict-guard",
        planDigest: digest,
      });
      saveGuardState(guardPath, granted);

      // 1. Attempting to weaken persisted requiredHitl='strict' with hitl='semi-auto' -> DENIED and CLI token NOT consumed!
      const weakDeny = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-i06-weak",
          toolCall: {
            id: "tc-weak-hitl",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: {
                missionId: "m-strict-guard",
                hitl: "semi-auto",
                planApproved: true,
                approvedPlanDigest: digest,
              },
            },
          },
        },
        env,
      );
      assert.equal(weakDeny.decision, "deny", JSON.stringify(weakDeny));
      assert.match(weakDeny.reason || "", /persisted mission HITL guard.*strict/i);

      const guardAfterDeny = loadGuardState(guardPath);
      assert.equal(
        guardAfterDeny.planApproval?.consumed,
        false,
        "Offline CLI approval token must remain unconsumed when persisted HITL floor denies downgrade",
      );

      // 2. Non-approved missionId-only inspection (no hitl arg) is allowed so workflow can report paused status
      const inspectAllow = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-i06-weak",
          toolCall: {
            id: "tc-inspect",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: { missionId: "m-strict-guard" },
            },
          },
        },
        env,
      );
      assert.equal(inspectAllow.decision, "allow", JSON.stringify(inspectAllow));

      // 3. Valid CLI-approved resume (omitting hitl or passing hitl='strict') is allowed and consumes the CLI token
      const cliAllow = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-i06-weak",
          toolCall: {
            id: "tc-cli-allow",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: {
                missionId: "m-strict-guard",
                planApproved: true,
                approvedPlanDigest: digest,
              },
            },
          },
        },
        env,
      );
      assert.equal(cliAllow.decision, "allow", JSON.stringify(cliAllow));
      assert.equal(loadGuardState(guardPath).planApproval?.consumed, true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("freezes persisted requiredHitl / requiredApprovalMode / approvalMode against tampering via MCP flow_mission_state(save)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-issue06-mcp-"));
    const prevState = process.env.AGY_TICKET_FLOW_STATE_DIR;
    const prevCfg = process.env.AGY_CONFIG_DIR;
    try {
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });
      const env = makeIsolatedEnv(tmp);
      process.env.AGY_TICKET_FLOW_STATE_DIR = env.AGY_TICKET_FLOW_STATE_DIR;
      process.env.AGY_CONFIG_DIR = env.AGY_CONFIG_DIR;

      const { state } = writePausedMission(wsDir, env.AGY_TICKET_FLOW_STATE_DIR, {
        missionId: "m-mcp-freeze",
        preset: "standard",
        extra: { requiredHitl: "strict", requiredApprovalMode: "cli-token", approvalMode: "cli-token" },
      });

      for (const tampered of [
        { ...state, requiredHitl: "semi-auto" },
        { ...state, requiredApprovalMode: "force_ask" },
        { ...state, approvalMode: "force_ask" },
      ]) {
        await assert.rejects(
          () =>
            dispatchToolCall(
              "flow_mission_state",
              { action: "save", cwd: wsDir, missionId: "m-mcp-freeze", state: tampered },
              { mode: "ctl" },
            ),
          /cannot inject, modify, or remove protected field/i,
        );
      }
    } finally {
      if (prevState === undefined) delete process.env.AGY_TICKET_FLOW_STATE_DIR;
      else process.env.AGY_TICKET_FLOW_STATE_DIR = prevState;
      if (prevCfg === undefined) delete process.env.AGY_CONFIG_DIR;
      else process.env.AGY_CONFIG_DIR = prevCfg;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
