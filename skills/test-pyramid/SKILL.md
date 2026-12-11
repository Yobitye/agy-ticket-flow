---
name: test-pyramid
description: >-
  Build fast, deterministic, high-signal unit, contract, and integration tests
  covering happy paths, boundary conditions, failure modes, and concurrency
  regressions.
metadata:
  roles:
    - worker
    - integrator
    - reviewer
  tags:
    - testing
    - test
    - unit-test
    - integration-test
    - regression
    - race-test
    - coverage
    - vitest
    - jest
    - unittest
  file_globs:
    - "**/tests/**"
    - "**/test/**"
    - "**/*.test.*"
    - "**/*.spec.*"
    - "**/__tests__/**"
  mode: mandatory
  priority: normal
  conflicts_with: []
---

# Practical Test Pyramid & Regression Protocol

Write the smallest set of fast, deterministic tests that genuinely prove behavioral correctness and prevent regressions—never inflate coverage with vacuous assertions.

## 1. Choose the Right Test Layer
1. **Unit Tests (Base)**: Test pure logic, parsers, validators, config merging, state transitions, and error paths directly with zero external I/O.
2. **Contract & Integration Tests (Middle)**: Test module boundaries, schema conformance, transactions, concurrency/idempotency, and CLI/hook/MCP contracts against real temporary fixtures.
3. **End-to-End / Smoke Tests (Top)**: Reserve for critical happy-path + failure-path orchestration seams.

## 2. Mandatory Coverage Matrix
- **Nominal path**: Primary acceptance criteria behavior.
- **Boundary & negative inputs**: Empty/null inputs, malformed data, out-of-range values, invalid paths (`..`, absolute/symlink escape), untrusted states.
- **Failure & cleanup paths**: Thrown errors, rollback, idempotent cleanup, non-zero exit codes.
- **Bug reproduction**: Targeted regression test failing before the fix and passing after.
- **Concurrency / idempotency**: Exercise concurrent or repeated invocations when state mutations or locks are touched.

## 3. Determinism & Hygiene Rules
- Zero flakiness: no wall-clock races, external network calls, or leaked global state.
- Clean temp isolation inside `os.tmpdir()`, always cleaned up in `afterEach`/`finally`.
- Assert real outcomes rather than over-mocked stubs.

## 4. Mandatory Checklist Receipt
- [ ] Tests match the change layer.
- [ ] Both happy-path AC and negative/edge/error cases are asserted meaningfully.
- [ ] All tests are deterministic and clean up temp dirs.
- [ ] Verification commands were executed and exact pass/fail outputs reported.
