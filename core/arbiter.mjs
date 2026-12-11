const MAX_CROSS_EXAM_CLAIMS = 5;
const MIN_EVIDENCE_LENGTH = 10;

const SEVERITY_RANK = { P0: 3, P1: 2, P2: 1 };

const VAGUE_LOCATIONS = new Set([
  "unknown",
  "n/a",
  "na",
  "none",
  "null",
  "tbd",
  "todo",
  "various",
  "various files",
  "multiple",
  "multiple files",
  "general",
  "global",
  "everywhere",
  "anywhere",
  "somewhere",
  "codebase",
  "project",
  "repo",
  "repository",
  "all files",
  "several files",
  "entire repo",
  "whole codebase",
]);

const PURE_PLACEHOLDER_EVIDENCE_RE =
  /^(?:n\/a|na|none|null|tbd|todo|unknown|no evidence|see above|same as above|looks? (?:bad|wrong|risky|suspicious|buggy)|seems? (?:bad|wrong|risky|suspicious|off|buggy)|might (?:fail|break|be wrong|have issues?)|could (?:fail|break|be better|have issues?)|probably (?:buggy|broken|wrong)|needs? (?:fix|fixing|cleanup|refactor|refactoring|improvement)|not sure)\.?$/i;

const SPECULATIVE_HEDGING_RE =
  /\b(?:maybe|might|could|possibly|probably|seems?|appears?|suspect|guess|feel|opinion|potentially|perhaps)\b/i;

const CONCRETE_PROOF_ANCHOR_RE =
  /(?:[A-Za-z0-9_/-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|sql|json|yaml|yml|md|sh|css|html)\b|:\d+\b|\bline\s+\d+\b|`[^`]+`|\b[a-z]+[A-Z][A-Za-z0-9]*\b|\b[a-z]+_[a-z0-9_]+\b|[A-Za-z0-9_]+\([^)]*\)|\b(?:SQL|HTTP|JWT|RBAC|TOCTOU|XSS|CSRF|SSRF|NULL|NaN|EOF|EXIT|401|403|404|409|500)\b|\b(?:function|method|handler|endpoint|query|transaction|lock|mutex|race|bypass|skips?|missing|returns?|throws?|writes?|reads?|updates?|deletes?|mutates?|executes?|parses?|validates?|checks?|overflow|injection|unbounded|concurrent|parallel|worktree|status|exit code|stack trace|assertion|test)\b)/;

const TITLE_STOPWORDS = new Set([
  "a", "an", "the", "in", "on", "at", "of", "to", "for", "with", "without", "by",
  "from", "and", "or", "is", "are", "be", "can", "when", "during", "into", "via",
  "using", "does", "not",
]);

function isVagueLocation(location) {
  const trimmed = String(location ?? "").trim();
  if (trimmed.length < 3) return true;
  const normalized = trimmed.toLowerCase().replace(/\s+/g, " ");
  if (VAGUE_LOCATIONS.has(normalized)) return true;
  if (/^[?.!*~-]+$/.test(trimmed)) return true;
  return false;
}

function validateEvidence(evidence) {
  const trimmed = String(evidence ?? "").trim();
  if (trimmed.length < MIN_EVIDENCE_LENGTH) {
    return `Evidence is too short (${trimmed.length} chars; minimum is ${MIN_EVIDENCE_LENGTH})`;
  }
  if (PURE_PLACEHOLDER_EVIDENCE_RE.test(trimmed)) {
    return "Evidence is placeholder or non-specific text lacking concrete proof";
  }
  if (SPECULATIVE_HEDGING_RE.test(trimmed) && !CONCRETE_PROOF_ANCHOR_RE.test(trimmed)) {
    return "Evidence is speculative without citing concrete code, behavior, path, or reproduction";
  }
  return null;
}

export function filterEvidenceBackedFindings(report) {
  const accepted = [];
  const rejected = [];
  const findings = Array.isArray(report?.findings) ? report.findings : [];

  for (const finding of findings) {
    if (!finding || typeof finding !== "object") continue;
    if (!finding.title || !String(finding.title).trim()) {
      rejected.push({ finding, reason: "Finding title is empty" });
      continue;
    }
    if (!finding.location || isVagueLocation(finding.location)) {
      rejected.push({
        finding,
        reason: `Location '${String(finding.location ?? "")}' is empty or too vague`,
      });
      continue;
    }
    const evidenceError = validateEvidence(finding.evidence ?? "");
    if (evidenceError) {
      rejected.push({ finding, reason: evidenceError });
      continue;
    }
    accepted.push(finding);
  }

  return { accepted, rejected };
}

function normalizeLocationPath(raw) {
  let cleaned = String(raw ?? "").trim().toLowerCase().replace(/\\/g, "/");
  while (cleaned.startsWith("./")) cleaned = cleaned.slice(2);
  let line;
  const lineMatch = cleaned.match(/(?::(\d+)(?:-\d+)?|#l(\d+)(?:-l?\d+)?)$/i);
  if (lineMatch) {
    const parsedLine = Number(lineMatch[1] ?? lineMatch[2]);
    if (Number.isFinite(parsedLine)) line = parsedLine;
    cleaned = cleaned.slice(0, lineMatch.index);
  }
  return { fileKey: cleaned.replace(/\/+/g, "/"), line };
}

function tokenizeTitle(title) {
  const tokens = String(title ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 2 && !TITLE_STOPWORDS.has(token));
  return new Set(tokens);
}

function computeTitleOverlap(aTitle, bTitle) {
  const aTokens = tokenizeTitle(aTitle);
  const bTokens = tokenizeTitle(bTitle);
  if (aTokens.size === 0 || bTokens.size === 0) {
    return String(aTitle).trim().toLowerCase() === String(bTitle).trim().toLowerCase() ? 1 : 0;
  }
  let shared = 0;
  for (const token of aTokens) {
    if (bTokens.has(token)) shared += 1;
  }
  const minSize = Math.min(aTokens.size, bTokens.size);
  return minSize === 0 ? 0 : shared / minSize;
}

function areFindingsDuplicate(a, b) {
  const locA = normalizeLocationPath(a.location);
  const locB = normalizeLocationPath(b.location);
  if (locA.fileKey !== locB.fileKey) return false;

  const overlap = computeTitleOverlap(a.title, b.title);
  if (overlap >= 0.65) return true;
  if (a.category === b.category && overlap >= 0.4) {
    if (locA.line !== undefined && locB.line !== undefined) {
      return Math.abs(locA.line - locB.line) <= 15 || overlap >= 0.5;
    }
    return true;
  }
  return false;
}

function selectPreferredFinding(existing, candidate) {
  const existingRank = SEVERITY_RANK[existing.severity] ?? 0;
  const candidateRank = SEVERITY_RANK[candidate.severity] ?? 0;
  if (candidateRank > existingRank) return candidate;
  if (candidateRank < existingRank) return existing;
  return String(candidate.evidence ?? "").trim().length > String(existing.evidence ?? "").trim().length
    ? candidate
    : existing;
}

function renderFixBriefMarkdown(p0, p1, p2, rejectedCount, notes) {
  const lines = ["# Fix Brief"];
  if (rejectedCount > 0) {
    lines.push(
      `> Filtered out ${rejectedCount} unsubstantiated finding(s) lacking concrete location or evidence.`,
    );
  }
  if (Array.isArray(notes) && notes.length > 0) {
    for (const note of notes) lines.push(`> ${note}`);
  }

  const renderGroup = (heading, items) => {
    lines.push("", `## ${heading} (${items.length})`);
    if (items.length === 0) {
      lines.push("- None");
      return;
    }
    for (const item of items) {
      lines.push(
        `- **[${item.id}] (${item.source} / ${item.category}) ${item.title}**`,
        `  - Location: \`${item.location}\``,
        `  - Evidence: ${item.evidence}`,
        `  - Repro / Attack Path: ${item.attackPathOrRepro}`,
        `  - Minimal Fix: ${item.minimalFix}`,
        `  - Verification: ${item.verification}`,
      );
    }
  };

  renderGroup("P0 — Blocking", p0);
  renderGroup("P1 — Should Fix", p1);
  renderGroup("P2 — Notes", p2);
  return lines.join("\n");
}

export function mergeAndDeduplicateFindings(reviewer, redteam) {
  let rejectedCount = 0;
  const incoming = [];

  for (const report of [reviewer, redteam]) {
    if (!report) continue;
    const filtered = filterEvidenceBackedFindings(report);
    rejectedCount += filtered.rejected.length;
    for (const finding of filtered.accepted) {
      incoming.push({ ...finding, source: report.source });
    }
  }

  const deduped = [];
  for (const candidate of incoming) {
    const matchIndex = deduped.findIndex((existing) => areFindingsDuplicate(existing, candidate));
    if (matchIndex === -1) {
      deduped.push(candidate);
    } else {
      deduped[matchIndex] = selectPreferredFinding(deduped[matchIndex], candidate);
    }
  }

  const p0 = deduped.filter((f) => f.severity === "P0");
  const p1 = deduped.filter((f) => f.severity === "P1");
  const p2 = deduped.filter((f) => f.severity === "P2");

  return {
    p0,
    p1,
    p2,
    rejectedCount,
    fixBriefMarkdown: renderFixBriefMarkdown(p0, p1, p2, rejectedCount),
  };
}

export function detectP0Disputes(reviewer, redteam, workerDisputes = []) {
  const reviewerAccepted = reviewer
    ? filterEvidenceBackedFindings(reviewer).accepted.map((f) => ({ ...f, source: reviewer.source }))
    : [];
  const redteamAccepted = redteam
    ? filterEvidenceBackedFindings(redteam).accepted.map((f) => ({ ...f, source: redteam.source }))
    : [];

  const allP0s = [
    ...reviewerAccepted.filter((f) => f.severity === "P0"),
    ...redteamAccepted.filter((f) => f.severity === "P0"),
  ];

  const disputesById = new Map();
  const workerMap = new Map();
  for (const item of workerDisputes ?? []) {
    const id = String(item?.findingId ?? "").trim();
    const counter = String(item?.counterPosition ?? "").trim();
    if (id && counter) workerMap.set(id, counter);
  }

  for (const finding of allP0s) {
    const counterPosition = workerMap.get(finding.id);
    if (counterPosition) {
      disputesById.set(finding.id, {
        findingId: finding.id,
        claimSource: finding.source,
        severity: finding.severity,
        title: finding.title,
        location: finding.location,
        claimEvidence: finding.evidence,
        counterPosition,
      });
    }
  }

  const reviewerP0Count = reviewerAccepted.filter((f) => f.severity === "P0").length;
  const reviewerContradictsRedteam =
    reviewer !== null &&
    (reviewer.verdict === "OK" || reviewer.verdict === "OK_WITH_NOTES") &&
    reviewerP0Count === 0;

  if (reviewerContradictsRedteam) {
    const reviewerNote = `Reviewer returned verdict '${reviewer.verdict}' with 0 P0 findings, contradicting RedTeam P0 block.`;
    for (const finding of redteamAccepted.filter((f) => f.severity === "P0")) {
      const existing = disputesById.get(finding.id);
      if (existing) {
        existing.counterPosition = `${existing.counterPosition} | ${reviewerNote}`;
      } else {
        disputesById.set(finding.id, {
          findingId: finding.id,
          claimSource: "redteam",
          severity: finding.severity,
          title: finding.title,
          location: finding.location,
          claimEvidence: finding.evidence,
          counterPosition: reviewerNote,
        });
      }
    }
  }

  return [...disputesById.values()];
}

export function buildCrossExamBrief(disputes, round = 1) {
  const effectiveRound = Math.max(1, Math.floor(round));
  const capped = disputes.slice(0, MAX_CROSS_EXAM_CLAIMS);
  const omittedCount = Math.max(0, disputes.length - capped.length);

  const lines = [
    `# P0 Cross-Examination Brief (Round ${effectiveRound}/1)`,
    "",
    "## Protocol Constraints",
    "- Strictly bounded to **1 round** maximum. No follow-up debate rounds are permitted.",
    "- **Evidence-only response required**: cite exact file paths, line numbers, code paths, or reproducible test/command output.",
    "- Unsupported assertions or rhetoric will be discarded.",
    "- For each claim ID, emit an ArbiterResolution with `ruling` (`upheld` | `dismissed` | `escalate_human`) and concrete `rationale`.",
  ];

  if (effectiveRound > 1) {
    lines.push(
      "- **ROUND LIMIT EXCEEDED**: Round > 1 requested; do not debate further — escalate unresolved P0s to human decision memo.",
    );
  }

  lines.push("", `## Curated Claims (${capped.length} of ${disputes.length}, max ${MAX_CROSS_EXAM_CLAIMS})`);
  if (capped.length === 0) {
    lines.push("- No P0 disputes require cross-examination.");
    return lines.join("\n");
  }

  for (const [idx, dispute] of capped.entries()) {
    lines.push(
      "",
      `### Claim ${idx + 1}: [${dispute.findingId}] ${dispute.title}`,
      `- **Claim Source**: ${dispute.claimSource} (${dispute.severity})`,
      `- **Location**: \`${dispute.location}\``,
      `- **Claim Evidence**: ${dispute.claimEvidence}`,
      `- **Counter-Position**: ${dispute.counterPosition}`,
      "- **Required Response**: Confirm or refute with concrete code/reproduction evidence only.",
    );
  }

  if (omittedCount > 0) {
    lines.push(
      "",
      `> Note: ${omittedCount} additional dispute(s) exceeded the 5-claim cross-examination cap and must be escalated directly if unresolved.`,
    );
  }

  return lines.join("\n");
}

export function applyArbiterResolutions(merged, resolutions = []) {
  const resolutionById = new Map();
  for (const res of resolutions) {
    if (res && typeof res.findingId === "string") {
      resolutionById.set(res.findingId, res);
    }
  }

  const upheld = [];
  const dismissed = [];
  const escalated = [];

  const filterBucket = (bucket) => {
    const remaining = [];
    for (const finding of bucket) {
      const ruling = resolutionById.get(finding.id);
      if (!ruling) {
        remaining.push(finding);
        continue;
      }
      if (ruling.ruling === "dismissed") {
        dismissed.push({ finding, rationale: ruling.rationale });
        continue;
      }
      if (ruling.ruling === "upheld") {
        upheld.push(finding);
        remaining.push(finding);
        continue;
      }
      escalated.push({ finding, rationale: ruling.rationale });
      remaining.push(finding);
    }
    return remaining;
  };

  const p0 = filterBucket(merged.p0);
  const p1 = filterBucket(merged.p1);
  const p2 = filterBucket(merged.p2);

  const notes = [];
  if (dismissed.length > 0) {
    notes.push(`Arbiter dismissed ${dismissed.length} finding(s) after cross-examination.`);
  }
  if (escalated.length > 0) {
    notes.push(`Arbiter escalated ${escalated.length} unresolved finding(s) for human decision.`);
  }

  return {
    p0,
    p1,
    p2,
    rejectedCount: merged.rejectedCount,
    fixBriefMarkdown: renderFixBriefMarkdown(p0, p1, p2, merged.rejectedCount, notes),
    upheld,
    dismissed,
    escalated,
    needsHumanEscalation: escalated.length > 0,
  };
}

function defaultReasonUnresolved(stopReason, roundsExecuted) {
  switch (stopReason) {
    case "max_fix_rounds":
      return `Remained unresolved after ${roundsExecuted} bounded fix round(s)`;
    case "usage_budget":
      return "Workflow stopped due to usage token budget exhaustion before fix could complete";
    case "timeout":
      return "Workflow timed out before remediation and re-verification completed";
    case "unresolved_dispute":
      return "Material P0 dispute remained unresolved after bounded 1-round cross-examination";
    case "gate_failed":
      return "Deterministic pre-review verification gate failed before remediation closed";
    default:
      return `Stopped with reason '${String(stopReason)}'`;
  }
}

function buildHumanOptions(stopReason, hasUnresolvedP0s) {
  const options = [
    {
      option: "fix_manually",
      summary: "Pause automation, fix unresolved findings manually, and re-run review gates",
      tradeoff: "Safest path for production correctness; requires immediate engineer time",
    },
  ];
  if (
    stopReason === "max_fix_rounds" ||
    stopReason === "usage_budget" ||
    stopReason === "timeout"
  ) {
    options.push({
      option: "extend_budget_and_retry",
      summary: "Grant one additional bounded fix round or budget allocation and resume mission",
      tradeoff: "May resolve issues automatically; consumes additional tokens and wall time",
    });
  }
  options.push({
    option: "accept_with_waiver",
    summary: hasUnresolvedP0s
      ? "Override blocking P0 findings with explicit risk waiver and follow-up ticket"
      : "Accept remaining non-blocking findings with documented follow-up ticket",
    tradeoff: hasUnresolvedP0s
      ? "Fastest delivery, but ships known P0 risk into the target branch"
      : "Fast delivery with bounded technical debt tracked for follow-up",
  });
  options.push({
    option: "rollback_or_abort",
    summary: "Abort ticket delivery and discard or revert unmerged implementation changes",
    tradeoff: "Zero production risk; discards current implementation effort",
  });
  return options;
}

export function buildResidualRiskMemo(input) {
  const roundsExecuted = Math.max(0, Math.floor(input.roundsExecuted ?? 0));
  const unresolvedP0s = input.unresolvedP0s ?? [];
  const unresolvedP1s = input.unresolvedP1s ?? [];
  const combinedUnresolved = [...unresolvedP0s, ...unresolvedP1s];
  const errorDetail =
    typeof input.errorDetail === "string" && input.errorDetail.trim()
      ? input.errorDetail.trim()
      : null;
  const baseReason = defaultReasonUnresolved(input.stopReason, roundsExecuted);
  const reason = errorDetail ? `${baseReason}: ${errorDetail}` : baseReason;

  const unresolvedFindings = combinedUnresolved.map((finding) => ({
    id: finding.id,
    source: finding.source,
    severity: finding.severity,
    title: finding.title,
    location: finding.location,
    blastRadius: String(finding.blastRadius ?? "").trim() || "Unspecified blast radius",
    reasonUnresolved: reason,
  }));

  const verifiedCriteria = input.verifiedCriteria
    ? input.verifiedCriteria.map((entry) => ({
        criterion: entry.criterion,
        status: entry.status,
        evidence: entry.evidence,
      }))
    : (input.ticket?.acceptanceCriteria ?? []).map((criterion) => {
        if (errorDetail) {
          const status =
            input.stopReason === "gate_failed" && unresolvedP0s.length === 0
              ? "unverified"
              : unresolvedP0s.length > 0
                ? "partial"
                : "verified";
          return {
            criterion,
            status,
            evidence: `Stopped at ${input.stopReason}: ${errorDetail}.`,
          };
        }
        return {
          criterion,
          status: "unverified",
          evidence: `Not independently verified prior to stop (${input.stopReason})`,
        };
      });

  return {
    ticketId: input.ticket.id,
    missionId: input.missionId ?? "",
    stopReason: input.stopReason,
    roundsExecuted,
    unresolvedFindings,
    verifiedCriteria,
    humanOptions: buildHumanOptions(input.stopReason, unresolvedP0s.length > 0),
  };
}

export function formatResidualRiskMarkdown(memo) {
  const lines = [
    `# Residual Risk Decision Memo — ${memo.ticketId}`,
    "",
    `- **Ticket ID**: ${memo.ticketId}`,
    `- **Mission ID**: ${memo.missionId || "(none)"}`,
    `- **Stop Reason**: \`${memo.stopReason}\``,
    `- **Fix Rounds Executed**: ${memo.roundsExecuted}`,
    "",
    `## Unresolved Findings (${memo.unresolvedFindings.length})`,
  ];
  if (memo.unresolvedFindings.length === 0) {
    lines.push("- None");
  } else {
    for (const finding of memo.unresolvedFindings) {
      lines.push(
        `- **[${finding.severity}] [${finding.id}] (${finding.source}) ${finding.title}**`,
        `  - Location: \`${finding.location}\``,
        `  - Blast Radius: ${finding.blastRadius}`,
        `  - Reason Unresolved: ${finding.reasonUnresolved}`,
      );
    }
  }
  lines.push("", `## Acceptance Criteria Status (${memo.verifiedCriteria.length})`);
  if (memo.verifiedCriteria.length === 0) {
    lines.push("- None recorded");
  } else {
    for (const item of memo.verifiedCriteria) {
      lines.push(
        `- **[${item.status.toUpperCase()}]** ${item.criterion}${item.evidence ? ` — ${item.evidence}` : ""}`,
      );
    }
  }
  lines.push("", "## Human Decision Options");
  for (const [idx, opt] of memo.humanOptions.entries()) {
    lines.push(`${idx + 1}. **\`${opt.option}\`** — ${opt.summary}`, `   - Tradeoff: ${opt.tradeoff}`);
  }
  return lines.join("\n");
}
