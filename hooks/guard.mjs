#!/usr/bin/env node
// Antigravity lifecycle hook handler for agy-ticket-flow.
// Strictly emits camelCase protojson matching Antigravity's hook schemas.
// Uses a lightweight shared matcher (`../core/guard-store-matcher.mjs`) for a
// zero-policy-import fast path on ordinary non-ticket-flow calls when no guard
// state file exists, and lazy-loads `../core/guard-policy.mjs` whenever state
// exists or any ticket-flow / guard-integrity surface is touched (fail-closed).

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  commandMayReferenceGuardStore,
  expandHomePath,
  extractWorkflowArgs,
  getAntigravityConfigDir,
  getTicketFlowStateRoot,
  isProtectedStateWriteTarget,
  isTicketFlowWorkflowCall,
  parseMcpToolCall,
  resolveGuardStatePath,
  safeRealpath,
} from "../core/guard-store-matcher.mjs";

const HOOK_FILE = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = path.resolve(path.dirname(HOOK_FILE), "..");

let cachedPolicyModule = null;

async function loadPolicyModule() {
  if (!cachedPolicyModule) {
    cachedPolicyModule = await import("../core/guard-policy.mjs");
  }
  return cachedPolicyModule;
}

export function isPolicyModuleLoaded() {
  return cachedPolicyModule !== null;
}

function canTakePreToolFastPath(payload, cwd, statePath, stateRoot, options = {}) {
  if (fs.existsSync(statePath)) return false;

  const toolName = String(payload?.toolCall?.name ?? "").trim();
  const args =
    payload?.toolCall?.args && typeof payload.toolCall.args === "object"
      ? payload.toolCall.args
      : {};

  if (toolName === "edit_file" || toolName === "write_file") {
    const rawTarget = String(args.Path ?? args.path ?? args.TargetFile ?? "").trim();
    if (!rawTarget) return false;
    const expandedTarget = expandHomePath(rawTarget);
    const absTarget = path.isAbsolute(expandedTarget)
      ? path.resolve(expandedTarget)
      : path.resolve(cwd, expandedTarget);
    const userConfigPath = options.userConfigPath
      ? path.resolve(expandHomePath(options.userConfigPath))
      : path.join(getAntigravityConfigDir(), "ticket-flow.json");
    if (isProtectedStateWriteTarget(absTarget, stateRoot, options.stateFile, userConfigPath)) {
      return false;
    }
    return true;
  }

  if (toolName === "run_command") {
    const cmd = String(args.CommandLine ?? args.command ?? "");
    return !commandMayReferenceGuardStore(cmd, stateRoot, options.stateFile, {
      cwd,
      userConfigPath: options.userConfigPath,
    });
  }

  const mcpCall = parseMcpToolCall(toolName, args);
  if (mcpCall) {
    if (mcpCall.isPluginServer || mcpCall.isPluginMcp || mcpCall.serverMismatch) return false;
    if (mcpCall.mcpTool.startsWith("flow_")) return false;
    return true;
  }

  if (toolName === "invoke_subagent") {
    const typeName = String(args.TypeName ?? args.typeName ?? args.type ?? "").trim();
    if (!typeName || typeName.startsWith("ticket-flow-")) return false;
    const hasUpperCwd = args.Cwd !== undefined && args.Cwd !== null && args.Cwd !== "";
    const hasLowerCwd = args.cwd !== undefined && args.cwd !== null && args.cwd !== "";
    if (hasUpperCwd || hasLowerCwd) {
      if (
        (hasUpperCwd && typeof args.Cwd !== "string") ||
        (hasLowerCwd && typeof args.cwd !== "string")
      ) {
        return false;
      }
      const rawUpper = typeof args.Cwd === "string" ? args.Cwd.trim() : "";
      const rawLower = typeof args.cwd === "string" ? args.cwd.trim() : "";
      if (rawUpper && rawLower) {
        const resUpper = safeRealpath(path.resolve(cwd, expandHomePath(rawUpper)));
        const resLower = safeRealpath(path.resolve(cwd, expandHomePath(rawLower)));
        if (resUpper !== resLower) return false;
      }
      const rawSubCwd = rawUpper || rawLower;
      if (rawSubCwd) {
        const resolvedSubCwd = path.resolve(cwd, expandHomePath(rawSubCwd));
        if (safeRealpath(resolvedSubCwd) !== safeRealpath(cwd)) {
          return false;
        }
      }
    }
    return true;
  }

  if (toolName === "run_workflow") {
    const hasUpperArgs =
      args.Args && typeof args.Args === "object" && !Array.isArray(args.Args);
    const hasLowerArgs =
      args.args && typeof args.args === "object" && !Array.isArray(args.args);
    if (hasUpperArgs && hasLowerArgs) return false;

    const wfArgs = extractWorkflowArgs(args);
    // Always escalate when `Args.cwd` is supplied so full policy can inspect target workspace guard state.
    if (Object.prototype.hasOwnProperty.call(wfArgs, "cwd")) return false;

    const pkgRoot = options.packageRoot ? path.resolve(options.packageRoot) : PLUGIN_ROOT;
    if (isTicketFlowWorkflowCall(args, cwd, pkgRoot, { failClosedOnError: true })) {
      return false;
    }

    return true;
  }

  return false;
}

export async function handleHookPayload(payload, options = {}) {
  const eventName = String(payload?.hookEventName ?? "").trim();
  const cwd =
    payload?.cwd ||
    (Array.isArray(payload?.workspacePaths) && payload.workspacePaths[0]) ||
    process.cwd();

  const stateRoot = getTicketFlowStateRoot(options);
  const statePath = resolveGuardStatePath({ ...options, cwd });

  if (eventName === "SessionStart") {
    if (!fs.existsSync(statePath)) {
      // Zero-footprint, zero-policy-import fast path for ordinary workspaces
      return {};
    }
    try {
      const { loadGuardState } = await loadPolicyModule();
      loadGuardState(statePath);
    } catch {
      // Never overwrite corrupted guard state or crash SessionStart; PreToolUse fails closed.
    }
    return {};
  }

  if (eventName === "PostToolUse") {
    const toolName = String(payload?.toolCall?.name ?? "").trim();
    const toolCallId = String(payload?.toolCall?.id ?? "").trim();
    const args =
      payload?.toolCall?.args && typeof payload.toolCall.args === "object"
        ? payload.toolCall.args
        : {};

    if (toolName !== "invoke_subagent" && toolName !== "run_workflow") {
      return {};
    }

    const candidateStatePaths = [statePath];
    if (toolName === "invoke_subagent") {
      if (!toolCallId) return {};
      const rawSubCwd =
        typeof args.Cwd === "string" && args.Cwd.trim()
          ? args.Cwd.trim()
          : typeof args.cwd === "string" && args.cwd.trim()
            ? args.cwd.trim()
            : "";
      if (rawSubCwd) {
        const resolvedSubCwd = path.resolve(cwd, expandHomePath(rawSubCwd));
        if (safeRealpath(resolvedSubCwd) !== safeRealpath(cwd)) {
          const targetPath = resolveGuardStatePath(
            resolvedSubCwd,
            options.stateRoot ? { stateRoot: options.stateRoot } : {},
          );
          if (targetPath !== statePath) {
            candidateStatePaths.push(targetPath);
          }
        }
      }
    } else if (toolName === "run_workflow") {
      const wfArgs = extractWorkflowArgs(args);
      const rawWfCwd = typeof wfArgs.cwd === "string" ? wfArgs.cwd.trim() : "";
      if (rawWfCwd) {
        const resolvedWfCwd = path.resolve(cwd, expandHomePath(rawWfCwd));
        if (safeRealpath(resolvedWfCwd) !== safeRealpath(cwd)) {
          const targetPath = resolveGuardStatePath(
            resolvedWfCwd,
            options.stateRoot ? { stateRoot: options.stateRoot } : {},
          );
          if (!candidateStatePaths.includes(targetPath)) {
            candidateStatePaths.push(targetPath);
          }
        }
      }
    }

    const existingStatePaths = candidateStatePaths.filter((p) => fs.existsSync(p));
    if (existingStatePaths.length === 0) {
      return {};
    }

    try {
      const {
        isAsyncBackgroundSubagentResponse,
        loadGuardState,
        releaseWriteLock,
        saveGuardState,
      } = await loadPolicyModule();

      if (toolName === "invoke_subagent" && isAsyncBackgroundSubagentResponse(payload)) {
        // Subagent was launched asynchronously in the background; keep RT-06 write lock until TTL/unlock.
        return {};
      }

      if (toolName === "run_workflow" && fs.existsSync(statePath)) {
        try {
          const parentState = loadGuardState(statePath);
          const pendingTargetCwd = parentState?.pendingForceAskTarget?.targetCwd;
          if (typeof pendingTargetCwd === "string" && pendingTargetCwd.trim()) {
            const pendingTargetPath = resolveGuardStatePath(
              pendingTargetCwd,
              options.stateRoot ? { stateRoot: options.stateRoot } : {},
            );
            if (fs.existsSync(pendingTargetPath) && !existingStatePaths.includes(pendingTargetPath)) {
              existingStatePaths.push(pendingTargetPath);
            }
          }
        } catch {
          // Best-effort discovery of pending subdir force_ask target state.
        }
      }

      for (const curPath of existingStatePaths) {
        try {
          const state = loadGuardState(curPath);
          let next = state;
          let dirty = false;

          if (toolCallId) {
            const prevLockCount = Array.isArray(next.activeLocks) ? next.activeLocks.length : 0;
            const hadMatch =
              Array.isArray(next.activeLocks) &&
              next.activeLocks.some((lock) => lock?.lockId === toolCallId);
            next = releaseWriteLock(next, toolCallId);
            if (hadMatch || next.activeLocks.length !== prevLockCount) {
              dirty = true;
            }
          }

          if (toolName === "run_workflow") {
            const pa = next.planApproval;
            if (pa && typeof pa === "object" && pa.approvalSource === "force_ask") {
              const expired =
                typeof pa.expiresAt !== "number" ||
                !Number.isFinite(pa.expiresAt) ||
                Date.now() > pa.expiresAt;
              const matchesCall = !pa.toolCallId || (toolCallId && pa.toolCallId === toolCallId);
              if (matchesCall || pa.workflowConsumed === true || expired) {
                next = {
                  ...next,
                  planApproval: null,
                };
                dirty = true;
              }
            }

            const pft = next.pendingForceAskTarget;
            if (pft && typeof pft === "object") {
              const expired =
                typeof pft.expiresAt !== "number" ||
                !Number.isFinite(pft.expiresAt) ||
                Date.now() > pft.expiresAt;
              const matchesCall = !pft.toolCallId || (toolCallId && pft.toolCallId === toolCallId);
              if (matchesCall || expired) {
                next = {
                  ...next,
                  pendingForceAskTarget: null,
                };
                dirty = true;
              }
            }
          }

          if (dirty) {
            saveGuardState(curPath, next);
          }
        } catch {
          // Best-effort per-path cleanup on PostToolUse; never clear readOnly/activeWriteBoundaries or overwrite corrupted state.
        }
      }
    } catch {
      // Best-effort lock/token cleanup on PostToolUse.
    }
    return {};
  }

  if (eventName === "PreToolUse") {
    if (canTakePreToolFastPath(payload, cwd, statePath, stateRoot, options)) {
      return { decision: "allow" };
    }

    const { evaluatePreToolUse, loadGuardState, saveGuardState } = await loadPolicyModule();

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

    if (Array.isArray(evaluated._extraStateWrites)) {
      for (const writeSpec of evaluated._extraStateWrites) {
        if (!writeSpec?.statePath || !writeSpec?.state) continue;
        try {
          saveGuardState(writeSpec.statePath, writeSpec.state);
        } catch {
          return {
            decision: "deny",
            reason:
              "ticket-flow guard failed to persist target workspace guard state transition (fail-closed).",
          };
        }
      }
    }

    const out = { decision: evaluated.decision || "allow" };
    if (evaluated.reason) out.reason = evaluated.reason;
    return out;
  }

  return {};
}

async function main() {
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
    const response = await handleHookPayload(payload);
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
  path.resolve(process.argv[1]) === path.resolve(HOOK_FILE);
if (isMain) {
  main();
}
