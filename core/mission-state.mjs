import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import {
  computeWorkspaceHash,
  getTicketFlowStateRoot,
  isPathWithinDir,
  VALID_HITL_APPROVAL_MODES,
  VALID_HITL_MODES,
  VALID_PRESETS,
} from "./config.mjs";

export const MAX_MISSION_STATE_BYTES = 240 * 1024;
export const SAFE_MISSION_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const VALID_SIZINGS = new Set(["S", "M", "L"]);

export const STAGE_ORDER = [
  "intake",
  "scout",
  "plan",
  "plan_redteam",
  "implement",
  "integrate",
  "gate",
  "review_redteam",
  "arbiter",
  "fix",
  "deliver",
];

const VALID_STAGES = new Set([...STAGE_ORDER, "blocked"]);

export function isValidMissionId(missionId) {
  if (typeof missionId !== "string") return false;
  const trimmed = missionId.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || trimmed.includes("..")) return false;
  return SAFE_MISSION_ID_RE.test(trimmed);
}

/**
 * Resolves the unified durable mission state file path outside the project working tree
 * (`<stateRoot>/missions/<workspaceHash>/<missionId>.json`, identical to Python `_prelude.py`)
 * so the target repository stays spotless and JS/Python share one canonical store.
 */
export function resolveMissionStatePath(cwd, missionId, options = {}) {
  if (!isValidMissionId(missionId)) {
    throw new Error(`Invalid missionId '${String(missionId)}'. Must match ${SAFE_MISSION_ID_RE}.`);
  }
  const projectKey = computeWorkspaceHash(cwd);
  const missionsRoot = options.baseDir
    ? path.resolve(options.baseDir)
    : path.join(getTicketFlowStateRoot(options), "missions");
  const projectDir = path.join(missionsRoot, projectKey);
  const target = path.join(projectDir, `${missionId}.json`);
  if (!isPathWithinDir(target, projectDir)) {
    throw new Error(`Mission state path escapes store root for missionId '${missionId}'.`);
  }
  return target;
}

export function createInitialMissionState(input) {
  return {
    schemaVersion: 1,
    missionId: input.missionId ?? `m-${crypto.randomBytes(4).toString("hex")}`,
    ticketId: input.ticketId,
    preset: input.preset ?? "standard",
    sizing: input.sizing ?? "M",
    ticketRef: input.ticketRef ?? "inline",
    currentStage: "intake",
    completedStages: [],
    taskReceipts: {},
    fixRound: 0,
    openFindingIds: [],
    resolvedFindingIds: [],
    awaitingPlanApproval: false,
    planApproved: false,
    pendingPlanDigest: "",
    approvedPlanDigest: "",
    nextReadyAction: `Begin intake and scout for ticket ${input.ticketId}`,
    updatedAt: new Date().toISOString(),
  };
}

export function advanceMissionStage(state, completedStage, nextStage, nextReadyAction, refs = {}) {
  const completedSet = new Set(state.completedStages ?? []);
  completedSet.add(completedStage);

  const orderedCompleted = STAGE_ORDER.filter((stage) => completedSet.has(stage));
  for (const stage of completedSet) {
    if (!orderedCompleted.includes(stage)) orderedCompleted.push(stage);
  }

  const nextState = {
    ...state,
    currentStage: nextStage,
    completedStages: orderedCompleted,
    taskReceipts: { ...(state.taskReceipts ?? {}) },
    openFindingIds: [...(state.openFindingIds ?? [])],
    resolvedFindingIds: [...(state.resolvedFindingIds ?? [])],
    nextReadyAction,
    updatedAt: new Date().toISOString(),
  };

  if (refs.contextRef !== undefined) nextState.contextRef = refs.contextRef;
  if (refs.planRef !== undefined) nextState.planRef = refs.planRef;
  if (refs.diffRef !== undefined) nextState.diffRef = refs.diffRef;
  if (refs.pendingPlanDigest !== undefined) nextState.pendingPlanDigest = refs.pendingPlanDigest;
  if (refs.approvedPlanDigest !== undefined) nextState.approvedPlanDigest = refs.approvedPlanDigest;
  if (refs.awaitingPlanApproval !== undefined) nextState.awaitingPlanApproval = refs.awaitingPlanApproval;
  if (refs.planApproved !== undefined) nextState.planApproved = refs.planApproved;

  return nextState;
}

export function recordTaskReceipt(state, taskKey, receipt) {
  return {
    ...state,
    completedStages: [...(state.completedStages ?? [])],
    taskReceipts: {
      ...(state.taskReceipts ?? {}),
      [taskKey]: { ...receipt },
    },
    openFindingIds: [...(state.openFindingIds ?? [])],
    resolvedFindingIds: [...(state.resolvedFindingIds ?? [])],
    updatedAt: new Date().toISOString(),
  };
}

function resolveResumeStage(state, completedSet) {
  if (state.currentStage === "blocked") {
    if ((state.openFindingIds ?? []).length > 0) {
      return completedSet.has("review_redteam") ? "fix" : "review_redteam";
    }
    let lastCompletedIndex = -1;
    for (let i = 0; i < STAGE_ORDER.length; i += 1) {
      if (completedSet.has(STAGE_ORDER[i])) lastCompletedIndex = i;
    }
    return STAGE_ORDER[Math.min(lastCompletedIndex + 1, STAGE_ORDER.length - 1)];
  }

  if (!completedSet.has(state.currentStage)) return state.currentStage;
  const currentIdx = STAGE_ORDER.indexOf(state.currentStage);
  if (currentIdx >= 0) {
    for (let i = currentIdx + 1; i < STAGE_ORDER.length; i += 1) {
      if (!completedSet.has(STAGE_ORDER[i])) return STAGE_ORDER[i];
    }
  }
  return "deliver";
}

export function computeResumePlan(state) {
  const completedSet = new Set(state.completedStages ?? []);
  const skipStages = STAGE_ORDER.filter((stage) => completedSet.has(stage));
  const resumeStage = resolveResumeStage(state, completedSet);

  const reusableRefs = { ticketRef: state.ticketRef };
  if (state.contextRef) reusableRefs.contextRef = state.contextRef;
  if (state.planRef) reusableRefs.planRef = state.planRef;
  if (state.diffRef) reusableRefs.diffRef = state.diffRef;

  const completedTaskKeys = Object.entries(state.taskReceipts ?? {})
    .filter(([, receipt]) => receipt?.state === "completed")
    .map(([key]) => key)
    .sort();

  const isAlreadyDelivered = completedSet.has("deliver") && resumeStage === "deliver";
  const summary = isAlreadyDelivered
    ? `Ticket ${state.ticketId} already completed all stages through deliver.`
    : `Resume ${state.ticketId} at stage '${resumeStage}' (skipping ${skipStages.length > 0 ? skipStages.join(", ") : "none"}; completed tasks: ${completedTaskKeys.length}). Next: ${state.nextReadyAction}`;

  return {
    resumeStage,
    skipStages,
    reusableRefs,
    completedTaskKeys,
    pendingPlanDigest: state.pendingPlanDigest || "",
    awaitingPlanApproval: Boolean(state.awaitingPlanApproval),
    summary,
  };
}

export function validateMissionStateSize(state) {
  const bytes = Buffer.byteLength(JSON.stringify(state), "utf8");
  return { ok: bytes <= MAX_MISSION_STATE_BYTES, bytes, limit: MAX_MISSION_STATE_BYTES };
}

export function isValidMissionFlowState(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  if (value.schemaVersion !== 1) return false;
  if (typeof value.ticketId !== "string" || !value.ticketId.trim()) return false;
  if (typeof value.ticketRef !== "string" || !value.ticketRef.trim()) return false;
  if (value.preset !== undefined && (typeof value.preset !== "string" || !VALID_PRESETS.has(value.preset))) {
    return false;
  }
  if (value.sizing !== undefined && (typeof value.sizing !== "string" || !VALID_SIZINGS.has(value.sizing))) {
    return false;
  }
  if (typeof value.currentStage !== "string" || !VALID_STAGES.has(value.currentStage)) return false;
  if (
    !Array.isArray(value.completedStages) ||
    !value.completedStages.every((s) => typeof s === "string" && VALID_STAGES.has(s))
  ) {
    return false;
  }
  if (!value.taskReceipts || typeof value.taskReceipts !== "object" || Array.isArray(value.taskReceipts)) {
    return false;
  }
  if (typeof value.fixRound !== "number" || !Number.isFinite(value.fixRound) || value.fixRound < 0) {
    return false;
  }
  if (
    !Array.isArray(value.openFindingIds) ||
    !value.openFindingIds.every((id) => typeof id === "string")
  ) {
    return false;
  }
  if (
    !Array.isArray(value.resolvedFindingIds) ||
    !value.resolvedFindingIds.every((id) => typeof id === "string")
  ) {
    return false;
  }
  if (value.awaitingPlanApproval !== undefined && typeof value.awaitingPlanApproval !== "boolean") {
    return false;
  }
  if (value.planApproved !== undefined && typeof value.planApproved !== "boolean") {
    return false;
  }
  if (value.pendingPlanDigest !== undefined && typeof value.pendingPlanDigest !== "string") {
    return false;
  }
  if (value.approvedPlanDigest !== undefined && typeof value.approvedPlanDigest !== "string") {
    return false;
  }
  if (
    value.requiredHitl !== undefined &&
    (typeof value.requiredHitl !== "string" ||
      (value.requiredHitl !== "" && !VALID_HITL_MODES.has(value.requiredHitl)))
  ) {
    return false;
  }
  if (
    value.requiredApprovalMode !== undefined &&
    (typeof value.requiredApprovalMode !== "string" ||
      (value.requiredApprovalMode !== "" && !VALID_HITL_APPROVAL_MODES.has(value.requiredApprovalMode)))
  ) {
    return false;
  }
  if (
    value.approvalMode !== undefined &&
    (typeof value.approvalMode !== "string" ||
      (value.approvalMode !== "" && !VALID_HITL_APPROVAL_MODES.has(value.approvalMode)))
  ) {
    return false;
  }
  if (typeof value.nextReadyAction !== "string" || typeof value.updatedAt !== "string") return false;
  return true;
}

export function loadLocalMissionState(filePath, stateKey = "ticketFlow") {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    if (isValidMissionFlowState(parsed)) return parsed;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      Object.prototype.hasOwnProperty.call(parsed, stateKey) &&
      isValidMissionFlowState(parsed[stateKey])
    ) {
      return parsed[stateKey];
    }
    return null;
  } catch {
    return null;
  }
}

export function saveLocalMissionState(filePath, state) {
  const sizeCheck = validateMissionStateSize(state);
  if (!sizeCheck.ok) {
    throw new Error(
      `MissionFlowState exceeds size limit: ${sizeCheck.bytes} bytes > ${sizeCheck.limit} bytes`,
    );
  }
  const resolvedPath = path.resolve(filePath);
  const dir = path.dirname(resolvedPath);
  fs.mkdirSync(dir, { recursive: true });

  const tmpName = `.${path.basename(resolvedPath)}.${process.pid}.${crypto.randomBytes(6).toString("hex")}.tmp`;
  const tmpPath = path.join(dir, tmpName);
  const payload = `${JSON.stringify(state, null, 2)}\n`;

  try {
    fs.writeFileSync(tmpPath, payload, "utf8");
    fs.renameSync(tmpPath, resolvedPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup
    }
    throw err;
  }
}

export function formatMissionSummary(state) {
  const receipts = Object.entries(state.taskReceipts ?? {});
  const counts = { completed: 0, failed: 0, running: 0, skipped: 0 };
  for (const [, receipt] of receipts) {
    if (receipt?.state && Object.prototype.hasOwnProperty.call(counts, receipt.state)) {
      counts[receipt.state] += 1;
    }
  }
  const lines = [
    `Mission Summary: ${state.ticketId} (preset=${state.preset}, sizing=${state.sizing})`,
    `Stage: ${state.currentStage} | Completed: ${(state.completedStages ?? []).length > 0 ? state.completedStages.join(" -> ") : "none"}`,
    `Tasks: ${receipts.length} total (${counts.completed} completed, ${counts.running} running, ${counts.failed} failed, ${counts.skipped} skipped)`,
    `Findings: ${(state.openFindingIds ?? []).length} open, ${(state.resolvedFindingIds ?? []).length} resolved | Fix round: ${state.fixRound}`,
    `Next action: ${state.nextReadyAction}`,
    `Updated: ${state.updatedAt}`,
  ];
  return lines.join("\n");
}
