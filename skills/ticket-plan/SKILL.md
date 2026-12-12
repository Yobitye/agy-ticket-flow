---
name: ticket-plan
description: >-
  Run strictly read-only Stage 0 (Intake & Scout) and Stage 1 (Contract Planning,
  Deterministic DAG Validation, and optional Plan Red-Team) without modifying any
  repository files. Invoke via /ticket-plan.
---

# Ticket Plan — Read-Only Reconnaissance & Contract Planning

Execute **strictly read-only** Stage 0 (Intake & Scout) and Stage 1 (Plan & Deterministic Validation) of `agy-ticket-flow`. **Do NOT edit repository files or launch writer subagents.**

## Steps

Use the plugin's split MCP servers exposed by Antigravity as **`ticket-flow_tf-ro`** (read-only/deterministic) and **`ticket-flow_tf-ctl`** (monotonic read-only tightening), invoked via `call_mcp_tool(ServerName="ticket-flow_tf-ro" | "ticket-flow_tf-ctl", ToolName="<tool>", Arguments={...})` (or prefixed tool namespace `mcp_ticket-flow_tf-ro_<tool>` / `mcp_ticket-flow_tf-ctl_<tool>`).

1. **Activate Session-Scoped Read-Only Ceiling (Monotonic Tighten-Only)**:
   - Call `call_mcp_tool(ServerName="ticket-flow_tf-ctl", ToolName="flow_guard_control", Arguments={"action": "tighten_read_only", "cwd": "<workspace>", "scope": "session"})` so `hooks.json` `PreToolUse` binds read-only protection exclusively to Antigravity's trusted `rootConversationId || conversationId` / `ROOT_CONVERSATION_ID || CONVERSATION_ID` conversation tree (`Args.sessionKey` is forbidden) — covering this chat and all child subagents spawned by `/ticket-plan` while leaving unrelated future chats in the same workspace completely unlocked (no manual CLI unlock needed just to start a new normal chat). If `PreToolUse` did not run, MCP fails closed by escalating `scope: "session"` to `"workspace"`.
   - In read-only mode, `PreToolUse` adds defense-in-depth blocking on accidental file writes, mutating commands, `run_workflow`, writer subagents, and mutating `call_mcp_tool` / prefixed `mcp_*` invocations (`flow_mission_state(init|save)` and non-`ticket-flow_tf-ro` MCP servers; `mcp/server-ctl.mjs` also enforces built-in `readOnly` blocking on `flow_mission_state(init|save)`). Hard isolation is also physically enforced by `tools: [read_file]` + `inheritMcp: false` (blocking user-global write MCP servers) on `ticket-flow-scout`, `ticket-flow-planner`, and `ticket-flow-redteam`.
2. **Resolve Config & Normalize Ticket (Stage 0a)**:
   - Call `flow_resolve_config(cwd="<workspace>", trusted=false)` and `flow_normalize_ticket(input=..., cwd="<workspace>")` on `ticket-flow_tf-ro`. Note the returned `guardCliPath` (exact absolute path to `scripts/ticket-flow-guard.mjs`) for any operator CLI instructions — never use a `<PLUGIN_ROOT>` placeholder. *(Enabling trusted project config later requires explicit local operator authorization via `node <guardCliPath> trust --on --cwd <workspace>`, and project config can never weaken an explicit user `~/.gemini/config/ticket-flow.json` `hitl` floor.)*
   - Flag any blocking `openQuestions` per the `ticket-intake` protocol.
3. **Read-Only Codebase Reconnaissance (Stage 0b)**:
   - Launch `ticket-flow-scout` (fresh context, `workspace="inherit"`, `model="flash"`) to inspect affected files, entry points, shared contracts, test/verify commands, and risk areas.
4. **Zero-Token Skill Matching**:
   - Call `flow_match_skills(cwd="<workspace>", affectedFiles=..., riskHints=...)` on `ticket-flow_tf-ro` to produce ranked candidate skills and surface any `conflicts_with` warnings.
5. **Contract-First DAG Planning (Stage 1)**:
   - Launch `ticket-flow-planner` (fresh context, `workspace="inherit"`, `model="inherit"` — matching `config.resolvedSlots.planner.agyModelTier`) with the normalized ticket, scout context, and skill candidates to emit an `ExecutionPlan` conforming strictly to `schemas/plan.schema.json`.
6. **Deterministic Validation & Single Repair Pass**:
   - Call `flow_validate_plan(cwd="<workspace>", plan=..., checkGitClean=true)` on `ticket-flow_tf-ro`.
   - If invalid (cycle, overlapping `writeBoundaries`, missing `worktree: true` on parallel writers, skill budget > 4, unknown/conflicting skill), send the structured validator errors back to `ticket-flow-planner` via `send_message` at most once to repair the plan, then re-validate.
7. **Optional Stage 1.5 Plan Red-Team**:
   - If `plan.needPlanRedteam === true` or `plan.sizing === "L"`, ask if the user wants a read-only Plan Red-Team pass via `ticket-flow-redteam` (or run it directly if requested).
8. **Session Scope & Operator Read-Only Release (Never Unlock via MCP)**:
   - **NEVER** attempt to call `flow_guard_control` to unlock read-only mode or reset guardrails (MCP guard control is strictly monotonic tighten-only).
   - Under `scope: "session"`, read-only protection applies only to this conversation tree — unrelated future chats in the same workspace remain unlocked and ready for `/ticket-flow` without manual CLI intervention.
   - If the operator wants to release read-only within this same session, or if `scope: "session"` escalated fail-closed to `"workspace"` (or a workspace-wide lock is active), present the **exact copy-pasteable command using `guardCliPath` returned by `flow_resolve_config`** (never a `<PLUGIN_ROOT>` placeholder):
     ```bash
     node <guardCliPath> set-read-only --off --cwd <workspace>
     ```
     *(Or append `--session <id>` to clear only a specific session lock without modifying workspace-wide guard state. The same operator CLI also manages workspace trust via `trust --on|--off --cwd <workspace>` and workspace/session HITL floors via `set-hitl-floor <level> [--session <id>] --cwd <workspace>`.)*

## Required Presentation to User
- Normalized `TicketEnvelope` summary (Goal, ACs, Non-Goals, Constraints, Open Questions)
- Scout highlights (affected files, shared contracts, verify commands, key risks)
- Validated `ExecutionPlan` summary (`sizing`, topological layers, `writeBoundaries`, `worktree` isolation flags, skills, `planDigest`)
- Validation status (`ok`, `gitWorktreeStatus`, warnings)
- Next-step recommendation (proceed with `/ticket-flow` or clarify open questions)
