#!/usr/bin/env node
// Zero-dependency MCP Stdio Server for agy-ticket-flow.
// Supports both standard newline-delimited JSON-RPC (MCP 2024-11-05 / 2025-03-26 stdio)
// and HTTP-header-framed (Content-Length / Content-Type) JSON-RPC messages.
// Supports mode split: "all" (legacy combined), "ro" (11 read-only tools), "ctl" (2 control tools).

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual } from "node:util";
import {
  applyArbiterResolutions,
  buildCrossExamBrief,
  buildResidualRiskMemo,
  detectP0Disputes,
  formatResidualRiskMarkdown,
  mergeAndDeduplicateFindings,
} from "../core/arbiter.mjs";
import { formatConfigSummary, getPackageRoot, resolveFlowConfig } from "../core/config.mjs";
import {
  getEffectiveGuardForSession,
  isValidSessionHandshake,
  loadGuardState,
  resolveGuardStatePath,
  saveGuardState,
  SESSION_TIGHTEN_ACTIONS,
  tightenGuardState,
  tightenSessionGuardState,
} from "../core/guard-policy.mjs";
import { normalizeTicketInput } from "../core/intake-adapters.mjs";
import {
  computeResumePlan,
  createInitialMissionState,
  formatMissionSummary,
  isValidMissionFlowState,
  loadLocalMissionState,
  resolveMissionStatePath,
  saveLocalMissionState,
} from "../core/mission-state.mjs";
import { checkGitCleanForWorktree, validatePlan } from "../core/plan-validator.mjs";
import { getGitDiff, grepRepoFiles, listRepoFiles } from "../core/repo-readonly.mjs";
import {
  buildInjectedSkillsBlock,
  buildMandatoryChecklistPreamble,
  matchSkillsForTicket,
  partitionSkillDelivery,
  scanSkillCatalog,
} from "../core/skill-index.mjs";
import { prepareBoundedWorkflowArgs } from "../core/workflow-args.mjs";

const SERVER_INFO = {
  name: "ticket-flow-engine",
  version: "0.2.0",
};

const PROTOCOL_VERSION = "2024-11-05";
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const MAX_HEADER_BYTES = 16 * 1024;

export const TOOL_DEFINITIONS_RO = [
  {
    name: "flow_resolve_config",
    description:
      "Resolves the 4-layer agy-ticket-flow configuration (package defaults < ~/.gemini/config/ticket-flow.json < <cwd>/.agents/ticket-flow.json < overrides) with Antigravity model tiers, preset-coupled effective HITL/approvalMode resolution (strict preset -> hitl='strict', hitlApprovalMode='cli-token'), and fail-closed trust/HITL-floor enforcement (zero LLM tokens).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Target workspace directory path." },
        trusted: {
          type: "boolean",
          description:
            "Whether project-local config/commands are trusted. Omit to automatically inherit operator 'trust --on' status (fail-closed false if untrusted); pass false to force untrusted; true fails closed unless operator trust --on is active.",
        },
        preset: { type: "string", enum: ["fast", "standard", "strict"] },
        hitl: { type: "string", enum: ["strict", "semi-auto", "auto"] },
        maxFixRounds: { type: "integer", minimum: 0, maximum: 10 },
      },
      required: ["cwd"],
    },
  },
  {
    name: "flow_normalize_ticket",
    description:
      "Normalizes raw ticket input (inline text, workspace-confined Markdown file path, or GitHub issue ref like gh:#123) into a schema-validated TicketEnvelope.",
    inputSchema: {
      type: "object",
      properties: {
        input: { type: "string", description: "Raw ticket text, relative .md file path, or GitHub issue ref." },
        cwd: { type: "string", description: "Target workspace directory path." },
      },
      required: ["input", "cwd"],
    },
  },
  {
    name: "flow_match_skills",
    description:
      "Deterministically scans plugin, user, workspace, and custom skillDirs; scores Top-K relevant skills by file_globs, tags, and roles; detects conflicts_with; and partitions native vs path-inject delivery (zero LLM tokens).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        trusted: { type: "boolean" },
        affectedFiles: { type: "array", items: { type: "string" } },
        riskHints: { type: "array", items: { type: "string" } },
        roles: { type: "array", items: { type: "string" } },
        maxPerRole: { type: "integer", minimum: 1, maximum: 8 },
        selectedSkills: { type: "array", items: { type: "string" } },
      },
      required: ["cwd"],
    },
  },
  {
    name: "flow_validate_plan",
    description:
      "Deterministically validates an ExecutionPlan against schemas/plan.schema.json, DAG acyclicity, disjoint parallel writeBoundaries, worktree/branch isolation, skill budgets/conflicts, and optional Git cleanliness. Returns topoLayers and canonical planDigest.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        trusted: { type: "boolean" },
        plan: { type: "object", description: "Candidate ExecutionPlan JSON object." },
        checkGitClean: { type: "boolean" },
        validateSkillsAgainstCatalog: { type: "boolean" },
      },
      required: ["cwd", "plan"],
    },
  },
  {
    name: "flow_arbiter_findings",
    description:
      "Deterministically filters evidence-backed Reviewer + RedTeam findings (dropping FUD/vague claims), deduplicates findings, detects P0 disputes, applies arbiter resolutions, builds a Fix Brief, and optionally emits a ResidualRiskDecisionMemo.",
    inputSchema: {
      type: "object",
      properties: {
        reviewerReport: { type: "object" },
        redteamReport: { type: "object" },
        workerDisputes: { type: "array", items: { type: "object" } },
        resolutions: { type: "array", items: { type: "object" } },
        ticket: { type: "object" },
        missionId: { type: "string" },
        stopReason: {
          type: "string",
          enum: ["max_fix_rounds", "usage_budget", "timeout", "unresolved_dispute", "gate_failed"],
        },
        roundsExecuted: { type: "integer", minimum: 0 },
        errorDetail: { type: "string" },
        verdictConflicts: { type: "array", items: { type: "object" } },
      },
    },
  },
  {
    name: "flow_prepare_args",
    description:
      "Sanitizes, validates, and deterministically trims workflow launch Args (3-stage trimmer preserving ticket constraints/nonGoals) to stay within the 15 KiB safe payload budget while stripping disallowed keys like preReviewCommands and hitlFloor.",
    inputSchema: {
      type: "object",
      properties: {
        args: { type: "object", description: "Raw candidate workflow Args object." },
        maxBytes: { type: "integer", minimum: 512, maximum: 16384 },
      },
      required: ["args"],
    },
  },
  {
    name: "flow_guard_status",
    description:
      "Read-only inspection of the canonical workspace-scoped runtime guardrail state read by hooks/guard.mjs (fail-closed if guard state is corrupted).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string", description: "Target workspace directory path." },
      },
      required: ["cwd"],
    },
  },
  {
    name: "flow_repo_files",
    description:
      "Read-only workspace file discovery for Scout, Planner, Reviewer, and RedTeam subagents. Safely lists repo-relative file paths with optional glob/subdir filter while skipping .git and node_modules.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        subdir: { type: "string" },
        glob: { type: "string" },
        maxFiles: { type: "integer", minimum: 1, maximum: 2000 },
        maxDepth: { type: "integer", minimum: 1, maximum: 16 },
      },
      required: ["cwd"],
    },
  },
  {
    name: "flow_repo_grep",
    description:
      "Read-only workspace search for Scout, Planner, Reviewer, and RedTeam subagents. Returns exact file:line evidence citations.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        query: { type: "string" },
        isRegex: { type: "boolean" },
        caseSensitive: { type: "boolean" },
        subdir: { type: "string" },
        glob: { type: "string" },
        maxMatches: { type: "integer", minimum: 1, maximum: 500 },
      },
      required: ["cwd", "query"],
    },
  },
  {
    name: "flow_git_diff",
    description:
      "Read-only Git diff inspection for Reviewer and RedTeam subagents. Supports uncommitted changes (default) or explicit commit ranges (e.g. main..HEAD).",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
        refRange: { type: "string", description: "Optional git ref range like 'main..HEAD'." },
        stagedOnly: { type: "boolean" },
        pathFilter: { type: "string" },
      },
      required: ["cwd"],
    },
  },
  {
    name: "flow_check_git_clean",
    description:
      "Checks whether the workspace is a clean Git repository suitable for isolated parallel branch/worktree execution.",
    inputSchema: {
      type: "object",
      properties: {
        cwd: { type: "string" },
      },
      required: ["cwd"],
    },
  },
];

export const TOOL_DEFINITIONS_CTL = [
  {
    name: "flow_mission_state",
    description:
      "Loads, initializes, updates, or computes a resume plan for a durable ticket-flow Mission stored in the unified external state root.",
    inputSchema: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["init", "load", "save", "resume_plan"] },
        cwd: { type: "string" },
        missionId: { type: "string" },
        ticketId: { type: "string" },
        preset: { type: "string", enum: ["fast", "standard", "strict"] },
        sizing: { type: "string", enum: ["S", "M", "L"] },
        ticketRef: { type: "string" },
        state: { type: "object" },
      },
      required: ["action", "cwd", "missionId"],
    },
  },
  {
    name: "flow_guard_control",
    description:
      "Strictly monotonic runtime guardrail control (status, tighten_read_only, tighten_hitl_floor, tighten_write_boundaries, revoke_plan_approval). Cannot weaken, reset, unlock, or self-grant plan approval; use local operator CLI scripts/ticket-flow-guard.mjs for privileged operations.",
    inputSchema: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "status",
            "tighten_read_only",
            "tighten_hitl_floor",
            "tighten_write_boundaries",
            "revoke_plan_approval",
          ],
        },
        cwd: { type: "string", description: "Target workspace directory path." },
        scope: {
          type: "string",
          enum: ["session", "workspace"],
          description: "Guard tightening scope ('session' requires PreToolUse session handshake; 'workspace' applies workspace-wide).",
        },
        workspaceRoot: { type: "string" },
        writeBoundaries: { type: "array", items: { type: "string" } },
        minimumHitl: { type: "string", enum: ["strict", "semi-auto", "auto"] },
      },
      required: ["action", "cwd"],
    },
  },
];

export const TOOL_DEFINITIONS = [...TOOL_DEFINITIONS_RO, ...TOOL_DEFINITIONS_CTL];

const RO_TOOL_NAMES = new Set(TOOL_DEFINITIONS_RO.map((t) => t.name));
const CTL_TOOL_NAMES = new Set(TOOL_DEFINITIONS_CTL.map((t) => t.name));

function getToolsForMode(mode = "all") {
  if (mode === "ro") return TOOL_DEFINITIONS_RO;
  if (mode === "ctl") return TOOL_DEFINITIONS_CTL;
  return TOOL_DEFINITIONS;
}

function isToolAllowedInMode(toolName, mode = "all") {
  if (mode === "ro") return RO_TOOL_NAMES.has(toolName);
  if (mode === "ctl") return CTL_TOOL_NAMES.has(toolName);
  return RO_TOOL_NAMES.has(toolName) || CTL_TOOL_NAMES.has(toolName);
}

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

const ALLOWED_MCP_SAVE_MUTABLE_FIELDS = new Set([
  "currentStage",
  "completedStages",
  "fixRound",
  "openFindingIds",
  "resolvedFindingIds",
  "nextReadyAction",
  "updatedAt",
]);

const ALLOWED_MCP_MUTABLE_STAGES = new Set(["intake", "scout"]);

const ALLOWED_MANUAL_CURRENT_STAGES = new Set(["intake", "scout", "plan", "blocked"]);

const MAX_MANUAL_FIX_ROUND = 10;

const PROTECTED_COMPLETED_STAGES = new Set([
  "plan",
  "plan_redteam",
  "implement",
  "integrate",
  "gate",
  "review_redteam",
  "arbiter",
  "fix",
  "deliver",
  "blocked",
]);

const FROZEN_MISSION_OBJECT_FIELDS = [
  "plan",
  "fastScope",
  "ticket",
  "patchManifest",
  "contextRef",
  "contextSummary",
  "planRef",
  "diffRef",
  "matchedSkillsByRole",
  "skillCatalogSummary",
  "affectedFiles",
  "pendingConflictFiles",
  "usedParallelBranches",
  "integratorRanAfterParallel",
  "arbiterExecuted",
  "requiredHitl",
  "requiredApprovalMode",
  "approvalMode",
];

const VALID_INIT_PRESETS = new Set(["fast", "standard", "strict"]);
const VALID_INIT_SIZINGS = new Set(["S", "M", "L"]);

function hasOwn(obj, key) {
  return obj !== null && typeof obj === "object" && Object.prototype.hasOwnProperty.call(obj, key);
}

function getOwn(obj, key) {
  return hasOwn(obj, key) ? obj[key] : undefined;
}

function assertNoForbiddenKeys(value, contextPath = "state", seen = new Set()) {
  if (value === null || typeof value !== "object") {
    return;
  }
  if (seen.has(value)) {
    return;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i += 1) {
      assertNoForbiddenKeys(value[i], `${contextPath}[${i}]`, seen);
    }
    for (const key of Object.getOwnPropertyNames(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(key)) {
        throw new Error(
          `flow_mission_state rejected forbidden key '${key}' at '${contextPath}' (fail-closed).`,
        );
      }
    }
    return;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_OBJECT_KEYS.has(key)) {
      throw new Error(
        `flow_mission_state rejected forbidden key '${key}' at '${contextPath}' (fail-closed).`,
      );
    }
    assertNoForbiddenKeys(value[key], `${contextPath}.${key}`, seen);
  }
}

function isPlainObject(value) {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function missionPathExists(statePath) {
  if (fs.existsSync(statePath)) return true;
  try {
    fs.lstatSync(statePath);
    return true;
  } catch {
    return false;
  }
}

function extractProtectedStages(stages) {
  const out = new Set();
  if (!Array.isArray(stages)) return out;
  for (const stage of stages) {
    if (
      typeof stage === "string" &&
      (PROTECTED_COMPLETED_STAGES.has(stage) || !ALLOWED_MCP_MUTABLE_STAGES.has(stage))
    ) {
      out.add(stage);
    }
  }
  return out;
}

function hasNonEmptyString(obj, key) {
  const val = getOwn(obj, key);
  return typeof val === "string" && val.trim().length > 0;
}

function hasNonEmptyArray(obj, key) {
  const val = getOwn(obj, key);
  return Array.isArray(val) && val.length > 0;
}

function hasNonEmptyObject(obj, key) {
  const val = getOwn(obj, key);
  return isPlainObject(val) && Object.keys(val).length > 0;
}

export function isWorkflowManagedMission(existing) {
  if (!isPlainObject(existing)) {
    return false;
  }

  for (const field of ["plan", "fastScope", "ticket"]) {
    const val = getOwn(existing, field);
    if (val !== undefined && val !== null) {
      return true;
    }
  }

  if (getOwn(existing, "awaitingPlanApproval") === true) return true;
  if (getOwn(existing, "planApproved") === true) return true;
  if (hasNonEmptyString(existing, "pendingPlanDigest")) return true;
  if (hasNonEmptyString(existing, "approvedPlanDigest")) return true;
  if (hasNonEmptyString(existing, "requiredHitl")) return true;
  if (hasNonEmptyString(existing, "requiredApprovalMode")) return true;
  if (hasNonEmptyString(existing, "approvalMode")) return true;

  for (const field of [
    "contextRef",
    "contextSummary",
    "planRef",
    "diffRef",
    "skillCatalogSummary",
  ]) {
    if (hasNonEmptyString(existing, field)) {
      return true;
    }
  }

  // Python workflows/_prelude.py always writes patchManifest (even as []);
  // also recognize non-empty workflow collections & role skill maps.
  if (hasOwn(existing, "patchManifest")) return true;
  if (hasNonEmptyArray(existing, "pendingConflictFiles")) return true;
  if (hasNonEmptyArray(existing, "affectedFiles")) return true;
  if (hasNonEmptyObject(existing, "matchedSkillsByRole")) return true;

  if (getOwn(existing, "usedParallelBranches") === true) return true;
  if (getOwn(existing, "integratorRanAfterParallel") === true) return true;
  if (getOwn(existing, "arbiterExecuted") === true) return true;

  if (extractProtectedStages(getOwn(existing, "completedStages")).size > 0) {
    return true;
  }

  const existingReceipts = getOwn(existing, "taskReceipts");
  if (isPlainObject(existingReceipts)) {
    for (const key of Object.keys(existingReceipts)) {
      if (!ALLOWED_MCP_MUTABLE_STAGES.has(key)) {
        return true;
      }
    }
  }

  return false;
}

function requireCwd(args, toolName) {
  if (typeof args?.cwd !== "string" || !args.cwd.trim() || args.cwd.includes("\0")) {
    throw new Error(`${toolName} requires an explicit non-empty 'cwd' string.`);
  }
  return path.resolve(args.cwd.trim());
}

export function assertTrustedWorkspace(cwd, requestedTrusted, callerName = "ticket-flow") {
  if (requestedTrusted === false) {
    return false;
  }
  if (requestedTrusted === undefined) {
    if (typeof cwd !== "string" || !cwd.trim() || cwd.includes("\0")) {
      return false;
    }
    const resolvedCwd = path.resolve(cwd.trim());
    const guardState = loadGuardState(resolveGuardStatePath(resolvedCwd));
    return guardState.trustedWorkspace === true;
  }
  if (requestedTrusted !== true) {
    return false;
  }
  const caller =
    typeof callerName === "string" && callerName.trim() ? callerName.trim() : "ticket-flow";
  if (typeof cwd !== "string" || !cwd.trim() || cwd.includes("\0")) {
    throw new Error(
      `${caller}: trusted=true requires a non-empty 'cwd' and explicit operator workspace trust via 'ticket-flow-guard.mjs trust --on --cwd <ws>' (fail-closed RT-05).`,
    );
  }
  const resolvedCwd = path.resolve(cwd.trim());
  const guardState = loadGuardState(resolveGuardStatePath(resolvedCwd));
  if (guardState.trustedWorkspace !== true) {
    throw new Error(
      `${caller}: trusted=true requires explicit operator workspace trust via 'ticket-flow-guard.mjs trust --on --cwd <ws>' (fail-closed RT-05).`,
    );
  }
  return true;
}

export async function dispatchToolCall(name, args = {}, options = {}) {
  const mode = options?.mode ?? "all";
  if (!isToolAllowedInMode(name, mode)) {
    throw new Error(`Tool '${String(name)}' is not permitted in MCP server mode '${mode}'.`);
  }

  const packageRoot = getPackageRoot();

  switch (name) {
    case "flow_resolve_config": {
      const cwd = requireCwd(args, "flow_resolve_config");
      const trusted = assertTrustedWorkspace(cwd, args.trusted, "flow_resolve_config");
      const overrides = {};
      if (args.preset !== undefined) overrides.preset = args.preset;
      if (args.hitl !== undefined) overrides.hitl = args.hitl;
      if (args.maxFixRounds !== undefined) overrides.maxFixRounds = args.maxFixRounds;
      const config = resolveFlowConfig(cwd, trusted, overrides, { packageRoot });
      return {
        config,
        summary: formatConfigSummary(config),
        guardCliPath: path.join(packageRoot, "scripts", "ticket-flow-guard.mjs"),
        workflowScripts: {
          fast: path.join(packageRoot, "workflows", "fast.py"),
          standard: path.join(packageRoot, "workflows", "standard.py"),
          strict: path.join(packageRoot, "workflows", "strict.py"),
        },
      };
    }

    case "flow_normalize_ticket": {
      const cwd = requireCwd(args, "flow_normalize_ticket");
      const ticket = await normalizeTicketInput(String(args.input ?? ""), cwd);
      return { ticket };
    }

    case "flow_match_skills": {
      const cwd = requireCwd(args, "flow_match_skills");
      const trusted = assertTrustedWorkspace(cwd, args.trusted, "flow_match_skills");
      const config = resolveFlowConfig(cwd, trusted, undefined, { packageRoot });
      const catalog = scanSkillCatalog(cwd, config, { packageRoot });
      const matchResult = matchSkillsForTicket(catalog, {
        affectedFiles: Array.isArray(args.affectedFiles) ? args.affectedFiles : undefined,
        riskHints: Array.isArray(args.riskHints) ? args.riskHints : undefined,
        roles: Array.isArray(args.roles) ? args.roles : undefined,
        maxPerRole:
          typeof args.maxPerRole === "number" && args.maxPerRole > 0
            ? Math.floor(args.maxPerRole)
            : config.skillPolicy.maxDynamicSkillsPerAgent,
      });

      const selectedNames = Array.isArray(args.selectedSkills)
        ? args.selectedSkills
        : matchResult.candidates.map((c) => c.name);
      const partition = partitionSkillDelivery(selectedNames, catalog);
      const enforceMandatoryRead = config.skillPolicy?.enforceMandatoryRead === true;
      const injectedBlockPreview = [
        buildInjectedSkillsBlock(partition),
        enforceMandatoryRead ? buildMandatoryChecklistPreamble(partition) : "",
      ]
        .filter(Boolean)
        .join("\n\n");

      return {
        matchResult,
        partition,
        enforceMandatoryRead,
        injectedBlockPreview,
        scannedDirs: catalog.scannedDirs,
        catalogWarnings: catalog.warnings,
      };
    }

    case "flow_validate_plan": {
      const cwd = requireCwd(args, "flow_validate_plan");
      const trusted = assertTrustedWorkspace(cwd, args.trusted, "flow_validate_plan");
      const config = resolveFlowConfig(cwd, trusted, undefined, { packageRoot });
      const catalog =
        args.validateSkillsAgainstCatalog === false
          ? null
          : scanSkillCatalog(cwd, config, { packageRoot });
      const validation = validatePlan(args.plan, catalog, config, { cwd });
      const gitWorktreeStatus = args.checkGitClean ? checkGitCleanForWorktree(cwd) : undefined;
      return {
        ...validation,
        ...(gitWorktreeStatus ? { gitWorktreeStatus } : {}),
      };
    }

    case "flow_arbiter_findings": {
      const reviewer = args.reviewerReport ?? null;
      const redteam = args.redteamReport ?? null;
      const merged = mergeAndDeduplicateFindings(reviewer, redteam);
      const disputes = detectP0Disputes(reviewer, redteam, args.workerDisputes);
      const crossExamBrief = disputes.length > 0 ? buildCrossExamBrief(disputes, 1) : "";
      const applied =
        Array.isArray(args.resolutions) && args.resolutions.length > 0
          ? applyArbiterResolutions(merged, args.resolutions)
          : null;

      const activeP0 = applied ? applied.p0 : merged.p0;
      const activeP1 = applied ? applied.p1 : merged.p1;
      const effectiveVerdictConflicts = Array.isArray(args.verdictConflicts)
        ? args.verdictConflicts
        : merged.verdictConflicts;
      const hasVerdictConflict = effectiveVerdictConflicts.length > 0 && activeP0.length === 0;

      let residualRiskMemo = null;
      let residualRiskMarkdown = "";
      if (args.stopReason && args.ticket) {
        residualRiskMemo = buildResidualRiskMemo({
          ticket: args.ticket,
          missionId: String(args.missionId ?? ""),
          stopReason: args.stopReason,
          roundsExecuted: Number(args.roundsExecuted ?? 0),
          unresolvedP0s: activeP0,
          unresolvedP1s: activeP1,
          errorDetail: args.errorDetail,
          verdictConflicts: effectiveVerdictConflicts,
        });
        residualRiskMarkdown = formatResidualRiskMarkdown(residualRiskMemo);
      }

      return {
        merged,
        disputes,
        crossExamBrief,
        applied,
        rejectedFindings: merged.rejectedFindings,
        verdictConflicts: merged.verdictConflicts,
        needsFix: activeP0.length > 0,
        needsHumanEscalation: Boolean(applied?.needsHumanEscalation) || hasVerdictConflict,
        residualRiskMemo,
        residualRiskMarkdown,
      };
    }

    case "flow_prepare_args": {
      if (!args || typeof args.args !== "object" || args.args === null || Array.isArray(args.args)) {
        throw new Error("flow_prepare_args requires a plain JSON object 'args'.");
      }
      return prepareBoundedWorkflowArgs(
        args.args,
        args.maxBytes !== undefined ? { maxBytes: args.maxBytes } : {},
      );
    }

    case "flow_guard_status": {
      const cwd = requireCwd(args, "flow_guard_status");
      const statePath = resolveGuardStatePath(cwd);
      const state = loadGuardState(statePath);
      return { statePath, state };
    }

    case "flow_mission_state": {
      const cwd = requireCwd(args, "flow_mission_state");
      const rawMissionId = getOwn(args, "missionId");
      if (typeof rawMissionId !== "string" || rawMissionId !== rawMissionId.trim()) {
        throw new Error(
          `Invalid missionId '${String(rawMissionId)}'; must be a trimmed string matching SAFE_MISSION_ID_RE (fail-closed).`,
        );
      }
      const missionId = rawMissionId;
      const action = getOwn(args, "action");
      const statePath = resolveMissionStatePath(cwd, missionId);

      if (action === "init" || action === "save") {
        const guardState = loadGuardState(resolveGuardStatePath(cwd));
        const effectiveGuard = getEffectiveGuardForSession(guardState, "");
        if (guardState.readOnly === true || effectiveGuard.readOnly === true) {
          throw new Error(
            `flow_mission_state(${action}) is forbidden while workspace or session readOnly mode is active (fail-closed).`,
          );
        }
      }

      if (action === "init") {
        assertNoForbiddenKeys(args, "arguments");
        if (missionPathExists(statePath) || loadLocalMissionState(statePath) !== null) {
          throw new Error(
            `Mission '${missionId}' already exists; flow_mission_state(action='init') cannot overwrite an existing mission (fail-closed).`,
          );
        }

        let preset = "standard";
        if (hasOwn(args, "preset") && args.preset !== undefined) {
          if (typeof args.preset !== "string" || !VALID_INIT_PRESETS.has(args.preset)) {
            throw new Error(
              `flow_mission_state(action='init') received invalid 'preset' (${JSON.stringify(args.preset)}); expected 'fast', 'standard', or 'strict' (fail-closed).`,
            );
          }
          preset = args.preset;
        }

        let sizing = "M";
        if (hasOwn(args, "sizing") && args.sizing !== undefined) {
          if (typeof args.sizing !== "string" || !VALID_INIT_SIZINGS.has(args.sizing)) {
            throw new Error(
              `flow_mission_state(action='init') received invalid 'sizing' (${JSON.stringify(args.sizing)}); expected 'S', 'M', or 'L' (fail-closed).`,
            );
          }
          sizing = args.sizing;
        }

        let ticketId = missionId;
        if (hasOwn(args, "ticketId") && args.ticketId !== undefined) {
          if (typeof args.ticketId !== "string" || !args.ticketId.trim() || args.ticketId.includes("\0")) {
            throw new Error(
              "flow_mission_state(action='init') received invalid 'ticketId'; expected a non-empty string (fail-closed).",
            );
          }
          ticketId = args.ticketId.trim();
        }

        let ticketRef = "inline";
        if (hasOwn(args, "ticketRef") && args.ticketRef !== undefined) {
          if (typeof args.ticketRef !== "string" || !args.ticketRef.trim() || args.ticketRef.includes("\0")) {
            throw new Error(
              "flow_mission_state(action='init') received invalid 'ticketRef'; expected a non-empty string (fail-closed).",
            );
          }
          ticketRef = args.ticketRef.trim();
        }

        const state = createInitialMissionState({
          missionId,
          ticketId,
          preset,
          sizing,
          ticketRef,
        });
        if (!isValidMissionFlowState(state)) {
          throw new Error(
            "flow_mission_state(action='init') produced an invalid MissionFlowState (fail-closed).",
          );
        }
        saveLocalMissionState(statePath, state);
        return { statePath, state, summary: formatMissionSummary(state) };
      }
      if (action === "load") {
        const state = loadLocalMissionState(statePath);
        return {
          statePath,
          found: Boolean(state),
          state,
          summary: state ? formatMissionSummary(state) : "",
        };
      }
      if (action === "save") {
        const incomingState = getOwn(args, "state");
        if (!isPlainObject(incomingState)) {
          throw new Error(
            "flow_mission_state(action='save') requires a valid MissionFlowState 'state' object.",
          );
        }
        assertNoForbiddenKeys(incomingState, "state");
        assertNoForbiddenKeys(args, "arguments");
        if (!isValidMissionFlowState(incomingState)) {
          throw new Error(
            "flow_mission_state(action='save') requires a valid MissionFlowState 'state' object.",
          );
        }
        const pathExists = missionPathExists(statePath);
        const existing = loadLocalMissionState(statePath);
        if (pathExists && existing === null) {
          throw new Error(
            `Mission '${missionId}' state file is corrupted or invalid; flow_mission_state(action='save') refuses to overwrite it (fail-closed).`,
          );
        }
        const incomingPlanApproved = getOwn(incomingState, "planApproved");
        const existingPlanApproved = getOwn(existing, "planApproved");
        const previouslyApproved = existingPlanApproved === true;
        if (incomingPlanApproved === true && !previouslyApproved) {
          throw new Error(
            "flow_mission_state(action='save') cannot set planApproved=true directly; plan approval must come from a verified operator guard grant (fail-closed).",
          );
        }
        const incomingApprovedDigest = getOwn(incomingState, "approvedPlanDigest");
        const existingApprovedDigest = getOwn(existing, "approvedPlanDigest");
        if (
          incomingPlanApproved === true &&
          previouslyApproved &&
          existingApprovedDigest &&
          incomingApprovedDigest !== existingApprovedDigest
        ) {
          throw new Error(
            "flow_mission_state(action='save') cannot alter approvedPlanDigest on an already-approved mission state (fail-closed).",
          );
        }
        if (!existing) {
          throw new Error(
            `Mission '${missionId}' does not exist; call flow_mission_state(action='init') first before saving updates (fail-closed).`,
          );
        }
        if (
          hasOwn(incomingState, "schemaVersion") !== hasOwn(existing, "schemaVersion") ||
          getOwn(incomingState, "schemaVersion") !== getOwn(existing, "schemaVersion")
        ) {
          throw new Error(
            `flow_mission_state(action='save') cannot modify or remove 'schemaVersion' on existing mission '${missionId}' (fail-closed).`,
          );
        }
        const hasIncomingMissionId = hasOwn(incomingState, "missionId");
        const incomingMissionId = getOwn(incomingState, "missionId");
        const hasExistingMissionId = hasOwn(existing, "missionId");
        const existingMissionId = getOwn(existing, "missionId");
        if (
          hasIncomingMissionId &&
          (typeof incomingMissionId !== "string" || incomingMissionId !== missionId)
        ) {
          throw new Error(
            `flow_mission_state(action='save') cannot save mismatched state.missionId '${String(incomingMissionId)}' into mission '${missionId}' (fail-closed).`,
          );
        }
        if (hasExistingMissionId !== hasIncomingMissionId || incomingMissionId !== existingMissionId) {
          throw new Error(
            `flow_mission_state(action='save') cannot modify or remove 'missionId' on existing mission '${missionId}' (fail-closed).`,
          );
        }
        if (
          hasOwn(incomingState, "preset") !== hasOwn(existing, "preset") ||
          getOwn(incomingState, "preset") !== getOwn(existing, "preset")
        ) {
          throw new Error(
            `flow_mission_state(action='save') cannot change mission preset from '${String(getOwn(existing, "preset"))}' to '${String(getOwn(incomingState, "preset"))}' (fail-closed).`,
          );
        }
        for (const identityField of ["ticketId", "ticketRef", "sizing"]) {
          if (
            hasOwn(incomingState, identityField) !== hasOwn(existing, identityField) ||
            getOwn(incomingState, identityField) !== getOwn(existing, identityField)
          ) {
            throw new Error(
              `flow_mission_state(action='save') cannot modify or remove '${identityField}' on existing mission '${missionId}' (fail-closed).`,
            );
          }
        }
        if (
          hasOwn(incomingState, "awaitingPlanApproval") !== hasOwn(existing, "awaitingPlanApproval") ||
          getOwn(incomingState, "awaitingPlanApproval") !== getOwn(existing, "awaitingPlanApproval")
        ) {
          throw new Error(
            "flow_mission_state(action='save') cannot modify 'awaitingPlanApproval' (fail-closed).",
          );
        }
        if (
          hasOwn(incomingState, "planApproved") !== hasOwn(existing, "planApproved") ||
          incomingPlanApproved !== existingPlanApproved
        ) {
          throw new Error(
            "flow_mission_state(action='save') cannot modify 'planApproved' (fail-closed).",
          );
        }
        if (
          hasOwn(incomingState, "pendingPlanDigest") !== hasOwn(existing, "pendingPlanDigest") ||
          getOwn(incomingState, "pendingPlanDigest") !== getOwn(existing, "pendingPlanDigest")
        ) {
          throw new Error(
            "flow_mission_state(action='save') cannot modify 'pendingPlanDigest' (fail-closed).",
          );
        }
        if (
          hasOwn(incomingState, "approvedPlanDigest") !== hasOwn(existing, "approvedPlanDigest") ||
          incomingApprovedDigest !== existingApprovedDigest
        ) {
          throw new Error(
            "flow_mission_state(action='save') cannot modify 'approvedPlanDigest' (fail-closed).",
          );
        }
        for (const field of FROZEN_MISSION_OBJECT_FIELDS) {
          const hasIncoming = hasOwn(incomingState, field);
          const hasExisting = hasOwn(existing, field);
          if (
            hasIncoming !== hasExisting ||
            !isDeepStrictEqual(getOwn(incomingState, field), getOwn(existing, field))
          ) {
            throw new Error(
              `flow_mission_state(action='save') cannot inject, modify, or remove protected field '${field}' (fail-closed).`,
            );
          }
        }
        const workflowManaged = isWorkflowManagedMission(existing);

        const existingStages = getOwn(existing, "completedStages");
        const incomingStages = getOwn(incomingState, "completedStages");
        if (workflowManaged) {
          if (
            hasOwn(incomingState, "completedStages") !== hasOwn(existing, "completedStages") ||
            !isDeepStrictEqual(incomingStages, existingStages)
          ) {
            throw new Error(
              "flow_mission_state(action='save') cannot modify 'completedStages' on a workflow-managed mission (fail-closed).",
            );
          }
        } else {
          const existingProtected = extractProtectedStages(existingStages);
          const incomingProtected = extractProtectedStages(incomingStages);
          const addedProtected = [...incomingProtected].filter((s) => !existingProtected.has(s));
          const removedProtected = [...existingProtected].filter((s) => !incomingProtected.has(s));
          if (addedProtected.length > 0 || removedProtected.length > 0) {
            const delta = [
              ...addedProtected.map((s) => `+${s}`),
              ...removedProtected.map((s) => `-${s}`),
            ].join(", ");
            throw new Error(
              `flow_mission_state(action='save') cannot forge or remove protected completedStages (${delta}) (fail-closed).`,
            );
          }
        }

        const existingCurrentStage = getOwn(existing, "currentStage");
        const incomingCurrentStage = getOwn(incomingState, "currentStage");
        if (workflowManaged) {
          if (
            hasOwn(incomingState, "currentStage") !== hasOwn(existing, "currentStage") ||
            incomingCurrentStage !== existingCurrentStage
          ) {
            throw new Error(
              "flow_mission_state(action='save') cannot modify 'currentStage' on a workflow-managed mission (fail-closed).",
            );
          }
        } else if (
          incomingCurrentStage !== existingCurrentStage &&
          !ALLOWED_MANUAL_CURRENT_STAGES.has(incomingCurrentStage)
        ) {
          throw new Error(
            `flow_mission_state(action='save') cannot set currentStage='${String(incomingCurrentStage)}' on a manual mission; allowed stages are [${[...ALLOWED_MANUAL_CURRENT_STAGES].join(", ")}] (fail-closed).`,
          );
        }

        const existingReceipts = getOwn(existing, "taskReceipts");
        const incomingReceipts = getOwn(incomingState, "taskReceipts");
        if (!isPlainObject(incomingReceipts)) {
          throw new Error(
            "flow_mission_state(action='save') requires 'taskReceipts' to be a plain object (fail-closed).",
          );
        }
        if (
          hasOwn(incomingState, "taskReceipts") !== hasOwn(existing, "taskReceipts") ||
          !isDeepStrictEqual(incomingReceipts, existingReceipts)
        ) {
          throw new Error(
            "flow_mission_state(action='save') cannot modify 'taskReceipts' (fail-closed).",
          );
        }

        const existingFixRound = getOwn(existing, "fixRound");
        const incomingFixRound = getOwn(incomingState, "fixRound");
        if (workflowManaged) {
          if (
            hasOwn(incomingState, "fixRound") !== hasOwn(existing, "fixRound") ||
            incomingFixRound !== existingFixRound
          ) {
            throw new Error(
              "flow_mission_state(action='save') cannot modify 'fixRound' on a workflow-managed mission (fail-closed).",
            );
          }
        } else {
          if (
            typeof incomingFixRound !== "number" ||
            !Number.isInteger(incomingFixRound) ||
            incomingFixRound < 0 ||
            incomingFixRound > MAX_MANUAL_FIX_ROUND
          ) {
            throw new Error(
              `flow_mission_state(action='save') received invalid 'fixRound' (${JSON.stringify(incomingFixRound)}); expected an integer between 0 and ${MAX_MANUAL_FIX_ROUND} (fail-closed).`,
            );
          }
          if (typeof existingFixRound === "number" && incomingFixRound < existingFixRound) {
            throw new Error(
              `flow_mission_state(action='save') cannot decrease 'fixRound' from ${existingFixRound} to ${incomingFixRound} (fail-closed).`,
            );
          }
        }
        const allKeys = new Set([
          ...Object.keys(existing),
          ...Object.keys(incomingState),
        ]);
        for (const key of allKeys) {
          if (ALLOWED_MCP_SAVE_MUTABLE_FIELDS.has(key)) {
            continue;
          }
          const hasExisting = hasOwn(existing, key);
          const hasIncoming = hasOwn(incomingState, key);
          if (
            hasExisting !== hasIncoming ||
            !isDeepStrictEqual(getOwn(incomingState, key), getOwn(existing, key))
          ) {
            const verb = !hasExisting ? "inject" : !hasIncoming ? "remove" : "modify";
            throw new Error(
              `flow_mission_state(action='save') cannot ${verb} non-mutable mission field '${key}'; only [${[...ALLOWED_MCP_SAVE_MUTABLE_FIELDS].join(", ")}] may be updated via MCP save (fail-closed).`,
            );
          }
        }
        saveLocalMissionState(statePath, incomingState);
        return { statePath, saved: true, summary: formatMissionSummary(incomingState) };
      }
      if (action === "resume_plan") {
        const state = loadLocalMissionState(statePath);
        if (!state) return { statePath, found: false, resumePlan: null };
        return { statePath, found: true, state, resumePlan: computeResumePlan(state) };
      }
      throw new Error(`Unsupported mission action '${String(action)}'.`);
    }

    case "flow_guard_control": {
      const cwd = requireCwd(args, "flow_guard_control");
      const scope = args.scope;
      if (scope !== undefined && scope !== "workspace" && scope !== "session") {
        throw new Error(
          `flow_guard_control received invalid scope '${String(scope)}'; expected 'session' or 'workspace' (fail-closed).`,
        );
      }
      const statePath = resolveGuardStatePath(cwd);
      const current = loadGuardState(statePath);
      if (args.action === "status") {
        return { statePath, state: current, effectiveScope: "workspace" };
      }

      const resolvedWorkspaceRoot =
        typeof args.workspaceRoot === "string" && args.workspaceRoot.trim()
          ? path.resolve(cwd, args.workspaceRoot.trim())
          : cwd;

      if (scope === "session" && SESSION_TIGHTEN_ACTIONS.has(args.action)) {
        if (isValidSessionHandshake(current, args.action)) {
          const sessionKey = current.pendingHookSession.sessionKey.trim();
          const cleared = { ...current, pendingHookSession: null };
          const next = tightenSessionGuardState(cleared, sessionKey, args.action, {
            cwd,
            workspaceRoot: resolvedWorkspaceRoot,
            writeBoundaries: args.writeBoundaries,
            minimumHitl: args.minimumHitl,
          });
          const saved = saveGuardState(statePath, next);
          return { statePath, state: saved, effectiveScope: "session", sessionKey };
        }

        // Fail-closed escalation to workspace-wide guard when hook handshake is missing/expired/mismatched
        const cleared = { ...current, pendingHookSession: null };
        const next = tightenGuardState(cleared, args.action, {
          cwd,
          workspaceRoot: resolvedWorkspaceRoot,
          writeBoundaries: args.writeBoundaries,
          minimumHitl: args.minimumHitl,
        });
        const saved = saveGuardState(statePath, next);
        return {
          statePath,
          state: saved,
          effectiveScope: "workspace",
          fallbackReason:
            "No valid PreToolUse session handshake found; escalated to workspace-wide guard (fail-closed).",
        };
      }

      const next = tightenGuardState(current, args.action, {
        cwd,
        workspaceRoot: resolvedWorkspaceRoot,
        writeBoundaries: args.writeBoundaries,
        minimumHitl: args.minimumHitl,
      });
      const saved = saveGuardState(statePath, next);
      return { statePath, state: saved, effectiveScope: "workspace" };
    }

    case "flow_repo_files": {
      const cwd = requireCwd(args, "flow_repo_files");
      return listRepoFiles(cwd, args);
    }

    case "flow_repo_grep": {
      const cwd = requireCwd(args, "flow_repo_grep");
      return grepRepoFiles(cwd, args);
    }

    case "flow_git_diff": {
      const cwd = requireCwd(args, "flow_git_diff");
      return getGitDiff(cwd, args);
    }

    case "flow_check_git_clean": {
      const cwd = requireCwd(args, "flow_check_git_clean");
      return checkGitCleanForWorktree(cwd);
    }

    default:
      throw new Error(`Unknown tool '${name}'.`);
  }
}

export async function handleJsonRpcMessage(message, options = {}) {
  const mode = options?.mode ?? "all";
  const serverName =
    options?.serverName ??
    (mode === "ro" ? "ticket-flow-ro" : mode === "ctl" ? "ticket-flow-ctl" : SERVER_INFO.name);

  if (!message || typeof message !== "object" || Array.isArray(message)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    };
  }

  const hasId = Object.prototype.hasOwnProperty.call(message, "id");
  const id = hasId ? message.id : undefined;
  const { method, params } = message;
  const isNotification = !hasId || id === undefined;

  try {
    if (method === "initialize") {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: {
            name: serverName,
            version: SERVER_INFO.version,
          },
        },
      };
    }

    if (method === "notifications/initialized" || method === "notifications/cancelled") {
      return null;
    }

    if (method === "ping") {
      return isNotification ? null : { jsonrpc: "2.0", id, result: {} };
    }

    if (method === "tools/list") {
      return {
        jsonrpc: "2.0",
        id,
        result: { tools: getToolsForMode(mode) },
      };
    }

    if (method === "tools/call") {
      const toolName = params?.name;
      const toolArgs = params?.arguments ?? {};
      try {
        if (!isToolAllowedInMode(toolName, mode)) {
          throw new Error(
            `Tool '${String(toolName)}' is not permitted in MCP server mode '${mode}'.`,
          );
        }
        const result = await dispatchToolCall(toolName, toolArgs, { mode });
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify(result, null, 2) }],
            isError: false,
          },
        };
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err);
        return {
          jsonrpc: "2.0",
          id,
          result: {
            content: [{ type: "text", text: JSON.stringify({ error: errMsg }) }],
            isError: true,
          },
        };
      }
    }

    if (isNotification) return null;
    return {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${String(method)}` },
    };
  } catch (err) {
    if (isNotification) return null;
    return {
      jsonrpc: "2.0",
      id,
      error: {
        code: -32603,
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

export function startStdioLoop({ mode = "all", serverName } = {}) {
  let buffer = Buffer.alloc(0);
  let framingMode = "ndjson"; // Auto-switches to "content-length" if HTTP-style headers arrive
  let skipRemainingBytes = 0;
  let skippingOversizedLine = false;

  function writeMessage(obj) {
    const json = JSON.stringify(obj);
    if (framingMode === "content-length") {
      const byteLen = Buffer.byteLength(json, "utf8");
      process.stdout.write(`Content-Length: ${byteLen}\r\n\r\n${json}`);
    } else {
      process.stdout.write(`${json}\n`);
    }
  }

  let processing = Promise.resolve();

  function enqueueError(code, message) {
    processing = processing.then(() => {
      writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code, message },
      });
    });
  }

  async function processIncoming(rawJson) {
    let parsed;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      writeMessage({
        jsonrpc: "2.0",
        id: null,
        error: { code: -32700, message: "Parse error" },
      });
      return;
    }
    const response = await handleJsonRpcMessage(parsed, { mode, serverName });
    if (response) writeMessage(response);
  }

  function drainBuffer() {
    while (buffer.length > 0) {
      if (skipRemainingBytes > 0) {
        const drop = Math.min(buffer.length, skipRemainingBytes);
        buffer = buffer.subarray(drop);
        skipRemainingBytes -= drop;
        continue;
      }

      if (skippingOversizedLine) {
        const nlIdx = buffer.indexOf(0x0a);
        if (nlIdx === -1) {
          buffer = Buffer.alloc(0);
          return;
        }
        buffer = buffer.subarray(nlIdx + 1);
        skippingOversizedLine = false;
        continue;
      }

      // Skip leading blank lines (CR/LF) between frames
      while (buffer.length > 0 && (buffer[0] === 0x0d || buffer[0] === 0x0a)) {
        buffer = buffer.subarray(1);
      }
      if (buffer.length === 0) return;

      // Detect ANY HTTP-style header block (e.g. Content-Type before Content-Length)
      const preview = buffer.subarray(0, Math.min(buffer.length, 256)).toString("utf8");
      const firstLineEnd = preview.search(/\r?\n/);
      const firstLine = firstLineEnd === -1 ? preview : preview.slice(0, firstLineEnd);

      const looksLikeHeader = /^[A-Za-z][A-Za-z0-9-]*:\s/.test(firstLine);
      const maybePartialHeader =
        firstLineEnd === -1 &&
        /^[A-Za-z][A-Za-z0-9-]*:?$/.test(firstLine) &&
        buffer.length < MAX_HEADER_BYTES;

      if (maybePartialHeader) {
        return;
      }

      if (looksLikeHeader) {
        framingMode = "content-length";
        const headerEnd = buffer.indexOf("\r\n\r\n");
        if (headerEnd === -1) {
          if (buffer.length > MAX_HEADER_BYTES) {
            buffer = Buffer.alloc(0);
            enqueueError(-32600, `Header block exceeds maximum allowed size (${MAX_HEADER_BYTES} bytes)`);
          }
          return;
        }
        if (headerEnd > MAX_HEADER_BYTES) {
          buffer = buffer.subarray(headerEnd + 4);
          enqueueError(-32600, `Header block exceeds maximum allowed size (${MAX_HEADER_BYTES} bytes)`);
          continue;
        }
        const headerText = buffer.subarray(0, headerEnd).toString("utf8");
        const lenMatch = headerText.match(/(?:^|\r\n)Content-Length:\s*(\d+)\s*(?:\r\n|$)/i);
        if (!lenMatch) {
          buffer = buffer.subarray(headerEnd + 4);
          enqueueError(-32600, "Invalid Request: missing Content-Length header");
          continue;
        }
        const contentLen = Number(lenMatch[1]);
        if (!Number.isSafeInteger(contentLen) || contentLen < 0 || contentLen > MAX_FRAME_BYTES) {
          buffer = buffer.subarray(headerEnd + 4);
          if (Number.isSafeInteger(contentLen) && contentLen > 0) {
            const drop = Math.min(buffer.length, contentLen);
            buffer = buffer.subarray(drop);
            skipRemainingBytes = contentLen - drop;
          }
          enqueueError(
            -32600,
            `Invalid Request: Content-Length ${lenMatch[1]} exceeds maximum frame size (${MAX_FRAME_BYTES} bytes)`,
          );
          continue;
        }
        const totalLen = headerEnd + 4 + contentLen;
        if (buffer.length < totalLen) return;
        const payload = buffer.subarray(headerEnd + 4, totalLen).toString("utf8");
        buffer = buffer.subarray(totalLen);
        processing = processing.then(() => processIncoming(payload));
        continue;
      }

      // Standard MCP stdio newline-delimited JSON
      const nlIdx = buffer.indexOf(0x0a);
      if (nlIdx === -1) {
        if (buffer.length > MAX_FRAME_BYTES) {
          buffer = Buffer.alloc(0);
          skippingOversizedLine = true;
          enqueueError(
            -32600,
            `Invalid Request: NDJSON frame exceeds maximum frame size (${MAX_FRAME_BYTES} bytes)`,
          );
        }
        return;
      }
      if (nlIdx > MAX_FRAME_BYTES) {
        buffer = buffer.subarray(nlIdx + 1);
        enqueueError(
          -32600,
          `Invalid Request: NDJSON frame exceeds maximum frame size (${MAX_FRAME_BYTES} bytes)`,
        );
        continue;
      }
      const line = buffer.subarray(0, nlIdx).toString("utf8").trim();
      buffer = buffer.subarray(nlIdx + 1);
      if (!line) continue;
      processing = processing.then(() => processIncoming(line));
    }
  }

  process.stdin.on("data", (chunk) => {
    const incoming = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (skipRemainingBytes > 0) {
      const drop = Math.min(incoming.length, skipRemainingBytes);
      skipRemainingBytes -= drop;
      if (drop < incoming.length) {
        buffer = Buffer.concat([buffer, incoming.subarray(drop)]);
        drainBuffer();
      }
      return;
    }
    if (skippingOversizedLine) {
      const nlIdx = incoming.indexOf(0x0a);
      if (nlIdx === -1) return;
      skippingOversizedLine = false;
      if (nlIdx + 1 < incoming.length) {
        buffer = Buffer.concat([buffer, incoming.subarray(nlIdx + 1)]);
        drainBuffer();
      }
      return;
    }
    buffer = Buffer.concat([buffer, incoming]);
    drainBuffer();
  });

  process.stdin.on("end", () => {
    if (skipRemainingBytes > 0 || skippingOversizedLine) {
      buffer = Buffer.alloc(0);
      return;
    }
    if (buffer.length > MAX_FRAME_BYTES) {
      buffer = Buffer.alloc(0);
      enqueueError(
        -32600,
        `Invalid Request: frame exceeds maximum frame size (${MAX_FRAME_BYTES} bytes)`,
      );
      return;
    }
    if (buffer.length > 0) {
      const tail = buffer.toString("utf8").trim();
      buffer = Buffer.alloc(0);
      if (tail) processing = processing.then(() => processIncoming(tail));
    }
  });
}

// Only start stdio transport when invoked directly as a CLI entrypoint
const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  startStdioLoop({ mode: "all" });
}
