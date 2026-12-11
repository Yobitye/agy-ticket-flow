---
name: contract-planning
description: >-
  Plan executable DAGs matching schemas/plan.schema.json with S/M/L sizing,
  contract-first ordering, disjoint writeBoundaries, mandatory branch/worktree
  isolation for parallel writers, and budgeted dynamic skills during Stage 1.
metadata:
  roles:
    - planner
  tags:
    - planning
    - dag
    - contract-first
    - sizing
    - worktree
    - skill-routing
    - decomposition
  file_globs: []
  mode: mandatory
  priority: high
  conflicts_with: []
---

# Contract-First Execution Planning Protocol

Design minimal, deterministic, conflict-free execution plans that pass `ticket-flow_tf-ro`'s `flow_validate_plan` (`call_mcp_tool(ServerName="ticket-flow_tf-ro", ToolName="flow_validate_plan", Arguments={...})` or `mcp_ticket-flow_tf-ro_flow_validate_plan`) and `scripts/validate-plan.mjs` on the first try.

## 1. Complexity Auto-Sizing (`S` / `M` / `L`)
- **`S` (Lightweight)**: Single module, low risk, `<= 3` files modified, no shared contract/schema break. Usually 1 serial `worker` (`worktree: false`), `needPlanRedteam: false`.
- **`M` (Standard)**: Cross-file or cross-module feature, bugfix, or refactor. 1–3 tasks; use contract-first + parallel `worktree: true` lanes only when genuine disjoint sub-problems exist. `needPlanRedteam: false` unless high-risk domain.
- **`L` (High-Risk / Large)**: Core path, authn/authz, financial/inventory consistency, schema/data migration, public contract refactor, or multi-lane parallel build. Set `needPlanRedteam: true`, freeze contracts first, isolate parallel writers with `worktree: true` (Antigravity `workspace="branch"`), and include an `integrator` task.

## 2. Contract-First Ordering
When multiple downstream tasks share interfaces, schemas, DTOs, or config shapes:
1. List those files in top-level `sharedContractFiles`.
2. Create an early Layer-0 task whose `writeBoundaries` own those contract files.
3. Have every downstream task depend on that task and put the contract files in `readHints` (never in downstream `writeBoundaries`).

## 3. DAG & Disjoint Write-Boundary Rules
1. **Task Keys**: Unique, matching `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$`; `1..32` tasks.
2. **Acyclic Dependencies**: Every `dependsOn` entry must exist; no cycles or self-dependencies.
3. **Safe Repo-Relative Paths**: Every `writeBoundaries` path must be repo-relative (no `/`, no drive letters, no `..`, no `~`, no `.git`).
4. **Concurrency & Isolation**: Any two unordered writer tasks (`worker` / `integrator`) MUST have strictly disjoint `writeBoundaries` AND BOTH MUST set `worktree: true` (mapped to Antigravity `workspace="branch"`, where each parallel lane exports its diff to a shared `patchPath`). Add a downstream `integrator` task whenever parallel `worktree: true` lanes exist.
5. **Skill Budgets & Artifact Hygiene**: Unique union of `skills.mandatory` + `skills.optional` per task `<= 4`; `reviewPlan.reviewerSkills` and `redteamSkills` each `<= 5`; zero unknown skills and zero `conflicts_with` collisions. Set `expectedOutput` to a logical artifact label stored under `artifactDir` outside the repo root (e.g., `artifact:task-<key>.md` — never inside the repository working tree).

## 4. Mandatory Checklist Receipt
- [ ] Matches `schemas/plan.schema.json` strictly (`additionalProperties: false`).
- [ ] Acyclic DAG with valid `dependsOn` keys.
- [ ] All concurrent writer pairs have strictly disjoint `writeBoundaries` AND `worktree: true`.
- [ ] Shared interfaces/schemas are frozen upstream before parallel consumers.
- [ ] Every task obeys skill budgets and zero conflict rules.
- [ ] Every ticket acceptance criterion maps to at least one task and `verifyCommands`.
