# `agy-ticket-flow` 独立红队审计问题与整改清单（终审关闭版）

> **审计编号**：`AUD-20261211-AGY-TICKET-FLOW`  
> **初审日期**：`2026-12-11` ｜ **终审日期**：`2026-12-11`  
> **审计依据**：`task-audit/SKILL.md`（只读取证 + 本地实跑门禁 + 独立红队对抗实验）、`pi-ticket-flow`（含 RT-01~RT-08 加固基线）及 Antigravity 1.5.29 实机运行时规范  
> **最终总判定**：**`通过`**（准予安装投入使用；登记 1 条非阻断 P2 后续性能加固项）  
> **最终任务状态**：**`已验收`**

---

## 1. 问题总览与关闭进度

| 级别 | 总数 | 已关闭 | 待整改 | 编号清单 |
| --- | :---: | :---: | :---: | --- |
| **P0（停线致命）** | 5 | 5 | 0 | `F-01`, `F-02`, `F-03`, `F-04`, `F-05` |
| **P1（必改阻断）** | 6 | 6 | 0 | `F-06`, `F-07`, `F-08`, `F-09`, `F-10`, `F-11` |
| **P2（重要修复）** | 4 | 4 | 0 | `F-12`, `F-13`, `F-14`, `F-15` |
| **P3（优化建议）** | 1 | 1 | 0 | `F-16` |
| **未核（真机补验）** | 3 | 3 | 0 | `U-01`, `U-02`, `U-03` |

### 整改波次达成状态
- [x] **Wave 1（P0 架构与安全重做）**：`F-01` → `F-02` → `F-03` → `F-04` → `F-05`
- [x] **Wave 2（P1 核心契约、边界安全与去假绿测试）**：`F-06` → `F-07` → `F-08` → `F-09` → `F-10` → `F-11`
- [x] **Wave 3（P2/P3 细节清理与文档对齐）**：`F-12` → `F-13` → `F-14` → `F-15` → `F-16`
- [x] **Wave 4（Antigravity 1.5.29 真机补核 + 两轮独立红队终审）**：`U-01` → `U-02` → `U-03` → 独立 `Task Auditor` 终审签发 **`通过`（`已验收`）**

---

## 2. 架构决策落地结论

| 编号 | 决策点 | 最终落地实现 |
| --- | --- | --- |
| **D-01** | `hooks.json` 在 Antigravity 中的安全边界定位 | 将 `hooks.json` 明确为纵深防呆与审计层（并在 `README.md` 与 `rules/AGENTS.md` 诚实说明 fail-open 边界）；硬安全边界落到：① 只读子代理物理工具白名单 `tools: [read_file]` + `inheritMcp: false`；② MCP 彻底移除 LLM 自解绑/自审批接口（仅单调收紧，特权操作收口至本地操作员 CLI `scripts/ticket-flow-guard.mjs`）；③ Host 门禁仅从受信任配置读取，优先走 `call_tool("run_command", ...)`，降级路径严格 `shell=False` 且禁用 shell 元字符。 |
| **D-02** | 并行 `workspace="branch"` 变更回传协议 | 并行分支 worker 结束前在隔离克隆中将改动（含新文件 `git add -N`）导出为统一补丁 `<artifact_dir>/patches/<taskKey>.patch` 并在 `WORKER_RESULT_SCHEMA` 返回 `patchPath` / `baseCommit` / `changedFiles` / `branchStatus`（`patched \| no_changes \| failed`）；`apply_branch_patches` 以 `git apply --numstat -z` + `git apply --summary`（拦截 `mode 120000`）+ `_analyze_patch_text`（禁裸 unified diff 与二进制夹带）三层核验全路径落入 `writeBoundaries`，按拓扑顺序 `git apply --check && git apply` 落盘主工作区并交由 `integrator`（含 `standard.py`/`strict.py` 自动兜底）复核。 |
| **D-03** | MCP Server 拆分与命名策略 | 拆分为 `tf-ro`（`mcp/server-ro.mjs`，11 个只读/确定性工具，前缀后最长 43 字符 `<= 64`）与 `tf-ctl`（`mcp/server-ctl.mjs`，2 个编排工具：`flow_mission_state` + 仅单调收紧的 `flow_guard_control`，最长 41 字符），均配置 `${PLUGIN_ROOT}` 与 `cwd: "${PLUGIN_ROOT}"`。实测 Antigravity 1.5.29 下 `inheritMcp: false` 屏蔽全部用户全局 MCP，同时 `hooks.json` `PreToolUse` 新增 `call_mcp_tool` 拦截只读模式下的写操作与外部 MCP。 |

---

## 3. P0 停线级缺陷关闭记录（5/5 已关闭）

- [x] **`F-01` [P0 · 通过]** 并行 `workspace="branch"` 修改确定性补丁回传、三层越界/二进制夹带/软链防绕过校验（`git apply --numstat -z` + `--summary` + `_analyze_patch_text`）、`strict.py` 自动 `integrator` 兜底与 `primary_worker_session` 固定 `workspace="inherit"`（`workflows/_prelude.py`, `workflows/templates/{standard,strict}.py`, `tests/test_workflows.py`）。
- [x] **`F-02` [P0 · 通过]** 消除护栏三重架空：移除全部 LLM 自解绑/自授权 MCP 动作并收口至 `scripts/ticket-flow-guard.mjs`；统一状态库 `<stateRoot>/guard/<workspaceHash>.json` 消除 Split-Brain 且跨 `conversationId`/子代理一致生效；`PostToolUse` 不再清空写边界，且 `commandReferencesGuardStore` 去混淆防反斜杠/引号绕过（`core/guard-policy.mjs`, `hooks/guard.mjs`, `mcp/server*.mjs`, `scripts/ticket-flow-guard.mjs`）。
- [x] **`F-03` [P0 · 通过]** 关闭 RT-05 回归：默认 `trusted=False`，全链路拒收 `Args.preReviewCommands`，`run_host_gates` 优先走 `call_tool("run_command", ...)`、降级路径 `shell=False` 且拒收 shell 元字符，全仓 `shell=True`/`execSync` 归零（`workflows/_prelude.py`, `workflows/templates/{fast,standard,strict}.py`, `core/guard-policy.mjs`）。
- [x] **`F-04` [P0 · 通过]** 关闭全部 RT-01 绕过路径：删除 `hitlFloor`、校验 `ScriptPath` 规范真路径严格属于 `<PLUGIN_ROOT>/workflows/{standard,strict}.py`、禁止从 `Args.artifactDir` 伪造 `planApproved` 改为校验单次消费 `guard_state.planApproval`（`consumed` + `workflowConsumed`）、`SessionStart` 走 `resolveFlowConfig(cwd, false)`、`consumePlanApproval` 强绑 `missionId` 且禁附带新 `ticket`、`resolveFlowConfig` 禁止弱化配置下限（`core/guard-policy.mjs`, `core/config.mjs`, `hooks/guard.mjs`, `workflows/_prelude.py`, `workflows/templates/{fast,standard,strict}.py`）。
- [x] **`F-05` [P0 · 通过]** 关闭 RT-02 回归：`readOnly` 模式由黑名单改为严格只读白名单并拦截全部 shell 元字符/反斜杠/引号/`--ext-diff`/`--textconv`/`git -c`/`rg --pre`/`--engine`，拦截 `run_workflow`、写类 `invoke_subagent` 与非只读 `call_mcp_tool`，损坏状态文件与畸形 stdin 均 fail-closed 返回 `decision: "deny"`（exit 0）（`core/guard-policy.mjs`, `hooks/guard.mjs`, `hooks.json`, `agents/ticket-flow-*.md`）。

---

## 4. P1 必改阻断缺陷关闭记录（6/6 已关闭）

- [x] **`F-06` [P1 · 通过]** `mcp_config.json` 拆分为 `tf-ro` / `tf-ctl` 并显式配置 `${PLUGIN_ROOT}` 与 `cwd`，非插件目录及真机启动通过，`agy plugin validate --strict` 0 error / 0 warning，所有文档/代理/技能命名空间对齐。
- [x] **`F-07` [P1 · 通过]** 修复 JS/Python `boundariesOverlap` 双向前缀检查、`isUnsafePath` 花括号内 `..`/`.git` 拦截；`checkWriteBoundaryAccess` 改用单向 `matchesWriteBoundary` 堵死 3 类逃逸；真实落地 RT-06 并发写锁（申请/冲突拒/`PostToolUse` 释放/30min TTL 自动清理）。
- [x] **`F-08` [P1 · 通过]** 修复 `core/skill-index.mjs` `globToRegExp` 递归花括号编译、补齐 `*`/`?` 转义与连续 `**` 折叠。
- [x] **`F-09` [P1 · 通过]** 强化 `core/repo-readonly.mjs` `SAFE_GIT_REF_RE` 与 `--end-of-options` 防 Git 标志注入；修复 `workflows/_prelude.py` `capture_workspace_diff` 纳入未追踪新文件 unified diff 且非 Git 目录显式记录错误。
- [x] **`F-10` [P1 · 通过]** 统一 JS/Python Mission 状态存储路径与 18 字段 Schema（双向实测互通）；移植 RT-04 有界载荷裁剪 `core/workflow-args.mjs`（并暴露 `flow_prepare_args`）；JS/Python 双端对齐 `schemas/plan.schema.json` `additionalProperties: false` 与类型/symlink 校验；`standard.py` 补齐 Stage 1.5 Plan RedTeam P0 修订闭环；`strict.py` 补齐双边 Arbiter（禁单方否决、超 5 条自动升级）；`_prelude.py` 补齐 `PURE_PLACEHOLDER_EVIDENCE_RE` 与高严重级优先去重。
- [x] **`F-11` [P1 · 通过]** 彻底清除假绿与漏洞测试写法，建成 48 项全真实回归与对抗测试（Node 34 + Python 14，含真 Git 双克隆补丁合入、Python→JS MCP 跨语言读写、MCP→Hook 跨子代理联调、Antigravity 1.5.29 `U-03` 实测抓包夹具及 RT-01~RT-08 全负例，0 skipped）。

---

## 5. P2 / P3 缺陷关闭记录（5/5 已关闭）

- [x] **`F-12` [P2 · 通过]** `mcp/server.mjs` 支持任意顺序 HTTP 头（`Content-Type` 先于 `Content-Length`）、4 MiB 帧上限（`-32600`）、必填 `cwd` 校验、`flow_mission_state(save)` schema 校验且禁伪造 `planApproved: true`、`id: null` 正常回包。
- [x] **`F-13` [P2 · 通过]** `core/yaml-lite.mjs` 修复全部 5 处解析 Bug（块序列对象、双引号单遍转义、数字/流数组同行注释、空键返回 `null`）。
- [x] **`F-14` [P2 · 通过]** `core/repo-readonly.mjs` 补齐正则长度/嵌套/相邻无界量词/反向引用 ReDoS 防护与 8 KiB 单行上限；JS `computePlanDigest` 改为 Unicode code-point 排序与 Python 字节级一致；修复混合层角色分派与 `_parse_bounded_int` / 非 dict `skills` 防御性校验。
- [x] **`F-15` [P2 · 通过]** 清除 `tests/__pycache__` 且 `package.json` `test:py` 强制 `PYTHONDONTWRITEBYTECODE=1 python3 -B`；清理 `ticket-flow.default.json` 与 `_prelude.py` 死配置键并接线 `gateTimeoutMs`/`enforceMandatoryRead`/`redteamMode`；对齐 `worker.md` `branchStatus` 枚举、`planner.md` 逻辑产物路径、`ticket-flow-cli.mjs` 说明、`--sizing`、`resolvedSlots.redteam` 及 `README.md`。
- [x] **`F-16` [P3 · 通过]** `listRepoFiles` 支持工作区内合法软链并防环路与逃逸；Python workflow 改用 `try/except NameError` 兼容局部与全局作用域。

---

## 6. 真机运行时补核记录（3/3 已关闭）

- [x] **`U-01` [P1 · 通过]** 在 Antigravity 1.5.29 真机隔离工作区实跑证实 `mcp_config.json` `${PLUGIN_ROOT}` 与 `cwd` 正确展开，`ticket-flow_tf-ro` 与 `ticket-flow_tf-ctl` 非插件目录正常启动并响应，同时清理了 `agents/*.md` 中不展开 `${PLUGIN_ROOT}` 的无效内联块。
- [x] **`U-02` [P1 · 通过]** 在 Antigravity 1.5.29 真机实跑证实 `run_workflow` 可正常拉起 `mainAgent: false` 的 `ticket-flow-scout` 并返回结构化结果；实证 `inheritMcp: false` 屏蔽全部用户全局 MCP（且保留本插件 `ticket-flow_tf-ro`/`ticket-flow_tf-ctl`，已于 `README.md` 透明说明并由 `call_mcp_tool` Hook 纵深兜底）。
- [x] **`U-03` [P1 · 通过]** 在 Antigravity 1.5.29 真机挂只读抓包 Hook 实录 `SessionStart` / `PreToolUse` / `PostToolUse` 精确字段（含 `call_mcp_tool` 的 `ServerName`/`ToolName`/`Arguments` 及 `edit_file`/`write_file`/`run_command`/`run_workflow`/`invoke_subagent`），全部固化至 `tests/mcp-and-hooks.test.mjs` 并真机实测 `deny` 生效。

---

## 7. 终审准出门禁实跑结果与后续非阻断项

```bash
cd /home/yoye/杂七杂八小脑洞/agy-ticket-flow
node ./scripts/build-workflows.mjs --check          # exit 0: byte-for-byte match
node ./scripts/validate-plan.mjs --self-test        # exit 0: selfTest passed
PYTHONDONTWRITEBYTECODE=1 npm test                  # exit 0: Node 34/34 + Python 14/14 = 48/48 (0 skipped)
agy plugin validate --strict --json .               # exit 0: 0 errors, 0 warnings (6 agents, 1 hook, 2 mcpServers, 1 rule, 10 skills)
find . -name "__pycache__" -o -name "*.pyc"         # exit 0: empty (0 files)
```

### 终审登记的非阻断后续建议（不阻断验收）
- **[P2 性能加固 backlog]**：`core/repo-readonly.mjs` `compileSafeRegex` 后续可将大上限有界量词（如 `{1,9999}` ×4）视同无界量词计数，或进一步收紧 `MAX_GREP_LINE_CHARS`（如 2048），以消除 8 KiB 病理单行下极少数非相邻二次回溯。
- **[工程规范建议]**：按需在 `agy-ticket-flow/` 初始化 `.git` 仓库并打 tag `v0.1.0` 便于后续版本追踪。

---

## 8. 终审后加固与体验打磨（Post-Audit Hardening & UX Polish）

> 以下记录在 `AUD-20261211-AGY-TICKET-FLOW` 终审签发后完成的单源收敛、防误伤护栏、体验打磨与残留 P2 性能闭环（不修改上述第 1~7 节原始终审记录）。

1. **会话级 vs 工作区级护栏收敛（零误伤普通对话）**：
   - `SessionStart` 改为零落盘：不再将默认 `minimumHitl: "semi-auto"` 持久化写入工作区护栏状态，普通非 ticket-flow 对话可自由使用内联 `run_workflow(Script=...)`、第三方 `ScriptPath` 及并发 `invoke_subagent(TypeName="self")`，且修改 `~/.gemini/config/ticket-flow.json`（如 `hitl: "auto"`）立即生效，无需手动 `reset`。
   - `ticket-flow_tf-ctl` 的 `flow_guard_control` 新增可选 `scope: "session" | "workspace"`（默认 `"workspace"`，fail-closed）：`/ticket-plan` 与 `--read-only` 传入 `scope: "session"`，`PreToolUse` 将其严格绑定至 Antigravity 受信任的 `rootConversationId || conversationId` / `ROOT_CONVERSATION_ID || CONVERSATION_ID` 会话树（明确禁止传入 `Args.sessionKey`，防止会话身份伪造；覆盖父会话及全部子代理，同时不锁死同一工作区后续无关普通对话；若未经过 `PreToolUse`，MCP fail-closed 自动升级为 `"workspace"`）。
   - `PreToolUse` 仅在会话为活跃 ticket-flow 会话、命中 ticket-flow workflow/参数或存在显式工作区/会话 HITL 下限锁时强制执行 HITL 下限与官方内置脚本校验（`fast.py` / `standard.py` / `strict.py`）；工作区/会话只读控制（`set-read-only --off|--on [--session <id>]`）、工作区/会话 HITL 下限（`set-hitl-floor <level> [--session <id>]`，其中不带 `--session` 下调工作区下限时同步清除更严格的会话下限）与工作区信任授权（`trust --on|--off`）均严格收口至操作员本地 CLI `scripts/ticket-flow-guard.mjs`。
2. **`--preset fast` 开箱即用 HITL 与零占位符操作员体验**：
   - `--preset fast` 在默认 `hitl: "semi-auto"`（及 `"strict"`）下可开箱即用：先执行只读 Stage 0 Scout 并计算规范 scope digest，在 Stage 2 代码修改前以 `status: "awaiting_plan_approval"` 暂停等待操作员审批；在 `hitl: "auto"` 下直接贯穿执行。
   - `flow_resolve_config` 新增返回 `guardCliPath`（`scripts/ticket-flow-guard.mjs` 的精确绝对路径），所有暂停工作流输出均附带可直接复制执行的 `approvalCommand`（彻底消除 `<PLUGIN_ROOT>` 占位符猜测）。
3. **Python 工作流单源收敛与全链路接线闭合**：
   - `workflows/_prelude.py` 通过 `scripts/ticket-flow-cli.mjs` 将确定性配置解析、目录感知计划校验、动态技能渲染及模糊发现去重委托至单源 Node 引擎（`core/*.mjs`），消除 JS/Python 重复实现漂移，同时使 `_prelude.py` 聚焦于 Python 专属编排辅助能力（三层补丁应用器、串行 Git 快照写边界审计、冲突标记扫描、Host 门禁执行器及 Stage 2 断点续跑）。`scripts/ticket-flow-cli.mjs` 强制执行严格只读（`mode: "ro"`）降级分发，杜绝通过 CLI 桥接器修改护栏或任务状态。
   - Python 工作流全面打通：每任务 `task.skills`（`mandatory`/`optional`）、`reviewPlan.{reviewerSkills,redteamSkills}`、Scout `affectedFiles` 二次技能重匹配、`enforceMandatoryRead`、Stage 2 `taskReceipts` 断点跳过、串行 `workspace="inherit"` 前后 Git diff 写边界核验、`escalations` / `branchStatus == "failed"` / 冲突标记（`<<<<<<<`, `=======`, `>>>>>>>`）fail-closed 停机转人工决策备忘录，以及安全的外部默认 `artifactDir`（`<stateRoot>/artifacts/<wsHash>/`）。
4. **操作员授权工作区信任与残留 P2 性能项闭合**：
   - `core/config.mjs` `resolveFlowConfig` 默认参数收敛为 fail-closed `trusted = false`；**LLM 不可再仅通过 `run_workflow` `Args` 自行声明 `trusted: true`** —— 启用受信任项目配置与 `preReviewCommands` 必须经本地操作员显式授权 `node <guardCliPath> trust --on --cwd <workspace>`（可经 `trust --off` 撤销），且受信任项目配置永远不能弱化用户 `~/.gemini/config/ticket-flow.json` 中显式配置的 `hitl` 下限。
   - `core/repo-readonly.mjs` `compileSafeRegex` 闭合第 7 节登记的非阻断 P2 ReDoS backlog 项（增加有界量词上限控制并将正则单行上限收紧至 2048 字符）。
   - 完善 `.gitignore` 以忽略临时文件、字节码与本地草稿目录，便于干净初始化仓库。
