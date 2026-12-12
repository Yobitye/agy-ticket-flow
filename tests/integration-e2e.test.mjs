import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { getPackageRoot, resolveFlowConfig } from "../core/config.mjs";
import {
  FORCE_ASK_APPROVAL_TTL_MS,
  loadGuardState,
  resolveGuardStatePath,
} from "../core/guard-policy.mjs";
import { loadLocalMissionState, resolveMissionStatePath } from "../core/mission-state.mjs";
import { computePlanDigest } from "../core/plan-validator.mjs";

const ROOT = getPackageRoot();
const SERVER_RO = path.join(ROOT, "mcp", "server-ro.mjs");
const SERVER_CTL = path.join(ROOT, "mcp", "server-ctl.mjs");
const GUARD_HOOK = path.join(ROOT, "hooks", "guard.mjs");
const GUARD_CLI = path.join(ROOT, "scripts", "ticket-flow-guard.mjs");
const CLI_BRIDGE = path.join(ROOT, "scripts", "ticket-flow-cli.mjs");
const FAST_PY = path.join(ROOT, "workflows", "fast.py");
const STANDARD_PY = path.join(ROOT, "workflows", "standard.py");
const STRICT_PY = path.join(ROOT, "workflows", "strict.py");

function makeIsolatedEnv(tmpDir, extra = {}) {
  const stateDir = path.join(tmpDir, "state");
  const agyCfgDir = path.join(tmpDir, "agy-cfg");
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(agyCfgDir, { recursive: true });
  const env = {
    ...process.env,
    AGY_TICKET_FLOW_STATE_DIR: stateDir,
    AGY_CONFIG_DIR: agyCfgDir,
    PYTHONDONTWRITEBYTECODE: "1",
    ...extra,
  };
  delete env.PLUGIN_DATA;
  return env;
}

function writeUserConfig(env, cfgObj) {
  const cfgPath = path.join(env.AGY_CONFIG_DIR, "ticket-flow.json");
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, `${JSON.stringify(cfgObj, null, 2)}\n`, "utf8");
  return cfgPath;
}

function initGitRepo(repoDir, extraFiles = {}) {
  fs.mkdirSync(path.join(repoDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(repoDir, "src", "index.ts"), "export const version = 1;\n", "utf8");
  fs.writeFileSync(path.join(repoDir, "src", "order.ts"), "export function createOrder(qty: number) { return qty; }\n", "utf8");
  for (const [relPath, content] of Object.entries(extraFiles)) {
    const abs = path.join(repoDir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  const gitEnv = { ...process.env, LC_ALL: "C" };
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.name", "E2E Tester"],
    ["config", "user.email", "e2e@example.com"],
    ["add", "-A"],
    ["commit", "-m", "initial commit"],
  ]) {
    const r = spawnSync("git", args, { cwd: repoDir, env: gitEnv, encoding: "utf8" });
    assert.equal(r.status, 0, `git ${args.join(" ")} failed:\n${r.stderr}\n${r.stdout}`);
  }
}

function runMcpSession(messages, { serverScript = SERVER_RO, cwd = ROOT, env = process.env } = {}) {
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

async function callMcpTool(serverScript, name, toolArgs, env, cwd = ROOT) {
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
  return { isError: Boolean(res.isError), text, json: parsed };
}

function invokeGuardHook(payload, env) {
  const res = spawnSync(process.execPath, [GUARD_HOOK], {
    cwd: ROOT,
    input: JSON.stringify(payload),
    encoding: "utf8",
    env,
  });
  assert.equal(res.status, 0, `guard hook failed:\nSTDERR: ${res.stderr}\nSTDOUT: ${res.stdout}`);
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

function runCliBridge(cmd, payload, env, cwd = ROOT) {
  const res = spawnSync(process.execPath, [CLI_BRIDGE, cmd, "-"], {
    cwd,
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

function runWorkflowPy(scriptPath, wfArgs, env, scenario = "default_ok", options = {}) {
  const wsDir = options.wsDir || wfArgs.cwd;
  const convId = options.conversationId || "conv-e2e-wf";
  const harness = [
    "import asyncio, contextlib, io, json, sys, textwrap",
    "from pathlib import Path",
    "sys.dont_write_bytecode = True",
    "script_path, wf_args_json, ws_dir, scenario, conv_id = sys.argv[1:6]",
    "wf_args = json.loads(wf_args_json)",
    "src = Path(script_path).read_text(encoding='utf-8')",
    "wrapped = 'async def __agy_entry__():\\n' + textwrap.indent(src, '    ') + '\\n'",
    "invocations = []",
    "review_round = {'reviewer': 0, 'redteam': 0}",
    "def phase(name): pass",
    "def log(*items): pass",
    "def handle_call(info):",
    "    role = str(info['role'] or '')",
    "    tname = str(info['type_name'] or '')",
    "    if role.startswith('Scout'):",
    "        if scenario == 'zh_review_loop':",
    "            return 'Scout context touching src/order.ts'",
    "        return 'Scout context touching src/index.ts'",
    "    if role.startswith('Planner'):",
    "        t_id = (wf_args.get('ticket') or {}).get('id') or 'T-E2E'",
    "        target_file = 'src/order.ts' if scenario == 'zh_review_loop' else 'src/index.ts'",
    "        sizing = 'L' if 'strict.py' in script_path else 'M'",
    "        return {",
    "            'ticketId': str(t_id),",
    "            'sizing': sizing,",
    "            'needPlanRedteam': False,",
    "            'sharedContractFiles': [],",
    "            'tasks': [",
    "                {",
    "                    'key': 't1',",
    "                    'title': 'Implement core change',",
    "                    'agentSlot': 'worker',",
    "                    'dependsOn': [],",
    "                    'worktree': False,",
    "                    'writeBoundaries': ['src/**'],",
    "                    'readHints': [target_file],",
    "                    'skills': {'mandatory': [], 'optional': []},",
    "                    'verifyCommands': [],",
    "                    'expectedOutput': 'artifact:t1.md',",
    "                }",
    "            ],",
    "            'reviewPlan': {'reviewerSkills': ['evidence-review'], 'redteamSkills': ['redteam-protocol']},",
    "        }",
    "    if role.startswith('Plan RedTeam'):",
    "        return {'source': 'redteam', 'verdict': 'OK', 'findings': []}",
    "    if role.startswith('Worker:'):",
    "        target_file = 'src/order.ts' if scenario == 'zh_review_loop' else 'src/index.ts'",
    "        p = Path(ws_dir) / target_file",
    "        if scenario == 'zh_review_loop':",
    "            if info['turn'] == 1:",
    "                p.write_text('export function createOrder(qty: number) { return qty + 1; }\\n', encoding='utf-8')",
    "                return {'summary': 'Initial order implementation', 'changedFiles': ['src/order.ts'], 'verificationResults': 'ok', 'skillReceipt': 'ok', 'escalations': 'None'}",
    "            p.write_text('export function createOrder(qty: number) { if (qty <= 0) throw new Error(\"bad\"); return qty; }\\n', encoding='utf-8')",
    "            return {'summary': 'Fixed all 3 genuine Chinese P0 findings', 'changedFiles': ['src/order.ts'], 'verificationResults': 'ok', 'skillReceipt': 'ok', 'escalations': 'None'}",
    "        p.write_text('export const version = 2;\\n', encoding='utf-8')",
    "        return {'summary': 'Implemented change', 'changedFiles': [target_file], 'verificationResults': 'ok', 'skillReceipt': 'ok', 'escalations': 'None'}",
    "    if role.startswith('Reviewer'):",
    "        review_round['reviewer'] += 1",
    "        if scenario == 'zh_review_loop' and review_round['reviewer'] == 1:",
    "            return {",
    "                'source': 'reviewer',",
    "                'verdict': 'BLOCK',",
    "                'findings': [",
    "                    {",
    "                        'id': 'FUD-ZH-1',",
    "                        'severity': 'P0',",
    "                        'category': 'security',",
    "                        'title': '可能存在越权风险',",
    "                        'location': 'src/order.ts:12',",
    "                        'evidence': '这里可能存在越权风险，建议关注并优化一下',",
    "                        'attackPathOrRepro': '可能存在风险',",
    "                        'blastRadius': '待评估',",
    "                        'minimalFix': '建议优化一下',",
    "                        'verification': '建议检查',",
    "                    },",
    "                    {",
    "                        'id': 'REV-ZH-1',",
    "                        'severity': 'P0',",
    "                        'category': 'security',",
    "                        'title': '订单接口未校验权限',",
    "                        'location': 'src/order.ts:20',",
    "                        'evidence': '第 20 行订单查询分支未校验调用方权限直接返回他人订单',",
    "                        'attackPathOrRepro': '普通用户传入他人 orderId 获取订单详情',",
    "                        'blastRadius': '任意用户订单信息泄露',",
    "                        'minimalFix': '在第 20 行校验订单归属用户身份',",
    "                        'verification': '单测验证越权访问返回 403',",
    "                    },",
    "                    {",
    "                        'id': 'REV-ZH-2',",
    "                        'severity': 'P0',",
    "                        'category': 'concurrency',",
    "                        'title': '已支付订单并发取消未拦截',",
    "                        'location': 'src/order.ts:42-48',",
    "                        'evidence': '第42-48行订单状态为已支付时应该拒绝取消，但当前分支直接将状态置为已取消',",
    "                        'attackPathOrRepro': '并发发送支付回调与取消订单请求触发状态覆盖',",
    "                        'blastRadius': '已支付订单被非法取消导致资损',",
    "                        'minimalFix': '在第42-48行校验订单状态并加行锁拒绝已支付取消',",
    "                        'verification': '并发单测验证已支付订单取消被拒绝',",
    "                    },",
    "                ],",
    "            }",
    "        return {'source': 'reviewer', 'verdict': 'OK', 'findings': []}",
    "    if role.startswith('RedTeam'):",
    "        review_round['redteam'] += 1",
    "        if scenario == 'zh_review_loop' and review_round['redteam'] == 1:",
    "            return {",
    "                'source': 'redteam',",
    "                'verdict': 'BLOCK',",
    "                'findings': [",
    "                    {",
    "                        'id': 'FUD-ZH-2',",
    "                        'severity': 'P0',",
    "                        'category': 'security',",
    "                        'title': '全局文件存在隐患',",
    "                        'location': '所有文件',",
    "                        'evidence': '所有文件可能存在越权与注入问题，建议全面排查',",
    "                        'attackPathOrRepro': '任意请求都可能有隐患',",
    "                        'blastRadius': '整个系统',",
    "                        'minimalFix': '建议重构',",
    "                        'verification': '全面回归',",
    "                    },",
    "                    {",
    "                        'id': 'RT-ZH-1',",
    "                        'severity': 'P0',",
    "                        'category': 'correctness',",
    "                        'title': '订单接口未校验参数',",
    "                        'location': 'src/order.ts:250',",
    "                        'evidence': '第 250 行下单分支未校验购买数量为正整数导致负数超卖',",
    "                        'attackPathOrRepro': '提交 quantity=-10 触发库存反向增加',",
    "                        'blastRadius': '库存异常与财务对账出错',",
    "                        'minimalFix': '在第 250 行校验数量必须为正整数',",
    "                        'verification': '单测验证负数下单返回 400',",
    "                    },",
    "                ],",
    "            }",
    "        return {'source': 'redteam', 'verdict': 'OK', 'findings': []}",
    "    return {'summary': f'OK {role}', 'changedFiles': [], 'verificationResults': 'ok', 'skillReceipt': 'ok', 'escalations': 'None'}",
    "class MockAgent:",
    "    def __init__(self, prompt=None, schema=None, role=None, type_name='self', workspace='inherit', model=None):",
    "        self.prompt = prompt; self.schema = schema; self.role = role; self.type_name = type_name; self.model = model",
    "        self.turns = 0; self._res = None",
    "    async def _run(self, p, s):",
    "        self.turns += 1",
    "        info = {'role': self.role, 'type_name': self.type_name, 'model': self.model, 'turn': self.turns, 'prompt': p or self.prompt or ''}",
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
    "ns = {'__builtins__': __builtins__, '__file__': script_path, 'args': wf_args, 'WORKSPACES': (ws_dir,), 'CONVERSATION_ID': conv_id, 'ROOT_CONVERSATION_ID': conv_id, 'phase': phase, 'log': log, 'agent': agent, 'parallel': parallel, 'pipeline': pipeline}",
    "exec(compile(wrapped, script_path, 'exec'), ns)",
    "buf = io.StringIO()",
    "with contextlib.redirect_stdout(buf):",
    "    asyncio.run(ns['__agy_entry__']())",
    "out = buf.getvalue().strip()",
    "print(json.dumps({'output': json.loads(out), 'invocations': invocations}, ensure_ascii=False))",
  ].join("\n");

  const res = spawnSync(
    "python3",
    ["-B", "-c", harness, scriptPath, JSON.stringify(wfArgs), wsDir, scenario, convId],
    {
      cwd: ROOT,
      encoding: "utf8",
      env: { ...env, PYTHONDONTWRITEBYTECODE: "1" },
    },
  );
  assert.equal(
    res.status,
    0,
    `Python workflow (${path.basename(scriptPath)}) failed:\nSTDERR:\n${res.stderr}\nSTDOUT:\n${res.stdout}`,
  );
  return JSON.parse(res.stdout.trim());
}

describe("TK-05 Cross-Ticket End-to-End Integration Suite", () => {
  describe("Seam 1: TK-01 × TK-02 (Operator trust, mission anti-tamper vs force_ask, prefixed MCP session read-only closure)", () => {
    it("enforces operator trust --on on server-ro & CLI bridge before loading project .agents/ticket-flow.json", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-tk01-tk02-trust-"));
      try {
        const env = makeIsolatedEnv(tmp);
        const wsDir = path.join(tmp, "repo");
        fs.mkdirSync(path.join(wsDir, ".agents"), { recursive: true });
        fs.writeFileSync(
          path.join(wsDir, ".agents", "ticket-flow.json"),
          JSON.stringify(
            {
              gates: {
                preReviewCommands: ["echo trusted-project-gate"],
                maxFixRounds: 4,
              },
            },
            null,
            2,
          ),
          "utf8",
        );

        // 1. Untrusted repo -> server-ro flow_resolve_config(trusted: true) MUST fail closed
        const deniedRo = await callMcpTool(
          SERVER_RO,
          "flow_resolve_config",
          { cwd: wsDir, trusted: true },
          env,
        );
        assert.equal(deniedRo.isError, true, "Untrusted flow_resolve_config(trusted=true) must fail closed");
        assert.match(deniedRo.text, /trust --on/i);

        // CLI bridge _bridge_resolve_config(trusted: true) MUST also fail closed
        const deniedBridge = runCliBridge(
          "_bridge_resolve_config",
          { cwd: wsDir, trusted: true },
          env,
        );
        assert.notEqual(deniedBridge.status, 0, "Untrusted CLI bridge must fail closed");
        assert.match(`${deniedBridge.stderr}\n${deniedBridge.stdout}`, /trust --on/i);

        // 2. Local operator authorizes trust via ticket-flow-guard.mjs trust --on --cwd <ws>
        const trustOn = runGuardCli(["trust", "--on", "--cwd", wsDir], env);
        assert.equal(trustOn.status, 0, trustOn.stderr);
        assert.equal(trustOn.json?.state?.trustedWorkspace, true);

        // 3. Now server-ro flow_resolve_config(trusted: true) succeeds and loads .agents/ticket-flow.json
        const allowedRo = await callMcpTool(
          SERVER_RO,
          "flow_resolve_config",
          { cwd: wsDir, trusted: true },
          env,
        );
        assert.equal(allowedRo.isError, false, allowedRo.text);
        assert.equal(allowedRo.json.config.trusted, true);
        assert.equal(allowedRo.json.config.projectConfigIgnored, false);
        assert.deepEqual(allowedRo.json.config.gates.preReviewCommands, ["echo trusted-project-gate"]);
        assert.equal(allowedRo.json.config.gates.maxFixRounds, 4);

        // CLI bridge _bridge_resolve_config(trusted: true) also succeeds after trust --on
        const allowedBridge = runCliBridge(
          "_bridge_resolve_config",
          { cwd: wsDir, trusted: true },
          env,
        );
        assert.equal(allowedBridge.status, 0, allowedBridge.stderr);
        assert.deepEqual(allowedBridge.json.config.gates.preReviewCommands, ["echo trusted-project-gate"]);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it("prevents flow_mission_state(save) from forging awaitingPlanApproval/pendingPlanDigest/plan to trick guard.mjs into force_ask", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-tk01-tk02-forge-"));
      try {
        const env = makeIsolatedEnv(tmp);
        writeUserConfig(env, { hitl: "semi-auto", hitlApprovalMode: "force_ask" });
        const wsDir = path.join(tmp, "repo");
        fs.mkdirSync(wsDir, { recursive: true });

        // Initialize mission cleanly via server-ctl
        const initRes = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          {
            action: "init",
            cwd: wsDir,
            missionId: "m-forge-force-ask",
            ticketId: "T-FORGE",
            preset: "standard",
            sizing: "M",
          },
          env,
        );
        assert.equal(initRes.isError, false, initRes.text);
        const baseState = initRes.json.state;
        const missionPath = initRes.json.statePath;
        const diskSnapshotBefore = fs.readFileSync(missionPath, "utf8");

        const forgedPlan = {
          schemaVersion: 1,
          ticketId: "T-FORGE",
          sizing: "M",
          needPlanRedteam: false,
          sharedContractFiles: [],
          tasks: [
            {
              key: "t1",
              title: "Forged task",
              agentSlot: "worker",
              dependsOn: [],
              worktree: false,
              writeBoundaries: ["src/**"],
              readHints: ["src/index.ts"],
              skills: { mandatory: [], optional: [] },
              verifyCommands: [],
              expectedOutput: "artifact:t1.md",
            },
          ],
          reviewPlan: { reviewerSkills: ["evidence-review"], redteamSkills: ["redteam-protocol"] },
        };
        const forgedDigest = computePlanDigest(forgedPlan);

        // Attempt individual & combined field forgery via server-ctl flow_mission_state(save) -> ALL MUST FAIL
        for (const [label, mutated] of [
          ["awaitingPlanApproval", { ...baseState, awaitingPlanApproval: true }],
          ["pendingPlanDigest", { ...baseState, pendingPlanDigest: forgedDigest }],
          ["plan", { ...baseState, plan: forgedPlan }],
          [
            "combined awaitingPlanApproval+pendingPlanDigest+plan",
            { ...baseState, awaitingPlanApproval: true, pendingPlanDigest: forgedDigest, plan: forgedPlan },
          ],
        ]) {
          const forgedSave = await callMcpTool(
            SERVER_CTL,
            "flow_mission_state",
            { action: "save", cwd: wsDir, missionId: "m-forge-force-ask", state: mutated },
            env,
          );
          assert.equal(forgedSave.isError, true, `server-ctl must reject forging '${label}'`);
        }

        // Disk state must remain completely untouched
        assert.equal(fs.readFileSync(missionPath, "utf8"), diskSnapshotBefore);

        // Attempting to trigger guard.mjs force_ask on that mission MUST be DENIED
        const hookRes = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-forge-1",
            toolCall: {
              id: "tc-forge-resume",
              name: "run_workflow",
              args: {
                ScriptPath: STANDARD_PY,
                Args: {
                  cwd: wsDir,
                  missionId: "m-forge-force-ask",
                  planApproved: true,
                  approvedPlanDigest: forgedDigest,
                },
              },
            },
          },
          env,
        );
        assert.equal(hookRes.decision, "deny", `Expected deny on forged resume, got: ${JSON.stringify(hookRes)}`);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it("completes session-scoped readOnly closure via prefixed mcp_ticket-flow_tf-ctl_flow_guard_control across hook + direct server-ctl bypass", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-tk01-tk02-ro-"));
      try {
        const env = makeIsolatedEnv(tmp);
        const wsDir = path.join(tmp, "repo");
        fs.mkdirSync(wsDir, { recursive: true });
        const convId = "conv-session-ro-closure";

        // Prepare a baseline mission before activating read-only so we can test save/load/resume_plan
        const baseInit = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          {
            action: "init",
            cwd: wsDir,
            missionId: "m-ro-closure",
            ticketId: "T-RO-CLOSURE",
            preset: "standard",
            sizing: "M",
          },
          env,
        );
        assert.equal(baseInit.isError, false, baseInit.text);
        const baseState = baseInit.json.state;
        const baseSnapshot = fs.readFileSync(baseInit.json.statePath, "utf8");

        // 1. PreToolUse on direct prefixed tool mcp_ticket-flow_tf-ctl_flow_guard_control(scope="session")
        const preTighten = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: convId,
            toolCall: {
              id: "tc-ro-tighten",
              name: "mcp_ticket-flow_tf-ctl_flow_guard_control",
              args: {
                action: "tighten_read_only",
                cwd: wsDir,
                scope: "session",
              },
            },
          },
          env,
        );
        assert.equal(preTighten.decision, "allow", JSON.stringify(preTighten));

        // 2. Real server-ctl completes the session-scoped read-only lock handshake
        const ctlTighten = await callMcpTool(
          SERVER_CTL,
          "flow_guard_control",
          { action: "tighten_read_only", cwd: wsDir, scope: "session" },
          env,
        );
        assert.equal(ctlTighten.isError, false, ctlTighten.text);
        assert.equal(ctlTighten.json.effectiveScope, "session");
        assert.equal(ctlTighten.json.sessionKey, convId);
        assert.equal(ctlTighten.json.state.readOnly, false, "Session lock must not flip workspace readOnly");
        assert.equal(ctlTighten.json.state.sessionGuards[convId]?.readOnly, true);

        // 3. In the locked session, guard.mjs DENIES prefixed mcp_ticket-flow_tf-ctl_flow_mission_state(save)
        const denyMissionSave = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: convId,
            toolCall: {
              id: "tc-ro-deny-save",
              name: "mcp_ticket-flow_tf-ctl_flow_mission_state",
              args: {
                action: "save",
                cwd: wsDir,
                missionId: "m-ro-closure",
                state: { ...baseState, nextReadyAction: "blocked-by-hook" },
              },
            },
          },
          env,
        );
        assert.equal(denyMissionSave.decision, "deny", JSON.stringify(denyMissionSave));

        // 4. In the locked session, guard.mjs DENIES third-party prefixed mcp_github_create_issue
        const denyThirdParty = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: convId,
            toolCall: {
              id: "tc-ro-deny-gh",
              name: "mcp_github_create_issue",
              args: { title: "Unauthorized mutation in read-only session" },
            },
          },
          env,
        );
        assert.equal(denyThirdParty.decision, "deny", JSON.stringify(denyThirdParty));

        // 5. In the locked session, guard.mjs ALLOWS read-only prefixed mcp_ticket-flow_tf-ro_flow_git_diff
        const allowRoDiff = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: convId,
            toolCall: {
              id: "tc-ro-allow-diff",
              name: "mcp_ticket-flow_tf-ro_flow_git_diff",
              args: { cwd: wsDir },
            },
          },
          env,
        );
        assert.equal(allowRoDiff.decision, "allow", JSON.stringify(allowRoDiff));

        // 6. Direct server-ctl bypass (no hook): init and save FAIL CLOSED while load & resume_plan SUCCEED
        const bypassInit = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          { action: "init", cwd: wsDir, missionId: "m-ro-bypass-new", preset: "standard" },
          env,
        );
        assert.equal(bypassInit.isError, true, "Direct server-ctl init must fail closed under session readOnly");
        assert.match(bypassInit.text, /readOnly/i);
        assert.equal(
          fs.existsSync(
            resolveMissionStatePath(wsDir, "m-ro-bypass-new", { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR }),
          ),
          false,
        );

        const bypassSave = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          {
            action: "save",
            cwd: wsDir,
            missionId: "m-ro-closure",
            state: { ...baseState, nextReadyAction: "bypass-attempt" },
          },
          env,
        );
        assert.equal(bypassSave.isError, true, "Direct server-ctl save must fail closed under session readOnly");
        assert.match(bypassSave.text, /readOnly/i);
        assert.equal(fs.readFileSync(baseInit.json.statePath, "utf8"), baseSnapshot);

        const bypassLoad = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          { action: "load", cwd: wsDir, missionId: "m-ro-closure" },
          env,
        );
        assert.equal(bypassLoad.isError, false, bypassLoad.text);
        assert.equal(bypassLoad.json.found, true);

        const bypassResumePlan = await callMcpTool(
          SERVER_CTL,
          "flow_mission_state",
          { action: "resume_plan", cwd: wsDir, missionId: "m-ro-closure" },
          env,
        );
        assert.equal(bypassResumePlan.isError, false, bypassResumePlan.text);
        assert.equal(bypassResumePlan.json.found, true);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  });

  describe("Seam 2: TK-01 × TK-04 (force_ask full lifecycle, trust parity, cross-preset strict isolation)", () => {
    it("executes full semi-auto force_ask lifecycle across standard.py pause -> PreToolUse force_ask -> standard.py resume -> PostToolUse cleanup", () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-tk01-tk04-fa-"));
      try {
        const env = makeIsolatedEnv(tmp);
        writeUserConfig(env, { hitl: "semi-auto", hitlApprovalMode: "force_ask" });
        const wsDir = path.join(tmp, "repo");
        initGitRepo(wsDir);

        const missionId = "m-fa-lifecycle";
        const convId = "conv-fa-lifecycle";
        const guardPath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

        // 1. Initial run: real standard.py runs Stage 0 + Stage 1 and pauses with real plan + pendingPlanDigest
        const pauseRun = runWorkflowPy(
          STANDARD_PY,
          {
            cwd: wsDir,
            missionId,
            ticket: { id: "T-FA-1", goal: "Implement feature via force_ask" },
          },
          env,
          "default_ok",
          { wsDir, conversationId: convId },
        );
        assert.equal(pauseRun.output.status, "awaiting_plan_approval", JSON.stringify(pauseRun.output));
        assert.equal(pauseRun.output.approvalMode, "force_ask");
        const plannerCall = pauseRun.invocations.find((i) => i.type_name === "ticket-flow-planner");
        assert.ok(plannerCall, "Stage 1 Planner must execute");
        assert.equal(plannerCall.model, "inherit", "Planner default model tier must resolve to 'inherit' at runtime");
        const pendingDigest = pauseRun.output.pendingPlanDigest;
        assert.match(pendingDigest, /^[0-9a-f]{64}$/);

        // Verify persisted mission state has real plan matching pendingPlanDigest
        const missionPath = resolveMissionStatePath(wsDir, missionId, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });
        const persisted = loadLocalMissionState(missionPath);
        assert.equal(persisted.awaitingPlanApproval, true);
        assert.equal(persisted.pendingPlanDigest, pendingDigest);
        assert.equal(computePlanDigest(persisted.plan), pendingDigest);

        // Sanity check: passing `ticket` alongside `planApproved: true` MUST be rejected fail-closed by PreToolUse
        const rejectWithTicket = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: convId,
            toolCall: {
              id: "tc-fa-with-ticket",
              name: "run_workflow",
              args: {
                ScriptPath: STANDARD_PY,
                Args: {
                  cwd: wsDir,
                  missionId,
                  ticket: { id: "T-FA-1", goal: "Re-passed ticket must fail closed" },
                  planApproved: true,
                  approvedPlanDigest: pendingDigest,
                },
              },
            },
          },
          env,
        );
        assert.equal(rejectWithTicket.decision, "deny", "Passing ticket alongside planApproved:true must be denied");

        // 2. PreToolUse validates real plan digest (with ticket omitted!) and returns decision: "force_ask"
        const preResume = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: convId,
            toolCall: {
              id: "tc-fa-resume",
              name: "run_workflow",
              args: {
                ScriptPath: STANDARD_PY,
                Args: {
                  cwd: wsDir,
                  missionId,
                  planApproved: true,
                  approvedPlanDigest: pendingDigest,
                },
              },
            },
          },
          env,
        );
        assert.equal(preResume.decision, "force_ask", JSON.stringify(preResume));

        // Verify single-use force_ask token minted with <= 45s TTL
        const guardAfterPre = loadGuardState(guardPath);
        assert.equal(guardAfterPre.planApproval?.approvalSource, "force_ask");
        assert.equal(guardAfterPre.planApproval?.missionId, missionId);
        assert.equal(guardAfterPre.planApproval?.planDigest, pendingDigest);
        assert.equal(guardAfterPre.planApproval?.workflowConsumed, false);
        const remainingMs = guardAfterPre.planApproval.expiresAt - Date.now();
        assert.ok(remainingMs > 0 && remainingMs <= FORCE_ASK_APPROVAL_TTL_MS + 1000, `Unexpected TTL: ${remainingMs}`);

        // 3. Real standard.py resumes (omitting ticket!), consumes force_ask token, executes Stage 2/3/5 -> delivered
        const resumeRun = runWorkflowPy(
          STANDARD_PY,
          {
            cwd: wsDir,
            missionId,
            planApproved: true,
            approvedPlanDigest: pendingDigest,
          },
          env,
          "default_ok",
          { wsDir, conversationId: convId },
        );
        assert.equal(resumeRun.output.status, "delivered", JSON.stringify(resumeRun.output));
        assert.equal(
          resumeRun.invocations.some((i) => String(i.role).startsWith("Scout")),
          false,
          "Scout must not re-run after approval",
        );
        assert.equal(
          resumeRun.invocations.some((i) => String(i.role).startsWith("Worker:")),
          true,
          "Stage 2 Worker must run after force_ask approval",
        );
        assert.equal(
          resumeRun.invocations.some((i) => String(i.role).startsWith("Reviewer")),
          true,
          "Stage 3b Reviewer must run",
        );
        const guardAfterWorkflow = loadGuardState(guardPath);
        assert.equal(guardAfterWorkflow.planApproval?.workflowConsumed, true);

        // 4. PostToolUse(run_workflow) cleans up the force_ask token from guard state
        invokeGuardHook(
          {
            hookEventName: "PostToolUse",
            cwd: wsDir,
            conversationId: convId,
            toolCall: {
              id: "tc-fa-resume",
              name: "run_workflow",
              args: {
                ScriptPath: STANDARD_PY,
                Args: {
                  cwd: wsDir,
                  missionId,
                  planApproved: true,
                  approvedPlanDigest: pendingDigest,
                },
              },
            },
          },
          env,
        );
        const guardAfterPost = loadGuardState(guardPath);
        assert.equal(guardAfterPost.planApproval, null, "PostToolUse must clear force_ask token");
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it("maintains strict trust parity between guard.mjs and standard.py across omitted trusted auto-inheritance, explicit Args.trusted=false opt-out, and zero-config fast.py force_ask", () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-tk01-tk04-parity-"));
      try {
        const env = makeIsolatedEnv(tmp);
        // No user config at all -> package default is hitl="semi-auto", hitlApprovalMode="force_ask"
        const wsDir = path.join(tmp, "repo");
        initGitRepo(wsDir, {
          ".agents/ticket-flow.json": JSON.stringify({ hitlApprovalMode: "cli-token" }, null, 2),
        });

        // Authorize workspace trust on disk (trustedWorkspace: true)
        const trustOn = runGuardCli(["trust", "--on", "--cwd", wsDir], env);
        assert.equal(trustOn.status, 0, trustOn.stderr);
        assert.equal(trustOn.json?.state?.trustedWorkspace, true);

        const missionId = "m-trust-parity";
        // 1. Omitted Args.trusted inherits trustedWorkspace=true -> loads project cli-token in BOTH standard.py and guard.mjs!
        const pauseInherited = runWorkflowPy(
          STANDARD_PY,
          {
            cwd: wsDir,
            missionId,
            ticket: { id: "T-PARITY", goal: "Verify hook/workflow trust parity" },
          },
          env,
          "default_ok",
          { wsDir },
        );
        assert.equal(pauseInherited.output.status, "awaiting_plan_approval");
        assert.equal(
          pauseInherited.output.approvalMode,
          "cli-token",
          "standard.py with omitted Args.trusted must inherit trustedWorkspace=true and honor project cli-token",
        );
        const digest = pauseInherited.output.pendingPlanDigest;

        const hookInherited = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-parity",
            toolCall: {
              id: "tc-parity-inherited",
              name: "run_workflow",
              args: {
                ScriptPath: STANDARD_PY,
                Args: {
                  cwd: wsDir,
                  missionId,
                  planApproved: true,
                  approvedPlanDigest: digest,
                },
              },
            },
          },
          env,
        );
        assert.equal(
          hookInherited.decision,
          "deny",
          `Hook must also inherit trusted project cli-token and deny force_ask, got: ${JSON.stringify(hookInherited)}`,
        );

        // 1b. Switching Args.trusted = false on an already-paused cli-token mission CANNOT downgrade its persisted approvalMode!
        const hookDowngradeAttempt = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-parity",
            toolCall: {
              id: "tc-parity-downgrade-denied",
              name: "run_workflow",
              args: {
                ScriptPath: STANDARD_PY,
                Args: {
                  cwd: wsDir,
                  missionId,
                  trusted: false,
                  planApproved: true,
                  approvedPlanDigest: digest,
                },
              },
            },
          },
          env,
        );
        assert.equal(
          hookDowngradeAttempt.decision,
          "deny",
          `Persisted cli-token mission must not downgrade to force_ask via Args.trusted=false, got: ${JSON.stringify(hookDowngradeAttempt)}`,
        );

        // 2. Explicit Args.trusted = false opts out of project config on a mission started untrusted -> BOTH hook & standard.py agree on package default force_ask (no infinite loop!)
        const optOutMissionId = "m-trust-parity-opt-out";
        const pauseOptOut = runWorkflowPy(
          STANDARD_PY,
          {
            cwd: wsDir,
            missionId: optOutMissionId,
            trusted: false,
            ticket: { id: "T-PARITY-OPTOUT", goal: "Verify trusted=false opt-out parity" },
          },
          env,
          "default_ok",
          { wsDir },
        );
        assert.equal(pauseOptOut.output.status, "awaiting_plan_approval");
        assert.equal(pauseOptOut.output.approvalMode, "force_ask");
        const optOutDigest = pauseOptOut.output.pendingPlanDigest;

        const hookOptOut = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-parity",
            toolCall: {
              id: "tc-parity-false",
              name: "run_workflow",
              args: {
                ScriptPath: STANDARD_PY,
                Args: {
                  cwd: wsDir,
                  missionId: optOutMissionId,
                  trusted: false,
                  planApproved: true,
                  approvedPlanDigest: optOutDigest,
                },
              },
            },
          },
          env,
        );
        assert.equal(hookOptOut.decision, "force_ask", JSON.stringify(hookOptOut));

        const optOutResume = runWorkflowPy(
          STANDARD_PY,
          {
            cwd: wsDir,
            missionId: optOutMissionId,
            trusted: false,
            planApproved: true,
            approvedPlanDigest: optOutDigest,
          },
          env,
          "default_ok",
          { wsDir },
        );
        assert.equal(optOutResume.output.status, "delivered", JSON.stringify(optOutResume.output));

        // 3. Out-of-the-box zero-config fast.py on a fresh untrusted repo uses default force_ask smoothly
        const freshRepo = path.join(tmp, "fresh-fast-repo");
        initGitRepo(freshRepo);
        const fastMissionId = "m-fast-default-fa";
        const fastPause = runWorkflowPy(
          FAST_PY,
          {
            cwd: freshRepo,
            missionId: fastMissionId,
            ticket: { id: "T-FAST-OOB", goal: "Quick personal fix with default force_ask" },
          },
          env,
          "default_ok",
          { wsDir: freshRepo },
        );
        assert.equal(fastPause.output.status, "awaiting_plan_approval");
        assert.equal(fastPause.output.approvalMode, "force_ask");
        const fastDigest = fastPause.output.pendingPlanDigest;

        const fastHookPre = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: freshRepo,
            conversationId: "conv-fast-oob",
            toolCall: {
              id: "tc-fast-oob",
              name: "run_workflow",
              args: {
                ScriptPath: FAST_PY,
                Args: {
                  cwd: freshRepo,
                  missionId: fastMissionId,
                  planApproved: true,
                  approvedPlanDigest: fastDigest,
                },
              },
            },
          },
          env,
        );
        assert.equal(fastHookPre.decision, "force_ask", JSON.stringify(fastHookPre));

        const fastDelivered = runWorkflowPy(
          FAST_PY,
          {
            cwd: freshRepo,
            missionId: fastMissionId,
            planApproved: true,
            approvedPlanDigest: fastDigest,
          },
          env,
          "default_ok",
          { wsDir: freshRepo },
        );
        assert.equal(fastDelivered.output.status, "delivered", JSON.stringify(fastDelivered.output));
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it("blocks cross-preset resume/downgrade of a paused strict.py mission via standard.py in BOTH guard.mjs and standard.py pre-flight (0 worker invocations)", () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-tk01-tk04-strict-iso-"));
      try {
        const env = makeIsolatedEnv(tmp);
        // Enable force_ask in user config so we verify strict isolation even when force_ask is configured!
        writeUserConfig(env, { hitl: "semi-auto", hitlApprovalMode: "force_ask" });
        const wsDir = path.join(tmp, "repo");
        initGitRepo(wsDir);

        const missionId = "m-strict-cross-iso";
        const strictPause = runWorkflowPy(
          STRICT_PY,
          {
            cwd: wsDir,
            missionId,
            ticket: { id: "T-STRICT-ISO", goal: "High-rigor L-tier strict mission" },
          },
          env,
          "default_ok",
          { wsDir },
        );
        assert.equal(strictPause.output.status, "awaiting_plan_approval", JSON.stringify(strictPause.output));
        assert.equal(strictPause.output.preset, "strict");
        assert.equal(strictPause.output.approvalMode, "cli-token", "strict.py must always enforce cli-token");
        const strictDigest = strictPause.output.pendingPlanDigest;
        const statePath = resolveGuardStatePath(wsDir, { stateRoot: env.AGY_TICKET_FLOW_STATE_DIR });

        // 1. Hook PreToolUse MUST DENY resuming strict mission via standard.py (with force_ask enabled!)
        const hookWithForceAsk = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-strict-iso",
            toolCall: {
              id: "tc-strict-downgrade-fa",
              name: "run_workflow",
              args: {
                ScriptPath: STANDARD_PY,
                Args: {
                  cwd: wsDir,
                  missionId,
                  planApproved: true,
                  approvedPlanDigest: strictDigest,
                },
              },
            },
          },
          env,
        );
        assert.equal(hookWithForceAsk.decision, "deny", JSON.stringify(hookWithForceAsk));
        assert.match(hookWithForceAsk.reason || "", /cross-preset|strict/i);

        // 2a. Case A: hitl="auto" (even with NO guard state file yet -> fast-path must NOT bypass!),
        //     paused strict mission -> standard.py (no planApproved) -> DENY with cross-preset reason
        assert.equal(fs.existsSync(statePath), false, "No guard state file should exist before Case A");
        writeUserConfig(env, { hitl: "auto", hitlApprovalMode: "cli-token" });
        const caseA = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-strict-case-a",
            toolCall: {
              id: "tc-strict-case-a",
              name: "run_workflow",
              args: {
                ScriptPath: STANDARD_PY,
                Args: {
                  cwd: wsDir,
                  missionId,
                },
              },
            },
          },
          env,
        );
        assert.equal(caseA.decision, "deny", JSON.stringify(caseA));
        assert.match(caseA.reason || "", /cross-preset|strict/i);

        // 2b. Case B: hitl="semi-auto", paused strict mission -> standard.py (no planApproved)
        //     -> DENY with cross-preset reason
        writeUserConfig(env, { hitl: "semi-auto", hitlApprovalMode: "cli-token" });
        const caseB = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-strict-case-b",
            toolCall: {
              id: "tc-strict-case-b",
              name: "run_workflow",
              args: {
                ScriptPath: STANDARD_PY,
                Args: {
                  cwd: wsDir,
                  missionId,
                },
              },
            },
          },
          env,
        );
        assert.equal(caseB.decision, "deny", JSON.stringify(caseB));
        assert.match(caseB.reason || "", /cross-preset|strict/i);

        // 2c. Case C: Valid operator CLI grant on paused strict mission -> standard.py with
        //     planApproved=true & matching digest MUST DENY with cross-preset reason AND leave
        //     the live CLI token unburned (consumed: false) so subsequent valid strict.py resume succeeds!
        const grantRes = runGuardCli(
          ["grant-approval", "--mission", missionId, "--digest", strictDigest, "--cwd", wsDir],
          env,
        );
        assert.equal(grantRes.status, 0, grantRes.stderr || grantRes.stdout);
        assert.equal(loadGuardState(statePath).planApproval?.consumed, false);

        const caseC = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-strict-case-c",
            toolCall: {
              id: "tc-strict-case-c",
              name: "run_workflow",
              args: {
                ScriptPath: STANDARD_PY,
                Args: {
                  cwd: wsDir,
                  missionId,
                  planApproved: true,
                  approvedPlanDigest: strictDigest,
                },
              },
            },
          },
          env,
        );
        assert.equal(caseC.decision, "deny", JSON.stringify(caseC));
        assert.match(caseC.reason || "", /cross-preset|strict/i);

        const tokenAfterCaseC = loadGuardState(statePath).planApproval;
        assert.equal(tokenAfterCaseC?.missionId, missionId);
        assert.equal(tokenAfterCaseC?.planDigest, strictDigest);
        assert.equal(
          tokenAfterCaseC?.consumed,
          false,
          "Blocked cross-preset resume via standard.py MUST NOT burn the operator's live CLI token",
        );

        // 2d. Direct standard.py pre-flight MUST block resuming the strict mission with 0 agent invocations
        const stdDowngrade = runWorkflowPy(
          STANDARD_PY,
          {
            cwd: wsDir,
            missionId,
            planApproved: true,
            approvedPlanDigest: strictDigest,
          },
          env,
          "default_ok",
          { wsDir },
        );
        assert.equal(stdDowngrade.output.status, "residual_risk", JSON.stringify(stdDowngrade.output));
        assert.equal(stdDowngrade.output.stopReason, "gate_failed");
        assert.match(stdDowngrade.output.error || "", /Refusing to resume strict mission/i);
        assert.equal(stdDowngrade.invocations.length, 0, "0 worker/agent invocations allowed on blocked cross-preset resume");

        // Verify the unburned CLI token from Case C still allows a valid strict.py resume!
        const validStrictResume = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "conv-strict-case-c",
            toolCall: {
              id: "tc-strict-case-c-valid",
              name: "run_workflow",
              args: {
                ScriptPath: STRICT_PY,
                Args: {
                  cwd: wsDir,
                  missionId,
                  planApproved: true,
                  approvedPlanDigest: strictDigest,
                },
              },
            },
          },
          env,
        );
        assert.equal(
          validStrictResume.decision,
          "allow",
          `Unburned CLI token must still succeed for strict.py: ${JSON.stringify(validStrictResume)}`,
        );
        assert.equal(loadGuardState(statePath).planApproval?.consumed, true);

        // 2e. Case D: Planned standard mission -> fast.py (no planApproved, under semi-auto AND auto)
        //     -> DENY with cross-preset reason
        const stdMissionId = "m-std-cross-iso";
        const stdPause = runWorkflowPy(
          STANDARD_PY,
          {
            cwd: wsDir,
            missionId: stdMissionId,
            ticket: { id: "T-STD-ISO", goal: "Planned standard mission blocked from fast.py" },
          },
          env,
          "default_ok",
          { wsDir },
        );
        assert.equal(stdPause.output.status, "awaiting_plan_approval", JSON.stringify(stdPause.output));
        assert.equal(stdPause.output.preset, "standard");

        for (const hitlMode of ["semi-auto", "auto"]) {
          writeUserConfig(env, { hitl: hitlMode, hitlApprovalMode: "cli-token" });
          const caseD = invokeGuardHook(
            {
              hookEventName: "PreToolUse",
              cwd: wsDir,
              conversationId: `conv-std-case-d-${hitlMode}`,
              toolCall: {
                id: `tc-std-case-d-${hitlMode}`,
                name: "run_workflow",
                args: {
                  ScriptPath: FAST_PY,
                  Args: {
                    cwd: wsDir,
                    missionId: stdMissionId,
                  },
                },
              },
            },
            env,
          );
          assert.equal(caseD.decision, "deny", `[hitl=${hitlMode}] ${JSON.stringify(caseD)}`);
          assert.match(caseD.reason || "", /cross-preset|different preset/i);
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  });

  describe("Seam 3: TK-03 × TK-04 (Pure Chinese tickets -> collision-free missionId/artifactDir -> Chinese FUD filtering & far-line P0 preservation)", () => {
    it("normalizes pure Chinese tickets via server-ro, derives collision-free missionIds/artifactDirs in standard.py, filters Chinese FUD, and preserves all genuine Chinese P0s through Stage 4 fix", async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-tk03-tk04-zh-"));
      try {
        const env = makeIsolatedEnv(tmp);
        writeUserConfig(env, { hitl: "semi-auto", hitlApprovalMode: "cli-token" });
        const wsDir = path.join(tmp, "repo");

        const ticketOrderMd = [
          "# 支持 UTF-8 导出并修复订单超卖问题",
          "",
          "## 目标",
          "修复高并发订单库存超卖问题，支持 UTF-8 文件编码导出。",
          "2026、2027 年历史订单数据需要重新汇总",
          "",
          "## 1. 验收标准",
          "1、高并发扣减库存不会出现负数超卖",
          "2、UTF-8 导出结果编码正确不乱码",
        ].join("\n");

        const ticketRefundMd = [
          "# 支付退款状态机重构（兼容 UTF-8 回调）",
          "",
          "## 目标",
          "确保重复退款回调严格幂等。",
          "",
          "## 1. 验收标准",
          "1、相同退款单号重复回调仅退款一次",
        ].join("\n");

        initGitRepo(wsDir, {
          "tickets/订单超卖修复.md": ticketOrderMd,
          "tickets/支付退款重构.md": ticketRefundMd,
        });

        // 1. Normalize BOTH pure Chinese filename tickets via real server-ro.mjs
        const normOrder = await callMcpTool(
          SERVER_RO,
          "flow_normalize_ticket",
          { input: "./tickets/订单超卖修复.md", cwd: wsDir },
          env,
        );
        assert.equal(normOrder.isError, false, normOrder.text);
        const ticketOrder = normOrder.json.ticket;

        const normRefund = await callMcpTool(
          SERVER_RO,
          "flow_normalize_ticket",
          { input: "./tickets/支付退款重构.md", cwd: wsDir },
          env,
        );
        assert.equal(normRefund.isError, false, normRefund.text);
        const ticketRefund = normRefund.json.ticket;

        // Verify neither ticket.id collides with "UTF-8"
        assert.notEqual(ticketOrder.id, "UTF-8");
        assert.notEqual(ticketRefund.id, "UTF-8");
        assert.equal(ticketOrder.id, "订单超卖修复");
        assert.equal(ticketRefund.id, "支付退款重构");

        // Verify "## 1. 验收标准" parsed properly & "2026、2027 年历史订单数据需要重新汇总" preserved intact
        assert.equal(ticketOrder.acceptanceCriteria.length, 2, JSON.stringify(ticketOrder.acceptanceCriteria));
        assert.ok(ticketOrder.acceptanceCriteria[0].includes("库存不会出现负数超卖"));
        assert.ok(ticketOrder.acceptanceCriteria[1].includes("UTF-8"));
        assert.ok(
          ticketOrder.goal.includes("2026、2027 年历史订单数据需要重新汇总"),
          `Expected intact year phrase in goal, got: ${ticketOrder.goal}`,
        );
        assert.equal(
          ticketOrder.acceptanceCriteria.some((ac) => ac.includes("2027 年历史订单数据")),
          false,
          "Must not split '2026、2027 年...' into a fake acceptance criterion bullet",
        );

        // 2. Run real workflows/standard.py on BOTH normalized tickets (omitting missionId & artifactDir!)
        const pauseOrder = runWorkflowPy(
          STANDARD_PY,
          { cwd: wsDir, ticket: ticketOrder },
          env,
          "zh_review_loop",
          { wsDir },
        );
        assert.equal(pauseOrder.output.status, "awaiting_plan_approval", JSON.stringify(pauseOrder.output));

        const pauseRefund = runWorkflowPy(
          STANDARD_PY,
          { cwd: wsDir, ticket: ticketRefund },
          env,
          "default_ok",
          { wsDir },
        );
        assert.equal(pauseRefund.output.status, "awaiting_plan_approval", JSON.stringify(pauseRefund.output));

        // Verify two distinct collision-free derived missionIds and artifactDirs
        const expectedOrderMissionId = `T-STD-${crypto.createHash("sha256").update("订单超卖修复", "utf8").digest("hex").slice(0, 8)}`;
        const expectedRefundMissionId = `T-STD-${crypto.createHash("sha256").update("支付退款重构", "utf8").digest("hex").slice(0, 8)}`;
        assert.equal(pauseOrder.output.missionId, expectedOrderMissionId);
        assert.equal(pauseRefund.output.missionId, expectedRefundMissionId);
        assert.notEqual(pauseOrder.output.missionId, pauseRefund.output.missionId);
        assert.notEqual(pauseOrder.output.missionId, "T-STD");
        assert.notEqual(pauseOrder.output.artifacts.dir, pauseRefund.output.artifacts.dir);
        assert.equal(
          pauseOrder.output.artifacts.dir.startsWith(path.resolve(wsDir)),
          false,
          "Derived artifactDir must live outside target repository",
        );

        // 3. Grant approval via operator CLI and run standard.py end-to-end on 订单超卖修复.md
        //    with Chinese FUD + two far-apart same-file Chinese P0s + legitimate "应该"/"第42-48行" P0
        const grant = runGuardCli(
          [
            "grant-approval",
            "--cwd",
            wsDir,
            "--mission",
            pauseOrder.output.missionId,
            "--digest",
            pauseOrder.output.pendingPlanDigest,
          ],
          env,
        );
        assert.equal(grant.status, 0, grant.stderr);

        const deliveredOrder = runWorkflowPy(
          STANDARD_PY,
          {
            cwd: wsDir,
            missionId: pauseOrder.output.missionId,
            planApproved: true,
            approvedPlanDigest: pauseOrder.output.pendingPlanDigest,
          },
          env,
          "zh_review_loop",
          { wsDir },
        );
        assert.equal(deliveredOrder.output.status, "delivered", JSON.stringify(deliveredOrder.output));
        assert.equal(deliveredOrder.output.fixRoundsExecuted, 1, "Stage 4 Fix Round 1 must execute for genuine Chinese P0s");

        // Inspect fix-brief-1.md and the Stage 4 Fix Worker prompt
        const fixBriefPath = path.join(deliveredOrder.output.artifacts.dir, "fix-brief-1.md");
        assert.equal(fs.existsSync(fixBriefPath), true, `Expected ${fixBriefPath} to exist`);
        const fixBrief = fs.readFileSync(fixBriefPath, "utf8");

        // Pure Chinese FUD & vague location MUST be filtered out
        assert.equal(fixBrief.includes("FUD-ZH-1"), false, "Chinese FUD finding FUD-ZH-1 must be filtered out");
        assert.equal(fixBrief.includes("这里可能存在越权风险"), false);
        assert.equal(fixBrief.includes("FUD-ZH-2"), false, "Vague location '所有文件' finding FUD-ZH-2 must be filtered out");
        assert.equal(fixBrief.includes("所有文件"), false);

        // Two far-apart same-file Chinese P0s AND legitimate '应该'/'第42-48行' P0 MUST ALL be preserved
        assert.equal(fixBrief.includes("REV-ZH-1"), true, "src/order.ts:20 finding must be preserved");
        assert.equal(fixBrief.includes("订单接口未校验权限"), true);
        assert.equal(fixBrief.includes("RT-ZH-1"), true, "src/order.ts:250 finding must NOT be deduplicated with :20");
        assert.equal(fixBrief.includes("订单接口未校验参数"), true);
        assert.equal(fixBrief.includes("REV-ZH-2"), true, "Legitimate '应该' + '第42-48行' P0 must NOT be dropped as FUD");
        assert.equal(fixBrief.includes("第42-48行"), true);

        // Verify the Stage 4 Fix Worker actually received all 3 genuine findings and zero FUD
        const workerCalls = deliveredOrder.invocations.filter((i) => String(i.role).startsWith("Worker:"));
        assert.equal(workerCalls.length, 2, "Expected initial Stage 2 Worker + Stage 4 Fix Worker turn");
        const fixWorkerPrompt = workerCalls[1].prompt;
        assert.equal(fixWorkerPrompt.includes("REV-ZH-1"), true);
        assert.equal(fixWorkerPrompt.includes("RT-ZH-1"), true);
        assert.equal(fixWorkerPrompt.includes("REV-ZH-2"), true);
        assert.equal(fixWorkerPrompt.includes("FUD-ZH-1"), false);
        assert.equal(fixWorkerPrompt.includes("FUD-ZH-2"), false);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });
  });

  describe("Seam 4: Docs & Config 4-Way Parity Assertions", () => {
    it("verifies README.md, rules/AGENTS.md, skills/ticket-flow/SKILL.md, skills/ticket-plan/SKILL.md, ticket-flow.default.json, and workflows/_dag_engine.py alignment", () => {
      const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
      const agentsMdPath = path.join(ROOT, "rules", "AGENTS.md");
      const agentsMd = fs.readFileSync(agentsMdPath, "utf8");
      const agentsBytes = fs.statSync(agentsMdPath).size;
      const ticketFlowSkill = fs.readFileSync(path.join(ROOT, "skills", "ticket-flow", "SKILL.md"), "utf8");
      const ticketPlanSkill = fs.readFileSync(path.join(ROOT, "skills", "ticket-plan", "SKILL.md"), "utf8");
      const dagEnginePy = fs.readFileSync(path.join(ROOT, "workflows", "_dag_engine.py"), "utf8");
      const standardPy = fs.readFileSync(STANDARD_PY, "utf8");
      const strictPy = fs.readFileSync(STRICT_PY, "utf8");
      const hooksJson = JSON.parse(fs.readFileSync(path.join(ROOT, "hooks.json"), "utf8"));
      const defaultCfg = JSON.parse(fs.readFileSync(path.join(ROOT, "ticket-flow.default.json"), "utf8"));

      // 1. README.md build comment, PreToolUse mcp_.* matcher sync, and honest security tradeoffs
      assert.ok(
        readme.includes("_prelude.py + _dag_engine.py + templates/*.py"),
        "README.md must reference _prelude.py + _dag_engine.py + templates/*.py",
      );
      const hookPreMatcher = hooksJson["ticket-flow-guard"].PreToolUse[0].matcher;
      assert.ok(hookPreMatcher.includes("mcp_.*"), "hooks.json PreToolUse matcher must include mcp_.*");
      assert.ok(
        readme.includes("call_mcp_tool\\|mcp_.*") || readme.includes("call_mcp_tool|mcp_.*"),
        "README.md must include mcp_.* in PreToolUse matcher description",
      );
      const hookPostMatcher = hooksJson["ticket-flow-guard"].PostToolUse[0].matcher;
      assert.equal(
        hookPostMatcher,
        "run_workflow|invoke_subagent",
        "hooks.json PostToolUse matcher must be narrowed to run_workflow|invoke_subagent",
      );
      assert.ok(
        readme.includes("`PostToolUse` matching `run_workflow|invoke_subagent`"),
        "README.md must reflect narrowed PostToolUse matcher run_workflow|invoke_subagent",
      );
      for (const [label, pattern] of [
        ["force_ask 45s TTL", /45-second TTL|45s/i],
        ["PostToolUse + PreToolUse cleanup", /PostToolUse\(run_workflow\)[\s\S]{0,160}PreToolUse/i],
        ["refuse overwrite live offline CLI token", /refuses to overwrite[\s\S]{0,80}CLI/i],
        ["real plan/fastScope digest recomputation & script-to-preset matching", /plan.*fastScope.*digest.*script-to-preset/is],
        ["strict CLI isolation", /strict.*always.*grant-approval/is],
        ["cross-preset resume protection", /Cross-Preset Resume Protection|cannot be resumed or downgraded/i],
        ["RO MCP & CLI Bridge trust enforcement", /_bridge_\*[\s\S]{0,160}trust --on/i],
        ["flow_mission_state tamper-proofing & readOnly", /flow_mission_state[\s\S]{0,200}readOnly/i],
        ["run_host_gates envelope-header parsing", /run_host_gates[\s\S]{0,200}envelope header/i],
        ["CLI init profile setup", /init <personal\|auto\|team\|strict>/i],
        ["safe && fallback chaining", /splits unquoted `&&` chains[\s\S]{0,120}shell=False/i],
      ]) {
        assert.match(readme, pattern, `README.md missing documentation for: ${label}`);
      }

      // 2. rules/AGENTS.md stays lean (1-2 KiB): trigger routing + top-level red lines only;
      //    deep audit/implementation internals belong in README.md and on-demand skills/*/SKILL.md
      assert.ok(
        agentsBytes >= 1024 && agentsBytes <= 2048,
        `rules/AGENTS.md must stay 1-2 KiB (1024..2048 bytes) to keep always-on context tax low (actual: ${agentsBytes})`,
      );
      for (const [label, pattern] of [
        ["trigger slash commands", /\/ticket-flow[\s\S]*\/ticket-plan[\s\S]*\/ticket-redteam/],
        ["progressive skill & README pointers", /skills\/\*\/SKILL\.md[\s\S]*README\.md/],
        ["split MCP servers", /ticket-flow_tf-ro[\s\S]*ticket-flow_tf-ctl/],
        ["branch & writeBoundaries isolation", /workspace="branch"[\s\S]*writeBoundaries/],
        ["session-scoped read-only tightening", /tighten_read_only[\s\S]*scope="session"/],
        ["HITL floor, omit ticket on resume, and strict CLI isolation", /HITL floor[\s\S]*grant-approval[\s\S]*Omit `"ticket"` when `"planApproved": true`/],
        ["honest fail-open hook & operator CLI boundary", /fail-open[\s\S]*tools: \[read_file\][\s\S]*inheritMcp: false[\s\S]*ticket-flow-guard\.mjs/],
        ["forbidden Args & operator trust --on", /preReviewCommands[\s\S]*hitlFloor[\s\S]*sessionKey[\s\S]*trust --on/],
        ["exact approvalCommand / guardCliPath", /approvalCommand[\s\S]*guardCliPath/],
      ]) {
        assert.match(agentsMd, pattern, `rules/AGENTS.md missing top-level routing/red-line: ${label}`);
      }
      for (const [label, forbiddenPattern] of [
        ["4 KB tail slicing detail", /4 KB|tail slicing/i],
        ["prototype-pollution detail", /prototype-pollution/i],
        ["force_ask 45s TTL detail", /45s TTL|45-second TTL/i],
        ["PLUGIN_DATA implementation detail", /PLUGIN_DATA/],
        ["internal _bridge_* detail", /_bridge_\*/],
      ]) {
        assert.doesNotMatch(
          agentsMd,
          forbiddenPattern,
          `rules/AGENTS.md should stay lean and defer internal detail (${label}) to README.md or skills/*/SKILL.md`,
        );
      }

      // 3. skills/ticket-flow/SKILL.md on-demand resume & force_ask guidance (P1-7c)
      assert.equal(
        ticketFlowSkill.includes("(without mutating ticket)"),
        false,
        "skills/ticket-flow/SKILL.md must NOT contain misleading '(without mutating ticket)'",
      );
      assert.match(
        ticketFlowSkill,
        /completely omit the [`"]?ticket[`"]? key/i,
        "skills/ticket-flow/SKILL.md must explicitly instruct omitting the ticket key on resume",
      );
      assert.match(
        ticketFlowSkill,
        /Do NOT pass the "ticket" key at all/i,
        "skills/ticket-flow/SKILL.md must warn not to pass the ticket key when planApproved: true",
      );
      assert.match(
        ticketFlowSkill,
        /hitlApprovalMode.*force_ask/i,
        "skills/ticket-flow/SKILL.md must document force_ask eligibility",
      );
      assert.match(
        ticketFlowSkill,
        /45s TTL[\s\S]{0,160}PostToolUse\(run_workflow\)[\s\S]{0,120}PreToolUse/i,
        "skills/ticket-flow/SKILL.md must document force_ask 45s TTL and residual cleanup on demand",
      );
      assert.match(
        ticketFlowSkill,
        /resume or downgrade[\s\S]{0,120}different preset/i,
        "skills/ticket-flow/SKILL.md must document cross-preset resume protection on demand",
      );

      // 4. 4-Way Planner Default Model Tier Alignment (all === "inherit")
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-e2e-4way-planner-"));
      let resolvedPlannerTier;
      try {
        const cfg = resolveFlowConfig(tmp, false, undefined, {
          userConfigPath: path.join(tmp, "nonexistent-user.json"),
        });
        resolvedPlannerTier = cfg.resolvedSlots.planner.agyModelTier;
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
      const rawDefaultPlannerTier = defaultCfg.modelTiers[defaultCfg.slots.planner.model];

      const dagMatch = dagEnginePy.match(
        /resolve_slot_cfg\(\s*wf_args\s*,\s*"planner"\s*,\s*"ticket-flow-planner"\s*,\s*"([^"]+)"\s*\)/,
      );
      assert.ok(dagMatch, "Could not locate planner resolve_slot_cfg in workflows/_dag_engine.py");
      const dagPlannerDefault = dagMatch[1];

      const stdMatch = standardPy.match(
        /resolve_slot_cfg\(\s*wf_args\s*,\s*"planner"\s*,\s*"ticket-flow-planner"\s*,\s*"([^"]+)"\s*\)/,
      );
      const strictMatch = strictPy.match(
        /resolve_slot_cfg\(\s*wf_args\s*,\s*"planner"\s*,\s*"ticket-flow-planner"\s*,\s*"([^"]+)"\s*\)/,
      );
      assert.equal(stdMatch?.[1], dagPlannerDefault, "workflows/standard.py must match _dag_engine.py");
      assert.equal(strictMatch?.[1], dagPlannerDefault, "workflows/strict.py must match _dag_engine.py");

      const flowSkillMatch = ticketFlowSkill.match(
        /`ticket-flow-planner`\s*\([^)]*`model="([^"]+)"`/,
      );
      assert.ok(flowSkillMatch, "Could not locate ticket-flow-planner model in skills/ticket-flow/SKILL.md");
      const flowSkillPlannerModel = flowSkillMatch[1];

      const planSkillMatch = ticketPlanSkill.match(
        /`ticket-flow-planner`\s*\([^)]*`model="([^"]+)"`/,
      );
      assert.ok(planSkillMatch, "Could not locate ticket-flow-planner model in skills/ticket-plan/SKILL.md");
      const planSkillPlannerModel = planSkillMatch[1];

      assert.equal(rawDefaultPlannerTier, "inherit");
      assert.equal(resolvedPlannerTier, "inherit");
      assert.equal(dagPlannerDefault, "inherit");
      assert.equal(flowSkillPlannerModel, "inherit");
      assert.equal(planSkillPlannerModel, "inherit");
      assert.deepEqual(
        [resolvedPlannerTier, dagPlannerDefault, flowSkillPlannerModel, planSkillPlannerModel],
        ["inherit", "inherit", "inherit", "inherit"],
        "All 4 planner default model tiers must align to 'inherit'",
      );
    });
  });
});
