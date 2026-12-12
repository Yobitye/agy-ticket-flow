# `agy-ticket-flow`

[English](./README.md) | **简体中文**

面向 **Google Antigravity (AGY)** 的原生多代理工单驱动研发工作流插件（零运行时 `node_modules` 依赖）。

`agy-ticket-flow` 将原始需求工单（内联描述、Markdown 文件或 GitHub Issue 如 `gh:#123`）转化为**可审批、写边界受控、证据门禁驱动、支持隔离并行与独立红队对抗审查**的端到端交付流水线，原生整合 Antigravity 插件体系（Plugins、拆分式 Stdio MCP 工具、隔离 Subagents、渐进式 Skills、`run_workflow` Python 编排与 `hooks.json` 运行时护栏）。

---

## 核心特性

- **零外部依赖**：纯 Node ESM 核心引擎（`core/*.mjs`）+ 自包含 Python 工作流脚本（`workflows/{fast,standard,strict}.py`），无需安装 `node_modules`。
- **三级预设流水线**：
  - `fast`（S 级）：只读 Stage 0 侦察 → 范围摘要审批（`semi-auto` / `strict`）→ 单 Worker 最小改动（严格写边界与禁写规则审计）→ 宿主门禁 → 独立 Reviewer 审查 → 有界修复闭环。
  - `standard`（M 级）：侦察 → 合同级 DAG 规划 → 人工审批 → 拓扑分层并行/串行实现与补丁整合 → 宿主门禁 → 独立 Reviewer + RedTeam 双审 → 有界修复闭环。
  - `strict`（L 级）：在 `standard` 基础上强制执行 Stage 1.5 计划红队评审、离线 CLI 审批令牌（禁止 `force_ask` 弱化）及 P0 争议仲裁交叉质询。
- **确定性护栏与隔离**：
  - **物理工具与 MCP 隔离**：所有 6 个子代理均声明 `inheritMcp: false`；4 个只读角色（`scout`、`planner`、`reviewer`、`redteam`）仅暴露 `tools: [read_file]` 与只读 MCP `ticket-flow_tf-ro`。
  - **零误伤会话级护栏**：`SessionStart` 零落盘，普通非 ticket-flow 对话不受影响；`/ticket-plan` 与 `--read-only` 仅锁定当前会话树，不误伤同工作区其他对话。
  - **严格写范围与补丁核验**：支持通配符（`*`、`**`、`?`、嵌套 `{a,b}`）、含方括号真实路由路径（如 `src/[id]`、`src/[...slug]`）与禁写优先规则；并行分支补丁经三层校验与实质冲突合入核验，杜绝假修复或越界写入。
  - **验证回执审计**：支持结构化 `verificationChecks` 与多命令自由文本逐条审计，非零退出码、遗漏命令或未执行命令均 fail-closed 阻断交付。
  - **默认不信任工作区配置**：项目级 `.agents/ticket-flow.json` 及 `preReviewCommands` 默认禁用，必须由本地操作员通过 `scripts/ticket-flow-guard.mjs trust --on` 显式授权。

---

## 快速上手

### 1. 克隆并校验插件

```bash
git clone https://github.com/Yobitye/agy-ticket-flow.git
cd agy-ticket-flow
agy plugin validate --strict --json .
```

### 2. 安装到 Antigravity

```bash
agy plugin install /path/to/agy-ticket-flow
agy plugin list
```

确认 `ticket-flow` 为 `enabled` 后，新开一个 Antigravity 对话即可生效。

### 3. （可选）初始化个人配置档位与仓库信任

开箱默认配置为 `hitl: "semi-auto"` + `hitlApprovalMode: "force_ask"`（Antigravity 原生交互弹窗确认，无需切终端；`strict` 档位始终强制离线 CLI 审批令牌）。你可以随时通过操作员 CLI 一键切换全局配置：

```bash
# 个人日常开发（preset=fast, hitl=semi-auto, force_ask）并信任当前仓库的门禁命令
node ./scripts/ticket-flow-guard.mjs init personal --trust --cwd <你的目标项目路径>

# 个人无暂停模式（preset=fast, hitl=auto；显式使用 --preset strict 时仍强制离线审批）
node ./scripts/ticket-flow-guard.mjs init auto --cwd <你的目标项目路径>

# 团队/规范模式（preset=standard, hitl=semi-auto, cli-token）
node ./scripts/ticket-flow-guard.mjs init team --cwd <你的目标项目路径>

# 生产/高合规模式（preset=strict, hitl=strict, cli-token）
node ./scripts/ticket-flow-guard.mjs init strict --cwd <你的目标项目路径>
```

### 4. 在 Antigravity 中使用

- **端到端工单交付**：
  ```text
  /ticket-flow ./tickets/T-104.md
  /ticket-flow --preset fast 修复分页边界 off-by-one 问题
  /ticket-flow --preset strict --hitl strict gh:#42
  ```
- **只读侦察与合同级规划（不修改任何代码）**：
  ```text
  /ticket-plan 为 POST /orders 增加幂等键校验与单元测试
  ```
- **独立上下文对抗式红队审查**：
  ```text
  /ticket-redteam main..HEAD
  ```

---

## 目录与组件结构

| 组件 | 路径 | 说明 |
| --- | --- | --- |
| 插件清单与规则 | `plugin.json`, `rules/AGENTS.md`, `ticket-flow.default.json` | Antigravity 插件元数据、行为约束与默认配置 |
| 6 个隔离 Subagent | `agents/ticket-flow-{scout,planner,worker,integrator,reviewer,redteam}.md` | 侦察、规划、单写者实现、拓扑整合、证据审查、红队对抗 |
| 10 个渐进式 Skill | `skills/*/SKILL.md` | 入口命令（`ticket-flow` / `ticket-plan` / `ticket-redteam`）及领域协议与基线 |
| 拆分式零依赖 MCP | `mcp_config.json`, `mcp/server-ro.mjs`, `mcp/server-ctl.mjs`, `core/*.mjs` | `tf-ro`（11 个只读/确定性工具）与 `tf-ctl`（2 个单调收紧编排工具） |
| 运行时护栏 Hook | `hooks.json`, `hooks/guard.mjs` | `SessionStart` / `PreToolUse` / `PostToolUse` 纵深防御与审计 |
| Python 工作流 | `workflows/{fast,standard,strict}.py` | 由 `_prelude.py` + `_dag_engine.py` + `templates/*.py` 确定性构建 |
| 操作员 CLI | `scripts/ticket-flow-guard.mjs`, `scripts/ticket-flow-cli.mjs` | 本地人工授权（审批/信任/解锁/档位配置）与单源只读桥接器 |

---

## 配置优先级

配置按从低到高严格合并（高优先级无法弱化用户显式设定的 `hitl` 下限或 `cli-token` 模式）：

1. 插件默认配置：`ticket-flow.default.json`
2. 用户全局配置：`~/.gemini/config/ticket-flow.json`（或 `$AGY_CONFIG_DIR/ticket-flow.json`）
3. 项目本地配置：`<workspace>/.agents/ticket-flow.json`（默认忽略，仅本地执行 `trust --on --cwd <workspace>` 后生效）
4. 单次调用参数（严禁注入 `preReviewCommands`、`hitlFloor`、`sessionKey`）

---

## 本地校验与测试

要求 Node.js `>= 20.0.0` 与 Python 3：

```bash
# 校验生成的 workflows/{fast,standard,strict}.py 与源码字节一致
npm run check:workflows

# 校验 plan schema 与自测
npm run validate:schemas

# 运行全量测试（工作流同步检查 + 全套 Node 测试 + 全套 Python 测试）
npm test

# Antigravity 插件严格校验
npm run validate:plugin
```

修改 `workflows/_prelude.py`、`workflows/_dag_engine.py` 或 `workflows/templates/*.py` 后，请执行 `npm run build:workflows` 重新生成入口脚本。

---

## 许可证（禁止商用 / Noncommercial Only）

本项目采用 **[PolyForm Noncommercial License 1.0.0](./LICENSE)**（SPDX：`PolyForm-Noncommercial-1.0.0`）开源发布：

- **允许用途**：个人学习、学术研究、实验测试、业余爱好项目，以及协议定义的非营利/公益/教育/科研/政府机构使用与非商业性质修改、分发。
- **严格禁止**：**任何形式的商业用途、商业化服务/托管、闭源商用集成或二次商用分发/转售**。如需商业授权，必须另行获得作者书面许可。
- **保留声明要求**：分发本项目或其衍生作品时，必须随附完整的 [LICENSE](./LICENSE) 文本（或其官方链接）及以下必要声明：

> Required Notice: Copyright 2026 Yobitye (https://github.com/Yobitye/agy-ticket-flow)
