# `agy-ticket-flow`

**Google Antigravity (AGY)** native plugin port of [`pi-ticket-flow`](../pi-ticket-flow/README.md).

`agy-ticket-flow` turns raw engineering tickets (inline text, Markdown files, or GitHub Issues like `gh:#123`) into a structured, evidence-gated, multi-agent delivery pipeline built natively on **Antigravity Plugins, MCP Stdio Tools, Subagents, Progressive Skills, `run_workflow` Python orchestration, and `hooks.json` runtime guardrails** — with **zero runtime `node_modules` dependencies**.

---

## Pi → Antigravity Architecture Mapping

| `pi-ticket-flow` (Pi + `pi-subagents`) | `agy-ticket-flow` (Antigravity Native) |
| --- | --- |
| Pi Package (`package.json` `pi` manifest) | Antigravity Plugin (`plugin.json`, `assets/logo.svg`, `rules/AGENTS.md`) |
| Thin TS Extension Tools (`flow_*`) | Split Zero-dependency Node ESM MCP Servers (`mcp_config.json` with `${PLUGIN_ROOT}` + `cwd` → exposed by Antigravity as `ticket-flow_tf-ro` via `mcp/server-ro.mjs` [11 read-only/deterministic tools] and `ticket-flow_tf-ctl` via `mcp/server-ctl.mjs` [2 orchestration control tools], invoked via `call_mcp_tool` or prefixed namespace `mcp_ticket-flow_tf-ro_<tool>` / `mcp_ticket-flow_tf-ctl_<tool>`, all `<= 64` chars) |
| 6 Namespaced Agents (`ticket-flow.*`) | 6 Plugin Subagents (`agents/ticket-flow-{scout,planner,worker,integrator,reviewer,redteam}.md`), all with `inheritMcp: false` (blocking user-global `~/.gemini/config/mcp_config.json` servers while keeping plugin MCP server `ticket-flow_tf-ro` accessible) |
| Read-only `grep` / `find` / `ls` / `watchdog_diff` | Plugin read-only MCP server `ticket-flow_tf-ro` (`flow_repo_files`, `flow_repo_grep`, `flow_git_diff`) + physical `tools: [read_file]` on read-only agents |
| `/ticket-flow`, `/ticket-plan`, `/ticket-redteam` prompts + 7 skills | 10 flat Progressive Skills (`skills/<name>/SKILL.md`), directly invocable via `/ticket-flow`, `/ticket-plan`, `/ticket-redteam` |
| Sandbox JS Workflows (`workflows/{fast,standard,strict}.js`) | Python `run_workflow` presets (`workflows/{fast,standard,strict}.py`) whose `_prelude.py` delegates core deterministic logic to `core/*.mjs` via `scripts/ticket-flow-cli.mjs`, with out-of-the-box HITL on `fast.py`, per-task/review dynamic skills, `taskReceipts` resume, D-02 patch export/apply + serial pre/post write-boundary audit, and multi-turn primary-workspace fix sessions |
| `launch-guard.ts` (`subagent_launch` + capability ceiling) | Defense-in-depth `hooks.json` + `hooks/guard.mjs` (zero-footprint `SessionStart`, session-scoped vs workspace-scoped `PreToolUse` matching `edit_file\|write_file\|run_command\|run_workflow\|invoke_subagent\|call_mcp_tool`, and `PostToolUse`) + hard physical tool/`inheritMcp: false` isolation + operator-only CLI `scripts/ticket-flow-guard.mjs` |
| `~/.pi/agent/ticket-flow.json` + `.pi/ticket-flow.json` | `~/.gemini/config/ticket-flow.json` + `<workspace>/.agents/ticket-flow.json` (fallback `.pi/ticket-flow.json`; ignored by default under fail-closed `trusted: false`, requires local operator `trust --on --cwd <ws>`, and can never weaken an explicit user `hitl` floor) |

---

## Installation & Quickstart

### 1. Validate the Plugin (Strict Loader Check)
```bash
cd ./agy-ticket-flow
agy plugin validate --strict --json .
```

### 2. Install into Antigravity
```bash
# Install locally into your Antigravity configuration
agy plugin install ./agy-ticket-flow
```
Or copy/symlink `./agy-ticket-flow` into a project's `.agents/plugins/ticket-flow` (workspace-scoped) or `~/.gemini/config/plugins/ticket-flow` (global).

### 3. Run Inside Antigravity
- End-to-end delivery loop:
  ```text
  /ticket-flow ./tickets/T-104.md
  /ticket-flow --preset strict --hitl strict gh:#42
  /ticket-flow --preset fast Fix off-by-one bug in pagination
  ```
  *(`--preset fast` works out of the box under default `hitl: "semi-auto"` and `"strict"`: it runs read-only Stage 0 Scout, computes a canonical scope digest, and pauses with `status: "awaiting_plan_approval"` plus a copy-pasteable `approvalCommand` before any Stage 2 edits; under `hitl: "auto"`, it executes straight through.)*
- Read-only reconnaissance & contract planning (zero code edits; uses session-scoped read-only so unrelated future chats stay unlocked):
  ```text
  /ticket-plan Add idempotency key validation to POST /orders
  ```
- Standalone fresh-context adversarial red-team audit:
  ```text
  /ticket-redteam main..HEAD
  ```

---

## Included Components

- **Plugin Manifest & Rule**: `plugin.json`, `assets/logo.svg`, `rules/AGENTS.md`
- **6 Subagents (`agents/`)** — all set `inheritMcp: false` (blocking user-global `~/.gemini/config/mcp_config.json` servers while keeping plugin MCP server `ticket-flow_tf-ro` accessible via `call_mcp_tool`):
  - `ticket-flow-scout` (read-only: `tools: [read_file]` + `ticket-flow_tf-ro`)
  - `ticket-flow-planner` (read-only: `tools: [read_file]` + `ticket-flow_tf-ro`)
  - `ticket-flow-worker` (single-writer, `writeBoundaries` bound, D-02 patch export in `workspace="branch"`)
  - `ticket-flow-integrator` (topological `git apply --check && git apply` integration + unified `change.diff`)
  - `ticket-flow-reviewer` (read-only, fresh context, evidence-driven: `tools: [read_file]` + `ticket-flow_tf-ro`)
  - `ticket-flow-redteam` (read-only, fresh context, adversarial zero-FUD: `tools: [read_file]` + `ticket-flow_tf-ro`)
- **10 Skills (`skills/`)**:
  - Entry slash commands: `ticket-flow`, `ticket-plan`, `ticket-redteam`
  - Core protocols: `ticket-intake`, `contract-planning`, `evidence-review`, `redteam-protocol`
  - Role baselines: `api-contract-design`, `test-pyramid`, `security-threat-model`
- **Split Zero-Dependency MCP Engine (`mcp_config.json`, `mcp/server-ro.mjs`, `mcp/server-ctl.mjs`, `core/*.mjs`)** — invoked via `call_mcp_tool(ServerName="ticket-flow_tf-ro" | "ticket-flow_tf-ctl", ToolName="...", Arguments={...})` or prefixed namespace:
  - **`ticket-flow_tf-ro` (`mcp_ticket-flow_tf-ro_<tool>`, 11 read-only / deterministic tools, max 43 chars <= 64)**:
    - `flow_resolve_config` (returns resolved config with fail-closed `trusted = false` default, `workflowScripts.{fast,standard,strict}`, and exact `guardCliPath`), `flow_normalize_ticket`, `flow_match_skills`, `flow_validate_plan`, `flow_arbiter_findings`, `flow_prepare_args`, `flow_guard_status`, `flow_repo_files`, `flow_repo_grep`, `flow_git_diff`, `flow_check_git_clean`
  - **`ticket-flow_tf-ctl` (`mcp_ticket-flow_tf-ctl_<tool>`, 2 orchestration control tools, max 41 chars <= 64)**:
    - `flow_mission_state` (durable mission state outside target repo)
    - `flow_guard_control` (monotonic tighten-only, e.g. `tighten_read_only` with optional `scope: "session" | "workspace"`, default `"workspace"` fail-closed; LLMs cannot unlock read-only, lower `minimumHitl`, reset guardrails, or self-grant `planDigest` approvals)
- **Operator CLIs (`scripts/`)**:
  - `scripts/ticket-flow-guard.mjs`: Operator-only local CLI for privileged guardrail mutations outside LLM reach — granting single-use digest-bound plan approvals (`grant-approval --cwd <ws> --mission <id> --digest <sha256>`), authorizing/revoking workspace trust (`trust --on|--off --cwd <ws>`), workspace/session read-only control (`set-read-only --off|--on --cwd <ws> [--session <id>]`), workspace/session HITL floor control (`set-hitl-floor <strict|semi-auto|auto> [--session <id>] --cwd <ws>`; lowering the workspace floor without `--session` clears stricter session floors), resetting guardrails, and inspecting guard status. Exact resolved commands are returned via `flow_resolve_config.guardCliPath` and every paused workflow's `approvalCommand` (no `<PLUGIN_ROOT>` placeholder guesswork).
  - `scripts/ticket-flow-cli.mjs`: Deterministic zero-token CLI bridge to `core/*.mjs` for direct operator debugging and single-source delegation from `workflows/_prelude.py`; enforces strictly read-only (`mode: "ro"`) fallback dispatch (zero guard/mission mutation via CLI bridge).
  - `scripts/validate-plan.mjs` & `scripts/build-workflows.mjs`: Standalone schema/DAG validator and deterministic workflow builder.
- **Python `run_workflow` Presets (`workflows/`)**:
  - `fast.py` (S-tier with out-of-the-box HITL: read-only Stage 0 Scout + canonical scope digest pause before Stage 2 under `semi-auto`/`strict`, straight-through under `auto`), `standard.py` (M-tier), `strict.py` (L-tier with mandatory Stage 1.5 Plan Red-Team and bounded P0 Arbiter cross-examination)
  - Built deterministically from `workflows/_prelude.py` + `workflows/templates/*.py` via `npm run build:workflows`
  - **Single-Source Node Convergence**: `workflows/_prelude.py` eliminates duplicate JS/Python config, catalog-aware plan validation, dynamic skill rendering, and fuzzy finding-dedup drift by delegating to `core/*.mjs` via `scripts/ticket-flow-cli.mjs`, while concentrating Python-only orchestration helpers (3-layer patch applier, serial Git snapshot boundary auditing, conflict-marker scanning, host-gate runner, and Stage 2 resume).
  - **Full Pipeline Wiring**: Wires per-task `task.skills` (`mandatory`/`optional`), `reviewPlan.{reviewerSkills,redteamSkills}`, Scout `affectedFiles` re-matching, `enforceMandatoryRead`, Stage 2 `taskReceipts` resume skipping, serial `workspace="inherit"` pre/post Git write-boundary verification, fail-closed `escalations`/`branchStatus == "failed"`/conflict-marker checks, copy-pasteable `approvalCommand` output on HITL pause, and a safe external default `artifactDir` under `<stateRoot>/artifacts/<wsHash>/`.
  - Fail-closed defaults: `trusted: false` by default (`trusted: true` cannot be self-asserted via `Args` alone and requires local operator `trust --on --cwd <ws>`); `preReviewCommands` (RT-05), `hitlFloor` (RT-01), and `sessionKey` are strictly forbidden in `run_workflow` `Args`; payloads are size-bounded via `flow_prepare_args` (RT-04).

---

## Security Boundary Model (D-01)

Antigravity plugin `hooks.json` (`SessionStart`, `PreToolUse` matching `edit_file|write_file|run_command|run_workflow|invoke_subagent|call_mcp_tool`, and `PostToolUse` matching `edit_file|write_file|run_command|run_workflow|invoke_subagent`) is **fail-open on hook crash or timeout** by Antigravity runtime design. Therefore `agy-ticket-flow` treats `hooks/guard.mjs` strictly as a **defense-in-depth guardrail and audit layer** — including gating `call_mcp_tool` in read-only mode to block `flow_mission_state(init|save)` and non-`ticket-flow_tf-ro` MCP servers — while anchoring hard security boundaries on the following architectural controls:

1. **Physical Tool & MCP Isolation**: Read-only agents (`scout`, `planner`, `reviewer`, `redteam`) physically declare `tools: [read_file]` and `inheritMcp: false`, and are explicitly forbidden from calling write actions on `ticket-flow_tf-ctl`. Writer agents (`worker`, `integrator`) also declare `inheritMcp: false` to block unrelated user-global write MCP servers.
2. **Antigravity 1.5.29 Subagent MCP Scope (D-03 Verified Behavior)**: Live Antigravity 1.5.29 verification confirmed that `inheritMcp: false` on plugin subagents blocks all user-global `~/.gemini/config/mcp_config.json` servers while keeping plugin-bundled servers (`ticket-flow_tf-ro`, `ticket-flow_tf-ctl`) available. In read-only mode, `hooks.json` `PreToolUse` additionally enforces `call_mcp_tool` gating (blocking `flow_mission_state(init|save)` and non-`ticket-flow_tf-ro` servers), and `ticket-flow_tf-ctl` itself contains zero guard-unbinding or approval-granting endpoints.
3. **Zero-Footprint `SessionStart` & Session-Scoped vs Workspace-Scoped Guardrails**:
   - `SessionStart` is zero-footprint: it does **not** persist default `minimumHitl: "semi-auto"` into workspace guard state, so ordinary non-ticket-flow chats can freely use inline `run_workflow(Script=...)`, third-party `ScriptPath`, and concurrent `invoke_subagent(TypeName="self")`, and user edits to `~/.gemini/config/ticket-flow.json` (e.g. `hitl: "auto"`) take effect immediately without manual `reset`.
   - `PreToolUse` enforces ticket-flow HITL floors and authentic bundled scripts (`fast.py`, `standard.py`, `strict.py`) whenever a session is an active ticket-flow session, targets a ticket-flow workflow/arg, or has an explicit workspace/session HITL floor lock.
   - `ticket-flow_tf-ctl`'s `flow_guard_control` is monotonic tighten-only and supports optional `scope: "session" | "workspace"` (default `"workspace"`, fail-closed): `/ticket-plan` and `--read-only` pass `scope: "session"`, which `PreToolUse` binds to Antigravity's trusted `rootConversationId || conversationId` / `ROOT_CONVERSATION_ID || CONVERSATION_ID` tree (covering parent + all child subagents while leaving unrelated future chats in the same workspace unlocked; if `PreToolUse` did not run, MCP fails closed by escalating `"session"` to `"workspace"`). `Args.sessionKey` is strictly forbidden so callers can never spoof session identity.
   - Workspace-wide locking/unlocking, clearing session locks (`set-read-only --off [--session <id>]`), setting workspace/session HITL floors (`set-hitl-floor <level> [--session <id>]`; lowering the workspace floor without `--session` clears stricter session floors), authorizing/revoking workspace trust (`trust --on|--off`), resetting guardrails, or issuing single-use `planDigest` approvals remains strictly operator-only via `scripts/ticket-flow-guard.mjs` (exact paths are returned in `flow_resolve_config.guardCliPath` and every paused workflow's `approvalCommand`).
4. **Operator-Authorized Workspace Trust, Host Gates & ReDoS Hardening (Fail-Closed)**: `core/config.mjs` `resolveFlowConfig` defaults fail-closed to `trusted = false`. `trusted: true` can **no longer** be self-asserted by an LLM via `run_workflow` `Args` alone — enabling trusted project-local config (`.agents/ticket-flow.json` / `.pi/ticket-flow.json`) and host `preReviewCommands` requires explicit local operator authorization via `node <guardCliPath> trust --on --cwd <workspace>` (`trust --off` to revoke), and trusted project config can never weaken an explicit user `~/.gemini/config/ticket-flow.json` `hitl` floor. Untrusted `Args` can never inject `preReviewCommands`, `hitlFloor`, or `sessionKey`; `scripts/ticket-flow-cli.mjs` enforces strictly read-only (`mode: "ro"`) fallback dispatch (zero guard/mission mutation via CLI bridge); and `core/repo-readonly.mjs` `compileSafeRegex` enforces bounded quantifier limits and a 2048-char regex line cap to prevent ReDoS backtracking.

---

## Parallel Branch Patch Export & Integration Protocol (D-02)

Because Antigravity `workspace="branch"` parallel subagents execute in isolated clones separate from the primary workspace (`cwd`), `agy-ticket-flow` uses a deterministic patch handoff protocol:

1. **Isolated Worker Patch Export**: Each parallel `ticket-flow-worker` verifies all changes fall strictly inside its disjoint `writeBoundaries`, marks newly created untracked files inside `writeBoundaries` with `git add -N`, exports a binary-safe unified patch via `git diff --binary HEAD > "<patchPath>"` to its shared `artifactDir/patches/<taskKey>.patch`, and returns `{ patchPath, baseCommit, changedFiles, branchStatus }`.
2. **Serial Boundary Audit & Fail-Closed Escalations**: Serial `workspace="inherit"` worker runs are deterministically audited against `writeBoundaries` via pre/post workspace Git diff snapshots. Across both serial and parallel execution, any non-`"None"` entry in `escalations`, `branchStatus == "failed"`, unresolved conflict, or leftover conflict marker (`<<<<<<<`, `=======`, `>>>>>>>`) halts the workflow fail-closed into a human decision memo.
3. **Topological Integration & Unified Diff**: `ticket-flow-integrator` runs in the primary workspace (`workspace="inherit"`), receives the ordered patch manifest (`{ taskKey, patchPath, baseCommit, changedFiles, applyStatus }`), verifies pre-applied lanes or applies pending patches via `git apply --check && git apply`, confirms zero conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`), runs integration verification, and produces the unified `change.diff` artifact (explicitly including untracked new files) outside the repository root.
4. **Primary-Workspace Fix Rounds**: Stage 4 fix rounds always run in the primary workspace (`workspace="inherit"`) against the integrated state.

---

## Configuration Layers

Configuration merges in strict precedence order (lowest → highest):
1. Package defaults: [`ticket-flow.default.json`](./ticket-flow.default.json)
2. User global: `~/.gemini/config/ticket-flow.json` (or `$AGY_CONFIG_DIR/ticket-flow.json`)
3. Workspace local: `<workspace>/.agents/ticket-flow.json` (fallback: `<workspace>/.pi/ticket-flow.json`) — **ignored by default (`trusted: false`, fail-closed)**; loaded only when explicitly authorized locally via `node <guardCliPath> trust --on --cwd <workspace>` (`trust --off` to revoke) and `trusted === true`, and can **never** weaken an explicit user `~/.gemini/config/ticket-flow.json` `hitl` floor
4. Per-run CLI / workflow overrides *(cannot weaken the configured HITL floor or inject untrusted `preReviewCommands`)*

Logical `modelTiers` map cleanly to Antigravity model tiers (`flash_lite`, `flash`, `pro`, `inherit`).

---

## Verification & Tests

```bash
# Verify generated workflows match _prelude.py + templates/*.py byte-for-byte
npm run check:workflows

# Run Node unit & contract tests (core engine, split MCP servers, hooks, assets)
npm run test:node

# Run Python end-to-end run_workflow harness tests (bytecode disabled via PYTHONDONTWRITEBYTECODE=1 python3 -B)
npm run test:py

# Run everything together
npm test

# Strict Antigravity plugin loader verification (0 errors, 0 warnings)
agy plugin validate --strict --json .
```
