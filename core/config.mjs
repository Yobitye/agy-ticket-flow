import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

export const VALID_PRESETS = new Set(["fast", "standard", "strict"]);
export const VALID_HITL_MODES = new Set(["strict", "semi-auto", "auto"]);
export const VALID_HITL_APPROVAL_MODES = new Set(["cli-token", "force_ask"]);
export const VALID_REDTEAM_MODES = new Set(["static", "static-plus-repro"]);
export const VALID_THINKING_LEVELS = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export const VALID_AGY_MODELS = new Set(["inherit", "flash_lite", "flash", "pro"]);
export const REQUIRED_SLOTS = [
  "scout",
  "planner",
  "worker",
  "integrator",
  "reviewer",
  "redteam",
];
export const HITL_RANK = Object.freeze({
  auto: 0,
  "semi-auto": 1,
  strict: 2,
});
export const PRESET_MIN_HITL = Object.freeze({
  strict: "strict",
});
export const MAX_ALLOWED_FIX_ROUNDS = 10;

export function getPresetMinHitl(preset) {
  return typeof preset === "string" && Object.prototype.hasOwnProperty.call(PRESET_MIN_HITL, preset)
    ? PRESET_MIN_HITL[preset]
    : null;
}

function maxHitlLevel(a, b) {
  const rankA =
    typeof a === "string" && Object.prototype.hasOwnProperty.call(HITL_RANK, a)
      ? HITL_RANK[a]
      : -1;
  const rankB =
    typeof b === "string" && Object.prototype.hasOwnProperty.call(HITL_RANK, b)
      ? HITL_RANK[b]
      : -1;
  if (rankA < 0 && rankB < 0) return "strict";
  return rankA >= rankB ? a : b;
}

const REQUIRED_SLOT_SET = new Set(REQUIRED_SLOTS);
const WRITER_SLOTS = new Set(["worker", "integrator"]);
const FORBIDDEN_MERGE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const DISALLOWED_FILE_CONFIG_KEYS = new Set(["approvePlan", "planApproved"]);

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizePlainObject(obj) {
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_MERGE_KEYS.has(k)) continue;
    if (Array.isArray(v)) {
      out[k] = v.map((item) => (isPlainObject(item) ? sanitizePlainObject(item) : structuredClone(item)));
    } else if (isPlainObject(v)) {
      out[k] = sanitizePlainObject(v);
    } else {
      out[k] = structuredClone(v);
    }
  }
  return out;
}

export function expandHomePath(rawPath) {
  const trimmed = String(rawPath ?? "").trim();
  if (trimmed === "~") return os.homedir();
  if (trimmed.startsWith("~/") || trimmed.startsWith("~\\")) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return trimmed;
}

function resolveDirAgainstBase(rawPath, baseDir) {
  const expanded = expandHomePath(rawPath);
  if (path.isAbsolute(expanded)) {
    return path.normalize(expanded);
  }
  return path.resolve(baseDir, expanded);
}

/**
 * Resolves `targetPath` to its canonical real path, resolving broken symlinks and
 * non-existent tail segments against the nearest existing ancestor.
 */
export function safeRealpath(targetPath, depth = 0) {
  const resolved = path.resolve(targetPath);
  if (depth > 40) return resolved;

  try {
    return fs.realpathSync(resolved);
  } catch {
    try {
      const lstat = fs.lstatSync(resolved);
      if (lstat.isSymbolicLink()) {
        const linkTarget = fs.readlinkSync(resolved);
        return safeRealpath(path.resolve(path.dirname(resolved), linkTarget), depth + 1);
      }
    } catch {
      // Walk up to nearest existing ancestor
    }
  }

  const tailSegments = [];
  let cursor = resolved;
  while (true) {
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolved;
    tailSegments.unshift(path.basename(cursor));
    cursor = parent;
    try {
      const realAncestor = fs.realpathSync(cursor);
      return path.join(realAncestor, ...tailSegments);
    } catch {
      try {
        const lstat = fs.lstatSync(cursor);
        if (lstat.isSymbolicLink()) {
          const linkTarget = fs.readlinkSync(cursor);
          const resolvedLink = safeRealpath(
            path.resolve(path.dirname(cursor), linkTarget),
            depth + 1,
          );
          return path.join(resolvedLink, ...tailSegments);
        }
      } catch {
        // Continue walking up
      }
    }
  }
}

export function isPathWithinDir(targetPath, parentDir) {
  const realParent = safeRealpath(parentDir);
  const realTarget = safeRealpath(targetPath);
  const rel = path.relative(realParent, realTarget);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function getAntigravityConfigDir() {
  const envDir = process.env.AGY_CONFIG_DIR?.trim();
  if (envDir) return path.resolve(expandHomePath(envDir));
  return path.join(os.homedir(), ".gemini", "config");
}

export function getTicketFlowStateRoot(options = {}) {
  if (typeof options?.stateRoot === "string" && options.stateRoot.trim()) {
    return path.resolve(expandHomePath(options.stateRoot));
  }
  const envStateDir = process.env.AGY_TICKET_FLOW_STATE_DIR?.trim();
  if (envStateDir) {
    return path.resolve(expandHomePath(envStateDir));
  }
  // Intentionally do NOT prefer PLUGIN_DATA: Antigravity injects PLUGIN_DATA only into
  // plugin hooks and plugin MCP servers, not into operator shells or run_workflow Python
  // processes. Converging on `<AGY_CONFIG_DIR>/ticket-flow-state` keeps all 4 processes
  // on a single canonical guard & mission store.
  return path.join(getAntigravityConfigDir(), "ticket-flow-state");
}

export function computeWorkspaceHash(cwd) {
  return crypto.createHash("sha256").update(safeRealpath(cwd)).digest("hex").slice(0, 16);
}

function getDefaultUserConfigPath() {
  return path.join(getAntigravityConfigDir(), "ticket-flow.json");
}

function readJsonObjectFile(filePath, warnings, label) {
  if (!fs.existsSync(filePath)) return null;
  try {
    const raw = fs.readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    if (!isPlainObject(parsed)) {
      warnings.push(`${label} (${filePath}) must be a JSON object; ignoring.`);
      return null;
    }
    return sanitizePlainObject(parsed);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    warnings.push(`Failed to read ${label} (${filePath}): ${message}`);
    return null;
  }
}

function splitThinkingSuffix(spec) {
  const lastColon = spec.lastIndexOf(":");
  if (lastColon <= 0 || lastColon === spec.length - 1) {
    return { base: spec };
  }
  const maybeLevel = spec.slice(lastColon + 1).trim();
  if (VALID_THINKING_LEVELS.has(maybeLevel)) {
    return {
      base: spec.slice(0, lastColon),
      thinking: maybeLevel,
    };
  }
  return { base: spec };
}

function inspectRawSlots(raw, label, warnings) {
  if (!raw) return;
  for (const forbiddenKey of DISALLOWED_FILE_CONFIG_KEYS) {
    if (Object.prototype.hasOwnProperty.call(raw, forbiddenKey)) {
      delete raw[forbiddenKey];
      warnings.push(
        `${label} attempted to set '${forbiddenKey}'; ignoring (plan approval may only come from explicit --approve-plan or interactive confirmation).`,
      );
    }
  }
  if (!isPlainObject(raw.slots)) return;
  for (const key of Object.keys(raw.slots)) {
    if (!REQUIRED_SLOT_SET.has(key)) {
      warnings.push(`${label} defines unknown slot '${key}'.`);
    }
  }
}

function stripUntrustedProjectPaths(config, cwdResolved, userBaseDir) {
  const escapesIntoUntrustedProject = (rawPath) => {
    const againstCwd = resolveDirAgainstBase(rawPath, cwdResolved);
    if (isPathWithinDir(againstCwd, cwdResolved)) return true;
    if (userBaseDir) {
      const againstUser = resolveDirAgainstBase(rawPath, userBaseDir);
      if (isPathWithinDir(againstUser, cwdResolved)) return true;
    }
    return false;
  };

  config.skillDirs = (Array.isArray(config.skillDirs) ? config.skillDirs : []).filter(
    (dir) => !escapesIntoUntrustedProject(dir),
  );
  if (Array.isArray(config.promptDirs)) {
    config.promptDirs = config.promptDirs.filter((dir) => !escapesIntoUntrustedProject(dir));
  }
  if (config.workflowFile && escapesIntoUntrustedProject(config.workflowFile)) {
    delete config.workflowFile;
  }
  if (config.gates && typeof config.gates === "object") {
    config.gates.preReviewCommands = [];
  }
}

function applyCliOverrides(
  merged,
  cliOverrides,
  trusted,
  cwdResolved,
  warnings,
  configFloorHitl,
  defaultPreset,
) {
  if (!cliOverrides) return false;
  let applied = false;
  if (cliOverrides.preset !== undefined) {
    if (typeof cliOverrides.preset !== "string" || !VALID_PRESETS.has(cliOverrides.preset)) {
      throw new Error(
        `Invalid preset override '${String(cliOverrides.preset)}'; expected one of fast, standard, strict (fail-closed).`,
      );
    }
    merged.preset = cliOverrides.preset;
    applied = true;
  }
  const effectivePreset = VALID_PRESETS.has(merged.preset) ? merged.preset : defaultPreset;
  const presetMinHitl = getPresetMinHitl(effectivePreset);
  const effectiveFloorHitl = presetMinHitl
    ? maxHitlLevel(configFloorHitl, presetMinHitl)
    : configFloorHitl;

  if (cliOverrides.hitl !== undefined) {
    if (typeof cliOverrides.hitl !== "string" || !VALID_HITL_MODES.has(cliOverrides.hitl)) {
      throw new Error(
        `Invalid HITL override '${String(cliOverrides.hitl)}'; expected one of strict, semi-auto, auto (fail-closed).`,
      );
    }
    if (HITL_RANK[cliOverrides.hitl] < HITL_RANK[effectiveFloorHitl]) {
      if (presetMinHitl && HITL_RANK[presetMinHitl] > HITL_RANK[configFloorHitl]) {
        throw new Error(
          `Requested HITL override '${cliOverrides.hitl}' cannot weaken preset '${effectivePreset}' immutable HITL floor '${presetMinHitl}' (fail-closed).`,
        );
      }
      throw new Error(
        `Requested HITL override '${cliOverrides.hitl}' cannot weaken configured HITL floor '${configFloorHitl}' (fail-closed).`,
      );
    }
    merged.hitl = cliOverrides.hitl;
    applied = true;
  }
  if (cliOverrides.workflowFile !== undefined) {
    const candidate = resolveDirAgainstBase(cliOverrides.workflowFile, cwdResolved);
    if (!trusted && isPathWithinDir(candidate, cwdResolved)) {
      warnings.push(`Project is untrusted; ignoring project workflowFile '${cliOverrides.workflowFile}'.`);
    } else {
      merged.workflowFile = cliOverrides.workflowFile;
      applied = true;
    }
  }
  if (cliOverrides.maxFixRounds !== undefined) {
    merged.gates = { ...merged.gates, maxFixRounds: cliOverrides.maxFixRounds };
    applied = true;
  }
  return applied;
}

function collectResolvedDirs(
  defaultConfig,
  userConfigRaw,
  projectConfigRaw,
  userConfigPath,
  cwdResolved,
  trusted,
) {
  const skillDirMap = new Map();
  const promptDirSet = new Set();

  const addSkillDirs = (rawDirs, baseDir, source) => {
    if (!Array.isArray(rawDirs)) return;
    for (const item of rawDirs) {
      if (typeof item !== "string" || !item.trim()) continue;
      const absPath = resolveDirAgainstBase(item, baseDir);
      if (!trusted && (source === "project" || isPathWithinDir(absPath, cwdResolved))) {
        continue;
      }
      skillDirMap.set(absPath, { path: absPath, source });
    }
  };

  const addPromptDirs = (rawDirs, baseDir, isProjectLayer) => {
    if (!Array.isArray(rawDirs)) return;
    for (const item of rawDirs) {
      if (typeof item !== "string" || !item.trim()) continue;
      const absPath = resolveDirAgainstBase(item, baseDir);
      if (!trusted && (isProjectLayer || isPathWithinDir(absPath, cwdResolved))) {
        continue;
      }
      promptDirSet.add(absPath);
    }
  };

  const userHasSkillDirs = Boolean(userConfigRaw && Array.isArray(userConfigRaw.skillDirs));
  const projectHasSkillDirs = Boolean(
    trusted && projectConfigRaw && Array.isArray(projectConfigRaw.skillDirs),
  );
  const userHasPromptDirs = Boolean(userConfigRaw && Array.isArray(userConfigRaw.promptDirs));
  const projectHasPromptDirs = Boolean(
    trusted && projectConfigRaw && Array.isArray(projectConfigRaw.promptDirs),
  );

  if (!userHasSkillDirs && !projectHasSkillDirs) {
    addSkillDirs(defaultConfig.skillDirs ?? [], cwdResolved, "config");
  }
  if (!userHasPromptDirs && !projectHasPromptDirs) {
    addPromptDirs(defaultConfig.promptDirs ?? [], cwdResolved, false);
  }
  if (userConfigRaw) {
    const userBaseDir = path.dirname(userConfigPath);
    if (userHasSkillDirs) addSkillDirs(userConfigRaw.skillDirs, userBaseDir, "user");
    if (userHasPromptDirs) addPromptDirs(userConfigRaw.promptDirs, userBaseDir, false);
  }
  if (trusted && projectConfigRaw) {
    if (projectHasSkillDirs) addSkillDirs(projectConfigRaw.skillDirs, cwdResolved, "project");
    if (projectHasPromptDirs) addPromptDirs(projectConfigRaw.promptDirs, cwdResolved, true);
  }

  return {
    resolvedSkillDirs: [...skillDirMap.values()],
    resolvedPromptDirs: [...promptDirSet],
  };
}

export function normalizeMaxFixRounds(rawMaxFixRounds, defaultValue, warnings) {
  const safeDefault = Math.max(0, Math.min(MAX_ALLOWED_FIX_ROUNDS, Math.floor(defaultValue)));
  if (typeof rawMaxFixRounds !== "number" || !Number.isFinite(rawMaxFixRounds)) {
    warnings.push(
      `Invalid gates.maxFixRounds '${String(rawMaxFixRounds)}'; falling back to ${safeDefault}.`,
    );
    return safeDefault;
  }
  if (rawMaxFixRounds < 0) {
    warnings.push(`Invalid gates.maxFixRounds '${String(rawMaxFixRounds)}' (< 0); clamping to 0.`);
    return 0;
  }
  if (rawMaxFixRounds > MAX_ALLOWED_FIX_ROUNDS) {
    warnings.push(
      `gates.maxFixRounds is ${rawMaxFixRounds} (> ${MAX_ALLOWED_FIX_ROUNDS}); clamping to ${MAX_ALLOWED_FIX_ROUNDS} to avoid runaway token usage.`,
    );
    return MAX_ALLOWED_FIX_ROUNDS;
  }
  if (!Number.isInteger(rawMaxFixRounds)) {
    const normalized = Math.floor(rawMaxFixRounds);
    warnings.push(
      `Non-integer gates.maxFixRounds '${String(rawMaxFixRounds)}'; normalizing to ${normalized}.`,
    );
    return normalized;
  }
  return rawMaxFixRounds;
}

function validateNumericPolicies(merged, defaultConfig, warnings) {
  if (!VALID_PRESETS.has(merged.preset)) {
    warnings.push(`Invalid preset '${String(merged.preset)}'; falling back to '${defaultConfig.preset}'.`);
    merged.preset = defaultConfig.preset;
  }
  if (!VALID_HITL_MODES.has(merged.hitl)) {
    warnings.push(`Invalid hitl mode '${String(merged.hitl)}'; falling back to '${defaultConfig.hitl}'.`);
    merged.hitl = defaultConfig.hitl;
  }
  const defaultApprovalMode = VALID_HITL_APPROVAL_MODES.has(defaultConfig.hitlApprovalMode)
    ? defaultConfig.hitlApprovalMode
    : "cli-token";
  if (merged.hitlApprovalMode === undefined) {
    merged.hitlApprovalMode = defaultApprovalMode;
  } else if (
    typeof merged.hitlApprovalMode !== "string" ||
    !VALID_HITL_APPROVAL_MODES.has(merged.hitlApprovalMode)
  ) {
    warnings.push(
      `Invalid hitlApprovalMode '${String(merged.hitlApprovalMode)}'; falling back to 'cli-token' (fail-closed).`,
    );
    merged.hitlApprovalMode = "cli-token";
  }
  if (
    !Number.isInteger(merged.skillPolicy.maxDynamicSkillsPerAgent) ||
    merged.skillPolicy.maxDynamicSkillsPerAgent < 1
  ) {
    warnings.push(
      `Invalid skillPolicy.maxDynamicSkillsPerAgent '${String(merged.skillPolicy.maxDynamicSkillsPerAgent)}'; falling back to ${defaultConfig.skillPolicy.maxDynamicSkillsPerAgent}.`,
    );
    merged.skillPolicy.maxDynamicSkillsPerAgent = defaultConfig.skillPolicy.maxDynamicSkillsPerAgent;
  } else if (merged.skillPolicy.maxDynamicSkillsPerAgent > 8) {
    warnings.push(
      `skillPolicy.maxDynamicSkillsPerAgent is set to ${merged.skillPolicy.maxDynamicSkillsPerAgent} (> 8), which risks subagent context bloat.`,
    );
  }

  merged.gates.maxFixRounds = normalizeMaxFixRounds(
    merged.gates.maxFixRounds,
    defaultConfig.gates.maxFixRounds,
    warnings,
  );
  if (!Number.isFinite(merged.gates.gateTimeoutMs) || merged.gates.gateTimeoutMs <= 0) {
    warnings.push(
      `Invalid gates.gateTimeoutMs '${String(merged.gates.gateTimeoutMs)}'; falling back to ${defaultConfig.gates.gateTimeoutMs}.`,
    );
    merged.gates.gateTimeoutMs = defaultConfig.gates.gateTimeoutMs;
  }
  if (!VALID_REDTEAM_MODES.has(merged.gates.redteamMode)) {
    warnings.push(
      `Invalid gates.redteamMode '${String(merged.gates.redteamMode)}'; falling back to '${defaultConfig.gates.redteamMode}'.`,
    );
    merged.gates.redteamMode = defaultConfig.gates.redteamMode;
  }

  if (isPlainObject(merged.budgets)) {
    const fallbackBudgets = isPlainObject(defaultConfig.budgets)
      ? defaultConfig.budgets
      : {
          workflowTimeoutMs: 1800000,
          usageTokensSoft: 200000,
          usageTokensHard: 350000,
        };
    if (
      merged.budgets.workflowTimeoutMs !== undefined &&
      (!Number.isFinite(merged.budgets.workflowTimeoutMs) || merged.budgets.workflowTimeoutMs <= 0)
    ) {
      merged.budgets.workflowTimeoutMs = fallbackBudgets.workflowTimeoutMs;
    }
    if (
      merged.budgets.usageTokensSoft !== undefined &&
      (!Number.isFinite(merged.budgets.usageTokensSoft) || merged.budgets.usageTokensSoft <= 0)
    ) {
      merged.budgets.usageTokensSoft = fallbackBudgets.usageTokensSoft;
    }
    if (
      merged.budgets.usageTokensHard !== undefined &&
      (!Number.isFinite(merged.budgets.usageTokensHard) || merged.budgets.usageTokensHard <= 0)
    ) {
      merged.budgets.usageTokensHard = fallbackBudgets.usageTokensHard;
    }
    if (
      Number.isFinite(merged.budgets.usageTokensSoft) &&
      Number.isFinite(merged.budgets.usageTokensHard) &&
      merged.budgets.usageTokensSoft > merged.budgets.usageTokensHard
    ) {
      warnings.push(
        `budgets.usageTokensSoft (${merged.budgets.usageTokensSoft}) exceeds budgets.usageTokensHard (${merged.budgets.usageTokensHard}).`,
      );
    }
  }
}

function enforceEffectiveHitlPolicies(merged, warnings, context = {}) {
  const presetMinHitl = getPresetMinHitl(merged.preset);
  if (presetMinHitl && HITL_RANK[merged.hitl] < HITL_RANK[presetMinHitl]) {
    if (context.fileExplicitHitl && !context.cliOverrodePreset) {
      warnings.push(
        `Preset '${merged.preset}' enforces immutable HITL floor '${presetMinHitl}'; elevating configured hitl '${merged.hitl}' to '${presetMinHitl}' (fail-closed).`,
      );
    }
    merged.hitl = presetMinHitl;
  }
  if (merged.hitl === "strict" || merged.preset === "strict") {
    if (
      merged.hitlApprovalMode !== "cli-token" &&
      context.fileExplicitApprovalMode === "force_ask" &&
      !context.cliOverrodePreset &&
      !context.cliOverrodeHitl
    ) {
      warnings.push(
        "Effective strict HITL/preset requires hitlApprovalMode 'cli-token'; overriding configured 'force_ask' (fail-closed).",
      );
    }
    merged.hitlApprovalMode = "cli-token";
  }
}

/**
 * Normalizes a resolved model spec to an Antigravity subagent/workflow model tier
 * (`inherit` | `flash_lite` | `flash` | `pro`).
 */
export function toAntigravityModelTier(modelSpec) {
  if (!modelSpec || typeof modelSpec !== "string") return "inherit";
  const base = splitThinkingSuffix(modelSpec.trim()).base.toLowerCase();
  if (VALID_AGY_MODELS.has(base)) return base;
  if (/(?:^|[-_/])flash[-_]?lite(?:$|[-_/])|(?:^|[-_/])lite(?:$|[-_/])/.test(base)) {
    return "flash_lite";
  }
  if (/(?:^|[-_/])(flash|haiku|mini)(?:$|[-_/])/.test(base)) {
    return "flash";
  }
  if (/(?:^|[-_/])(pro|opus|sonnet|ultra)(?:$|[-_/])/.test(base)) {
    return "pro";
  }
  return "inherit";
}

export function resolveSlotModel(slot, modelTiers) {
  const cloned = structuredClone(slot);
  const rawSpec = typeof slot.model === "string" ? slot.model.trim() : "";
  if (!rawSpec || rawSpec.toLowerCase() === "inherit") {
    return { ...cloned, resolvedModel: undefined, agyModelTier: "inherit" };
  }

  const hasDirectTier = Object.prototype.hasOwnProperty.call(modelTiers, rawSpec);
  let targetSpec = hasDirectTier ? String(modelTiers[rawSpec] ?? "").trim() : rawSpec;
  let explicitSlotSuffix;

  if (!hasDirectTier) {
    const parsedSlot = splitThinkingSuffix(rawSpec);
    if (parsedSlot.thinking && Object.prototype.hasOwnProperty.call(modelTiers, parsedSlot.base)) {
      targetSpec = String(modelTiers[parsedSlot.base] ?? "").trim();
      explicitSlotSuffix = parsedSlot.thinking;
    }
  }

  if (!targetSpec || targetSpec.toLowerCase() === "inherit") {
    return {
      ...cloned,
      ...(explicitSlotSuffix ? { thinking: explicitSlotSuffix } : {}),
      resolvedModel: undefined,
      agyModelTier: "inherit",
    };
  }

  const parsedTarget = splitThinkingSuffix(targetSpec);
  const resolvedThinking = explicitSlotSuffix ?? parsedTarget.thinking ?? slot.thinking;
  const agyModelTier = toAntigravityModelTier(parsedTarget.base);

  return {
    ...cloned,
    ...(resolvedThinking ? { thinking: resolvedThinking } : {}),
    resolvedModel: parsedTarget.base,
    agyModelTier,
  };
}

function resolveAllSlots(merged, defaultConfig, warnings) {
  const resolvedSlots = {};
  for (const slotName of REQUIRED_SLOTS) {
    const slotCfg = merged.slots?.[slotName];
    if (!slotCfg || typeof slotCfg.agent !== "string" || !slotCfg.agent.trim()) {
      warnings.push(
        `Slot '${slotName}' is missing or has an empty agent name; falling back to default slot configuration.`,
      );
      merged.slots[slotName] = structuredClone(defaultConfig.slots[slotName]);
    }
    const effectiveSlot = merged.slots[slotName];
    if (WRITER_SLOTS.has(slotName) && effectiveSlot.toolBudget) {
      warnings.push(
        `Writer slot '${slotName}' has toolBudget configured; recommend timeoutMs/checkpointBeforeDeadlineMs instead of hard toolBudget on writers.`,
      );
    }
    resolvedSlots[slotName] = resolveSlotModel(effectiveSlot, merged.modelTiers ?? {});
  }
  return resolvedSlots;
}

export function getPackageRoot() {
  const currentFile = fileURLToPath(import.meta.url);
  return path.resolve(path.dirname(currentFile), "..");
}

export function loadDefaultConfig(packageRoot) {
  const root = packageRoot ? path.resolve(packageRoot) : getPackageRoot();
  const defaultPath = path.join(root, "ticket-flow.default.json");
  const raw = fs.readFileSync(defaultPath, "utf-8");
  return structuredClone(JSON.parse(raw));
}

export function deepMergeConfig(base, override) {
  const result = structuredClone(base);
  if (!override || !isPlainObject(override)) {
    return result;
  }
  for (const [key, overrideVal] of Object.entries(override)) {
    if (FORBIDDEN_MERGE_KEYS.has(key) || overrideVal === undefined) continue;
    const baseVal = result[key];
    if (Array.isArray(overrideVal)) {
      result[key] = structuredClone(overrideVal);
    } else if (isPlainObject(overrideVal) && isPlainObject(baseVal)) {
      result[key] = deepMergeConfig(baseVal, overrideVal);
    } else if (isPlainObject(overrideVal)) {
      result[key] = sanitizePlainObject(overrideVal);
    } else {
      result[key] = overrideVal;
    }
  }
  return result;
}

/**
 * Resolves the four-layer Antigravity ticket-flow configuration:
 *   package default < user (~/.gemini/config/ticket-flow.json) < project (<cwd>/.agents/ticket-flow.json, trusted only) < cliOverrides
 */
export function resolveFlowConfig(cwd, trusted = false, cliOverrides, options = {}) {
  const isTrusted = trusted === true;
  const warnings = [];
  const configSources = [];
  const cwdResolved = path.resolve(cwd);
  const packageRoot = options.packageRoot ? path.resolve(options.packageRoot) : getPackageRoot();
  const defaultConfigPath = path.join(packageRoot, "ticket-flow.default.json");

  const defaultConfig = loadDefaultConfig(packageRoot);
  configSources.push(defaultConfigPath);

  const userConfigPath = options.userConfigPath
    ? path.resolve(expandHomePath(options.userConfigPath))
    : getDefaultUserConfigPath();
  const userConfigRaw = readJsonObjectFile(userConfigPath, warnings, "User config");
  if (userConfigRaw) {
    configSources.push(userConfigPath);
  }

  // Prefer Antigravity `.agents/ticket-flow.json`; fallback to legacy `.pi/ticket-flow.json` if present
  const agyProjectConfigPath = path.join(cwdResolved, ".agents", "ticket-flow.json");
  const legacyProjectConfigPath = path.join(cwdResolved, ".pi", "ticket-flow.json");
  const projectConfigPath = fs.existsSync(agyProjectConfigPath)
    ? agyProjectConfigPath
    : legacyProjectConfigPath;

  let projectConfigIgnored = false;
  let projectConfigRaw = null;

  if (fs.existsSync(projectConfigPath)) {
    if (isTrusted) {
      projectConfigRaw = readJsonObjectFile(projectConfigPath, warnings, "Project config");
      if (projectConfigRaw) configSources.push(projectConfigPath);
    } else {
      projectConfigIgnored = true;
      warnings.push(
        `Project is untrusted; ignoring project config (${projectConfigPath}) as well as project skillDirs, promptDirs, preReviewCommands, and workflowFile.`,
      );
    }
  }

  inspectRawSlots(userConfigRaw, "User config", warnings);
  inspectRawSlots(projectConfigRaw, "Project config", warnings);

  const userExplicitHitl =
    typeof userConfigRaw?.hitl === "string" && VALID_HITL_MODES.has(userConfigRaw.hitl)
      ? userConfigRaw.hitl
      : null;
  const userExplicitApprovalMode =
    typeof userConfigRaw?.hitlApprovalMode === "string" &&
    VALID_HITL_APPROVAL_MODES.has(userConfigRaw.hitlApprovalMode)
      ? userConfigRaw.hitlApprovalMode
      : null;

  let merged = structuredClone(defaultConfig);
  if (userConfigRaw) merged = deepMergeConfig(merged, userConfigRaw);
  if (isTrusted && projectConfigRaw) {
    merged = deepMergeConfig(merged, projectConfigRaw);
    if (userExplicitHitl) {
      const projHitl = merged.hitl;
      if (typeof projHitl !== "string" || !VALID_HITL_MODES.has(projHitl)) {
        warnings.push(
          `Project config (${projectConfigPath}) specified invalid hitl '${String(projHitl)}'; keeping explicit user HITL floor '${userExplicitHitl}' (fail-closed).`,
        );
        merged.hitl = userExplicitHitl;
      } else if (HITL_RANK[projHitl] < HITL_RANK[userExplicitHitl]) {
        warnings.push(
          `Project config (${projectConfigPath}) attempted to weaken explicit user HITL floor '${userExplicitHitl}' to '${projHitl}'; keeping '${userExplicitHitl}' (fail-closed).`,
        );
        merged.hitl = userExplicitHitl;
      }
    }
    if (userExplicitApprovalMode === "cli-token" && merged.hitlApprovalMode !== "cli-token") {
      warnings.push(
        `Project config (${projectConfigPath}) attempted to weaken explicit user hitlApprovalMode 'cli-token' to '${String(merged.hitlApprovalMode)}'; keeping 'cli-token' (fail-closed).`,
      );
      merged.hitlApprovalMode = "cli-token";
    }
  }
  if (!isTrusted) {
    stripUntrustedProjectPaths(
      merged,
      cwdResolved,
      userConfigRaw ? path.dirname(userConfigPath) : undefined,
    );
    merged.gates.preReviewCommands = [];
  }
  const projectExplicitHitl =
    isTrusted &&
    typeof projectConfigRaw?.hitl === "string" &&
    VALID_HITL_MODES.has(projectConfigRaw.hitl)
      ? projectConfigRaw.hitl
      : null;
  const projectExplicitApprovalMode =
    isTrusted &&
    typeof projectConfigRaw?.hitlApprovalMode === "string" &&
    VALID_HITL_APPROVAL_MODES.has(projectConfigRaw.hitlApprovalMode)
      ? projectConfigRaw.hitlApprovalMode
      : null;
  const fileExplicitHitl = projectExplicitHitl ?? userExplicitHitl;
  const fileExplicitApprovalMode = projectExplicitApprovalMode ?? userExplicitApprovalMode;
  const defaultPreset = VALID_PRESETS.has(defaultConfig.preset) ? defaultConfig.preset : "strict";

  const configFloorHitl = VALID_HITL_MODES.has(merged.hitl)
    ? merged.hitl
    : VALID_HITL_MODES.has(defaultConfig.hitl)
      ? defaultConfig.hitl
      : "strict";

  if (
    applyCliOverrides(
      merged,
      cliOverrides,
      isTrusted,
      cwdResolved,
      warnings,
      configFloorHitl,
      defaultPreset,
    )
  ) {
    configSources.push("cli");
  }

  const { resolvedSkillDirs, resolvedPromptDirs } = collectResolvedDirs(
    defaultConfig,
    userConfigRaw,
    projectConfigRaw,
    userConfigPath,
    cwdResolved,
    isTrusted,
  );

  validateNumericPolicies(merged, defaultConfig, warnings);
  enforceEffectiveHitlPolicies(merged, warnings, {
    fileExplicitHitl,
    fileExplicitApprovalMode,
    cliOverrodePreset: cliOverrides?.preset !== undefined,
    cliOverrodeHitl: cliOverrides?.hitl !== undefined,
  });
  const resolvedSlots = resolveAllSlots(merged, defaultConfig, warnings);

  return {
    ...merged,
    trusted: isTrusted,
    projectConfigIgnored,
    resolvedSlots,
    resolvedSkillDirs,
    resolvedPromptDirs,
    configSources,
    warnings,
  };
}

export function formatConfigSummary(config) {
  const lines = [
    `agy-ticket-flow config | preset=${config.preset} | hitl=${config.hitl} | approvalMode=${config.hitlApprovalMode ?? "cli-token"} | trusted=${config.trusted}`,
  ];
  if (config.projectConfigIgnored) {
    lines.push("Project config: IGNORED (untrusted workspace)");
  }
  lines.push(`Sources: ${config.configSources.join(" -> ")}`);
  lines.push("Slots:");
  for (const slotName of REQUIRED_SLOTS) {
    const slot = config.resolvedSlots[slotName];
    lines.push(
      `  - ${slotName}: agent=${slot.agent} model=${slot.resolvedModel ?? "inherit"} (agyTier=${slot.agyModelTier})`,
    );
  }
  lines.push(
    `Skill policy: maxDynamicSkillsPerAgent=${config.skillPolicy.maxDynamicSkillsPerAgent}, enforceMandatoryRead=${config.skillPolicy.enforceMandatoryRead}`,
  );
  lines.push(
    `Gates: maxFixRounds=${config.gates.maxFixRounds}, gateTimeoutMs=${config.gates.gateTimeoutMs}, redteamMode=${config.gates.redteamMode}, preReviewCommands=${(config.gates.preReviewCommands ?? []).length}`,
  );
  if (config.warnings.length > 0) {
    lines.push(`Warnings (${config.warnings.length}):`);
    for (const warning of config.warnings) {
      lines.push(`  ! ${warning}`);
    }
  }
  return lines.join("\n");
}
