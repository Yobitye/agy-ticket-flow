import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  expandHomePath,
  getAntigravityConfigDir,
  getPackageRoot,
  getTicketFlowStateRoot,
  HITL_RANK,
  isPathWithinDir,
  resolveFlowConfig,
  safeRealpath,
  VALID_HITL_APPROVAL_MODES,
  VALID_HITL_MODES,
  VALID_PRESETS,
} from "./config.mjs";
import {
  classifyCommandGuardStoreAccess,
  extractWorkflowArgs,
  isProtectedStateWriteTarget,
  isTicketFlowWorkflowCall,
  parseMcpToolCall,
  resolveGuardStatePath,
  TICKET_FLOW_RO_TOOLS,
  tokenMentionsProtectedStore,
} from "./guard-store-matcher.mjs";
import {
  isValidMissionId,
  loadLocalMissionState,
  resolveMissionStatePath,
  SAFE_MISSION_ID_RE,
} from "./mission-state.mjs";
import {
  boundariesOverlap,
  computePlanDigest,
  GLOB_CHAR_RE,
  isPrefixDir,
  isUnsafePath,
  normalizeBoundary,
  stripGlobTail,
} from "./plan-validator.mjs";
import { globToRegExp } from "./skill-index.mjs";

export { isTicketFlowWorkflowCall, parseMcpToolCall, resolveGuardStatePath };

const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000;
export const FORCE_ASK_APPROVAL_TTL_MS = 45_000;
export const DEFAULT_LOCK_TTL_MS = 30 * 60 * 1000;
export const MAX_SESSION_ENTRIES = 64;
export const HANDSHAKE_MAX_AGE_MS = 10_000;
export const HANDSHAKE_MAX_FUTURE_SKEW_MS = 5_000;
const HEX_DIGEST_RE = /^[0-9a-f]{1,128}$/i;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const READ_ONLY_SUBAGENTS = new Set([
  "ticket-flow-scout",
  "ticket-flow-planner",
  "ticket-flow-reviewer",
  "ticket-flow-redteam",
  "research",
]);

export const TICKET_FLOW_WRITER_SUBAGENTS = new Set([
  "ticket-flow-worker",
  "ticket-flow-integrator",
]);

export const GENERIC_WRITER_SUBAGENTS = new Set(["self"]);

export const WRITER_SUBAGENTS = new Set([
  ...TICKET_FLOW_WRITER_SUBAGENTS,
  ...GENERIC_WRITER_SUBAGENTS,
]);

const ALLOWED_GIT_READ_SUBCOMMANDS = new Set([
  "status",
  "diff",
  "log",
  "show",
  "rev-parse",
  "ls-files",
]);

const ALLOWED_GIT_BRANCH_FLAGS = new Set([
  "--list",
  "--show-current",
  "-a",
  "-r",
  "--all",
  "--remotes",
]);

const ALLOWED_GIT_APPLY_FLAGS = new Set([
  "--check",
  "--stat",
  "--numstat",
  "--summary",
  "-v",
  "--verbose",
  "-3",
  "--3way",
  "--index",
  "--cached",
]);

const ALLOWED_GIT_APPLY_WHITESPACE_MODES = new Set([
  "nowarn",
  "warn",
  "fix",
  "error",
  "error-all",
]);

const CROSS_PRESET_PROGRESS_STAGES = new Set([
  "plan",
  "plan_redteam",
  "implement",
  "integrate",
  "gate",
  "review_redteam",
  "arbiter",
  "fix",
]);

const ALLOWED_SIMPLE_READ_COMMANDS = new Set(["ls", "pwd", "cat", "head", "tail", "wc"]);
const SHELL_CONTROL_RE = /[;|&`><\r\n\0\\$(){}~!]/;

const MONOTONIC_GUARD_ACTIONS = new Set([
  "status",
  "tighten_read_only",
  "tighten_hitl_floor",
  "tighten_write_boundaries",
  "revoke_plan_approval",
]);
export const SESSION_TIGHTEN_ACTIONS = new Set([
  "tighten_read_only",
  "tighten_hitl_floor",
  "tighten_write_boundaries",
]);
const READ_ONLY_MISSION_ACTIONS = new Set(["load", "resume_plan"]);

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function defineSafeProperty(target, key, value) {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function isValidSessionKey(sessionKey) {
  return (
    typeof sessionKey === "string" &&
    sessionKey.length > 0 &&
    !FORBIDDEN_KEYS.has(sessionKey)
  );
}

export function getSessionKey(payload) {
  const rootId = String(payload?.rootConversationId ?? "").trim();
  if (rootId) return rootId;
  return String(payload?.conversationId ?? "").trim();
}

export function maxHitl(...levels) {
  let best = null;
  let bestRank = -1;
  for (const lvl of levels) {
    if (lvl === null || lvl === undefined || lvl === "") continue;
    if (typeof lvl !== "string" || !Object.prototype.hasOwnProperty.call(HITL_RANK, lvl)) {
      return "strict";
    }
    const rank = HITL_RANK[lvl];
    if (rank > bestRank) {
      best = lvl;
      bestRank = rank;
    }
  }
  return best;
}

export function createDefaultSessionGuard() {
  return {
    readOnly: false,
    readOnlySource: null,
    minimumHitl: null,
    activeWriteBoundaries: null,
    activeWorkspaceRoot: null,
    updatedAt: new Date().toISOString(),
  };
}

export function pruneSessionGuards(sessionGuards, maxEntries = MAX_SESSION_ENTRIES, protectKey = null) {
  const out = {};
  if (!isPlainObject(sessionGuards)) return out;
  for (const key of Object.keys(sessionGuards)) {
    if (!isValidSessionKey(key)) continue;
    defineSafeProperty(out, key, sessionGuards[key]);
  }

  let keys = Object.keys(out);
  while (keys.length > maxEntries) {
    const evictable = keys.filter((k) => k !== protectKey);
    const nonReadOnly = evictable.filter((k) => out[k]?.readOnly !== true);
    const pool = nonReadOnly.length > 0 ? nonReadOnly : evictable.length > 0 ? evictable : keys;
    pool.sort((a, b) => {
      const ta = Date.parse(out[a]?.updatedAt ?? "") || 0;
      const tb = Date.parse(out[b]?.updatedAt ?? "") || 0;
      if (ta !== tb) return ta - tb;
      return a.localeCompare(b);
    });
    delete out[pool[0]];
    keys = Object.keys(out);
  }
  return out;
}

function hasActiveFlowSession(state, sessionKey) {
  if (!isValidSessionKey(sessionKey)) return false;
  return (
    Array.isArray(state?.activeFlowSessions) &&
    state.activeFlowSessions.some((entry) => entry?.sessionKey === sessionKey)
  );
}

export function recordActiveFlowSession(state, sessionKey, now = Date.now()) {
  if (!isValidSessionKey(sessionKey)) return state;
  const existing = Array.isArray(state?.activeFlowSessions) ? state.activeFlowSessions : [];
  const filtered = existing.filter(
    (entry) =>
      isPlainObject(entry) &&
      isValidSessionKey(entry.sessionKey) &&
      typeof entry.activatedAt === "number" &&
      Number.isFinite(entry.activatedAt) &&
      entry.sessionKey !== sessionKey,
  );
  const next = [...filtered, { sessionKey, activatedAt: now }];
  const capped = next.length > MAX_SESSION_ENTRIES ? next.slice(-MAX_SESSION_ENTRIES) : next;
  return {
    ...state,
    activeFlowSessions: capped,
  };
}

export function createDefaultGuardState() {
  return {
    schemaVersion: 1,
    readOnly: false,
    readOnlySource: null,
    trustedWorkspace: false,
    minimumHitl: null,
    minimumHitlSource: null,
    activeWriteBoundaries: null,
    activeWorkspaceRoot: null,
    planApproval: null,
    activeLocks: [],
    sessionGuards: {},
    activeFlowSessions: [],
    pendingHookSession: null,
    pendingForceAskTarget: null,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Fail-closed guard state loader.
 * Returns default state ONLY when the file does not exist.
 * Throws on unreadable, corrupted, or schema-invalid existing state files.
 */
export function loadGuardState(statePath) {
  if (!fs.existsSync(statePath)) return createDefaultGuardState();

  let parsed;
  try {
    const raw = fs.readFileSync(statePath, "utf8");
    parsed = JSON.parse(raw);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Guard state file '${statePath}' is corrupted or invalid (fail-closed): ${msg}`);
  }

  if (!isPlainObject(parsed) || parsed.schemaVersion !== 1) {
    throw new Error(`Guard state file '${statePath}' is corrupted or invalid (fail-closed).`);
  }
  if (parsed.readOnly !== undefined && typeof parsed.readOnly !== "boolean") {
    throw new Error(`Guard state file '${statePath}' has invalid 'readOnly' field (fail-closed).`);
  }
  if (
    parsed.readOnlySource !== undefined &&
    parsed.readOnlySource !== null &&
    parsed.readOnlySource !== "operator" &&
    parsed.readOnlySource !== "agent"
  ) {
    throw new Error(
      `Guard state file '${statePath}' has invalid 'readOnlySource' field (fail-closed).`,
    );
  }
  if (parsed.trustedWorkspace !== undefined && typeof parsed.trustedWorkspace !== "boolean") {
    throw new Error(
      `Guard state file '${statePath}' has invalid 'trustedWorkspace' field (fail-closed).`,
    );
  }
  if (
    parsed.minimumHitl !== undefined &&
    parsed.minimumHitl !== null &&
    (typeof parsed.minimumHitl !== "string" ||
      !Object.prototype.hasOwnProperty.call(HITL_RANK, parsed.minimumHitl))
  ) {
    throw new Error(`Guard state file '${statePath}' has invalid 'minimumHitl' field (fail-closed).`);
  }
  if (
    parsed.minimumHitlSource !== undefined &&
    parsed.minimumHitlSource !== null &&
    parsed.minimumHitlSource !== "operator" &&
    parsed.minimumHitlSource !== "agent"
  ) {
    throw new Error(
      `Guard state file '${statePath}' has invalid 'minimumHitlSource' field (fail-closed).`,
    );
  }
  if (
    parsed.activeWriteBoundaries !== undefined &&
    parsed.activeWriteBoundaries !== null &&
    (!Array.isArray(parsed.activeWriteBoundaries) ||
      !parsed.activeWriteBoundaries.every((item) => typeof item === "string"))
  ) {
    throw new Error(
      `Guard state file '${statePath}' has invalid 'activeWriteBoundaries' field (fail-closed).`,
    );
  }
  if (
    parsed.activeWorkspaceRoot !== undefined &&
    parsed.activeWorkspaceRoot !== null &&
    typeof parsed.activeWorkspaceRoot !== "string"
  ) {
    throw new Error(
      `Guard state file '${statePath}' has invalid 'activeWorkspaceRoot' field (fail-closed).`,
    );
  }
  if (
    parsed.planApproval !== undefined &&
    parsed.planApproval !== null &&
    !isPlainObject(parsed.planApproval)
  ) {
    throw new Error(
      `Guard state file '${statePath}' has invalid 'planApproval' field (fail-closed).`,
    );
  }
  if (parsed.activeLocks !== undefined && !Array.isArray(parsed.activeLocks)) {
    throw new Error(`Guard state file '${statePath}' has invalid 'activeLocks' field (fail-closed).`);
  }

  const sanitizedSessionGuards = {};
  if (parsed.sessionGuards !== undefined) {
    if (!isPlainObject(parsed.sessionGuards)) {
      throw new Error(
        `Guard state file '${statePath}' has invalid 'sessionGuards' field (fail-closed).`,
      );
    }
    for (const key of Object.keys(parsed.sessionGuards)) {
      if (!key.trim() || FORBIDDEN_KEYS.has(key)) {
        throw new Error(
          `Guard state file '${statePath}' has forbidden sessionGuards key '${key}' (fail-closed).`,
        );
      }
      const entry = parsed.sessionGuards[key];
      if (!isPlainObject(entry)) {
        throw new Error(
          `Guard state file '${statePath}' has invalid sessionGuards entry '${key}' (fail-closed).`,
        );
      }
      if (typeof entry.readOnly !== "boolean") {
        throw new Error(
          `Guard state file '${statePath}' sessionGuards['${key}'] has invalid 'readOnly' (fail-closed).`,
        );
      }
      if (
        entry.readOnlySource !== undefined &&
        entry.readOnlySource !== null &&
        entry.readOnlySource !== "operator" &&
        entry.readOnlySource !== "agent"
      ) {
        throw new Error(
          `Guard state file '${statePath}' sessionGuards['${key}'] has invalid 'readOnlySource' (fail-closed).`,
        );
      }
      if (
        entry.minimumHitl !== undefined &&
        entry.minimumHitl !== null &&
        (typeof entry.minimumHitl !== "string" ||
          !Object.prototype.hasOwnProperty.call(HITL_RANK, entry.minimumHitl))
      ) {
        throw new Error(
          `Guard state file '${statePath}' sessionGuards['${key}'] has invalid 'minimumHitl' (fail-closed).`,
        );
      }
      if (
        entry.activeWriteBoundaries !== undefined &&
        entry.activeWriteBoundaries !== null &&
        (!Array.isArray(entry.activeWriteBoundaries) ||
          !entry.activeWriteBoundaries.every((item) => typeof item === "string"))
      ) {
        throw new Error(
          `Guard state file '${statePath}' sessionGuards['${key}'] has invalid 'activeWriteBoundaries' (fail-closed).`,
        );
      }
      if (
        entry.activeWorkspaceRoot !== undefined &&
        entry.activeWorkspaceRoot !== null &&
        typeof entry.activeWorkspaceRoot !== "string"
      ) {
        throw new Error(
          `Guard state file '${statePath}' sessionGuards['${key}'] has invalid 'activeWorkspaceRoot' (fail-closed).`,
        );
      }
      if (entry.updatedAt !== undefined && typeof entry.updatedAt !== "string") {
        throw new Error(
          `Guard state file '${statePath}' sessionGuards['${key}'] has invalid 'updatedAt' (fail-closed).`,
        );
      }
      defineSafeProperty(sanitizedSessionGuards, key, {
        readOnly: entry.readOnly,
        readOnlySource: entry.readOnlySource ?? null,
        minimumHitl: entry.minimumHitl ?? null,
        activeWriteBoundaries: entry.activeWriteBoundaries ? [...entry.activeWriteBoundaries] : null,
        activeWorkspaceRoot: entry.activeWorkspaceRoot ?? null,
        updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : new Date().toISOString(),
      });
    }
  }

  let sanitizedActiveFlowSessions = [];
  if (parsed.activeFlowSessions !== undefined) {
    if (!Array.isArray(parsed.activeFlowSessions)) {
      throw new Error(
        `Guard state file '${statePath}' has invalid 'activeFlowSessions' field (fail-closed).`,
      );
    }
    for (const item of parsed.activeFlowSessions) {
      if (
        !isPlainObject(item) ||
        typeof item.sessionKey !== "string" ||
        !isValidSessionKey(item.sessionKey.trim()) ||
        typeof item.activatedAt !== "number" ||
        !Number.isFinite(item.activatedAt)
      ) {
        throw new Error(
          `Guard state file '${statePath}' has invalid 'activeFlowSessions' entry (fail-closed).`,
        );
      }
      sanitizedActiveFlowSessions.push({
        sessionKey: item.sessionKey.trim(),
        activatedAt: item.activatedAt,
      });
    }
    if (sanitizedActiveFlowSessions.length > MAX_SESSION_ENTRIES) {
      sanitizedActiveFlowSessions = sanitizedActiveFlowSessions
        .sort((a, b) => a.activatedAt - b.activatedAt)
        .slice(-MAX_SESSION_ENTRIES);
    }
  }

  let sanitizedPendingHookSession = null;
  if (parsed.pendingHookSession !== undefined && parsed.pendingHookSession !== null) {
    const p = parsed.pendingHookSession;
    if (
      !isPlainObject(p) ||
      typeof p.action !== "string" ||
      !p.action.trim() ||
      typeof p.sessionKey !== "string" ||
      !isValidSessionKey(p.sessionKey.trim()) ||
      typeof p.timestamp !== "number" ||
      !Number.isFinite(p.timestamp)
    ) {
      throw new Error(
        `Guard state file '${statePath}' has invalid 'pendingHookSession' field (fail-closed).`,
      );
    }
    sanitizedPendingHookSession = {
      action: p.action.trim(),
      sessionKey: p.sessionKey.trim(),
      timestamp: p.timestamp,
    };
  }

  let sanitizedPendingForceAskTarget = null;
  if (parsed.pendingForceAskTarget !== undefined && parsed.pendingForceAskTarget !== null) {
    const t = parsed.pendingForceAskTarget;
    if (
      !isPlainObject(t) ||
      typeof t.targetCwd !== "string" ||
      !t.targetCwd.trim() ||
      typeof t.missionId !== "string" ||
      !t.missionId.trim() ||
      typeof t.planDigest !== "string" ||
      !HEX_DIGEST_RE.test(t.planDigest.trim()) ||
      typeof t.expiresAt !== "number" ||
      !Number.isFinite(t.expiresAt) ||
      (t.toolCallId !== undefined && typeof t.toolCallId !== "string")
    ) {
      throw new Error(
        `Guard state file '${statePath}' has invalid 'pendingForceAskTarget' field (fail-closed).`,
      );
    }
    sanitizedPendingForceAskTarget = {
      targetCwd: t.targetCwd.trim(),
      missionId: t.missionId.trim(),
      planDigest: t.planDigest.trim().toLowerCase(),
      expiresAt: t.expiresAt,
      ...(typeof t.toolCallId === "string" && t.toolCallId.trim()
        ? { toolCallId: t.toolCallId.trim() }
        : {}),
    };
  }

  const base = createDefaultGuardState();
  return {
    ...base,
    readOnly: parsed.readOnly ?? base.readOnly,
    readOnlySource: parsed.readOnlySource ?? null,
    trustedWorkspace: parsed.trustedWorkspace ?? base.trustedWorkspace,
    minimumHitl: parsed.minimumHitl ?? null,
    minimumHitlSource: parsed.minimumHitlSource ?? null,
    activeWriteBoundaries: parsed.activeWriteBoundaries ? [...parsed.activeWriteBoundaries] : null,
    activeWorkspaceRoot:
      typeof parsed.activeWorkspaceRoot === "string" ? parsed.activeWorkspaceRoot : null,
    planApproval:
      parsed.planApproval && isPlainObject(parsed.planApproval)
        ? parsed.planApproval
        : null,
    activeLocks: Array.isArray(parsed.activeLocks) ? parsed.activeLocks : [],
    sessionGuards: pruneSessionGuards(sanitizedSessionGuards, MAX_SESSION_ENTRIES),
    activeFlowSessions: sanitizedActiveFlowSessions,
    pendingHookSession: sanitizedPendingHookSession,
    pendingForceAskTarget: sanitizedPendingForceAskTarget,
    updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : base.updatedAt,
  };
}

export function saveGuardState(statePath, state) {
  const resolved = path.resolve(statePath);
  const dir = path.dirname(resolved);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(resolved)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`,
  );
  const next = { ...state, updatedAt: new Date().toISOString() };
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(next, null, 2)}\n`, "utf8");
    fs.renameSync(tmpPath, resolved);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup
    }
    throw err;
  }
  return next;
}

function isBoundaryContainedIn(candidateRaw, containerRaw) {
  const cand = normalizeBoundary(candidateRaw);
  const cont = normalizeBoundary(containerRaw);
  if (!cand || !cont || cand === "." || cont === ".") return false;
  if (cand === cont) return true;

  const pCand = stripGlobTail(cand);
  const pCont = stripGlobTail(cont);

  if (!pCont.isGlob) {
    if (!pCand.isGlob) {
      return isPrefixDir(cont, cand);
    }
    return pCand.base !== "" && isPrefixDir(cont, pCand.base);
  }

  if (cont.endsWith("/**")) {
    const dirPrefix = cont.slice(0, -3);
    if (dirPrefix && !GLOB_CHAR_RE.test(dirPrefix)) {
      if (!pCand.isGlob) {
        return cand.startsWith(`${dirPrefix}/`);
      }
      return pCand.base !== "" && isPrefixDir(dirPrefix, pCand.base);
    }
  }

  if (!pCand.isGlob) {
    return globToRegExp(cont).test(cand);
  }

  return false;
}

/**
 * One-way monotonic guard tightening helper for MCP control plane (F-02).
 * Only permits read-only status inspection and monotonic tightening/revocation.
 * Rejects weakening, unlocking, resetting, or self-granting plan approvals.
 */
export function tightenGuardState(state, action, opts = {}) {
  switch (action) {
    case "status":
      return state;

    case "tighten_read_only":
      return {
        ...state,
        readOnly: true,
        readOnlySource: state.readOnlySource || "agent",
      };

    case "tighten_hitl_floor": {
      const requested = opts?.minimumHitl;
      if (typeof requested !== "string" || !VALID_HITL_MODES.has(requested)) {
        throw new Error(
          `tighten_hitl_floor requires a valid minimumHitl ('strict', 'semi-auto', or 'auto'), got '${String(requested)}'.`,
        );
      }
      if (
        state.minimumHitl &&
        Object.prototype.hasOwnProperty.call(HITL_RANK, state.minimumHitl) &&
        HITL_RANK[requested] < HITL_RANK[state.minimumHitl]
      ) {
        throw new Error(
          `Cannot weaken HITL floor from '${state.minimumHitl}' to '${requested}' via monotonic guard control (fail-closed).`,
        );
      }
      return {
        ...state,
        minimumHitl: requested,
        minimumHitlSource: state.minimumHitlSource || "agent",
      };
    }

    case "tighten_write_boundaries": {
      const rawBoundaries = opts?.writeBoundaries;
      if (!Array.isArray(rawBoundaries) || rawBoundaries.length === 0) {
        throw new Error(
          "tighten_write_boundaries requires a non-empty array of safe repo-relative writeBoundaries (cannot clear boundaries).",
        );
      }
      const normalizedNew = [];
      for (const item of rawBoundaries) {
        if (typeof item !== "string" || isUnsafePath(item)) {
          throw new Error(
            `tighten_write_boundaries rejected unsafe boundary '${String(item)}' (must be repo-relative without '..', '~', '.', or '.git').`,
          );
        }
        normalizedNew.push(normalizeBoundary(item));
      }

      let nextWorkspaceRoot = state.activeWorkspaceRoot;
      const baseCwd =
        typeof opts?.cwd === "string" && opts.cwd.trim() ? path.resolve(opts.cwd.trim()) : process.cwd();
      if (typeof opts?.workspaceRoot === "string" && opts.workspaceRoot.trim()) {
        const requestedRoot = path.resolve(baseCwd, opts.workspaceRoot.trim());
        if (nextWorkspaceRoot) {
          if (!isPathWithinDir(requestedRoot, nextWorkspaceRoot)) {
            throw new Error(
              `tighten_write_boundaries cannot widen workspaceRoot '${requestedRoot}' outside '${nextWorkspaceRoot}' (fail-closed).`,
            );
          }
          nextWorkspaceRoot = requestedRoot;
        } else {
          nextWorkspaceRoot = requestedRoot;
        }
      }

      if (Array.isArray(state.activeWriteBoundaries) && state.activeWriteBoundaries.length > 0) {
        for (const candidate of normalizedNew) {
          const contained = state.activeWriteBoundaries.some((existing) =>
            isBoundaryContainedIn(candidate, existing),
          );
          if (!contained) {
            throw new Error(
              `tighten_write_boundaries cannot widen boundary '${candidate}' outside existing boundaries [${state.activeWriteBoundaries.join(", ")}] (fail-closed).`,
            );
          }
        }
      }

      return {
        ...state,
        activeWorkspaceRoot: nextWorkspaceRoot,
        activeWriteBoundaries: normalizedNew,
      };
    }

    case "revoke_plan_approval":
      return {
        ...state,
        planApproval: null,
      };

    default:
      throw new Error(
        `Guard action '${String(action)}' is not permitted via monotonic guard control; use operator CLI 'scripts/ticket-flow-guard.mjs' for privileged guard operations.`,
      );
  }
}

/**
 * Computes effective guardrail posture for a given session key.
 * If `sessionKey` is empty or forbidden, fails closed by treating ANY active
 * session-scoped readOnly, activeWriteBoundaries, or minimumHitl across `sessionGuards` as active.
 */
export function getEffectiveGuardForSession(guardState, sessionKey) {
  const safeState = guardState && typeof guardState === "object" ? guardState : createDefaultGuardState();
  const rawMap = isPlainObject(safeState.sessionGuards) ? safeState.sessionGuards : {};
  const validKey = isValidSessionKey(sessionKey);

  const boundarySets = [];
  if (Array.isArray(safeState.activeWriteBoundaries) && safeState.activeWriteBoundaries.length > 0) {
    boundarySets.push({
      scope: "workspace",
      workspaceRoot: safeState.activeWorkspaceRoot || null,
      boundaries: [...safeState.activeWriteBoundaries],
    });
  }

  let readOnly = Boolean(safeState.readOnly);
  let minimumHitl = safeState.minimumHitl ?? null;
  let activeWorkspaceRoot = safeState.activeWorkspaceRoot || null;
  let isActiveFlowSession = false;
  let sessionGuard = null;

  if (!validKey) {
    const allEntries = Object.values(rawMap).filter((e) => isPlainObject(e));
    for (const entry of allEntries) {
      if (entry.readOnly === true) readOnly = true;
      minimumHitl = maxHitl(minimumHitl, entry.minimumHitl);
      if (Array.isArray(entry.activeWriteBoundaries) && entry.activeWriteBoundaries.length > 0) {
        boundarySets.push({
          scope: "session",
          workspaceRoot: entry.activeWorkspaceRoot || safeState.activeWorkspaceRoot || null,
          boundaries: [...entry.activeWriteBoundaries],
        });
      }
      if (!activeWorkspaceRoot && entry.activeWorkspaceRoot) {
        activeWorkspaceRoot = entry.activeWorkspaceRoot;
      }
    }
    isActiveFlowSession =
      (Array.isArray(safeState.activeFlowSessions) && safeState.activeFlowSessions.length > 0) ||
      allEntries.length > 0;
  } else {
    sessionGuard = Object.prototype.hasOwnProperty.call(rawMap, sessionKey)
      ? rawMap[sessionKey]
      : null;
    if (sessionGuard) {
      if (sessionGuard.readOnly === true) readOnly = true;
      minimumHitl = maxHitl(minimumHitl, sessionGuard.minimumHitl);
      if (
        Array.isArray(sessionGuard.activeWriteBoundaries) &&
        sessionGuard.activeWriteBoundaries.length > 0
      ) {
        boundarySets.push({
          scope: "session",
          workspaceRoot: sessionGuard.activeWorkspaceRoot || safeState.activeWorkspaceRoot || null,
          boundaries: [...sessionGuard.activeWriteBoundaries],
        });
      }
      if (sessionGuard.activeWorkspaceRoot) {
        activeWorkspaceRoot = sessionGuard.activeWorkspaceRoot;
      }
    }
    isActiveFlowSession = hasActiveFlowSession(safeState, sessionKey) || Boolean(sessionGuard);
  }

  let activeWriteBoundaries = null;
  if (boundarySets.length === 1) {
    activeWriteBoundaries = [...boundarySets[0].boundaries];
  } else if (boundarySets.length > 1) {
    const allCandidates = boundarySets.flatMap((set) => set.boundaries);
    const narrowed = [];
    const seen = new Set();
    for (const cand of allCandidates) {
      if (seen.has(cand)) continue;
      const containedInAll = boundarySets.every((set) =>
        set.boundaries.some((container) => isBoundaryContainedIn(cand, container)),
      );
      if (containedInAll) {
        seen.add(cand);
        narrowed.push(cand);
      }
    }
    activeWriteBoundaries = narrowed;
  }

  return {
    sessionKey: validKey ? sessionKey : "",
    missingSessionKey: !validKey,
    readOnly,
    minimumHitl,
    activeWriteBoundaries,
    boundarySets,
    activeWorkspaceRoot,
    isActiveFlowSession,
    sessionGuard,
  };
}

/**
 * Strictly monotonic session-scoped guard tightening helper.
 * Applies tightening into `state.sessionGuards[sessionKey]` without weakening workspace or prior session guards.
 */
export function tightenSessionGuardState(state, sessionKey, action, opts = {}) {
  if (!isValidSessionKey(sessionKey)) {
    throw new Error("Session-scoped guard tightening requires a valid non-empty sessionKey (fail-closed).");
  }
  if (!SESSION_TIGHTEN_ACTIONS.has(action)) {
    throw new Error(
      `Guard action '${String(action)}' is not permitted for session-scoped tightening (fail-closed).`,
    );
  }

  const existingMap = isPlainObject(state.sessionGuards) ? state.sessionGuards : {};
  const prev = Object.prototype.hasOwnProperty.call(existingMap, sessionKey)
    ? existingMap[sessionKey]
    : createDefaultSessionGuard();

  let nextEntry;
  if (action === "tighten_read_only") {
    nextEntry = {
      ...prev,
      readOnly: true,
      readOnlySource: prev.readOnlySource || "agent",
      updatedAt: new Date().toISOString(),
    };
  } else if (action === "tighten_hitl_floor") {
    const requested = opts?.minimumHitl;
    if (typeof requested !== "string" || !VALID_HITL_MODES.has(requested)) {
      throw new Error(
        `tighten_hitl_floor requires a valid minimumHitl ('strict', 'semi-auto', or 'auto'), got '${String(requested)}'.`,
      );
    }
    const existingFloor = maxHitl(state.minimumHitl, prev.minimumHitl);
    if (
      existingFloor &&
      Object.prototype.hasOwnProperty.call(HITL_RANK, existingFloor) &&
      HITL_RANK[requested] < HITL_RANK[existingFloor]
    ) {
      throw new Error(
        `Cannot weaken HITL floor from '${existingFloor}' to '${requested}' via session guard control (fail-closed).`,
      );
    }
    nextEntry = {
      ...prev,
      minimumHitl: requested,
      updatedAt: new Date().toISOString(),
    };
  } else {
    // tighten_write_boundaries
    const rawBoundaries = opts?.writeBoundaries;
    if (!Array.isArray(rawBoundaries) || rawBoundaries.length === 0) {
      throw new Error(
        "tighten_write_boundaries requires a non-empty array of safe repo-relative writeBoundaries (cannot clear boundaries).",
      );
    }
    const normalizedNew = [];
    for (const item of rawBoundaries) {
      if (typeof item !== "string" || isUnsafePath(item)) {
        throw new Error(
          `tighten_write_boundaries rejected unsafe boundary '${String(item)}' (must be repo-relative without '..', '~', '.', or '.git').`,
        );
      }
      normalizedNew.push(normalizeBoundary(item));
    }

    let nextWorkspaceRoot = prev.activeWorkspaceRoot || state.activeWorkspaceRoot || null;
    const baseCwd =
      typeof opts?.cwd === "string" && opts.cwd.trim() ? path.resolve(opts.cwd.trim()) : process.cwd();
    if (typeof opts?.workspaceRoot === "string" && opts.workspaceRoot.trim()) {
      const requestedRoot = path.resolve(baseCwd, opts.workspaceRoot.trim());
      if (nextWorkspaceRoot) {
        if (!isPathWithinDir(requestedRoot, nextWorkspaceRoot)) {
          throw new Error(
            `tighten_write_boundaries cannot widen workspaceRoot '${requestedRoot}' outside '${nextWorkspaceRoot}' (fail-closed).`,
          );
        }
        nextWorkspaceRoot = requestedRoot;
      } else {
        nextWorkspaceRoot = requestedRoot;
      }
    }

    if (Array.isArray(prev.activeWriteBoundaries) && prev.activeWriteBoundaries.length > 0) {
      for (const candidate of normalizedNew) {
        const contained = prev.activeWriteBoundaries.some((existing) =>
          isBoundaryContainedIn(candidate, existing),
        );
        if (!contained) {
          throw new Error(
            `tighten_write_boundaries cannot widen session boundary '${candidate}' outside existing boundaries [${prev.activeWriteBoundaries.join(", ")}] (fail-closed).`,
          );
        }
      }
    }

    nextEntry = {
      ...prev,
      activeWorkspaceRoot: nextWorkspaceRoot,
      activeWriteBoundaries: normalizedNew,
      updatedAt: new Date().toISOString(),
    };
  }

  const nextMap = {};
  for (const k of Object.keys(existingMap)) {
    if (!isValidSessionKey(k)) continue;
    defineSafeProperty(nextMap, k, existingMap[k]);
  }
  defineSafeProperty(nextMap, sessionKey, nextEntry);

  return {
    ...state,
    sessionGuards: pruneSessionGuards(nextMap, MAX_SESSION_ENTRIES, sessionKey),
  };
}

/**
 * Validates whether `guardState.pendingHookSession` contains a fresh, action-matched
 * PreToolUse handshake token for session-scoped `flow_guard_control`.
 */
export function isValidSessionHandshake(guardState, action, now = Date.now()) {
  const pending = guardState?.pendingHookSession;
  if (!isPlainObject(pending)) return false;
  if (pending.action !== action) return false;
  if (typeof pending.sessionKey !== "string" || !isValidSessionKey(pending.sessionKey.trim())) {
    return false;
  }
  if (typeof pending.timestamp !== "number" || !Number.isFinite(pending.timestamp)) {
    return false;
  }
  const ageMs = now - pending.timestamp;
  return ageMs <= HANDSHAKE_MAX_AGE_MS && ageMs >= -HANDSHAKE_MAX_FUTURE_SKEW_MS;
}

/**
 * Grants a single-use, digest-bound HITL plan approval token (RT-01).
 * Must only be called from operator CLI (`scripts/ticket-flow-guard.mjs`), never from agent MCP tools.
 */
export function grantPlanApproval(state, options = {}) {
  const ttlMs =
    typeof options.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs > 0
      ? options.ttlMs
      : DEFAULT_APPROVAL_TTL_MS;
  const planDigest =
    typeof options.planDigest === "string" && HEX_DIGEST_RE.test(options.planDigest.trim())
      ? options.planDigest.trim().toLowerCase()
      : null;
  if (!planDigest) {
    throw new Error("grantPlanApproval requires a valid hex planDigest (fail-closed).");
  }
  return {
    ...state,
    planApproval: {
      missionId: options.missionId ? String(options.missionId).trim() : null,
      planDigest,
      expiresAt: Date.now() + ttlMs,
      consumed: false,
      workflowConsumed: false,
    },
  };
}

/**
 * Consumes a single-use plan approval token; rejects missing, expired, mismatched,
 * missing missionId, new-ticket injection, resumeFromState=false, or replayed tokens.
 */
export function consumePlanApproval(state, request = {}) {
  const grant = state.planApproval;
  if (!grant) return { ok: false, reason: "No active plan approval grant.", state };
  if (grant.consumed) {
    return { ok: false, reason: "Plan approval grant was already consumed (replay blocked).", state };
  }
  if (Date.now() > grant.expiresAt) {
    return { ok: false, reason: "Plan approval grant has expired.", state };
  }
  const reqDigest = String(request.planDigest ?? "").trim().toLowerCase();
  if (!reqDigest || reqDigest !== grant.planDigest) {
    return {
      ok: false,
      reason: `Plan digest mismatch: expected '${grant.planDigest}', got '${reqDigest || "(empty)"}'.`,
      state,
    };
  }
  if (grant.missionId) {
    const reqMissionId = typeof request.missionId === "string" ? request.missionId.trim() : "";
    if (!reqMissionId || reqMissionId !== grant.missionId) {
      return {
        ok: false,
        reason: `Mission ID mismatch: expected '${grant.missionId}', got '${reqMissionId || "(missing)"}'.`,
        state,
      };
    }
  }
  if (request.hasNewTicket === true) {
    return {
      ok: false,
      reason: "Cannot attach a new 'ticket' override when resuming with planApproved=true (fail-closed).",
      state,
    };
  }
  if (request.resumeFromState === false) {
    return {
      ok: false,
      reason: "Cannot set resumeFromState=false when resuming with planApproved=true (fail-closed).",
      state,
    };
  }
  return {
    ok: true,
    reason: "Plan approval token verified and consumed.",
    state: {
      ...state,
      planApproval: {
        ...grant,
        consumed: true,
        workflowConsumed: Boolean(grant.workflowConsumed),
      },
    },
  };
}

/**
 * Checks whether a requested HITL level satisfies the configured floor (RT-01).
 */
export function checkHitlFloor(minimumHitl, requestedHitl) {
  if (!minimumHitl) return { ok: true };
  if (!Object.prototype.hasOwnProperty.call(HITL_RANK, requestedHitl)) {
    return {
      ok: false,
      reason: `Invalid HITL mode '${String(requestedHitl)}' (floor is '${minimumHitl}').`,
    };
  }
  if (HITL_RANK[requestedHitl] < HITL_RANK[minimumHitl]) {
    return {
      ok: false,
      reason: `Requested HITL mode '${requestedHitl}' cannot weaken configured floor '${minimumHitl}' (fail-closed).`,
    };
  }
  return { ok: true };
}

/**
 * Strictly one-way check verifying whether a normalized repo-relative target path
 * is permitted by `rawBoundary` (never symmetric!).
 */
export function matchesWriteBoundary(relPosix, rawBoundary) {
  const target = normalizeBoundary(relPosix);
  const norm = normalizeBoundary(rawBoundary);
  if (!target || target === "." || !norm || norm === "." || isUnsafePath(norm)) {
    return false;
  }
  if (GLOB_CHAR_RE.test(norm)) {
    return globToRegExp(norm).test(target);
  }
  return isPrefixDir(norm, target);
}

/**
 * Checks whether a target file path falls inside the allowed repo-relative writeBoundaries.
 */
export function checkWriteBoundaryAccess(targetPath, workspaceRoot, allowedBoundaries) {
  if (!Array.isArray(allowedBoundaries) || allowedBoundaries.length === 0) {
    return { ok: true };
  }
  const realRoot = safeRealpath(workspaceRoot);
  const absTarget = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(realRoot, targetPath);
  const realTarget = safeRealpath(absTarget);

  if (!isPathWithinDir(realTarget, realRoot)) {
    return {
      ok: false,
      reason: `Write path '${targetPath}' resolves outside workspace root '${realRoot}'.`,
    };
  }

  const relPosix = normalizeBoundary(path.relative(realRoot, realTarget));
  if (!relPosix || relPosix === "." || relPosix.split("/").includes(".git")) {
    return {
      ok: false,
      reason: `Write path '${targetPath}' targets protected workspace root or .git.`,
    };
  }

  const matched = allowedBoundaries.some((boundary) => matchesWriteBoundary(relPosix, boundary));
  if (!matched) {
    return {
      ok: false,
      reason: `Write path '${relPosix}' is outside active writeBoundaries [${allowedBoundaries.join(", ")}].`,
    };
  }
  return { ok: true };
}

/**
 * Prunes expired or malformed RT-06 write locks.
 */
export function pruneExpiredLocks(locks, now = Date.now()) {
  if (!Array.isArray(locks)) return [];
  return locks.filter(
    (lock) =>
      lock &&
      typeof lock === "object" &&
      typeof lock.lockId === "string" &&
      lock.lockId.length > 0 &&
      typeof lock.workspaceRoot === "string" &&
      lock.workspaceRoot.length > 0 &&
      typeof lock.expiresAt === "number" &&
      lock.expiresAt > now,
  );
}

function cwdsOverlap(aRoot, bRoot) {
  const realA = safeRealpath(aRoot);
  const realB = safeRealpath(bRoot);
  return isPathWithinDir(realA, realB) || isPathWithinDir(realB, realA);
}

function rebaseBoundariesToAncestor(rawBounds, childRealRoot, ancestorRealRoot) {
  const rel = path.relative(ancestorRealRoot, childRealRoot);
  if (!rel || rel === ".") return rawBounds;
  const prefix = normalizeBoundary(rel);
  if (!prefix || prefix === "." || isUnsafePath(prefix)) return null;
  const out = [];
  for (const item of rawBounds) {
    const norm = normalizeBoundary(item);
    if (!norm || norm === "." || isUnsafePath(norm)) return null;
    out.push(`${prefix}/${norm}`);
  }
  return out;
}

/**
 * Acquires a non-overlapping RT-06 concurrency write lock for a non-branch writer subagent.
 */
export function acquireWriteLock(state, lockRequest = {}) {
  const lockId = typeof lockRequest.lockId === "string" ? lockRequest.lockId.trim() : "";
  const rawRoot = typeof lockRequest.workspaceRoot === "string" ? lockRequest.workspaceRoot.trim() : "";
  if (!lockId || !rawRoot) {
    return {
      ok: false,
      reason: "acquireWriteLock requires non-empty lockId and workspaceRoot.",
      state,
    };
  }

  const now = Date.now();
  const active = pruneExpiredLocks(state.activeLocks, now);
  const realRoot = safeRealpath(rawRoot);
  const boundaries = Array.isArray(lockRequest.boundaries)
    ? lockRequest.boundaries.map(normalizeBoundary).filter(Boolean)
    : [];
  const ttlMs =
    typeof lockRequest.ttlMs === "number" && Number.isFinite(lockRequest.ttlMs) && lockRequest.ttlMs > 0
      ? lockRequest.ttlMs
      : DEFAULT_LOCK_TTL_MS;

  for (const existing of active) {
    if (existing.lockId === lockId) continue;
    const existingRealRoot = safeRealpath(existing.workspaceRoot);
    if (!isPathWithinDir(realRoot, existingRealRoot) && !isPathWithinDir(existingRealRoot, realRoot)) {
      continue;
    }

    const existingBounds = Array.isArray(existing.boundaries)
      ? existing.boundaries.map(normalizeBoundary).filter(Boolean)
      : [];

    let overlaps = false;
    if (boundaries.length === 0 || existingBounds.length === 0) {
      overlaps = true;
    } else if (realRoot === existingRealRoot) {
      overlaps = boundaries.some((ba) => existingBounds.some((bb) => boundariesOverlap(ba, bb)));
    } else if (isPathWithinDir(realRoot, existingRealRoot)) {
      // Request root is nested inside existing root -> rebase request boundaries onto existing root
      const rebasedReq = rebaseBoundariesToAncestor(boundaries, realRoot, existingRealRoot);
      overlaps =
        rebasedReq === null
          ? true
          : rebasedReq.some((ba) => existingBounds.some((bb) => boundariesOverlap(ba, bb)));
    } else {
      // Existing root is nested inside request root -> rebase existing boundaries onto request root
      const rebasedExisting = rebaseBoundariesToAncestor(existingBounds, existingRealRoot, realRoot);
      overlaps =
        rebasedExisting === null
          ? true
          : boundaries.some((ba) => rebasedExisting.some((bb) => boundariesOverlap(ba, bb)));
    }

    if (overlaps) {
      return {
        ok: false,
        reason: `Overlapping active write lock '${existing.lockId}' (owner='${existing.owner ?? "unknown"}') holds workspace '${existing.workspaceRoot}'. Use workspace='branch' for parallel writers.`,
        conflict: existing,
        state: { ...state, activeLocks: active },
      };
    }
  }

  const lock = {
    lockId,
    workspaceRoot: realRoot,
    boundaries,
    owner: typeof lockRequest.owner === "string" && lockRequest.owner.trim() ? lockRequest.owner.trim() : "unknown",
    acquiredAt: now,
    expiresAt: now + ttlMs,
  };

  const remaining = active.filter((item) => item.lockId !== lockId);
  return {
    ok: true,
    lock,
    state: {
      ...state,
      activeLocks: [...remaining, lock],
    },
  };
}

/**
 * Releases a concurrency write lock by `lockId` (and prunes expired locks).
 */
export function releaseWriteLock(state, lockId) {
  const active = pruneExpiredLocks(state.activeLocks, Date.now());
  const nextLocks =
    typeof lockId === "string" && lockId.trim()
      ? active.filter((lock) => lock.lockId !== lockId.trim())
      : active;
  return {
    ...state,
    activeLocks: nextLocks,
  };
}

function tokenizeSimpleCommand(cmd) {
  const tokens = [];
  let current = "";
  let quote = null;
  let inToken = false;

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        if (i + 1 >= cmd.length) return null;
        current += cmd[i + 1];
        i += 1;
        continue;
      }
      if (ch === '"') {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (ch === " " || ch === "\t") {
      if (inToken) {
        tokens.push(current);
        current = "";
        inToken = false;
      }
      continue;
    }
    current += ch;
    inToken = true;
  }

  if (quote !== null) return null; // Unclosed quote -> fail closed
  if (inToken) tokens.push(current);
  return tokens;
}

/**
 * Strict allowlist check for shell commands permitted in read-only mode (F-05).
 * Rejects shell metacharacters, redirections, command substitutions, wrapper binaries,
 * path-prefixed executables, and any command/flag outside the read-only allowlist.
 */
export function isStrictlyReadOnlyCommand(cmd) {
  if (typeof cmd !== "string") return false;
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  if (SHELL_CONTROL_RE.test(trimmed)) return false;

  const tokens = tokenizeSimpleCommand(trimmed);
  if (!tokens || tokens.length === 0) return false;

  const exe = tokens[0];
  if (!exe || exe.includes("/") || exe.includes("\\") || exe.includes("=")) {
    return false;
  }

  if (ALLOWED_SIMPLE_READ_COMMANDS.has(exe)) {
    return true;
  }

  if (exe === "rg") {
    for (let i = 1; i < tokens.length; i += 1) {
      const arg = tokens[i];
      if (
        arg === "--pre" ||
        arg.startsWith("--pre=") ||
        arg === "--pre-glob" ||
        arg.startsWith("--pre-glob=") ||
        arg === "--engine" ||
        arg.startsWith("--engine=")
      ) {
        return false;
      }
    }
    return true;
  }

  if (exe === "git") {
    const sub = tokens[1];
    if (!sub || sub.startsWith("-")) return false;

    if (sub === "branch") {
      const rest = tokens.slice(2);
      if (rest.length === 0) return true;
      return rest.every((arg) => ALLOWED_GIT_BRANCH_FLAGS.has(arg));
    }

    if (!ALLOWED_GIT_READ_SUBCOMMANDS.has(sub)) {
      return false;
    }

    if (sub === "diff" || sub === "log" || sub === "show") {
      for (let i = 2; i < tokens.length; i += 1) {
        const arg = tokens[i];
        if (
          arg === "--output" ||
          arg.startsWith("--output=") ||
          arg.includes("--output") ||
          arg === "-O" ||
          arg.startsWith("-O") ||
          arg === "--ext-diff" ||
          arg.startsWith("--ext-diff=") ||
          arg.includes("--ext-diff") ||
          arg === "--textconv" ||
          arg.startsWith("--textconv=") ||
          arg.includes("--textconv") ||
          arg === "--src-prefix" ||
          arg.startsWith("--src-prefix=") ||
          arg === "--dst-prefix" ||
          arg.startsWith("--dst-prefix=")
        ) {
          return false;
        }
      }
    }

    return true;
  }

  return false;
}

const ASYNC_RUNNING_STATUS_RE =
  /^(?:running|pending|queued|in_progress|started|background|launched|spawned|async)$/i;
const ASYNC_RESPONSE_TEXT_RE =
  /(?:created\s+the\s+following\s+subagent|(?:started|launched|spawned)\s+(?:a\s+|the\s+)?subagent\b|running\s+in\s+(?:the\s+)?background|launched\s+in\s+(?:the\s+)?background|started\s+in\s+(?:the\s+)?background|subagent\s+(?:is\s+)?(?:running|started|launched|spawned)\b|will\s+notify\s+you\s+when\s+(?:done|finished|complete)|background\s+subagent|\b(?:status|state)["']?\s*[:=]\s*["']?(?:running|pending|queued|in_progress|started|background|launched|spawned|async)["']?\b|\b(?:background|isBackground|async|running)["']?\s*[:=]\s*true\b)/i;

/**
 * Inspects a PostToolUse(invoke_subagent) payload to determine whether the subagent
 * was merely launched asynchronously in the background (in which case its RT-06 write
 * lock must NOT be released immediately on PostToolUse).
 */
export function isAsyncBackgroundSubagentResponse(payload) {
  const roots = [
    payload?.toolResponse,
    payload?.toolOutput,
    payload?.output,
    payload?.result,
    payload?.toolResult,
    payload?.response,
    payload?.toolCall?.response,
    payload?.toolCall?.output,
    payload?.toolCall?.result,
  ].filter((v) => v !== undefined && v !== null);
  if (roots.length === 0) return false;

  const inspect = (node, depth = 0) => {
    if (depth > 8 || node === null || node === undefined) return false;
    if (typeof node === "string") {
      if (ASYNC_RESPONSE_TEXT_RE.test(node)) return true;
      const trimmed = node.trim();
      if (
        depth < 6 &&
        ((trimmed.startsWith("{") && trimmed.endsWith("}")) ||
          (trimmed.startsWith("[") && trimmed.endsWith("]")))
      ) {
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === "object" && inspect(parsed, depth + 1)) {
            return true;
          }
        } catch {
          // Not valid JSON; regex already checked above
        }
      }
      return false;
    }
    if (Array.isArray(node)) {
      return node.some((item) => inspect(item, depth + 1));
    }
    if (typeof node === "object") {
      if (
        (typeof node.status === "string" && ASYNC_RUNNING_STATUS_RE.test(node.status.trim())) ||
        (typeof node.state === "string" && ASYNC_RUNNING_STATUS_RE.test(node.state.trim())) ||
        node.background === true ||
        node.isBackground === true ||
        node.async === true ||
        node.running === true
      ) {
        return true;
      }
      for (const value of Object.values(node)) {
        if (inspect(value, depth + 1)) return true;
      }
    }
    return false;
  };

  return roots.some((root) => inspect(root, 0));
}

function isSafeArtifactTarget(rawPath, cwd, stateRoot) {
  if (typeof rawPath !== "string") return false;
  const trimmed = rawPath.trim();
  if (!trimmed) return false;
  if (/[\r\n\0$`*?[\]]/.test(trimmed)) return false;
  const segments = trimmed.replace(/\\/g, "/").split("/");
  if (segments.includes("..")) return false;

  const expanded = expandHomePath(trimmed);
  const abs = path.isAbsolute(expanded)
    ? path.resolve(expanded)
    : path.resolve(cwd, expanded);
  const artifactsDir = path.join(stateRoot, "artifacts");
  const realArtifacts = safeRealpath(artifactsDir);
  const realTarget = safeRealpath(abs);
  return isPathWithinDir(realTarget, realArtifacts) && realTarget !== realArtifacts;
}

function splitUnquotedAndSegments(cmd) {
  const segments = [];
  let current = "";
  let quote = null;

  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      current += ch;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\" || ch === "$" || ch === "`") return null;
      if (ch === '"') quote = null;
      current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "&" && cmd[i + 1] === "&") {
      const trimmed = current.trim();
      if (!trimmed) return null;
      segments.push(trimmed);
      current = "";
      i += 1;
      continue;
    }
    if (/[;|&`<(){}!\\]/.test(ch)) {
      return null;
    }
    current += ch;
  }

  if (quote !== null) return null;
  const tail = current.trim();
  if (!tail) return null;
  segments.push(tail);
  return segments;
}

function splitSingleUnquotedRedirect(segment) {
  let quote = null;
  let redirectIdx = -1;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === ">") {
      if (redirectIdx !== -1) return null; // Multiple redirects forbidden
      const prev = i > 0 ? segment[i - 1] : "";
      const next = i + 1 < segment.length ? segment[i + 1] : "";
      if (/[0-9&]/.test(prev) || /[>|&]/.test(next)) return null;
      redirectIdx = i;
    }
  }

  if (quote !== null) return null;
  if (redirectIdx === -1) return { left: segment, right: null };
  return {
    left: segment.slice(0, redirectIdx).trim(),
    right: segment.slice(redirectIdx + 1).trim(),
  };
}

function hasDangerousGitDiffFlag(tokens) {
  for (const arg of tokens) {
    if (
      arg === "--output" ||
      arg.startsWith("--output=") ||
      arg.includes("--output") ||
      arg === "-O" ||
      arg.startsWith("-O") ||
      arg === "--ext-diff" ||
      arg.startsWith("--ext-diff=") ||
      arg.includes("--ext-diff") ||
      arg === "--textconv" ||
      arg.startsWith("--textconv=") ||
      arg.includes("--textconv")
    ) {
      return true;
    }
  }
  return false;
}

function isSafeStateRootArtifactCommand(cmd, cwd, stateRoot, protectedCandidates, checkCtx) {
  if (typeof cmd !== "string" || !cmd.trim()) return false;
  if (/[\r\n\0$`*?[\]]/.test(cmd)) return false;

  const segments = splitUnquotedAndSegments(cmd.trim());
  if (!segments || segments.length === 0) return false;

  for (const seg of segments) {
    const split = splitSingleUnquotedRedirect(seg);
    if (!split) return false;

    if (split.right !== null) {
      const leftTokens = tokenizeSimpleCommand(split.left);
      const rightTokens = tokenizeSimpleCommand(split.right);
      if (!leftTokens || leftTokens.length < 2 || !rightTokens || rightTokens.length !== 1) {
        return false;
      }
      if (leftTokens[0] !== "git" || leftTokens[1] !== "diff") {
        return false;
      }
      if (hasDangerousGitDiffFlag(leftTokens.slice(2))) {
        return false;
      }
      for (const tok of leftTokens.slice(2)) {
        if (
          tokenMentionsProtectedStore(tok, cwd, protectedCandidates, checkCtx) &&
          !isSafeArtifactTarget(tok, cwd, stateRoot)
        ) {
          return false;
        }
      }
      if (!isSafeArtifactTarget(rightTokens[0], cwd, stateRoot)) {
        return false;
      }
      continue;
    }

    const tokens = tokenizeSimpleCommand(split.left);
    if (!tokens || tokens.length === 0) return false;
    const exe = tokens[0];
    if (!exe || exe.includes("/") || exe.includes("\\") || exe.includes("=")) {
      return false;
    }

    if (exe === "git") {
      const sub = tokens[1];
      if (!sub || sub.startsWith("-")) return false;
      if (sub === "add") {
        if (
          tokens
            .slice(2)
            .some((tok) => tokenMentionsProtectedStore(tok, cwd, protectedCandidates, checkCtx))
        ) {
          return false;
        }
        continue;
      }
      if (sub === "apply") {
        let afterDoubleDash = false;
        let patchArgCount = 0;
        for (const tok of tokens.slice(2)) {
          if (!afterDoubleDash && tok === "--") {
            afterDoubleDash = true;
            continue;
          }
          if (!afterDoubleDash && tok.startsWith("-")) {
            if (ALLOWED_GIT_APPLY_FLAGS.has(tok)) {
              continue;
            }
            if (tok.startsWith("--whitespace=")) {
              const wsMode = tok.slice("--whitespace=".length);
              if (ALLOWED_GIT_APPLY_WHITESPACE_MODES.has(wsMode)) {
                continue;
              }
            }
            return false;
          }
          if (
            tokenMentionsProtectedStore(tok, cwd, protectedCandidates, checkCtx) &&
            !isSafeArtifactTarget(tok, cwd, stateRoot)
          ) {
            return false;
          }
          patchArgCount += 1;
        }
        if (patchArgCount === 0) return false;
        continue;
      }
      if (ALLOWED_GIT_READ_SUBCOMMANDS.has(sub)) {
        if ((sub === "diff" || sub === "log" || sub === "show") && hasDangerousGitDiffFlag(tokens.slice(2))) {
          return false;
        }
        for (const tok of tokens.slice(2)) {
          if (
            tokenMentionsProtectedStore(tok, cwd, protectedCandidates, checkCtx) &&
            !isSafeArtifactTarget(tok, cwd, stateRoot)
          ) {
            return false;
          }
        }
        continue;
      }
      return false;
    }

    if (exe === "mkdir") {
      const targets = [];
      for (const tok of tokens.slice(1)) {
        if (tok === "-p" || tok === "--parents") continue;
        if (tok.startsWith("-")) return false;
        targets.push(tok);
      }
      if (targets.length === 0) return false;
      if (!targets.every((tok) => isSafeArtifactTarget(tok, cwd, stateRoot))) {
        return false;
      }
      continue;
    }

    if (ALLOWED_SIMPLE_READ_COMMANDS.has(exe) || exe === "rg") {
      if (exe === "rg") {
        for (const tok of tokens.slice(1)) {
          if (
            tok === "--pre" ||
            tok.startsWith("--pre=") ||
            tok === "--pre-glob" ||
            tok.startsWith("--pre-glob=") ||
            tok === "--engine" ||
            tok.startsWith("--engine=")
          ) {
            return false;
          }
        }
      }
      for (const tok of tokens.slice(1)) {
        if (
          tokenMentionsProtectedStore(tok, cwd, protectedCandidates, checkCtx) &&
          !isSafeArtifactTarget(tok, cwd, stateRoot)
        ) {
          return false;
        }
      }
      continue;
    }

    return false;
  }

  return true;
}

function commandReferencesGuardStore(cmd, stateRoot, stateFile, options = {}) {
  const access = classifyCommandGuardStoreAccess(cmd, stateRoot, stateFile, options);
  if (access.level === "strict") return true;
  if (access.level === "none") return false;
  return !isSafeStateRootArtifactCommand(
    cmd,
    access.cwd,
    stateRoot,
    access.protectedContainerCandidates,
    access.checkCtx,
  );
}

function sanitizeDefaultMissionId(rawId, fallback = "T-FLOW") {
  const cand = String(rawId || "").trim();
  if (
    cand &&
    !cand.includes("..") &&
    !cand.includes("/") &&
    !cand.includes("\\") &&
    SAFE_MISSION_ID_RE.test(cand)
  ) {
    return cand;
  }
  let cleaned = cand.replace(/[^A-Za-z0-9._-]/g, "_");
  while (cleaned.includes("..")) {
    cleaned = cleaned.replaceAll("..", "_");
  }
  cleaned = cleaned.replace(/^[._-]+/, "").slice(0, 128);
  if (cleaned && SAFE_MISSION_ID_RE.test(cleaned)) {
    return cleaned;
  }
  if (cand) {
    const digest = crypto.createHash("sha256").update(cand, "utf8").digest("hex").slice(0, 8);
    let safeFb = String(fallback || "T-FLOW").replace(/[^A-Za-z0-9._-]/g, "_");
    while (safeFb.includes("..")) {
      safeFb = safeFb.replaceAll("..", "_");
    }
    safeFb = safeFb.replace(/^[._-]+/, "").slice(0, 119) || "T-FLOW";
    const hashed = `${safeFb}-${digest}`;
    if (SAFE_MISSION_ID_RE.test(hashed)) {
      return hashed;
    }
  }
  return fallback;
}

function missionFileExistsOnDisk(filePath) {
  try {
    fs.lstatSync(filePath);
    return true;
  } catch (err) {
    if (err && (err.code === "ENOENT" || err.code === "ENOTDIR")) {
      return false;
    }
    return true;
  }
}

function getSavedMissionRequiredHitl(missionState) {
  if (!isPlainObject(missionState)) return "";
  if (missionState.preset === "strict") return "strict";
  const raw = missionState.requiredHitl;
  if (raw === undefined || raw === null || raw === "") return "";
  if (typeof raw !== "string" || !Object.prototype.hasOwnProperty.call(HITL_RANK, raw)) {
    return "strict";
  }
  return raw;
}

function getSavedMissionRequiredApprovalMode(missionState) {
  if (!isPlainObject(missionState)) return "";
  if (missionState.preset === "strict" || getSavedMissionRequiredHitl(missionState) === "strict") {
    return "cli-token";
  }
  const modes = [];
  for (const key of ["requiredApprovalMode", "approvalMode"]) {
    if (!Object.prototype.hasOwnProperty.call(missionState, key)) continue;
    const raw = missionState[key];
    if (raw === undefined || raw === null || raw === "") continue;
    if (typeof raw !== "string" || !VALID_HITL_APPROVAL_MODES.has(raw)) {
      return "cli-token";
    }
    modes.push(raw);
  }
  if (modes.includes("cli-token")) return "cli-token";
  if (modes.includes("force_ask")) return "force_ask";
  return "";
}

function checkCrossPresetResume(savedMission, targetPreset, missionId) {
  if (!isPlainObject(savedMission)) return null;
  const savedPreset = savedMission.preset;
  if (
    typeof savedPreset !== "string" ||
    !VALID_PRESETS.has(savedPreset) ||
    savedPreset === targetPreset
  ) {
    return null;
  }
  if (savedPreset === "strict" && targetPreset !== "strict") {
    return `ticket-flow cross-preset guard: refusing to resume strict mission '${missionId}' via non-strict preset '${targetPreset}' (fail-closed).`;
  }
  const completedStages = Array.isArray(savedMission.completedStages)
    ? savedMission.completedStages
    : [];
  const hasProgress = Boolean(
    savedMission.awaitingPlanApproval === true ||
      isPlainObject(savedMission.plan) ||
      isPlainObject(savedMission.fastScope) ||
      completedStages.some((stage) => CROSS_PRESET_PROGRESS_STAGES.has(stage)),
  );
  if (hasProgress) {
    return `ticket-flow cross-preset guard: refusing to resume mission '${missionId}' (preset='${savedPreset}') via different preset '${targetPreset}' after plan/scope or implementation progress (fail-closed).`;
  }
  return null;
}

/**
 * Evaluates a PreToolUse hook payload against active Ticket-Flow guardrails.
 * Always returns a strict Antigravity PreToolUse decision object (`decision`, optional `reason`).
 */
export function evaluatePreToolUse(payload, guardState, options = {}) {
  const toolName = String(payload?.toolCall?.name ?? "").trim();
  const toolCallId = String(payload?.toolCall?.id ?? "").trim();
  const args =
    payload?.toolCall?.args && typeof payload.toolCall.args === "object"
      ? payload.toolCall.args
      : {};
  const cwd =
    payload?.cwd ||
    (Array.isArray(payload?.workspacePaths) ? payload.workspacePaths[0] : "") ||
    process.cwd();

  const isWriteTool = toolName === "edit_file" || toolName === "write_file";
  const isCommandTool = toolName === "run_command";
  const isWorkflowTool = toolName === "run_workflow";
  const isSubagentTool = toolName === "invoke_subagent";
  const mcpCall = parseMcpToolCall(toolName, args);
  const isMcpTool = mcpCall !== null;

  const stateRoot = getTicketFlowStateRoot(options);
  const userConfigPath = options.userConfigPath
    ? path.resolve(expandHomePath(options.userConfigPath))
    : path.join(getAntigravityConfigDir(), "ticket-flow.json");
  const sessionKey = getSessionKey(payload);
  const effective = getEffectiveGuardForSession(guardState, sessionKey);

  // Detect expired or lingering unconsumed `force_ask` token so non-matching PreToolUse calls
  // immediately clear it (shortening the residual window after user clicks Reject).
  const existingPa = guardState?.planApproval;
  const nowMs = Date.now();
  const isForceAskGrant = isPlainObject(existingPa) && existingPa.approvalSource === "force_ask";
  const isExpiredForceAsk =
    isForceAskGrant &&
    (typeof existingPa.expiresAt !== "number" ||
      !Number.isFinite(existingPa.expiresAt) ||
      nowMs > existingPa.expiresAt);
  const isLingeringForceAsk = isForceAskGrant && existingPa.workflowConsumed === false;

  const currentWfArgs = isWorkflowTool ? extractWorkflowArgs(args) : {};
  const currentReqMission =
    typeof currentWfArgs.missionId === "string" ? currentWfArgs.missionId.trim() : "";
  const currentReqDigest =
    typeof currentWfArgs.approvedPlanDigest === "string"
      ? currentWfArgs.approvedPlanDigest.trim().toLowerCase()
      : "";
  const currentRawWfCwd = typeof currentWfArgs.cwd === "string" ? currentWfArgs.cwd.trim() : "";
  const currentResolvedTargetCwd = currentRawWfCwd
    ? path.resolve(cwd, expandHomePath(currentRawWfCwd))
    : cwd;
  const matchesPendingForceAsk =
    isForceAskGrant &&
    !isExpiredForceAsk &&
    isWorkflowTool &&
    currentWfArgs.planApproved === true &&
    Boolean(toolCallId) &&
    typeof existingPa.toolCallId === "string" &&
    existingPa.toolCallId === toolCallId &&
    typeof existingPa.missionId === "string" &&
    currentReqMission === existingPa.missionId &&
    typeof existingPa.planDigest === "string" &&
    currentReqDigest === existingPa.planDigest;

  const shouldSweepForceAsk =
    (isExpiredForceAsk || isLingeringForceAsk) && !matchesPendingForceAsk;

  const existingSubdirFa = isPlainObject(guardState?.pendingForceAskTarget)
    ? guardState.pendingForceAskTarget
    : null;
  const isExpiredSubdirFa =
    existingSubdirFa !== null &&
    (typeof existingSubdirFa.expiresAt !== "number" ||
      !Number.isFinite(existingSubdirFa.expiresAt) ||
      nowMs > existingSubdirFa.expiresAt);
  const matchesPendingSubdirFa =
    existingSubdirFa !== null &&
    !isExpiredSubdirFa &&
    isWorkflowTool &&
    currentWfArgs.planApproved === true &&
    Boolean(toolCallId) &&
    typeof existingSubdirFa.toolCallId === "string" &&
    existingSubdirFa.toolCallId === toolCallId &&
    currentReqMission === existingSubdirFa.missionId &&
    currentReqDigest === existingSubdirFa.planDigest &&
    safeRealpath(currentResolvedTargetCwd) === safeRealpath(existingSubdirFa.targetCwd);
  const shouldSweepSubdirFa = existingSubdirFa !== null && !matchesPendingSubdirFa;

  const finalizeResult = (result) => {
    let out = result;

    if (shouldSweepForceAsk && out.decision !== "force_ask") {
      const baseNext = out._nextState || guardState;
      if (baseNext && baseNext.planApproval === existingPa) {
        out = {
          ...out,
          _nextState: {
            ...baseNext,
            planApproval: null,
          },
        };
      }
    }

    if (shouldSweepSubdirFa) {
      const baseNext = out._nextState || guardState;
      if (baseNext && baseNext.pendingForceAskTarget === existingSubdirFa) {
        out = {
          ...out,
          _nextState: {
            ...baseNext,
            pendingForceAskTarget: null,
          },
        };
      }
      const prevSubStatePath = resolveGuardStatePath(
        existingSubdirFa.targetCwd,
        options.stateRoot ? { stateRoot: options.stateRoot } : {},
      );
      const existingWrites = Array.isArray(out._extraStateWrites) ? [...out._extraStateWrites] : [];
      const alreadyTargeted = existingWrites.some((w) => w?.statePath === prevSubStatePath);
      if (!alreadyTargeted && fs.existsSync(prevSubStatePath)) {
        try {
          const prevSubState = loadGuardState(prevSubStatePath);
          const subPa = prevSubState?.planApproval;
          const isSubFa = isPlainObject(subPa) && subPa.approvalSource === "force_ask";
          const isSubExpired =
            isSubFa &&
            (typeof subPa.expiresAt !== "number" ||
              !Number.isFinite(subPa.expiresAt) ||
              nowMs > subPa.expiresAt);
          const isSubLingering = isSubFa && subPa.workflowConsumed === false;
          if (isSubExpired || isSubLingering) {
            existingWrites.push({
              statePath: prevSubStatePath,
              state: {
                ...prevSubState,
                planApproval: null,
              },
            });
            out = {
              ...out,
              _extraStateWrites: existingWrites,
            };
          }
        } catch {
          // Best-effort sweep of prior subdir force_ask token; calls directly targeting that subdir still fail closed.
        }
      }
    }

    return out;
  };

  const evaluateInner = () => {
    // 0. Guard store integrity protection (always enforced)
    if (isWriteTool) {
      const rawTarget = String(args.Path ?? args.path ?? args.TargetFile ?? "").trim();
      if (rawTarget) {
        const expandedTarget = expandHomePath(rawTarget);
        const absTarget = path.isAbsolute(expandedTarget)
          ? path.resolve(expandedTarget)
          : path.resolve(cwd, expandedTarget);
        if (isProtectedStateWriteTarget(absTarget, stateRoot, options.stateFile, userConfigPath)) {
          return {
            decision: "deny",
            reason:
              "ticket-flow guard integrity protection: direct modification of guard store, mission store, or user config is forbidden (fail-closed).",
          };
        }
      }
    }
    if (isCommandTool) {
      const cmd = String(args.CommandLine ?? args.command ?? "");
      if (
        commandReferencesGuardStore(cmd, stateRoot, options.stateFile, {
          cwd,
          userConfigPath: options.userConfigPath,
        })
      ) {
        return {
          decision: "deny",
          reason:
            "ticket-flow guard integrity protection: shell access to guard store, mission store, user config, or ticket-flow-guard CLI is forbidden (fail-closed).",
        };
      }
    }
    if (isMcpTool) {
      if (mcpCall.mcpTool === "flow_guard_control") {
        if (!MONOTONIC_GUARD_ACTIONS.has(String(mcpCall.mcpArgs.action ?? ""))) {
          return {
            decision: "deny",
            reason:
              "ticket-flow guard: forbidden unbinding action on flow_guard_control (fail-closed).",
          };
        }
        if (
          mcpCall.mcpArgs.scope !== undefined &&
          mcpCall.mcpArgs.scope !== "session" &&
          mcpCall.mcpArgs.scope !== "workspace"
        ) {
          return {
            decision: "deny",
            reason: `ticket-flow guard: invalid scope '${String(mcpCall.mcpArgs.scope)}' on flow_guard_control (expected 'session' or 'workspace'; fail-closed).`,
          };
        }
      }
    }

    // 1. Read-only capability ceiling (RT-02 / F-05 — workspace OR session scoped)
    if (effective.readOnly) {
      if (isWriteTool) {
        return {
          decision: "deny",
          reason: `ticket-flow read-only mode is active; blocking '${toolName}' (fail-closed).`,
        };
      }
      if (isCommandTool) {
        const cmd = String(args.CommandLine ?? args.command ?? "");
        if (!isStrictlyReadOnlyCommand(cmd)) {
          return {
            decision: "deny",
            reason:
              "ticket-flow read-only mode is active; blocking shell command outside strict read-only allowlist (fail-closed).",
          };
        }
      }
      if (isWorkflowTool) {
        return {
          decision: "deny",
          reason: "ticket-flow read-only mode is active; blocking 'run_workflow' (fail-closed).",
        };
      }
      if (isSubagentTool) {
        const typeName = String(args.TypeName ?? args.typeName ?? args.type ?? "").trim();
        if (!READ_ONLY_SUBAGENTS.has(typeName)) {
          return {
            decision: "deny",
            reason: `ticket-flow read-only mode is active; blocking non-read-only subagent '${typeName || "(unknown)"}' (fail-closed).`,
          };
        }
      }
      if (isMcpTool) {
        const allowedRoInReadOnly =
          mcpCall.isRoServer && TICKET_FLOW_RO_TOOLS.has(mcpCall.mcpTool);
        const allowedCtlInReadOnly =
          mcpCall.isCtlServer &&
          ((mcpCall.mcpTool === "flow_guard_control" &&
            MONOTONIC_GUARD_ACTIONS.has(String(mcpCall.mcpArgs.action || ""))) ||
            (mcpCall.mcpTool === "flow_mission_state" &&
              READ_ONLY_MISSION_ACTIONS.has(String(mcpCall.mcpArgs.action || ""))));
        if (!allowedRoInReadOnly && !allowedCtlInReadOnly) {
          return {
            decision: "deny",
            reason: `ticket-flow read-only mode is active; blocking MCP tool '${mcpCall.serverName}:${mcpCall.mcpTool}' (fail-closed).`,
          };
        }
      }
    }

    // 1.5. MCP call active-session tracking & session-scoped flow_guard_control handshake
    if (isMcpTool && mcpCall.isPluginMcp) {
      let workingState = guardState;
      let stateDirty = false;

      if (isValidSessionKey(sessionKey) && !hasActiveFlowSession(workingState, sessionKey)) {
        workingState = recordActiveFlowSession(workingState, sessionKey);
        stateDirty = true;
      }

      const action = String(mcpCall.mcpArgs.action ?? "");
      if (
        mcpCall.canCtlHandshake &&
        mcpCall.mcpTool === "flow_guard_control" &&
        mcpCall.mcpArgs.scope === "session" &&
        SESSION_TIGHTEN_ACTIONS.has(action)
      ) {
        if (!isValidSessionKey(sessionKey)) {
          return {
            decision: "deny",
            reason:
              "ticket-flow guard: session-scoped flow_guard_control requires a non-empty trusted session key in hook payload (fail-closed).",
          };
        }

        const rawMcpCwd = typeof mcpCall.mcpArgs.cwd === "string" ? mcpCall.mcpArgs.cwd.trim() : "";
        const hasInvalidCwdType =
          mcpCall.mcpArgs.cwd !== undefined && typeof mcpCall.mcpArgs.cwd !== "string";
        const resolvedMcpCwd = rawMcpCwd ? path.resolve(cwd, expandHomePath(rawMcpCwd)) : "";
        const cwdMatches =
          !hasInvalidCwdType &&
          (!resolvedMcpCwd || safeRealpath(resolvedMcpCwd) === safeRealpath(cwd));
        const targetRoot =
          cwdMatches &&
          typeof mcpCall.mcpArgs.workspaceRoot === "string" &&
          mcpCall.mcpArgs.workspaceRoot.trim()
            ? path.resolve(cwd, expandHomePath(mcpCall.mcpArgs.workspaceRoot.trim()))
            : cwdMatches && resolvedMcpCwd
              ? resolvedMcpCwd
              : cwd;

        try {
          workingState = tightenSessionGuardState(workingState, sessionKey, action, {
            cwd,
            workspaceRoot: targetRoot,
            writeBoundaries: mcpCall.mcpArgs.writeBoundaries,
            minimumHitl: mcpCall.mcpArgs.minimumHitl,
          });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            decision: "deny",
            reason: `ticket-flow session guard: ${msg}`,
          };
        }

        if (cwdMatches) {
          workingState = {
            ...workingState,
            pendingHookSession: {
              action,
              sessionKey,
              timestamp: Date.now(),
            },
          };
        }
        stateDirty = true;
      }

      if (stateDirty) {
        return {
          decision: "allow",
          _nextState: workingState,
        };
      }
    }

    // 2. Write-boundary enforcement (RT-06 / F-07 — workspace AND session boundaries enforced)
    if (isWriteTool && effective.boundarySets.length > 0) {
      const rawTargetPath = String(args.Path ?? args.path ?? args.TargetFile ?? "").trim();
      if (!rawTargetPath) {
        return {
          decision: "deny",
          reason: `ticket-flow write-boundary guard could not determine target path for '${toolName}' (fail-closed).`,
        };
      }
      const targetPath = expandHomePath(rawTargetPath);
      for (const boundarySet of effective.boundarySets) {
        const root = boundarySet.workspaceRoot || guardState.activeWorkspaceRoot || cwd;
        const boundaryCheck = checkWriteBoundaryAccess(targetPath, root, boundarySet.boundaries);
        if (!boundaryCheck.ok) {
          return {
            decision: "deny",
            reason: `ticket-flow write-boundary guard: ${boundaryCheck.reason}`,
          };
        }
      }
    }

    // 3. Concurrency write lock enforcement & subagent scoping (RT-06 / F-07)
    if (isSubagentTool) {
      const typeName = String(args.TypeName ?? args.typeName ?? args.type ?? "").trim();
      const workspaceMode = String(args.Workspace ?? args.workspace ?? "").trim().toLowerCase();
      const isTicketFlowSubagent = typeName.startsWith("ticket-flow-");

      const hasUpperCwd = args.Cwd !== undefined && args.Cwd !== null && args.Cwd !== "";
      const hasLowerCwd = args.cwd !== undefined && args.cwd !== null && args.cwd !== "";
      if (
        (hasUpperCwd && typeof args.Cwd !== "string") ||
        (hasLowerCwd && typeof args.cwd !== "string")
      ) {
        return {
          decision: "deny",
          reason: "ticket-flow subagent guard: 'Cwd'/'cwd' must be a string (fail-closed).",
        };
      }
      const rawUpperCwd = typeof args.Cwd === "string" ? args.Cwd.trim() : "";
      const rawLowerCwd = typeof args.cwd === "string" ? args.cwd.trim() : "";
      if (rawUpperCwd && rawLowerCwd) {
        const resUpper = safeRealpath(path.resolve(cwd, expandHomePath(rawUpperCwd)));
        const resLower = safeRealpath(path.resolve(cwd, expandHomePath(rawLowerCwd)));
        if (resUpper !== resLower) {
          return {
            decision: "deny",
            reason:
              "ticket-flow subagent guard: ambiguous duplicate 'Cwd' and 'cwd' arguments (fail-closed).",
          };
        }
      }
      const rawSubCwd = rawUpperCwd || rawLowerCwd;
      const resolvedSubCwd = rawSubCwd ? path.resolve(cwd, expandHomePath(rawSubCwd)) : "";
      const isCrossCwd =
        Boolean(resolvedSubCwd) && safeRealpath(resolvedSubCwd) !== safeRealpath(cwd);

      let targetState = guardState;
      let targetEff = effective;
      let targetStatePath = null;
      if (isCrossCwd) {
        targetStatePath = resolveGuardStatePath(
          resolvedSubCwd,
          options.stateRoot ? { stateRoot: options.stateRoot } : {},
        );
        try {
          targetState = loadGuardState(targetStatePath);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            decision: "deny",
            reason: `ticket-flow guard fail-closed (target invoke_subagent Cwd): ${msg}`,
          };
        }
        targetEff = getEffectiveGuardForSession(targetState, sessionKey);
        if (targetEff.readOnly && !READ_ONLY_SUBAGENTS.has(typeName)) {
          return {
            decision: "deny",
            reason: `ticket-flow read-only mode is active on target workspace; blocking non-read-only subagent '${typeName || "(unknown)"}' (fail-closed).`,
          };
        }
      }

      let workingState = guardState;
      let stateDirty = false;
      if (
        isTicketFlowSubagent &&
        isValidSessionKey(sessionKey) &&
        !hasActiveFlowSession(workingState, sessionKey)
      ) {
        workingState = recordActiveFlowSession(workingState, sessionKey);
        stateDirty = true;
      }

      let targetWorkingState = targetState;
      let targetStateDirty = false;
      if (
        isCrossCwd &&
        isTicketFlowSubagent &&
        isValidSessionKey(sessionKey) &&
        !hasActiveFlowSession(targetWorkingState, sessionKey)
      ) {
        targetWorkingState = recordActiveFlowSession(targetWorkingState, sessionKey);
        targetStateDirty = true;
      }

      const lockWorkspace = isCrossCwd
        ? targetEff.activeWorkspaceRoot || targetState.activeWorkspaceRoot || resolvedSubCwd
        : effective.activeWorkspaceRoot || guardState.activeWorkspaceRoot || cwd;

      const activeUnexpiredLocks = pruneExpiredLocks(workingState.activeLocks, Date.now());
      const hasWorkspaceActiveLock = activeUnexpiredLocks.some((lock) =>
        cwdsOverlap(lockWorkspace, lock.workspaceRoot),
      );
      const targetUnexpiredLocks = isCrossCwd
        ? pruneExpiredLocks(targetWorkingState.activeLocks, Date.now())
        : [];
      const hasTargetActiveLock = targetUnexpiredLocks.some((lock) =>
        cwdsOverlap(lockWorkspace, lock.workspaceRoot),
      );

      const shouldEnforceLock =
        workspaceMode !== "branch" &&
        (TICKET_FLOW_WRITER_SUBAGENTS.has(typeName) ||
          (GENERIC_WRITER_SUBAGENTS.has(typeName) &&
            (effective.isActiveFlowSession ||
              targetEff.isActiveFlowSession ||
              hasWorkspaceActiveLock ||
              hasTargetActiveLock ||
              effective.boundarySets.length > 0 ||
              targetEff.boundarySets.length > 0)));

      if (shouldEnforceLock) {
        const lockId =
          toolCallId || `subagent-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
        // Strictly derive write lock boundaries ONLY from active guard boundaries (never args.writeBoundaries)
        const lockBoundaries = isCrossCwd
          ? Array.isArray(targetEff.activeWriteBoundaries)
            ? targetEff.activeWriteBoundaries
            : []
          : Array.isArray(effective.activeWriteBoundaries)
            ? effective.activeWriteBoundaries
            : [];

        if (isCrossCwd) {
          const cwdLockCheck = acquireWriteLock(workingState, {
            lockId,
            workspaceRoot: lockWorkspace,
            boundaries: lockBoundaries,
            owner: typeName,
          });
          if (!cwdLockCheck.ok) {
            return {
              decision: "deny",
              reason: `ticket-flow concurrency write lock (RT-06): ${cwdLockCheck.reason}`,
            };
          }
          const targetLockRes = acquireWriteLock(targetWorkingState, {
            lockId,
            workspaceRoot: lockWorkspace,
            boundaries: lockBoundaries,
            owner: typeName,
          });
          if (!targetLockRes.ok) {
            return {
              decision: "deny",
              reason: `ticket-flow concurrency write lock (RT-06): ${targetLockRes.reason}`,
            };
          }
          const overlapsCwd = cwdsOverlap(lockWorkspace, cwd) || cwdsOverlap(resolvedSubCwd, cwd);
          const nextCwdState = overlapsCwd
            ? cwdLockCheck.state
            : stateDirty
              ? workingState
              : undefined;
          return {
            decision: "allow",
            ...(nextCwdState ? { _nextState: nextCwdState } : {}),
            _extraStateWrites: [{ statePath: targetStatePath, state: targetLockRes.state }],
          };
        }

        const lockRes = acquireWriteLock(workingState, {
          lockId,
          workspaceRoot: lockWorkspace,
          boundaries: lockBoundaries,
          owner: typeName,
        });
        if (!lockRes.ok) {
          return {
            decision: "deny",
            reason: `ticket-flow concurrency write lock (RT-06): ${lockRes.reason}`,
          };
        }
        return {
          decision: "allow",
          _nextState: lockRes.state,
        };
      }

      if (stateDirty || targetStateDirty) {
        return {
          decision: "allow",
          ...(stateDirty ? { _nextState: workingState } : {}),
          ...(targetStateDirty && targetStatePath
            ? { _extraStateWrites: [{ statePath: targetStatePath, state: targetWorkingState }] }
            : {}),
        };
      }
    }

    // 4. HITL floor, trust authorization, cross-cwd merging, forbidden workflow args & planApproved gate on run_workflow launches
    if (isWorkflowTool) {
      const hasUpperArgs =
        args && typeof args.Args === "object" && args.Args !== null && !Array.isArray(args.Args);
      const hasLowerArgs =
        args && typeof args.args === "object" && args.args !== null && !Array.isArray(args.args);
      if (hasUpperArgs && hasLowerArgs) {
        return {
          decision: "deny",
          reason:
            "ticket-flow workflow guard: ambiguous duplicate 'Args' and 'args' objects on run_workflow (fail-closed).",
        };
      }
      const wfArgs = extractWorkflowArgs(args);

      if (wfArgs.hitlFloor !== undefined) {
        return {
          decision: "deny",
          reason:
            "ticket-flow HITL guard (RT-01): 'hitlFloor' cannot be passed via workflow Args (fail-closed).",
        };
      }

      if (wfArgs.sessionKey !== undefined) {
        return {
          decision: "deny",
          reason:
            "ticket-flow session guard: 'sessionKey' cannot be passed via workflow Args (fail-closed).",
        };
      }

      if (
        (Array.isArray(wfArgs.preReviewCommands) && wfArgs.preReviewCommands.length > 0) ||
        (wfArgs.preReviewCommands !== undefined && !Array.isArray(wfArgs.preReviewCommands))
      ) {
        return {
          decision: "deny",
          reason:
            "ticket-flow host-gate guard (RT-05): 'preReviewCommands' cannot be injected via workflow Args (fail-closed).",
        };
      }

      if (wfArgs.cwd !== undefined && typeof wfArgs.cwd !== "string") {
        return {
          decision: "deny",
          reason:
            "ticket-flow workflow guard: 'cwd' in workflow Args must be a string (fail-closed).",
        };
      }

      if (wfArgs.trusted !== undefined && typeof wfArgs.trusted !== "boolean") {
        return {
          decision: "deny",
          reason:
            "ticket-flow trust guard (RT-05): 'trusted' in workflow Args must be a boolean (fail-closed).",
        };
      }

      const rawWfCwd = typeof wfArgs.cwd === "string" ? wfArgs.cwd.trim() : "";
      const targetCwd = rawWfCwd ? path.resolve(cwd, expandHomePath(rawWfCwd)) : cwd;
      const isCrossCwd = Boolean(rawWfCwd) && safeRealpath(targetCwd) !== safeRealpath(cwd);

      let targetState = guardState;
      let targetEff = effective;
      let targetStatePath = null;
      if (isCrossCwd) {
        targetStatePath = resolveGuardStatePath(
          targetCwd,
          options.stateRoot ? { stateRoot: options.stateRoot } : {},
        );
        try {
          targetState = loadGuardState(targetStatePath);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            decision: "deny",
            reason: `ticket-flow guard fail-closed (target Args.cwd): ${msg}`,
          };
        }
        targetEff = getEffectiveGuardForSession(targetState, sessionKey);
        if (effective.readOnly || targetEff.readOnly) {
          return {
            decision: "deny",
            reason:
              "ticket-flow read-only mode is active on target workspace; blocking 'run_workflow' (fail-closed).",
          };
        }
      }

      if (wfArgs.trusted === true && targetState.trustedWorkspace !== true) {
        return {
          decision: "deny",
          reason:
            "ticket-flow trust guard (RT-05): 'trusted=true' requires explicit operator authorization via 'ticket-flow-guard.mjs trust --on --cwd <ws>' (fail-closed).",
        };
      }

      const effectiveTrusted =
        wfArgs.trusted === false ? false : targetState.trustedWorkspace === true;
      const cwdEffectiveTrusted = isCrossCwd
        ? wfArgs.trusted === false
          ? false
          : guardState.trustedWorkspace === true
        : effectiveTrusted;

      const pkgRoot = options.packageRoot ? path.resolve(options.packageRoot) : getPackageRoot();
      const isTfWorkflow = isTicketFlowWorkflowCall(args, cwd, pkgRoot);
      const mergedGuardMinHitl = isCrossCwd
        ? maxHitl(effective.minimumHitl, targetEff.minimumHitl)
        : effective.minimumHitl;
      const mergedIsActiveFlowSession = isCrossCwd
        ? effective.isActiveFlowSession || targetEff.isActiveFlowSession
        : effective.isActiveFlowSession;
      const hasExplicitFloorLock = Boolean(
        mergedGuardMinHitl &&
          Object.prototype.hasOwnProperty.call(HITL_RANK, mergedGuardMinHitl) &&
          HITL_RANK[mergedGuardMinHitl] > 0,
      );

      if (!hasExplicitFloorLock && !mergedIsActiveFlowSession && !isTfWorkflow) {
        return { decision: "allow" };
      }

      const resolveLiveConfigFor = (dirPath, isTrustedWs) => {
        try {
          return resolveFlowConfig(dirPath, isTrustedWs === true, undefined, {
            packageRoot: pkgRoot,
            ...(options.userConfigPath ? { userConfigPath: options.userConfigPath } : {}),
          });
        } catch {
          return null;
        }
      };

      const resolveLiveFloorFor = (dirPath, isTrustedWs = false) => {
        const untrustedCfg = resolveLiveConfigFor(dirPath, false);
        const untrustedFloor =
          typeof untrustedCfg?.hitl === "string" &&
          Object.prototype.hasOwnProperty.call(HITL_RANK, untrustedCfg.hitl)
            ? untrustedCfg.hitl
            : "strict";
        if (!isTrustedWs) {
          return untrustedFloor;
        }
        const trustedCfg = resolveLiveConfigFor(dirPath, true);
        const trustedFloor =
          typeof trustedCfg?.hitl === "string" &&
          Object.prototype.hasOwnProperty.call(HITL_RANK, trustedCfg.hitl)
            ? trustedCfg.hitl
            : "strict";
        return maxHitl(untrustedFloor, trustedFloor);
      };

      const liveConfigFloor = resolveLiveFloorFor(cwd, cwdEffectiveTrusted);
      const targetLiveFloor = isCrossCwd
        ? resolveLiveFloorFor(targetCwd, effectiveTrusted)
        : liveConfigFloor;
      const effectiveMinHitl = isCrossCwd
        ? maxHitl(liveConfigFloor, targetLiveFloor, mergedGuardMinHitl)
        : maxHitl(liveConfigFloor, mergedGuardMinHitl);
      const effectiveMinRank =
        effectiveMinHitl && Object.prototype.hasOwnProperty.call(HITL_RANK, effectiveMinHitl)
          ? HITL_RANK[effectiveMinHitl]
          : 0;
      const targetBaselineRank =
        targetLiveFloor && Object.prototype.hasOwnProperty.call(HITL_RANK, targetLiveFloor)
          ? HITL_RANK[targetLiveFloor]
          : 0;

      const inlineScript =
        typeof args.Script === "string"
          ? args.Script.trim()
          : typeof args.script === "string"
            ? args.script.trim()
            : "";
      const scriptPath =
        typeof args.ScriptPath === "string"
          ? args.ScriptPath.trim()
          : typeof args.scriptPath === "string"
            ? args.scriptPath.trim()
            : "";
      const authenticFast = safeRealpath(path.join(pkgRoot, "workflows", "fast.py"));
      const authenticStandard = safeRealpath(path.join(pkgRoot, "workflows", "standard.py"));
      const authenticStrict = safeRealpath(path.join(pkgRoot, "workflows", "strict.py"));
      const realScript =
        !inlineScript && scriptPath
          ? safeRealpath(path.resolve(cwd, expandHomePath(scriptPath)))
          : "";
      const isAuthenticFastScript = realScript !== "" && realScript === authenticFast;
      const isAuthenticStandardScript = realScript !== "" && realScript === authenticStandard;
      const isAuthenticStrictScript = realScript !== "" && realScript === authenticStrict;

      if (effectiveMinHitl && effectiveMinRank > 0) {
        if (inlineScript) {
          return {
            decision: "deny",
            reason: `ticket-flow HITL guard: inline 'Script' is blocked while HITL floor '${effectiveMinHitl}' is active (fail-closed).`,
          };
        }

        if (!isAuthenticFastScript && !isAuthenticStandardScript && !isAuthenticStrictScript) {
          return {
            decision: "deny",
            reason: `ticket-flow HITL guard: workflow script '${scriptPath || "(missing)"}' does not resolve to an authentic bundled fast.py, standard.py, or strict.py while HITL floor '${effectiveMinHitl}' is active (fail-closed).`,
          };
        }

        if (wfArgs.hitl !== undefined) {
          const floorCheck = checkHitlFloor(effectiveMinHitl, wfArgs.hitl);
          if (!floorCheck.ok) {
            return {
              decision: "deny",
              reason: `ticket-flow HITL guard: ${floorCheck.reason}`,
            };
          }
        } else if (isCrossCwd) {
          return {
            decision: "deny",
            reason: `ticket-flow HITL guard: explicit 'hitl' satisfying floor '${effectiveMinHitl}' is required when Args.cwd differs from workspace cwd (fail-closed).`,
          };
        } else if (effectiveMinHitl === "strict" && !isAuthenticStrictScript) {
          return {
            decision: "deny",
            reason: `ticket-flow HITL guard: HITL floor 'strict' requires authentic bundled strict.py or explicit hitl='strict' (blocked '${scriptPath}').`,
          };
        } else if (effectiveMinRank > targetBaselineRank && !isAuthenticStrictScript) {
          return {
            decision: "deny",
            reason: `ticket-flow HITL guard: elevated guard HITL floor '${effectiveMinHitl}' exceeds config floor '${targetLiveFloor}'; explicit 'hitl' is required on '${scriptPath}' (fail-closed).`,
          };
        }
      } else if (effectiveMinHitl && wfArgs.hitl !== undefined) {
        const floorCheck = checkHitlFloor(effectiveMinHitl, wfArgs.hitl);
        if (!floorCheck.ok) {
          return {
            decision: "deny",
            reason: `ticket-flow HITL guard: ${floorCheck.reason}`,
          };
        }
      }

      if (wfArgs.planApproved !== undefined && typeof wfArgs.planApproved !== "boolean") {
        return {
          decision: "deny",
          reason:
            "ticket-flow HITL plan approval guard: 'planApproved' must be a boolean (fail-closed).",
        };
      }

      // General cross-preset resume guard for bundled fast.py / standard.py / strict.py.
      // Runs BEFORE consumePlanApproval and regardless of planApproved or HITL mode so
      // cross-preset resume/downgrade is always blocked fail-closed without burning CLI tokens.
      const targetPreset = isAuthenticFastScript
        ? "fast"
        : isAuthenticStandardScript
          ? "standard"
          : isAuthenticStrictScript
            ? "strict"
            : "";
      if (targetPreset) {
        const fallbackMissionId =
          targetPreset === "fast" ? "T-FAST" : targetPreset === "strict" ? "T-STRICT" : "T-STD";
        const explicitMissionId =
          typeof wfArgs.missionId === "string" ? wfArgs.missionId.trim() : "";
        const hasExplicitMissionId = isValidMissionId(explicitMissionId);
        let candidateMissionIds = [];
        if (hasExplicitMissionId) {
          candidateMissionIds = [explicitMissionId];
        } else if (
          isPlainObject(wfArgs.ticket) &&
          (typeof wfArgs.ticket.id === "string" ||
            (typeof wfArgs.ticket.id === "number" && Number.isFinite(wfArgs.ticket.id))) &&
          String(wfArgs.ticket.id).trim()
        ) {
          const derivedId = sanitizeDefaultMissionId(wfArgs.ticket.id, fallbackMissionId);
          const hasTicketGoal = Boolean(wfArgs.ticket.goal);
          candidateMissionIds =
            hasTicketGoal || derivedId === fallbackMissionId
              ? [derivedId]
              : [derivedId, fallbackMissionId];
        } else {
          candidateMissionIds = [fallbackMissionId];
        }

        for (const candidateMissionId of candidateMissionIds) {
          let missionPath;
          try {
            missionPath = resolveMissionStatePath(targetCwd, candidateMissionId, {
              stateRoot: options.stateRoot,
            });
          } catch {
            continue;
          }
          if (!missionFileExistsOnDisk(missionPath)) continue;

          const savedMission = loadLocalMissionState(missionPath);
          if (!savedMission) {
            return {
              decision: "deny",
              reason: `ticket-flow cross-preset guard: persisted mission state for '${candidateMissionId}' is corrupted or unreadable (fail-closed).`,
            };
          }
          const isDelivered =
            Array.isArray(savedMission.completedStages) &&
            savedMission.completedStages.includes("deliver");
          const shouldCheckDelivered =
            wfArgs.planApproved === true ||
            (wfArgs.resumeFromState !== false &&
              (hasExplicitMissionId ||
                wfArgs.ticket === undefined ||
                wfArgs.ticket === null));
          if (!isDelivered || shouldCheckDelivered) {
            const crossPresetReason = checkCrossPresetResume(
              savedMission,
              targetPreset,
              candidateMissionId,
            );
            if (crossPresetReason) {
              return {
                decision: "deny",
                reason: crossPresetReason,
              };
            }
            const persistedHitl = getSavedMissionRequiredHitl(savedMission);
            if (persistedHitl && wfArgs.hitl !== undefined) {
              const persistedFloorCheck = checkHitlFloor(persistedHitl, wfArgs.hitl);
              if (!persistedFloorCheck.ok) {
                return {
                  decision: "deny",
                  reason: `ticket-flow persisted mission HITL guard (mission '${candidateMissionId}'): ${persistedFloorCheck.reason}`,
                };
              }
            }
          }
        }
      }

      if (wfArgs.planApproved === true) {
        const isSubdirCrossCwd = (() => {
          if (!isCrossCwd) return false;
          if (!isPathWithinDir(targetCwd, cwd)) return false;
          try {
            return fs.statSync(safeRealpath(targetCwd)).isDirectory();
          } catch {
            return false;
          }
        })();

        if (isCrossCwd && !isSubdirCrossCwd) {
          return {
            decision: "deny",
            reason:
              "ticket-flow HITL plan approval guard: 'planApproved=true' cannot be used with a mismatched Args.cwd outside the active workspace (fail-closed).",
          };
        }

        const approvalCwd = isSubdirCrossCwd ? targetCwd : cwd;
        const approvalState = isSubdirCrossCwd ? targetState : guardState;
        const hasNewTicket = wfArgs.ticket !== undefined && wfArgs.ticket !== null;
        const tokenCheck = consumePlanApproval(approvalState, {
          missionId: wfArgs.missionId,
          planDigest: wfArgs.approvedPlanDigest,
          hasNewTicket,
          resumeFromState: wfArgs.resumeFromState,
        });
        if (tokenCheck.ok) {
          if (isSubdirCrossCwd) {
            const nextTargetState = isValidSessionKey(sessionKey)
              ? recordActiveFlowSession(tokenCheck.state, sessionKey)
              : tokenCheck.state;
            const nextParentState = isValidSessionKey(sessionKey)
              ? recordActiveFlowSession(guardState, sessionKey)
              : null;
            return {
              decision: "allow",
              ...(nextParentState ? { _nextState: nextParentState } : {}),
              _extraStateWrites: [{ statePath: targetStatePath, state: nextTargetState }],
            };
          }
          const nextState = isValidSessionKey(sessionKey)
            ? recordActiveFlowSession(tokenCheck.state, sessionKey)
            : tokenCheck.state;
          return {
            decision: "allow",
            _nextState: nextState,
          };
        }

        // Optional Antigravity native `force_ask` approval mode for `semi-auto` ONLY
        // (`strict` HITL and `strict.py` ALWAYS require offline operator CLI digest-bound tokens).
        const isAuthenticNonStrictScript = isAuthenticFastScript || isAuthenticStandardScript;
        const effectiveRequestedHitl =
          typeof wfArgs.hitl === "string" && VALID_HITL_MODES.has(wfArgs.hitl)
            ? maxHitl(effectiveMinHitl, wfArgs.hitl)
            : effectiveMinHitl;
        const cwdApprovalCfg = resolveLiveConfigFor(cwd, cwdEffectiveTrusted);
        const targetApprovalCfg = isSubdirCrossCwd
          ? resolveLiveConfigFor(targetCwd, effectiveTrusted)
          : cwdApprovalCfg;
        const canUseForceAsk =
          effectiveRequestedHitl === "semi-auto" &&
          !inlineScript &&
          !isAuthenticStrictScript &&
          isAuthenticNonStrictScript &&
          cwdApprovalCfg?.hitlApprovalMode === "force_ask" &&
          cwdApprovalCfg?.hitl !== "strict" &&
          targetApprovalCfg?.hitlApprovalMode === "force_ask" &&
          targetApprovalCfg?.hitl !== "strict" &&
          !hasNewTicket &&
          wfArgs.resumeFromState !== false;

        if (canUseForceAsk) {
          // Never overwrite an active, unconsumed/in-flight offline CLI approval token
          const existingGrant = approvalState.planApproval;
          const hasActiveCliToken =
            isPlainObject(existingGrant) &&
            (existingGrant.consumed !== true || existingGrant.workflowConsumed === false) &&
            typeof existingGrant.expiresAt === "number" &&
            Number.isFinite(existingGrant.expiresAt) &&
            Date.now() <= existingGrant.expiresAt &&
            existingGrant.approvalSource !== "force_ask";
          if (hasActiveCliToken) {
            return {
              decision: "deny",
              reason:
                "ticket-flow HITL plan approval guard: an active offline CLI plan approval token is present; consume or revoke it before using force_ask (fail-closed).",
            };
          }

          const reqMissionId =
            typeof wfArgs.missionId === "string" ? wfArgs.missionId.trim() : "";
          const reqDigest =
            typeof wfArgs.approvedPlanDigest === "string"
              ? wfArgs.approvedPlanDigest.trim().toLowerCase()
              : "";
          if (isValidMissionId(reqMissionId) && HEX_DIGEST_RE.test(reqDigest)) {
            let missionState = null;
            try {
              const missionPath = resolveMissionStatePath(approvalCwd, reqMissionId, {
                stateRoot: options.stateRoot,
              });
              missionState = loadLocalMissionState(missionPath);
            } catch {
              missionState = null;
            }
            const pendingDigest =
              typeof missionState?.pendingPlanDigest === "string"
                ? missionState.pendingPlanDigest.trim().toLowerCase()
                : "";
            const scriptMatchesPreset =
              (isAuthenticFastScript && missionState?.preset === "fast") ||
              (isAuthenticStandardScript && missionState?.preset === "standard");

            let recomputedDigest = "";
            if (scriptMatchesPreset) {
              if (missionState.preset === "standard" && isPlainObject(missionState.plan)) {
                recomputedDigest = computePlanDigest(missionState.plan).toLowerCase();
              } else if (missionState.preset === "fast" && isPlainObject(missionState.fastScope)) {
                recomputedDigest = computePlanDigest(missionState.fastScope).toLowerCase();
              }
            }

            const persistedRequiredHitl = getSavedMissionRequiredHitl(missionState);
            const persistedApprovalMode = getSavedMissionRequiredApprovalMode(missionState);
            const missionRequiresCliToken =
              persistedRequiredHitl === "strict" ||
              persistedApprovalMode === "cli-token";

            if (missionState && missionRequiresCliToken) {
              return {
                decision: "deny",
                reason:
                  `ticket-flow HITL plan approval guard: mission '${reqMissionId}' requires offline operator CLI token approval ` +
                  `(persisted requiredHitl='${persistedRequiredHitl || "semi-auto"}', approvalMode='${persistedApprovalMode || "cli-token"}'); ` +
                  `force_ask is forbidden (fail-closed).`,
              };
            }

            if (
              missionState &&
              missionState.awaitingPlanApproval === true &&
              missionState.preset !== "strict" &&
              !missionRequiresCliToken &&
              scriptMatchesPreset &&
              pendingDigest &&
              recomputedDigest &&
              pendingDigest === reqDigest &&
              recomputedDigest === pendingDigest
            ) {
              const expiresAt = Date.now() + FORCE_ASK_APPROVAL_TTL_MS;
              const mintedPlanApproval = {
                missionId: reqMissionId,
                planDigest: reqDigest,
                expiresAt,
                consumed: true,
                workflowConsumed: false,
                approvalSource: "force_ask",
                ...(toolCallId ? { toolCallId } : {}),
              };
              if (isSubdirCrossCwd) {
                const forceAskTargetState = {
                  ...targetState,
                  planApproval: mintedPlanApproval,
                };
                const nextTargetState = isValidSessionKey(sessionKey)
                  ? recordActiveFlowSession(forceAskTargetState, sessionKey)
                  : forceAskTargetState;
                const parentWithPending = {
                  ...guardState,
                  pendingForceAskTarget: {
                    targetCwd: safeRealpath(targetCwd),
                    missionId: reqMissionId,
                    planDigest: reqDigest,
                    expiresAt,
                    ...(toolCallId ? { toolCallId } : {}),
                  },
                };
                const nextParentState = isValidSessionKey(sessionKey)
                  ? recordActiveFlowSession(parentWithPending, sessionKey)
                  : parentWithPending;
                return {
                  decision: "force_ask",
                  reason: `Ticket-flow semi-auto plan approval required for mission '${reqMissionId}' (digest ${reqDigest.slice(0, 12)}). Confirm to execute Stage 2.`,
                  _nextState: nextParentState,
                  _extraStateWrites: [{ statePath: targetStatePath, state: nextTargetState }],
                };
              }
              const forceAskState = {
                ...guardState,
                planApproval: mintedPlanApproval,
              };
              const nextState = isValidSessionKey(sessionKey)
                ? recordActiveFlowSession(forceAskState, sessionKey)
                : forceAskState;
              return {
                decision: "force_ask",
                reason: `Ticket-flow semi-auto plan approval required for mission '${reqMissionId}' (digest ${reqDigest.slice(0, 12)}). Confirm to execute Stage 2.`,
                _nextState: nextState,
              };
            }
          }
        }

        return {
          decision: "deny",
          reason: `ticket-flow HITL plan approval guard: ${tokenCheck.reason}`,
        };
      }

      const targetPa = isCrossCwd ? targetState?.planApproval : null;
      const shouldSweepTargetDirectFa =
        isCrossCwd &&
        isPlainObject(targetPa) &&
        targetPa.approvalSource === "force_ask" &&
        (targetPa.workflowConsumed === false ||
          typeof targetPa.expiresAt !== "number" ||
          !Number.isFinite(targetPa.expiresAt) ||
          nowMs > targetPa.expiresAt);

      const needRecordParentSession =
        isValidSessionKey(sessionKey) && !hasActiveFlowSession(guardState, sessionKey);
      const needRecordTargetSession =
        isCrossCwd &&
        isValidSessionKey(sessionKey) &&
        !hasActiveFlowSession(targetState, sessionKey);

      if (needRecordParentSession || needRecordTargetSession || shouldSweepTargetDirectFa) {
        const nextParentState = needRecordParentSession
          ? recordActiveFlowSession(guardState, sessionKey)
          : null;
        let nextTargetState = null;
        if (isCrossCwd && (needRecordTargetSession || shouldSweepTargetDirectFa)) {
          nextTargetState = shouldSweepTargetDirectFa
            ? { ...targetState, planApproval: null }
            : targetState;
          if (needRecordTargetSession) {
            nextTargetState = recordActiveFlowSession(nextTargetState, sessionKey);
          }
        }
        return {
          decision: "allow",
          ...(nextParentState ? { _nextState: nextParentState } : {}),
          ...(nextTargetState && targetStatePath
            ? { _extraStateWrites: [{ statePath: targetStatePath, state: nextTargetState }] }
            : {}),
        };
      }
    }

    return { decision: "allow" };
  };

  return finalizeResult(evaluateInner());
}
