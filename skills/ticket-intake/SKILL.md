---
name: ticket-intake
description: >-
  Normalize raw engineering requests, Markdown tickets, GitHub issues, or Jira items
  into a strict TicketEnvelope matching schemas/ticket.schema.json and apply the
  Ambiguity Clarification Gate during Stage 0.
metadata:
  roles:
    - scout
    - planner
  tags:
    - intake
    - ticket
    - requirements
    - clarification
    - scope
    - acceptance-criteria
  file_globs: []
  mode: mandatory
  priority: high
  conflicts_with: []
---

# Ticket Intake & Clarification Protocol

Convert unstructured or semi-structured user tickets into a single unambiguous `TicketEnvelope` conforming to `schemas/ticket.schema.json`.

## 1. Normalization Rules (`schemas/ticket.schema.json`)

Every `ticket.json` MUST populate all 9 required fields with `additionalProperties: false`:
- `id`: Stable identifier (`<= 128` chars), e.g., `T-104`, `GH-42`, or deterministic slug.
- `title`: Concise imperative summary (`<= 240` chars).
- `source`: `{ "type": "manual" | "file" | "github" | "jira" | "custom", "ref": "<original ref>" }`.
- `goal`: 1–3 sentences defining the exact outcome and problem solved.
- `acceptanceCriteria`: Non-empty array of concrete, objectively verifiable assertions.
- `nonGoals`: Explicit out-of-scope items preventing scope creep.
- `constraints`: Hard boundaries (compatibility, zero-downtime migration, no new runtime deps, write boundaries, security/performance rules).
- `riskHints`: Short lowercase domain/risk keywords used by `ticket-flow_tf-ro`'s `flow_match_skills` (`call_mcp_tool(ServerName="ticket-flow_tf-ro", ToolName="flow_match_skills", Arguments={...})` or `mcp_ticket-flow_tf-ro_flow_match_skills`) (e.g., `concurrency`, `auth`, `sql`, `api`, `migration`, `security`).
- `openQuestions`: Unresolved ambiguities still open after reading the ticket and codebase context.

## 2. Ambiguity Clarification Gate

Pause and ask the user **before** implementation whenever ANY of the following hold:
1. **Missing verifiable acceptance criteria**: Success cannot be objectively tested.
2. **Contradictory requirements or constraints**: Two requirements cannot both hold.
3. **High-impact product or architecture choice**: Breaking API/schema changes, auth/permission policy changes, destructive migrations, or unapproved irreversible tradeoffs.
4. **Ambiguous target scope**: Multiple plausible modules or behaviors could match with materially different outcomes.

Do NOT stall on trivial implementation details that follow established codebase conventions; document low-risk assumptions briefly instead.

## 3. Mandatory Checklist Receipt
- [ ] All 9 required fields of `schemas/ticket.schema.json` are present with zero extra keys.
- [ ] `acceptanceCriteria` has at least one objective, testable item.
- [ ] `nonGoals` and `constraints` explicitly bound scope.
- [ ] `riskHints` reflect technical/security/concurrency domains touched by the ticket.
- [ ] Blocking `openQuestions` triggered the Ambiguity Clarification Gate before writing code.
