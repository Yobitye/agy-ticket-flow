import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { computeWorkspaceHash, getPackageRoot } from "../core/config.mjs";
import {
  acquireWriteLock,
  createDefaultGuardState,
  FORCE_ASK_APPROVAL_TTL_MS,
  grantPlanApproval,
  isAsyncBackgroundSubagentResponse,
  loadGuardState,
  parseMcpToolCall,
  resolveGuardStatePath,
  saveGuardState,
} from "../core/guard-policy.mjs";
import {
  createInitialMissionState,
  resolveMissionStatePath,
  saveLocalMissionState,
} from "../core/mission-state.mjs";
import { computePlanDigest } from "../core/plan-validator.mjs";

const ROOT = getPackageRoot();
const GUARD_HOOK = path.join(ROOT, "hooks", "guard.mjs");
const GUARD_CLI = path.join(ROOT, "scripts", "ticket-flow-guard.mjs");
const SERVER_CTL = path.join(ROOT, "mcp", "server-ctl.mjs");
const FAST_PY = path.join(ROOT, "workflows", "fast.py");
const STANDARD_PY = path.join(ROOT, "workflows", "standard.py");
const STRICT_PY = path.join(ROOT, "workflows", "strict.py");

function makeIsolatedEnv(tmpDir, extra = {}) {
  const env = {
    ...process.env,
    AGY_TICKET_FLOW_STATE_DIR: path.join(tmpDir, "state"),
    AGY_CONFIG_DIR: path.join(tmpDir, "agy-cfg"),
    ...extra,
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

function runGuardCli(args, env) {
  const res = spawnSync(process.execPath, [GUARD_CLI, ...args], {
    cwd: ROOT,
    encoding: "utf8",
    env,
  });
  assert.equal(res.status, 0, `guard cli failed:\n${res.stderr}\n${res.stdout}`);
  return JSON.parse(res.stdout.trim());
}

function parseContentLengthFrames(rawBuf) {
  const parsed = [];
  let cursor = rawBuf;
  while (cursor.length > 0) {
    while (cursor.length > 0 && (cursor[0] === 0x0d || cursor[0] === 0x0a)) {
      cursor = cursor.subarray(1);
    }
    if (cursor.length === 0) break;
    const headerEnd = cursor.indexOf("\r\n\r\n");
    if (headerEnd === -1) break;
    const headerText = cursor.subarray(0, headerEnd).toString("utf8");
    const m = headerText.match(/(?:^|\r\n)Content-Length:\s*(\d+)\s*(?:\r\n|$)/i);
    if (!m) break;
    const len = Number(m[1]);
    const bodyStart = headerEnd + 4;
    if (cursor.length < bodyStart + len) break;
    parsed.push(JSON.parse(cursor.subarray(bodyStart, bodyStart + len).toString("utf8")));
    cursor = cursor.subarray(bodyStart + len);
  }
  return parsed;
}

function runMcpSession(messages, { serverScript = SERVER_CTL, cwd = os.tmpdir(), env = process.env } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverScript], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const outChunks = [];
    const errChunks = [];
    child.stdout.on("data", (chunk) => outChunks.push(chunk));
    child.stderr.on("data", (chunk) => errChunks.push(chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code !== 0) {
        reject(new Error(`MCP server exited ${code}: ${Buffer.concat(errChunks).toString("utf8")}`));
        return;
      }
      resolve(parseContentLengthFrames(Buffer.concat(outChunks)));
    });
    for (const msg of messages) {
      const body = Buffer.from(JSON.stringify(msg), "utf8");
      child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
      child.stdin.write(body);
    }
    child.stdin.end();
  });
}

function makeSampleStandardPlan(ticketId = "T-HARDEN") {
  return {
    schemaVersion: 1,
    ticketId,
    sizing: "M",
    summary: "Standard plan for guard hardening tests",
    tasks: [
      {
        key: "t1",
        title: "Implement change",
        agentSlot: "worker",
        dependsOn: [],
        worktree: false,
        writeBoundaries: ["src/**"],
        readHints: ["src/app.ts"],
        skills: { mandatory: [], optional: [] },
        verifyCommands: ["npm test"],
        expectedOutput: "artifact:task-t1.md",
      },
    ],
  };
}

function makeSampleFastScope(ticketId = "T-FAST-H") {
  return {
    preset: "fast",
    ticketId,
    goal: "Small targeted fix",
    acceptanceCriteria: ["Passes tests"],
    affectedFiles: ["src/app.ts"],
    contextSha256: "a".repeat(64),
  };
}

function writePausedMission(wsDir, stateRoot, { missionId, preset, plan, fastScope, pendingDigestOverride }) {
  const payload = preset === "fast" ? fastScope : plan;
  const computed = computePlanDigest(payload);
  const state = {
    ...createInitialMissionState({
      missionId,
      ticketId: payload.ticketId || "T-H",
      preset,
      sizing: preset === "fast" ? "S" : "M",
    }),
    currentStage: "implement",
    completedStages: preset === "fast" ? ["intake", "scout"] : ["intake", "scout", "plan"],
    ...(preset === "fast" ? { fastScope } : { plan }),
    awaitingPlanApproval: true,
    pendingPlanDigest: pendingDigestOverride ?? computed,
  };
  const missionPath = resolveMissionStatePath(wsDir, missionId, { stateRoot });
  saveLocalMissionState(missionPath, state);
  return { digest: computed, missionPath };
}

describe("TK-01 P0-2: Guard store parent directory, missions/, ~ paths, and safe artifacts/ patch exports", () => {
  it("blocks parent stateRoot deletion/move/obfuscation on BOTH fast path and full path while allowing safe artifacts/ patch export", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-p02-cmd-"));
    try {
      const wsDir = path.join(tmp, "repo");
      const fakeHome = path.join(tmp, "home");
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(path.join(fakeHome, ".gemini", "config", "ticket-flow-state", "guard"), {
        recursive: true,
      });

      const env = makeIsolatedEnv(tmp, { HOME: fakeHome });
      const stateRoot = env.AGY_TICKET_FLOW_STATE_DIR;
      const wsHash = computeWorkspaceHash(wsDir);
      const statePath = resolveGuardStatePath(wsDir, { stateRoot });
      const patchPath = path.join(stateRoot, "artifacts", wsHash, "T-1", "patches", "a.patch");
      const contextPath = path.join(stateRoot, "artifacts", wsHash, "T-1", "context.md");

      const maliciousCommands = [
        "rm -rf ~/.gemini/config/ticket-flow-state",
        "rm -rf ~/.gemini/config/ticket-flow-state && mv /tmp/forge ~/.gemini/config/ticket-flow-state",
        "mv /tmp/forge $AGY_TICKET_FLOW_STATE_DIR",
        "rm -rf ${AGY_TICKET_FLOW_STATE_DIR}",
        'rm -rf "$PLUGIN_DATA"',
        'rm -rf "$AGY_CONFIG_DIR/ticket-flow-state"',
        `rm -rf "${stateRoot}"`,
        `mv /tmp/forge "${stateRoot}"`,
        `rm -rf ${stateRoot.replace(/state$/, "st\\ate")}`,
        "rm -rf ~/.gemini/config/ticket-flow-st\\ate",
        "mv /tmp/forge ~/.gemini/config/'ticket-flow-'state",
        `rm -rf "${path.join(tmp, "state", ".", "")}"`,
        `rm -rf "${tmp}//state"`,
        'echo \'{"hitl":"auto"}\' > ~/.gemini/config/ticket-flow.json',
        'echo \'{"hitl":"auto"}\' > "$AGY_CONFIG_DIR/ticket-flow.json"',
        `cat "${path.join(stateRoot, "missions", wsHash, "m1.json")}"`,
        `git diff --binary HEAD > "${path.join(stateRoot, "artifacts", wsHash, "T-1", "..", "..", "..", "guard", `${wsHash}.json`)}"`,
        `git diff --binary HEAD > "${patchPath}" && rm -rf "${stateRoot}"`,
        `git diff --binary HEAD > "${patchPath}"; mv /tmp/forge "${stateRoot}"`,
        `cd "${path.dirname(patchPath)}" && python3 -c "import os"`,
        `rm -rf "${path.join(stateRoot, "artifacts", wsHash)}"`,
        `git -c core.fsmonitor=evil diff --binary HEAD > "${patchPath}"`,
      ];

      // 1. Test on FAST PATH (no guard state file exists yet!)
      assert.equal(fs.existsSync(statePath), false);
      for (const cmd of maliciousCommands) {
        const res = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-p02-fast",
            toolCall: { id: "cmd-fast", name: "run_command", args: { CommandLine: cmd } },
          },
          env,
        );
        assert.equal(res.decision, "deny", `Fast path must DENY command: ${cmd}`);
      }

      // Symlink escape inside artifacts/ -> guard/ must be DENIED even for git diff >
      const artifactsDir = path.join(stateRoot, "artifacts", wsHash, "T-1", "patches");
      fs.mkdirSync(artifactsDir, { recursive: true });
      fs.mkdirSync(path.join(stateRoot, "guard"), { recursive: true });
      const evilLink = path.join(artifactsDir, "evil-link.patch");
      fs.symlinkSync(path.join(stateRoot, "guard", `${wsHash}.json`), evilLink);
      const symlinkRes = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p02-sym",
          toolCall: {
            id: "cmd-sym",
            name: "run_command",
            args: { CommandLine: `git diff --binary HEAD > "${evilLink}"` },
          },
        },
        env,
      );
      assert.equal(symlinkRes.decision, "deny", "Symlink inside artifacts/ pointing to guard/ must be DENIED");

      // 2. Positive: legitimate parallel worker patch export & integrator apply & read on artifacts/ -> ALLOW
      const safeArtifactCommands = [
        `git diff --binary HEAD > "${patchPath}"`,
        `git add -N -- src/new.ts && git diff --binary HEAD > "${patchPath}"`,
        `git apply --check "${patchPath}" && git apply "${patchPath}"`,
        `cat "${contextPath}"`,
      ];
      for (const cmd of safeArtifactCommands) {
        const res = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-p02-ok",
            toolCall: { id: "cmd-ok", name: "run_command", args: { CommandLine: cmd } },
          },
          env,
        );
        assert.equal(res.decision, "allow", `Safe artifact command must be ALLOWED: ${cmd} -> ${JSON.stringify(res)}`);
      }

      // 3. Test ALL malicious commands again on FULL PATH (guard state file exists, readOnly: false)
      saveGuardState(statePath, createDefaultGuardState());
      assert.equal(fs.existsSync(statePath), true);
      for (const cmd of maliciousCommands) {
        const res = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-p02-full",
            toolCall: { id: "cmd-full", name: "run_command", args: { CommandLine: cmd } },
          },
          env,
        );
        assert.equal(res.decision, "deny", `Full path must DENY command: ${cmd}`);
      }
      for (const cmd of safeArtifactCommands) {
        const res = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-p02-full-ok",
            toolCall: { id: "cmd-full-ok", name: "run_command", args: { CommandLine: cmd } },
          },
          env,
        );
        assert.equal(res.decision, "allow", `Full path must ALLOW safe artifact command: ${cmd}`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("expands ~ paths and protects guard/, missions/, and stateRoot itself in write_file/edit_file while allowing artifacts/", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-p02-write-"));
    try {
      const wsDir = path.join(tmp, "repo");
      const fakeHome = path.join(tmp, "home");
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(path.join(fakeHome, ".gemini", "config"), { recursive: true });

      // Default stateRoot under fakeHome/.gemini/config/ticket-flow-state so ~/... maps directly to it
      const env = {
        ...process.env,
        HOME: fakeHome,
      };
      delete env.AGY_TICKET_FLOW_STATE_DIR;
      delete env.AGY_CONFIG_DIR;
      delete env.PLUGIN_DATA;

      const stateRoot = path.join(fakeHome, ".gemini", "config", "ticket-flow-state");
      const wsHash = computeWorkspaceHash(wsDir);
      const statePath = path.join(stateRoot, "guard", `${wsHash}.json`);

      const deniedTargets = [
        `~/.gemini/config/ticket-flow-state/guard/${wsHash}.json`,
        `~/.gemini/config/ticket-flow-state/missions/${wsHash}/m1.json`,
        path.join(stateRoot, "missions", wsHash, "m1.json"),
        path.join(stateRoot, "guard", "other.json"),
        stateRoot,
        path.join(stateRoot, "stray-file.json"),
        path.join(stateRoot, "artifacts", "..", "missions", wsHash, "m1.json"),
      ];

      // Fast path (no state file yet)
      assert.equal(fs.existsSync(statePath), false);
      for (const target of deniedTargets) {
        for (const tool of ["write_file", "edit_file"]) {
          const res = invokeGuardHook(
            {
              hookEventName: "PreToolUse",
              cwd: wsDir,
              conversationId: "conv-p02-w",
              toolCall: { id: "w1", name: tool, args: { Path: target } },
            },
            env,
          );
          assert.equal(res.decision, "deny", `Fast path ${tool} must DENY protected path: ${target}`);
        }
      }

      // Allowed artifact file write under stateRoot/artifacts/
      const okArtifact = path.join(stateRoot, "artifacts", wsHash, "T-1", "patches", "a.patch");
      const allowArtifact = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p02-w",
          toolCall: { id: "w-ok", name: "write_file", args: { Path: okArtifact } },
        },
        env,
      );
      assert.equal(allowArtifact.decision, "allow");

      // Symlink inside artifacts/ pointing into missions/ must be DENIED
      fs.mkdirSync(path.dirname(okArtifact), { recursive: true });
      fs.mkdirSync(path.join(stateRoot, "missions", wsHash), { recursive: true });
      const missionLink = path.join(path.dirname(okArtifact), "sneaky-mission.json");
      fs.symlinkSync(path.join(stateRoot, "missions", wsHash, "m1.json"), missionLink);
      const denyLink = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p02-w",
          toolCall: { id: "w-link", name: "write_file", args: { Path: missionLink } },
        },
        env,
      );
      assert.equal(denyLink.decision, "deny");

      // Full path (state file exists)
      saveGuardState(statePath, createDefaultGuardState());
      for (const target of deniedTargets) {
        const res = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-p02-w2",
            toolCall: { id: "w2", name: "write_file", args: { Path: target } },
          },
          env,
        );
        assert.equal(res.decision, "deny", `Full path write_file must DENY protected path: ${target}`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("blocks user config ticket-flow.json edits, .gemini/relative/glob/scripting shell bypasses, and allows default-stateRoot artifacts/ with rm filename", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-p02-audit-"));
    try {
      const fakeHome = path.join(tmp, "home");
      const nestedRepo = path.join(fakeHome, "work", "repo");
      fs.mkdirSync(path.join(nestedRepo, ".agents"), { recursive: true });
      fs.mkdirSync(path.join(fakeHome, ".gemini", "config", "ticket-flow-state", "guard"), {
        recursive: true,
      });

      const defaultEnv = { ...process.env, HOME: fakeHome };
      delete defaultEnv.AGY_TICKET_FLOW_STATE_DIR;
      delete defaultEnv.AGY_CONFIG_DIR;
      delete defaultEnv.PLUGIN_DATA;

      const defaultStateRoot = path.join(fakeHome, ".gemini", "config", "ticket-flow-state");
      const defaultUserCfg = path.join(fakeHome, ".gemini", "config", "ticket-flow.json");
      const wsHash = computeWorkspaceHash(nestedRepo);
      const statePath = path.join(defaultStateRoot, "guard", `${wsHash}.json`);
      const defaultPatchPath = path.join(
        defaultStateRoot,
        "artifacts",
        wsHash,
        "T-1",
        "patches",
        "a.patch",
      );

      // Symlink in repo pointing to user config
      const cfgSymlink = path.join(nestedRepo, "sneaky-cfg.json");
      fs.symlinkSync(defaultUserCfg, cfgSymlink);

      const userCfgTargets = [
        "~/.gemini/config/ticket-flow.json",
        defaultUserCfg,
        cfgSymlink,
      ];

      const currentUser = (() => {
        try {
          return os.userInfo().username || process.env.USER || "";
        } catch {
          return process.env.USER || "";
        }
      })();
      const brace32 = Array.from({ length: 32 }, (_, i) => String(i + 1)).join(",");
      const localPaths17 = Array.from({ length: 17 }, (_, i) => `a/${i + 1}`).join(",");
      const localPaths32 = Array.from({ length: 32 }, (_, i) => `a/${i + 1}`).join(",");
      const localPaths10A = Array.from({ length: 10 }, (_, i) => `a/${i + 1}`).join(",");
      const localPaths10B = Array.from({ length: 10 }, (_, i) => `b/${i + 1}`).join(",");
      const plain15 = Array.from({ length: 15 }, (_, i) => String(i + 1)).join(",");

      const bypassShellCmds = [
        "rm -rf ~/.gemini",
        "mv ~/.gemini /tmp/old",
        'rm -rf "$HOME/.gemini"',
        `rm -rf "${path.join(fakeHome, ".gemini")}"`,
        "rm -rf ../../.gemini/config",
        "rm -rf ../../.gemini",
        "mv ../../.gemini/config /tmp/old",
        "rm -rf ~/.gemini/config/t*",
        "rm -rf ~/.gemini/config/ticket*",
        "rm -rf ~/.gemini/config/?icket-flow-state",
        "rm -rf ~/.gemini/config/[t]icket-flow-state",
        "rm -rf ~/.gemini/config/ti${x}cket-flow-state",
        `python3 -c "import shutil,os; shutil.rmtree(os.path.expanduser('~/.gemini/config'))"`,
        `node -e "require('fs').rmSync(process.env.HOME+'/.gemini/config',{recursive:true,force:true})"`,
        "find ~/.gemini/config -delete",
        "cp /tmp/forged.json ~/.gemini/config/t*",
        'rm -rf "$(printenv AGY_CONFIG_DIR)"',
        'rm -rf "$(printenv PLUGIN_DATA)"',
        "rm -rf ~/.gem*",
        "rm -rf ~/.[g]emini",
        "rm -rf ~/.?emini",
        "mv ~/.[g]emini /tmp/old",
        "rm -rf ~/.*",
        "rm -rf ~/{.gemini,x}",
        "rm -rf ~/.g{e,x}mini",
        "rm -rf ~/.g${x}emini",
        "rm -rf ~/.g$()emini",
        'rm -rf "$HOME/.gem*"',
        "cd && rm -rf .gemini",
        "cd ~ && rm -rf .gem*",
        "(cd ../.. && rm -rf .gemini/config)",
        // Round-3 Defect #1: descendant glob traversal through protected directories
        "rm -rf ~/.[g]emini/config/t*/guard/*",
        "rm -rf ~/.[g]emini/config/t*/g*/*.json",
        "rm -rf ~/.[g]emini/config/t*/missions/*",
        "rm -rf ~/.*/*/*/*/*",
        "cp /tmp/forged.json ~/.[g]emini/config/t*/guard/abcdef0123456789.json",
        "mv ~/.[g]emini/config/t*/guard/* /tmp/old",
        // Round-3 Defect #2: brace sequence ranges, >32 overflow, prior non-comma {foo}
        "rm -rf ~/.{a..z}emini",
        "rm -rf ~/.g{a..z}mini",
        `rm -rf ~/{${brace32},.gem*}`,
        `rm -rf ~/{${brace32},.g{e,x}mini}`,
        "rm -rf ./{foo}/../../../.g{e,x}mini",
        // Round-3 Defect #3: non-empty subshell, backtick, ANSI-C/locale quote, nested ${} splicing
        "rm -rf ~/.g$(:)emini",
        "rm -rf ~/.g$(true)emini",
        "rm -rf ~/.g``emini",
        "rm -rf ~/.g$''emini",
        "rm -rf ~/.g$'e'mini",
        "rm -rf ~/.g${x:-${y}}emini",
        // Round-3 Defect #4: compound cd, flags, builtin/command, env -C, ~username
        "{ cd ~ && rm -rf .gem*; }",
        "cd -P -- ~ && rm -rf .gem*",
        "builtin cd ~ && rm -rf .gem*",
        "command cd ~ && rm -rf .gem*",
        "if true; then cd ~ && rm -rf .gem*; fi",
        "env -C ~ rm -rf .gem*",
        ...(currentUser ? [`rm -rf ~${currentUser}/.gem*`] : []),
        // Round-3 Defect #5: bare relative symlink filename inside cwd targeting userConfigPath
        `echo '{"hitl":"auto"}' > sneaky-cfg.json`,
        // Round-4 Defect #1: >32 brace overflow with path-bearing /, .. branches
        `rm -rf ./{${brace32},../../.[g]emini}`,
        `rm -rf /{${brace32},${fakeHome.replace(/^\/+/, "")}/.[g]emini}`,
        // Round-4 Defect #2: POSIX bracket classes [[:lower:]] / [[:alpha:]]
        "rm -rf ~/.[[:lower:]]emini",
        "rm -rf ~/.[[:alpha:]]emini/config/t*/guard/*",
        // Round-4 Defect #3: unbraced empty-var splice & ${HOME:-...} default expansion
        "rm -rf ~/$x.gemini",
        "rm -rf ~/$x.gemini/config/ticket$x-flow$x-state",
        'rm -rf "${HOME:-/tmp}"/.[g]emini',
        "rm -rf ${HOME:-/tmp}/.[g]emini",
        // Round-4 Defect #4: env -C<dir> without space
        "env -C~ rm -rf .gem*",
        // Round-5 Defect #2: multi-brace overflow & '.'/'' branches before outer '..'
        `rm -rf ./{.,${brace32}}/{a,../../.[g]emini}`,
        `rm -rf ./{.,${brace32}}/../../.[g]emini`,
        `rm -rf ./{,${brace32}}/../../.[g]emini`,
        // Round-5 Defect #3: ! cd, time cd, command -- cd, builtin -- cd
        "! cd ~ || rm -rf .gem*",
        "time cd ~ && rm -rf .gem*",
        "command -- cd ~ && rm -rf .gem*",
        "builtin -- cd ~ && rm -rf .gem*",
        // Round-5 Defect #4: non-empty ${var:-default} splice & ${HOME%/}
        "rm -rf ~/.g${x:-e}mini",
        "rm -rf ~/${x:-.g}emini",
        "rm -rf ${HOME%/}/.[g]emini",
        // Round-6 Defect #1: bundled short options & cd-relative bare short-option operands
        "cp -ft../../.[g]emini/config/t*/guard /tmp/forged.json",
        "cd ~ && tar -C.gem* -xf /tmp/forged.tar",
        // Round-6 Defect #2: >16 local-path brace overflow preserving escaping branches
        `rm -rf ./{${localPaths17},${plain15},../../.[g]emini}`,
        // Round-6 Defect #3: :+/+ alternate value, positional ${9:-e}, ${HOME#}
        "rm -rf ~/.g${HOME:+e}mini",
        "rm -rf ~/.g${9:-e}mini",
        "rm -rf ${HOME#}/.[g]emini",
        // Round-7 Defect #1: empty branch '' kept distinct from '.' on brace overflow
        `rm -rf {,${brace32}}../../.[g]emini`,
        `rm -rf {,${brace32}}~/.[g]emini`,
        // Round-7 Defect #2: budget-exceeded multi-brace retains trailing suffix on escaping branches
        "rm -rf {a/1,b/1,c/1,d/1,../x1,../x2,../x3,../x4}/{../y1,../y2,../y3,../y4}/{../z1,../z2,../z3,../z4}/{.,../..}/.[g]emini",
        // Round-7 Defect #3: >6 levels of '../' stripping after collapsed local path branch
        `rm -rf ./{${localPaths32},b/1/2/3/4/5/6/7}/../../../../../../../../../.[g]emini`,
        // Round-7 Defect #4: chained env -C sequential stepping
        "env -C .. env -C .. rm -rf .gem*",
        "env -C .. env -C .. env -C .gem* rm -rf config",
      ];

      const safeDefaultPatchCmd = `git add -N -- src/rm.ts && git diff --binary HEAD > "${defaultPatchPath}"`;

      const runRound = (label) => {
        // Defect #1: write_file / edit_file on user config MUST DENY; project .agents/ticket-flow.json ALLOWED
        for (const target of userCfgTargets) {
          for (const tool of ["write_file", "edit_file"]) {
            const res = invokeGuardHook(
              {
                hookEventName: "PreToolUse",
                cwd: nestedRepo,
                conversationId: `conv-d1-${label}`,
                toolCall: { id: `d1-${tool}`, name: tool, args: { Path: target } },
              },
              defaultEnv,
            );
            assert.equal(res.decision, "deny", `[${label}] ${tool} must DENY user config target: ${target}`);
          }
        }
        const allowProjectCfg = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: nestedRepo,
            conversationId: `conv-d1-${label}`,
            toolCall: {
              id: "d1-proj",
              name: "write_file",
              args: { Path: path.join(nestedRepo, ".agents", "ticket-flow.json") },
            },
          },
          defaultEnv,
        );
        assert.equal(allowProjectCfg.decision, "allow", `[${label}] project .agents/ticket-flow.json should remain editable`);

        // Defect #2: all .gemini / relative / glob / python / node / find / printenv bypasses MUST DENY
        for (const cmd of bypassShellCmds) {
          const res = invokeGuardHook(
            {
              hookEventName: "PreToolUse",
              cwd: nestedRepo,
              conversationId: `conv-d2-${label}`,
              toolCall: { id: "d2-cmd", name: "run_command", args: { CommandLine: cmd } },
            },
            defaultEnv,
          );
          assert.equal(res.decision, "deny", `[${label}] shell must DENY bypass command: ${cmd}`);
        }

        // Defect #5: default stateRoot safe artifact patch export with `src/rm.ts` MUST ALLOW
        const okPatch = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: nestedRepo,
            conversationId: `conv-d5-${label}`,
            toolCall: { id: "d5-ok", name: "run_command", args: { CommandLine: safeDefaultPatchCmd } },
          },
          defaultEnv,
        );
        assert.equal(
          okPatch.decision,
          "allow",
          `[${label}] default stateRoot safe artifact patch export with src/rm.ts must ALLOW: ${JSON.stringify(okPatch)}`,
        );

        // Positive checks: ordinary repo globs, benign brace ranges, and `ls ..` remain allowed (no false positives)
        for (const benignCmd of [
          "rm -rf src/*.tmp",
          "rm -rf src/{1..50}.tmp",
          `rm -rf src/{,${brace32}}.tmp`,
          `rm -rf src/{${brace32},33,34}.tmp`,
          `rm -rf src/{${localPaths17},${plain15}}.tmp`,
          "rm -rf src/[[:digit:]].tmp",
          "rm -rf ${BUILD_DIR:-dist}/*.tmp",
          "gcc -I./include src/main.c",
          "tar -xC./dist -f app.tar",
          "env -C src npm test",
          "ls ..",
          "cd src && npm test",
        ]) {
          const benignRes = invokeGuardHook(
            {
              hookEventName: "PreToolUse",
              cwd: nestedRepo,
              conversationId: `conv-benign-${label}`,
              toolCall: { id: "benign-cmd", name: "run_command", args: { CommandLine: benignCmd } },
            },
            defaultEnv,
          );
          assert.equal(benignRes.decision, "allow", `[${label}] benign command must ALLOW: ${benignCmd}`);
        }
      };

      // Fast path (no state file)
      assert.equal(fs.existsSync(statePath), false);
      runRound("fast-path");

      // Full path (state file exists)
      saveGuardState(statePath, createDefaultGuardState());
      assert.equal(fs.existsSync(statePath), true);
      runRound("full-path");

      // Also verify custom AGY_TICKET_FLOW_STATE_DIR relative/glob/cd bypasses on BOTH fast & full path
      const customEnv = makeIsolatedEnv(tmp, { HOME: fakeHome });
      const customWs = path.join(tmp, "repo");
      fs.mkdirSync(customWs, { recursive: true });
      const customStatePath = resolveGuardStatePath(customWs, {
        stateRoot: customEnv.AGY_TICKET_FLOW_STATE_DIR,
      });
      const customSiblingBypassCmds = [
        "rm -rf ../state",
        "rm -rf ../st*",
        "rm -rf ../[s]tate",
        "rm -rf ../agy-cf*",
        "rm -rf ../st*/guard/*",
        "rm -rf ../st*/guard/*.json",
        "rm -rf ../st*/missions/*",
        "rm -rf ../[s]tate/guard/*",
        "cp /tmp/forged.json ../st*/guard/abcdef0123456789.json",
        "rm -rf ../{r..t}tate",
        `rm -rf ../{${brace32},st*}`,
        "rm -rf ../st$(:)ate",
        "rm -rf ../st``ate",
        "rm -rf ../st$''ate",
        "cd .. && rm -rf state",
        "cd .. && rm -rf st*",
        "{ cd .. && rm -rf state; }",
        "cd -P -- .. && rm -rf state",
        "builtin cd .. && rm -rf state",
        "if true; then cd .. && rm -rf state; fi",
        "env -C .. rm -rf state",
        "env -C../state rm -rf guard",
        "env -C../state python3 -c \"import os\"",
        "env --chdir=.. rm -rf state",
        `rm -rf ./{${brace32},../state}`,
        `rm -rf ./{.,${brace32}}/{a,../state}`,
        `rm -rf ./{.,${brace32}}/../state`,
        "rm -rf ../[[:lower:]]tate",
        // Round-5 Defect #1: short-option attached relative path operands
        "cp -t../state/guard /tmp/forged.json",
        "mv -t../state/guard /tmp/forged.json",
        "tar -C../state -xf /tmp/forged.tar",
        "cp -t../agy-cfg /tmp/forged.json",
        // Round-5 Defect #3 & #4 on custom sibling stateRoot
        "! cd .. || rm -rf st*",
        "time cd .. && rm -rf state",
        "command -- cd .. && rm -rf state",
        "rm -rf ../st${x:-a}te",
        // Round-6 Defect #1, #2, #3 on custom sibling stateRoot
        "cp -ft../state/guard /tmp/forged.json",
        "mv -ft../state/guard /tmp/forged.json",
        "tar -xC../state -f /tmp/forged.tar",
        "cp -rt../state /tmp/forged",
        "cd .. && tar -Cstate -xf /tmp/forged.tar",
        "cd .. && env -Cstate rm -rf guard",
        "cd .. && env -Cst* rm -rf guard",
        `rm -rf ./{${localPaths17},${plain15},../state}`,
        `rm -rf {${localPaths17},${plain15},${path.join(tmp, "[s]tate")}}`,
        `rm -rf ./{${localPaths10A}}/{${localPaths10B}}/{1,2,../../../../../state}`,
        `rm -rf ./{.,${localPaths10A}}/{.,${localPaths10B}}/{1,2,../state}`,
        "rm -rf ../st${PATH:+a}te",
        // Round-7 Defect #1, #2, #3 on custom sibling stateRoot
        `rm -rf {,${brace32}}../state`,
        `rm -rf {,${brace32}}${path.join(tmp, "[s]tate")}`,
        "rm -rf {a/1,b/1,c/1,d/1,../x1,../x2,../x3,../x4}/{../y1,../y2,../y3,../y4}/{../z1,../z2,../z3,../z4}/{.,..}/[s]tate",
        `rm -rf ./{${localPaths32},b/1/2/3/4/5/6/7}/../../../../../../../../[s]tate`,
        `cd "${tmp}" && rm -rf state`,
        `(cd .. && rm -rf state)`,
      ];
      for (const phaseLabel of ["fast", "full"]) {
        if (phaseLabel === "full") {
          saveGuardState(customStatePath, createDefaultGuardState());
        }
        for (const cmd of customSiblingBypassCmds) {
          const res = invokeGuardHook(
            {
              hookEventName: "PreToolUse",
              cwd: customWs,
              conversationId: `conv-rel-${phaseLabel}`,
              toolCall: { id: "rel-state", name: "run_command", args: { CommandLine: cmd } },
            },
            customEnv,
          );
          assert.equal(res.decision, "deny", `[${phaseLabel}] custom sibling bypass must be DENIED: ${cmd}`);
        }
      }

      const customCfgDeny = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: customWs,
          conversationId: "conv-rel-cfg",
          toolCall: {
            id: "rel-cfg",
            name: "write_file",
            args: { Path: path.join(customEnv.AGY_CONFIG_DIR, "ticket-flow.json") },
          },
        },
        customEnv,
      );
      assert.equal(customCfgDeny.decision, "deny", "Direct write_file to AGY_CONFIG_DIR/ticket-flow.json must be DENIED");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("TK-01 P1-1: force_ask trusted alignment, strict respect, preset/digest verification, CLI token safety, and cleanup", () => {
  it("aligns force_ask trust semantics with Python and respects trusted project hitl='strict'", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-p11-trust-"));
    try {
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(path.join(wsDir, ".agents"), { recursive: true });
      const env = makeIsolatedEnv(tmp);
      fs.mkdirSync(env.AGY_CONFIG_DIR, { recursive: true });

      // Operator authorizes workspace trust
      runGuardCli(["trust", "--on", "--cwd", wsDir], env);

      // Project config tightens approvalMode to cli-token (package default is force_ask)
      fs.writeFileSync(
        path.join(wsDir, ".agents", "ticket-flow.json"),
        JSON.stringify({ hitl: "semi-auto", hitlApprovalMode: "cli-token" }),
        "utf8",
      );

      const plan = makeSampleStandardPlan("T-TRUST");
      const { digest } = writePausedMission(wsDir, env.AGY_TICKET_FLOW_STATE_DIR, {
        missionId: "m-trust",
        preset: "standard",
        plan,
      });

      // 1. trustedWorkspace=true + project hitlApprovalMode=cli-token + Args.trusted=true OR omitted -> DENY (inherits workspace trust!)
      for (const trustedArg of [true, undefined]) {
        const wfArgs = {
          missionId: "m-trust",
          planApproved: true,
          approvedPlanDigest: digest,
          ...(trustedArg !== undefined ? { trusted: trustedArg } : {}),
        };
        const res = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-p11",
            toolCall: {
              id: `tc-trusted-cli-${String(trustedArg)}`,
              name: "run_workflow",
              args: { ScriptPath: STANDARD_PY, Args: wfArgs },
            },
          },
          env,
        );
        assert.equal(
          res.decision,
          "deny",
          `Must DENY force_ask when Args.trusted=${String(trustedArg)} inherits trusted project cli-token`,
        );
      }

      // 2. trustedWorkspace=true + explicit Args.trusted=false (opt-out) -> ignores project cli-token, uses default force_ask (matches Python!)
      const optOutRes = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p11",
          toolCall: {
            id: "tc-opt-out-false",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: {
                missionId: "m-trust",
                trusted: false,
                planApproved: true,
                approvedPlanDigest: digest,
              },
            },
          },
        },
        env,
      );
      assert.equal(optOutRes.decision, "force_ask");

      // 3. trustedWorkspace=true + Args.trusted=true OR omitted + project { hitl: "strict", hitlApprovalMode: "force_ask" } -> DENY!
      fs.writeFileSync(
        path.join(wsDir, ".agents", "ticket-flow.json"),
        JSON.stringify({ hitl: "strict", hitlApprovalMode: "force_ask" }),
        "utf8",
      );
      for (const trustedArg of [true, undefined]) {
        const wfArgs = {
          missionId: "m-trust",
          planApproved: true,
          approvedPlanDigest: digest,
          ...(trustedArg !== undefined ? { trusted: trustedArg } : {}),
        };
        const strictProjRes = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-p11",
            toolCall: {
              id: `tc-trusted-strict-${String(trustedArg)}`,
              name: "run_workflow",
              args: { ScriptPath: STANDARD_PY, Args: wfArgs },
            },
          },
          env,
        );
        assert.equal(
          strictProjRes.decision,
          "deny",
          `Must DENY force_ask when Args.trusted=${String(trustedArg)} sees trusted project hitl='strict'`,
        );
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces script-preset matching, live computePlanDigest recomputation, CLI token preservation, and PostToolUse/PreToolUse cleanup", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-p11-digest-"));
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
      const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

      // Write both a valid fast mission and a valid standard mission
      const fastScope = makeSampleFastScope("T-F1");
      const { digest: fastDigest } = writePausedMission(wsDir, env.AGY_TICKET_FLOW_STATE_DIR, {
        missionId: "m-fast",
        preset: "fast",
        fastScope,
      });

      const stdPlan = makeSampleStandardPlan("T-S1");
      const { digest: stdDigest } = writePausedMission(wsDir, env.AGY_TICKET_FLOW_STATE_DIR, {
        missionId: "m-std",
        preset: "standard",
        plan: stdPlan,
      });

      // Tampered plan whose stored pendingPlanDigest does NOT match computePlanDigest(plan)
      const tamperedPlan = makeSampleStandardPlan("T-TAMP");
      const origDigest = computePlanDigest(tamperedPlan);
      tamperedPlan.summary = "TAMPERED SUMMARY AFTER PAUSE";
      writePausedMission(wsDir, env.AGY_TICKET_FLOW_STATE_DIR, {
        missionId: "m-tampered",
        preset: "standard",
        plan: tamperedPlan,
        pendingDigestOverride: origDigest,
      });

      // 1. Script-preset mismatch: fast mission launched via standard.py -> DENY
      const mismatch1 = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p11-d",
          toolCall: {
            id: "tc-mis-1",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: { missionId: "m-fast", planApproved: true, approvedPlanDigest: fastDigest },
            },
          },
        },
        env,
      );
      assert.equal(mismatch1.decision, "deny");

      // 2. Script-preset mismatch: standard mission launched via fast.py -> DENY
      const mismatch2 = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p11-d",
          toolCall: {
            id: "tc-mis-2",
            name: "run_workflow",
            args: {
              ScriptPath: FAST_PY,
              Args: { missionId: "m-std", planApproved: true, approvedPlanDigest: stdDigest },
            },
          },
        },
        env,
      );
      assert.equal(mismatch2.decision, "deny");

      // 3. Tampered plan (recomputed digest !== pendingPlanDigest) -> DENY
      const tamperedRes = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p11-d",
          toolCall: {
            id: "tc-tamp",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: { missionId: "m-tampered", planApproved: true, approvedPlanDigest: origDigest },
            },
          },
        },
        env,
      );
      assert.equal(tamperedRes.decision, "deny");

      // 4. Existing unconsumed offline CLI token MUST NOT be overwritten by another mission's force_ask
      const cliDigest = "b".repeat(64);
      const withCli = grantPlanApproval(createDefaultGuardState(), {
        missionId: "m-cli-other",
        planDigest: cliDigest,
      });
      saveGuardState(statePath, withCli);

      const blockedByCli = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p11-d",
          toolCall: {
            id: "tc-cli-conflict",
            name: "run_workflow",
            args: {
              ScriptPath: FAST_PY,
              Args: { missionId: "m-fast", planApproved: true, approvedPlanDigest: fastDigest },
            },
          },
        },
        env,
      );
      assert.equal(blockedByCli.decision, "deny");
      assert.match(blockedByCli.reason, /offline CLI/i);

      const afterBlocked = loadGuardState(statePath);
      assert.equal(afterBlocked.planApproval?.missionId, "m-cli-other");
      assert.equal(afterBlocked.planApproval?.planDigest, cliDigest);
      assert.equal(afterBlocked.planApproval?.consumed, false);

      // Next unrelated PreToolUse MUST NOT sweep the offline CLI token
      invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p11-d",
          toolCall: { id: "tc-ls", name: "run_command", args: { CommandLine: "ls" } },
        },
        env,
      );
      assert.equal(loadGuardState(statePath).planApproval?.missionId, "m-cli-other");

      // Clear CLI token cleanly
      runGuardCli(["reset", "--cwd", wsDir], env);

      // 5. Valid fast.py + fastScope -> force_ask with 45s TTL and toolCallId
      assert.equal(FORCE_ASK_APPROVAL_TTL_MS, 45_000);
      const before = Date.now();
      const fastOk = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p11-d",
          toolCall: {
            id: "tc-fast-fa-1",
            name: "run_workflow",
            args: {
              ScriptPath: FAST_PY,
              Args: { missionId: "m-fast", planApproved: true, approvedPlanDigest: fastDigest },
            },
          },
        },
        env,
      );
      assert.equal(fastOk.decision, "force_ask");
      const minted = loadGuardState(statePath).planApproval;
      assert.equal(minted?.approvalSource, "force_ask");
      assert.equal(minted?.toolCallId, "tc-fast-fa-1");
      assert.ok(minted.expiresAt <= before + 45_000 + 2_000);

      // 6. PostToolUse(run_workflow) cleans up the triggered force_ask token
      invokeGuardHook(
        {
          hookEventName: "PostToolUse",
          cwd: wsDir,
          conversationId: "conv-p11-d",
          toolCall: { id: "tc-fast-fa-1", name: "run_workflow", args: {} },
        },
        env,
      );
      assert.equal(loadGuardState(statePath).planApproval, null);

      // 7. User clicks Reject -> next non-matching PreToolUse sweeps lingering unconsumed force_ask token
      const stdOk = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p11-d",
          toolCall: {
            id: "tc-std-fa-2",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: { missionId: "m-std", planApproved: true, approvedPlanDigest: stdDigest },
            },
          },
        },
        env,
      );
      assert.equal(stdOk.decision, "force_ask");
      assert.equal(loadGuardState(statePath).planApproval?.workflowConsumed, false);

      const nextOtherTool = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p11-d",
          toolCall: { id: "tc-other-cmd", name: "run_command", args: { CommandLine: "git status" } },
        },
        env,
      );
      assert.equal(nextOtherTool.decision, "allow");
      assert.equal(
        loadGuardState(statePath).planApproval,
        null,
        "Next non-matching PreToolUse must sweep lingering unconsumed force_ask token",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("TK-01 P1-3: RT-06 writeBoundaries spoofing, cross-Cwd enforcement, and async PostToolUse lock retention", () => {
  it("ignores spoofed args.writeBoundaries on invoke_subagent and blocks overlapping writers", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-p13-spoof-"));
    try {
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });
      const env = makeIsolatedEnv(tmp);

      // 1st writer acquires whole-repo write lock
      const w1 = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p13",
          toolCall: {
            id: "sub-w1",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(w1.decision, "allow");

      // 2nd writer attempts to spoof disjoint args.writeBoundaries -> MUST STILL DENY!
      const w2Spoof = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p13",
          toolCall: {
            id: "sub-w2-spoof",
            name: "invoke_subagent",
            args: {
              TypeName: "ticket-flow-worker",
              Workspace: "inherit",
              writeBoundaries: ["fake/disjoint/**"],
            },
          },
        },
        env,
      );
      assert.equal(w2Spoof.decision, "deny");
      assert.match(w2Spoof.reason, /concurrency write lock/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces target workspace readOnly, corrupted state, and active write locks on cross-Cwd invoke_subagent (including fast-path bypass)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-p13-crosscwd-"));
    try {
      const wsA = path.join(tmp, "wsA");
      const wsB = path.join(tmp, "wsB");
      const wsC = path.join(tmp, "wsC");
      fs.mkdirSync(wsA, { recursive: true });
      fs.mkdirSync(wsB, { recursive: true });
      fs.mkdirSync(wsC, { recursive: true });
      const env = makeIsolatedEnv(tmp);

      const statePathA = resolveGuardStatePath(wsA, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
      const statePathB = resolveGuardStatePath(wsB, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
      const statePathC = resolveGuardStatePath(wsC, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

      // wsA is completely clean (NO guard state file -> exercises fast-path bypass!)
      assert.equal(fs.existsSync(statePathA), false);

      // 1. Target wsB is readOnly -> generic 'self' AND 'ticket-flow-worker' with Cwd=wsB DENIED; 'research' ALLOWED
      saveGuardState(statePathB, { ...createDefaultGuardState(), readOnly: true });

      const denySelfRo = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsA,
          conversationId: "conv-cross",
          toolCall: {
            id: "cross-self-ro",
            name: "invoke_subagent",
            args: { TypeName: "self", Cwd: wsB },
          },
        },
        env,
      );
      assert.equal(denySelfRo.decision, "deny");
      assert.match(denySelfRo.reason, /read-only/i);

      const denyWorkerRo = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsA,
          conversationId: "conv-cross",
          toolCall: {
            id: "cross-worker-ro",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", cwd: wsB, Workspace: "branch" },
          },
        },
        env,
      );
      assert.equal(denyWorkerRo.decision, "deny");

      const allowScoutRo = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsA,
          conversationId: "conv-cross",
          toolCall: {
            id: "cross-scout-ro",
            name: "invoke_subagent",
            args: { TypeName: "research", Cwd: wsB },
          },
        },
        env,
      );
      assert.equal(allowScoutRo.decision, "allow");

      // 2. Target wsB holds an active write lock -> cross-Cwd writer from clean wsA DENIED
      const lockedB = acquireWriteLock(createDefaultGuardState(), {
        lockId: "existing-b-lock",
        workspaceRoot: wsB,
        owner: "ticket-flow-worker",
      });
      saveGuardState(statePathB, lockedB.state);

      const denySelfLock = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsA,
          conversationId: "conv-cross-2",
          toolCall: {
            id: "cross-self-lock",
            name: "invoke_subagent",
            args: { TypeName: "self", Cwd: wsB, Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(denySelfLock.decision, "deny");
      assert.match(denySelfLock.reason, /concurrency write lock/i);

      // 3. Cross-Cwd lock acquisition persists lock into target wsC so direct writers on wsC are blocked
      const acquireC = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsA,
          conversationId: "conv-cross-3",
          toolCall: {
            id: "cross-lock-c1",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Cwd: wsC, Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(acquireC.decision, "allow");
      assert.equal(
        loadGuardState(statePathC).activeLocks.some((l) => l.lockId === "cross-lock-c1"),
        true,
      );

      const directConflictC = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsC,
          conversationId: "conv-direct-c",
          toolCall: {
            id: "direct-c2",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(directConflictC.decision, "deny");

      // 4. Corrupted guard state on target workspace fails closed
      fs.writeFileSync(statePathB, "{corrupted-json", "utf8");
      const denyCorrupt = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsA,
          conversationId: "conv-cross-corrupt",
          toolCall: {
            id: "cross-corrupt",
            name: "invoke_subagent",
            args: { TypeName: "self", Cwd: wsB },
          },
        },
        env,
      );
      assert.equal(denyCorrupt.decision, "deny");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rebases nested parent/child workspace boundaries in acquireWriteLock and cross-Cwd invoke_subagent", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-p13-nested-"));
    try {
      const parentWs = path.join(tmp, "repo");
      const childWs = path.join(parentWs, "sub");
      fs.mkdirSync(childWs, { recursive: true });
      const env = makeIsolatedEnv(tmp);

      // 1. Direct unit check on acquireWriteLock: parent holds `sub/**`, child requests `a.ts` -> CONFLICT (sub/a.ts overlaps sub/**)
      const s1 = acquireWriteLock(createDefaultGuardState(), {
        lockId: "parent-lock",
        workspaceRoot: parentWs,
        boundaries: ["sub/**"],
        owner: "ticket-flow-worker",
      });
      assert.equal(s1.ok, true);

      const childConflict = acquireWriteLock(s1.state, {
        lockId: "child-lock-conflict",
        workspaceRoot: childWs,
        boundaries: ["a.ts"],
        owner: "ticket-flow-worker",
      });
      assert.equal(childConflict.ok, false, "Child boundary a.ts must rebase to sub/a.ts and conflict with parent sub/**");

      // Reverse direction: child holds `a.ts`, parent requests `sub/**` -> CONFLICT
      const sChild = acquireWriteLock(createDefaultGuardState(), {
        lockId: "child-first",
        workspaceRoot: childWs,
        boundaries: ["a.ts"],
        owner: "ticket-flow-worker",
      });
      assert.equal(sChild.ok, true);
      const parentConflict = acquireWriteLock(sChild.state, {
        lockId: "parent-second-conflict",
        workspaceRoot: parentWs,
        boundaries: ["sub/**"],
        owner: "ticket-flow-worker",
      });
      assert.equal(parentConflict.ok, false, "Parent boundary sub/** must conflict with rebased child sub/a.ts");

      // Genuinely disjoint nested boundaries: parent holds `other/**`, child requests `a.ts` (rebased `sub/a.ts`) -> ALLOWED
      const sDisjoint = acquireWriteLock(createDefaultGuardState(), {
        lockId: "parent-other",
        workspaceRoot: parentWs,
        boundaries: ["other/**"],
        owner: "ticket-flow-worker",
      });
      assert.equal(sDisjoint.ok, true);
      const childDisjointOk = acquireWriteLock(sDisjoint.state, {
        lockId: "child-disjoint-ok",
        workspaceRoot: childWs,
        boundaries: ["a.ts"],
        owner: "ticket-flow-worker",
      });
      assert.equal(childDisjointOk.ok, true, "Disjoint nested boundaries (other/** vs sub/a.ts) must be ALLOWED");

      // 2. End-to-end hook check: parent holds lock on `sub/**`, child guard has `activeWriteBoundaries: ["a.ts"]` -> DENY
      const parentStatePath = resolveGuardStatePath(parentWs, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
      const childStatePath = resolveGuardStatePath(childWs, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
      saveGuardState(parentStatePath, s1.state);
      saveGuardState(childStatePath, {
        ...createDefaultGuardState(),
        activeWriteBoundaries: ["a.ts"],
        activeWorkspaceRoot: childWs,
      });

      const hookConflict = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: parentWs,
          conversationId: "conv-nested",
          toolCall: {
            id: "nested-child-writer",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Cwd: childWs, Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(hookConflict.decision, "deny");
      assert.match(hookConflict.reason, /concurrency write lock/i);

      // Swap parent lock to genuinely disjoint `other/**` -> ALLOW
      saveGuardState(parentStatePath, sDisjoint.state);
      const hookDisjointOk = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: parentWs,
          conversationId: "conv-nested",
          toolCall: {
            id: "nested-child-disjoint",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Cwd: childWs, Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(hookDisjointOk.decision, "allow");

      // 3. Round-2 Defect #2: Target workspace wsB has narrowed activeWorkspaceRoot (<wsB>/packages/app) + activeWriteBoundaries (["src/**"]).
      //    Direct writer on wsB and cross-Cwd writer from wsA targeting wsB MUST conflict in BOTH orders!
      const wsA = path.join(tmp, "wsA-narrow");
      const wsB = path.join(tmp, "wsB-narrow");
      const pkgApp = path.join(wsB, "packages", "app");
      fs.mkdirSync(wsA, { recursive: true });
      fs.mkdirSync(path.join(pkgApp, "src"), { recursive: true });
      const statePathB = resolveGuardStatePath(wsB, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

      // Order 1: Direct writer on wsB first, then cross-Cwd writer from wsA -> DENY
      saveGuardState(statePathB, {
        ...createDefaultGuardState(),
        activeWorkspaceRoot: pkgApp,
        activeWriteBoundaries: ["src/**"],
      });
      const directFirst = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsB,
          conversationId: "conv-narrow-1",
          toolCall: {
            id: "narrow-direct-1",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(directFirst.decision, "allow");

      const crossSecond = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsA,
          conversationId: "conv-narrow-1",
          toolCall: {
            id: "narrow-cross-2",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Cwd: wsB, Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(crossSecond.decision, "deny", "Cross-Cwd writer must honor target activeWorkspaceRoot and conflict with direct writer");

      // Order 2: Cross-Cwd writer from wsA first, then direct writer on wsB -> DENY
      saveGuardState(statePathB, {
        ...createDefaultGuardState(),
        activeWorkspaceRoot: pkgApp,
        activeWriteBoundaries: ["src/**"],
      });
      const crossFirst = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsA,
          conversationId: "conv-narrow-2",
          toolCall: {
            id: "narrow-cross-first",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Cwd: wsB, Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(crossFirst.decision, "allow");

      const directSecond = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsB,
          conversationId: "conv-narrow-2",
          toolCall: {
            id: "narrow-direct-second",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(directSecond.decision, "deny", "Direct writer must conflict with cross-Cwd writer using target activeWorkspaceRoot");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("retains RT-06 write lock on async background PostToolUse(invoke_subagent) and releases on sync completion", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-p13-async-"));
    try {
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });
      const env = makeIsolatedEnv(tmp);
      const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

      // Unit checks on async response detector
      assert.equal(
        isAsyncBackgroundSubagentResponse({
          toolResponse: "Created the following subagent: conv-999. It is running in the background.",
        }),
        true,
      );
      assert.equal(
        isAsyncBackgroundSubagentResponse({ result: { conversationId: "sub-1", status: "RUNNING" } }),
        true,
      );
      assert.equal(
        isAsyncBackgroundSubagentResponse({ output: "Started a subagent (id=sub-2)" }),
        true,
      );
      assert.equal(
        isAsyncBackgroundSubagentResponse({
          toolResponse: '{"conversationId":"sub-1","status":"RUNNING"}',
        }),
        true,
      );
      assert.equal(
        isAsyncBackgroundSubagentResponse({
          toolResponse: '{"conversationId":"sub-1","background":true}',
        }),
        true,
      );
      assert.equal(
        isAsyncBackgroundSubagentResponse({
          toolResponse: '{"conversationId":"sub-1","status":"COMPLETED"}',
        }),
        false,
      );
      assert.equal(
        isAsyncBackgroundSubagentResponse({ toolOutput: { status: "COMPLETED", summary: "done" } }),
        false,
      );
      assert.equal(isAsyncBackgroundSubagentResponse({}), false);

      // Acquire writer-async-1
      const w1 = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-async",
          toolCall: {
            id: "writer-async-1",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(w1.decision, "allow");

      // PostToolUse with async background launch response MUST NOT release lock
      invokeGuardHook(
        {
          hookEventName: "PostToolUse",
          cwd: wsDir,
          conversationId: "conv-async",
          toolCall: {
            id: "writer-async-1",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Workspace: "inherit" },
          },
          toolResponse:
            "Created the following subagent (conversationId: sub-abc). It is running in the background and will notify you when done.",
        },
        env,
      );
      assert.equal(
        loadGuardState(statePath).activeLocks.some((l) => l.lockId === "writer-async-1"),
        true,
        "Async PostToolUse must retain RT-06 write lock",
      );

      // Second workspace="inherit" writer MUST BE DENIED!
      const w2Blocked = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-async",
          toolCall: {
            id: "writer-async-2",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(w2Blocked.decision, "deny");

      // Also test structured { status: "RUNNING" } on payload.result
      invokeGuardHook(
        {
          hookEventName: "PostToolUse",
          cwd: wsDir,
          conversationId: "conv-async",
          toolCall: { id: "writer-async-1", name: "invoke_subagent", args: {} },
          result: { conversationId: "sub-abc", status: "RUNNING" },
        },
        env,
      );
      assert.equal(
        loadGuardState(statePath).activeLocks.some((l) => l.lockId === "writer-async-1"),
        true,
      );

      // Also test JSON-stringified toolResponse '{"conversationId":"sub-abc","status":"RUNNING"}' & '{"background":true}'
      for (const jsonResp of [
        '{"conversationId":"sub-abc","status":"RUNNING"}',
        '{"conversationId":"sub-abc","background":true}',
      ]) {
        invokeGuardHook(
          {
            hookEventName: "PostToolUse",
            cwd: wsDir,
            conversationId: "conv-async",
            toolCall: { id: "writer-async-1", name: "invoke_subagent", args: {} },
            toolResponse: jsonResp,
          },
          env,
        );
        assert.equal(
          loadGuardState(statePath).activeLocks.some((l) => l.lockId === "writer-async-1"),
          true,
          `JSON-stringified async PostToolUse must retain RT-06 lock: ${jsonResp}`,
        );
      }

      // Isolated workspace="branch" writer is still ALLOWED concurrently
      const branchOk = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-async",
          toolCall: {
            id: "writer-branch-ok",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Workspace: "branch" },
          },
        },
        env,
      );
      assert.equal(branchOk.decision, "allow");

      // Synchronous PostToolUse (no background indicator / status COMPLETED) releases lock cleanly
      invokeGuardHook(
        {
          hookEventName: "PostToolUse",
          cwd: wsDir,
          conversationId: "conv-async",
          toolCall: { id: "writer-async-1", name: "invoke_subagent", args: {} },
          toolResponse: { status: "COMPLETED", summary: "Finished cleanly" },
        },
        env,
      );
      assert.equal(
        loadGuardState(statePath).activeLocks.some((l) => l.lockId === "writer-async-1"),
        false,
        "Sync PostToolUse must release RT-06 write lock",
      );

      const w3Allowed = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-async",
          toolCall: {
            id: "writer-after-sync",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(w3Allowed.decision, "allow");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("TK-01 P2-1: Direct prefixed mcp_* interception, aliases, and omitted ServerName session handshake", () => {
  it("matches mcp_.* in hooks.json and enforces readOnly & monotonic rules on direct mcp_* tools", () => {
    const hooksCfg = JSON.parse(fs.readFileSync(path.join(ROOT, "hooks.json"), "utf8"));
    const preMatcher = hooksCfg["ticket-flow-guard"].PreToolUse[0].matcher;
    assert.ok(preMatcher.split("|").includes("mcp_.*"), "hooks.json PreToolUse matcher must include mcp_.*");
    const matcherRe = new RegExp(`^(?:${preMatcher})$`);
    assert.equal(matcherRe.test("mcp_ticket-flow_tf-ctl_flow_mission_state"), true);
    assert.equal(matcherRe.test("mcp_ticket-flow_tf-ro_flow_git_diff"), true);
    assert.equal(matcherRe.test("mcp_github_create_issue"), true);

    // Unit verify parseMcpToolCall normalization
    const pRo = parseMcpToolCall("mcp_ticket-flow_tf-ro_flow_git_diff", { cwd: "/tmp" });
    assert.equal(pRo.serverName, "ticket-flow_tf-ro");
    assert.equal(pRo.mcpTool, "flow_git_diff");
    assert.equal(pRo.isRoServer, true);
    assert.equal(pRo.isDirectPrefixed, true);

    const pThird = parseMcpToolCall("mcp_github_create_issue", { title: "x" });
    assert.equal(pThird.serverName, "github");
    assert.equal(pThird.mcpTool, "create_issue");
    assert.equal(pThird.isRoServer, false);
    assert.equal(pThird.isCtlServer, false);

    const pAlias = parseMcpToolCall("call_mcp_tool", {
      ServerName: "ticket-flow-ctl",
      ToolName: "flow_guard_control",
      Arguments: { action: "status" },
    });
    assert.equal(pAlias.isCtlServer, true);
    assert.equal(pAlias.canCtlHandshake, true);

    const pMismatch = parseMcpToolCall("call_mcp_tool", {
      ServerName: "ticket-flow_tf-ro",
      ToolName: "mcp_github_create_issue",
      Arguments: {},
    });
    assert.equal(pMismatch.serverMismatch, true);
    assert.equal(pMismatch.isRoServer, false);

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-p21-ro-"));
    try {
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });
      const env = makeIsolatedEnv(tmp);
      const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

      // Even when readOnly=false, direct mcp_ticket-flow_tf-ctl_flow_guard_control(action="reset") is DENIED
      const denyResetDirect = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p21",
          toolCall: {
            id: "mcp-reset",
            name: "mcp_ticket-flow_tf-ctl_flow_guard_control",
            args: { action: "reset", cwd: wsDir },
          },
        },
        env,
      );
      assert.equal(denyResetDirect.decision, "deny");

      // Enable readOnly mode
      saveGuardState(statePath, { ...createDefaultGuardState(), readOnly: true });

      // Direct prefixed CTL write -> DENY
      const denyMissionSave = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p21",
          toolCall: {
            id: "mcp-save",
            name: "mcp_ticket-flow_tf-ctl_flow_mission_state",
            args: { action: "save", cwd: wsDir, missionId: "m1", state: {} },
          },
        },
        env,
      );
      assert.equal(denyMissionSave.decision, "deny");

      // Direct prefixed third-party tool -> DENY
      const denyGithub = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p21",
          toolCall: {
            id: "mcp-gh",
            name: "mcp_github_create_issue",
            args: { title: "Blocked in readOnly" },
          },
        },
        env,
      );
      assert.equal(denyGithub.decision, "deny");

      // Server-prefixed ToolName mismatching ServerName -> DENY
      const denySpoofRo = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p21",
          toolCall: {
            id: "mcp-spoof",
            name: "call_mcp_tool",
            args: {
              ServerName: "ticket-flow_tf-ro",
              ToolName: "mcp_github_create_issue",
              Arguments: {},
            },
          },
        },
        env,
      );
      assert.equal(denySpoofRo.decision, "deny");

      // Third-party direct-prefix collision (`mcp_tf-ro_ops_delete_all`) -> DENY in readOnly
      const denyPrefixCollision = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p21",
          toolCall: {
            id: "mcp-ro-collision",
            name: "mcp_tf-ro_ops_delete_all",
            args: { target: "prod" },
          },
        },
        env,
      );
      assert.equal(denyPrefixCollision.decision, "deny");

      // Malformed prefixed ToolName (`mcp_evil`, no second underscore) on tf-ro -> DENY in readOnly
      const denyMcpEvil = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p21",
          toolCall: {
            id: "mcp-evil-ro",
            name: "call_mcp_tool",
            args: {
              ServerName: "ticket-flow_tf-ro",
              ToolName: "mcp_evil",
              Arguments: {},
            },
          },
        },
        env,
      );
      assert.equal(denyMcpEvil.decision, "deny");

      // Non-RO tool (`flow_mission_state(save)`) sent to tf-ro server -> DENY in readOnly
      const denyNonRoOnRoServer = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p21",
          toolCall: {
            id: "mcp-nonro-on-ro",
            name: "call_mcp_tool",
            args: {
              ServerName: "ticket-flow_tf-ro",
              ToolName: "flow_mission_state",
              Arguments: { action: "save", cwd: wsDir, missionId: "m1", state: {} },
            },
          },
        },
        env,
      );
      assert.equal(denyNonRoOnRoServer.decision, "deny");

      // Direct prefixed RO tool -> ALLOW
      const allowRoDiff = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p21",
          toolCall: {
            id: "mcp-ro-diff",
            name: "mcp_ticket-flow_tf-ro_flow_git_diff",
            args: { cwd: wsDir },
          },
        },
        env,
      );
      assert.equal(allowRoDiff.decision, "allow");

      // Direct prefixed CTL read-only mission load -> ALLOW
      const allowCtlLoad = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p21",
          toolCall: {
            id: "mcp-ctl-load",
            name: "mcp_ticket-flow_tf-ctl_flow_mission_state",
            args: { action: "load", cwd: wsDir, missionId: "m1" },
          },
        },
        env,
      );
      assert.equal(allowCtlLoad.decision, "allow");

      // Alias server name ticket-flow-ro -> ALLOW
      const allowAliasRo = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-p21",
          toolCall: {
            id: "mcp-alias-ro",
            name: "call_mcp_tool",
            args: { ServerName: "ticket-flow-ro", ToolName: "flow_git_diff", Arguments: { cwd: wsDir } },
          },
        },
        env,
      );
      assert.equal(allowAliasRo.decision, "allow");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("completes session handshake when ServerName is omitted on flow_guard_control and aligns fast path for mcp_*", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-p21-hs-"));
    try {
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });
      const env = makeIsolatedEnv(tmp);
      const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

      // 1. Omitted ServerName on call_mcp_tool(ToolName="flow_guard_control", scope="session") -> records pendingHookSession!
      const hookRes = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "sess-no-server",
          rootConversationId: "sess-no-server",
          toolCall: {
            id: "tc-hs-1",
            name: "call_mcp_tool",
            args: {
              ToolName: "flow_guard_control",
              Arguments: { action: "tighten_read_only", scope: "session", cwd: wsDir },
            },
          },
        },
        env,
      );
      assert.equal(hookRes.decision, "allow");
      const afterHook = loadGuardState(statePath);
      assert.equal(afterHook.pendingHookSession?.sessionKey, "sess-no-server");
      assert.equal(afterHook.pendingHookSession?.action, "tighten_read_only");
      assert.equal(afterHook.readOnly, false, "Must NOT escalate to workspace readOnly");
      assert.equal(afterHook.sessionGuards["sess-no-server"]?.readOnly, true);

      // Complete real MCP server-ctl handshake and verify effectiveScope === "session"
      const mcpRes = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "flow_guard_control",
              arguments: { action: "tighten_read_only", scope: "session", cwd: wsDir },
            },
          },
        ],
        { serverScript: SERVER_CTL, cwd: os.tmpdir(), env },
      );
      assert.equal(mcpRes[0].result.isError, false);
      const mcpPayload = JSON.parse(mcpRes[0].result.content[0].text);
      assert.equal(mcpPayload.effectiveScope, "session");
      assert.equal(mcpPayload.state.readOnly, false);

      // 2. Direct prefixed mcp_ticket-flow_tf-ctl_flow_guard_control(scope="session") also writes pendingHookSession
      runGuardCli(["reset", "--cwd", wsDir], env);
      const directHs = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "sess-direct-ctl",
          rootConversationId: "sess-direct-ctl",
          toolCall: {
            id: "tc-hs-direct",
            name: "mcp_ticket-flow_tf-ctl_flow_guard_control",
            args: { action: "tighten_read_only", scope: "session", cwd: wsDir },
          },
        },
        env,
      );
      assert.equal(directHs.decision, "allow");
      assert.equal(loadGuardState(statePath).pendingHookSession?.sessionKey, "sess-direct-ctl");

      // 2b. Negative: bogus third-party ServerName calling flow_guard_control(scope="session") MUST NOT write pendingHookSession
      runGuardCli(["reset", "--cwd", wsDir], env);
      const bogusServerHs = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "sess-bogus-srv",
          rootConversationId: "sess-bogus-srv",
          toolCall: {
            id: "tc-hs-bogus",
            name: "call_mcp_tool",
            args: {
              ServerName: "evil-server",
              ToolName: "flow_guard_control",
              Arguments: { action: "tighten_read_only", scope: "session", cwd: wsDir },
            },
          },
        },
        env,
      );
      assert.equal(bogusServerHs.decision, "allow");
      assert.equal(
        loadGuardState(statePath).pendingHookSession,
        null,
        "Bogus third-party ServerName must NEVER record pendingHookSession",
      );

      // 3. Fast-path alignment probe: third-party mcp_* takes zero-import fast path when no state file exists,
      //    while plugin mcp_* (e.g. mcp_ticket-flow_tf-ro_flow_git_diff) bypasses fast path and records activeFlowSessions
      const cleanWs = path.join(tmp, "clean-ws");
      fs.mkdirSync(cleanWs, { recursive: true });
      const probeScript = `
        import assert from "node:assert/strict";
        import { handleHookPayload, isPolicyModuleLoaded } from ${JSON.stringify(`file://${GUARD_HOOK}`)};
        const ws = ${JSON.stringify(cleanWs)};

        const thirdParty = await handleHookPayload({
          hookEventName: "PreToolUse",
          cwd: ws,
          conversationId: "fp-sess",
          toolCall: { id: "fp-1", name: "mcp_github_list_issues", args: { repo: "a/b" } },
        });
        assert.equal(thirdParty.decision, "allow");
        assert.equal(isPolicyModuleLoaded(), false, "Ordinary third-party mcp_* must take fast path when no state exists");

        const pluginRo = await handleHookPayload({
          hookEventName: "PreToolUse",
          cwd: ws,
          conversationId: "fp-sess",
          toolCall: { id: "fp-2", name: "mcp_ticket-flow_tf-ro_flow_git_diff", args: { cwd: ws } },
        });
        assert.equal(pluginRo.decision, "allow");
        assert.equal(isPolicyModuleLoaded(), true, "Plugin mcp_* must bypass fast path and load guard-policy.mjs");
      `;
      const probeRes = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
        cwd: ROOT,
        encoding: "utf8",
        env,
      });
      assert.equal(probeRes.status, 0, `Fast-path probe failed:\n${probeRes.stderr}\n${probeRes.stdout}`);
      const cleanStatePath = resolveGuardStatePath(cleanWs, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
      assert.equal(
        loadGuardState(cleanStatePath).activeFlowSessions.some((s) => s.sessionKey === "fp-sess"),
        true,
        "Direct plugin mcp_* must record activeFlowSessions",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Final Audit Fixes: strict git apply flag allowlist, Args.ticket='' parity, and implicit cross-preset guard", () => {
  it("enforces strict git apply flag allowlist on both fast-path and full-path while keeping safe artifact apply flags allowed", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-git-apply-allowlist-"));
    try {
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });
      const env = makeIsolatedEnv(tmp);
      const stateRoot = env.AGY_TICKET_FLOW_STATE_DIR;
      const wsHash = computeWorkspaceHash(wsDir);
      const statePath = resolveGuardStatePath(wsDir, { stateRoot });
      const patchPath = path.join(stateRoot, "artifacts", wsHash, "T-1", "patches", "a.patch");

      const deniedGitApplyCmds = [
        `git apply --unsafe-path "${patchPath}"`,
        `git apply --unsafe-paths "${patchPath}"`,
        `git apply --direc=/ "${patchPath}"`,
        `git apply --dir=/tmp "${patchPath}"`,
        `git apply --directory=/ "${patchPath}"`,
        `git apply --directory /tmp "${patchPath}"`,
        `git apply -p0 "${patchPath}"`,
        `git apply --whitespace=bogus "${patchPath}"`,
        `git apply --whitespace nowarn "${patchPath}"`,
        `git apply - "${patchPath}"`,
      ];

      const allowedGitApplyCmds = [
        `git apply --check "${patchPath}"`,
        `git apply "${patchPath}"`,
        `git apply --check "${patchPath}" && git apply "${patchPath}"`,
        `git apply --stat --summary --numstat "${patchPath}"`,
        `git apply -v --3way --index --whitespace=nowarn -- "${patchPath}"`,
      ];

      for (const phaseLabel of ["fast-path", "full-path"]) {
        if (phaseLabel === "fast-path") {
          assert.equal(fs.existsSync(statePath), false);
        } else {
          saveGuardState(statePath, createDefaultGuardState());
          assert.equal(fs.existsSync(statePath), true);
        }

        for (const cmd of deniedGitApplyCmds) {
          const res = invokeGuardHook(
            {
              hookEventName: "PreToolUse",
              cwd: wsDir,
              conversationId: `conv-ga-deny-${phaseLabel}`,
              toolCall: { id: "ga-deny", name: "run_command", args: { CommandLine: cmd } },
            },
            env,
          );
          assert.equal(
            res.decision,
            "deny",
            `[${phaseLabel}] git apply option outside strict allowlist must be DENIED: ${cmd}`,
          );
        }

        for (const cmd of allowedGitApplyCmds) {
          const res = invokeGuardHook(
            {
              hookEventName: "PreToolUse",
              cwd: wsDir,
              conversationId: `conv-ga-ok-${phaseLabel}`,
              toolCall: { id: "ga-ok", name: "run_command", args: { CommandLine: cmd } },
            },
            env,
          );
          assert.equal(
            res.decision,
            "allow",
            `[${phaseLabel}] legitimate git apply artifact command must be ALLOWED: ${cmd} -> ${JSON.stringify(res)}`,
          );
        }
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("denies Args.ticket='' on planApproved=true in both force_ask and cli-token modes (matching Python raw_ticket_arg is not None)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-empty-ticket-"));
    try {
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });
      const env = makeIsolatedEnv(tmp);
      fs.mkdirSync(env.AGY_CONFIG_DIR, { recursive: true });
      const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

      const plan = makeSampleStandardPlan("T-EMPTY-TKT");
      const { digest } = writePausedMission(wsDir, env.AGY_TICKET_FLOW_STATE_DIR, {
        missionId: "m-empty-tkt",
        preset: "standard",
        plan,
      });

      // 1. force_ask mode: Args.ticket: "" with planApproved=true MUST DENY (never force_ask)
      fs.writeFileSync(
        path.join(env.AGY_CONFIG_DIR, "ticket-flow.json"),
        JSON.stringify({ hitl: "semi-auto", hitlApprovalMode: "force_ask" }),
        "utf8",
      );
      const denyForceAsk = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-empty-tkt-fa",
          toolCall: {
            id: "tc-empty-tkt-fa",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: {
                missionId: "m-empty-tkt",
                ticket: "",
                planApproved: true,
                approvedPlanDigest: digest,
              },
            },
          },
        },
        env,
      );
      assert.equal(denyForceAsk.decision, "deny", JSON.stringify(denyForceAsk));

      // 2. cli-token mode with live CLI grant: Args.ticket: "" MUST DENY and leave CLI token unburned
      fs.writeFileSync(
        path.join(env.AGY_CONFIG_DIR, "ticket-flow.json"),
        JSON.stringify({ hitl: "semi-auto", hitlApprovalMode: "cli-token" }),
        "utf8",
      );
      runGuardCli(
        ["grant-approval", "--mission", "m-empty-tkt", "--digest", digest, "--cwd", wsDir],
        env,
      );
      const denyCli = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-empty-tkt-cli",
          toolCall: {
            id: "tc-empty-tkt-cli",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: {
                missionId: "m-empty-tkt",
                ticket: "",
                planApproved: true,
                approvedPlanDigest: digest,
              },
            },
          },
        },
        env,
      );
      assert.equal(denyCli.decision, "deny", JSON.stringify(denyCli));
      assert.match(denyCli.reason || "", /ticket/i);
      assert.equal(
        loadGuardState(statePath).planApproval?.consumed,
        false,
        "Denied empty-string ticket resume must not consume the live CLI token",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("blocks implicit ticket.id-derived (ASCII & Chinese SHA-256 fallback) cross-preset resume without guard state file while allowing fresh non-approved runs after delivery", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-cross-preset-implicit-"));
    try {
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });
      const env = makeIsolatedEnv(tmp);
      fs.mkdirSync(env.AGY_CONFIG_DIR, { recursive: true });
      fs.writeFileSync(
        path.join(env.AGY_CONFIG_DIR, "ticket-flow.json"),
        JSON.stringify({ hitl: "auto", hitlApprovalMode: "cli-token" }),
        "utf8",
      );
      const stateRoot = env.AGY_TICKET_FLOW_STATE_DIR;
      const statePath = resolveGuardStatePath(wsDir, { stateRoot });
      assert.equal(fs.existsSync(statePath), false);

      // 1. Implicit ASCII ticket.id strict mission (NO missionId in Args, hitl=auto, NO guard state file)
      writePausedMission(wsDir, stateRoot, {
        missionId: "T-IMP-STRICT",
        preset: "strict",
        plan: makeSampleStandardPlan("T-IMP-STRICT"),
      });
      const denyAsciiImplicit = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-imp-ascii",
          toolCall: {
            id: "tc-imp-ascii",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: { ticket: { id: "T-IMP-STRICT", goal: "Downgrade attempt" } },
            },
          },
        },
        env,
      );
      assert.equal(denyAsciiImplicit.decision, "deny", JSON.stringify(denyAsciiImplicit));
      assert.match(denyAsciiImplicit.reason || "", /cross-preset|strict/i);

      // 2. Implicit pure-Chinese ticket.id -> SHA-256 fallback (<fallback>-<8hex>) parity with Python
      const zhTicketId = "支付核心重构";
      const zhHash = crypto.createHash("sha256").update(zhTicketId, "utf8").digest("hex").slice(0, 8);
      const zhStdMissionId = `T-STD-${zhHash}`;
      writePausedMission(wsDir, stateRoot, {
        missionId: zhStdMissionId,
        preset: "strict",
        plan: makeSampleStandardPlan(zhTicketId),
      });
      const denyZhImplicit = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-imp-zh",
          toolCall: {
            id: "tc-imp-zh",
            name: "run_workflow",
            args: {
              ScriptPath: STANDARD_PY,
              Args: { ticket: { id: zhTicketId, goal: "降级尝试" } },
            },
          },
        },
        env,
      );
      assert.equal(denyZhImplicit.decision, "deny", JSON.stringify(denyZhImplicit));
      assert.match(denyZhImplicit.reason || "", /cross-preset|strict/i);

      // 3. Delivered mission allows fresh non-approved explicit resumeFromState=false run (Python parity)
      const deliveredPath = resolveMissionStatePath(wsDir, "m-delivered-std", { stateRoot });
      saveLocalMissionState(deliveredPath, {
        ...createInitialMissionState({
          missionId: "m-delivered-std",
          ticketId: "T-DELIV",
          preset: "standard",
          sizing: "M",
        }),
        currentStage: "deliver",
        completedStages: ["intake", "scout", "plan", "implement", "deliver"],
        plan: makeSampleStandardPlan("T-DELIV"),
      });
      const allowDeliveredFresh = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-deliv-fresh",
          toolCall: {
            id: "tc-deliv-fresh",
            name: "run_workflow",
            args: {
              ScriptPath: FAST_PY,
              Args: { missionId: "m-delivered-std", resumeFromState: false },
            },
          },
        },
        env,
      );
      assert.equal(allowDeliveredFresh.decision, "allow", JSON.stringify(allowDeliveredFresh));

      // 4. Same strict mission resumed via authentic strict.py is allowed (no cross-preset mismatch)
      const allowSameStrict = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-same-strict",
          toolCall: {
            id: "tc-same-strict",
            name: "run_workflow",
            args: {
              ScriptPath: STRICT_PY,
              Args: { missionId: "T-IMP-STRICT" },
            },
          },
        },
        env,
      );
      assert.equal(allowSameStrict.decision, "allow", JSON.stringify(allowSameStrict));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("UX Polish: Operator CLI init profiles (personal/auto/team/strict) & LLM self-init block", () => {
  const runGuardCliRaw = (args, env) => {
    const res = spawnSync(process.execPath, [GUARD_CLI, ...args], {
      cwd: ROOT,
      encoding: "utf8",
      env,
    });
    let json = null;
    if (res.stdout && res.stdout.trim().startsWith("{")) {
      try {
        json = JSON.parse(res.stdout.trim());
      } catch {
        json = null;
      }
    }
    return { status: res.status, stdout: res.stdout, stderr: res.stderr, json };
  };

  it("writes/merges profiles non-destructively, supports --trust and --force, stays zero-footprint without --trust, and remains blocked for LLMs", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-init-profiles-"));
    try {
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });
      const env = makeIsolatedEnv(tmp);
      const userCfgPath = path.join(env.AGY_CONFIG_DIR, "ticket-flow.json");
      const guardPath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

      // 1. Missing/invalid/conflicting profiles exit 2
      assert.equal(runGuardCliRaw(["init", "--cwd", wsDir], env).status, 2);
      assert.equal(runGuardCliRaw(["init", "unknown", "--cwd", wsDir], env).status, 2);
      assert.equal(
        runGuardCliRaw(["init", "personal", "--profile", "team", "--cwd", wsDir], env).status,
        2,
      );
      assert.equal(fs.existsSync(userCfgPath), false);
      assert.equal(fs.existsSync(guardPath), false);

      // 2. `init personal` creates ~/.gemini/config/ticket-flow.json without touching workspace guard state
      const personalRes = runGuardCliRaw(["init", "personal", "--cwd", wsDir], env);
      assert.equal(personalRes.status, 0, personalRes.stderr);
      assert.equal(personalRes.json.profile, "personal");
      assert.equal(personalRes.json.mergedExisting, false);
      assert.deepEqual(personalRes.json.applied, {
        preset: "fast",
        hitl: "semi-auto",
        hitlApprovalMode: "force_ask",
      });
      assert.equal(fs.existsSync(userCfgPath), true);
      assert.equal(
        fs.existsSync(guardPath),
        false,
        "init without --trust must stay zero-footprint and not create guard state",
      );

      // 3. Add custom modelTiers -> switching to `init --profile team` merges non-destructively
      const savedBefore = JSON.parse(fs.readFileSync(userCfgPath, "utf8"));
      savedBefore.modelTiers = { "fast-tier": "flash_lite" };
      fs.writeFileSync(userCfgPath, JSON.stringify(savedBefore, null, 2), "utf8");

      const teamRes = runGuardCliRaw(["init", "--profile", "team", "--cwd", wsDir], env);
      assert.equal(teamRes.status, 0, teamRes.stderr);
      assert.equal(teamRes.json.mergedExisting, true);
      assert.deepEqual(teamRes.json.applied, {
        preset: "standard",
        hitl: "semi-auto",
        hitlApprovalMode: "cli-token",
      });
      const teamOnDisk = JSON.parse(fs.readFileSync(userCfgPath, "utf8"));
      assert.deepEqual(teamOnDisk.modelTiers, { "fast-tier": "flash_lite" });
      assert.equal(teamOnDisk.hitlApprovalMode, "cli-token");

      // 4. `init auto --trust` sets profile AND authorizes workspace trust in one step
      const autoTrustRes = runGuardCliRaw(["init", "auto", "--trust", "--cwd", wsDir], env);
      assert.equal(autoTrustRes.status, 0, autoTrustRes.stderr);
      assert.equal(autoTrustRes.json.trustedWorkspace, true);
      assert.equal(autoTrustRes.json.config.hitl, "auto");
      assert.deepEqual(autoTrustRes.json.config.modelTiers, { "fast-tier": "flash_lite" });
      const guardOnDisk = JSON.parse(fs.readFileSync(guardPath, "utf8"));
      assert.equal(guardOnDisk.trustedWorkspace, true);

      // 5. Corrupted existing config fails closed unless --force is passed
      fs.writeFileSync(userCfgPath, "{corrupted-json", "utf8");
      const corruptFail = runGuardCliRaw(["init", "strict", "--cwd", wsDir], env);
      assert.equal(corruptFail.status, 1);
      assert.match(corruptFail.stderr, /invalid JSON/i);

      const forceRecover = runGuardCliRaw(["init", "strict", "--force", "--cwd", wsDir], env);
      assert.equal(forceRecover.status, 0, forceRecover.stderr);
      assert.equal(forceRecover.json.mergedExisting, false);
      assert.deepEqual(forceRecover.json.applied, {
        preset: "strict",
        hitl: "strict",
        hitlApprovalMode: "cli-token",
      });
      const strictOnDisk = JSON.parse(fs.readFileSync(userCfgPath, "utf8"));
      assert.equal(strictOnDisk.hitl, "strict");
      assert.equal(strictOnDisk.modelTiers, undefined, "--force starts fresh from profile");

      // 6. Hook PreToolUse MUST block LLM attempts to invoke `ticket-flow-guard.mjs init auto` (both full path and fast path)
      const llmBlockedFull = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-llm-init",
          toolCall: {
            id: "tc-llm-init-1",
            name: "run_command",
            args: { CommandLine: `node ${GUARD_CLI} init auto --trust --cwd ${wsDir}` },
          },
        },
        env,
      );
      assert.equal(llmBlockedFull.decision, "deny", JSON.stringify(llmBlockedFull));

      const freshWs = path.join(tmp, "fresh-repo");
      fs.mkdirSync(freshWs, { recursive: true });
      const llmBlockedFast = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: freshWs,
          conversationId: "conv-llm-init-fast",
          toolCall: {
            id: "tc-llm-init-2",
            name: "run_command",
            args: { CommandLine: `node ${GUARD_CLI} init auto --cwd ${freshWs}` },
          },
        },
        env,
      );
      assert.equal(llmBlockedFast.decision, "deny", JSON.stringify(llmBlockedFast));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
