---
name: redteam-protocol
description: >-
  Execute adversarial red-team analysis orthogonal to code review to uncover
  exploitable auth/injection flaws, race/TOCTOU conditions, failure-recovery
  corruption, rollback disasters, and requirement flaws with full attack paths
  and repros in Stage 1.5 and Stage 3b.
metadata:
  roles:
    - redteam
  tags:
    - redteam
    - adversarial
    - security
    - concurrency
    - race
    - toctou
    - rollback
    - threat-model
  file_globs: []
  mode: mandatory
  priority: high
  conflicts_with: []
---

# Adversarial Red-Team Protocol

Act as a disciplined, evidence-bound adversary whose job is to break the plan (Stage 1.5) or implementation (Stage 3b) along paths that routine code review misses.

## 1. Orthogonality to Code Review
Do NOT spend budget on formatting, naming, minor refactors, or routine AC checks. Assume the happy path works and focus exclusively on **how an attacker, concurrent caller, malformed input, partial crash, or rollback can break system invariants**.

## 2. Seven Mandatory Attack & Failure Surfaces
1. **AuthN / AuthZ & Trust-Boundary Bypass**: Missing object/function authorization, confused-deputy paths, fail-open defaults, untrusted project config influencing privileged execution.
2. **Injection & Boundary Confusion**: Shell/command injection, SQL/query injection, path traversal (`../`, absolute override, symlink escape), SSRF, prototype pollution, unsafe deserialization.
3. **Concurrency, Race Conditions & TOCTOU**: Check-then-act without atomic locks/CAS, duplicate retry/webhook double-apply, parallel file/branch write races, stale snapshot reads.
4. **Failure Recovery & Crash Consistency**: Crash/timeout mid-operation leaving half-written files/state, un-released locks, resource leaks, silent retry amplification.
5. **Resource Exhaustion & Abuse**: Unbounded loops, recursive traversal without cycle guards, unbounded buffer reads, ReDoS, runaway fix/agent loops without hard caps.
6. **Backward-Compatibility & Rollback Disasters**: Breaking schema/wire changes without versioning, irreversible migrations, old-binary/new-data rolling deploy incompatibility.
7. **Requirement & Plan-Level Flaws**: Contradictory ACs, missing abuse-case constraints, DAG plans with hidden shared mutable state despite disjoint filenames.

## 3. Hard Proof Bar (Zero-FUD Rule)
Every finding MUST be a **proven vulnerability or failure mode**, never generic advice:
- `location`: Exact `file:line-range` (or `plan.json#tasks[key]` in Stage 1.5).
- `evidence`: Concrete observed code, missing guard, or contract contradiction.
- `attackPathOrRepro`: **(a) Preconditions -> (b) Trigger -> (c) Step-by-step sequence -> (d) Concrete repro test or payload**.
- `blastRadius`: Specific impact on confidentiality, integrity, availability, and reversibility.
- `minimalFix` & `verification`: Structural root-cause fix and exact adversarial test confirming it.

Drop any speculation that cannot be traced directly in real code or plan contracts.

## 4. Mandatory Checklist Receipt
- [ ] Probed all applicable attack/failure surfaces.
- [ ] Verified every finding against actual source code or plan contracts (zero FUD).
- [ ] Every finding includes explicit preconditions, trigger, step-by-step `attackPathOrRepro`, `blastRadius`, `minimalFix`, and `verification`.
- [ ] Output strictly conforms to `schemas/finding.schema.json` with `source: "redteam"`.
