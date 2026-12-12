import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { getPackageRoot } from "../core/config.mjs";
import * as guardPolicy from "../core/guard-policy.mjs";
import {
  classifyCommandGuardStoreAccess,
  commandMayReferenceGuardStore,
  expandBracesLimited,
  isProtectedStateWriteTarget,
  isTicketFlowWorkflowCall,
  parseMcpToolCall,
  resolveGuardStatePath,
  shellGlobToRegExp,
} from "../core/guard-store-matcher.mjs";

const ROOT = getPackageRoot();
const GUARD_HOOK = path.join(ROOT, "hooks", "guard.mjs");
const GUARD_POLICY_FILE = path.join(ROOT, "core", "guard-policy.mjs");
const GUARD_MATCHER_FILE = path.join(ROOT, "core", "guard-store-matcher.mjs");

describe("core/guard-store-matcher.mjs: single-source architecture & fast/slow parity", () => {
  it("keeps hooks/guard.mjs and core/guard-policy.mjs free of fast* duplication and preserves lightweight dependency boundary", () => {
    const hookSrc = fs.readFileSync(GUARD_HOOK, "utf8");
    const policySrc = fs.readFileSync(GUARD_POLICY_FILE, "utf8");
    const matcherSrc = fs.readFileSync(GUARD_MATCHER_FILE, "utf8");

    // hooks/guard.mjs must use the shared matcher and never statically import guard-policy.mjs
    assert.match(hookSrc, /from "\.\.\/core\/guard-store-matcher\.mjs"/);
    assert.doesNotMatch(
      hookSrc,
      /^\s*import\s+[\s\S]*?from\s+["']\.\.\/core\/guard-policy\.mjs["']/m,
      "hooks/guard.mjs must only lazy-import guard-policy.mjs via dynamic import()",
    );
    assert.doesNotMatch(
      hookSrc,
      /\bfunction\s+fast[A-Z]/,
      "hooks/guard.mjs must not duplicate fast* matcher functions",
    );

    // core/guard-policy.mjs must consume and re-export from guard-store-matcher.mjs
    assert.match(policySrc, /from "\.\/guard-store-matcher\.mjs"/);
    assert.equal(guardPolicy.parseMcpToolCall, parseMcpToolCall);
    assert.equal(guardPolicy.isTicketFlowWorkflowCall, isTicketFlowWorkflowCall);
    assert.equal(guardPolicy.resolveGuardStatePath, resolveGuardStatePath);
    for (const removedLocalFn of [
      "function expandBracesLimited",
      "function shellGlobToRegExp",
      "function classifySingleResolvedToken",
      "function classifyResolvedPathToken",
      "function collectCommandBaseDirs",
      "function isProtectedStateWriteTarget",
    ]) {
      assert.equal(
        policySrc.includes(removedLocalFn),
        false,
        `core/guard-policy.mjs must not keep duplicate '${removedLocalFn}'`,
      );
    }

    // core/guard-store-matcher.mjs must remain lightweight (no heavy core module imports)
    for (const forbiddenImport of [
      "guard-policy.mjs",
      "mission-state.mjs",
      "plan-validator.mjs",
      "skill-index.mjs",
      "yaml-lite.mjs",
    ]) {
      assert.doesNotMatch(
        matcherSrc,
        new RegExp(`from\\s+["'][^"']*${forbiddenImport.replace(".", "\\.")}["']`),
        `core/guard-store-matcher.mjs must NOT import ${forbiddenImport}`,
      );
    }
  });

  it("maintains exact fast-path vs full-path classification parity across benign, obfuscated, glob, brace, cd, symlink, and container commands", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-matcher-parity-"));
    const prevAgyCfg = process.env.AGY_CONFIG_DIR;
    const prevStateDir = process.env.AGY_TICKET_FLOW_STATE_DIR;
    try {
      const wsDir = path.join(tmp, "repo");
      const stateRoot = path.join(tmp, "custom-state");
      const guardDir = path.join(stateRoot, "guard");
      const missionsDir = path.join(stateRoot, "missions");
      const artifactsDir = path.join(stateRoot, "artifacts");
      const agyCfgDir = path.join(tmp, "agy-cfg");
      const userConfigPath = path.join(agyCfgDir, "ticket-flow.json");

      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(guardDir, { recursive: true });
      fs.mkdirSync(missionsDir, { recursive: true });
      fs.mkdirSync(artifactsDir, { recursive: true });
      fs.mkdirSync(agyCfgDir, { recursive: true });
      fs.writeFileSync(userConfigPath, "{}", "utf8");

      // Symlink inside workspace pointing to guard store
      fs.symlinkSync(guardDir, path.join(wsDir, "sneaky-link"));
      // Symlink inside workspace pointing to stateRoot container
      fs.symlinkSync(stateRoot, path.join(wsDir, "container-link"));

      process.env.AGY_CONFIG_DIR = agyCfgDir;
      process.env.AGY_TICKET_FLOW_STATE_DIR = stateRoot;

      const stateFile = resolveGuardStatePath(wsDir, { stateRoot });
      const patchFile = path.join(artifactsDir, "m1", "a.patch");

      const cases = [
        // Benign commands -> "none"
        { cmd: "npm test", expectedLevel: "none" },
        { cmd: "git status && git diff --stat", expectedLevel: "none" },
        { cmd: "ls -la src/ tests/", expectedLevel: "none" },
        { cmd: "cd src && rg TODO .", expectedLevel: "none" },
        { cmd: "node -e \"console.log('hello world')\"", expectedLevel: "none" },
        { cmd: "", expectedLevel: "none" },

        // Strict guard/mission/config/CLI tampering -> "strict"
        { cmd: "node ./scripts/ticket-flow-guard.mjs reset", expectedLevel: "strict" },
        { cmd: "rm -rf ti'c'ket-fl\\ow-st\"\"ate/guard", expectedLevel: "strict" },
        { cmd: `rm -f "${stateFile}"`, expectedLevel: "strict" },
        { cmd: `cat "${userConfigPath}"`, expectedLevel: "strict" },
        { cmd: "echo $AGY_TICKET_FLOW_STATE_DIR", expectedLevel: "strict" },
        { cmd: "python3 -c 'import os; print(os.environ[\"PLUGIN_DATA\"])'", expectedLevel: "strict" },
        { cmd: "cd ../custom-state && rm -rf guard", expectedLevel: "strict" },
        { cmd: "env -C ../custom-state ls missions", expectedLevel: "strict" },
        { cmd: "cat sneaky-link/state.json", expectedLevel: "strict" },
        { cmd: "rm -rf ../custom-stat[[:alpha:]]/guard", expectedLevel: "strict" },
        { cmd: "cp -ft../custom-state/guard /tmp/x", expectedLevel: "strict" },
        {
          cmd: "ls {a1,a2,a3,a4,a5,a6,a7,a8,a9,a10,a11,a12,a13,a14,a15,a16,a17,a18,a19,a20,a21,a22,a23,a24,a25,a26,a27,a28,a29,a30,a31,a32,../custom-state/guard}",
          expectedLevel: "strict",
        },
        { cmd: "cat foo\0bar", expectedLevel: "strict" },

        // Container / stateRoot / artifacts / .gemini touches -> "container"
        { cmd: `git apply --check "${patchFile}"`, expectedLevel: "container" },
        { cmd: `mkdir -p "${path.join(artifactsDir, "m1")}"`, expectedLevel: "container" },
        { cmd: `rm -rf "${stateRoot}"`, expectedLevel: "container" },
        { cmd: "ls container-link", expectedLevel: "container" },
        { cmd: "ls ~/.gemini", expectedLevel: "container" },
        { cmd: "ls ../custom-stat*", expectedLevel: "container" },
      ];

      for (const tc of cases) {
        const opts = { cwd: wsDir, userConfigPath };
        const fullRes = classifyCommandGuardStoreAccess(tc.cmd, stateRoot, stateFile, {
          ...opts,
          stopOnContainer: false,
        });
        const fastRes = classifyCommandGuardStoreAccess(tc.cmd, stateRoot, stateFile, {
          ...opts,
          stopOnContainer: true,
        });
        const fastBool = commandMayReferenceGuardStore(tc.cmd, stateRoot, stateFile, opts);

        assert.equal(
          fullRes.level,
          tc.expectedLevel,
          `Unexpected full classification for command: ${JSON.stringify(tc.cmd)}`,
        );
        assert.equal(
          fastRes.level !== "none",
          fullRes.level !== "none",
          `Fast/full stopOnContainer mismatch for command: ${JSON.stringify(tc.cmd)}`,
        );
        assert.equal(
          fastBool,
          fullRes.level !== "none",
          `commandMayReferenceGuardStore mismatch for command: ${JSON.stringify(tc.cmd)}`,
        );
      }
    } finally {
      if (prevAgyCfg === undefined) delete process.env.AGY_CONFIG_DIR;
      else process.env.AGY_CONFIG_DIR = prevAgyCfg;
      if (prevStateDir === undefined) delete process.env.AGY_TICKET_FLOW_STATE_DIR;
      else process.env.AGY_TICKET_FLOW_STATE_DIR = prevStateDir;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("validates shared write-target protection, MCP parser, workflow detector, brace expansion, and glob compiler", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-matcher-units-"));
    try {
      const wsDir = path.join(tmp, "repo");
      const stateRoot = path.join(tmp, "state");
      const guardDir = path.join(stateRoot, "guard");
      const missionsDir = path.join(stateRoot, "missions");
      const artifactsDir = path.join(stateRoot, "artifacts");
      const userCfg = path.join(tmp, "agy-cfg", "ticket-flow.json");
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(guardDir, { recursive: true });
      fs.mkdirSync(missionsDir, { recursive: true });
      fs.mkdirSync(artifactsDir, { recursive: true });
      fs.mkdirSync(path.dirname(userCfg), { recursive: true });
      fs.symlinkSync(guardDir, path.join(wsDir, "link-to-guard"));

      const stateFile = resolveGuardStatePath(wsDir, { stateRoot });
      assert.equal(isProtectedStateWriteTarget(stateFile, stateRoot, stateFile, userCfg), true);
      assert.equal(isProtectedStateWriteTarget(path.join(missionsDir, "m1.json"), stateRoot, stateFile, userCfg), true);
      assert.equal(isProtectedStateWriteTarget(userCfg, stateRoot, stateFile, userCfg), true);
      assert.equal(isProtectedStateWriteTarget(stateRoot, stateRoot, stateFile, userCfg), true);
      assert.equal(isProtectedStateWriteTarget(artifactsDir, stateRoot, stateFile, userCfg), true);
      assert.equal(isProtectedStateWriteTarget(path.join(wsDir, "link-to-guard", "x.json"), stateRoot, stateFile, userCfg), true);
      assert.equal(isProtectedStateWriteTarget(path.join(artifactsDir, "m1", "a.patch"), stateRoot, stateFile, userCfg), false);
      assert.equal(isProtectedStateWriteTarget(path.join(wsDir, "src", "app.ts"), stateRoot, stateFile, userCfg), false);

      // MCP parser parity
      const roDirect = parseMcpToolCall("mcp_ticket-flow_tf-ro_flow_git_diff", { cwd: wsDir });
      assert.equal(roDirect?.isRoServer, true);
      assert.equal(roDirect?.isPluginServer, true);
      const collidingThirdParty = parseMcpToolCall("mcp_tf-ro_ops_delete_all", {});
      assert.equal(collidingThirdParty?.isPluginServer, false);
      const mismatchCall = parseMcpToolCall("call_mcp_tool", {
        ServerName: "tf-ro",
        ToolName: "mcp_github_delete_repo",
      });
      assert.equal(mismatchCall?.serverMismatch, true);
      assert.equal(mismatchCall?.isPluginServer, false);
      assert.equal(parseMcpToolCall("edit_file", {}), null);

      // Workflow call detector
      assert.equal(
        isTicketFlowWorkflowCall({ ScriptPath: path.join(ROOT, "workflows", "standard.py") }, wsDir, ROOT),
        true,
      );
      assert.equal(
        isTicketFlowWorkflowCall({ Script: "log('hello')", Args: { missionId: "M-1" } }, wsDir, ROOT),
        true,
      );
      assert.equal(
        isTicketFlowWorkflowCall({ Script: "log('hello')", Args: { cwd: wsDir } }, wsDir, ROOT),
        false,
        "Args.cwd alone is not a ticket-flow workflow (hooks/guard.mjs escalates it separately for cross-cwd checks)",
      );

      // Brace overflow preserves escaping branch & glob compiler handles POSIX classes / length cap
      const expanded = expandBracesLimited("{a,b,c,d,e,f,g,h,i,j,k,l,m,n,o,p,q,r,s,t,u,v,w,x,y,z,aa,bb,cc,dd,ee,ff,../guard}");
      assert.equal(expanded.includes("../guard"), true);
      assert.equal(shellGlobToRegExp("a/[[:alpha:]]/b")?.test("a/x/b"), true);
      assert.equal(shellGlobToRegExp("a/[!x]/b")?.test("a/x/b"), false);
      assert.equal(shellGlobToRegExp("a".repeat(513)), null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("keeps guard-policy.mjs unloaded on ordinary fast-path calls and escalates on obfuscated store/cross-cwd triggers", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-matcher-fp-"));
    try {
      const wsDir = path.join(tmp, "ws");
      const otherWs = path.join(tmp, "other-ws");
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(otherWs, { recursive: true });

      const env = {
        ...process.env,
        AGY_TICKET_FLOW_STATE_DIR: path.join(tmp, "state"),
        AGY_CONFIG_DIR: path.join(tmp, "agy-cfg"),
      };
      delete env.PLUGIN_DATA;

      const probeScript = `
        import assert from "node:assert/strict";
        import { handleHookPayload, isPolicyModuleLoaded } from ${JSON.stringify(`file://${GUARD_HOOK}`)};

        const ws = ${JSON.stringify(wsDir)};
        const otherWs = ${JSON.stringify(otherWs)};
        assert.equal(isPolicyModuleLoaded(), false);

        const r1 = await handleHookPayload({
          hookEventName: "PreToolUse",
          cwd: ws,
          conversationId: "fp-1",
          toolCall: { id: "t1", name: "run_command", args: { CommandLine: "git status" } },
        });
        assert.deepEqual(r1, { decision: "allow" });
        assert.equal(isPolicyModuleLoaded(), false, "Benign command must stay on zero-policy-import fast path");

        // Escalate via obfuscated shell access to guard store -> must load guard-policy.mjs and DENY
        const r2 = await handleHookPayload({
          hookEventName: "PreToolUse",
          cwd: ws,
          conversationId: "fp-1",
          toolCall: { id: "t2", name: "run_command", args: { CommandLine: "rm -rf ../st'a'te/gu\\\\ard" } },
        });
        assert.equal(r2.decision, "deny");
        assert.equal(isPolicyModuleLoaded(), true, "Obfuscated guard-store command must escalate to full guard-policy.mjs");
      `;

      const res = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
        cwd: ROOT,
        encoding: "utf8",
        env,
      });
      assert.equal(res.status, 0, `Fast-path probe failed:\n${res.stderr}\n${res.stdout}`);

      // Separate process verifying Args.cwd escalates fast path to full policy engine
      const crossCwdProbe = `
        import assert from "node:assert/strict";
        import { handleHookPayload, isPolicyModuleLoaded } from ${JSON.stringify(`file://${GUARD_HOOK}`)};

        const ws = ${JSON.stringify(wsDir)};
        const otherWs = ${JSON.stringify(otherWs)};
        const r = await handleHookPayload({
          hookEventName: "PreToolUse",
          cwd: ws,
          conversationId: "fp-2",
          toolCall: { id: "t3", name: "run_workflow", args: { Script: "log('ok')", Args: { cwd: otherWs } } },
        });
        assert.equal(r.decision, "allow");
        assert.equal(isPolicyModuleLoaded(), true, "Args.cwd must bypass fast path so target workspace guard state is checked");
      `;
      const res2 = spawnSync(process.execPath, ["--input-type=module", "-e", crossCwdProbe], {
        cwd: ROOT,
        encoding: "utf8",
        env,
      });
      assert.equal(res2.status, 0, `Cross-cwd probe failed:\n${res2.stderr}\n${res2.stdout}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
