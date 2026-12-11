---
name: security-threat-model
description: >-
  Apply STRIDE-based threat modeling, trust-boundary enforcement, fail-closed
  authorization, path canonicalization, and command-injection prevention whenever
  changes touch auth, permissions, trust checks, config loading, shell execution,
  file paths, or untrusted inputs.
metadata:
  roles:
    - planner
    - worker
    - reviewer
    - redteam
  tags:
    - security
    - auth
    - authz
    - authn
    - trust-boundary
    - injection
    - secret
    - path-traversal
    - ssrf
    - command-injection
    - crypto
  file_globs:
    - "**/auth/**"
    - "**/security/**"
    - "**/middleware/**"
    - "**/permissions/**"
    - "**/*guard*.*"
    - "**/*trust*.*"
    - "**/config*.*"
  mode: mandatory
  priority: high
  conflicts_with: []
---

# Security & Trust-Boundary Threat Modeling Protocol

Identify trust boundaries explicitly and enforce fail-closed controls wherever untrusted input meets privileged execution, filesystem access, or sensitive data.

## 1. Map Trust Boundaries First
- Untrusted external requests, webhooks, ticket text, or third-party skill/config files.
- Untrusted repository configurations or scripts (`trusted !== true` MUST ignore project config, custom workflows, and host gate commands).
- Privilege transitions from read-only analysis roles to writer or host-command execution contexts.

## 2. Core Security Controls (STRIDE-Aligned)
1. **Default-Deny AuthN & AuthZ**: Enforce function- and object-level checks; fail closed on missing/invalid claims or unknown trust state.
2. **Zero Command & Query Injection**: Never interpolate untrusted strings into shell commands (`sh -c`, `exec`, `eval`) or raw SQL. Use argument arrays (`execFile`/`subprocess.run(..., shell=False)`) or static trusted allowlists.
3. **Path Canonicalization & Containment**: Reject absolute paths, drive letters, null bytes, and `..` where repo-relative paths are required; verify canonical `realpath` containment within the allowed root.
4. **Secret Hygiene**: Never hardcode secrets or log them into artifacts, error envelopes, or durable Mission state.
5. **Resource & Abuse Resistance**: Bound recursion depth, graph cycles, payload read sizes, and retry/fix loops.

## 3. Mandatory Checklist Receipt
- [ ] All trust boundaries fail closed.
- [ ] No untrusted input is interpolated into shell commands, queries, or dynamic code execution.
- [ ] All user/config-supplied paths enforce canonical containment.
- [ ] Authorization checks verify both identity and resource ownership without TOCTOU gaps.
- [ ] Secrets are excluded from logs, diffs, error messages, and persisted artifacts.
