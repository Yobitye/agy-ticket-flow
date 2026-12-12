import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as path from "node:path";
import { safeRealpath } from "./config.mjs";

const VALID_SIZINGS = new Set(["S", "M", "L"]);
const VALID_SLOTS = new Set([
  "scout",
  "planner",
  "worker",
  "integrator",
  "reviewer",
  "redteam",
]);
const WRITER_SLOTS = new Set(["worker", "integrator"]);
const TASK_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const MAX_PLAN_TASKS = 32;

const ALLOWED_ROOT_KEYS = new Set([
  "ticketId",
  "sizing",
  "needPlanRedteam",
  "sharedContractFiles",
  "tasks",
  "reviewPlan",
]);
const ALLOWED_TASK_KEYS = new Set([
  "key",
  "title",
  "agentSlot",
  "dependsOn",
  "worktree",
  "writeBoundaries",
  "readHints",
  "skills",
  "verifyCommands",
  "expectedOutput",
]);
const ALLOWED_TASK_SKILLS_KEYS = new Set(["mandatory", "optional"]);
const ALLOWED_REVIEW_PLAN_KEYS = new Set(["reviewerSkills", "redteamSkills"]);

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function normalizeBoundary(raw) {
  const trimmed = String(raw ?? "").trim().replace(/\\/g, "/");
  if (!trimmed) return "";
  let normalized = path.posix.normalize(trimmed);
  if (normalized.length > 1 && normalized.endsWith("/")) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function isUnsafePath(raw) {
  if (typeof raw !== "string" || raw.includes("\0")) return true;
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (!trimmed) return true;
  if (trimmed.startsWith("/") || /^[A-Za-z]:/.test(trimmed) || trimmed.startsWith("~")) {
    return true;
  }
  if (/(?:^|[,{])(?:\/|~|[A-Za-z]:)/.test(trimmed)) return true;
  if (/(?:^|[/,{])\.{2}(?:$|[/,}])/.test(trimmed)) return true;
  if (/(?:^|[/,{])\.git(?:$|[/,}])/.test(trimmed)) return true;
  if (trimmed.split("/").some((seg) => seg === "..")) return true;
  const norm = normalizeBoundary(trimmed);
  if (!norm || norm === "." || norm === "..") return true;
  if (norm.startsWith("/") || /^[A-Za-z]:/.test(norm) || norm.startsWith("~")) return true;
  if (/(?:^|[/,{])\.{2}(?:$|[/,}])/.test(norm)) return true;
  if (/(?:^|[/,{])\.git(?:$|[/,}])/.test(norm)) return true;
  if (norm.split("/").some((seg) => seg === ".." || seg === ".git")) return true;
  return false;
}

// Keep boundary classification aligned with skill-index.mjs globToRegExp.
// Square brackets are literal path characters, including in route directories.
export const GLOB_CHAR_RE = /[*?{}]/;

export function stripGlobTail(pattern) {
  const idx = pattern.search(GLOB_CHAR_RE);
  if (idx === -1) return { base: pattern, isGlob: false };
  const prefix = pattern.slice(0, idx);
  const slashIdx = prefix.lastIndexOf("/");
  return {
    base: slashIdx === -1 ? "" : prefix.slice(0, slashIdx),
    isGlob: true,
  };
}

export function isPrefixDir(dir, target) {
  return target === dir || target.startsWith(`${dir}/`);
}

function resolveBoundaryWithinCwd(rawBoundary, realCwd) {
  const norm = normalizeBoundary(rawBoundary);
  if (!norm || norm === ".") {
    return { safe: false, canonical: norm, reason: "points to repository root" };
  }
  const parsed = stripGlobTail(norm);
  if (parsed.isGlob && (parsed.base === "" || parsed.base === ".")) {
    return { safe: true, canonical: norm };
  }

  const prefixToResolve = parsed.isGlob ? parsed.base : norm;
  const candidateAbs = path.resolve(realCwd, prefixToResolve);
  const realTarget = safeRealpath(candidateAbs);
  const rel = path.relative(realCwd, realTarget);

  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return { safe: false, canonical: norm, reason: `resolves outside workspace root (${realTarget})` };
  }
  const relPosix = normalizeBoundary(rel);
  if (!relPosix || relPosix === "." || relPosix.split("/").includes(".git")) {
    return {
      safe: false,
      canonical: relPosix || ".",
      reason: `resolves to protected path '${relPosix || "."}'`,
    };
  }
  if (parsed.isGlob) {
    const tail = norm.slice(parsed.base.length);
    return { safe: true, canonical: `${relPosix}${tail}` };
  }
  return { safe: true, canonical: relPosix };
}

export function boundariesOverlap(aRaw, bRaw) {
  const a = normalizeBoundary(aRaw);
  const b = normalizeBoundary(bRaw);
  if (!a || !b) return false;
  if (a === "." || b === ".") return true;
  if (a === b) return true;

  const pa = stripGlobTail(a);
  const pb = stripGlobTail(b);
  if (pa.base === "" || pa.base === "." || pb.base === "" || pb.base === ".") return true;
  return isPrefixDir(pa.base, pb.base) || isPrefixDir(pb.base, pa.base);
}

/**
 * Computes topological execution layers using Kahn's algorithm (null-prototype / Map safe against RT-07).
 */
export function computeTopoLayers(tasks) {
  const byKey = new Map();
  const indegree = new Map();
  const dependents = new Map();

  for (const task of tasks) {
    byKey.set(task.key, task);
    indegree.set(task.key, 0);
    dependents.set(task.key, []);
  }

  for (const task of tasks) {
    const seenDeps = new Set();
    for (const dep of task.dependsOn) {
      if (!byKey.has(dep) || seenDeps.has(dep)) continue;
      seenDeps.add(dep);
      indegree.set(task.key, (indegree.get(task.key) ?? 0) + 1);
      dependents.get(dep)?.push(task.key);
    }
  }

  const layers = [];
  let queue = [...indegree.entries()].filter(([, deg]) => deg === 0).map(([k]) => k);
  let visitedCount = 0;

  while (queue.length > 0) {
    const currentLayer = [...queue].sort((a, b) => a.localeCompare(b));
    layers.push(currentLayer);
    visitedCount += currentLayer.length;
    const nextQueue = [];

    for (const key of currentLayer) {
      for (const next of dependents.get(key) ?? []) {
        const nextDeg = (indegree.get(next) ?? 1) - 1;
        indegree.set(next, nextDeg);
        if (nextDeg === 0) nextQueue.push(next);
      }
    }
    queue = nextQueue;
  }

  const hasCycle = visitedCount !== tasks.length;
  const cycleNodes = hasCycle
    ? [...indegree.entries()]
        .filter(([, deg]) => deg > 0)
        .map(([k]) => k)
        .sort((a, b) => a.localeCompare(b))
    : [];

  return { layers, hasCycle, cycleNodes };
}

function compareCodePoints(a, b) {
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const cpA = a.codePointAt(i);
    const cpB = b.codePointAt(j);
    if (cpA !== cpB) return cpA - cpB;
    i += cpA > 0xffff ? 2 : 1;
    j += cpB > 0xffff ? 2 : 1;
  }
  return (a.length - i) - (b.length - j);
}

function canonicalJsonStringify(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonStringify(item === undefined ? null : item)).join(",")}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort(compareCodePoints);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonStringify(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/**
 * Computes a deterministic SHA-256 hex digest of an ExecutionPlan for HITL approval binding (RT-03).
 * Uses Unicode code-point key ordering matching Python's `json.dumps(..., sort_keys=True)`.
 */
export function computePlanDigest(plan) {
  return crypto.createHash("sha256").update(canonicalJsonStringify(plan), "utf8").digest("hex");
}

function buildAncestorsMap(tasks) {
  const byKey = new Map(tasks.map((t) => [t.key, t]));
  const memo = new Map();

  const getAncestors = (key, stack) => {
    const cached = memo.get(key);
    if (cached) return cached;
    if (stack.has(key)) return new Set();
    stack.add(key);

    const result = new Set();
    const task = byKey.get(key);
    if (task) {
      for (const dep of task.dependsOn) {
        if (!byKey.has(dep)) continue;
        result.add(dep);
        for (const anc of getAncestors(dep, stack)) result.add(anc);
      }
    }

    stack.delete(key);
    memo.set(key, result);
    return result;
  };

  for (const task of tasks) getAncestors(task.key, new Set());
  return memo;
}

function buildConflictMap(catalog) {
  if (!catalog) return null;
  const map = new Map();
  for (const skill of catalog.skills) {
    if (!skill.conflictsWith || skill.conflictsWith.length === 0) continue;
    let set = map.get(skill.name);
    if (!set) {
      set = new Set();
      map.set(skill.name, set);
    }
    for (const conflict of skill.conflictsWith) set.add(conflict);
  }
  return map;
}

function validateNoExtraKeys(obj, allowedKeys, label, errors, taskKeys) {
  for (const prop of Object.keys(obj)) {
    if (!allowedKeys.has(prop)) {
      errors.push({
        code: "INVALID_SCHEMA",
        severity: "error",
        message: `Unexpected property '${prop}' is not allowed on ${label}.`,
        ...(taskKeys ? { taskKeys } : {}),
      });
    }
  }
}

function validateNonEmptyStringArray(arr, fieldLabel, errors, taskKeys) {
  if (!Array.isArray(arr)) return;
  for (let i = 0; i < arr.length; i += 1) {
    const item = arr[i];
    if (typeof item !== "string" || item.trim().length === 0) {
      errors.push({
        code: "INVALID_SCHEMA",
        severity: "error",
        message: `Field '${fieldLabel}[${i}]' must be a non-empty string.`,
        ...(taskKeys ? { taskKeys } : {}),
      });
    }
  }
}

function validateRootSchema(rawPlan, errors) {
  if (!isPlainObject(rawPlan)) {
    errors.push({ code: "INVALID_SCHEMA", severity: "error", message: "Plan root must be a JSON object." });
    return false;
  }
  validateNoExtraKeys(rawPlan, ALLOWED_ROOT_KEYS, "ExecutionPlan root", errors);
  if (typeof rawPlan.ticketId !== "string" || !rawPlan.ticketId.trim()) {
    errors.push({ code: "INVALID_SCHEMA", severity: "error", message: "Missing non-empty string 'ticketId'." });
  }
  if (typeof rawPlan.sizing !== "string" || !VALID_SIZINGS.has(rawPlan.sizing)) {
    errors.push({ code: "INVALID_SCHEMA", severity: "error", message: "Field 'sizing' must be one of S, M, L." });
  }
  if (typeof rawPlan.needPlanRedteam !== "boolean") {
    errors.push({ code: "INVALID_SCHEMA", severity: "error", message: "Field 'needPlanRedteam' must be boolean." });
  }
  if (!Array.isArray(rawPlan.sharedContractFiles)) {
    errors.push({ code: "INVALID_SCHEMA", severity: "error", message: "Field 'sharedContractFiles' must be an array." });
  } else {
    validateNonEmptyStringArray(rawPlan.sharedContractFiles, "sharedContractFiles", errors);
  }
  if (!Array.isArray(rawPlan.tasks) || rawPlan.tasks.length === 0) {
    errors.push({ code: "INVALID_SCHEMA", severity: "error", message: "Field 'tasks' must be a non-empty array." });
  } else if (rawPlan.tasks.length > MAX_PLAN_TASKS) {
    errors.push({
      code: "INVALID_SCHEMA",
      severity: "error",
      message: `Field 'tasks' exceeds maximum of ${MAX_PLAN_TASKS} tasks (got ${rawPlan.tasks.length}).`,
    });
  }
  if (
    !isPlainObject(rawPlan.reviewPlan) ||
    !Array.isArray(rawPlan.reviewPlan.reviewerSkills) ||
    !Array.isArray(rawPlan.reviewPlan.redteamSkills)
  ) {
    errors.push({
      code: "INVALID_SCHEMA",
      severity: "error",
      message: "Field 'reviewPlan' must include array fields 'reviewerSkills' and 'redteamSkills'.",
    });
  } else {
    validateNoExtraKeys(rawPlan.reviewPlan, ALLOWED_REVIEW_PLAN_KEYS, "reviewPlan", errors);
    validateNonEmptyStringArray(rawPlan.reviewPlan.reviewerSkills, "reviewPlan.reviewerSkills", errors);
    validateNonEmptyStringArray(rawPlan.reviewPlan.redteamSkills, "reviewPlan.redteamSkills", errors);
  }
  return errors.length === 0;
}

function validateSkillList(skills, limit, label, taskKeys, catalog, conflictMap, errors) {
  const combined = [...new Set(skills.map((s) => String(s).trim()).filter(Boolean))];
  if (combined.length > limit) {
    errors.push({
      code: "SKILL_BUDGET_EXCEEDED",
      severity: "error",
      message: `${label} requests ${combined.length} skills (budget max: ${limit}).`,
      ...(taskKeys ? { taskKeys } : {}),
      details: { count: combined.length, limit, skills: combined },
    });
  }
  if (catalog) {
    for (const skillName of combined) {
      if (!catalog.byName.has(skillName)) {
        errors.push({
          code: "UNKNOWN_SKILL",
          severity: "error",
          message: `${label} references unknown skill '${skillName}'.`,
          ...(taskKeys ? { taskKeys } : {}),
          details: { skillName },
        });
      }
    }
  }
  if (conflictMap) {
    for (let i = 0; i < combined.length; i += 1) {
      for (let j = i + 1; j < combined.length; j += 1) {
        const a = combined[i];
        const b = combined[j];
        if (conflictMap.get(a)?.has(b) || conflictMap.get(b)?.has(a)) {
          errors.push({
            code: "SKILL_CONFLICT",
            severity: "error",
            message: `${label} assigns conflicting skills '${a}' and '${b}'.`,
            ...(taskKeys ? { taskKeys } : {}),
            details: { a, b },
          });
        }
      }
    }
  }
}

function validateTaskEntry(
  rawTask,
  idx,
  seenKeys,
  maxDynamicSkills,
  catalog,
  conflictMap,
  realCwd,
  resolvedBoundariesByTask,
  errors,
) {
  if (!isPlainObject(rawTask)) {
    errors.push({ code: "INVALID_SCHEMA", severity: "error", message: `tasks[${idx}] must be an object.` });
    return null;
  }

  const key = rawTask.key;
  if (typeof key !== "string" || !TASK_KEY_RE.test(key)) {
    errors.push({
      code: "INVALID_SCHEMA",
      severity: "error",
      message: `tasks[${idx}].key '${String(key)}' does not match ${TASK_KEY_RE}.`,
    });
    return null;
  }
  if (seenKeys.has(key)) {
    errors.push({
      code: "DUPLICATE_TASK_KEY",
      severity: "error",
      message: `Duplicate task key '${key}'.`,
      taskKeys: [key],
    });
    return null;
  }
  seenKeys.add(key);
  validateNoExtraKeys(rawTask, ALLOWED_TASK_KEYS, `Task '${key}'`, errors, [key]);

  if (typeof rawTask.title !== "string" || !rawTask.title.trim()) {
    errors.push({ code: "INVALID_SCHEMA", severity: "error", message: `Task '${key}' missing non-empty title.`, taskKeys: [key] });
  }
  if (typeof rawTask.agentSlot !== "string" || !VALID_SLOTS.has(rawTask.agentSlot)) {
    errors.push({ code: "INVALID_SCHEMA", severity: "error", message: `Task '${key}' has invalid agentSlot '${String(rawTask.agentSlot)}'.`, taskKeys: [key] });
  }
  if (!Array.isArray(rawTask.dependsOn)) {
    errors.push({ code: "INVALID_SCHEMA", severity: "error", message: `Task '${key}' missing array 'dependsOn'.`, taskKeys: [key] });
  } else {
    validateNonEmptyStringArray(rawTask.dependsOn, `tasks[${idx}].dependsOn`, errors, [key]);
  }
  if (typeof rawTask.worktree !== "boolean") {
    errors.push({ code: "INVALID_SCHEMA", severity: "error", message: `Task '${key}' missing boolean 'worktree'.`, taskKeys: [key] });
  }
  if (!Array.isArray(rawTask.writeBoundaries) || !Array.isArray(rawTask.readHints) || !Array.isArray(rawTask.verifyCommands)) {
    errors.push({
      code: "INVALID_SCHEMA",
      severity: "error",
      message: `Task '${key}' must provide array fields writeBoundaries, readHints, and verifyCommands.`,
      taskKeys: [key],
    });
  } else {
    validateNonEmptyStringArray(rawTask.writeBoundaries, `tasks[${idx}].writeBoundaries`, errors, [key]);
    validateNonEmptyStringArray(rawTask.readHints, `tasks[${idx}].readHints`, errors, [key]);
    validateNonEmptyStringArray(rawTask.verifyCommands, `tasks[${idx}].verifyCommands`, errors, [key]);
  }
  if (!isPlainObject(rawTask.skills) || !Array.isArray(rawTask.skills.mandatory) || !Array.isArray(rawTask.skills.optional)) {
    errors.push({
      code: "INVALID_SCHEMA",
      severity: "error",
      message: `Task '${key}' must provide skills.mandatory and skills.optional arrays.`,
      taskKeys: [key],
    });
  } else {
    validateNoExtraKeys(rawTask.skills, ALLOWED_TASK_SKILLS_KEYS, `Task '${key}'.skills`, errors, [key]);
    validateNonEmptyStringArray(rawTask.skills.mandatory, `tasks[${idx}].skills.mandatory`, errors, [key]);
    validateNonEmptyStringArray(rawTask.skills.optional, `tasks[${idx}].skills.optional`, errors, [key]);
  }
  if (typeof rawTask.expectedOutput !== "string" || !rawTask.expectedOutput.trim()) {
    errors.push({ code: "INVALID_SCHEMA", severity: "error", message: `Task '${key}' missing non-empty expectedOutput.`, taskKeys: [key] });
  }

  if (Array.isArray(rawTask.writeBoundaries)) {
    const resolvedMap = new Map();
    for (const boundary of rawTask.writeBoundaries) {
      if (typeof boundary !== "string" || boundary.trim().length === 0) {
        continue; // Already reported as INVALID_SCHEMA above
      }
      if (isUnsafePath(boundary)) {
        errors.push({
          code: "UNSAFE_WRITE_PATH",
          severity: "error",
          message: `Task '${key}' has unsafe write boundary '${String(boundary)}' (must be repo-relative without '..', '~', '.', or '.git').`,
          taskKeys: [key],
        });
        continue;
      }
      if (realCwd) {
        const checked = resolveBoundaryWithinCwd(boundary, realCwd);
        if (checked.safe) {
          resolvedMap.set(boundary, checked.canonical);
        } else {
          errors.push({
            code: "UNSAFE_WRITE_PATH",
            severity: "error",
            message: `Task '${key}' has write boundary '${boundary}' that ${checked.reason}.`,
            taskKeys: [key],
          });
        }
      }
    }
    if (realCwd) resolvedBoundariesByTask.set(key, resolvedMap);
  }

  if (isPlainObject(rawTask.skills) && Array.isArray(rawTask.skills.mandatory) && Array.isArray(rawTask.skills.optional)) {
    const allTaskSkills = [
      ...rawTask.skills.mandatory.map((s) => String(s)),
      ...rawTask.skills.optional.map((s) => String(s)),
    ];
    validateSkillList(allTaskSkills, maxDynamicSkills, `Task '${key}'`, [key], catalog, conflictMap, errors);
  }

  return rawTask;
}

function validateConcurrencySafety(tasks, resolvedBoundariesByTask, errors) {
  const ancestors = buildAncestorsMap(tasks);
  for (let i = 0; i < tasks.length; i += 1) {
    for (let j = i + 1; j < tasks.length; j += 1) {
      const a = tasks[i];
      const b = tasks[j];
      const ordered = ancestors.get(a.key)?.has(b.key) || ancestors.get(b.key)?.has(a.key);
      if (ordered) continue;

      if (!WRITER_SLOTS.has(a.agentSlot) || !WRITER_SLOTS.has(b.agentSlot)) continue;

      if (!a.worktree || !b.worktree) {
        errors.push({
          code: "PARALLEL_WITHOUT_WORKTREE",
          severity: "error",
          message: `Concurrent writer tasks '${a.key}' and '${b.key}' must both set worktree: true (Antigravity workspace='branch') for physical isolation.`,
          taskKeys: [a.key, b.key],
        });
      }

      const mapA = resolvedBoundariesByTask.get(a.key);
      const mapB = resolvedBoundariesByTask.get(b.key);
      for (const pathA of a.writeBoundaries) {
        const canonicalA = mapA?.get(pathA);
        for (const pathB of b.writeBoundaries) {
          const canonicalB = mapB?.get(pathB);
          const overlaps =
            boundariesOverlap(pathA, pathB) ||
            (canonicalA !== undefined &&
              canonicalB !== undefined &&
              boundariesOverlap(canonicalA, canonicalB));
          if (overlaps) {
            errors.push({
              code: "WRITE_BOUNDARY_OVERLAP",
              severity: "error",
              message: `Concurrent writer tasks '${a.key}' ('${pathA}') and '${b.key}' ('${pathB}') have overlapping writeBoundaries.`,
              taskKeys: [a.key, b.key],
              details: { pathA, pathB },
            });
          }
        }
      }
    }
  }
}

export function validatePlan(plan, catalog = null, config = {}, options = {}) {
  const errors = [];
  const warnings = [];
  const rawMax = config?.skillPolicy?.maxDynamicSkillsPerAgent;
  const maxDynamicSkills = Number.isInteger(rawMax) && rawMax > 0 ? rawMax : 4;
  const realCwd = options?.cwd ? safeRealpath(options.cwd) : null;

  if (!validateRootSchema(plan, errors)) {
    return { ok: false, errors, warnings, topoLayers: [], planDigest: "" };
  }

  for (const contractFile of plan.sharedContractFiles) {
    if (typeof contractFile !== "string" || isUnsafePath(contractFile)) {
      errors.push({
        code: "UNSAFE_WRITE_PATH",
        severity: "error",
        message: `sharedContractFiles contains unsafe path '${String(contractFile)}'.`,
      });
    } else if (realCwd) {
      const checked = resolveBoundaryWithinCwd(contractFile, realCwd);
      if (!checked.safe) {
        errors.push({
          code: "UNSAFE_WRITE_PATH",
          severity: "error",
          message: `sharedContractFiles path '${contractFile}' ${checked.reason}.`,
        });
      }
    }
  }

  const conflictMap = buildConflictMap(catalog);
  const seenKeys = new Set();
  const validTasks = [];
  const resolvedBoundariesByTask = new Map();

  for (const [idx, rawTask] of plan.tasks.entries()) {
    const task = validateTaskEntry(
      rawTask,
      idx,
      seenKeys,
      maxDynamicSkills,
      catalog,
      conflictMap,
      realCwd,
      resolvedBoundariesByTask,
      errors,
    );
    if (task) validTasks.push(task);
  }

  validateSkillList(
    plan.reviewPlan.reviewerSkills,
    maxDynamicSkills + 1,
    "reviewPlan.reviewerSkills",
    undefined,
    catalog,
    conflictMap,
    errors,
  );
  validateSkillList(
    plan.reviewPlan.redteamSkills,
    maxDynamicSkills + 1,
    "reviewPlan.redteamSkills",
    undefined,
    catalog,
    conflictMap,
    errors,
  );

  for (const task of validTasks) {
    if (!Array.isArray(task.dependsOn)) continue;
    for (const dep of task.dependsOn) {
      if (dep === task.key) {
        errors.push({
          code: "CYCLE_DETECTED",
          severity: "error",
          message: `Task '${task.key}' cannot depend on itself.`,
          taskKeys: [task.key],
        });
      } else if (!seenKeys.has(dep)) {
        errors.push({
          code: "UNKNOWN_DEPENDENCY",
          severity: "error",
          message: `Task '${task.key}' depends on unknown task '${dep}'.`,
          taskKeys: [task.key],
          details: { dependency: dep },
        });
      }
    }
  }

  const hasStructuralBlockers = errors.some(
    (e) =>
      e.code === "INVALID_SCHEMA" ||
      e.code === "DUPLICATE_TASK_KEY" ||
      e.code === "UNKNOWN_DEPENDENCY",
  );
  if (hasStructuralBlockers) {
    return { ok: false, errors, warnings, topoLayers: [], planDigest: "" };
  }

  const { layers, hasCycle, cycleNodes } = computeTopoLayers(validTasks);
  if (hasCycle) {
    errors.push({
      code: "CYCLE_DETECTED",
      severity: "error",
      message: `Dependency cycle detected involving tasks: ${cycleNodes.join(", ")}.`,
      taskKeys: cycleNodes,
    });
    return { ok: false, errors, warnings, topoLayers: [], planDigest: "" };
  }

  validateConcurrencySafety(validTasks, resolvedBoundariesByTask, errors);

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    topoLayers: layers,
    planDigest: computePlanDigest(plan),
  };
}

function unquoteGitPath(rawPath) {
  const trimmed = rawPath.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
  return trimmed;
}

function isIgnoredRuntimePath(relPath) {
  const norm = normalizeBoundary(relPath);
  return (
    norm === ".agents/ticket-flow-state" ||
    norm.startsWith(".agents/ticket-flow-state/") ||
    norm === ".pi/subagents" ||
    norm.startsWith(".pi/subagents/")
  );
}

export function checkGitCleanForWorktree(cwd) {
  let stdout;
  try {
    stdout = execFileSync("git", ["status", "--porcelain", "-uall"], {
      cwd,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    const stderr =
      err && typeof err === "object" && "stderr" in err && typeof err.stderr === "string"
        ? err.stderr.trim()
        : err instanceof Error
          ? err.message
          : String(err);
    const notRepo = /not a git repository/i.test(stderr);
    return {
      isGitRepo: false,
      clean: false,
      dirtyFiles: [],
      reason: notRepo
        ? `Directory '${cwd}' is not a Git repository.`
        : `Failed to inspect Git status in '${cwd}': ${stderr}`,
    };
  }

  const dirtyFiles = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (rawLine.length < 4) continue;
    const payload = rawLine.slice(3);
    const renameParts = payload.split(" -> ");
    if (renameParts.length === 2) {
      const orig = unquoteGitPath(renameParts[0]);
      const dest = unquoteGitPath(renameParts[1]);
      if (isIgnoredRuntimePath(orig) && isIgnoredRuntimePath(dest)) continue;
      dirtyFiles.push(normalizeBoundary(dest));
    } else {
      const filePath = unquoteGitPath(payload);
      if (isIgnoredRuntimePath(filePath)) continue;
      dirtyFiles.push(normalizeBoundary(filePath));
    }
  }

  if (dirtyFiles.length === 0) {
    return { isGitRepo: true, clean: true, dirtyFiles: [] };
  }
  return {
    isGitRepo: true,
    clean: false,
    dirtyFiles,
    reason: `Working tree has ${dirtyFiles.length} dirty file(s).`,
  };
}
