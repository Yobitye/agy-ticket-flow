#!/usr/bin/env node
// Local operator CLI for managing agy-ticket-flow workspace guard state (F-02).
// Agents are blocked from running this CLI via PreToolUse hook guard integrity protection.

import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  expandHomePath,
  getAntigravityConfigDir,
  HITL_RANK,
  VALID_HITL_MODES,
} from "../core/config.mjs";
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

export const CONFIG_PROFILES = Object.freeze({
  personal: Object.freeze({
    preset: "fast",
    hitl: "semi-auto",
    hitlApprovalMode: "force_ask",
  }),
  auto: Object.freeze({
    preset: "fast",
    hitl: "auto",
    hitlApprovalMode: "force_ask",
  }),
  team: Object.freeze({
    preset: "standard",
    hitl: "semi-auto",
    hitlApprovalMode: "cli-token",
  }),
  strict: Object.freeze({
    preset: "strict",
    hitl: "strict",
    hitlApprovalMode: "cli-token",
  }),
});

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeJsonValue(value) {
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonValue(item));
  }
  if (isPlainObject(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_SESSION_KEYS.has(k)) continue;
      Object.defineProperty(out, k, {
        value: sanitizeJsonValue(v),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return out;
  }
  return value;
}

function atomicWriteJson(targetPath, payload) {
  const resolved = path.resolve(targetPath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup
    }
    throw err;
  }
  return resolved;
}

const USAGE = [
  "Usage: node scripts/ticket-flow-guard.mjs <command> [options]",
  "",
  "Commands:",
  "  status [--cwd <dir>]",
  "  init <personal|auto|team|strict> [--trust] [--force] [--cwd <dir>] [--config-file <path>]",
  "  trust --on|--off [--cwd <dir>]",
  "  set-read-only --on|--off [--session <id>] [--cwd <dir>]",
  "  set-hitl-floor <strict|semi-auto|auto> [--session <id>] [--cwd <dir>]",
  "  grant-approval --mission <id> --digest <hex> [--ttl-ms <ms>] [--cwd <dir>]",
  "  revoke-approval [--cwd <dir>]",
  "  reset [--cwd <dir>]",
  "  unlock <lockId|--all> [--cwd <dir>]",
  "",
  "Profiles (for init):",
  "  personal            preset=fast, hitl=semi-auto, hitlApprovalMode=force_ask (daily solo dev)",
  "  auto                preset=fast, hitl=auto, hitlApprovalMode=force_ask (zero-pause solo dev; strict stays CLI-gated)",
  "  team                preset=standard, hitl=semi-auto, hitlApprovalMode=cli-token (team compliance floor)",
  "  strict              preset=strict, hitl=strict, hitlApprovalMode=cli-token (production/high-compliance)",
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
  "--profile",
  "--config-file",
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

    case "init": {
      const flagProfile =
        typeof flags["--profile"] === "string" ? flags["--profile"].trim() : "";
      const posProfile = String(restPositional[0] ?? "").trim();
      if (flagProfile && posProfile && flagProfile !== posProfile) {
        return {
          exitCode: 2,
          text: `Error: Conflicting profile arguments '${flagProfile}' and '${posProfile}'.`,
          isError: true,
        };
      }
      const profileName = flagProfile || posProfile;
      if (!profileName || !Object.prototype.hasOwnProperty.call(CONFIG_PROFILES, profileName)) {
        return {
          exitCode: 2,
          text: `Error: init requires a valid profile (${Object.keys(CONFIG_PROFILES).join(", ")}); got '${profileName || "(missing)"}'.\n\n${USAGE}`,
          isError: true,
        };
      }
      const profileValues = CONFIG_PROFILES[profileName];
      const configPath = flags["--config-file"]
        ? path.resolve(expandHomePath(flags["--config-file"]))
        : path.join(getAntigravityConfigDir(), "ticket-flow.json");
      const forceOverwrite = flags["--force"] === true;

      let baseConfig = { version: 1 };
      let mergedExisting = false;
      if (!forceOverwrite && fs.existsSync(configPath)) {
        let parsed;
        try {
          parsed = JSON.parse(fs.readFileSync(configPath, "utf8"));
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            exitCode: 1,
            text: `Error: Existing config '${configPath}' is invalid JSON (${msg}); fix it or re-run with --force to overwrite.`,
            isError: true,
          };
        }
        if (!isPlainObject(parsed)) {
          return {
            exitCode: 1,
            text: `Error: Existing config '${configPath}' must be a JSON object; fix it or re-run with --force to overwrite.`,
            isError: true,
          };
        }
        baseConfig = sanitizeJsonValue(parsed);
        if (baseConfig.version === undefined) {
          baseConfig.version = 1;
        }
        mergedExisting = true;
      }

      const nextConfig = {
        ...baseConfig,
        ...profileValues,
      };
      atomicWriteJson(configPath, nextConfig);

      const output = {
        profile: profileName,
        configPath,
        mergedExisting,
        applied: { ...profileValues },
        config: nextConfig,
      };

      if (flags["--trust"] === true) {
        const state = loadGuardState(statePath);
        const nextGuard = saveGuardState(statePath, {
          ...state,
          trustedWorkspace: true,
          activeWorkspaceRoot: state.activeWorkspaceRoot || cwd,
        });
        output.trustedWorkspace = true;
        output.statePath = statePath;
        output.guardState = nextGuard;
      }

      return { exitCode: 0, output };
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
