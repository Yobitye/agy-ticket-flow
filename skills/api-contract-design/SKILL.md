---
name: api-contract-design
description: >-
  Design and evolve backward-compatible APIs, JSON Schemas, TypeScript interfaces,
  and shared contracts with explicit boundary validation, idempotency, and
  contract-first freezing.
metadata:
  roles:
    - planner
    - worker
    - reviewer
  tags:
    - api
    - contract
    - schema
    - interface
    - types
    - backward-compatibility
    - versioning
    - rest
    - rpc
  file_globs:
    - "**/schemas/**"
    - "**/types/**"
    - "**/*types*.ts"
    - "**/*schema*.json"
    - "**/api/**"
    - "**/routes/**"
    - "**/controllers/**"
    - "**/contracts/**"
  mode: mandatory
  priority: high
  conflicts_with: []
---

# API & Shared Contract Design Protocol

Treat every public schema, interface, CLI flag contract, and wire payload as a durable boundary that must remain explicit, validated, and evolution-safe.

## 1. Contract-First Discipline
- Define and freeze shared types, JSON Schemas, and request/response envelopes **before** parallel workers implement producers and consumers.
- Keep one single source of truth per concept so field names, nullability, and enums never drift.
- Prefer strict schema objects (`additionalProperties: false`) for internal handoff contracts where typos must fail fast, and explicit versioning (`schemaVersion`) for persisted state.

## 2. Backward-Compatibility Rules
- **Additive by default**: Add optional fields with safe defaults instead of renaming/removing/tightening fields without a version bump or explicit ticket approval.
- **Enum & Union Safety**: Treat additions to response enums as potentially breaking for exhaustive consumers; document fallback handling.
- **Default Preservation**: Never silently flip default semantics for existing callers.

## 3. Boundary Validation & Error Semantics
- Validate all external/untrusted payloads at entry (types, required keys, length/array bounds, enum membership, path safety).
- Return structured, machine-readable error codes without leaking secrets or internal stack traces.
- For mutating operations subject to retries or concurrency, define explicit idempotency keys or conditional transitions.

## 4. Mandatory Checklist Receipt
- [ ] Shared types, schemas, and runtime validators match 1:1.
- [ ] Untrusted inputs are validated at the boundary with bounded sizes and explicit error codes.
- [ ] Changes are backward-compatible (or breaking changes are explicitly approved and versioned).
- [ ] Mutating operations define clear idempotency or conflict semantics.
- [ ] Contract tests cover both valid payloads and invalid negative cases.
