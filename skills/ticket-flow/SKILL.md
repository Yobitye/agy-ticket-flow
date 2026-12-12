---
name: ticket-flow
description: >-
  Run the end-to-end agy-ticket-flow multi-agent engineering workflow (Intake, Scout,
  Contract Plan, Isolated Parallel Teamwork, Host Gates, Fresh Dual Review + RedTeam,
  Arbiter & Bounded Fix Loop, Delivery). Invoke via /ticket-flow or when asked to run a
  structured ticket delivery loop.
---

# Ticket Flow — End-to-End Multi-Agent Delivery

Execute the 6-stage `agy-ticket-flow` engineering workflow for the user's ticket input (inline text, workspace `.md` file path, or GitHub issue ref such as `gh:#123`).

Supported inline flags the user may include:
- `--preset fast|standard|strict`
- `--hitl strict|semi-auto|auto`
- `--dry-run`
- `--read-only`
- `--resume <missionId>`
- `--approve-plan` (must be paired with `--resume <missionId>` after inspecting a paused plan and obtaining operator approval)
- `--max-fix-rounds <0..10>`

*(Note: Complexity sizing `S|M|L` is determined automatically by `ticket-flow-planner` during Stage 1; use `--preset fast|standard|strict` to select the workflow tier.)*

## Step 1: Deterministic Preflight (Zero LLM Tokens)

Call the plugin's split MCP servers first — Antigravity exposes them as **`ticket-flow_tf-ro`** (read-only/deterministic) and **`ticket-flow_tf-ctl`** (orchestration state & monotonic guardrail tightening), invoked via `call_mcp_tool(ServerName="ticket-flow_tf-ro" | "ticket-flow_tf-ctl", ToolName="<tool>", Arguments={...})` (or prefixed tool namespace `mcp_ticket-flow_tf-ro_<tool>` / `mcp_ticket-flow_tf-ctl_<tool>`):

1. **`flow_resolve_config` (`ticket-flow_tf-ro`)**: Pass `cwd` (active workspace root) and any user overrides (`preset`, `hitl`, `maxFixRounds`). Omit `trusted` by default so untrusted workspaces stay fail-closed `false`, while workspaces previously authorized by the operator (`node <guardCliPath> trust --on --cwd <workspace>` or `init <profile> --trust`) automatically inherit `trusted: true` (pass `trusted: false` only to explicitly opt out for a single run; `trusted: true` fails closed unless `trust --on` is active; project config can never weaken an explicit user `~/.gemini/config/ticket-flow.json` `hitl` floor or `hitlApprovalMode: "cli-token"`). Preset-coupled HITL policies are resolved in one step: selecting `preset: "strict"` (via config or `preset="strict"` override) automatically computes effective `config.hitl: "strict"` and `config.hitlApprovalMode: "cli-token"` (and rejects weaker explicit `hitl` overrides fail-closed), and any effective `hitl: "strict"` always resolves `config.hitlApprovalMode: "cli-token"`. This returns the exact absolute paths of the bundled Python `run_workflow` scripts (`workflowScripts.fast`, `standard`, `strict`) **and `guardCliPath`** (the exact absolute path to `scripts/ticket-flow-guard.mjs` — always use this resolved path or a paused workflow's `approvalCommand` when giving commands to the operator, never a `<PLUGIN_ROOT>` placeholder).
   - **HITL Floor Invariant (RT-01) & Zero-Footprint `SessionStart`**: Never weaken a stricter configured HITL floor (`strict` > `semi-auto` > `auto`) unless the operator updates their trusted config (or adjusts operator locks via `node <guardCliPath> set-hitl-floor <level> [--session <id>] --cwd <workspace>`, where lowering the workspace floor without `--session` clears stricter session floors). Because `SessionStart` is zero-footprint (it does not persist default `minimumHitl: "semi-auto"` into workspace guard state), changes to `~/.gemini/config/ticket-flow.json` (e.g., `hitl: "auto"`) take effect immediately without manual `reset`, and ordinary non-ticket-flow sessions are never interfered with.
   - If `--read-only` was requested, immediately call `call_mcp_tool(ServerName="ticket-flow_tf-ctl", ToolName="flow_guard_control", Arguments={"action": "tighten_read_only", "cwd": "<workspace>", "scope": "session"})` and do **not** run writer stages. *(`PreToolUse` binds `scope: "session"` — for both `call_mcp_tool` and direct prefixed `mcp_ticket-flow_tf-ctl_flow_guard_control` — exclusively to Antigravity's trusted `rootConversationId || conversationId` / `ROOT_CONVERSATION_ID || CONVERSATION_ID` tree, covering the parent chat and all child subagents while leaving unrelated future chats in the same workspace unlocked; if `PreToolUse` did not run, MCP fails closed by escalating `"session"` to `"workspace"`. In read-only mode, `PreToolUse` gates both `call_mcp_tool` and prefixed `mcp_*` calls to block `flow_mission_state(init|save)` and non-`ticket-flow_tf-ro` MCP servers, and `mcp/server-ctl.mjs` independently enforces built-in `readOnly` and tamper-proofing on `flow_mission_state`. Explicit operator release uses the exact `guardCliPath` returned by `flow_resolve_config`: `node <guardCliPath> set-read-only --off --cwd <workspace>` or `--session <id>`.)*
2. **`flow_normalize_ticket` (`ticket-flow_tf-ro`)**: Pass the raw ticket input and `cwd` to produce a schema-validated `TicketEnvelope` (`schemas/ticket.schema.json`).
   - Apply the **Ambiguity Clarification Gate** (`ticket-intake`): if `openQuestions` contains blocking ambiguities (missing testable AC, contradictory requirements, or unapproved breaking architecture choices), pause and ask the user before proceeding.
3. **`flow_match_skills` (`ticket-flow_tf-ro`)**: Pass initial `riskHints` (and after scouting, `affectedFiles`) to obtain Top-K ranked skills, conflict warnings, and `injectedBlockPreview`.
4. **`flow_prepare_args` (`ticket-flow_tf-ro`, RT-04)**: Before launching `run_workflow`, run `flow_prepare_args` to produce a size-bounded workflow payload that preserves critical `ticket.constraints` and `ticket.nonGoals` without exceeding prompt/arg budgets.
5. **If `--dry-run`**: Present the resolved config, normalized `TicketEnvelope`, matched skills, and selected workflow preset (`fast` / `standard` / `strict`), then STOP without modifying any files.

## Step 2: Execute Bundled `run_workflow` Orchestration (Preferred)

Launch the bundled self-contained Python workflow via `run_workflow` using the bounded payload produced by `flow_prepare_args` *(note: `--preset fast` now works out of the box under default `hitl: "semi-auto"` and `"strict"`, running read-only Stage 0 Scout and pausing with `status: "awaiting_plan_approval"` + a ready-to-run `approvalCommand` before any Stage 2 edits; under `hitl: "auto"`, it executes straight through; omitting `artifactDir` safely isolates per workspace/ticket/missionId under `<stateRoot>/artifacts/<wsHash>/<ticketId>/<missionId>/` outside the target repo)*:

### 2a. Initial Run (Do NOT pass `planApproved` / `approvedPlanDigest`)

```text
run_workflow(
  ScriptPath = <workflowScripts[preset] returned by flow_resolve_config>,
  Description = "ticket-flow (<preset>): <ticket.id>",
  Args = {
    "ticket": <bounded TicketEnvelope from flow_prepare_args>,
    "cwd": <workspace root>,
    "artifactDir": "<Artifact Directory Path>/scratch/ticket-flow-<ticket.id>-<missionId>", // or omit to safely isolate per workspace/ticket/missionId
    "missionId": <missionId>,
    // Omit "trusted" by default (fail-closed false on untrusted repos; inherits operator `trust --on` automatically). Pass `"trusted": false` to force untrusted.
    "hitl": <config.hitl from flow_resolve_config (already elevated to "strict" for preset="strict")>,
    "maxFixRounds": <effective maxFixRounds>,
    "maxDynamicSkills": <config.skillPolicy.maxDynamicSkillsPerAgent>,
    "enablePlanRedteamFor": <config.gates.enablePlanRedteamFor>,
    "slots": <config.resolvedSlots>,
    "skillCatalogSummary": <bounded summary from flow_prepare_args>,
    "injectedSkillsBlock": <bounded injectedBlockPreview from flow_prepare_args>
  }
)
```

### 2b. Resuming an Approved Paused Mission (MUST Completely Omit `"ticket"`)

When resuming a paused mission after operator approval, **completely omit the `"ticket"` key** (`Do NOT pass the "ticket" key at all; it is restored automatically from persisted mission state`). Passing `"ticket"` alongside `"planApproved": true` is **rejected fail-closed** by both `PreToolUse` and the Python workflow runtime!

`"planApproved": true` may **ONLY** be set after explicit user confirmation **AND** either:
- `hitl: "semi-auto"` with `hitlApprovalMode: "force_ask"` (package default for `fast.py`/`standard.py`, which triggers Antigravity's native interactive `PreToolUse` `force_ask` prompt), **OR**
- offline operator CLI `grant-approval` (`hitlApprovalMode: "cli-token"`, **always** mandatory for `strict` HITL and `strict.py`, or when configured via `init team`/`init strict`).

```text
run_workflow(
  ScriptPath = <same workflowScripts[preset] that paused the mission>,
  Description = "ticket-flow (<preset>) resume: <missionId>",
  Args = {
    // Do NOT pass the "ticket" key at all; it is restored automatically from persisted mission state.
    "cwd": <workspace root>,
    "artifactDir": "<same artifactDir used on initial run>",
    "missionId": <missionId>,
    "hitl": <config.hitl from flow_resolve_config (already elevated to "strict" for preset="strict")>,
    "planApproved": true,
    "approvedPlanDigest": <pendingPlanDigest from paused mission state>,
    "maxFixRounds": <effective maxFixRounds>,
    "maxDynamicSkills": <config.skillPolicy.maxDynamicSkillsPerAgent>,
    "enablePlanRedteamFor": <config.gates.enablePlanRedteamFor>,
    "slots": <config.resolvedSlots>
  }
)
```

**Security Invariants on `Args`:**
- Omit `"trusted"` by default so untrusted workspaces stay fail-closed `false` while operator-trusted workspaces automatically inherit `trust --on` (pass `"trusted": false` only to explicitly opt out). **`"trusted": true` can NEVER be self-asserted by an LLM via `run_workflow` `Args` alone** — enabling trusted project-local config / `preReviewCommands` requires explicit local operator authorization via:
  ```bash
  node <guardCliPath> trust --on --cwd <workspace>
  ```
  *(Or configure profile + trust in one command via `node <guardCliPath> init personal --trust --cwd <workspace>`; revoke trust anytime with `node <guardCliPath> trust --off --cwd <workspace>`.)* Even when trusted, project config can never weaken an explicit user `~/.gemini/config/ticket-flow.json` `hitl` floor or `hitlApprovalMode: "cli-token"`.
- **NEVER** pass `preReviewCommands` in `Args` (strictly forbidden per RT-05; host gate commands are loaded strictly from operator-authorized trusted config files).
- **NEVER** pass `hitlFloor` in `Args` (strictly forbidden per RT-01; the non-downgradeable HITL floor is resolved from trusted config).
- **NEVER** pass `sessionKey` in `Args` (strictly forbidden; session keys come exclusively from Antigravity's trusted `rootConversationId || conversationId` / `ROOT_CONVERSATION_ID || CONVERSATION_ID`).
- Note that `scripts/ticket-flow-cli.mjs` enforces strictly read-only (`mode: "ro"`) fallback dispatch (zero guard/mission mutation via CLI bridge).

Before setting `"planApproved": true`:
- Ensure the user explicitly confirmed the paused plan/scope (or passed `--approve-plan --resume <missionId>`) **AND** either:
  - for `semi-auto` with `"hitlApprovalMode": "force_ask"` (default on `fast.py`/`standard.py`): once the user confirms in chat, `PreToolUse` recomputes the persisted real `plan`/`fastScope` digest with exact script-to-preset matching and surfaces Antigravity's native interactive `force_ask` prompt (bounded by a **45s TTL**, residual cleanup on `PostToolUse(run_workflow)` and the next non-matching `PreToolUse`, and refusal to overwrite a live offline CLI token; `strict` HITL and `strict.py` **always** require offline CLI `grant-approval`).
  - for `cli-token` (**always** mandatory for `strict` HITL / `strict.py`, or when configured via `init team`/`init strict`): present the **exact ready-to-run `approvalCommand`** returned by the paused workflow (or construct it with the exact `guardCliPath` returned by `flow_resolve_config`, never a `<PLUGIN_ROOT>` placeholder) so the operator grants the single-use offline CLI token:
    ```bash
    node <guardCliPath> grant-approval --cwd <workspace> --mission <missionId> --digest <pendingPlanDigest>
    ```
- **NEVER** attempt to grant plan approval, unlock read-only, or reset guardrails via `flow_guard_control` (MCP guard control is monotonic tighten-only).
- **NEVER** resume or downgrade a paused/in-flight mission via a different preset (e.g. a paused `strict.py` mission cannot be resumed via `standard.py`/`fast.py`; blocked fail-closed by both `PreToolUse` and Python pre-flight).
- **NEVER** include the `"ticket"` key in `Args` when `"planApproved": true` (omit `"ticket"` completely; it is restored automatically from persisted mission state, and passing `"ticket"` causes fail-closed rejection).
- You may verify current guardrail state read-only via `flow_guard_status(cwd="<workspace>")` on `ticket-flow_tf-ro` before re-running `run_workflow`.

## Step 3: Handle Paused HITL Plan / Scope Approval

When `hitl` is `strict` or `semi-auto` and the workflow pauses before Stage 2 — after Stage 1 (`standard`/`strict`) or after read-only Stage 0 Scout (`fast`) — returning `status: "awaiting_plan_approval"` with `plan` (or fast scope summary), `topoLayers`, `pendingPlanDigest`, `approvalMode`, and a ready-to-run `approvalCommand`:
1. Present the plan/scope summary (sizing, topological layers, `writeBoundaries`, `worktree` isolation, skills, `pendingPlanDigest`, and any Stage 1.5 Plan Red-Team notes) cleanly to the user.
2. Ask the user to approve, request plan revisions, or abort:
   - If `approvalMode === "force_ask"` (default for `semi-auto` on `fast`/`standard`): once the user confirms in chat, re-run the same preset via `run_workflow` passing `missionId`, `planApproved: true`, and `approvedPlanDigest: <pendingPlanDigest>` — **completely omit the `ticket` key** (never pass `ticket`; it is restored automatically from persisted mission state). `PreToolUse` will verify the persisted paused mission's real plan/scope digest and trigger Antigravity's native interactive `force_ask` confirmation prompt before Stage 2 runs.
   - Otherwise (`cli-token`, **always** mandatory for `strict` HITL / `strict.py` or when configured via `init team`/`init strict`): present the **exact copy-pasteable `approvalCommand` returned by the paused workflow verbatim** (containing the real resolved `guardCliPath`, never a `<PLUGIN_ROOT>` placeholder) so the operator can record the single-use digest-bound approval token outside LLM control:
     ```bash
     <exact approvalCommand returned by the paused workflow>
     ```
     *(If constructing it manually during fallback orchestration, use `guardCliPath` from `flow_resolve_config`: `node <guardCliPath> grant-approval --cwd <workspace> --mission <missionId> --digest <pendingPlanDigest>`.)*
3. Once approved (or after the operator confirms they ran the CLI grant command), re-run the same preset via `run_workflow` passing `missionId`, `planApproved: true`, and `approvedPlanDigest: <pendingPlanDigest>` — **completely omit the `ticket` key** (never pass `ticket`; passing `ticket` alongside `planApproved: true` is rejected fail-closed by both `PreToolUse` and Python runtime).

## Step 4: Fallback Direct Subagent Orchestration

If `run_workflow` is unavailable in the current surface, orchestrate the 6 stages directly using `invoke_subagent` (all subagents set `inheritMcp: false` to block user-global MCP servers while keeping plugin MCP server `ticket-flow_tf-ro` accessible via `call_mcp_tool`):
1. **Stage 0 (Scout)**: `ticket-flow-scout` (`workspace="inherit"`, `model="flash"`) -> save `context.md` in artifact scratch dir. Call `flow_match_skills` (`ticket-flow_tf-ro`) with scouted `affectedFiles`.
2. **Stage 1 (Plan)**: `ticket-flow-planner` (`workspace="inherit"`, `model="inherit"` — matching `config.resolvedSlots.planner.agyModelTier`) -> validate via `flow_validate_plan` (`ticket-flow_tf-ro`). If `needPlanRedteam` is true, run `ticket-flow-redteam` on `plan.json`. Pause for operator confirmation & local CLI `grant-approval` (using `guardCliPath` from `flow_resolve_config`) per `hitl`.
3. **Stage 2 (Teamwork)**: Freeze `sharedContractFiles` first. Run parallel `ticket-flow-worker` lanes in `workspace="branch"` with disjoint `writeBoundaries` and shared `patchPath` exports (`git add -N` + `git diff --binary HEAD > "<patchPath>"`); then run `ticket-flow-integrator` in the primary workspace to verify/apply patches via `git apply --check && git apply`, confirm zero conflict markers, and emit unified `change.diff` (including untracked new files) in artifacts. Serial `workspace="inherit"` runs are deterministically audited against `writeBoundaries` via pre/post Git diff snapshots, and any non-`"None"` `escalations`, `branchStatus: "failed"`, or leftover conflict markers halt fail-closed into a human decision memo.
4. **Stage 3 (Gates + Dual Review)**: Run trusted-config `preReviewCommands` first. Then invoke **fresh** `ticket-flow-reviewer` and `ticket-flow-redteam` in parallel against `change.diff` (or `ticket-flow_tf-ro`'s `flow_git_diff`).
5. **Stage 4 (Arbiter & Bounded Fix)**: Call `flow_arbiter_findings` (`ticket-flow_tf-ro`) to filter FUD, deduplicate, detect P0 disputes, and generate the Fix Brief. Resume the primary-workspace worker via `send_message` up to `maxFixRounds`, re-running gates + fresh reviews. If limits exhaust, emit the `ResidualRiskDecisionMemo` for human decision.
6. **Stage 5 (Delivery)**: Present AC verification table, changed files, verification command outputs, finding dispositions, and follow-up suggestions. Persist mission checkpoints via `flow_mission_state` (`ticket-flow_tf-ctl`).
