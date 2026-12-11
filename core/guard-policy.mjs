import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  computeWorkspaceHash,
  getPackageRoot,
  getTicketFlowStateRoot,
  HITL_RANK,
  isPathWithinDir,
  resolveFlowConfig,
  safeRealpath,
  VALID_HITL_MODES,
} from "./config.mjs";
import {
  boundariesOverlap,
  isPrefixDir,
  isUnsafePath,
  normalizeBoundary,
} from "./plan-validator.mjs";
import { globToRegExp } from "./skill-index.mjs";

const DEFAULT_APPROVAL_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_LOCK_TTL_MS = 30 * 60 * 1000;
export const MAX_SESSION_ENTRIES = 64;
export const HANDSHAKE_MAX_AGE_MS = 10_000;
export const HANDSHAKE_MAX_FUTURE_SKEW_MS = 5_000;
const HEX_DIGEST_RE = /^[0-9a-f]{1,128}$/i;
const GLOB_CHAR_RE = /[*?[\]{}]/;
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

const TICKET_FLOW_MCP_SERVERS = new Set([
  "ticket-flow_tf-ro",
  "tf-ro",
  "ticket-flow_tf-ctl",
  "tf-ctl",
]);

const TICKET_FLOW_MCP_TOOLS = new Set([
  "flow_resolve_config",
  "flow_normalize_ticket",
  "flow_match_skills",
  "flow_validate_plan",
  "flow_arbiter_findings",
  "flow_prepare_args",
  "flow_guard_status",
  "flow_repo_files",
  "flow_repo_grep",
  "flow_git_diff",
  "flow_check_git_clean",
  "flow_mission_state",
  "flow_guard_control",
]);

const TICKET_FLOW_WORKFLOW_ARG_KEYS = new Set([
  "hitl",
  "hitlFloor",
  "sessionKey",
  "preReviewCommands",
  "planApproved",
  "approvedPlanDigest",
  "missionId",
  "enablePlanRedteam",
  "enablePlanRedteamFor",
  "maxDynamicSkills",
  "skillCatalogSummary",
  "injectedSkillsBlock",
  "injectedSkillsByRole",
  "nativeSkillsByRole",
  "slots",
  "redteamMode",
  "trusted",
]);

const TICKET_FLOW_MENTION_RE = /(?:ticket[-_]flow|agy-ticket-flow)/i;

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

/**
 * Resolves the canonical workspace-scoped guard state path:
 * `<stateRoot>/guard/<workspaceHash>.json`.
 * Ignores conversationId and artifactDirectoryPath so main session, subagents,
 * and workflow agents share a single canonical guard state per workspace.
 */
export function resolveGuardStatePath(cwdOrOptions, options = {}) {
  let opts = options && typeof options === "object" ? options : {};
  let first = cwdOrOptions;
  if (first && typeof first === "object") {
    opts = { ...first, ...opts };
    first = opts.cwd;
  }
  if (opts.stateFile) return path.resolve(opts.stateFile);

  const workspaceDir =
    opts.cwd ||
    (typeof first === "string" &&
    (path.isAbsolute(first) ||
      first.includes("/") ||
      first.includes("\\") ||
      first === "." ||
      first === "..")
      ? first
      : process.cwd());

  return path.join(getTicketFlowStateRoot(opts), "guard", `${computeWorkspaceHash(workspaceDir)}.json`);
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

function stripGlobTailLocal(pattern) {
  const idx = pattern.search(GLOB_CHAR_RE);
  if (idx === -1) return { base: pattern, isGlob: false };
  const prefix = pattern.slice(0, idx);
  const slashIdx = prefix.lastIndexOf("/");
  return {
    base: slashIdx === -1 ? "" : prefix.slice(0, slashIdx),
    isGlob: true,
  };
}

function isBoundaryContainedIn(candidateRaw, containerRaw) {
  const cand = normalizeBoundary(candidateRaw);
  const cont = normalizeBoundary(containerRaw);
  if (!cand || !cont || cand === "." || cont === ".") return false;
  if (cand === cont) return true;

  const pCand = stripGlobTailLocal(cand);
  const pCont = stripGlobTailLocal(cont);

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

function extractWorkflowArgs(args) {
  if (args && typeof args.Args === "object" && args.Args !== null && !Array.isArray(args.Args)) {
    return args.Args;
  }
  if (args && typeof args.args === "object" && args.args !== null && !Array.isArray(args.args)) {
    return args.args;
  }
  return {};
}

/**
 * Detects whether a `run_workflow` call belongs to ticket-flow (by script path, inline mention, or ticket-flow Args keys).
 */
export function isTicketFlowWorkflowCall(args, cwd, pkgRoot) {
  const wfArgs = extractWorkflowArgs(args);
  for (const key of Object.keys(wfArgs)) {
    if (TICKET_FLOW_WORKFLOW_ARG_KEYS.has(key)) return true;
  }

  const scriptPath =
    typeof args?.ScriptPath === "string"
      ? args.ScriptPath.trim()
      : typeof args?.scriptPath === "string"
        ? args.scriptPath.trim()
        : "";
  if (scriptPath) {
    if (/(?:ticket[-_]flow)/i.test(scriptPath)) return true;
    const workflowsDir = path.join(pkgRoot, "workflows");
    try {
      if (isPathWithinDir(path.resolve(cwd, scriptPath), workflowsDir)) {
        return true;
      }
    } catch {
      // Ignore resolution errors
    }
  }

  const inlineScript =
    typeof args?.Script === "string"
      ? args.Script.trim()
      : typeof args?.script === "string"
        ? args.script.trim()
        : "";
  if (inlineScript && TICKET_FLOW_MENTION_RE.test(inlineScript)) {
    return true;
  }

  return false;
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
    if (!cwdsOverlap(realRoot, existing.workspaceRoot)) continue;

    const existingBounds = Array.isArray(existing.boundaries) ? existing.boundaries : [];
    const overlaps =
      boundaries.length === 0 ||
      existingBounds.length === 0 ||
      boundaries.some((ba) => existingBounds.some((bb) => boundariesOverlap(ba, bb)));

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

function commandReferencesGuardStore(cmd, guardDir, stateFile) {
  if (!cmd) return false;
  const deobfuscatedA = cmd.replace(/\\(.)/g, "$1").replace(/['"]/g, "");
  const deobfuscatedB = cmd.replace(/['"]/g, "").replace(/\\(.)/g, "$1");
  const variants = [
    cmd,
    cmd.replace(/\\/g, "/"),
    deobfuscatedA,
    deobfuscatedA.replace(/\\/g, "/"),
    deobfuscatedB,
    deobfuscatedB.replace(/\\/g, "/"),
  ];

  const candidates = [
    path.resolve(guardDir).replace(/\\/g, "/"),
    safeRealpath(guardDir).replace(/\\/g, "/"),
  ];
  if (stateFile) {
    candidates.push(
      path.resolve(stateFile).replace(/\\/g, "/"),
      safeRealpath(stateFile).replace(/\\/g, "/"),
    );
  }

  for (const text of variants) {
    if (/\bticket-flow-guard(?:\.mjs)?\b/i.test(text)) return true;
    if (/ticket-flow-state\/+guard\b/i.test(text)) return true;
    if (/\$(?:\{)?(?:PLUGIN_DATA|AGY_TICKET_FLOW_STATE_DIR)(?:\})?\/+guard\b/i.test(text)) {
      return true;
    }
    for (const target of candidates) {
      if (target && text.includes(target)) return true;
    }
  }
  return false;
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
  const isMcpTool = toolName === "call_mcp_tool";

  const stateRoot = getTicketFlowStateRoot(options);
  const guardDir = path.join(stateRoot, "guard");
  const sessionKey = getSessionKey(payload);
  const effective = getEffectiveGuardForSession(guardState, sessionKey);

  // 0. Guard store integrity protection (always enforced)
  if (isWriteTool) {
    const rawTarget = String(args.Path ?? args.path ?? args.TargetFile ?? "").trim();
    if (rawTarget) {
      const absTarget = path.isAbsolute(rawTarget)
        ? path.resolve(rawTarget)
        : path.resolve(cwd, rawTarget);
      if (
        isPathWithinDir(absTarget, guardDir) ||
        (options.stateFile && safeRealpath(absTarget) === safeRealpath(options.stateFile))
      ) {
        return {
          decision: "deny",
          reason:
            "ticket-flow guard integrity protection: direct modification of guard state store is forbidden (fail-closed).",
        };
      }
    }
  }
  if (isCommandTool) {
    const cmd = String(args.CommandLine ?? args.command ?? "");
    if (commandReferencesGuardStore(cmd, guardDir, options.stateFile)) {
      return {
        decision: "deny",
        reason:
          "ticket-flow guard integrity protection: shell access to guard store or ticket-flow-guard CLI is forbidden (fail-closed).",
      };
    }
  }
  if (isMcpTool) {
    const mcpTool = String(args.ToolName ?? args.toolName ?? "").trim();
    const mcpArgs =
      args.Arguments && typeof args.Arguments === "object" && !Array.isArray(args.Arguments)
        ? args.Arguments
        : args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
          ? args.arguments
          : {};
    if (mcpTool === "flow_guard_control") {
      if (!MONOTONIC_GUARD_ACTIONS.has(String(mcpArgs.action ?? ""))) {
        return {
          decision: "deny",
          reason:
            "ticket-flow guard: forbidden unbinding action on flow_guard_control (fail-closed).",
        };
      }
      if (
        mcpArgs.scope !== undefined &&
        mcpArgs.scope !== "session" &&
        mcpArgs.scope !== "workspace"
      ) {
        return {
          decision: "deny",
          reason: `ticket-flow guard: invalid scope '${String(mcpArgs.scope)}' on flow_guard_control (expected 'session' or 'workspace'; fail-closed).`,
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
      const serverName = String(args.ServerName ?? args.serverName ?? "").trim();
      const mcpTool = String(args.ToolName ?? args.toolName ?? "").trim();
      const mcpArgs =
        args.Arguments && typeof args.Arguments === "object" && !Array.isArray(args.Arguments)
          ? args.Arguments
          : args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
            ? args.arguments
            : {};
      const isRoServer = serverName === "ticket-flow_tf-ro" || serverName === "tf-ro";
      const isCtlServer = serverName === "ticket-flow_tf-ctl" || serverName === "tf-ctl";
      const allowedCtlInReadOnly =
        isCtlServer &&
        ((mcpTool === "flow_guard_control" &&
          MONOTONIC_GUARD_ACTIONS.has(String(mcpArgs.action || ""))) ||
          (mcpTool === "flow_mission_state" &&
            READ_ONLY_MISSION_ACTIONS.has(String(mcpArgs.action || ""))));
      if (!isRoServer && !allowedCtlInReadOnly) {
        return {
          decision: "deny",
          reason: `ticket-flow read-only mode is active; blocking MCP tool '${serverName}:${mcpTool}' (fail-closed).`,
        };
      }
    }
  }

  // 1.5. MCP call active-session tracking & session-scoped flow_guard_control handshake
  if (isMcpTool) {
    const serverName = String(args.ServerName ?? args.serverName ?? "").trim();
    const mcpTool = String(args.ToolName ?? args.toolName ?? "").trim();
    const mcpArgs =
      args.Arguments && typeof args.Arguments === "object" && !Array.isArray(args.Arguments)
        ? args.Arguments
        : args.arguments && typeof args.arguments === "object" && !Array.isArray(args.arguments)
          ? args.arguments
          : {};
    const isCtlServer = serverName === "ticket-flow_tf-ctl" || serverName === "tf-ctl";
    const isPluginMcp =
      TICKET_FLOW_MCP_SERVERS.has(serverName) ||
      (!serverName && TICKET_FLOW_MCP_TOOLS.has(mcpTool));

    if (isPluginMcp) {
      let workingState = guardState;
      let stateDirty = false;

      if (isValidSessionKey(sessionKey) && !hasActiveFlowSession(workingState, sessionKey)) {
        workingState = recordActiveFlowSession(workingState, sessionKey);
        stateDirty = true;
      }

      const action = String(mcpArgs.action ?? "");
      if (
        isCtlServer &&
        mcpTool === "flow_guard_control" &&
        mcpArgs.scope === "session" &&
        SESSION_TIGHTEN_ACTIONS.has(action)
      ) {
        if (!isValidSessionKey(sessionKey)) {
          return {
            decision: "deny",
            reason:
              "ticket-flow guard: session-scoped flow_guard_control requires a non-empty trusted session key in hook payload (fail-closed).",
          };
        }

        const rawMcpCwd = typeof mcpArgs.cwd === "string" ? mcpArgs.cwd.trim() : "";
        const hasInvalidCwdType = mcpArgs.cwd !== undefined && typeof mcpArgs.cwd !== "string";
        const cwdMatches =
          !hasInvalidCwdType &&
          (!rawMcpCwd || safeRealpath(path.resolve(cwd, rawMcpCwd)) === safeRealpath(cwd));
        const targetRoot =
          cwdMatches &&
          typeof mcpArgs.workspaceRoot === "string" &&
          mcpArgs.workspaceRoot.trim()
            ? path.resolve(cwd, mcpArgs.workspaceRoot.trim())
            : cwdMatches && rawMcpCwd
              ? path.resolve(cwd, rawMcpCwd)
              : cwd;

        try {
          workingState = tightenSessionGuardState(workingState, sessionKey, action, {
            cwd,
            workspaceRoot: targetRoot,
            writeBoundaries: mcpArgs.writeBoundaries,
            minimumHitl: mcpArgs.minimumHitl,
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
  }

  // 2. Write-boundary enforcement (RT-06 / F-07 — workspace AND session boundaries enforced)
  if (isWriteTool && effective.boundarySets.length > 0) {
    const targetPath = String(args.Path ?? args.path ?? args.TargetFile ?? "").trim();
    if (!targetPath) {
      return {
        decision: "deny",
        reason: `ticket-flow write-boundary guard could not determine target path for '${toolName}' (fail-closed).`,
      };
    }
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

    const lockWorkspace =
      (typeof args.Cwd === "string" && args.Cwd.trim()) ||
      (typeof args.cwd === "string" && args.cwd.trim()) ||
      effective.activeWorkspaceRoot ||
      guardState.activeWorkspaceRoot ||
      cwd;

    const activeUnexpiredLocks = pruneExpiredLocks(workingState.activeLocks, Date.now());
    const hasWorkspaceActiveLock = activeUnexpiredLocks.some((lock) =>
      cwdsOverlap(lockWorkspace, lock.workspaceRoot),
    );

    const shouldEnforceLock =
      workspaceMode !== "branch" &&
      (TICKET_FLOW_WRITER_SUBAGENTS.has(typeName) ||
        (GENERIC_WRITER_SUBAGENTS.has(typeName) &&
          (effective.isActiveFlowSession ||
            hasWorkspaceActiveLock ||
            effective.boundarySets.length > 0)));

    if (shouldEnforceLock) {
      const lockId =
        toolCallId || `subagent-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`;
      const lockBoundaries = Array.isArray(args.writeBoundaries)
        ? args.writeBoundaries
        : Array.isArray(effective.activeWriteBoundaries)
          ? effective.activeWriteBoundaries
          : [];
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

    if (stateDirty) {
      return {
        decision: "allow",
        _nextState: workingState,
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
    const targetCwd = rawWfCwd ? path.resolve(cwd, rawWfCwd) : cwd;
    const isCrossCwd = Boolean(rawWfCwd) && safeRealpath(targetCwd) !== safeRealpath(cwd);

    let targetState = guardState;
    let targetEff = effective;
    if (isCrossCwd) {
      const targetStatePath = resolveGuardStatePath(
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

    const resolveLiveFloorFor = (dirPath) => {
      try {
        const resolvedCfg = resolveFlowConfig(dirPath, false, undefined, {
          packageRoot: pkgRoot,
          ...(options.userConfigPath ? { userConfigPath: options.userConfigPath } : {}),
        });
        if (
          typeof resolvedCfg?.hitl === "string" &&
          Object.prototype.hasOwnProperty.call(HITL_RANK, resolvedCfg.hitl)
        ) {
          return resolvedCfg.hitl;
        }
      } catch {
        // Fail closed below
      }
      return "strict";
    };

    const liveConfigFloor = resolveLiveFloorFor(cwd);
    const targetLiveFloor = isCrossCwd ? resolveLiveFloorFor(targetCwd) : liveConfigFloor;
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

    if (effectiveMinHitl && effectiveMinRank > 0) {
      const inlineScript =
        typeof args.Script === "string"
          ? args.Script.trim()
          : typeof args.script === "string"
            ? args.script.trim()
            : "";
      if (inlineScript) {
        return {
          decision: "deny",
          reason: `ticket-flow HITL guard: inline 'Script' is blocked while HITL floor '${effectiveMinHitl}' is active (fail-closed).`,
        };
      }

      const scriptPath =
        typeof args.ScriptPath === "string"
          ? args.ScriptPath.trim()
          : typeof args.scriptPath === "string"
            ? args.scriptPath.trim()
            : "";
      const authenticFast = safeRealpath(path.join(pkgRoot, "workflows", "fast.py"));
      const authenticStandard = safeRealpath(path.join(pkgRoot, "workflows", "standard.py"));
      const authenticStrict = safeRealpath(path.join(pkgRoot, "workflows", "strict.py"));
      const realScript = scriptPath ? safeRealpath(path.resolve(cwd, scriptPath)) : "";
      const isAuthenticFast = realScript !== "" && realScript === authenticFast;
      const isAuthenticStandard = realScript !== "" && realScript === authenticStandard;
      const isAuthenticStrict = realScript !== "" && realScript === authenticStrict;

      if (!isAuthenticFast && !isAuthenticStandard && !isAuthenticStrict) {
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
      } else if (effectiveMinHitl === "strict" && !isAuthenticStrict) {
        return {
          decision: "deny",
          reason: `ticket-flow HITL guard: HITL floor 'strict' requires authentic bundled strict.py or explicit hitl='strict' (blocked '${scriptPath}').`,
        };
      } else if (effectiveMinRank > targetBaselineRank && !isAuthenticStrict) {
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
        reason: "ticket-flow HITL plan approval guard: 'planApproved' must be a boolean (fail-closed).",
      };
    }

    if (wfArgs.planApproved === true) {
      if (isCrossCwd) {
        return {
          decision: "deny",
          reason:
            "ticket-flow HITL plan approval guard: 'planApproved=true' cannot be used with a mismatched Args.cwd (fail-closed).",
        };
      }
      const tokenCheck = consumePlanApproval(guardState, {
        missionId: wfArgs.missionId,
        planDigest: wfArgs.approvedPlanDigest,
        hasNewTicket:
          wfArgs.ticket !== undefined && wfArgs.ticket !== null && wfArgs.ticket !== "",
        resumeFromState: wfArgs.resumeFromState,
      });
      if (!tokenCheck.ok) {
        return {
          decision: "deny",
          reason: `ticket-flow HITL plan approval guard: ${tokenCheck.reason}`,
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

    if (isValidSessionKey(sessionKey) && !hasActiveFlowSession(guardState, sessionKey)) {
      return {
        decision: "allow",
        _nextState: recordActiveFlowSession(guardState, sessionKey),
      };
    }
  }

  return { decision: "allow" };
}
