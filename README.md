# `agy-ticket-flow`

**English** | [简体中文](./README.zh-CN.md)

**Google Antigravity (AGY)** native plugin port of `pi-ticket-flow`.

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
| `launch-guard.ts` (`subagent_launch` + capability ceiling) | Defense-in-depth `hooks.json` + `hooks/guard.mjs` (zero-footprint `SessionStart`, session-scoped vs workspace-scoped `PreToolUse` matching `edit_file\|write_file\|run_command\|run_workflow\|invoke_subagent\|call_mcp_tool\|mcp_.*`, and `PostToolUse` matching `run_workflow\|invoke_subagent`) + hard physical tool/`inheritMcp: false` isolation + operator-only CLI `scripts/ticket-flow-guard.mjs` |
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
# Clone from GitHub and install locally into your Antigravity configuration
git clone https://github.com/Yobitye/agy-ticket-flow.git
agy plugin install ./agy-ticket-flow
```
Or copy/symlink `./agy-ticket-flow` into a project's `.agents/plugins/ticket-flow` (workspace-scoped) or `~/.gemini/config/plugins/ticket-flow` (global).

### 3. Optional Quick Profile Setup (`personal` / `auto` / `team` / `strict`)
Out of the box, `agy-ticket-flow` defaults to `hitl: "semi-auto"` with **native interactive `hitlApprovalMode: "force_ask"`** (so `fast` / `standard` confirm Stage 2 via Antigravity's native UI prompt without switching terminals, while `strict` and `strict.py` **always** enforce offline CLI `grant-approval`). You can switch user-global profiles anytime in one command (merging non-destructively into `~/.gemini/config/ticket-flow.json`, with optional `--trust` to authorize the current repo):
```bash
# Personal daily dev (preset=fast, hitl=semi-auto, hitlApprovalMode=force_ask) + trust current repo
node ./scripts/ticket-flow-guard.mjs init personal --trust --cwd <workspace>

# Zero-pause solo dev (preset=fast, hitl=auto; --preset strict still enforces offline CLI approval)
node ./scripts/ticket-flow-guard.mjs init auto --cwd <workspace>

# Team / compliance mode (preset=standard, hitl=semi-auto, hitlApprovalMode=cli-token)
node ./scripts/ticket-flow-guard.mjs init team --cwd <workspace>

# Production / high-compliance mode (preset=strict, hitl=strict, hitlApprovalMode=cli-token)
node ./scripts/ticket-flow-guard.mjs init strict --cwd <workspace>
```

### 4. Run Inside Antigravity
- End-to-end delivery loop:
  ```text
  /ticket-flow ./tickets/T-104.md
  /ticket-flow --preset strict --hitl strict gh:#42
  /ticket-flow --preset fast Fix off-by-one bug in pagination
  ```
  *(`--preset fast` works out of the box under default `hitl: "semi-auto"` + `hitlApprovalMode: "force_ask"`: it runs read-only Stage 0 Scout, computes a canonical scope digest, and pauses with `status: "awaiting_plan_approval"` so you can approve Stage 2 via Antigravity's native confirmation prompt without copying CLI commands — with an optional `approvalCommand` fallback, or straight-through under `hitl: "auto"`.)*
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
    - `flow_resolve_config` (returns resolved config — inheriting operator `trust --on` when `trusted` is omitted while remaining fail-closed `false` on untrusted workspaces — plus `workflowScripts.{fast,standard,strict}` and exact `guardCliPath`), `flow_normalize_ticket`, `flow_match_skills`, `flow_validate_plan`, `flow_arbiter_findings`, `flow_prepare_args`, `flow_guard_status`, `flow_repo_files`, `flow_repo_grep`, `flow_git_diff`, `flow_check_git_clean`
  - **`ticket-flow_tf-ctl` (`mcp_ticket-flow_tf-ctl_<tool>`, 2 orchestration control tools, max 41 chars <= 64)**:
    - `flow_mission_state` (durable mission state outside target repo)
    - `flow_guard_control` (monotonic tighten-only, e.g. `tighten_read_only` with optional `scope: "session" | "workspace"`, default `"workspace"` fail-closed; LLMs cannot unlock read-only, lower `minimumHitl`, reset guardrails, or self-grant `planDigest` approvals)
- **Operator CLIs (`scripts/`)**:
  - `scripts/ticket-flow-guard.mjs`: Operator-only local CLI for privileged guardrail & profile mutations outside LLM reach — one-command profile setup (`init <personal|auto|team|strict> [--trust] [--force] [--cwd <ws>]`), granting single-use digest-bound plan approvals (`grant-approval --cwd <ws> --mission <id> --digest <sha256>`), authorizing/revoking workspace trust (`trust --on|--off --cwd <ws>`), workspace/session read-only control (`set-read-only --off|--on --cwd <ws> [--session <id>]`), workspace/session HITL floor control (`set-hitl-floor <strict|semi-auto|auto> [--session <id>] --cwd <ws>`; lowering the workspace floor without `--session` clears stricter session floors), resetting guardrails, and inspecting guard status. Exact resolved commands are returned via `flow_resolve_config.guardCliPath` and every paused workflow's `approvalCommand` (no `<PLUGIN_ROOT>` placeholder guesswork).
  - `scripts/ticket-flow-cli.mjs`: Deterministic zero-token CLI bridge to `core/*.mjs` for direct operator debugging and single-source delegation from `workflows/_prelude.py`; enforces strictly read-only (`mode: "ro"`) fallback dispatch (zero guard/mission mutation via CLI bridge).
  - `scripts/validate-plan.mjs` & `scripts/build-workflows.mjs`: Standalone schema/DAG validator and deterministic workflow builder.
- **Python `run_workflow` Presets (`workflows/`)**:
  - `fast.py` (S-tier with out-of-the-box HITL: read-only Stage 0 Scout + canonical scope digest pause before Stage 2 under `semi-auto`/`strict`, straight-through under `auto`), `standard.py` (M-tier), `strict.py` (L-tier with mandatory Stage 1.5 Plan Red-Team and bounded P0 Arbiter cross-examination)
  - Built deterministically from `workflows/_prelude.py` + `workflows/_dag_engine.py` (shared DAG engine for `standard`/`strict`) + `workflows/templates/*.py` via `npm run build:workflows`
  - **Single-Source Node Convergence**: `workflows/_prelude.py` eliminates duplicate JS/Python config, catalog-aware plan validation, dynamic skill rendering, and fuzzy finding-dedup drift by delegating to `core/*.mjs` via `scripts/ticket-flow-cli.mjs`, while concentrating Python-only orchestration helpers (3-layer patch applier, serial Git snapshot boundary auditing, conflict-marker scanning, fail-closed host-gate runner with `manage_task` polling for >10s background tasks, and Stage 2 resume).
  - **Full Pipeline Wiring**: Wires per-task `task.skills` (`mandatory`/`optional`), `reviewPlan.{reviewerSkills,redteamSkills}`, Scout `affectedFiles` re-matching, `enforceMandatoryRead`, Stage 2 `taskReceipts` resume skipping, serial `workspace="inherit"` pre/post Git write-boundary verification, Stage 4 remediation write-boundary & conflict-marker auditing, fail-closed `escalations`/`branchStatus == "failed"`/conflict-marker checks, native `hitlApprovalMode: "force_ask"` Antigravity confirmation by default for `semi-auto` (plus copy-pasteable `approvalCommand` / mandatory `cli-token` on `strict`), English + Chinese ticket intake & Zero-FUD filtering, and a safe external default `artifactDir` under `<stateRoot>/artifacts/<wsHash>/`.
  - Fail-closed defaults: untrusted workspaces stay `trusted: false` by default (`trusted: true` cannot be self-asserted via `Args` alone and requires local operator `trust --on --cwd <ws>`; once trusted, omitting `trusted` inherits the authorized workspace trust while explicit `trusted: false` still opts out); `preReviewCommands` (RT-05), `hitlFloor` (RT-01), and `sessionKey` are strictly forbidden in `run_workflow` `Args`; payloads are size-bounded via `flow_prepare_args` (RT-04).

---

## Security Boundary Model (D-01)

Antigravity plugin `hooks.json` (`SessionStart`, `PreToolUse` matching `edit_file|write_file|run_command|run_workflow|invoke_subagent|call_mcp_tool|mcp_.*`, and `PostToolUse` matching `run_workflow|invoke_subagent`) is **fail-open on hook crash or timeout** by Antigravity runtime design. Therefore `agy-ticket-flow` treats `hooks/guard.mjs` strictly as a **defense-in-depth guardrail and audit layer** — including gating both `call_mcp_tool` and direct prefixed `mcp_*` calls in read-only mode to block `flow_mission_state(init|save)` and non-`ticket-flow_tf-ro` MCP servers — while anchoring hard security boundaries on the following architectural controls:

1. **Physical Tool & MCP Isolation**: Read-only agents (`scout`, `planner`, `reviewer`, `redteam`) physically declare `tools: [read_file]` and `inheritMcp: false`, and are explicitly forbidden from calling write actions on `ticket-flow_tf-ctl`. Writer agents (`worker`, `integrator`) also declare `inheritMcp: false` to block unrelated user-global write MCP servers.
2. **Antigravity 1.5.29 Subagent MCP Scope (D-03 Verified Behavior)**: Live Antigravity 1.5.29 verification confirmed that `inheritMcp: false` on plugin subagents blocks all user-global `~/.gemini/config/mcp_config.json` servers while keeping plugin-bundled servers (`ticket-flow_tf-ro`, `ticket-flow_tf-ctl`) available. In read-only mode, `hooks.json` `PreToolUse` additionally enforces `call_mcp_tool` and prefixed `mcp_*` gating (blocking `flow_mission_state(init|save)` and non-`ticket-flow_tf-ro` servers), and `ticket-flow_tf-ctl` itself contains zero guard-unbinding or approval-granting endpoints.
3. **Zero-Footprint `SessionStart`, Fast-Path Hooks & Unified State Root**:
   - **Unified State Root (No `PLUGIN_DATA` Split-Brain)**: Hooks, MCP servers, local operator CLI (`scripts/ticket-flow-guard.mjs`), and Python `run_workflow` scripts all converge on `~/.gemini/config/ticket-flow-state` (overridable via `AGY_TICKET_FLOW_STATE_DIR`) rather than preferring `PLUGIN_DATA` (which Antigravity injects only into hooks/MCP servers).
   - **Zero-Policy-Import Fast Path**: `hooks/guard.mjs` lazy-loads `core/guard-policy.mjs` only when a guard state file exists or when a call touches ticket-flow / guard-store surfaces, eliminating heavy policy-module cold-start overhead for ordinary non-ticket-flow chats.
   - `SessionStart` is zero-footprint: it does **not** persist default `minimumHitl: "semi-auto"` into workspace guard state, so ordinary non-ticket-flow chats can freely use inline `run_workflow(Script=...)`, third-party `ScriptPath`, and concurrent `invoke_subagent(TypeName="self")`, and user edits to `~/.gemini/config/ticket-flow.json` (e.g. `hitl: "auto"`) take effect immediately without manual `reset`.
   - `PreToolUse` enforces ticket-flow HITL floors and authentic bundled scripts (`fast.py`, `standard.py`, `strict.py`) whenever a session is an active ticket-flow session, targets a ticket-flow workflow/arg, or has an explicit workspace/session HITL floor lock.
   - **Default Native `force_ask` Approval for `semi-auto` & Honest Tradeoffs**: Package defaults set `"hitlApprovalMode": "force_ask"` so `semi-auto` runs (`fast.py`/`standard.py`) confirm Stage 2 resumption via Antigravity's native `PreToolUse` `decision: "force_ask"` prompt without manual terminal CLI commands (operators wanting offline CLI tokens everywhere can run `node <guardCliPath> init team` or set `"hitlApprovalMode": "cli-token"` in `~/.gemini/config/ticket-flow.json`, and invalid `hitlApprovalMode` values still fail closed to `"cli-token"`). Because Antigravity does not emit a separate post-denial hook event when a user clicks Deny on a `force_ask` prompt, `agy-ticket-flow` bounds and hardens this tradeoff explicitly: (a) minted `force_ask` tokens carry a **short 45-second TTL (`45s`)**; (b) **residual token cleanup** clears the token immediately on `PostToolUse(run_workflow)` AND on the very next non-matching `PreToolUse` call (narrowing any post-Deny residual window); (c) `PreToolUse` **refuses to overwrite** an existing live unconsumed offline CLI approval token; (d) `PreToolUse` performs **full real `plan` / `fastScope` digest recomputation** plus **exact script-to-preset matching** (never trusting a bare `pendingPlanDigest` field alone) and enforces omitting the `ticket` key on approved resume; and (e) **hard isolation** ensures `strict` HITL and `strict.py` **always** enforce offline operator CLI `grant-approval` tokens (never `force_ask`).
   - **Cross-Preset Resume Protection**: Paused `strict` missions — and any planned/in-flight mission with persisted plan, fastScope, or implementation progress — **cannot be resumed or downgraded** via another preset (`standard.py`/`fast.py`), enforced fail-closed by both `hooks/guard.mjs` and Python workflow pre-flight.
   - `ticket-flow_tf-ctl`'s `flow_guard_control` is monotonic tighten-only and supports optional `scope: "session" | "workspace"` (default `"workspace"`, fail-closed): `/ticket-plan` and `--read-only` pass `scope: "session"`, which `PreToolUse` (for both `call_mcp_tool` and direct prefixed `mcp_ticket-flow_tf-ctl_flow_guard_control`) binds to Antigravity's trusted `rootConversationId || conversationId` / `ROOT_CONVERSATION_ID || CONVERSATION_ID` tree (covering parent + all child subagents while leaving unrelated future chats in the same workspace unlocked; if `PreToolUse` did not run, MCP fails closed by escalating `"session"` to `"workspace"`). `Args.sessionKey` is strictly forbidden so callers can never spoof session identity.
   - Workspace-wide locking/unlocking, clearing session locks (`set-read-only --off [--session <id>]`), setting workspace/session HITL floors (`set-hitl-floor <level> [--session <id>]`; lowering the workspace floor without `--session` clears stricter session floors), authorizing/revoking workspace trust (`trust --on|--off`), resetting guardrails, or issuing single-use `planDigest` approvals remains strictly operator-only via `scripts/ticket-flow-guard.mjs` (exact paths are returned in `flow_resolve_config.guardCliPath` and every paused workflow's `approvalCommand`).
4. **Operator-Authorized Workspace Trust, Tamper-Proof Mission State, Host Gates & ReDoS Hardening (Fail-Closed)**:
   - **RO MCP & CLI Bridge Operator Trust Enforcement (RT-05)**: `core/config.mjs` `resolveFlowConfig` defaults fail-closed to `trusted = false`. `trusted: true` can **never** be self-asserted by an LLM via `run_workflow` `Args`, `server-ro.mjs` (`flow_resolve_config`, `flow_match_skills`, `flow_validate_plan`), or `scripts/ticket-flow-cli.mjs` (`_bridge_*` commands) — every one of these paths strictly enforces local operator authorization via `node <guardCliPath> trust --on --cwd <workspace>` (`trust --off` to revoke). Once a workspace is authorized with `trust --on`, omitting `trusted` automatically inherits `trustedWorkspace: true` across MCP, hooks, and Python workflows (while untrusted workspaces remain fail-closed `false`, and explicit `trusted: false` still opts out). Even when trusted, project config can never weaken an explicit user `~/.gemini/config/ticket-flow.json` `hitl` floor or `hitlApprovalMode: "cli-token"`. Untrusted `Args` can never inject `preReviewCommands`, `hitlFloor`, or `sessionKey`; `scripts/ticket-flow-cli.mjs` enforces strictly read-only (`mode: "ro"`) fallback dispatch (zero guard/mission mutation via CLI bridge).
   - **`flow_mission_state` Tamper-Proofing & Built-In `readOnly` Defense**: Even if `hooks.json` is bypassed, `mcp/server-ctl.mjs` directly blocks `flow_mission_state(init|save)` whenever workspace **or** session `readOnly` mode is active (while still allowing `load`/`resume_plan`), forbids `init` from overwriting an existing mission, enforces a strict mutable-field allowlist alongside unconditional freezing of `taskReceipts`, mission identity (`schemaVersion`, `missionId`, `preset`, `ticketId`, `ticketRef`, `sizing`), approval flags/digests (`awaitingPlanApproval`, `planApproved`, `pendingPlanDigest`, `approvedPlanDigest`), `plan`/`fastScope`/`patchManifest`/artifact refs (plus workflow-managed stage/`fixRound` locks), and rejects prototype-pollution keys (`__proto__`, `constructor`, `prototype`).
   - **`run_host_gates` Strict Envelope-Header Exit-Code Parsing, Safe `&&` Fallback Chaining & ReDoS Cap**: `workflows/_prelude.py` `run_host_gates` parses the Antigravity tool envelope header (`Command exited with code N` / background task metadata) on the **full untruncated output** *before* 4 KB tail slicing, defeating both >4 KB verbose output false failures and stdout exit-code spoofing inside command output. In headless/fallback environments without `call_tool`, `run_host_gates` safely splits unquoted `&&` chains and executes each segment sequentially with `shell=False` (short-circuiting on failure under a shared deadline while still rejecting `;`, `|`, `||`, `&`, `` ` ``, `$(`, `>`, `<`, newlines, and shell builtins fail-closed). `core/repo-readonly.mjs` (`compileSafeRegex` / `grepRepoFiles`) enforces bounded quantifier limits and a 2048-char regex line cap to prevent ReDoS backtracking.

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
3. Workspace local: `<workspace>/.agents/ticket-flow.json` (fallback: `<workspace>/.pi/ticket-flow.json`) — **ignored by default (`trusted: false`, fail-closed)**; loaded only when explicitly authorized locally via `node <guardCliPath> trust --on --cwd <workspace>` (or `init <profile> --trust --cwd <workspace>`; `trust --off` to revoke), after which omitting `trusted` inherits workspace trust automatically (explicit `trusted: false` opts out), and can **never** weaken an explicit user `~/.gemini/config/ticket-flow.json` `hitl` floor or `hitlApprovalMode: "cli-token"`
4. Per-run CLI / workflow overrides *(cannot weaken the configured HITL floor or inject untrusted `preReviewCommands`)*

Logical `modelTiers` map cleanly to Antigravity model tiers (`flash_lite`, `flash`, `pro`, `inherit`).

---

## Verification & Tests

```bash
# Verify generated workflows match _prelude.py + _dag_engine.py + templates/*.py byte-for-byte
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

---

## License

This project is licensed under the **[PolyForm Noncommercial License 1.0.0](./LICENSE)** (`PolyForm-Noncommercial-1.0.0`).

- **Permitted**: Personal study, research, experimentation, hobby projects, and noncommercial organizations (see [LICENSE](./LICENSE) for full terms).
- **Not Permitted**: Any commercial use, commercial hosting/services, or commercial redistribution/resale without separate written authorization from the author.

> Required Notice: Copyright 2026 Yobitye (https://github.com/Yobitye/agy-ticket-flow)
