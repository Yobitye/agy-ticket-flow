#!/usr/bin/env node
// Local operator CLI for managing agy-ticket-flow workspace guard state (F-02).
// Agents are blocked from running this CLI via PreToolUse hook guard integrity protection.

import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { HITL_RANK, VALID_HITL_MODES } from "../core/config.mjs";
import {
  createDefaultGuardState,
  createDefaultSessionGuard,
  grantPlanApproval,
  loadGuardState,
  MAX_SESSION_ENTRIES,
  pruneSessionGuards,
  releaseWriteLock,
  resolveGuardStatePath,
  saveGuardState,
} from "../core/guard-policy.mjs";

const FORBIDDEN_SESSION_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const USAGE = [
  "Usage: node scripts/ticket-flow-guard.mjs <command> [options]",
  "",
  "Commands:",
  "  status [--cwd <dir>]",
  "  trust --on|--off [--cwd <dir>]",
  "  set-read-only --on|--off [--session <id>] [--cwd <dir>]",
  "  set-hitl-floor <strict|semi-auto|auto> [--session <id>] [--cwd <dir>]",
  "  grant-approval --mission <id> --digest <hex> [--ttl-ms <ms>] [--cwd <dir>]",
  "  revoke-approval [--cwd <dir>]",
  "  reset [--cwd <dir>]",
  "  unlock <lockId|--all> [--cwd <dir>]",
  "",
  "Global options:",
  "  --cwd <dir>         Target workspace directory (default: process.cwd())",
  "  --state-root <dir>  Override guard state store root",
  "  --state-file <path> Override exact guard state file path",
].join("\n");

const VALUE_FLAGS = new Set([
  "--cwd",
  "--state-root",
  "--state-file",
  "--session",
  "--mission",
  "--mission-id",
  "--digest",
  "--plan-digest",
  "--ttl-ms",
  "--level",
]);

function parseArgs(argv) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token === "--help" || token === "-h") {
      flags.help = true;
      continue;
    }
    if (VALUE_FLAGS.has(token)) {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        throw new Error(`Option '${token}' requires a value.`);
      }
      flags[token] = next;
      i += 1;
      continue;
    }
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx !== -1) {
        flags[token.slice(0, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        flags[token] = true;
      }
      continue;
    }
    positional.push(token);
  }
  return { flags, positional };
}

export function runGuardCli(argv) {
  const { flags, positional } = parseArgs(argv);
  if (flags.help || positional.length === 0) {
    return { exitCode: flags.help ? 0 : 2, text: USAGE, isError: !flags.help };
  }

  const command = positional[0];
  const restPositional = positional.slice(1);
  const cwd = flags["--cwd"] ? path.resolve(flags["--cwd"]) : process.cwd();
  const resolveOpts = {
    ...(flags["--state-root"] ? { stateRoot: flags["--state-root"] } : {}),
    ...(flags["--state-file"] ? { stateFile: flags["--state-file"] } : {}),
  };
  const statePath = resolveGuardStatePath(cwd, resolveOpts);

  switch (command) {
    case "status": {
      const state = loadGuardState(statePath);
      return { exitCode: 0, output: { statePath, state } };
    }

    case "set-read-only": {
      const turnOn = flags["--on"] === true;
      const turnOff = flags["--off"] === true;
      if (turnOn === turnOff) {
        return {
          exitCode: 2,
          text: "Error: set-read-only requires exactly one of --on or --off.\n\n" + USAGE,
          isError: true,
        };
      }
      const rawSession = flags["--session"];
      const sessionId = typeof rawSession === "string" ? rawSession.trim() : "";
      if (rawSession !== undefined && (!sessionId || FORBIDDEN_SESSION_KEYS.has(sessionId))) {
        return {
          exitCode: 2,
          text: `Error: --session requires a valid session ID; got '${String(rawSession)}'.`,
          isError: true,
        };
      }

      const state = loadGuardState(statePath);
      const nowIso = new Date().toISOString();

      if (sessionId) {
        const nextSessions = { ...(state.sessionGuards ?? {}) };
        const existing = Object.prototype.hasOwnProperty.call(nextSessions, sessionId)
          ? nextSessions[sessionId]
          : null;
        if (turnOn) {
          const baseEntry = existing ?? {
            ...createDefaultSessionGuard(),
            activeWorkspaceRoot: state.activeWorkspaceRoot || cwd,
          };
          Object.defineProperty(nextSessions, sessionId, {
            value: {
              ...baseEntry,
              readOnly: true,
              readOnlySource: "operator",
              updatedAt: nowIso,
            },
            enumerable: true,
            writable: true,
            configurable: true,
          });
        } else if (existing) {
          Object.defineProperty(nextSessions, sessionId, {
            value: {
              ...existing,
              readOnly: false,
              readOnlySource: null,
              updatedAt: nowIso,
            },
            enumerable: true,
            writable: true,
            configurable: true,
          });
        }
        const next = saveGuardState(statePath, {
          ...state,
          sessionGuards: pruneSessionGuards(nextSessions, MAX_SESSION_ENTRIES, sessionId),
          activeWorkspaceRoot: state.activeWorkspaceRoot || cwd,
        });
        return { exitCode: 0, output: { statePath, state: next } };
      }

      if (turnOn) {
        const next = saveGuardState(statePath, {
          ...state,
          readOnly: true,
          readOnlySource: "operator",
          activeWorkspaceRoot: state.activeWorkspaceRoot || cwd,
        });
        return { exitCode: 0, output: { statePath, state: next } };
      }

      // Workspace-wide --off clears workspace readOnly AND clears readOnly across all sessionGuards
      const clearedSessions = {};
      for (const [k, entry] of Object.entries(state.sessionGuards ?? {})) {
        if (FORBIDDEN_SESSION_KEYS.has(k)) continue;
        Object.defineProperty(clearedSessions, k, {
          value: {
            ...entry,
            readOnly: false,
            readOnlySource: null,
            updatedAt: nowIso,
          },
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      const next = saveGuardState(statePath, {
        ...state,
        readOnly: false,
        readOnlySource: null,
        sessionGuards: clearedSessions,
        activeWorkspaceRoot: state.activeWorkspaceRoot || cwd,
      });
      return { exitCode: 0, output: { statePath, state: next } };
    }

    case "trust": {
      const turnOn = flags["--on"] === true;
      const turnOff = flags["--off"] === true;
      if (turnOn === turnOff) {
        return {
          exitCode: 2,
          text: "Error: trust requires exactly one of --on or --off.\n\n" + USAGE,
          isError: true,
        };
      }
      const state = loadGuardState(statePath);
      const next = saveGuardState(statePath, {
        ...state,
        trustedWorkspace: turnOn,
        activeWorkspaceRoot: state.activeWorkspaceRoot || cwd,
      });
      return { exitCode: 0, output: { statePath, state: next } };
    }

    case "set-hitl-floor": {
      const level = String(flags["--level"] ?? restPositional[0] ?? "").trim();
      if (!VALID_HITL_MODES.has(level)) {
        return {
          exitCode: 2,
          text: `Error: set-hitl-floor requires a valid level (strict, semi-auto, auto); got '${level || "(missing)"}'.`,
          isError: true,
        };
      }
      const rawSession = flags["--session"];
      const sessionId = typeof rawSession === "string" ? rawSession.trim() : "";
      if (rawSession !== undefined && (!sessionId || FORBIDDEN_SESSION_KEYS.has(sessionId))) {
        return {
          exitCode: 2,
          text: `Error: --session requires a valid session ID; got '${String(rawSession)}'.`,
          isError: true,
        };
      }

      const state = loadGuardState(statePath);
      const nowIso = new Date().toISOString();

      if (sessionId) {
        const nextSessions = { ...(state.sessionGuards ?? {}) };
        const existing = Object.prototype.hasOwnProperty.call(nextSessions, sessionId)
          ? nextSessions[sessionId]
          : null;
        const baseEntry = existing ?? {
          ...createDefaultSessionGuard(),
          activeWorkspaceRoot: state.activeWorkspaceRoot || cwd,
        };
        Object.defineProperty(nextSessions, sessionId, {
          value: {
            ...baseEntry,
            minimumHitl: level,
            updatedAt: nowIso,
          },
          enumerable: true,
          writable: true,
          configurable: true,
        });
        const next = saveGuardState(statePath, {
          ...state,
          sessionGuards: pruneSessionGuards(nextSessions, MAX_SESSION_ENTRIES, sessionId),
          activeWorkspaceRoot: state.activeWorkspaceRoot || cwd,
        });
        return { exitCode: 0, output: { statePath, state: next } };
      }

      // Workspace-wide floor update: clamp/clear any sessionGuards[*].minimumHitl strictly higher than `level`
      const newRank = HITL_RANK[level];
      const adjustedSessions = {};
      for (const [k, entry] of Object.entries(state.sessionGuards ?? {})) {
        if (FORBIDDEN_SESSION_KEYS.has(k)) continue;
        const entryHitl = entry?.minimumHitl;
        const shouldClear =
          typeof entryHitl === "string" &&
          Object.prototype.hasOwnProperty.call(HITL_RANK, entryHitl) &&
          HITL_RANK[entryHitl] > newRank;
        Object.defineProperty(adjustedSessions, k, {
          value: shouldClear
            ? {
                ...entry,
                minimumHitl: null,
                updatedAt: nowIso,
              }
            : entry,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      const next = saveGuardState(statePath, {
        ...state,
        minimumHitl: level,
        minimumHitlSource: "operator",
        sessionGuards: adjustedSessions,
        activeWorkspaceRoot: state.activeWorkspaceRoot || cwd,
      });
      return { exitCode: 0, output: { statePath, state: next } };
    }

    case "grant-approval": {
      const missionId = String(flags["--mission"] ?? flags["--mission-id"] ?? "").trim();
      const planDigest = String(flags["--digest"] ?? flags["--plan-digest"] ?? "").trim();
      if (!missionId || !planDigest) {
        return {
          exitCode: 2,
          text: "Error: grant-approval requires both --mission <id> and --digest <hex>.",
          isError: true,
        };
      }
      let ttlMs;
      if (flags["--ttl-ms"] !== undefined) {
        ttlMs = Number(flags["--ttl-ms"]);
        if (!Number.isFinite(ttlMs) || ttlMs <= 0) {
          return {
            exitCode: 2,
            text: `Error: --ttl-ms must be a positive number; got '${flags["--ttl-ms"]}'.`,
            isError: true,
          };
        }
      }
      const state = loadGuardState(statePath);
      const granted = grantPlanApproval(state, { missionId, planDigest, ttlMs });
      const next = saveGuardState(statePath, {
        ...granted,
        activeWorkspaceRoot: granted.activeWorkspaceRoot || cwd,
      });
      return { exitCode: 0, output: { statePath, state: next } };
    }

    case "revoke-approval": {
      const state = loadGuardState(statePath);
      const next = saveGuardState(statePath, { ...state, planApproval: null });
      return { exitCode: 0, output: { statePath, state: next } };
    }

    case "reset": {
      // Directly writes fresh default state so operators can recover from corrupted guard files.
      const next = saveGuardState(statePath, createDefaultGuardState());
      return { exitCode: 0, output: { statePath, state: next } };
    }

    case "unlock": {
      const unlockAll = flags["--all"] === true;
      const lockId = String(restPositional[0] ?? "").trim();
      if (!unlockAll && !lockId) {
        return {
          exitCode: 2,
          text: "Error: unlock requires either <lockId> or --all.",
          isError: true,
        };
      }
      const state = loadGuardState(statePath);
      const updated = unlockAll
        ? { ...state, activeLocks: [] }
        : releaseWriteLock(state, lockId);
      const next = saveGuardState(statePath, updated);
      return { exitCode: 0, output: { statePath, state: next } };
    }

    default:
      return {
        exitCode: 2,
        text: `Error: Unknown guard command '${command}'.\n\n${USAGE}`,
        isError: true,
      };
  }
}

function main() {
  try {
    const res = runGuardCli(process.argv.slice(2));
    if (res.output !== undefined) {
      process.stdout.write(`${JSON.stringify(res.output, null, 2)}\n`);
    } else if (res.text) {
      const stream = res.isError ? process.stderr : process.stdout;
      stream.write(`${res.text}\n`);
    }
    process.exit(res.exitCode);
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main();
}
