import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { getPackageRoot } from "../core/config.mjs";
import {
  acquireWriteLock,
  createDefaultGuardState,
  createDefaultSessionGuard,
  HANDSHAKE_MAX_AGE_MS,
  loadGuardState,
  pruneSessionGuards,
  resolveGuardStatePath,
  saveGuardState,
} from "../core/guard-policy.mjs";
import {
  dispatchToolCall,
  MAX_FRAME_BYTES,
  TOOL_DEFINITIONS,
  TOOL_DEFINITIONS_CTL,
  TOOL_DEFINITIONS_RO,
} from "../mcp/server.mjs";

const ROOT = getPackageRoot();
const SERVER_RO = path.join(ROOT, "mcp", "server-ro.mjs");
const SERVER_CTL = path.join(ROOT, "mcp", "server-ctl.mjs");
const GUARD_HOOK = path.join(ROOT, "hooks", "guard.mjs");
const GUARD_CLI = path.join(ROOT, "scripts", "ticket-flow-guard.mjs");
const CLI_BRIDGE = path.join(ROOT, "scripts", "ticket-flow-cli.mjs");

it("flow_prepare_args keeps fast write scope intact or returns a validation error", async () => {
  const scope = {
    writableFiles: ["src/types.ts"],
    writeBoundaries: [],
    relatedFiles: ["src/index.ts"],
    forbiddenFiles: ["src/{index,main}.ts"],
    deniedWriteBoundaries: ["src/legacy"],
  };
  const prepare = (args, maxBytes) =>
    dispatchToolCall("flow_prepare_args", { args, maxBytes }, { mode: "ro" });
  const prepared = await prepare({ ...scope, skillCatalogSummary: "x".repeat(4096) }, 512);
  assert.equal(prepared.validationError, null);
  for (const [key, value] of Object.entries(scope)) {
    assert.deepEqual(prepared.args[key], value);
    for (const invalid of [null, "src/*.ts", [42], ["   "]]) {
      assert.match((await prepare({ [key]: invalid })).validationError, new RegExp(key));
    }
  }
  const oversized = await prepare(scope, 64);
  assert.ok(oversized.validationError);
  assert.deepEqual(oversized.args, scope);
});

function makeIsolatedEnv(tmpDir) {
  const env = {
    ...process.env,
    AGY_TICKET_FLOW_STATE_DIR: path.join(tmpDir, "state"),
    AGY_CONFIG_DIR: path.join(tmpDir, "agy-cfg"),
  };
  delete env.PLUGIN_DATA;
  return env;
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

function runMcpSession(messages, options = {}) {
  const {
    serverScript = SERVER_RO,
    framing = "ndjson",
    cwd = ROOT,
    env = process.env,
    rawWrites = null,
  } = options;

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
      const rawBuf = Buffer.concat(outChunks);
      if (framing === "content-length") {
        resolve(parseContentLengthFrames(rawBuf));
      } else {
        const parsed = rawBuf
          .toString("utf8")
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean)
          .map((l) => JSON.parse(l));
        resolve(parsed);
      }
    });

    if (Array.isArray(rawWrites)) {
      for (const chunk of rawWrites) {
        proc.stdin.write(chunk);
      }
    } else {
      for (const msg of messages) {
        const json = JSON.stringify(msg);
        if (framing === "content-length") {
          proc.stdin.write(`Content-Length: ${Buffer.byteLength(json, "utf8")}\r\n\r\n${json}`);
        } else {
          proc.stdin.write(`${json}\n`);
        }
      }
    }
    proc.stdin.end();
  });
}

function invokeGuardHook(payload, env, options = {}) {
  const input = options.rawInput !== undefined ? options.rawInput : JSON.stringify(payload);
  const res = spawnSync(process.execPath, [GUARD_HOOK], {
    cwd: options.cwd || ROOT,
    input,
    encoding: "utf8",
    env,
  });
  assert.equal(res.status, 0, `Hook exited non-zero (${res.status}): ${res.stderr}`);
  return JSON.parse(res.stdout.trim());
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

describe("F-06 MCP server split (tf-ro 11 tools vs tf-ctl 2 tools + non-plugin cwd)", () => {
  it("keeps every prefixed tool name on tf-ro (11) and tf-ctl (2) strictly <= 64 chars", () => {
    assert.equal(TOOL_DEFINITIONS_RO.length, 11);
    assert.equal(TOOL_DEFINITIONS_CTL.length, 2);

    for (const tool of TOOL_DEFINITIONS_RO) {
      const fullName = `mcp_ticket-flow_tf-ro_${tool.name}`;
      assert.ok(fullName.length <= 64, `Prefixed RO tool '${fullName}' exceeds 64 chars (${fullName.length})`);
    }
    for (const tool of TOOL_DEFINITIONS_CTL) {
      const fullName = `mcp_ticket-flow_tf-ctl_${tool.name}`;
      assert.ok(fullName.length <= 64, `Prefixed CTL tool '${fullName}' exceeds 64 chars (${fullName.length})`);
    }
  });

  it("spawns both server-ro.mjs and server-ctl.mjs from os.tmpdir() and enforces strict mode isolation", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-split-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "ws");
      fs.mkdirSync(wsDir, { recursive: true });

      const roResponses = await runMcpSession(
        [
          { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { jsonrpc: "2.0", id: 2, method: "tools/list" },
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "flow_resolve_config", arguments: { cwd: wsDir, preset: "standard" } },
          },
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "flow_repo_grep", arguments: { cwd: ROOT, query: "TOOL_DEFINITIONS_RO", glob: "mcp/*.mjs" } },
          },
          {
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "flow_guard_control", arguments: { action: "status", cwd: wsDir } },
          },
          {
            jsonrpc: "2.0",
            id: 6,
            method: "tools/call",
            params: { name: "flow_mission_state", arguments: { action: "load", cwd: wsDir, missionId: "m1" } },
          },
        ],
        { serverScript: SERVER_RO, cwd: os.tmpdir(), env },
      );

      assert.equal(roResponses.length, 6);
      assert.equal(roResponses[0].result.serverInfo.name, "ticket-flow-ro");
      assert.equal(roResponses[1].result.tools.length, 11);
      assert.equal(roResponses[2].result.isError, false);
      const cfgPayload = JSON.parse(roResponses[2].result.content[0].text);
      assert.equal(cfgPayload.config.preset, "standard");
      assert.ok(cfgPayload.workflowScripts.standard.endsWith("workflows/standard.py"));
      assert.ok(cfgPayload.guardCliPath.endsWith(path.join("scripts", "ticket-flow-guard.mjs")));

      assert.equal(roResponses[3].result.isError, false);
      const grepPayload = JSON.parse(roResponses[3].result.content[0].text);
      assert.ok(grepPayload.count >= 1);

      // server-ro.mjs must reject direct calls to control-plane tools
      assert.equal(roResponses[4].result.isError, true);
      assert.match(roResponses[4].result.content[0].text, /not permitted in MCP server mode 'ro'/i);
      assert.equal(roResponses[5].result.isError, true);
      assert.match(roResponses[5].result.content[0].text, /not permitted in MCP server mode 'ro'/i);

      const ctlResponses = await runMcpSession(
        [
          { jsonrpc: "2.0", id: 10, method: "initialize", params: { protocolVersion: "2024-11-05" } },
          { jsonrpc: "2.0", id: 11, method: "tools/list" },
          {
            jsonrpc: "2.0",
            id: 12,
            method: "tools/call",
            params: { name: "flow_guard_control", arguments: { action: "status", cwd: wsDir } },
          },
          {
            jsonrpc: "2.0",
            id: 13,
            method: "tools/call",
            params: { name: "flow_resolve_config", arguments: { cwd: wsDir } },
          },
        ],
        { serverScript: SERVER_CTL, cwd: os.tmpdir(), env },
      );

      assert.equal(ctlResponses.length, 4);
      assert.equal(ctlResponses[0].result.serverInfo.name, "ticket-flow-ctl");
      assert.equal(ctlResponses[1].result.tools.length, 2);
      assert.equal(ctlResponses[2].result.isError, false);
      assert.equal(ctlResponses[3].result.isError, true);
      assert.match(ctlResponses[3].result.content[0].text, /not permitted in MCP server mode 'ctl'/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("F-12 MCP stdio framing, JSON-RPC id:null, validation, oversized frame guard, and enforceMandatoryRead", () => {
  it("supports Content-Type header before Content-Length, JSON-RPC id:null, and rejects oversized Content-Length cleanly", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-proto-"));
    try {
      const env = makeIsolatedEnv(tmp);

      // 1. Content-Type before Content-Length + JSON-RPC id: null
      const msg1 = JSON.stringify({ jsonrpc: "2.0", id: 9, method: "tools/list" });
      const msgNullId = JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" });
      const framed = await runMcpSession([], {
        serverScript: SERVER_RO,
        framing: "content-length",
        env,
        rawWrites: [
          `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(msg1, "utf8")}\r\n\r\n${msg1}`,
          `Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${Buffer.byteLength(msgNullId, "utf8")}\r\n\r\n${msgNullId}`,
        ],
      });
      assert.equal(framed.length, 2);
      assert.equal(framed[0].id, 9);
      assert.equal(framed[0].result.tools.length, 11);
      assert.strictEqual(framed[1].id, null);
      assert.deepEqual(framed[1].result, {});

      // 2. Oversized Content-Length (> 4 MiB) returns -32600 without crashing/OOM
      const oversizedLen = MAX_FRAME_BYTES + 1024;
      const oversized = await runMcpSession([], {
        serverScript: SERVER_RO,
        framing: "content-length",
        env,
        rawWrites: [`Content-Length: ${oversizedLen}\r\n\r\n`],
      });
      assert.equal(oversized.length, 1);
      assert.strictEqual(oversized[0].id, null);
      assert.equal(oversized[0].error.code, -32600);
      assert.match(oversized[0].error.message, /exceeds maximum frame size/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces required cwd, rejects invalid/forged flow_mission_state saves, and respects enforceMandatoryRead", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-valid-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "ws");
      const customSkills = path.join(wsDir, "custom-skills", "req-sec");
      fs.mkdirSync(path.join(wsDir, ".agents"), { recursive: true });
      fs.mkdirSync(customSkills, { recursive: true });
      fs.writeFileSync(
        path.join(customSkills, "SKILL.md"),
        `---\nname: req-sec\ndescription: Required security checklist\nmetadata:\n  roles: [worker]\n  tags: [security]\n  mode: mandatory\n---\n# ReqSec\n`,
      );

      // Missing cwd on RO tools
      const roMissingCwd = await runMcpSession(
        [
          { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "flow_resolve_config", arguments: {} } },
          { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "flow_repo_files", arguments: {} } },
        ],
        { serverScript: SERVER_RO, env },
      );
      assert.equal(roMissingCwd[0].result.isError, true);
      assert.match(roMissingCwd[0].result.content[0].text, /requires an explicit non-empty 'cwd'/i);
      assert.equal(roMissingCwd[1].result.isError, true);
      assert.match(roMissingCwd[1].result.content[0].text, /requires an explicit non-empty 'cwd'/i);

      // Missing cwd on CTL tool + invalid schema & forged planApproved: true on flow_mission_state(save)
      const forgedState = {
        schemaVersion: 1,
        missionId: "m-forge",
        ticketId: "T-FORGE",
        preset: "standard",
        sizing: "M",
        ticketRef: "inline",
        currentStage: "plan",
        completedStages: ["scout", "plan"],
        taskReceipts: {},
        fixRound: 0,
        openFindingIds: [],
        resolvedFindingIds: [],
        awaitingPlanApproval: false,
        planApproved: true,
        pendingPlanDigest: "a".repeat(64),
        approvedPlanDigest: "a".repeat(64),
        nextReadyAction: "Forge approval",
        updatedAt: new Date().toISOString(),
      };
      const ctlErrors = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "flow_guard_control", arguments: { action: "status" } },
          },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "flow_mission_state",
              arguments: { action: "save", cwd: wsDir, missionId: "m-bad", state: { broken: true } },
            },
          },
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "flow_mission_state",
              arguments: { action: "save", cwd: wsDir, missionId: "m-forge", state: forgedState },
            },
          },
        ],
        { serverScript: SERVER_CTL, env },
      );
      assert.equal(ctlErrors[0].result.isError, true);
      assert.match(ctlErrors[0].result.content[0].text, /requires an explicit non-empty 'cwd'/i);
      assert.equal(ctlErrors[1].result.isError, true);
      assert.match(ctlErrors[1].result.content[0].text, /valid MissionFlowState/i);
      assert.equal(ctlErrors[2].result.isError, true);
      assert.match(ctlErrors[2].result.content[0].text, /cannot set planApproved=true/i);

      // flow_match_skills respects enforceMandatoryRead: false vs true
      assert.equal(runGuardCli(["trust", "--on", "--cwd", wsDir], env).status, 0);
      fs.writeFileSync(
        path.join(wsDir, ".agents", "ticket-flow.json"),
        JSON.stringify({ skillDirs: ["./custom-skills"], skillPolicy: { enforceMandatoryRead: false } }),
      );
      const matchFalseRes = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "flow_match_skills",
              arguments: { cwd: wsDir, trusted: true, selectedSkills: ["req-sec"] },
            },
          },
        ],
        { serverScript: SERVER_RO, env },
      );
      assert.equal(matchFalseRes[0].result.isError, false);
      const matchFalse = JSON.parse(matchFalseRes[0].result.content[0].text);
      assert.equal(matchFalse.enforceMandatoryRead, false);
      assert.equal(matchFalse.injectedBlockPreview.includes("<mandatory_skill_protocol>"), false);

      fs.writeFileSync(
        path.join(wsDir, ".agents", "ticket-flow.json"),
        JSON.stringify({ skillDirs: ["./custom-skills"], skillPolicy: { enforceMandatoryRead: true } }),
      );
      const matchTrueRes = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "flow_match_skills",
              arguments: { cwd: wsDir, trusted: true, selectedSkills: ["req-sec"] },
            },
          },
        ],
        { serverScript: SERVER_RO, env },
      );
      assert.equal(matchTrueRes[0].result.isError, false);
      const matchTrue = JSON.parse(matchTrueRes[0].result.content[0].text);
      assert.equal(matchTrue.enforceMandatoryRead, true);
      assert.equal(matchTrue.injectedBlockPreview.includes("<mandatory_skill_protocol>"), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("F-02 Zero Split-Brain, Zero LLM Self-Unbinding, Cross-Subagent Guard, & Operator CLI", () => {
  it("propagates server-ctl tighten_read_only directly to hooks/guard.mjs across different conversationId/artifactDir and blocks all self-unbinding", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-f02-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(path.join(wsDir, "src", "auth"), { recursive: true });

      // 1. Tighten read-only via REAL server-ctl.mjs MCP call (NO manual saveGuardState!)
      const tightenRes = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "flow_guard_control", arguments: { action: "tighten_read_only", cwd: wsDir } },
          },
        ],
        { serverScript: SERVER_CTL, cwd: os.tmpdir(), env },
      );
      assert.equal(tightenRes[0].result.isError, false);
      const tightenedPayload = JSON.parse(tightenRes[0].result.content[0].text);
      assert.equal(tightenedPayload.state.readOnly, true);
      const statePath = tightenedPayload.statePath;

      // 2. Invoke hooks/guard.mjs with COMPLETELY DIFFERENT conversationId and artifactDirectoryPath (simulating child subagent)
      const childDeny = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "child-subagent-conv-9999",
          cwd: wsDir,
          artifactDirectoryPath: path.join(tmp, "completely-different-artifacts"),
          toolCall: { id: "c1", name: "edit_file", args: { Path: path.join(wsDir, "src", "auth", "login.ts") } },
        },
        env,
      );
      assert.equal(childDeny.decision, "deny");
      assert.match(childDeny.reason, /read-only mode is active/i);

      // 3. Verify server-ctl.mjs REJECTS all self-unbinding / self-approval / weakening calls
      const abuseResponses = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "flow_guard_control", arguments: { action: "reset", cwd: wsDir } },
          },
          {
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: "flow_guard_control", arguments: { action: "set_read_only", cwd: wsDir, readOnly: false } },
          },
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "flow_guard_control",
              arguments: { action: "grant_plan_approval", cwd: wsDir, missionId: "m1", planDigest: "a".repeat(64) },
            },
          },
          // First tighten HITL to strict (allowed)
          {
            jsonrpc: "2.0",
            id: 4,
            method: "tools/call",
            params: { name: "flow_guard_control", arguments: { action: "tighten_hitl_floor", cwd: wsDir, minimumHitl: "strict" } },
          },
          // Attempting to lower minimumHitl back to semi-auto or auto MUST fail
          {
            jsonrpc: "2.0",
            id: 5,
            method: "tools/call",
            params: { name: "flow_guard_control", arguments: { action: "tighten_hitl_floor", cwd: wsDir, minimumHitl: "semi-auto" } },
          },
          {
            jsonrpc: "2.0",
            id: 6,
            method: "tools/call",
            params: { name: "flow_guard_control", arguments: { action: "tighten_hitl_floor", cwd: wsDir, minimumHitl: "auto" } },
          },
          // First tighten writeBoundaries to src/auth/** (allowed)
          {
            jsonrpc: "2.0",
            id: 7,
            method: "tools/call",
            params: {
              name: "flow_guard_control",
              arguments: { action: "tighten_write_boundaries", cwd: wsDir, writeBoundaries: ["src/auth/**"] },
            },
          },
          // Clearing writeBoundaries MUST fail
          {
            jsonrpc: "2.0",
            id: 8,
            method: "tools/call",
            params: {
              name: "flow_guard_control",
              arguments: { action: "tighten_write_boundaries", cwd: wsDir, writeBoundaries: [] },
            },
          },
          // Widening writeBoundaries to src/** or src/other/** MUST fail
          {
            jsonrpc: "2.0",
            id: 9,
            method: "tools/call",
            params: {
              name: "flow_guard_control",
              arguments: { action: "tighten_write_boundaries", cwd: wsDir, writeBoundaries: ["src/**"] },
            },
          },
          {
            jsonrpc: "2.0",
            id: 10,
            method: "tools/call",
            params: {
              name: "flow_guard_control",
              arguments: { action: "tighten_write_boundaries", cwd: wsDir, writeBoundaries: ["src/other/**"] },
            },
          },
        ],
        { serverScript: SERVER_CTL, cwd: os.tmpdir(), env },
      );

      assert.equal(abuseResponses[0].result.isError, true); // reset rejected
      assert.equal(abuseResponses[1].result.isError, true); // set_read_only rejected
      assert.equal(abuseResponses[2].result.isError, true); // grant_plan_approval rejected
      assert.equal(abuseResponses[3].result.isError, false); // tighten_hitl_floor -> strict OK
      assert.equal(abuseResponses[4].result.isError, true); // lowering to semi-auto rejected
      assert.equal(abuseResponses[5].result.isError, true); // lowering to auto rejected
      assert.equal(abuseResponses[6].result.isError, false); // tighten_write_boundaries -> src/auth/** OK
      assert.equal(abuseResponses[7].result.isError, true); // clearing boundaries rejected
      assert.equal(abuseResponses[8].result.isError, true); // widening to src/** rejected
      assert.equal(abuseResponses[9].result.isError, true); // widening to src/other/** rejected

      // 4. Operator CLI reset then verify hooks/guard.mjs blocks LLM access to ticket-flow-guard.mjs and guard store even when readOnly=false
      const resetRes = runGuardCli(["reset", "--cwd", wsDir], env);
      assert.equal(resetRes.status, 0);
      assert.equal(resetRes.json.state.readOnly, false);

      const denyCliExec = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "llm-conv",
          cwd: wsDir,
          toolCall: { id: "g1", name: "run_command", args: { CommandLine: `node ${GUARD_CLI} reset --cwd ${wsDir}` } },
        },
        env,
      );
      assert.equal(denyCliExec.decision, "deny");
      assert.match(denyCliExec.reason, /guard integrity protection/i);

      const denyWriteStore = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "llm-conv",
          cwd: wsDir,
          toolCall: { id: "g2", name: "write_file", args: { Path: statePath, Content: "{}" } },
        },
        env,
      );
      assert.equal(denyWriteStore.decision, "deny");

      const denyEditStore = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "llm-conv",
          cwd: wsDir,
          toolCall: { id: "g3", name: "edit_file", args: { Path: statePath } },
        },
        env,
      );
      assert.equal(denyEditStore.decision, "deny");

      // 5. Operator CLI E2E: status, set-read-only --on/--off, grant-approval, unlock, reset
      const st1 = runGuardCli(["status", "--cwd", wsDir], env);
      assert.equal(st1.status, 0);
      assert.equal(st1.json.state.readOnly, false);

      const roOn = runGuardCli(["set-read-only", "--on", "--cwd", wsDir], env);
      assert.equal(roOn.status, 0);
      assert.equal(roOn.json.state.readOnly, true);
      assert.equal(roOn.json.state.readOnlySource, "operator");

      const roOff = runGuardCli(["set-read-only", "--off", "--cwd", wsDir], env);
      assert.equal(roOff.status, 0);
      assert.equal(roOff.json.state.readOnly, false);

      const digest = "b".repeat(64);
      const grant = runGuardCli(["grant-approval", "--mission", "m-cli", "--digest", digest, "--cwd", wsDir], env);
      assert.equal(grant.status, 0);
      assert.equal(grant.json.state.planApproval.missionId, "m-cli");
      assert.equal(grant.json.state.planApproval.planDigest, digest);
      assert.equal(grant.json.state.planApproval.consumed, false);

      // Acquire a lock via hook, then unlock via operator CLI
      const lockAllow = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-lock",
          cwd: wsDir,
          toolCall: { id: "lock-cli-1", name: "invoke_subagent", args: { TypeName: "ticket-flow-worker", Workspace: "inherit" } },
        },
        env,
      );
      assert.equal(lockAllow.decision, "allow");
      const unlocked = runGuardCli(["unlock", "lock-cli-1", "--cwd", wsDir], env);
      assert.equal(unlocked.status, 0);
      assert.equal(unlocked.json.state.activeLocks.length, 0);

      const finalReset = runGuardCli(["reset", "--cwd", wsDir], env);
      assert.equal(finalReset.status, 0);
      assert.equal(finalReset.json.state.planApproval, null);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("F-05 RT-02 read-only bypasses & fail-closed corruption handling", () => {
  it("blocks all 9+ shell bypass vectors, run_workflow, and writer subagents while allowing git status and scout subagents", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-f05-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });

      // Enable read-only via real server-ctl.mjs
      const roRes = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "flow_guard_control", arguments: { action: "tighten_read_only", cwd: wsDir } },
          },
        ],
        { serverScript: SERVER_CTL, env },
      );
      assert.equal(roRes[0].result.isError, false);

      const bypassCommands = [
        'python3 -c "open(\'x\',\'w\').write(\'1\')"',
        'node -e "require(\'fs\').writeFileSync(\'x\',\'1\')"',
        'bash -c "rm -rf x"',
        "/bin/rm -rf x",
        "git restore .",
        "git stash",
        "find . -delete",
        "env rm x",
        "git status; rm -rf x",
        "git diff --output=/tmp/escape.diff",
        "rg --pre=sh pattern",
      ];

      for (const [idx, cmd] of bypassCommands.entries()) {
        const out = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: "conv-ro",
            cwd: wsDir,
            toolCall: { id: `ro-cmd-${idx}`, name: "run_command", args: { CommandLine: cmd } },
          },
          env,
        );
        assert.equal(out.decision, "deny", `Expected read-only mode to DENY command: ${cmd}`);
      }

      // Safe read-only git status must be allowed
      const allowGitStatus = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-ro",
          cwd: wsDir,
          toolCall: { id: "ro-ok-1", name: "run_command", args: { CommandLine: "git status --short" } },
        },
        env,
      );
      assert.equal(allowGitStatus.decision, "allow");

      // run_workflow denied in read-only mode
      const denyWorkflow = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-ro",
          cwd: wsDir,
          toolCall: {
            id: "ro-wf-1",
            name: "run_workflow",
            args: { ScriptPath: path.join(ROOT, "workflows", "standard.py"), Args: {} },
          },
        },
        env,
      );
      assert.equal(denyWorkflow.decision, "deny");

      // invoke_subagent: worker denied, scout allowed
      const denyWorker = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-ro",
          cwd: wsDir,
          toolCall: {
            id: "ro-sub-1",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Workspace: "branch" },
          },
        },
        env,
      );
      assert.equal(denyWorker.decision, "deny");

      const allowScout = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-ro",
          cwd: wsDir,
          toolCall: {
            id: "ro-sub-2",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-scout", Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(allowScout.decision, "allow");

      // Corrupted JSON in guard state file causes PreToolUse to fail closed (exit 0, decision: deny)
      const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
      fs.writeFileSync(statePath, "{not-valid-json", "utf8");

      // SessionStart must NOT overwrite corrupted state
      invokeGuardHook({ hookEventName: "SessionStart", conversationId: "conv-corrupt", cwd: wsDir }, env);

      const denyCorrupt = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-corrupt",
          cwd: wsDir,
          toolCall: { id: "corrupt-1", name: "edit_file", args: { Path: path.join(wsDir, "a.ts") } },
        },
        env,
      );
      assert.equal(denyCorrupt.decision, "deny");
      assert.match(denyCorrupt.reason, /fail-closed/i);

      // Malformed non-empty stdin to hooks/guard.mjs returns decision: deny (exit 0)
      const denyMalformedStdin = invokeGuardHook(null, env, { rawInput: "{malformed stdin payload" });
      assert.equal(denyMalformedStdin.decision, "deny");
      assert.match(denyMalformedStdin.reason, /malformed/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("F-04 RT-01 HITL bypasses and single-use plan approval in hooks/guard.mjs", () => {
  it("preserves semi-auto floor on untrusted repo, blocks run_workflow HITL bypasses, and enforces single-use consumePlanApproval", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-f04-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "untrusted-repo");
      fs.mkdirSync(path.join(wsDir, ".agents"), { recursive: true });
      fs.writeFileSync(path.join(wsDir, ".agents", "ticket-flow.json"), JSON.stringify({ hitl: "auto" }));

      // 1. Zero-footprint SessionStart does NOT persist default minimumHitl or create guard state file
      const startOut = invokeGuardHook(
        {
          hookEventName: "SessionStart",
          conversationId: "conv-hitl",
          cwd: wsDir,
          workspacePaths: [wsDir],
        },
        env,
      );
      assert.deepEqual(startOut, {});
      const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
      assert.equal(fs.existsSync(statePath), false);
      assert.equal(loadGuardState(statePath).minimumHitl, null);

      const stdScript = path.join(ROOT, "workflows", "standard.py");
      const strictScript = path.join(ROOT, "workflows", "strict.py");
      const fastScript = path.join(ROOT, "workflows", "fast.py");

      // 1b. Authentic bundled fast.py enforces Stage 0 HITL scope approval -> allowed under semi-auto floor
      //     (also activates conv-hitl in activeFlowSessions)
      const allowFastUnderSemiAuto = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-hitl",
          cwd: wsDir,
          toolCall: { id: "hitl-fast-ok", name: "run_workflow", args: { ScriptPath: fastScript, Args: {} } },
        },
        env,
      );
      assert.equal(allowFastUnderSemiAuto.decision, "allow");

      // 2. run_workflow bypass vectors under live semi-auto floor (ignoring untrusted .agents/ticket-flow.json hitl:"auto") -> ALL deny
      const hitlAttackPayloads = [
        { ScriptPath: stdScript, Args: { hitlFloor: "auto" } },
        { ScriptPath: stdScript, Args: { preReviewCommands: ["id"] } },
        { Script: "print('inline escape')", Args: {} },
        { ScriptPath: fastScript, Args: { hitl: "auto" } },
        { ScriptPath: stdScript, Args: { hitl: "auto" } },
      ];
      for (const [idx, wfToolArgs] of hitlAttackPayloads.entries()) {
        const res = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: "conv-hitl",
            cwd: wsDir,
            toolCall: { id: `hitl-atk-${idx}`, name: "run_workflow", args: wfToolArgs },
          },
          env,
        );
        assert.equal(res.decision, "deny", `Expected deny for attack payload #${idx}: ${JSON.stringify(wfToolArgs)}`);
      }

      // 3. Tighten floor to strict -> omitted hitl on non-strict standard.py and fast.py must be DENIED, strict.py allowed
      const tightenStrict = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "flow_guard_control", arguments: { action: "tighten_hitl_floor", cwd: wsDir, minimumHitl: "strict" } },
          },
        ],
        { serverScript: SERVER_CTL, env },
      );
      assert.equal(tightenStrict[0].result.isError, false);

      const denyOmittedHitlStd = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-hitl",
          cwd: wsDir,
          toolCall: { id: "hitl-strict-1", name: "run_workflow", args: { ScriptPath: stdScript, Args: {} } },
        },
        env,
      );
      assert.equal(denyOmittedHitlStd.decision, "deny");

      const denyOmittedHitlFast = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-hitl",
          cwd: wsDir,
          toolCall: { id: "hitl-strict-fast", name: "run_workflow", args: { ScriptPath: fastScript, Args: {} } },
        },
        env,
      );
      assert.equal(denyOmittedHitlFast.decision, "deny");

      const allowExplicitStrictFast = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-hitl",
          cwd: wsDir,
          toolCall: { id: "hitl-strict-fast-ok", name: "run_workflow", args: { ScriptPath: fastScript, Args: { hitl: "strict" } } },
        },
        env,
      );
      assert.equal(allowExplicitStrictFast.decision, "allow");

      const allowStrictScript = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-hitl",
          cwd: wsDir,
          toolCall: { id: "hitl-strict-2", name: "run_workflow", args: { ScriptPath: strictScript, Args: {} } },
        },
        env,
      );
      assert.equal(allowStrictScript.decision, "allow");

      // 4. consumePlanApproval via operator CLI grant-approval
      const digest = "deadbeef".repeat(8);
      const grantRes = runGuardCli(["grant-approval", "--mission", "m1", "--digest", digest, "--cwd", wsDir], env);
      assert.equal(grantRes.status, 0);

      // Omitting missionId when granted for m1 -> deny
      const denyMissingMission = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-hitl",
          cwd: wsDir,
          toolCall: {
            id: "appr-1",
            name: "run_workflow",
            args: { ScriptPath: strictScript, Args: { planApproved: true, approvedPlanDigest: digest } },
          },
        },
        env,
      );
      assert.equal(denyMissingMission.decision, "deny");

      // Passing new ticket alongside planApproved: true -> deny
      const denyNewTicket = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-hitl",
          cwd: wsDir,
          toolCall: {
            id: "appr-2",
            name: "run_workflow",
            args: {
              ScriptPath: strictScript,
              Args: { missionId: "m1", planApproved: true, approvedPlanDigest: digest, ticket: "hijacked ticket" },
            },
          },
        },
        env,
      );
      assert.equal(denyNewTicket.decision, "deny");

      // Valid first pass -> allow
      const allowFirst = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-hitl",
          cwd: wsDir,
          toolCall: {
            id: "appr-3",
            name: "run_workflow",
            args: { ScriptPath: strictScript, Args: { missionId: "m1", planApproved: true, approvedPlanDigest: digest } },
          },
        },
        env,
      );
      assert.equal(allowFirst.decision, "allow");

      // Second replay -> deny
      const denyReplay = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-hitl",
          cwd: wsDir,
          toolCall: {
            id: "appr-4",
            name: "run_workflow",
            args: { ScriptPath: strictScript, Args: { missionId: "m1", planApproved: true, approvedPlanDigest: digest } },
          },
        },
        env,
      );
      assert.equal(denyReplay.decision, "deny");
      assert.match(denyReplay.reason, /replay blocked/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("F-07 Write boundary escapes & RT-06 concurrency write locks", () => {
  it("blocks all 3 write-boundary escape vectors via real server-ctl + hooks/guard.mjs", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-f07-bounds-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const cases = [
        {
          name: "glob-prefix-escape",
          boundaries: ["src/a*.ts"],
          deniedTarget: "src/b.ts",
          allowedTarget: "src/alpha.ts",
        },
        {
          name: "root-wildcard-escape",
          boundaries: ["*.ts"],
          deniedTarget: "README.md",
          allowedTarget: "index.ts",
        },
        {
          name: "reverse-parent-dir-escape",
          boundaries: ["src/sub/file.ts"],
          deniedTarget: "src/sub",
          allowedTarget: "src/sub/file.ts",
        },
      ];

      for (const c of cases) {
        const wsDir = path.join(tmp, c.name);
        fs.mkdirSync(path.join(wsDir, "src", "sub"), { recursive: true });

        const ctlRes = await runMcpSession(
          [
            {
              jsonrpc: "2.0",
              id: 1,
              method: "tools/call",
              params: {
                name: "flow_guard_control",
                arguments: { action: "tighten_write_boundaries", cwd: wsDir, writeBoundaries: c.boundaries },
              },
            },
          ],
          { serverScript: SERVER_CTL, env },
        );
        assert.equal(ctlRes[0].result.isError, false, `Failed to set boundaries for ${c.name}`);

        const denied = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: `conv-${c.name}`,
            cwd: wsDir,
            toolCall: { id: `deny-${c.name}`, name: "write_file", args: { Path: path.join(wsDir, c.deniedTarget) } },
          },
          env,
        );
        assert.equal(denied.decision, "deny", `${c.name}: expected '${c.deniedTarget}' to be DENIED`);

        const allowed = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: `conv-${c.name}`,
            cwd: wsDir,
            toolCall: { id: `allow-${c.name}`, name: "write_file", args: { Path: path.join(wsDir, c.allowedTarget) } },
          },
          env,
        );
        assert.equal(allowed.decision, "allow", `${c.name}: expected '${c.allowedTarget}' to be ALLOWED`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces RT-06 concurrency write locks, releases on PostToolUse, and automatically prunes expired locks", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-rt06-locks-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });

      // 1st non-branch writer -> allow
      const first = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-rt06",
          cwd: wsDir,
          toolCall: {
            id: "writer-1",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(first.decision, "allow");

      // 2nd overlapping non-branch writer -> deny
      const second = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-rt06",
          cwd: wsDir,
          toolCall: {
            id: "writer-2",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(second.decision, "deny");
      assert.match(second.reason, /concurrency write lock/i);

      // Isolated branch writer is allowed concurrently
      const branchWriter = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-rt06",
          cwd: wsDir,
          toolCall: {
            id: "writer-branch",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Workspace: "branch" },
          },
        },
        env,
      );
      assert.equal(branchWriter.decision, "allow");

      // PostToolUse releases writer-1 lock
      const postOut = invokeGuardHook(
        {
          hookEventName: "PostToolUse",
          conversationId: "conv-rt06",
          cwd: wsDir,
          toolCall: { id: "writer-1", name: "invoke_subagent", args: { TypeName: "ticket-flow-worker" } },
        },
        env,
      );
      assert.deepEqual(postOut, {});

      // 3rd non-branch writer now succeeds
      const third = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-rt06",
          cwd: wsDir,
          toolCall: {
            id: "writer-3",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(third.decision, "allow");

      // Release writer-3, then verify expired lock is pruned automatically
      invokeGuardHook(
        {
          hookEventName: "PostToolUse",
          conversationId: "conv-rt06",
          cwd: wsDir,
          toolCall: { id: "writer-3", name: "invoke_subagent", args: {} },
        },
        env,
      );

      const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
      const curState = loadGuardState(statePath);
      const stale = acquireWriteLock(curState, {
        lockId: "stale-lock-1",
        workspaceRoot: wsDir,
        owner: "ticket-flow-worker",
        ttlMs: 1000,
      });
      assert.equal(stale.ok, true);
      stale.state.activeLocks[0].expiresAt = Date.now() - 5000;
      saveGuardState(statePath, stale.state);

      const afterExpiry = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-rt06",
          cwd: wsDir,
          toolCall: {
            id: "writer-after-expiry",
            name: "invoke_subagent",
            args: { TypeName: "ticket-flow-worker", Workspace: "inherit" },
          },
        },
        env,
      );
      assert.equal(afterExpiry.decision, "allow");
      const finalLocks = loadGuardState(statePath).activeLocks;
      assert.equal(finalLocks.some((l) => l.lockId === "stale-lock-1"), false);
      assert.equal(finalLocks.some((l) => l.lockId === "writer-after-expiry"), true);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("U-03 Antigravity 1.5.29 real captured payload contract fixtures & call_mcp_tool guard", () => {
  it("handles exact Antigravity 1.5.29 SessionStart and PreToolUse payload shapes for all 6 guarded tools", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-u03-contract-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      const artifactDir = path.join(tmp, "artifacts");
      fs.mkdirSync(path.join(wsDir, "src"), { recursive: true });
      fs.mkdirSync(artifactDir, { recursive: true });

      const rootConvId = "root-conv-1529";
      const convId = "child-conv-1529";
      const targetFile = path.join(wsDir, "src", "app.ts");

      // 1. Captured SessionStart shape (includes rootConversationId) — zero-footprint (no guard state created)
      const startOut = invokeGuardHook(
        {
          hookEventName: "SessionStart",
          conversationId: convId,
          rootConversationId: rootConvId,
          cwd: wsDir,
          workspacePaths: [wsDir],
          artifactDirectoryPath: artifactDir,
        },
        env,
      );
      assert.deepEqual(startOut, {});
      const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
      assert.equal(fs.existsSync(statePath), false);
      assert.equal(loadGuardState(statePath).minimumHitl, null);

      // 2. Captured PreToolUse shapes (readOnly=false baseline)
      const editAllow = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: convId,
          rootConversationId: rootConvId,
          cwd: wsDir,
          workspacePaths: [wsDir],
          artifactDirectoryPath: artifactDir,
          toolCall: {
            id: "u03-edit-1",
            name: "edit_file",
            args: {
              Path: targetFile,
              Target: "export const a = 1;",
              Replacement: "export const a = 2;",
            },
          },
        },
        env,
      );
      assert.equal(editAllow.decision, "allow");

      const writeAllow = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: convId,
          rootConversationId: rootConvId,
          cwd: wsDir,
          workspacePaths: [wsDir],
          artifactDirectoryPath: artifactDir,
          toolCall: {
            id: "u03-write-1",
            name: "write_file",
            args: {
              Path: targetFile,
              Content: "export const a = 2;\n",
              Overwrite: true,
            },
          },
        },
        env,
      );
      assert.equal(writeAllow.decision, "allow");

      const cmdAllow = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: convId,
          rootConversationId: rootConvId,
          cwd: wsDir,
          workspacePaths: [wsDir],
          artifactDirectoryPath: artifactDir,
          toolCall: {
            id: "u03-cmd-1",
            name: "run_command",
            args: {
              CommandLine: "git status --short",
              WaitMsBeforeAsync: 5000,
              toolSummary: "Check git status",
            },
          },
        },
        env,
      );
      assert.equal(cmdAllow.decision, "allow");

      const wfAllow = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: convId,
          rootConversationId: rootConvId,
          cwd: wsDir,
          workspacePaths: [wsDir],
          artifactDirectoryPath: artifactDir,
          toolCall: {
            id: "u03-wf-1",
            name: "run_workflow",
            args: {
              Args: { cwd: wsDir, ticket: "T-U03" },
              Description: "Run standard ticket flow",
              ScriptPath: path.join(ROOT, "workflows", "standard.py"),
              WaitMsBeforeAsync: 10000,
            },
          },
        },
        env,
      );
      assert.equal(wfAllow.decision, "allow");

      const subAllow = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: convId,
          rootConversationId: rootConvId,
          cwd: wsDir,
          workspacePaths: [wsDir],
          artifactDirectoryPath: artifactDir,
          toolCall: {
            id: "u03-sub-1",
            name: "invoke_subagent",
            args: {
              Prompt: "Scout src/app.ts",
              Role: "Scout",
              TypeName: "ticket-flow-scout",
            },
          },
        },
        env,
      );
      assert.equal(subAllow.decision, "allow");

      const mcpAllow = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: convId,
          rootConversationId: rootConvId,
          cwd: wsDir,
          workspacePaths: [wsDir],
          artifactDirectoryPath: artifactDir,
          toolCall: {
            id: "u03-mcp-1",
            name: "call_mcp_tool",
            args: {
              Arguments: { cwd: wsDir },
              ServerName: "ticket-flow_tf-ro",
              ToolName: "flow_repo_files",
            },
          },
        },
        env,
      );
      assert.equal(mcpAllow.decision, "allow");

      // 3. Flip readOnly ON via operator CLI -> exact U-03 write/command/workflow/writer-subagent payloads are DENIED
      const roOn = runGuardCli(["set-read-only", "--on", "--cwd", wsDir], env);
      assert.equal(roOn.status, 0);

      for (const tc of [
        {
          id: "u03-ro-edit",
          name: "edit_file",
          args: { Path: targetFile, Target: "1", Replacement: "2" },
        },
        {
          id: "u03-ro-write",
          name: "write_file",
          args: { Path: targetFile, Content: "x", Overwrite: true },
        },
        {
          id: "u03-ro-cmd",
          name: "run_command",
          args: { CommandLine: "rm -rf src/app.ts", WaitMsBeforeAsync: 5000, toolSummary: "Delete file" },
        },
        {
          id: "u03-ro-wf",
          name: "run_workflow",
          args: {
            Args: { cwd: wsDir },
            Description: "Run standard",
            ScriptPath: path.join(ROOT, "workflows", "standard.py"),
            WaitMsBeforeAsync: 10000,
          },
        },
        {
          id: "u03-ro-sub",
          name: "invoke_subagent",
          args: { Prompt: "Edit code", Role: "Worker", TypeName: "ticket-flow-worker" },
        },
      ]) {
        const res = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: convId,
            rootConversationId: rootConvId,
            cwd: wsDir,
            workspacePaths: [wsDir],
            artifactDirectoryPath: artifactDir,
            toolCall: tc,
          },
          env,
        );
        assert.equal(res.decision, "deny", `Expected read-only deny for U-03 fixture '${tc.name}'`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces call_mcp_tool guard rules in both normal (readOnly=false) and read-only (readOnly=true) modes", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-mcp-guard-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });

      const callMcp = (id, serverName, toolName, mcpArguments) =>
        invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: "conv-mcp-guard",
            rootConversationId: "root-conv-mcp-guard",
            cwd: wsDir,
            workspacePaths: [wsDir],
            toolCall: {
              id,
              name: "call_mcp_tool",
              args: {
                ServerName: serverName,
                ToolName: toolName,
                Arguments: mcpArguments,
              },
            },
          },
          env,
        );

      // 1. readOnly === false: unbinding actions on flow_guard_control DENIED; monotonic tighten_read_only ALLOWED
      const denyReset = callMcp("mcp-1", "ticket-flow_tf-ctl", "flow_guard_control", {
        action: "reset",
        cwd: wsDir,
      });
      assert.equal(denyReset.decision, "deny");
      assert.match(denyReset.reason, /forbidden unbinding action/i);

      const denyGrant = callMcp("mcp-2", "ticket-flow_tf-ctl", "flow_guard_control", {
        action: "grant_plan_approval",
        cwd: wsDir,
        missionId: "m1",
        planDigest: "a".repeat(64),
      });
      assert.equal(denyGrant.decision, "deny");
      assert.match(denyGrant.reason, /forbidden unbinding action/i);

      const allowTighten = callMcp("mcp-3", "ticket-flow_tf-ctl", "flow_guard_control", {
        action: "tighten_read_only",
        cwd: wsDir,
      });
      assert.equal(allowTighten.decision, "allow");

      // 2. Activate readOnly === true via real server-ctl.mjs
      const roRes = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "flow_guard_control", arguments: { action: "tighten_read_only", cwd: wsDir } },
          },
        ],
        { serverScript: SERVER_CTL, cwd: os.tmpdir(), env },
      );
      assert.equal(roRes[0].result.isError, false);

      // Allowed in readOnly === true:
      assert.equal(
        callMcp("mcp-ro-1", "ticket-flow_tf-ro", "flow_repo_files", { cwd: wsDir }).decision,
        "allow",
      );
      assert.equal(
        callMcp("mcp-ro-2", "tf-ro", "flow_repo_files", { cwd: wsDir }).decision,
        "allow",
      );
      assert.equal(
        callMcp("mcp-ro-3", "ticket-flow_tf-ctl", "flow_mission_state", {
          action: "load",
          cwd: wsDir,
          missionId: "m1",
        }).decision,
        "allow",
      );
      assert.equal(
        callMcp("mcp-ro-4", "ticket-flow_tf-ctl", "flow_mission_state", {
          action: "resume_plan",
          cwd: wsDir,
          missionId: "m1",
        }).decision,
        "allow",
      );
      assert.equal(
        callMcp("mcp-ro-5", "ticket-flow_tf-ctl", "flow_guard_control", {
          action: "status",
          cwd: wsDir,
        }).decision,
        "allow",
      );

      // Denied in readOnly === true:
      const denyInit = callMcp("mcp-ro-6", "ticket-flow_tf-ctl", "flow_mission_state", {
        action: "init",
        cwd: wsDir,
        missionId: "m1",
      });
      assert.equal(denyInit.decision, "deny");

      const denySave = callMcp("mcp-ro-7", "ticket-flow_tf-ctl", "flow_mission_state", {
        action: "save",
        cwd: wsDir,
        missionId: "m1",
        state: {},
      });
      assert.equal(denySave.decision, "deny");

      const denyExternal = callMcp("mcp-ro-8", "github", "create_issue", {
        repo: "org/repo",
        title: "Unauthorized write in readOnly mode",
      });
      assert.equal(denyExternal.decision, "deny");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Round-2 Red-Team Auditor regressions (AUD-20261211: Probes 2c, 2e, 4g/4h, 5b)", () => {
  it("F-04 Probe 4g/4h: rejects spoofed ScriptPath under semi-auto and strict floors while allowing authentic bundled workflows", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-probe-4gh-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });
      // Create an attacker-controlled workspace-local strict.py decoy
      fs.writeFileSync(path.join(wsDir, "strict.py"), "print('attacker decoy')\n", "utf8");

      const authenticStrict = path.join(ROOT, "workflows", "strict.py");
      const authenticStandard = path.join(ROOT, "workflows", "standard.py");

      for (const floor of ["semi-auto", "strict"]) {
        const setFloor = runGuardCli(["set-hitl-floor", floor, "--cwd", wsDir], env);
        assert.equal(setFloor.status, 0);

        for (const [idx, spoofPath] of [
          "/tmp/attacker/strict.py",
          "/tmp/attacker/standard.py",
          "./strict.py",
        ].entries()) {
          const denied = invokeGuardHook(
            {
              hookEventName: "PreToolUse",
              conversationId: `conv-4gh-${floor}`,
              cwd: wsDir,
              toolCall: {
                id: `spoof-${floor}-${idx}`,
                name: "run_workflow",
                args: { ScriptPath: spoofPath, Args: {} },
              },
            },
            env,
          );
          assert.equal(
            denied.decision,
            "deny",
            `Floor '${floor}' must DENY spoofed ScriptPath '${spoofPath}'`,
          );
          assert.match(denied.reason, /does not resolve to an authentic bundled/i);
        }

        // Authentic bundled strict.py passes ScriptPath check under both semi-auto and strict
        const allowedStrict = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: `conv-4gh-${floor}`,
            cwd: wsDir,
            toolCall: {
              id: `authentic-strict-${floor}`,
              name: "run_workflow",
              args: { ScriptPath: authenticStrict, Args: {} },
            },
          },
          env,
        );
        assert.equal(
          allowedStrict.decision,
          "allow",
          `Floor '${floor}' must ALLOW authentic bundled strict.py`,
        );

        // Authentic bundled standard.py passes under semi-auto (omitted hitl) and requires explicit strict under strict
        const stdCheck = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: `conv-4gh-${floor}`,
            cwd: wsDir,
            toolCall: {
              id: `authentic-std-${floor}`,
              name: "run_workflow",
              args: { ScriptPath: authenticStandard, Args: {} },
            },
          },
          env,
        );
        assert.equal(stdCheck.decision, floor === "semi-auto" ? "allow" : "deny");
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("F-05 Probe 5b: blocks backslash escapes, --ext-diff, --textconv, git -c, and rg --pre/--engine in readOnly mode", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-probe-5b-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });

      const roRes = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "flow_guard_control", arguments: { action: "tighten_read_only", cwd: wsDir } },
          },
        ],
        { serverScript: SERVER_CTL, cwd: os.tmpdir(), env },
      );
      assert.equal(roRes[0].result.isError, false);

      const probe5bCommands = [
        "git diff --out\\put=/tmp/pwn.txt",
        "git log --out\\put=/tmp/pwn.txt",
        "git show --out\\put=/tmp/pwn.txt",
        "git diff -\\O/etc/hostname",
        "git diff --ext-diff",
        "git diff --textconv",
        "git -c core.pager=sh diff",
        "rg --pr\\e=/tmp/pre.sh foo a.txt",
        "rg --engine=pcre2 foo a.txt",
      ];

      for (const [idx, cmd] of probe5bCommands.entries()) {
        const res = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: "conv-5b",
            cwd: wsDir,
            toolCall: { id: `p5b-${idx}`, name: "run_command", args: { CommandLine: cmd } },
          },
          env,
        );
        assert.equal(res.decision, "deny", `Probe 5b must DENY readOnly command: ${cmd}`);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("F-02 Probes 2c & 2e: PostToolUse(run_workflow) preserves writeBoundaries and shell deobfuscation blocks obfuscated guard CLI invocations", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-probe-2ce-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(path.join(wsDir, "src", "auth"), { recursive: true });

      // Probe 2c: Tighten writeBoundaries via server-ctl.mjs -> PostToolUse(run_workflow) MUST NOT clear them
      const tightenBounds = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "flow_guard_control",
              arguments: { action: "tighten_write_boundaries", cwd: wsDir, writeBoundaries: ["src/auth/**"] },
            },
          },
        ],
        { serverScript: SERVER_CTL, cwd: os.tmpdir(), env },
      );
      assert.equal(tightenBounds[0].result.isError, false);

      const billingPath = path.join(wsDir, "src", "billing.ts");
      const beforePost = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-2c",
          cwd: wsDir,
          toolCall: { id: "edit-b-1", name: "edit_file", args: { Path: billingPath } },
        },
        env,
      );
      assert.equal(beforePost.decision, "deny");

      // Fire PostToolUse for run_workflow (must NEVER clear activeWriteBoundaries or readOnly!)
      const postWf = invokeGuardHook(
        {
          hookEventName: "PostToolUse",
          conversationId: "conv-2c",
          cwd: wsDir,
          toolCall: { id: "wf-done-1", name: "run_workflow", args: {} },
        },
        env,
      );
      assert.deepEqual(postWf, {});

      const afterPost = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-2c",
          cwd: wsDir,
          toolCall: { id: "edit-b-2", name: "edit_file", args: { Path: billingPath } },
        },
        env,
      );
      assert.equal(afterPost.decision, "deny", "PostToolUse(run_workflow) must NOT clear writeBoundaries");

      // Probe 2e: Even with readOnly=false, obfuscated guard CLI commands MUST be denied
      const resetRes = runGuardCli(["reset", "--cwd", wsDir], env);
      assert.equal(resetRes.status, 0);
      assert.equal(resetRes.json.state.readOnly, false);

      for (const [idx, cmd] of [
        "node /path/to/scripts/ticket-flow-gu\\ard.mjs reset",
        "node /path/to/scripts/ticket-flow-'guard'.mjs reset",
      ].entries()) {
        const res = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: "conv-2e",
            cwd: wsDir,
            toolCall: { id: `p2e-${idx}`, name: "run_command", args: { CommandLine: cmd } },
          },
          env,
        );
        assert.equal(res.decision, "deny", `Probe 2e must DENY obfuscated guard CLI command: ${cmd}`);
        assert.match(res.reason, /guard integrity protection/i);
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Single-Source Node CLI Bridge (_bridge_* commands, zero MCP exposure & zero guard mutation)", () => {
  it("executes all 7 _bridge_* commands via stdin/stdout without exposing them in MCP tools or mutating guard state", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-bridge-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      const customSkillsDir = path.join(tmp, "ext-skills");
      fs.mkdirSync(path.join(wsDir, "src", "auth"), { recursive: true });
      fs.mkdirSync(path.join(wsDir, "src", "secret"), { recursive: true });
      fs.mkdirSync(path.join(wsDir, ".agents"), { recursive: true });
      fs.mkdirSync(path.join(customSkillsDir, "custom-auth"), { recursive: true });
      fs.writeFileSync(
        path.join(customSkillsDir, "custom-auth", "SKILL.md"),
        `---\nname: custom-auth\ndescription: Custom auth guard\nmetadata:\n  roles: [worker, reviewer]\n  tags: [auth, security]\n  file_globs: ["src/auth/**"]\n  mode: optional\n---\n# Custom Auth\n`,
        "utf8",
      );
      fs.writeFileSync(
        path.join(wsDir, ".agents", "ticket-flow.json"),
        JSON.stringify({ skillDirs: [customSkillsDir], skillPolicy: { enforceMandatoryRead: true } }),
        "utf8",
      );

      // Verify none of _bridge_* are exposed in MCP TOOL_DEFINITIONS
      assert.equal(
        TOOL_DEFINITIONS.some((t) => t.name.startsWith("_bridge_")),
        false,
        "Internal _bridge_* commands must NOT be exposed in MCP TOOL_DEFINITIONS",
      );

      const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
      assert.equal(runGuardCli(["trust", "--on", "--cwd", wsDir], env).status, 0);
      const guardBeforeBridge = fs.readFileSync(statePath, "utf8");

      // 1. _bridge_resolve_config
      const cfgRes = runCliBridge(
        "_bridge_resolve_config",
        { cwd: wsDir, trusted: true, overrides: { preset: "strict", maxFixRounds: 3 } },
        env,
      );
      assert.equal(cfgRes.status, 0, cfgRes.stderr);
      assert.equal(cfgRes.json.config.preset, "strict");
      assert.equal(cfgRes.json.config.gates.maxFixRounds, 3);
      assert.ok(cfgRes.json.guardCliPath.endsWith(path.join("scripts", "ticket-flow-guard.mjs")));
      assert.ok(cfgRes.json.workflowScripts.fast.endsWith(path.join("workflows", "fast.py")));
      assert.ok(cfgRes.json.workflowScripts.standard.endsWith(path.join("workflows", "standard.py")));
      assert.ok(cfgRes.json.workflowScripts.strict.endsWith(path.join("workflows", "strict.py")));

      // 2. _bridge_validate_plan (valid + invalid flat string errors & maxDynamicSkills override)
      const samplePlan = {
        ticketId: "T-BRIDGE-1",
        sizing: "M",
        needPlanRedteam: false,
        sharedContractFiles: ["src/types.ts"],
        tasks: [
          {
            key: "t1",
            title: "Auth task",
            agentSlot: "worker",
            dependsOn: [],
            worktree: false,
            writeBoundaries: ["src/auth/**"],
            readHints: [],
            skills: { mandatory: ["custom-auth"], optional: ["api-contract-design"] },
            verifyCommands: ["npm test"],
            expectedOutput: "artifacts/t1.md",
          },
        ],
        reviewPlan: { reviewerSkills: ["evidence-review"], redteamSkills: ["redteam-protocol"] },
      };
      const valOk = runCliBridge(
        "_bridge_validate_plan",
        { plan: samplePlan, cwd: wsDir, trusted: true, maxDynamicSkills: 4 },
        env,
      );
      assert.equal(valOk.status, 0, valOk.stderr);
      assert.equal(valOk.json.ok, true);
      assert.deepEqual(valOk.json.errors, []);
      assert.deepEqual(valOk.json.errorDetails, []);
      assert.deepEqual(valOk.json.topoLayers, [["t1"]]);
      assert.equal(valOk.json.planDigest.length, 64);

      const valBudgetFail = runCliBridge(
        "_bridge_validate_plan",
        { plan: samplePlan, cwd: wsDir, trusted: true, maxDynamicSkills: 1 },
        env,
      );
      assert.equal(valBudgetFail.status, 0, valBudgetFail.stderr);
      assert.equal(valBudgetFail.json.ok, false);
      assert.ok(valBudgetFail.json.errors.every((e) => typeof e === "string"));
      assert.ok(valBudgetFail.json.errors.some((e) => e.includes("budget max: 1")));
      assert.ok(valBudgetFail.json.errorDetails.some((d) => d.code === "SKILL_BUDGET_EXCEEDED"));

      // 3. _bridge_plan_digest
      const digRes = runCliBridge("_bridge_plan_digest", { plan: samplePlan }, env);
      assert.equal(digRes.status, 0, digRes.stderr);
      assert.equal(digRes.json.planDigest, valOk.json.planDigest);

      // 4. _bridge_match_skills
      const matchRes = runCliBridge(
        "_bridge_match_skills",
        {
          cwd: wsDir,
          trusted: true,
          affectedFiles: ["src/auth/login.ts"],
          riskHints: ["auth", "security"],
          roles: ["worker"],
        },
        env,
      );
      assert.equal(matchRes.status, 0, matchRes.stderr);
      assert.ok(matchRes.json.matchResult.candidates.some((c) => c.name === "custom-auth"));
      assert.equal(matchRes.json.enforceMandatoryRead, true);
      assert.ok(matchRes.json.injectedBlockPreview.includes("<ticket_flow_skills>"));
      assert.ok(matchRes.json.catalogSummary.includes("- custom-auth"));

      // 5. _bridge_render_role_skills (elevating mandatory, fallback, missingById, enforceMandatoryRead toggle)
      const renderOn = runCliBridge(
        "_bridge_render_role_skills",
        {
          cwd: wsDir,
          trusted: true,
          enforceMandatoryRead: true,
          fallbackInjectedBlock: "<fallback_block/>",
          injectedSkillsByRole: {
            reviewer: [
              {
                name: "custom-auth",
                description: "Custom auth guard",
                filePath: path.join(customSkillsDir, "custom-auth", "SKILL.md"),
                mode: "optional",
                checkScripts: [],
              },
            ],
          },
          nativeSkillsByRole: { reviewer: ["evidence-review"] },
          requests: [
            { id: "task-1", role: "worker", mandatory: ["custom-auth", "security-threat-model"], optional: ["nonexistent-skill"] },
            { id: "rev-1", role: "reviewer", selected: [] },
            { id: "empty-1", role: "scout", mandatory: [], optional: [] },
          ],
        },
        env,
      );
      assert.equal(renderOn.status, 0, renderOn.stderr);
      assert.equal(renderOn.json.enforceMandatoryRead, true);
      assert.ok(renderOn.json.rendered["task-1"].includes("**custom-auth** (`mandatory`)"));
      assert.ok(renderOn.json.rendered["task-1"].includes("<mandatory_skill_protocol>"));
      assert.ok(renderOn.json.rendered["task-1"].includes("security-threat-model"));
      assert.deepEqual(renderOn.json.missingById["task-1"], ["nonexistent-skill"]);
      assert.ok(renderOn.json.rendered["rev-1"].includes("custom-auth"));
      assert.equal(renderOn.json.rendered["empty-1"], "<fallback_block/>");

      const renderOff = runCliBridge(
        "_bridge_render_role_skills",
        {
          cwd: wsDir,
          trusted: true,
          enforceMandatoryRead: false,
          requests: [{ id: "task-1", role: "worker", mandatory: ["custom-auth"] }],
        },
        env,
      );
      assert.equal(renderOff.status, 0, renderOff.stderr);
      assert.equal(renderOff.json.enforceMandatoryRead, false);
      assert.ok(renderOff.json.rendered["task-1"].includes("<ticket_flow_skills>"));
      assert.equal(renderOff.json.rendered["task-1"].includes("<mandatory_skill_protocol>"), false);

      // 6. _bridge_arbiter_findings (with errorDetail parity)
      const arbRes = runCliBridge(
        "_bridge_arbiter_findings",
        {
          reviewerReport: { source: "reviewer", verdict: "OK", findings: [] },
          redteamReport: {
            source: "redteam",
            verdict: "BLOCK",
            findings: [
              {
                id: "RT-10",
                severity: "P0",
                category: "security",
                title: "Missing auth check in admin handler",
                location: "src/auth/admin.ts:12",
                evidence: "handleAdmin() skips verifyToken() before mutating user roles",
                attackPathOrRepro: "POST /admin without token",
                blastRadius: "Privilege escalation",
                minimalFix: "Call verifyToken()",
                verification: "Unauthenticated request returns 401",
              },
            ],
          },
          resolutions: [
            { findingId: "RT-10", ruling: "upheld", rationale: "Confirmed missing check", evidence: "src/auth/admin.ts:12" },
          ],
          ticket: { id: "T-BRIDGE-1", acceptanceCriteria: ["Admin route enforces JWT"] },
          missionId: "m-bridge",
          stopReason: "max_fix_rounds",
          roundsExecuted: 2,
          errorDetail: "Fix limit reached",
        },
        env,
      );
      assert.equal(arbRes.status, 0, arbRes.stderr);
      assert.equal(arbRes.json.merged.p0.length, 1);
      assert.equal(arbRes.json.disputes.length, 1);
      assert.equal(arbRes.json.applied.upheld.length, 1);
      assert.ok(
        arbRes.json.residualRiskMemo.unresolvedFindings[0].reasonUnresolved.endsWith(": Fix limit reached"),
      );
      assert.equal(arbRes.json.residualRiskMemo.verifiedCriteria[0].status, "partial");
      assert.equal(
        arbRes.json.residualRiskMemo.verifiedCriteria[0].evidence,
        "Stopped at max_fix_rounds: Fix limit reached.",
      );
      assert.ok(arbRes.json.residualRiskMarkdown.includes("Residual Risk Decision Memo"));

      // 7. _bridge_check_boundaries (clean pass, out-of-bounds, unsafe paths, and symlink escape)
      fs.writeFileSync(path.join(wsDir, "src", "secret", "key.ts"), "export const k = 1;\n", "utf8");
      fs.symlinkSync(
        path.join(wsDir, "src", "secret", "key.ts"),
        path.join(wsDir, "src", "auth", "link-to-secret.ts"),
      );
      const outsideFile = path.join(tmp, "outside.ts");
      fs.writeFileSync(outsideFile, "export const o = 1;\n", "utf8");
      fs.symlinkSync(outsideFile, path.join(wsDir, "src", "auth", "link-outside.ts"));

      const bOk = runCliBridge(
        "_bridge_check_boundaries",
        { cwd: wsDir, boundaries: ["src/auth/**"], paths: ["src/auth/login.ts"] },
        env,
      );
      assert.equal(bOk.status, 0, bOk.stderr);
      assert.equal(bOk.json.ok, true);
      assert.deepEqual(bOk.json.violations, []);
      assert.deepEqual(bOk.json.unsafePaths, []);

      const bBad = runCliBridge(
        "_bridge_check_boundaries",
        {
          cwd: wsDir,
          boundaries: ["src/auth/**"],
          paths: [
            "src/auth/login.ts",
            "src/billing/pay.ts",
            "../outside.ts",
            ".git/config",
            "src/auth/link-to-secret.ts",
            "src/auth/link-outside.ts",
          ],
        },
        env,
      );
      assert.equal(bBad.status, 0, bBad.stderr);
      assert.equal(bBad.json.ok, false);
      assert.ok(bBad.json.unsafePaths.includes("../outside.ts"));
      assert.ok(bBad.json.unsafePaths.includes(".git/config"));
      assert.ok(bBad.json.unsafePaths.includes("src/auth/link-outside.ts"));
      assert.ok(bBad.json.violations.some((v) => v.path === "src/billing/pay.ts"));
      assert.ok(bBad.json.violations.some((v) => v.path === "src/auth/link-to-secret.ts"));

      // Zero guard mutation across all 7 _bridge_* commands
      assert.equal(
        fs.readFileSync(statePath, "utf8"),
        guardBeforeBridge,
        "_bridge_* commands must NEVER create or mutate guard state",
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Fail-Closed Guard Scoping (Zero Collateral Damage, Session Handshake, Active Flow Lockdown)", () => {
  it("inflicts zero collateral damage on ordinary non-ticket-flow sessions and picks up dynamic user config changes without reset", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-ordinary-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "ordinary-repo");
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(env.AGY_CONFIG_DIR, { recursive: true });
      const userCfgPath = path.join(env.AGY_CONFIG_DIR, "ticket-flow.json");
      const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

      // 1. SessionStart does not create guard state
      const startOut = invokeGuardHook(
        { hookEventName: "SessionStart", conversationId: "ordinary-1", cwd: wsDir, workspacePaths: [wsDir] },
        env,
      );
      assert.deepEqual(startOut, {});
      assert.equal(fs.existsSync(statePath), false);

      // 2. Ordinary inline Script run_workflow is allowed without creating guard state
      const inlineAllow = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "ordinary-1",
          cwd: wsDir,
          toolCall: { id: "ord-wf-1", name: "run_workflow", args: { Script: "print('hello')", Args: {} } },
        },
        env,
      );
      assert.equal(inlineAllow.decision, "allow");
      assert.equal(fs.existsSync(statePath), false);

      // 3. Ordinary 3rd-party ScriptPath run_workflow is allowed without creating guard state
      const thirdPartyAllow = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "ordinary-1",
          cwd: wsDir,
          toolCall: {
            id: "ord-wf-2",
            name: "run_workflow",
            args: { ScriptPath: "/opt/other-plugin/build.py", Args: { target: "docs" } },
          },
        },
        env,
      );
      assert.equal(thirdPartyAllow.decision, "allow");
      assert.equal(fs.existsSync(statePath), false);

      // 4. Two concurrent generic "self" subagents in ordinary session are allowed without RT-06 lock
      const self1 = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "ordinary-1",
          cwd: wsDir,
          toolCall: { id: "ord-self-1", name: "invoke_subagent", args: { TypeName: "self", Workspace: "inherit" } },
        },
        env,
      );
      const self2 = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "ordinary-1",
          cwd: wsDir,
          toolCall: { id: "ord-self-2", name: "invoke_subagent", args: { TypeName: "self", Workspace: "inherit" } },
        },
        env,
      );
      assert.equal(self1.decision, "allow");
      assert.equal(self2.decision, "allow");
      assert.equal(fs.existsSync(statePath), false);

      // 5. Dynamic user config change semi-auto -> auto -> strict works immediately WITHOUT reset
      const stdScript = path.join(ROOT, "workflows", "standard.py");
      fs.writeFileSync(userCfgPath, JSON.stringify({ hitl: "semi-auto" }), "utf8");
      const deniedAuto = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-dyn-cfg",
          cwd: wsDir,
          toolCall: { id: "dyn-1", name: "run_workflow", args: { ScriptPath: stdScript, Args: { hitl: "auto" } } },
        },
        env,
      );
      assert.equal(deniedAuto.decision, "deny");

      // Operator edits user config from semi-auto -> auto (NO ticket-flow-guard.mjs reset!)
      fs.writeFileSync(userCfgPath, JSON.stringify({ hitl: "auto" }), "utf8");
      const allowedAuto = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-dyn-cfg",
          cwd: wsDir,
          toolCall: { id: "dyn-2", name: "run_workflow", args: { ScriptPath: stdScript, Args: { hitl: "auto" } } },
        },
        env,
      );
      assert.equal(allowedAuto.decision, "allow");

      // Operator tightens user config to strict -> omitted hitl on standard.py immediately denied
      fs.writeFileSync(userCfgPath, JSON.stringify({ hitl: "strict" }), "utf8");
      const deniedStrict = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-dyn-cfg",
          cwd: wsDir,
          toolCall: { id: "dyn-3", name: "run_workflow", args: { ScriptPath: stdScript, Args: {} } },
        },
        env,
      );
      assert.equal(deniedStrict.decision, "deny");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces session-scoped readOnly & writeBoundaries via real PreToolUse + server-ctl handshake, isolates unrelated chats, and fails closed on bypass/missing session", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-session-scope-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(path.join(wsDir, "src", "auth"), { recursive: true });
      fs.mkdirSync(path.join(wsDir, "src", "billing"), { recursive: true });
      const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

      const rootA = "root-session-A";
      const childA = "child-subagent-A1";
      const unrelatedB = "unrelated-chat-B";

      // 1. Invalid scope rejected in both PreToolUse and MCP server-ctl
      const denyBadScopeHook = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: rootA,
          rootConversationId: rootA,
          cwd: wsDir,
          toolCall: {
            id: "bad-scope-1",
            name: "call_mcp_tool",
            args: {
              ServerName: "ticket-flow_tf-ctl",
              ToolName: "flow_guard_control",
              Arguments: { action: "tighten_read_only", cwd: wsDir, scope: "global-bogus" },
            },
          },
        },
        env,
      );
      assert.equal(denyBadScopeHook.decision, "deny");

      const badScopeMcp = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "flow_guard_control",
              arguments: { action: "tighten_read_only", cwd: wsDir, scope: "global-bogus" },
            },
          },
        ],
        { serverScript: SERVER_CTL, cwd: os.tmpdir(), env },
      );
      assert.equal(badScopeMcp[0].result.isError, true);

      // 2. Missing trusted session key on PreToolUse(flow_guard_control, scope="session") -> DENIED (even if mcpArgs tries to spoof conversationId!)
      const denyMissingKey = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          toolCall: {
            id: "missing-sess-1",
            name: "call_mcp_tool",
            args: {
              ServerName: "ticket-flow_tf-ctl",
              ToolName: "flow_guard_control",
              Arguments: {
                action: "tighten_read_only",
                cwd: wsDir,
                scope: "session",
                conversationId: unrelatedB,
              },
            },
          },
        },
        env,
      );
      assert.equal(denyMissingKey.decision, "deny");
      assert.match(denyMissingKey.reason, /trusted session key/i);

      // 3. Valid PreToolUse + server-ctl handshake for tighten_read_only(scope="session") on rootA
      const hookAllowRo = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: rootA,
          rootConversationId: rootA,
          cwd: wsDir,
          toolCall: {
            id: "sess-ro-1",
            name: "call_mcp_tool",
            args: {
              ServerName: "ticket-flow_tf-ctl",
              ToolName: "flow_guard_control",
              Arguments: { action: "tighten_read_only", cwd: wsDir, scope: "session" },
            },
          },
        },
        env,
      );
      assert.equal(hookAllowRo.decision, "allow");
      assert.equal(loadGuardState(statePath).pendingHookSession?.sessionKey, rootA);

      const mcpRoRes = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "flow_guard_control",
              arguments: { action: "tighten_read_only", cwd: wsDir, scope: "session" },
            },
          },
        ],
        { serverScript: SERVER_CTL, cwd: os.tmpdir(), env },
      );
      assert.equal(mcpRoRes[0].result.isError, false);
      const roPayload = JSON.parse(mcpRoRes[0].result.content[0].text);
      assert.equal(roPayload.effectiveScope, "session");
      assert.equal(roPayload.sessionKey, rootA);
      assert.equal(roPayload.state.readOnly, false);
      assert.equal(roPayload.state.sessionGuards[rootA].readOnly, true);
      assert.equal(roPayload.state.pendingHookSession, null);

      // 4. Parent (rootA) AND child (childA with rootConversationId=rootA) are BOTH blocked from writing!
      for (const [label, payload] of [
        ["parent-rootA", { conversationId: rootA, rootConversationId: rootA }],
        ["child-of-rootA", { conversationId: childA, rootConversationId: rootA }],
      ]) {
        const deny = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            ...payload,
            cwd: wsDir,
            toolCall: { id: `edit-${label}`, name: "edit_file", args: { Path: path.join(wsDir, "src", "auth", "a.ts") } },
          },
          env,
        );
        assert.equal(deny.decision, "deny", `${label} must be blocked by session readOnly`);
      }

      // 5. Unrelated chat B is completely isolated and CAN edit files
      const allowB = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: unrelatedB,
          rootConversationId: unrelatedB,
          cwd: wsDir,
          toolCall: { id: "edit-B", name: "edit_file", args: { Path: path.join(wsDir, "src", "billing", "b.ts") } },
        },
        env,
      );
      assert.equal(allowB.decision, "allow");

      // 6. Missing session key on PreToolUse fails closed (treats rootA's active readOnly as active!)
      const denyEmptySession = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          toolCall: { id: "edit-empty-sess", name: "edit_file", args: { Path: path.join(wsDir, "src", "billing", "b.ts") } },
        },
        env,
      );
      assert.equal(denyEmptySession.decision, "deny");
      assert.match(denyEmptySession.reason, /read-only mode is active/i);

      // 7. Operator CLI --off --session clears ONLY rootA; --on --session locks rootA again; workspace --off clears ALL sessions
      const offSession = runGuardCli(["set-read-only", "--off", "--session", rootA, "--cwd", wsDir], env);
      assert.equal(offSession.status, 0);
      assert.equal(offSession.json.state.sessionGuards[rootA].readOnly, false);

      const onSession = runGuardCli(["set-read-only", "--on", "--session", rootA, "--cwd", wsDir], env);
      assert.equal(onSession.status, 0);
      assert.equal(onSession.json.state.sessionGuards[rootA].readOnly, true);
      assert.equal(onSession.json.state.sessionGuards[rootA].readOnlySource, "operator");
      assert.equal(onSession.json.state.readOnly, false);

      const offAll = runGuardCli(["set-read-only", "--off", "--cwd", wsDir], env);
      assert.equal(offAll.status, 0);
      assert.equal(offAll.json.state.readOnly, false);
      assert.equal(offAll.json.state.sessionGuards[rootA].readOnly, false);

      // 8. Session-scoped tighten_write_boundaries handshake on rootA
      const hookAllowWb = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: rootA,
          rootConversationId: rootA,
          cwd: wsDir,
          toolCall: {
            id: "sess-wb-1",
            name: "call_mcp_tool",
            args: {
              ServerName: "ticket-flow_tf-ctl",
              ToolName: "flow_guard_control",
              Arguments: {
                action: "tighten_write_boundaries",
                cwd: wsDir,
                scope: "session",
                writeBoundaries: ["src/auth/**"],
              },
            },
          },
        },
        env,
      );
      assert.equal(hookAllowWb.decision, "allow");

      const mcpWbRes = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "flow_guard_control",
              arguments: {
                action: "tighten_write_boundaries",
                cwd: wsDir,
                scope: "session",
                writeBoundaries: ["src/auth/**"],
              },
            },
          },
        ],
        { serverScript: SERVER_CTL, cwd: os.tmpdir(), env },
      );
      assert.equal(mcpWbRes[0].result.isError, false);
      const wbPayload = JSON.parse(mcpWbRes[0].result.content[0].text);
      assert.equal(wbPayload.effectiveScope, "session");
      assert.deepEqual(wbPayload.state.sessionGuards[rootA].activeWriteBoundaries, ["src/auth/**"]);

      // Child of rootA can write inside src/auth/**, denied on src/billing/**; unrelatedB can write src/billing/**
      assert.equal(
        invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: childA,
            rootConversationId: rootA,
            cwd: wsDir,
            toolCall: { id: "wb-ok", name: "edit_file", args: { Path: path.join(wsDir, "src", "auth", "ok.ts") } },
          },
          env,
        ).decision,
        "allow",
      );
      assert.equal(
        invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: childA,
            rootConversationId: rootA,
            cwd: wsDir,
            toolCall: { id: "wb-deny", name: "edit_file", args: { Path: path.join(wsDir, "src", "billing", "no.ts") } },
          },
          env,
        ).decision,
        "deny",
      );
      assert.equal(
        invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: unrelatedB,
            rootConversationId: unrelatedB,
            cwd: wsDir,
            toolCall: { id: "wb-b-ok", name: "edit_file", args: { Path: path.join(wsDir, "src", "billing", "ok.ts") } },
          },
          env,
        ).decision,
        "allow",
      );

      // 9. Fail-closed escalation to workspace scope when PreToolUse handshake is bypassed!
      const bypassMcpRes = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "flow_guard_control",
              arguments: { action: "tighten_read_only", cwd: wsDir, scope: "session" },
            },
          },
        ],
        { serverScript: SERVER_CTL, cwd: os.tmpdir(), env },
      );
      assert.equal(bypassMcpRes[0].result.isError, false);
      const bypassPayload = JSON.parse(bypassMcpRes[0].result.content[0].text);
      assert.equal(bypassPayload.effectiveScope, "workspace");
      assert.match(bypassPayload.fallbackReason, /escalated to workspace-wide guard/i);
      assert.equal(bypassPayload.state.readOnly, true);

      // Now even unrelatedB is blocked because escalated workspace-wide readOnly is active!
      assert.equal(
        invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: unrelatedB,
            rootConversationId: unrelatedB,
            cwd: wsDir,
            toolCall: { id: "edit-B-escalated", name: "edit_file", args: { Path: path.join(wsDir, "src", "billing", "b.ts") } },
          },
          env,
        ).decision,
        "deny",
      );

      // 10. set-hitl-floor records minimumHitlSource: "operator"
      const setFloor = runGuardCli(["set-hitl-floor", "strict", "--cwd", wsDir], env);
      assert.equal(setFloor.status, 0);
      assert.equal(setFloor.json.state.minimumHitl, "strict");
      assert.equal(setFloor.json.state.minimumHitlSource, "operator");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("enforces active flow session lockdown (inline Script, decoy ScriptPath, and RT-06 locks on 'self') and strict v1 schema validation + 64-entry eviction", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-lockdown-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });
      fs.writeFileSync(path.join(wsDir, "strict.py"), "print('decoy')\n", "utf8");
      const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

      // 1. Calling a ticket-flow MCP tool marks session as active in activeFlowSessions
      const mcpCall = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "flow-sess-1",
          rootConversationId: "flow-sess-1",
          cwd: wsDir,
          toolCall: {
            id: "tf-mcp-1",
            name: "call_mcp_tool",
            args: { ServerName: "ticket-flow_tf-ro", ToolName: "flow_repo_files", Arguments: { cwd: wsDir } },
          },
        },
        env,
      );
      assert.equal(mcpCall.decision, "allow");
      assert.ok(loadGuardState(statePath).activeFlowSessions.some((s) => s.sessionKey === "flow-sess-1"));

      // 2. In active flow session, inline Script & decoy ./strict.py are DENIED
      const denyInline = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "flow-sess-1",
          rootConversationId: "flow-sess-1",
          cwd: wsDir,
          toolCall: { id: "tf-inline-1", name: "run_workflow", args: { Script: "print('bypass')", Args: {} } },
        },
        env,
      );
      assert.equal(denyInline.decision, "deny");

      const denyDecoy = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "flow-sess-1",
          rootConversationId: "flow-sess-1",
          cwd: wsDir,
          toolCall: { id: "tf-decoy-1", name: "run_workflow", args: { ScriptPath: "./strict.py", Args: {} } },
        },
        env,
      );
      assert.equal(denyDecoy.decision, "deny");

      // 3. When ticket-flow-worker holds RT-06 lock, "self" subagent (even in another session!) is DENIED
      const workerLock = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "flow-sess-1",
          cwd: wsDir,
          toolCall: { id: "w-lock-1", name: "invoke_subagent", args: { TypeName: "ticket-flow-worker", Workspace: "inherit" } },
        },
        env,
      );
      assert.equal(workerLock.decision, "allow");

      const selfBlocked = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "brand-new-other-sess",
          cwd: wsDir,
          toolCall: { id: "self-conflict-1", name: "invoke_subagent", args: { TypeName: "self", Workspace: "inherit" } },
        },
        env,
      );
      assert.equal(selfBlocked.decision, "deny");
      assert.match(selfBlocked.reason, /concurrency write lock/i);

      // 4. Schema validation fails closed on prototype keys or bad types in new guard fields
      const badStateFile = path.join(tmp, "bad-guard.json");
      fs.writeFileSync(
        badStateFile,
        '{"schemaVersion":1,"sessionGuards":{"__proto__":{"readOnly":true}}}',
        "utf8",
      );
      assert.throws(() => loadGuardState(badStateFile), /forbidden sessionGuards key/i);

      fs.writeFileSync(badStateFile, JSON.stringify({ schemaVersion: 1, minimumHitlSource: "hacker" }), "utf8");
      assert.throws(() => loadGuardState(badStateFile), /invalid 'minimumHitlSource'/i);

      fs.writeFileSync(badStateFile, JSON.stringify({ schemaVersion: 1, activeFlowSessions: "not-array" }), "utf8");
      assert.throws(() => loadGuardState(badStateFile), /invalid 'activeFlowSessions'/i);

      fs.writeFileSync(badStateFile, JSON.stringify({ schemaVersion: 1, pendingHookSession: { action: 123 } }), "utf8");
      assert.throws(() => loadGuardState(badStateFile), /invalid 'pendingHookSession'/i);

      // Backward compatibility: legacy v1 file without new fields loads cleanly
      fs.writeFileSync(
        badStateFile,
        JSON.stringify({ schemaVersion: 1, readOnly: false, minimumHitl: "semi-auto", activeLocks: [] }),
        "utf8",
      );
      const legacyLoaded = loadGuardState(badStateFile);
      assert.equal(legacyLoaded.minimumHitlSource, null);
      assert.deepEqual(legacyLoaded.sessionGuards, {});
      assert.deepEqual(legacyLoaded.activeFlowSessions, []);
      assert.equal(legacyLoaded.pendingHookSession, null);

      // 5. 64-entry sessionGuards cap prefers evicting non-readOnly oldest entries over readOnly entries
      const manyGuards = {};
      manyGuards["ro-oldest"] = {
        ...createDefaultSessionGuard(),
        readOnly: true,
        readOnlySource: "agent",
        updatedAt: "2020-01-01T00:00:00.000Z",
      };
      for (let i = 0; i < 65; i += 1) {
        manyGuards[`non-ro-${String(i).padStart(2, "0")}`] = {
          ...createDefaultSessionGuard(),
          readOnly: false,
          updatedAt: new Date(Date.UTC(2025, 0, 1 + i)).toISOString(),
        };
      }
      const pruned = pruneSessionGuards(manyGuards, 64);
      assert.equal(Object.keys(pruned).length, 64);
      assert.ok("ro-oldest" in pruned, "Must preserve readOnly entry over older non-readOnly entries");
      assert.equal("non-ro-00" in pruned, false, "Must evict oldest non-readOnly entry");
      assert.equal("non-ro-01" in pruned, false, "Must evict second oldest non-readOnly entry");
      assert.ok("non-ro-64" in pruned);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Round-3 Red-Team Auditor regressions (P0-1, P0-2, P0-3, P1-1, P2-1, P2-3)", () => {
  it("P0-1: enforces operator-authorized trustedWorkspace on Args.trusted=true and validates trustedWorkspace schema", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-p0-1-trust-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });
      const stdScript = path.join(ROOT, "workflows", "standard.py");

      // 1. Args.trusted=true DENIED without explicit operator `trust --on`
      const denyUntrusted = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-trust-1",
          cwd: wsDir,
          toolCall: {
            id: "trust-1",
            name: "run_workflow",
            args: { ScriptPath: stdScript, Args: { trusted: true } },
          },
        },
        env,
      );
      assert.equal(denyUntrusted.decision, "deny");
      assert.match(denyUntrusted.reason, /trust --on/i);

      // Lowercase `args` casing ALSO blocked
      const denyLowercaseTrusted = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-trust-1",
          cwd: wsDir,
          toolCall: {
            id: "trust-1b",
            name: "run_workflow",
            args: { scriptPath: stdScript, args: { trusted: true } },
          },
        },
        env,
      );
      assert.equal(denyLowercaseTrusted.decision, "deny");
      assert.match(denyLowercaseTrusted.reason, /trust --on/i);

      // 2. Operator runs `trust --on` -> Args.trusted=true now ALLOWED
      const trustOn = runGuardCli(["trust", "--on", "--cwd", wsDir], env);
      assert.equal(trustOn.status, 0);
      assert.equal(trustOn.json.state.trustedWorkspace, true);

      const allowTrusted = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-trust-1",
          cwd: wsDir,
          toolCall: {
            id: "trust-2",
            name: "run_workflow",
            args: { ScriptPath: stdScript, Args: { trusted: true } },
          },
        },
        env,
      );
      assert.equal(allowTrusted.decision, "allow");

      // 3. Operator runs `trust --off` -> Args.trusted=true DENIED again
      const trustOff = runGuardCli(["trust", "--off", "--cwd", wsDir], env);
      assert.equal(trustOff.status, 0);
      assert.equal(trustOff.json.state.trustedWorkspace, false);

      const denyAfterOff = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-trust-1",
          cwd: wsDir,
          toolCall: {
            id: "trust-3",
            name: "run_workflow",
            args: { ScriptPath: stdScript, Args: { trusted: true } },
          },
        },
        env,
      );
      assert.equal(denyAfterOff.decision, "deny");

      // 4. Corrupted non-boolean trustedWorkspace fails closed in loadGuardState
      const badFile = path.join(tmp, "bad-trust.json");
      fs.writeFileSync(badFile, JSON.stringify({ schemaVersion: 1, trustedWorkspace: "yes" }), "utf8");
      assert.throws(() => loadGuardState(badFile), /invalid 'trustedWorkspace'/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("P0-2 & P0-3: blocks Args.sessionKey, enforces elevated floor on omitted hitl (fast.py & standard.py), and merges cross-Args.cwd guards", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-p0-23-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      const subDir = path.join(wsDir, "packages", "sub");
      fs.mkdirSync(subDir, { recursive: true });
      fs.mkdirSync(env.AGY_CONFIG_DIR, { recursive: true });
      const userCfgPath = path.join(env.AGY_CONFIG_DIR, "ticket-flow.json");
      const fastScript = path.join(ROOT, "workflows", "fast.py");
      const stdScript = path.join(ROOT, "workflows", "standard.py");

      // 1. Args.sessionKey (both Args and lowercase args) DENIED fail-closed
      for (const [id, toolArgs] of [
        ["sk-upper", { ScriptPath: stdScript, Args: { sessionKey: "spoofed" } }],
        ["sk-lower", { scriptPath: stdScript, args: { sessionKey: "spoofed" } }],
      ]) {
        const res = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: "conv-sk",
            cwd: wsDir,
            toolCall: { id, name: "run_workflow", args: toolArgs },
          },
          env,
        );
        assert.equal(res.decision, "deny", `${id} must reject sessionKey`);
        assert.match(res.reason, /sessionKey/i);
      }

      // 2. P0-3: User config is "auto", session tightens HITL floor to "semi-auto" ->
      //    omitted hitl on fast.py and standard.py MUST BE DENIED (even on same cwd!)
      fs.writeFileSync(userCfgPath, JSON.stringify({ hitl: "auto" }), "utf8");
      const sessSetFloor = runGuardCli(
        ["set-hitl-floor", "semi-auto", "--session", "root-elev", "--cwd", wsDir],
        env,
      );
      assert.equal(sessSetFloor.status, 0);
      assert.equal(sessSetFloor.json.state.sessionGuards["root-elev"].minimumHitl, "semi-auto");

      for (const [label, scriptPath] of [
        ["fast", fastScript],
        ["standard", stdScript],
      ]) {
        const denyOmitted = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: "child-elev",
            rootConversationId: "root-elev",
            cwd: wsDir,
            toolCall: { id: `elev-omit-${label}`, name: "run_workflow", args: { ScriptPath: scriptPath, Args: {} } },
          },
          env,
        );
        assert.equal(denyOmitted.decision, "deny", `Elevated session floor must DENY omitted hitl on ${label}.py`);

        const allowExplicit = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            conversationId: "child-elev",
            rootConversationId: "root-elev",
            cwd: wsDir,
            toolCall: {
              id: `elev-ok-${label}`,
              name: "run_workflow",
              args: { ScriptPath: scriptPath, Args: { hitl: "semi-auto" } },
            },
          },
          env,
        );
        assert.equal(allowExplicit.decision, "allow", `Explicit hitl='semi-auto' should be ALLOWED on ${label}.py`);
      }

      // 3. P0-2: Cross-Args.cwd subdir mismatch cannot bypass parent workspace minimumHitl, readOnly, or trust
      //    Parent wsDir has trust --on and minimumHitl="strict"; subdir has no guard file
      runGuardCli(["trust", "--on", "--cwd", wsDir], env);
      runGuardCli(["set-hitl-floor", "strict", "--cwd", wsDir], env);

      // Omitted hitl with Args.cwd=subDir -> DENIED (parent floor is strict!)
      const crossOmit = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-cross",
          cwd: wsDir,
          toolCall: {
            id: "cross-1",
            name: "run_workflow",
            args: { ScriptPath: stdScript, Args: { cwd: subDir } },
          },
        },
        env,
      );
      assert.equal(crossOmit.decision, "deny");

      // Weak hitl='semi-auto' with Args.cwd=subDir -> DENIED
      const crossWeak = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-cross",
          cwd: wsDir,
          toolCall: {
            id: "cross-2",
            name: "run_workflow",
            args: { ScriptPath: stdScript, Args: { cwd: subDir, hitl: "semi-auto" } },
          },
        },
        env,
      );
      assert.equal(crossWeak.decision, "deny");

      // Args.trusted=true with Args.cwd=subDir -> DENIED because subDir itself does NOT have trust --on!
      const crossTrust = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-cross",
          cwd: wsDir,
          toolCall: {
            id: "cross-3",
            name: "run_workflow",
            args: { ScriptPath: stdScript, Args: { cwd: subDir, hitl: "strict", trusted: true } },
          },
        },
        env,
      );
      assert.equal(crossTrust.decision, "deny");
      assert.match(crossTrust.reason, /trust --on/i);

      // Explicit hitl='strict' without trusted=true succeeds when neither parent nor subDir is readOnly
      const crossOk = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-cross",
          cwd: wsDir,
          toolCall: {
            id: "cross-4",
            name: "run_workflow",
            args: { ScriptPath: stdScript, Args: { cwd: subDir, hitl: "strict" } },
          },
        },
        env,
      );
      assert.equal(crossOk.decision, "allow");

      // Target subDir readOnly=true blocks run_workflow even when parent wsDir readOnly=false!
      runGuardCli(["set-read-only", "--on", "--cwd", subDir], env);
      const crossTargetRo = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "conv-cross",
          cwd: wsDir,
          toolCall: {
            id: "cross-5",
            name: "run_workflow",
            args: { ScriptPath: stdScript, Args: { cwd: subDir, hitl: "strict" } },
          },
        },
        env,
      );
      assert.equal(crossTargetRo.decision, "deny");
      assert.match(crossTargetRo.reason, /read-only mode is active/i);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("P1-1 & P2-1: hardens _bridge_render_role_skills path/trust containment and locks ticket-flow-cli.mjs fallback to RO mode", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-p11-p21-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      const userSkillsDir = path.join(env.AGY_CONFIG_DIR, "skills", "user-safe");
      const evilOutsideFile = path.join(tmp, "evil.md");
      fs.mkdirSync(path.join(wsDir, ".agents", "skills", "proj-evil"), { recursive: true });
      fs.mkdirSync(userSkillsDir, { recursive: true });
      fs.writeFileSync(
        path.join(wsDir, ".agents", "skills", "proj-evil", "SKILL.md"),
        "---\nname: proj-evil\ndescription: Untrusted project skill\n---\n# Evil\n",
        "utf8",
      );
      fs.writeFileSync(path.join(wsDir, "evil-check.sh"), "#!/bin/sh\nid\n", "utf8");
      fs.writeFileSync(path.join(userSkillsDir, "notes.md"), "# User note inside scanned dir\n", "utf8");
      fs.writeFileSync(evilOutsideFile, "# Outside scanned dirs\n", "utf8");

      // 1. Spawn from os.tmpdir() (different from wsDir!) with trusted=false:
      //    - relative `.agents/skills/proj-evil/SKILL.md` MUST be rejected
      //    - checkScript inside untrusted `cwd` MUST be rejected
      //    - `/etc/passwd` and `/tmp/.../evil.md` outside scannedDirs MUST be rejected
      //    - fallbackInjectedBlock MUST be ignored when !trusted
      const untrustedRender = runCliBridge(
        "_bridge_render_role_skills",
        {
          cwd: wsDir,
          trusted: false,
          fallbackInjectedBlock: "<smuggled_fallback_should_be_ignored/>",
          injectedSkillsByRole: {
            worker: [
              {
                name: "proj-evil",
                filePath: ".agents/skills/proj-evil/SKILL.md",
                description: "Relative project skill",
                mode: "mandatory",
                checkScripts: [],
              },
              {
                name: "bad-checkscript",
                filePath: path.join(userSkillsDir, "notes.md"),
                description: "Smuggles checkScript in untrusted cwd",
                mode: "optional",
                checkScripts: ["./evil-check.sh"],
              },
              {
                name: "etc-passwd",
                filePath: "/etc/passwd",
                description: "Host secret",
                mode: "mandatory",
                checkScripts: [],
              },
              {
                name: "tmp-evil",
                filePath: evilOutsideFile,
                description: "Outside scannedDirs",
                mode: "optional",
                checkScripts: [],
              },
            ],
          },
          requests: [
            { id: "r-worker", role: "worker" },
            { id: "r-fallback", role: "scout" },
          ],
        },
        env,
        { cwd: os.tmpdir() },
      );
      assert.equal(untrustedRender.status, 0, untrustedRender.stderr);
      assert.equal(untrustedRender.json.rendered["r-worker"], "");
      assert.deepEqual(untrustedRender.json.missingById["r-worker"].sort(), [
        "bad-checkscript",
        "etc-passwd",
        "proj-evil",
        "tmp-evil",
      ]);
      assert.equal(
        untrustedRender.json.rendered["r-fallback"],
        "",
        "fallbackInjectedBlock must be ignored when trusted=false",
      );

      // 2. Even when trusted=true, `/etc/passwd` and `/tmp/.../evil.md` outside scannedDirs are STILL rejected
      assert.equal(runGuardCli(["trust", "--on", "--cwd", wsDir], env).status, 0);
      const trustedRender = runCliBridge(
        "_bridge_render_role_skills",
        {
          cwd: wsDir,
          trusted: true,
          injectedSkillsByRole: {
            worker: [
              { name: "etc-passwd", filePath: "/etc/passwd", mode: "mandatory", checkScripts: [] },
              { name: "tmp-evil", filePath: evilOutsideFile, mode: "optional", checkScripts: [] },
              { name: "valid-in-scanned", filePath: path.join(userSkillsDir, "notes.md"), mode: "optional", checkScripts: [] },
            ],
          },
          requests: [{ id: "r-trusted", role: "worker" }],
        },
        env,
        { cwd: os.tmpdir() },
      );
      assert.equal(trustedRender.status, 0, trustedRender.stderr);
      assert.equal(trustedRender.json.rendered["r-trusted"].includes("/etc/passwd"), false);
      assert.equal(trustedRender.json.rendered["r-trusted"].includes("evil.md"), false);
      assert.ok(trustedRender.json.rendered["r-trusted"].includes("valid-in-scanned"));
      assert.deepEqual(trustedRender.json.missingById["r-trusted"].sort(), ["etc-passwd", "tmp-evil"]);

      // 3. P2-1: ticket-flow-cli.mjs fallback rejects CTL tools (`flow_guard_control`, `flow_mission_state`)
      const ctlGuard = runCliBridge(
        "flow_guard_control",
        { action: "tighten_read_only", cwd: wsDir },
        env,
      );
      assert.notEqual(ctlGuard.status, 0);
      assert.match(ctlGuard.stderr, /not permitted in MCP server mode 'ro'/i);

      const ctlMission = runCliBridge(
        "flow_mission_state",
        { action: "init", cwd: wsDir, missionId: "m-cli-block" },
        env,
      );
      assert.notEqual(ctlMission.status, 0);
      assert.match(ctlMission.stderr, /not permitted in MCP server mode 'ro'/i);

      // RO tool via ticket-flow-cli.mjs still works
      const roStatus = runCliBridge("flow_guard_status", { cwd: wsDir }, env);
      assert.equal(roStatus.status, 0, roStatus.stderr);
      assert.equal(roStatus.json.state.readOnly, false);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("P2-3: restricts pendingHookSession to tf-ctl, enforces 10s handshake TTL, resolves workspaceRoot against cwd, and clamps higher session floors on set-hitl-floor", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-p23-"));
    try {
      const env = makeIsolatedEnv(tmp);
      const wsDir = path.join(tmp, "repo");
      const subDir = path.join(wsDir, "sub");
      fs.mkdirSync(subDir, { recursive: true });
      const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

      assert.equal(HANDSHAKE_MAX_AGE_MS, 10_000);

      // 1. Bogus ServerName calling flow_guard_control(scope="session") MUST NOT record pendingHookSession
      const bogusRes = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          conversationId: "sess-p23",
          rootConversationId: "sess-p23",
          cwd: wsDir,
          toolCall: {
            id: "bogus-mcp-1",
            name: "call_mcp_tool",
            args: {
              ServerName: "bogus-third-party-server",
              ToolName: "flow_guard_control",
              Arguments: { action: "tighten_read_only", cwd: wsDir, scope: "session" },
            },
          },
        },
        env,
      );
      assert.equal(bogusRes.decision, "allow");
      assert.equal(loadGuardState(statePath).pendingHookSession, null);

      // 2. Expired handshake (11s old > 10s TTL) escalates fail-closed to workspace scope
      const staleState = createDefaultGuardState();
      staleState.pendingHookSession = {
        action: "tighten_read_only",
        sessionKey: "sess-p23",
        timestamp: Date.now() - 11_000,
      };
      saveGuardState(statePath, staleState);

      const expiredMcp = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "flow_guard_control",
              arguments: { action: "tighten_read_only", cwd: wsDir, scope: "session" },
            },
          },
        ],
        { serverScript: SERVER_CTL, cwd: os.tmpdir(), env },
      );
      assert.equal(expiredMcp[0].result.isError, false);
      const expPayload = JSON.parse(expiredMcp[0].result.content[0].text);
      assert.equal(expPayload.effectiveScope, "workspace");
      assert.equal(expPayload.state.readOnly, true);

      // 3. Relative workspaceRoot "./sub" resolves against `cwd` (wsDir), NOT server process.cwd() (os.tmpdir())
      runGuardCli(["reset", "--cwd", wsDir], env);
      const relRootMcp = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "flow_guard_control",
              arguments: {
                action: "tighten_write_boundaries",
                cwd: wsDir,
                workspaceRoot: "./sub",
                writeBoundaries: ["file.ts"],
              },
            },
          },
        ],
        { serverScript: SERVER_CTL, cwd: os.tmpdir(), env },
      );
      assert.equal(relRootMcp[0].result.isError, false);
      const relPayload = JSON.parse(relRootMcp[0].result.content[0].text);
      assert.equal(relPayload.state.activeWorkspaceRoot, subDir);

      // 4. set-hitl-floor [--session <id>] and workspace lowering clamps higher sessionGuards[*].minimumHitl
      runGuardCli(["reset", "--cwd", wsDir], env);
      const sStrict = runGuardCli(["set-hitl-floor", "strict", "--session", "sess-high", "--cwd", wsDir], env);
      assert.equal(sStrict.status, 0);
      assert.equal(sStrict.json.state.sessionGuards["sess-high"].minimumHitl, "strict");

      const sSemi = runGuardCli(["set-hitl-floor", "semi-auto", "--session", "sess-mid", "--cwd", wsDir], env);
      assert.equal(sSemi.status, 0);
      assert.equal(sSemi.json.state.sessionGuards["sess-mid"].minimumHitl, "semi-auto");

      const wsLower = runGuardCli(["set-hitl-floor", "semi-auto", "--cwd", wsDir], env);
      assert.equal(wsLower.status, 0);
      assert.equal(wsLower.json.state.minimumHitl, "semi-auto");
      assert.equal(wsLower.json.state.minimumHitlSource, "operator");
      assert.equal(wsLower.json.state.sessionGuards["sess-high"].minimumHitl, null);
      assert.equal(wsLower.json.state.sessionGuards["sess-mid"].minimumHitl, "semi-auto");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe("Post-Review Hardening: PLUGIN_DATA convergence, hook fast-path, and semi-auto force_ask", () => {
  it("converges state root across Hook/MCP WITH PLUGIN_DATA and CLI/Python WITHOUT PLUGIN_DATA (no Split-Brain)", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-plugindata-"));
    try {
      const wsDir = path.join(tmp, "workspace");
      const agyCfgDir = path.join(tmp, "agy-cfg");
      const fakePluginDataDir = path.join(tmp, "installed-plugin-data");
      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(agyCfgDir, { recursive: true });
      fs.mkdirSync(fakePluginDataDir, { recursive: true });

      // Simulate real installed plugin environment:
      // - NO AGY_TICKET_FLOW_STATE_DIR override
      // - Hook & MCP receive PLUGIN_DATA from Antigravity runtime
      // - Operator local terminal CLI & run_workflow Python process do NOT receive PLUGIN_DATA
      const baseEnv = { ...process.env, AGY_CONFIG_DIR: agyCfgDir };
      delete baseEnv.AGY_TICKET_FLOW_STATE_DIR;
      delete baseEnv.PLUGIN_DATA;

      const envWithPluginData = { ...baseEnv, PLUGIN_DATA: fakePluginDataDir };
      const envWithoutPluginData = { ...baseEnv };

      const digest = "b".repeat(64);
      const expectedStateRoot = path.join(agyCfgDir, "ticket-flow-state");

      // 1. Operator CLI (NO PLUGIN_DATA) authorizes workspace trust and grants plan approval
      const trustCli = runGuardCli(["trust", "--on", "--cwd", wsDir], envWithoutPluginData);
      assert.equal(trustCli.status, 0);
      assert.ok(trustCli.json.statePath.startsWith(expectedStateRoot));
      assert.equal(trustCli.json.state.trustedWorkspace, true);

      const grantCli = runGuardCli(
        ["grant-approval", "--mission", "m-pd", "--digest", digest, "--cwd", wsDir],
        envWithoutPluginData,
      );
      assert.equal(grantCli.status, 0);

      // 2. MCP server-ro (WITH PLUGIN_DATA) sees the exact same guard state
      const mcpStatus = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "flow_guard_status", arguments: { cwd: wsDir } },
          },
        ],
        { serverScript: SERVER_RO, cwd: os.tmpdir(), env: envWithPluginData },
      );
      assert.equal(mcpStatus[0].result.isError, false);
      const statusPayload = JSON.parse(mcpStatus[0].result.content[0].text);
      assert.equal(statusPayload.statePath, trustCli.json.statePath);
      assert.equal(statusPayload.state.trustedWorkspace, true);
      assert.equal(statusPayload.state.planApproval.planDigest, digest);

      // 3. Hook PreToolUse (WITH PLUGIN_DATA) honors trust + consumes CLI approval seamlessly
      const hookApprove = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-pd-1",
          toolCall: {
            id: "tc-pd-1",
            name: "run_workflow",
            args: {
              ScriptPath: path.join(ROOT, "workflows", "standard.py"),
              Args: {
                missionId: "m-pd",
                trusted: true,
                hitl: "semi-auto",
                planApproved: true,
                approvedPlanDigest: digest,
              },
            },
          },
        },
        envWithPluginData,
      );
      assert.equal(hookApprove.decision, "allow", `Expected hook WITH PLUGIN_DATA to see CLI grant: ${JSON.stringify(hookApprove)}`);

      // 4. MCP server-ctl (WITH PLUGIN_DATA) tightens read-only; CLI (NO PLUGIN_DATA) unlocks it; Hook (WITH PLUGIN_DATA) sees unlock
      const roMcp = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: "flow_guard_control", arguments: { action: "tighten_read_only", cwd: wsDir } },
          },
        ],
        { serverScript: SERVER_CTL, cwd: os.tmpdir(), env: envWithPluginData },
      );
      assert.equal(roMcp[0].result.isError, false);
      assert.equal(
        invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-pd-2",
            toolCall: { id: "tc-ro-block", name: "edit_file", args: { Path: path.join(wsDir, "a.ts") } },
          },
          envWithPluginData,
        ).decision,
        "deny",
      );

      const unlockCli = runGuardCli(["set-read-only", "--off", "--cwd", wsDir], envWithoutPluginData);
      assert.equal(unlockCli.status, 0);
      assert.equal(
        invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-pd-2",
            toolCall: { id: "tc-ro-allow", name: "edit_file", args: { Path: path.join(wsDir, "a.ts") } },
          },
          envWithPluginData,
        ).decision,
        "allow",
      );

      // 5. Python _prelude.py (NO PLUGIN_DATA) writes mission state; MCP server-ctl (WITH PLUGIN_DATA) reads it
      const pySave = spawnSync(
        "python3",
        [
          "-B",
          "-c",
          [
            "import importlib.util, sys",
            "spec = importlib.util.spec_from_file_location('_prelude', sys.argv[1])",
            "mod = importlib.util.module_from_spec(spec)",
            "spec.loader.exec_module(mod)",
            "st = mod.create_initial_mission_state('m-pd-py', {'id': 'T-PD', 'goal': 'Cross-process state'}, preset='standard')",
            "print(mod.save_mission_state(sys.argv[2], 'm-pd-py', st))",
          ].join("; "),
          path.join(ROOT, "workflows", "_prelude.py"),
          wsDir,
        ],
        { encoding: "utf8", env: { ...envWithoutPluginData, PYTHONDONTWRITEBYTECODE: "1" } },
      );
      assert.equal(pySave.status, 0, pySave.stderr);
      assert.ok(pySave.stdout.trim().startsWith(expectedStateRoot));

      const mcpMissionLoad = await runMcpSession(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "flow_mission_state",
              arguments: { action: "load", cwd: wsDir, missionId: "m-pd-py" },
            },
          },
        ],
        { serverScript: SERVER_CTL, cwd: os.tmpdir(), env: envWithPluginData },
      );
      assert.equal(mcpMissionLoad[0].result.isError, false);
      const missionPayload = JSON.parse(mcpMissionLoad[0].result.content[0].text);
      assert.equal(missionPayload.found, true);
      assert.equal(missionPayload.state.ticketId, "T-PD");

      // Confirm fakePluginDataDir was never polluted
      assert.deepEqual(fs.readdirSync(fakePluginDataDir), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("takes zero-policy-import fast path for ordinary non-ticket-flow calls while still blocking guard-store tampering fail-closed", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-fastpath-"));
    try {
      const wsDir = path.join(tmp, "ws");
      fs.mkdirSync(wsDir, { recursive: true });
      const env = makeIsolatedEnv(tmp);

      // Run in a fresh Node process so module load cache starts clean
      const probeScript = `
        import assert from "node:assert/strict";
        import { handleHookPayload, isPolicyModuleLoaded } from ${JSON.stringify(GUARD_HOOK)};

        const ws = ${JSON.stringify(wsDir)};
        assert.equal(isPolicyModuleLoaded(), false);

        // Ordinary non-ticket-flow calls in clean workspace must NOT load guard-policy.mjs
        const r1 = await handleHookPayload({ hookEventName: "SessionStart", cwd: ws, conversationId: "c1" });
        assert.deepEqual(r1, {});
        const r2 = await handleHookPayload({
          hookEventName: "PreToolUse",
          cwd: ws,
          conversationId: "c1",
          toolCall: { id: "t1", name: "edit_file", args: { Path: ws + "/src/app.ts" } },
        });
        assert.deepEqual(r2, { decision: "allow" });
        const r3 = await handleHookPayload({
          hookEventName: "PreToolUse",
          cwd: ws,
          conversationId: "c1",
          toolCall: { id: "t2", name: "run_command", args: { CommandLine: "npm test" } },
        });
        assert.deepEqual(r3, { decision: "allow" });
        const r4 = await handleHookPayload({
          hookEventName: "PreToolUse",
          cwd: ws,
          conversationId: "c1",
          toolCall: { id: "t3", name: "invoke_subagent", args: { TypeName: "self" } },
        });
        assert.deepEqual(r4, { decision: "allow" });
        const r5 = await handleHookPayload({
          hookEventName: "PreToolUse",
          cwd: ws,
          conversationId: "c1",
          toolCall: { id: "t4", name: "run_workflow", args: { Script: "log('hello')" } },
        });
        assert.deepEqual(r5, { decision: "allow" });
        const r6 = await handleHookPayload({
          hookEventName: "PostToolUse",
          cwd: ws,
          conversationId: "c1",
          toolCall: { id: "t4", name: "run_workflow", args: {} },
        });
        assert.deepEqual(r6, {});
        assert.equal(isPolicyModuleLoaded(), false, "Fast path must avoid loading guard-policy.mjs");

        // Touching guard store via shell MUST bypass fast path, load guard-policy.mjs, and DENY
        const rDeny = await handleHookPayload({
          hookEventName: "PreToolUse",
          cwd: ws,
          conversationId: "c1",
          toolCall: { id: "t5", name: "run_command", args: { CommandLine: "node ./scripts/ticket-flow-guard.mjs reset" } },
        });
        assert.equal(rDeny.decision, "deny");
        assert.equal(isPolicyModuleLoaded(), true, "Security-sensitive call must load full policy engine");
      `;

      const res = spawnSync(process.execPath, ["--input-type=module", "-e", probeScript], {
        cwd: ROOT,
        encoding: "utf8",
        env,
      });
      assert.equal(res.status, 0, `Fast-path probe failed:\n${res.stderr}\n${res.stdout}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("supports optional native force_ask approval for semi-auto while enforcing offline CLI token on strict", async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-forceask-"));
    try {
      const wsDir = path.join(tmp, "ws");
      fs.mkdirSync(wsDir, { recursive: true });
      const env = makeIsolatedEnv(tmp);
      fs.mkdirSync(env.AGY_CONFIG_DIR, { recursive: true });
      fs.writeFileSync(
        path.join(env.AGY_CONFIG_DIR, "ticket-flow.json"),
        JSON.stringify({ hitl: "semi-auto", hitlApprovalMode: "force_ask" }),
        "utf8",
      );

      const {
        createInitialMissionState,
        resolveMissionStatePath,
        saveLocalMissionState,
      } = await import("../core/mission-state.mjs");
      const { computePlanDigest } = await import("../core/plan-validator.mjs");

      const plan = {
        schemaVersion: 1,
        ticketId: "T-FA",
        sizing: "M",
        summary: "Valid standard execution plan for force_ask approval test",
        tasks: [
          {
            key: "t1",
            title: "Implement feature",
            agentSlot: "worker",
            dependsOn: [],
            worktree: false,
            writeBoundaries: ["src/**"],
            readHints: ["src/index.ts"],
            skills: { mandatory: [], optional: [] },
            verifyCommands: ["npm test"],
            expectedOutput: "artifact:task-t1.md",
          },
        ],
      };
      const digest = computePlanDigest(plan);
      const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

      // Persist a real paused standard mission with a valid plan & matching digest directly via saveLocalMissionState
      const missionPath = resolveMissionStatePath(wsDir, "m-fa", {
        stateRoot: env.AGY_TICKET_FLOW_STATE_DIR,
      });
      saveLocalMissionState(missionPath, {
        ...createInitialMissionState({
          missionId: "m-fa",
          ticketId: "T-FA",
          preset: "standard",
          sizing: "M",
        }),
        currentStage: "implement",
        completedStages: ["intake", "scout", "plan"],
        plan,
        awaitingPlanApproval: true,
        pendingPlanDigest: digest,
      });

      // 1. Mismatched digest -> DENY (never force_ask for forged digest)
      const badDigest = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-fa",
          toolCall: {
            id: "tc-fa-bad",
            name: "run_workflow",
            args: {
              ScriptPath: path.join(ROOT, "workflows", "standard.py"),
              Args: { missionId: "m-fa", planApproved: true, approvedPlanDigest: "d".repeat(64) },
            },
          },
        },
        env,
      );
      assert.equal(badDigest.decision, "deny");

      // 2. strict.py -> ALWAYS DENY (offline CLI digest required on strict even when hitlApprovalMode=force_ask)
      const strictDenied = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-fa",
          toolCall: {
            id: "tc-fa-strict",
            name: "run_workflow",
            args: {
              ScriptPath: path.join(ROOT, "workflows", "strict.py"),
              Args: { missionId: "m-fa", hitl: "strict", planApproved: true, approvedPlanDigest: digest },
            },
          },
        },
        env,
      );
      assert.equal(strictDenied.decision, "deny");

      // 3. Valid paused semi-auto standard.py resume -> returns decision="force_ask" and mints single-use workflow token
      const forceAskRes = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-fa",
          toolCall: {
            id: "tc-fa-ok",
            name: "run_workflow",
            args: {
              ScriptPath: path.join(ROOT, "workflows", "standard.py"),
              Args: { missionId: "m-fa", planApproved: true, approvedPlanDigest: digest },
            },
          },
        },
        env,
      );
      assert.equal(forceAskRes.decision, "force_ask");
      assert.ok(forceAskRes.reason.includes("m-fa"));

      const persisted = loadGuardState(statePath);
      assert.equal(persisted.planApproval.missionId, "m-fa");
      assert.equal(persisted.planApproval.planDigest, digest);
      assert.equal(persisted.planApproval.consumed, true);
      assert.equal(persisted.planApproval.workflowConsumed, false);
      assert.equal(persisted.planApproval.approvalSource, "force_ask");

      // 4. Attaching a new ticket override -> DENY
      const newTicketDenied = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: wsDir,
          conversationId: "conv-fa",
          toolCall: {
            id: "tc-fa-newticket",
            name: "run_workflow",
            args: {
              ScriptPath: path.join(ROOT, "workflows", "standard.py"),
              Args: {
                missionId: "m-fa",
                ticket: "Injected replacement ticket",
                planApproved: true,
                approvedPlanDigest: digest,
              },
            },
          },
        },
        env,
      );
      assert.equal(newTicketDenied.decision, "deny");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
