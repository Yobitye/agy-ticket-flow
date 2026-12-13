import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  createDefaultGuardState,
  grantPlanApproval,
  loadGuardState,
  resolveGuardStatePath,
  saveGuardState,
} from "../core/guard-policy.mjs";
import { computePlanDigest } from "../core/plan-validator.mjs";
import {
  createInitialMissionState,
  resolveMissionStatePath,
  saveLocalMissionState,
} from "../core/mission-state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const GUARD_HOOK = path.join(ROOT, "hooks", "guard.mjs");
const GUARD_CLI = path.join(ROOT, "scripts", "ticket-flow-guard.mjs");
const FAST_PY = path.join(ROOT, "workflows", "fast.py");
const STANDARD_PY = path.join(ROOT, "workflows", "standard.py");
const STRICT_PY = path.join(ROOT, "workflows", "strict.py");

function makeIsolatedEnv(tmpDir) {
  const agyCfgDir = path.join(tmpDir, "agy-cfg");
  const stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(agyCfgDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  return {
    ...process.env,
    AGY_CONFIG_DIR: agyCfgDir,
    AGY_TICKET_FLOW_STATE_DIR: stateDir,
    PLUGIN_DATA: "",
  };
}

function invokeGuardHook(payload, env) {
  const res = spawnSync("node", [GUARD_HOOK], {
    input: JSON.stringify(payload),
    encoding: "utf8",
    cwd: ROOT,
    env,
  });
  assert.equal(res.status, 0, `guard hook exited ${res.status}: ${res.stderr}`);
  return JSON.parse((res.stdout || "{}").trim());
}

function runGuardCli(args, env) {
  const res = spawnSync("node", [GUARD_CLI, ...args], {
    encoding: "utf8",
    cwd: ROOT,
    env,
  });
  return {
    status: res.status,
    stdout: res.stdout,
    stderr: res.stderr,
    json: res.stdout.trim() ? JSON.parse(res.stdout) : null,
  };
}

function makeSampleStandardPlan(ticketId = "T-SUB-1") {
  return {
    ticketId,
    sizing: "M",
    needPlanRedteam: false,
    sharedContractFiles: [],
    tasks: [
      {
        key: "impl-a",
        title: "Implement feature A",
        agentSlot: "worker",
        dependsOn: [],
        worktree: true,
        writeBoundaries: ["src/a.ts"],
        readHints: ["src/a.ts"],
        skills: { mandatory: [], optional: [] },
        verifyCommands: ["echo ok-a"],
        expectedOutput: "artifact:task-a.md",
      },
      {
        key: "impl-b",
        title: "Implement feature B",
        agentSlot: "worker",
        dependsOn: [],
        worktree: true,
        writeBoundaries: ["src/b.ts"],
        readHints: ["src/b.ts"],
        skills: { mandatory: [], optional: [] },
        verifyCommands: ["echo ok-b"],
        expectedOutput: "artifact:task-b.md",
      },
    ],
    reviewPlan: {
      reviewerSkills: ["evidence-review"],
      redteamSkills: ["redteam-protocol"],
    },
  };
}

function writePausedMission(repoDir, stateRoot, { missionId, preset = "standard", plan, requiredHitl, requiredApprovalMode }) {
  const digest = computePlanDigest(plan);
  const mPath = resolveMissionStatePath(repoDir, missionId, { stateRoot });
  saveLocalMissionState(mPath, {
    ...createInitialMissionState({
      missionId,
      ticketId: plan.ticketId || "T-SUB-1",
      preset,
      sizing: plan.sizing || "M",
    }),
    currentStage: "implement",
    completedStages: ["intake", "scout", "plan"],
    awaitingPlanApproval: true,
    planApproved: false,
    pendingPlanDigest: digest,
    plan,
    ...(requiredHitl ? { requiredHitl } : {}),
    ...(requiredApprovalMode ? { requiredApprovalMode, approvalMode: requiredApprovalMode } : {}),
  });
  return { digest, missionPath: mPath };
}

describe("Nested subdirectory Git repo compatibility (planApproved, force_ask, CLI token, cleanup, containment)", () => {
  it("supports force_ask approval, PostToolUse cleanup, and Reject-sweep for a nested subdirectory Args.cwd inside active workspace", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-subdir-fa-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "project");
      const subRepo = path.join(wsDir, "VOB", "VoBot-main");
      fs.mkdirSync(subRepo, { recursive: true });

      const parentStatePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
      const subStatePath = resolveGuardStatePath(subRepo, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

      const plan = makeSampleStandardPlan("T-SUB-FA");
      const { digest } = writePausedMission(subRepo, env.AGY_TICKET_FLOW_STATE_DIR, {
        missionId: "m-sub-fa",
        preset: "standard",
        plan,
      });

      // 1. PreToolUse for nested subdir with planApproved=true returns decision="force_ask"
      //    and writes 45s TTL token into subRepo guard state + tracker onto parent wsDir guard state
      const preFa = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-sub-1",
          toolCall: {
            id: "tc-sub-fa-1",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: {
                cwd: subRepo,
                hitl: "semi-auto",
                missionId: "m-sub-fa",
                planApproved: true,
                approvedPlanDigest: digest,
              },
            },
          },
        },
        env,
      );
      assert.equal(preFa.decision, "force_ask", JSON.stringify(preFa));

      const subStateAfterPre = loadGuardState(subStatePath);
      const parentStateAfterPre = loadGuardState(parentStatePath);
      assert.equal(subStateAfterPre.planApproval?.approvalSource, "force_ask");
      assert.equal(subStateAfterPre.planApproval?.missionId, "m-sub-fa");
      assert.equal(subStateAfterPre.planApproval?.planDigest, digest);
      assert.equal(subStateAfterPre.planApproval?.toolCallId, "tc-sub-fa-1");
      assert.equal(parentStateAfterPre.planApproval, null, "Parent guard state must NOT receive subdir planApproval");
      assert.equal(
        fs.realpathSync(parentStateAfterPre.pendingForceAskTarget?.targetCwd),
        fs.realpathSync(subRepo),
      );

      // 2. PostToolUse(run_workflow) cleans up BOTH subRepo planApproval AND parent pendingForceAskTarget
      invokeGuardHook(
        {
          hookEventName: "PostToolUse",
          cwd: wsDir,
          conversationId: "conv-sub-1",
          toolCall: {
            id: "tc-sub-fa-1",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: {
                cwd: subRepo,
                hitl: "semi-auto",
                missionId: "m-sub-fa",
                planApproved: true,
                approvedPlanDigest: digest,
              },
            },
          },
        },
        env,
      );
      assert.equal(loadGuardState(subStatePath).planApproval, null, "PostToolUse must clear subdir force_ask token");
      assert.equal(
        loadGuardState(parentStatePath).pendingForceAskTarget,
        null,
        "PostToolUse must clear parent pendingForceAskTarget",
      );

      // 3. Simulate user Reject on force_ask (no PostToolUse) -> next unrelated PreToolUse on parent wsDir sweeps BOTH
      const preFa2 = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-sub-1",
          toolCall: {
            id: "tc-sub-fa-2",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: {
                cwd: subRepo,
                hitl: "semi-auto",
                missionId: "m-sub-fa",
                planApproved: true,
                approvedPlanDigest: digest,
              },
            },
          },
        },
        env,
      );
      assert.equal(preFa2.decision, "force_ask");
      assert.equal(loadGuardState(subStatePath).planApproval?.workflowConsumed, false);

      const unrelated = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-sub-1",
          toolCall: {
            id: "tc-unrelated-ls",
            name: "run_command",
            args: { CommandLine: "ls" },
          },
        },
        env,
      );
      assert.equal(unrelated.decision, "allow");
      assert.equal(
        loadGuardState(subStatePath).planApproval,
        null,
        "Next non-matching PreToolUse on parent must sweep lingering subdir force_ask token",
      );
      assert.equal(loadGuardState(parentStatePath).pendingForceAskTarget, null);

      // 4. fast.py on nested subdir also works with force_ask, and a subsequent same-cwd force_ask sweeps stale subdir token
      const fastScope = {
        preset: "fast",
        ticketId: "T-SUB-FAST",
        goal: "Quick fix in subdir",
        acceptanceCriteria: ["Passes tests"],
        constraints: [],
        nonGoals: [],
        riskHints: [],
        ticketDigest: "c".repeat(64),
        affectedFiles: ["src/a.ts"],
        writableFiles: ["src/a.ts"],
        relatedFiles: [],
        writeScopeEnforced: true,
        contextSha256: "d".repeat(64),
      };
      const fastDigest = computePlanDigest(fastScope);
      saveLocalMissionState(
        resolveMissionStatePath(subRepo, "m-sub-fast", { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR }),
        {
          ...createInitialMissionState({ missionId: "m-sub-fast", ticketId: "T-SUB-FAST", preset: "fast", sizing: "S" }),
          currentStage: "implement",
          completedStages: ["intake", "scout"],
          awaitingPlanApproval: true,
          pendingPlanDigest: fastDigest,
          fastScope,
        },
      );
      const fastSubRes = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-sub-1",
          toolCall: {
            id: "tc-sub-fast-1",
            name: "run_workflow",
            args: {
              ScriptPath: FAST_PY,
              Args: {
                cwd: subRepo,
                hitl: "semi-auto",
                missionId: "m-sub-fast",
                planApproved: true,
                approvedPlanDigest: fastDigest,
              },
            },
          },
        },
        env,
      );
      assert.equal(fastSubRes.decision, "force_ask", JSON.stringify(fastSubRes));
      assert.equal(loadGuardState(subStatePath).planApproval?.missionId, "m-sub-fast");

      const parentPlan = makeSampleStandardPlan("T-PARENT");
      const { digest: parentDigest } = writePausedMission(wsDir, env.AGY_TICKET_FLOW_STATE_DIR, {
        missionId: "m-parent",
        preset: "standard",
        plan: parentPlan,
      });
      const parentFaRes = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-sub-1",
          toolCall: {
            id: "tc-parent-fa-1",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: {
                missionId: "m-parent",
                hitl: "semi-auto",
                planApproved: true,
                approvedPlanDigest: parentDigest,
              },
            },
          },
        },
        env,
      );
      assert.equal(parentFaRes.decision, "force_ask", JSON.stringify(parentFaRes));
      assert.equal(
        loadGuardState(subStatePath).planApproval,
        null,
        "Switching to same-cwd force_ask must sweep stale subdir force_ask token",
      );
      assert.equal(
        loadGuardState(parentStatePath).pendingForceAskTarget,
        null,
        "Switching to same-cwd force_ask must clear stale pendingForceAskTarget",
      );
      assert.equal(loadGuardState(parentStatePath).planApproval?.missionId, "m-parent");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports offline CLI grant-approval on nested subdir (including strict.py) while preventing cross-workspace token replay", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-subdir-cli-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "project");
      const subRepo = path.join(wsDir, "repos", "svc");
      fs.mkdirSync(subRepo, { recursive: true });

      const subStatePath = resolveGuardStatePath(subRepo, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
      const plan = makeSampleStandardPlan("T-SUB-STRICT");
      const { digest } = writePausedMission(subRepo, env.AGY_TICKET_FLOW_STATE_DIR, {
        missionId: "m-sub-strict",
        preset: "strict",
        plan,
        requiredHitl: "strict",
        requiredApprovalMode: "cli-token",
      });

      // 1. Granting CLI token on parent wsDir CANNOT authorize Args.cwd=subRepo
      const parentGrant = runGuardCli(
        ["grant-approval", "--cwd", wsDir, "--mission", "m-sub-strict", "--digest", digest],
        env,
      );
      assert.equal(parentGrant.status, 0);

      const replayAttempt = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-sub-cli",
          toolCall: {
            id: "tc-replay-parent-token",
            name: "run_workflow",
            args: {
              ScriptPath: STRICT_PY,
              Args: {
                cwd: subRepo,
                hitl: "strict",
                missionId: "m-sub-strict",
                planApproved: true,
                approvedPlanDigest: digest,
              },
            },
          },
        },
        env,
      );
      assert.equal(replayAttempt.decision, "deny", "Parent CLI token must NOT authorize subdir Args.cwd");

      // 2. Granting CLI token on subRepo itself succeeds cleanly and marks subRepo token consumed
      const subGrant = runGuardCli(
        ["grant-approval", "--cwd", subRepo, "--mission", "m-sub-strict", "--digest", digest],
        env,
      );
      assert.equal(subGrant.status, 0);

      const allowSubStrict = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-sub-cli",
          toolCall: {
            id: "tc-sub-strict-ok",
            name: "run_workflow",
            args: {
              ScriptPath: STRICT_PY,
              Args: {
                cwd: subRepo,
                hitl: "strict",
                missionId: "m-sub-strict",
                planApproved: true,
                approvedPlanDigest: digest,
              },
            },
          },
        },
        env,
      );
      assert.equal(allowSubStrict.decision, "allow", JSON.stringify(allowSubStrict));
      assert.equal(loadGuardState(subStatePath).planApproval?.consumed, true);
      assert.equal(loadGuardState(subStatePath).planApproval?.workflowConsumed, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("fails closed on out-of-workspace Args.cwd escapes, symlink escapes, non-existent subdirs, and parent/subdir cli-token policies", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-subdir-sec-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "project");
      const prefixSibling = path.join(tmp, "project-evil");
      const outsideDir = path.join(tmp, "outside-repo");
      const subRepo = path.join(wsDir, "VOB", "app");
      const escapeLink = path.join(wsDir, "escape-link");
      fs.mkdirSync(subRepo, { recursive: true });
      fs.mkdirSync(prefixSibling, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.symlinkSync(outsideDir, escapeLink);

      const plan = makeSampleStandardPlan("T-ESC");
      for (const dir of [outsideDir, prefixSibling]) {
        const { digest } = writePausedMission(dir, env.AGY_TICKET_FLOW_STATE_DIR, {
          missionId: "m-esc",
          preset: "standard",
          plan,
        });
        runGuardCli(["grant-approval", "--cwd", dir, "--mission", "m-esc", "--digest", digest], env);
      }
      const { digest: subDigest } = writePausedMission(subRepo, env.AGY_TICKET_FLOW_STATE_DIR, {
        missionId: "m-sub-pol",
        preset: "standard",
        plan,
      });
      const outsideDigest = computePlanDigest(plan);

      // 1. Sibling, shared-prefix sibling, symlink escape, and non-existent subdir MUST ALL BE DENIED
      const escapeCases = [
        ["outside absolute", outsideDir],
        ["relative traversal", "../outside-repo"],
        ["shared-prefix sibling", prefixSibling],
        ["symlink escaping workspace", escapeLink],
        ["non-existent subdir", path.join(wsDir, "does-not-exist")],
      ];
      for (const [label, badCwd] of escapeCases) {
        const res = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-esc",
            toolCall: {
              id: `tc-esc-${label}`,
              name: "run_workflow",
              args: {
                ScriptPath: STANDARD_PY,
                Args: {
                  cwd: badCwd,
                  hitl: "semi-auto",
                  missionId: "m-esc",
                  planApproved: true,
                  approvedPlanDigest: outsideDigest,
                },
              },
            },
          },
          env,
        );
        assert.equal(res.decision, "deny", `${label} MUST be denied`);
        assert.match(res.reason, /outside the active workspace/i, `${label}: ${res.reason}`);
      }

      // 2. Trusted parent project config requiring cli-token MUST block subdir force_ask
      fs.mkdirSync(path.join(wsDir, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(wsDir, ".agents", "ticket-flow.json"),
        JSON.stringify({ hitl: "semi-auto", hitlApprovalMode: "cli-token" }),
        "utf8",
      );
      runGuardCli(["trust", "--on", "--cwd", wsDir], env);

      const blockedByParentCliMode = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-pol",
          toolCall: {
            id: "tc-parent-cli-policy",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: {
                cwd: subRepo,
                hitl: "semi-auto",
                missionId: "m-sub-pol",
                planApproved: true,
                approvedPlanDigest: subDigest,
              },
            },
          },
        },
        env,
      );
      assert.equal(
        blockedByParentCliMode.decision,
        "deny",
        "Trusted parent cli-token policy must block subdir force_ask",
      );

      // Revoke parent trust; now trust subRepo with cli-token policy -> MUST STILL block force_ask
      runGuardCli(["trust", "--off", "--cwd", wsDir], env);
      fs.mkdirSync(path.join(subRepo, ".agents"), { recursive: true });
      fs.writeFileSync(
        path.join(subRepo, ".agents", "ticket-flow.json"),
        JSON.stringify({ hitl: "semi-auto", hitlApprovalMode: "cli-token" }),
        "utf8",
      );
      runGuardCli(["trust", "--on", "--cwd", subRepo], env);

      const blockedBySubCliMode = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-pol",
          toolCall: {
            id: "tc-sub-cli-policy",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: {
                cwd: subRepo,
                hitl: "semi-auto",
                missionId: "m-sub-pol",
                planApproved: true,
                approvedPlanDigest: subDigest,
              },
            },
          },
        },
        env,
      );
      assert.equal(
        blockedBySubCliMode.decision,
        "deny",
        "Trusted subdir cli-token policy must block subdir force_ask",
      );

      // 3. Active offline CLI token on subRepo MUST NOT be overwritten by force_ask for another mission
      runGuardCli(["trust", "--off", "--cwd", subRepo], env);
      const subStatePath = resolveGuardStatePath(subRepo, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
      saveGuardState(
        subStatePath,
        grantPlanApproval(createDefaultGuardState(), {
          missionId: "m-other-cli",
          planDigest: "a".repeat(64),
        }),
      );

      const blockedByActiveCli = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-pol",
          toolCall: {
            id: "tc-sub-active-cli",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: {
                cwd: subRepo,
                hitl: "semi-auto",
                missionId: "m-sub-pol",
                planApproved: true,
                approvedPlanDigest: subDigest,
              },
            },
          },
        },
        env,
      );
      assert.equal(blockedByActiveCli.decision, "deny");
      assert.match(blockedByActiveCli.reason, /offline CLI/i);
      assert.equal(loadGuardState(subStatePath).planApproval?.missionId, "m-other-cli");

      // 4. Corrupted pendingForceAskTarget in guard state fails closed
      const badStateFile = path.join(tmp, "bad-pending-target.json");
      fs.writeFileSync(
        badStateFile,
        JSON.stringify({ schemaVersion: 1, pendingForceAskTarget: { targetCwd: 123 } }),
        "utf8",
      );
      assert.throws(() => loadGuardState(badStateFile), /invalid 'pendingForceAskTarget'/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
