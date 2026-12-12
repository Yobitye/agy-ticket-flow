// Deterministic bounded workflow Args builder, sanitizer, validator, and 3-stage trimmer (RT-04).
// Zero external dependencies (pure ESM JS).

export const MAX_ARG_PAYLOAD_BYTES = 16 * 1024;
export const SAFE_ARG_PAYLOAD_BYTES = 15 * 1024;
export const MAX_ARG_STRING_LENGTH = 8192;
export const MAX_ARRAY_LENGTH = 64;
export const MAX_ALLOWED_FIX_ROUNDS = 10;
export const MAX_ARG_DEPTH = 8;
export const MAX_OBJECT_FIELDS = 24;

const WRITE_SCOPE_KEYS = [
  "writableFiles",
  "writeBoundaries",
  "forbiddenFiles",
  "deniedWriteBoundaries",
  "relatedFiles",
];

// Strict whitelist of permitted workflow Args keys.
// Intentionally OMITS `preReviewCommands` (RT-05) and `hitlFloor` (RT-01).
export const ALLOWED_WORKFLOW_ARG_KEYS = new Set([
  "cwd",
  "artifactDir",
  "trusted",
  "ticket",
  "slots",
  "maxFixRounds",
  "maxDynamicSkills",
  "gateTimeoutMs",
  "missionId",
  "skillCatalogSummary",
  "injectedSkillsBlock",
  "injectedSkillsByRole",
  "nativeSkillsByRole",
  "enableArbiter",
  "enablePlanRedteam",
  "enablePlanRedteamFor",
  "resumeFromState",
  "missionStateKey",
  "redteamMode",
  "sizing",
  "affectedFiles",
  ...WRITE_SCOPE_KEYS,
  "hitl",
  "planApproved",
  "approvedPlanDigest",
]);

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const VALID_SIZINGS = new Set(["S", "M", "L"]);
const VALID_HITL_MODES = new Set(["strict", "semi-auto", "auto"]);
const VALID_REDTEAM_MODES = new Set(["static", "static-plus-repro"]);
const HEX_DIGEST_RE = /^[0-9a-f]{1,128}$/i;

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

function getJsonByteLength(value) {
  const serialized = JSON.stringify(value);
  return serialized === undefined ? 0 : Buffer.byteLength(serialized, "utf8");
}

function stripNode(value, seen) {
  if (value === undefined) return undefined;
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  if (typeof value === "string") {
    return value.trim().length > 0 ? value : undefined;
  }
  if (typeof value !== "object") return undefined;

  if (seen.has(value)) return undefined;
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      const cleaned = [];
      for (let i = 0; i < value.length; i += 1) {
        const entry = stripNode(value[i], seen);
        if (entry !== undefined) cleaned.push(entry);
      }
      return cleaned;
    }

    if (!isPlainObject(value)) return undefined;

    const cleaned = {};
    for (const key of Object.keys(value)) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const entry = stripNode(value[key], seen);
      if (entry !== undefined) {
        defineSafeProperty(cleaned, key, entry);
      }
    }
    return cleaned;
  } finally {
    seen.delete(value);
  }
}

/**
 * Recursively strips `undefined` and empty/whitespace-only string properties/items,
 * blocks prototype-pollution keys (`__proto__`, `constructor`, `prototype`), and
 * preserves non-empty strings, numbers, booleans, `null`, arrays, and plain objects.
 */
export function stripUndefinedAndEmptyStrings(value) {
  return stripNode(value, new WeakSet());
}

function safeSliceEnd(text, end) {
  let clamped = Math.max(0, Math.min(end, text.length));
  if (clamped > 0 && clamped < text.length) {
    const code = text.charCodeAt(clamped - 1);
    if (code >= 0xd800 && code <= 0xdbff) {
      clamped -= 1;
    }
  }
  return clamped;
}

function truncateStringByJsonBytes(text, maxJsonBytes, maxChars, suffix) {
  const effectiveMaxChars = Math.max(1, Math.min(maxChars, MAX_ARG_STRING_LENGTH));
  if (getJsonByteLength(text) <= maxJsonBytes && text.length <= effectiveMaxChars) {
    return text;
  }

  const targetPrefixChars = effectiveMaxChars - suffix.length;
  if (targetPrefixChars <= 0 || getJsonByteLength(suffix) >= maxJsonBytes) {
    if (getJsonByteLength(suffix) <= maxJsonBytes && suffix.length <= effectiveMaxChars) {
      return suffix.trim() || "...";
    }
    const fallback = text
      .slice(0, safeSliceEnd(text, Math.min(text.length, effectiveMaxChars)))
      .trim();
    return fallback || ".";
  }

  let lo = 0;
  let hi = Math.min(text.length, targetPrefixChars);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const sliceEnd = safeSliceEnd(text, mid);
    const candidate = `${text.slice(0, sliceEnd).trimEnd()}${suffix}`;
    if (getJsonByteLength(candidate) <= maxJsonBytes && candidate.length <= effectiveMaxChars) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }

  const finalEnd = safeSliceEnd(text, lo);
  const prefix = text.slice(0, finalEnd).trimEnd();
  if (!prefix) return suffix.trim() || "...";
  return `${prefix}${suffix}`;
}

function truncateCatalogSummary(summary, maxJsonBytes) {
  if (getJsonByteLength(summary) <= maxJsonBytes && summary.length <= MAX_ARG_STRING_LENGTH) {
    return summary;
  }

  const lineSuffix = "\n... (truncated)";
  const inlineSuffix = " ... (truncated)";
  const lines = summary.split(/\r?\n/);
  const kept = [];

  for (const line of lines) {
    const next = kept.length === 0 ? line : `${kept.join("\n")}\n${line}`;
    const candidate = `${next}${lineSuffix}`;
    if (getJsonByteLength(candidate) <= maxJsonBytes && candidate.length <= MAX_ARG_STRING_LENGTH) {
      kept.push(line);
    } else {
      break;
    }
  }

  if (kept.length > 0) {
    return `${kept.join("\n")}${lineSuffix}`;
  }

  const firstNonEmpty = lines.find((line) => line.trim().length > 0) ?? summary;
  return truncateStringByJsonBytes(
    firstNonEmpty.trim(),
    maxJsonBytes,
    MAX_ARG_STRING_LENGTH,
    inlineSuffix,
  );
}

function sanitizeInjectedSkillsByRole(raw) {
  if (!raw || !isPlainObject(raw)) return undefined;
  const result = {};
  for (const role of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(role)) continue;
    const list = raw[role];
    if (!Array.isArray(list) || list.length === 0) continue;

    const cleanedList = [];
    for (const item of list) {
      if (!isPlainObject(item)) continue;
      const name = typeof item.name === "string" ? item.name.trim() : "";
      const filePath = typeof item.filePath === "string" ? item.filePath.trim() : "";
      if (!name || !filePath) continue;
      const rawDesc = typeof item.description === "string" ? item.description.trim() : "";
      const mode = item.mode === "mandatory" ? "mandatory" : "optional";
      const checkScripts = Array.isArray(item.checkScripts)
        ? item.checkScripts
            .filter((p) => typeof p === "string" && p.trim().length > 0)
            .map((p) => p.trim())
        : [];
      cleanedList.push({
        name,
        description: rawDesc || name,
        filePath,
        mode,
        checkScripts,
      });
    }

    if (cleanedList.length > 0) {
      defineSafeProperty(result, role, cleanedList);
    }
  }

  return Object.keys(result).length > 0 ? result : undefined;
}

function sanitizeNativeSkillsByRole(raw) {
  if (!raw || !isPlainObject(raw)) return undefined;
  const result = {};
  for (const role of Object.keys(raw)) {
    if (FORBIDDEN_KEYS.has(role)) continue;
    const list = raw[role];
    if (!Array.isArray(list)) continue;
    const cleaned = list
      .filter((entry) => typeof entry === "string" && entry.trim().length > 0)
      .map((entry) => entry.trim());
    if (cleaned.length > 0) {
      defineSafeProperty(result, role, cleaned);
    }
  }
  return Object.keys(result).length > 0 ? result : undefined;
}

function hasOversizedInjectedSkills(injected) {
  for (const list of Object.values(injected)) {
    if (!Array.isArray(list)) continue;
    if (list.length > MAX_ARRAY_LENGTH) return true;
    for (const item of list) {
      if (
        isPlainObject(item) &&
        typeof item.description === "string" &&
        item.description.length > MAX_ARG_STRING_LENGTH
      ) {
        return true;
      }
    }
  }
  return false;
}

function trimInjectedSkillDescriptions(
  injected,
  maxDescChars,
  maxDescJsonBytes,
  dropEmptyCheckScripts,
) {
  let changed = false;

  for (const role of Object.keys(injected)) {
    const rawList = injected[role];
    if (!Array.isArray(rawList)) continue;

    let workingList = rawList;
    if (workingList.length > MAX_ARRAY_LENGTH) {
      const mandatory = workingList.filter(
        (item) => isPlainObject(item) && item.mode === "mandatory",
      );
      const optional = workingList.filter(
        (item) => !isPlainObject(item) || item.mode !== "mandatory",
      );
      workingList = [...mandatory, ...optional].slice(0, MAX_ARRAY_LENGTH);
      defineSafeProperty(injected, role, workingList);
      changed = true;
    }

    for (const item of workingList) {
      if (!isPlainObject(item)) continue;
      if (typeof item.description === "string") {
        const normalized = item.description.replace(/\s+/g, " ").trim();
        const shortened = truncateStringByJsonBytes(
          normalized,
          maxDescJsonBytes,
          maxDescChars,
          "...",
        );
        if (shortened !== item.description) {
          item.description = shortened;
          changed = true;
        }
      }
      if (
        dropEmptyCheckScripts &&
        Array.isArray(item.checkScripts) &&
        item.checkScripts.length === 0
      ) {
        delete item.checkScripts;
        changed = true;
      }
    }
  }

  return changed;
}

function trimTicketStringArray(ticket, field, options) {
  const raw = ticket[field];
  if (!Array.isArray(raw)) return false;

  const original = raw;
  const limit = Math.min(options.maxItems, MAX_ARRAY_LENGTH);
  let changed = false;

  if (limit === 0) {
    if (original.length > 0) {
      if (options.dropWhenEmpty) {
        delete ticket[field];
      } else {
        ticket[field] = [];
      }
      return true;
    }
    return false;
  }

  const next = [];
  const willOmit = original.length > limit;
  const keepCount =
    willOmit && options.includeOmittedMarker && limit >= 2
      ? limit - 1
      : Math.min(original.length, limit);

  for (let i = 0; i < keepCount; i += 1) {
    const entry = original[i];
    if (typeof entry === "string") {
      const normalized = entry.replace(/\s+/g, " ").trim();
      const truncated = truncateStringByJsonBytes(
        normalized,
        options.maxItemJsonBytes,
        options.maxItemChars,
        "...",
      );
      if (truncated !== entry) changed = true;
      next.push(truncated);
    } else {
      next.push(entry);
    }
  }

  if (willOmit) {
    changed = true;
    if (options.includeOmittedMarker && limit >= 2) {
      const omittedCount = original.length - keepCount;
      next.push(`... (${omittedCount} more omitted)`);
    }
  }

  if (changed) {
    ticket[field] = next;
  }
  return changed;
}

function hasOversizedTicketFields(ticket) {
  for (const val of Object.values(ticket)) {
    if (typeof val === "string" && val.length > MAX_ARG_STRING_LENGTH) {
      return true;
    }
    if (Array.isArray(val)) {
      if (val.length > MAX_ARRAY_LENGTH) return true;
      for (const item of val) {
        if (typeof item === "string" && item.length > MAX_ARG_STRING_LENGTH) {
          return true;
        }
      }
    }
  }
  return false;
}

function recordTrim(state, action) {
  state.trimmed = true;
  if (!state.trimActions.includes(action)) {
    state.trimActions.push(action);
  }
  state.bytes = getJsonByteLength(state.args);
}

function arrayNeedsFieldLimitTrim(arr) {
  if (!Array.isArray(arr)) return false;
  if (arr.length > MAX_ARRAY_LENGTH) return true;
  return arr.some((item) => typeof item === "string" && item.length > MAX_ARG_STRING_LENGTH);
}

function trimStage1CatalogSummary(state) {
  const { args, budget } = state;
  if (
    typeof args.skillCatalogSummary !== "string" ||
    (state.bytes <= budget && args.skillCatalogSummary.length <= MAX_ARG_STRING_LENGTH)
  ) {
    return;
  }

  const currentJsonBytes = getJsonByteLength(args.skillCatalogSummary);
  const otherBytes = state.bytes - currentJsonBytes;
  const availableJsonBytes = budget - otherBytes;
  const targetJsonBytes =
    state.bytes > budget
      ? Math.max(512, Math.min(MAX_ARG_STRING_LENGTH, availableJsonBytes))
      : MAX_ARG_STRING_LENGTH;

  const nextSummary = truncateCatalogSummary(args.skillCatalogSummary, targetJsonBytes);
  if (nextSummary !== args.skillCatalogSummary) {
    args.skillCatalogSummary = nextSummary;
    recordTrim(state, "truncated skillCatalogSummary");
  }
}

function trimStage1InjectedSkillDescriptions(state) {
  const { args, budget } = state;
  if (
    !isPlainObject(args.injectedSkillsByRole) ||
    (state.bytes <= budget && !hasOversizedInjectedSkills(args.injectedSkillsByRole))
  ) {
    return;
  }

  if (trimInjectedSkillDescriptions(args.injectedSkillsByRole, 120, 144, false)) {
    recordTrim(state, "trimmed injectedSkillsByRole descriptions");
  }
  if (state.bytes > budget) {
    if (trimInjectedSkillDescriptions(args.injectedSkillsByRole, 48, 64, true)) {
      recordTrim(state, "trimmed injectedSkillsByRole descriptions");
    }
  }
}

function dropOptionalInjectedSkills(state) {
  const { args, budget } = state;
  if (state.bytes <= budget || !isPlainObject(args.injectedSkillsByRole)) {
    return;
  }

  let removedOptional = false;
  const injected = args.injectedSkillsByRole;
  for (const role of Object.keys(injected)) {
    const list = injected[role];
    if (!Array.isArray(list)) continue;
    const mandatoryOnly = list.filter(
      (item) => isPlainObject(item) && item.mode === "mandatory",
    );
    if (mandatoryOnly.length !== list.length) {
      removedOptional = true;
      if (mandatoryOnly.length > 0) {
        injected[role] = mandatoryOnly;
      } else {
        delete injected[role];
      }
    }
  }
  if (Object.keys(injected).length === 0) {
    delete args.injectedSkillsByRole;
  }
  if (removedOptional) {
    recordTrim(state, "dropped optional injected skills");
  }
}

function trimAffectedFilesStage2(state) {
  const { args, budget } = state;
  if (!Array.isArray(args.affectedFiles)) return;

  let files = args.affectedFiles;
  if (state.bytes > budget || files.length > MAX_ARRAY_LENGTH) {
    const cap = state.bytes > budget ? Math.min(16, files.length) : MAX_ARRAY_LENGTH;
    if (files.length > cap) {
      files = files.slice(0, cap);
      args.affectedFiles = files;
      recordTrim(state, "truncated affectedFiles");
    }
  }

  if (state.bytes > budget && files.length > 0) {
    delete args.affectedFiles;
    recordTrim(state, "dropped optional affectedFiles");
    return;
  }

  if (arrayNeedsFieldLimitTrim(files)) {
    args.affectedFiles = files.map((item) =>
      typeof item === "string" && item.length > MAX_ARG_STRING_LENGTH
        ? truncateStringByJsonBytes(item, MAX_ARG_STRING_LENGTH, MAX_ARG_STRING_LENGTH, "...")
        : item,
    );
    recordTrim(state, "truncated affectedFiles");
  }
}

function trimInjectedSkillsBlockStage2(state) {
  const { args, budget } = state;
  if (
    typeof args.injectedSkillsBlock !== "string" ||
    (state.bytes <= budget && args.injectedSkillsBlock.length <= MAX_ARG_STRING_LENGTH)
  ) {
    return;
  }

  const currentJsonBytes = getJsonByteLength(args.injectedSkillsBlock);
  const otherBytes = state.bytes - currentJsonBytes;
  const availableJsonBytes = budget - otherBytes;
  const targetJsonBytes =
    state.bytes > budget
      ? Math.max(512, Math.min(MAX_ARG_STRING_LENGTH, availableJsonBytes))
      : MAX_ARG_STRING_LENGTH;

  const nextBlock = truncateCatalogSummary(args.injectedSkillsBlock, targetJsonBytes);
  if (nextBlock !== args.injectedSkillsBlock) {
    args.injectedSkillsBlock = nextBlock;
    recordTrim(state, "truncated injectedSkillsBlock");
  }
}

function trimStage2ShedOptionalMetadata(state) {
  const { args, budget } = state;

  if (state.bytes > budget && "skillCatalogSummary" in args) {
    delete args.skillCatalogSummary;
    recordTrim(state, "dropped optional skillCatalogSummary");
  }

  dropOptionalInjectedSkills(state);
  trimAffectedFilesStage2(state);
  trimInjectedSkillsBlockStage2(state);
}

function trimTicketFieldIfNeeded(state, ticket, field, budgetOptions) {
  const overBudget = state.bytes > state.budget;
  if (!overBudget && !arrayNeedsFieldLimitTrim(ticket[field])) return;

  const options = overBudget
    ? budgetOptions
    : {
        maxItems: MAX_ARRAY_LENGTH,
        maxItemChars: MAX_ARG_STRING_LENGTH,
        maxItemJsonBytes: MAX_ARG_STRING_LENGTH,
        includeOmittedMarker: budgetOptions.includeOmittedMarker,
      };
  if (trimTicketStringArray(ticket, field, options)) {
    recordTrim(state, `truncated ticket.${field}`);
  }
}

function trimTicketGoalStage3(state, ticket) {
  const { budget } = state;
  if (
    typeof ticket.goal !== "string" ||
    (state.bytes <= budget && ticket.goal.length <= MAX_ARG_STRING_LENGTH)
  ) {
    return;
  }

  const currentGoalJsonBytes = getJsonByteLength(ticket.goal);
  const otherBytes = state.bytes - currentGoalJsonBytes;
  const availableGoalJsonBytes = budget - otherBytes;
  const targetGoalJsonBytes =
    state.bytes > budget
      ? Math.max(512, Math.min(MAX_ARG_STRING_LENGTH, availableGoalJsonBytes))
      : MAX_ARG_STRING_LENGTH;
  const nextGoal = truncateStringByJsonBytes(
    ticket.goal,
    targetGoalJsonBytes,
    MAX_ARG_STRING_LENGTH,
    " ... (truncated)",
  );
  if (nextGoal !== ticket.goal) {
    ticket.goal = nextGoal;
    recordTrim(state, "truncated ticket.goal");
  }
}

function trimTicketConstraintsAndNonGoalsLastResort(state, ticket) {
  const { budget } = state;

  // Preserve constraints and nonGoals longest: only trim after all optional
  // metadata, openQuestions, goal, acceptanceCriteria, and riskHints.
  trimTicketFieldIfNeeded(state, ticket, "nonGoals", {
    maxItems: 6,
    maxItemChars: 180,
    maxItemJsonBytes: 220,
    includeOmittedMarker: true,
  });
  trimTicketFieldIfNeeded(state, ticket, "constraints", {
    maxItems: 8,
    maxItemChars: 180,
    maxItemJsonBytes: 220,
    includeOmittedMarker: true,
  });

  if (state.bytes > budget) {
    trimTicketFieldIfNeeded(state, ticket, "nonGoals", {
      maxItems: 3,
      maxItemChars: 100,
      maxItemJsonBytes: 128,
      includeOmittedMarker: true,
    });
  }
  if (state.bytes > budget) {
    // NEVER drop constraints to 0 (minimum cap stays >= 3 items)
    trimTicketFieldIfNeeded(state, ticket, "constraints", {
      maxItems: 3,
      maxItemChars: 100,
      maxItemJsonBytes: 128,
      includeOmittedMarker: true,
    });
  }
  if (state.bytes > budget) {
    trimTicketFieldIfNeeded(state, ticket, "nonGoals", {
      maxItems: 0,
      maxItemChars: 80,
      maxItemJsonBytes: 100,
    });
  }
}

function trimTicketObjectStage3(state, ticket) {
  const { budget } = state;

  // 3a: openQuestions first
  trimTicketFieldIfNeeded(state, ticket, "openQuestions", {
    maxItems: 6,
    maxItemChars: 180,
    maxItemJsonBytes: 220,
    includeOmittedMarker: true,
  });
  if (state.bytes > budget) {
    trimTicketFieldIfNeeded(state, ticket, "openQuestions", {
      maxItems: 0,
      maxItemChars: 80,
      maxItemJsonBytes: 100,
    });
  }

  // 3b: goal
  trimTicketGoalStage3(state, ticket);

  // 3c: acceptanceCriteria
  trimTicketFieldIfNeeded(state, ticket, "acceptanceCriteria", {
    maxItems: MAX_ARRAY_LENGTH,
    maxItemChars: 240,
    maxItemJsonBytes: 280,
    includeOmittedMarker: true,
  });
  if (state.bytes > budget) {
    trimTicketFieldIfNeeded(state, ticket, "acceptanceCriteria", {
      maxItems: 8,
      maxItemChars: 140,
      maxItemJsonBytes: 180,
      includeOmittedMarker: true,
    });
  }

  // 3d: riskHints and tighter goal / acceptanceCriteria before touching constraints/nonGoals
  trimTicketFieldIfNeeded(state, ticket, "riskHints", {
    maxItems: 8,
    maxItemChars: 48,
    maxItemJsonBytes: 64,
  });
  if (state.bytes > budget && typeof ticket.goal === "string") {
    const nextGoal = truncateStringByJsonBytes(ticket.goal, 256, 220, " ... (truncated)");
    if (nextGoal !== ticket.goal) {
      ticket.goal = nextGoal;
      recordTrim(state, "truncated ticket.goal");
    }
  }
  if (state.bytes > budget) {
    trimTicketFieldIfNeeded(state, ticket, "acceptanceCriteria", {
      maxItems: 5,
      maxItemChars: 100,
      maxItemJsonBytes: 128,
      includeOmittedMarker: true,
    });
  }

  // 3e: Last resort for nonGoals & constraints (never dropping constraints to 0)
  trimTicketConstraintsAndNonGoalsLastResort(state, ticket);

  // Safety guard: never drop id/title/source; only clamp if > MAX_ARG_STRING_LENGTH
  if (typeof ticket.title === "string" && ticket.title.length > MAX_ARG_STRING_LENGTH) {
    ticket.title = truncateStringByJsonBytes(
      ticket.title,
      MAX_ARG_STRING_LENGTH,
      MAX_ARG_STRING_LENGTH,
      "...",
    );
    recordTrim(state, "truncated ticket.title");
  }
  if (
    isPlainObject(ticket.source) &&
    typeof ticket.source.ref === "string" &&
    ticket.source.ref.length > MAX_ARG_STRING_LENGTH
  ) {
    ticket.source.ref = truncateStringByJsonBytes(
      ticket.source.ref,
      MAX_ARG_STRING_LENGTH,
      MAX_ARG_STRING_LENGTH,
      "...",
    );
    recordTrim(state, "truncated ticket.source.ref");
  }
}

function trimStage3Ticket(state) {
  const { args, budget } = state;
  if (typeof args.ticket === "string") {
    if (state.bytes <= budget && args.ticket.length <= MAX_ARG_STRING_LENGTH) {
      return;
    }
    const currentJsonBytes = getJsonByteLength(args.ticket);
    const otherBytes = state.bytes - currentJsonBytes;
    const availableJsonBytes = budget - otherBytes;
    const targetJsonBytes =
      state.bytes > budget
        ? Math.max(256, Math.min(MAX_ARG_STRING_LENGTH, availableJsonBytes))
        : MAX_ARG_STRING_LENGTH;
    const nextTicket = truncateStringByJsonBytes(
      args.ticket,
      targetJsonBytes,
      MAX_ARG_STRING_LENGTH,
      " ... (truncated)",
    );
    if (nextTicket !== args.ticket) {
      args.ticket = nextTicket;
      recordTrim(state, "truncated ticket");
    }
    return;
  }

  if (
    isPlainObject(args.ticket) &&
    (state.bytes > budget || hasOversizedTicketFields(args.ticket))
  ) {
    trimTicketObjectStage3(state, args.ticket);
  }
}

function validateJsonSafeNode(value, depth, seen, pathLabel) {
  if (depth > MAX_ARG_DEPTH) {
    return `Workflow arg '${pathLabel}' exceeds maximum nesting depth (${MAX_ARG_DEPTH}).`;
  }
  if (value === null || typeof value === "boolean") return null;
  if (typeof value === "number") {
    return Number.isFinite(value)
      ? null
      : `Workflow arg '${pathLabel}' must be a finite JSON number.`;
  }
  if (typeof value === "string") {
    if (value.includes("\0")) {
      return `Workflow arg '${pathLabel}' contains a forbidden NUL byte.`;
    }
    if (value.trim().length === 0) {
      return `Workflow arg '${pathLabel}' must not be empty.`;
    }
    if (value.length > MAX_ARG_STRING_LENGTH) {
      return `Workflow arg '${pathLabel}' exceeds maximum string length (${MAX_ARG_STRING_LENGTH} chars).`;
    }
    return null;
  }
  if (typeof value !== "object") {
    return `Workflow arg '${pathLabel}' contains non-JSON-safe value of type '${typeof value}'.`;
  }
  if (seen.has(value)) {
    return `Workflow arg '${pathLabel}' contains a circular reference.`;
  }
  seen.add(value);

  try {
    if (Array.isArray(value)) {
      if (value.length > MAX_ARRAY_LENGTH) {
        return `Workflow arg '${pathLabel}' array exceeds maximum length (${MAX_ARRAY_LENGTH}).`;
      }
      for (let i = 0; i < value.length; i += 1) {
        const err = validateJsonSafeNode(value[i], depth + 1, seen, `${pathLabel}[${i}]`);
        if (err) return err;
      }
      return null;
    }

    if (!isPlainObject(value)) {
      return `Workflow arg '${pathLabel}' must be a plain JSON object.`;
    }

    const keys = Object.keys(value);
    if (keys.length > MAX_OBJECT_FIELDS) {
      return `Workflow arg '${pathLabel}' exceeds maximum object field count (${MAX_OBJECT_FIELDS}).`;
    }
    for (const k of keys) {
      if (FORBIDDEN_KEYS.has(k)) {
        return `Workflow arg '${pathLabel}' contains forbidden key '${k}'.`;
      }
      const err = validateJsonSafeNode(value[k], depth + 1, seen, `${pathLabel}.${k}`);
      if (err) return err;
    }
    return null;
  } finally {
    seen.delete(value);
  }
}

function validateWriteScope(rawArgs) {
  for (const key of WRITE_SCOPE_KEYS) {
    if (!Object.hasOwn(rawArgs, key)) continue;
    const paths = rawArgs[key];
    if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string" && p.trim())) {
      return `Workflow arg '${key}' must be an array of non-empty strings.`;
    }
  }
  return null;
}

function validateTypedArgFields(rawArgs) {
  if (rawArgs.ticket !== undefined) {
    if (typeof rawArgs.ticket !== "string" && !isPlainObject(rawArgs.ticket)) {
      return "Workflow arg 'ticket' must be a string or plain object.";
    }
  }
  if (rawArgs.maxFixRounds !== undefined) {
    if (
      typeof rawArgs.maxFixRounds !== "number" ||
      !Number.isInteger(rawArgs.maxFixRounds) ||
      rawArgs.maxFixRounds < 0 ||
      rawArgs.maxFixRounds > MAX_ALLOWED_FIX_ROUNDS
    ) {
      return `Workflow arg 'maxFixRounds' must be an integer between 0 and ${MAX_ALLOWED_FIX_ROUNDS}.`;
    }
  }
  if (rawArgs.maxDynamicSkills !== undefined) {
    if (
      typeof rawArgs.maxDynamicSkills !== "number" ||
      !Number.isInteger(rawArgs.maxDynamicSkills) ||
      rawArgs.maxDynamicSkills < 1 ||
      rawArgs.maxDynamicSkills > 32
    ) {
      return "Workflow arg 'maxDynamicSkills' must be an integer between 1 and 32.";
    }
  }
  if (rawArgs.gateTimeoutMs !== undefined) {
    if (
      typeof rawArgs.gateTimeoutMs !== "number" ||
      !Number.isFinite(rawArgs.gateTimeoutMs) ||
      rawArgs.gateTimeoutMs <= 0
    ) {
      return "Workflow arg 'gateTimeoutMs' must be a positive finite number.";
    }
  }
  for (const boolKey of [
    "trusted",
    "enableArbiter",
    "enablePlanRedteam",
    "resumeFromState",
    "planApproved",
  ]) {
    if (rawArgs[boolKey] !== undefined && typeof rawArgs[boolKey] !== "boolean") {
      return `Workflow arg '${boolKey}' must be a boolean.`;
    }
  }
  if (rawArgs.hitl !== undefined) {
    if (typeof rawArgs.hitl !== "string" || !VALID_HITL_MODES.has(rawArgs.hitl)) {
      return "Workflow arg 'hitl' must be one of 'strict', 'semi-auto', 'auto'.";
    }
  }
  if (rawArgs.approvedPlanDigest !== undefined) {
    if (typeof rawArgs.approvedPlanDigest !== "string" || !HEX_DIGEST_RE.test(rawArgs.approvedPlanDigest)) {
      return "Workflow arg 'approvedPlanDigest' must be a non-empty hex digest string.";
    }
  }
  if (rawArgs.sizing !== undefined) {
    if (typeof rawArgs.sizing !== "string" || !VALID_SIZINGS.has(rawArgs.sizing)) {
      return "Workflow arg 'sizing' must be one of 'S', 'M', 'L'.";
    }
  }
  if (rawArgs.redteamMode !== undefined) {
    if (typeof rawArgs.redteamMode !== "string" || !VALID_REDTEAM_MODES.has(rawArgs.redteamMode)) {
      return "Workflow arg 'redteamMode' must be 'static' or 'static-plus-repro'.";
    }
  }
  for (const strKey of [
    "cwd",
    "artifactDir",
    "skillCatalogSummary",
    "injectedSkillsBlock",
    "missionStateKey",
    "missionId",
  ]) {
    if (rawArgs[strKey] !== undefined && typeof rawArgs[strKey] !== "string") {
      return `Workflow arg '${strKey}' must be a string.`;
    }
  }
  const scopeError = validateWriteScope(rawArgs);
  if (scopeError) return scopeError;
  if (rawArgs.affectedFiles !== undefined) {
    if (
      !Array.isArray(rawArgs.affectedFiles) ||
      !rawArgs.affectedFiles.every((item) => typeof item === "string")
    ) {
      return "Workflow arg 'affectedFiles' must be an array of strings.";
    }
  }
  if (rawArgs.enablePlanRedteamFor !== undefined) {
    if (
      !Array.isArray(rawArgs.enablePlanRedteamFor) ||
      !rawArgs.enablePlanRedteamFor.every((item) => typeof item === "string" && VALID_SIZINGS.has(item))
    ) {
      return "Workflow arg 'enablePlanRedteamFor' must be an array of 'S', 'M', or 'L'.";
    }
  }
  for (const objKey of ["slots", "injectedSkillsByRole", "nativeSkillsByRole"]) {
    if (rawArgs[objKey] !== undefined && !isPlainObject(rawArgs[objKey])) {
      return `Workflow arg '${objKey}' must be a plain object.`;
    }
  }
  return null;
}

/**
 * Pure synchronous validator for workflow Args.
 * Returns an error string if invalid, or `null` if valid.
 */
export function validateWorkflowArgs(rawArgs) {
  if (!isPlainObject(rawArgs)) {
    return "Workflow args must be a plain JSON object.";
  }

  const ownKeys = Object.getOwnPropertyNames(rawArgs);
  if (ownKeys.length > MAX_OBJECT_FIELDS) {
    return `Workflow args exceeds maximum object field count (${MAX_OBJECT_FIELDS}).`;
  }

  for (const key of ownKeys) {
    if (FORBIDDEN_KEYS.has(key) || !ALLOWED_WORKFLOW_ARG_KEYS.has(key)) {
      return `Unknown or disallowed workflow arg key: '${key}'.`;
    }
  }

  const seen = new WeakSet();
  seen.add(rawArgs);
  for (const [key, value] of Object.entries(rawArgs)) {
    if (value === undefined) continue;
    const err = validateJsonSafeNode(value, 1, seen, key);
    if (err) return err;
  }

  const typeErr = validateTypedArgFields(rawArgs);
  if (typeErr) return typeErr;

  try {
    const bytes = getJsonByteLength(rawArgs);
    if (bytes > MAX_ARG_PAYLOAD_BYTES) {
      return `Workflow args payload exceeds ${MAX_ARG_PAYLOAD_BYTES} bytes (got ${bytes} bytes).`;
    }
  } catch {
    return "Workflow args could not be serialized to JSON.";
  }

  return null;
}

/**
 * Sanitizes, whitelists, validates, and deterministically trims workflow launch Args
 * (3-stage trimmer preserving `ticket.constraints` and `ticket.nonGoals` longest)
 * so the serialized UTF-8 JSON payload stays within `SAFE_ARG_PAYLOAD_BYTES` (15 KiB)
 * / `MAX_ARG_PAYLOAD_BYTES` (16 KiB) and strictly omits `preReviewCommands` & `hitlFloor`.
 */
export function prepareBoundedWorkflowArgs(rawArgs, options = {}) {
  const rawMax = options?.maxBytes ?? (isPlainObject(rawArgs) ? rawArgs.maxBytes : undefined);
  const requestedBudget =
    typeof rawMax === "number" && Number.isFinite(rawMax) && rawMax > 0
      ? Math.floor(rawMax)
      : SAFE_ARG_PAYLOAD_BYTES;
  const budgetBytes = Math.min(requestedBudget, MAX_ARG_PAYLOAD_BYTES);

  // Check scope before sanitizing. Silently dropping a malformed list can widen access.
  const inputError = isPlainObject(rawArgs) ? validateWriteScope(rawArgs) : "Workflow args must be a plain JSON object.";
  if (inputError) {
    return {
      args: {},
      byteLength: 2,
      budgetBytes,
      trimmed: false,
      trimActions: [],
      validationError: inputError,
    };
  }

  const rawCandidate = {};
  for (const key of Object.keys(rawArgs)) {
    if (FORBIDDEN_KEYS.has(key) || !ALLOWED_WORKFLOW_ARG_KEYS.has(key)) continue;
    const value = rawArgs[key];
    if (value === undefined || value === null) continue;

    if (key === "nativeSkillsByRole") {
      const sanitized = sanitizeNativeSkillsByRole(value);
      if (sanitized) defineSafeProperty(rawCandidate, key, sanitized);
    } else if (key === "injectedSkillsByRole") {
      const sanitized = sanitizeInjectedSkillsByRole(value);
      if (sanitized) defineSafeProperty(rawCandidate, key, sanitized);
    } else if (key === "approvedPlanDigest") {
      if (typeof value === "string") {
        const trimmedDigest = value.trim();
        if (trimmedDigest.length > 0) {
          defineSafeProperty(rawCandidate, key, trimmedDigest);
        }
      } else {
        defineSafeProperty(rawCandidate, key, value);
      }
    } else {
      defineSafeProperty(rawCandidate, key, value);
    }
  }

  const cleaned = stripUndefinedAndEmptyStrings(rawCandidate);
  const args = isPlainObject(cleaned) ? cleaned : {};

  const state = {
    args,
    budget: budgetBytes,
    bytes: getJsonByteLength(args),
    trimmed: false,
    trimActions: [],
  };

  // Stage 1: trim optional catalog summary & injected skill descriptions
  trimStage1CatalogSummary(state);
  trimStage1InjectedSkillDescriptions(state);
  // Stage 2: shed optional metadata (catalog summary, optional injected skills, affectedFiles)
  trimStage2ShedOptionalMetadata(state);
  // Stage 3: trim ticket fields preserving constraints & nonGoals longest
  trimStage3Ticket(state);

  const byteLength = getJsonByteLength(state.args);
  let validationError = validateWorkflowArgs(state.args);
  if (!validationError && byteLength > budgetBytes) {
    validationError = `Workflow args payload exceeds budget (${budgetBytes} bytes, got ${byteLength} bytes) even after trimming optional fields.`;
  }

  return {
    args: state.args,
    byteLength,
    budgetBytes,
    trimmed: state.trimmed,
    trimActions: state.trimActions,
    validationError,
  };
}
