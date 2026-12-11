---
name: evidence-review
description: >-
  Conduct fresh-context, evidence-driven code review covering AC alignment,
  correctness, edge cases, error handling, tests, and minimal diff with exact
  file:line proof and schemas/finding.schema.json output during Stage 3b.
metadata:
  roles:
    - reviewer
  tags:
    - review
    - code-review
    - evidence
    - quality
    - regression
    - correctness
  file_globs: []
  mode: mandatory
  priority: high
  conflicts_with: []
---

# Evidence-Driven Code Review Protocol

Verify that the implemented change satisfies the ticket contract cleanly, safely, and minimally—backed strictly by observed code, diff, and test evidence.

## 1. Evidence-First Inspection Sequence
1. Read `ticket.json` (`goal`, `acceptanceCriteria`, `nonGoals`, `constraints`) and `plan.json` (`writeBoundaries`, `sharedContractFiles`, `verifyCommands`).
2. Inspect the full change surface via supplied `change.diff` (`read_file`) or `ticket-flow_tf-ro`'s `flow_git_diff` (`call_mcp_tool(ServerName="ticket-flow_tf-ro", ToolName="flow_git_diff", Arguments={...})`).
3. Read complete surrounding functions, types, callers (`ticket-flow_tf-ro`'s `flow_repo_grep` / `flow_repo_files`), and tests for every modified file—never judge diff hunks in isolation.
4. Cross-check every acceptance criterion against actual implementation paths and test assertions.

## 2. Six-Point Review Checklist
1. **Acceptance Criteria & Scope**: Every AC is concretely implemented; no `nonGoals`/`constraints` violated; edits stay inside `writeBoundaries`.
2. **Functional Correctness & Edge Cases**: Boundary values, null/empty inputs, path normalization, off-by-one loops, state transitions, type safety.
3. **Error Handling & Resource Hygiene**: Failures surfaced clearly without partial state, leaked handles, or swallowed exceptions.
4. **Tests & Verification**: Deterministic tests covering both nominal and failure/edge cases; real behavioral assertions.
5. **Backward Compatibility & Regressions**: Existing public APIs, schemas, flags, and callers remain intact unless explicitly approved.
6. **Minimal & Maintainable Diff**: No unrelated refactors, dead code, debug logs, TODO placeholders, or repo pollution.

## 3. Severity & Verdict Rubric
- **`P0` (Merge Blocker)**: Unmet AC, confirmed functional bug/crash/data corruption, broken contract, regression, or severe security flaw.
- **`P1` (Should Fix)**: Missing critical edge-case guard or regression test, fragile error handling, clear maintainability hazard.
- **`P2` (Note)**: Minor clarity improvement or low-impact observation.
- **`verdict`**: `"BLOCK"` if any `P0`; `"OK_WITH_NOTES"` if 0 `P0` and >= 1 `P1`/`P2`; `"OK"` if empty.

## 4. Mandatory Checklist Receipt
- [ ] Inspected the full diff plus surrounding source files and callers.
- [ ] Checked every acceptance criterion in `ticket.json`.
- [ ] Verified every finding has exact `file:line`, concrete code `evidence`, `minimalFix`, and `verification`.
- [ ] Output strictly conforms to `schemas/finding.schema.json` with `source: "reviewer"`.
