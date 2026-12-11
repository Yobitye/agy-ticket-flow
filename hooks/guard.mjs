#!/usr/bin/env node
// Antigravity lifecycle hook handler for agy-ticket-flow.
// Strictly emits camelCase protojson matching Antigravity's hook schemas.
// Enforces fail-closed workspace-scoped guardrails across main sessions, subagents, and workflows.

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  evaluatePreToolUse,
  loadGuardState,
  releaseWriteLock,
  resolveGuardStatePath,
  saveGuardState,
} from "../core/guard-policy.mjs";

export function handleHookPayload(payload, options = {}) {
  const eventName = String(payload?.hookEventName ?? "").trim();
  const cwd =
    payload?.cwd ||
    (Array.isArray(payload?.workspacePaths) && payload.workspacePaths[0]) ||
    process.cwd();

  const statePath = resolveGuardStatePath(cwd, {
    stateFile: options.stateFile,
    stateRoot: options.stateRoot,
  });

  if (eventName === "SessionStart") {
    try {
      // Zero-footprint SessionStart: do NOT create guard state files or persist default
      // minimumHitl for ordinary workspaces. Only validate any existing state file in place,
      // leaving corrupted files untouched so subsequent PreToolUse calls fail closed.
      loadGuardState(statePath);
    } catch {
      // Never overwrite corrupted guard state or crash SessionStart; PreToolUse fails closed.
    }
    return {};
  }

  if (eventName === "PreToolUse") {
    let state;
    try {
      state = loadGuardState(statePath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        decision: "deny",
        reason: `ticket-flow guard fail-closed: ${msg}`,
      };
    }

    let evaluated;
    try {
      evaluated = evaluatePreToolUse(payload, state, {
        stateFile: options.stateFile,
        stateRoot: options.stateRoot,
        ...(options.packageRoot ? { packageRoot: options.packageRoot } : {}),
        ...(options.userConfigPath ? { userConfigPath: options.userConfigPath } : {}),
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        decision: "deny",
        reason: `ticket-flow guard fail-closed: ${msg}`,
      };
    }

    if (evaluated._nextState) {
      try {
        saveGuardState(statePath, evaluated._nextState);
      } catch {
        return {
          decision: "deny",
          reason:
            "ticket-flow guard failed to persist guard state transition (fail-closed).",
        };
      }
    }

    const out = { decision: evaluated.decision || "allow" };
    if (evaluated.reason) out.reason = evaluated.reason;
    return out;
  }

  if (eventName === "PostToolUse") {
    const toolName = String(payload?.toolCall?.name ?? "").trim();
    const toolCallId = String(payload?.toolCall?.id ?? "").trim();

    if ((toolName === "invoke_subagent" || toolName === "run_workflow") && toolCallId) {
      try {
        const state = loadGuardState(statePath);
        const prevLockCount = Array.isArray(state.activeLocks) ? state.activeLocks.length : 0;
        const hadMatch =
          Array.isArray(state.activeLocks) &&
          state.activeLocks.some((lock) => lock?.lockId === toolCallId);
        const next = releaseWriteLock(state, toolCallId);
        if (hadMatch || next.activeLocks.length !== prevLockCount) {
          saveGuardState(statePath, next);
        }
      } catch {
        // Best-effort lock cleanup on PostToolUse; never clear readOnly/activeWriteBoundaries or overwrite corrupted state.
      }
    }
    return {};
  }

  return {};
}

function main() {
  let raw = "";
  try {
    raw = fs.readFileSync(0, "utf8").trim();
  } catch {
    process.stdout.write(
      `${JSON.stringify({
        decision: "deny",
        reason: "ticket-flow guard fail-closed: failed to read hook stdin payload.",
      })}\n`,
    );
    return;
  }

  if (!raw) {
    process.stdout.write("{}\n");
    return;
  }

  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    process.stdout.write(
      `${JSON.stringify({
        decision: "deny",
        reason: "ticket-flow guard fail-closed: malformed hook stdin payload.",
      })}\n`,
    );
    return;
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    process.stdout.write(
      `${JSON.stringify({
        decision: "deny",
        reason: "ticket-flow guard fail-closed: hook stdin payload must be a JSON object.",
      })}\n`,
    );
    return;
  }

  try {
    const response = handleHookPayload(payload);
    process.stdout.write(`${JSON.stringify(response)}\n`);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stdout.write(
      `${JSON.stringify({
        decision: "deny",
        reason: `ticket-flow guard fail-closed: ${msg}`,
      })}\n`,
    );
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
