---
name: ticket-redteam
description: >-
  Launch a standalone, fresh-context, strictly read-only adversarial red-team
  challenge (ticket-flow-redteam) against uncommitted changes, a commit range,
  or a plan artifact. Invoke via /ticket-redteam.
---

# Ticket Red-Team — Standalone Adversarial Verification

Launch a standalone, **fresh-context**, strictly read-only adversarial red-team challenge using `ticket-flow-redteam`.

## Steps

All deterministic/read-only tools below are exposed on plugin MCP server **`ticket-flow_tf-ro`**, invoked via `call_mcp_tool(ServerName="ticket-flow_tf-ro", ToolName="<tool>", Arguments={...})` (or prefixed tool namespace `mcp_ticket-flow_tf-ro_<tool>`):

1. **Resolve Target Surface**:
   - If the user supplied a commit range (e.g., `main..HEAD`), a file/directory path, or a plan file: pass that exact scope to `ticket-flow-redteam` (instructing it to call `flow_git_diff(cwd=..., refRange=...)` on `ticket-flow_tf-ro` or `read_file`).
   - If the user supplied no target: inspect current uncommitted workspace changes via `flow_git_diff(cwd=...)` on `ticket-flow_tf-ro`.
2. **Resolve Config & High-Signal Domain Skills**:
   - Call `flow_resolve_config(cwd=...)` on `ticket-flow_tf-ro` to inspect `resolvedSlots.redteam` (including `agyModelTier`).
   - Optionally call `flow_match_skills(cwd=..., affectedFiles=..., roles=["redteam"])` on `ticket-flow_tf-ro` to supply up to 4 domain skills alongside `redteam-protocol` (total `<= 5`).
3. **Launch Fresh-Context Red-Team Subagent**:
   - Invoke `ticket-flow-redteam` via `invoke_subagent` (fresh context, `workspace="inherit"`, `model=resolvedSlots.redteam.agyModelTier` or `"pro"`).
   - Require strict JSON output matching `schemas/finding.schema.json` (`source: "redteam"`, `verdict`, `findings[]` with verified `location`, `evidence`, `attackPathOrRepro`, `blastRadius`, `minimalFix`, `verification`).
4. **Deterministic Evidence Filter**:
   - Pass the raw report through `flow_arbiter_findings(redteamReport=...)` on `ticket-flow_tf-ro` to drop any vague/speculative claims lacking concrete `location` + `evidence`.

## Final Presentation
1. Overall Verdict (`BLOCK` / `OK_WITH_NOTES` / `OK`) and severity counts (`P0` / `P1` / `P2`) + count of any dropped unsubstantiated claims.
2. Verified findings ordered `P0` -> `P1` -> `P2` with exact `location`, `evidence`, `attackPathOrRepro`, `blastRadius`, `minimalFix`, and `verification`.
3. Concrete next-action recommendation.
