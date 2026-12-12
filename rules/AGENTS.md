# Ticket Flow Plugin Rules

Applies only to `/ticket-flow`, `/ticket-plan`, `/ticket-redteam`, or ticket workflows. Load `skills/*/SKILL.md` for full runbooks; see `README.md` for architecture and audit internals.

## Trigger Routing

- `/ticket-flow` -> `ticket-flow` skill (end-to-end delivery via `workflows/{fast,standard,strict}.py` or subagent fallback).
- `/ticket-plan` -> `ticket-plan` skill (read-only Stage 0-1 recon & DAG plan).
- `/ticket-redteam` -> `ticket-redteam` skill (fresh-context adversarial audit).
- **MCP First**: Call `ticket-flow_tf-ro` (read-only) and `ticket-flow_tf-ctl` (state & monotonic guard) before dispatching `ticket-flow-{scout,planner,worker,integrator,reviewer,redteam}`.

## Top-Level Red Lines

1. **Isolation & Hygiene**: Require `workspace="branch"` + disjoint `writeBoundaries` for concurrent writers. Keep temp artifacts out of the repo root. Launch `ticket-flow-reviewer` and `ticket-flow-redteam` with fresh context and Zero-FUD evidence.
2. **Read-Only**: For `/ticket-plan` or `--read-only`, call `flow_guard_control(action="tighten_read_only", scope="session")` on `ticket-flow_tf-ctl` first and never edit repo files; read-only agents must not call `ticket-flow_tf-ctl` writes.
3. **HITL & Resume**: Never weaken the HITL floor (`strict` > `semi-auto` > `auto`), bypass approval, or resume/downgrade on another preset (`strict` always needs offline CLI `grant-approval`). Omit `"ticket"` when `"planApproved": true`.
4. **Trust & Operator Boundary**: `hooks/guard.mjs` is defense-in-depth (fail-open on crash/timeout); hard boundaries rely on `tools: [read_file]`, `inheritMcp: false`, monotonic MCP, and operator CLI `scripts/ticket-flow-guard.mjs`. Never pass `preReviewCommands`/`hitlFloor`/`sessionKey` in `Args`, self-assert `trusted: true` (needs `trust --on`), or unlock/reset/self-approve via MCP; always show the exact `approvalCommand` or `guardCliPath`.
