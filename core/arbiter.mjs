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
  // Chinese vague locations
  "未知",
  "无",
  "暂无",
  "待定",
  "多个文件",
  "若干文件",
  "相关文件",
  "全局",
  "整个项目",
  "整个仓库",
  "整个代码库",
  "到处",
  "某处",
  "多处",
  "所有文件",
  "全部文件",
  "多个地方",
  "整个系统",
  "全仓",
  "整个服务",
  "整个工程",
  "全局文件",
  "未指定",
  "不详",
]);

const LOCATION_EDGE_PUNCT_CHARS = new Set(
  Array.from(".,;:!?。，；：！？、~`'\"()（）【】[]{}<>《》-_*"),
);

function stripEdgeLocationPunct(str) {
  let start = 0;
  let end = str.length;
  while (start < end && (/\s/.test(str[start]) || LOCATION_EDGE_PUNCT_CHARS.has(str[start]))) {
    start += 1;
  }
  while (end > start && (/\s/.test(str[end - 1]) || LOCATION_EDGE_PUNCT_CHARS.has(str[end - 1]))) {
    end -= 1;
  }
  return str.slice(start, end);
}

const PURE_PLACEHOLDER_EVIDENCE_RE =
  /^(?:n\/a|na|none|null|tbd|todo|unknown|no evidence|see above|same as above|looks? (?:bad|wrong|risky|suspicious|buggy)|seems? (?:bad|wrong|risky|suspicious|off|buggy)|might (?:fail|break|be wrong|have issues?)|could (?:fail|break|be better|have issues?)|probably (?:buggy|broken|wrong)|needs? (?:fix|fixing|cleanup|refactor|refactoring|improvement)|not sure|无|暂无|无证据|见上|同上|待补充|待定|不确定|不清楚|看起来(?:有问题|不太安全|不太好|不对|有风险)|好像(?:有问题|有bug|不太对|不太安全)|可能(?:有问题|有并发问题|有安全问题|会出错|不太安全|有风险)|存在潜在风险|建议(?:优化|重构|改进)|需要(?:修复|重构|优化|清理)|代码不够优雅)[.。!！]?$/i;

const GENERIC_SHORT_EVIDENCE_RE =
  /^(?:bad|bug|bugs|buggy|wrong|broken|error|errors|issue|issues|problem|problems|risk|risky|unsafe|insecure|invalid|fail|fails|failed|failure|flaw|defect|short|too short|not good|no good|bad code|has bugs?|has issues?|fix|fix it|fix this|needs? work|check this|verify this|test|tests|testing|placeholder|wip|xxx|\?+|\.+|有问题|有\s*bug|有漏洞|有隐患|有风险|有缺陷|不对|不正确|不安全|不合理|不太好|不太对|不行|出错|报错|失败|异常|漏洞|缺陷|错误|风险|隐患|太短|过短|需修复|待修复|要修复|要改|需修改|建议修改|建议修复|逻辑不对|逻辑错误|代码有问题|实现有问题|这里有问题|此处有问题|感觉不对|这里不太行)[.。!！?？]?$/i;

const SUPPORTING_PLACEHOLDER_RE =
  /^(?:n\/a|na|none|null|tbd|todo|unknown|same|see above|test|tests|testing|check|verify|fix|fix it|manual|unit test|无|暂无|待补充|待定|未知|见上|同上|测试|单测|验证|压测|检查|建议检查|建议测试|全面回归|任意请求|高并发|可能存在风险)[.。!！?？]?$/i;

const SPECULATIVE_HEDGING_RE =
  /(?:\b(?:maybe|might|could|possibly|probably|seems?|appears?|suspect|guess|feel|opinion|potentially|perhaps)\b|可能|也许|或许|大概|估计|应该(?:会|是|可能)|似乎|好像|看起来|感觉|猜测|疑似|潜在|建议(?:考虑|优化|重构|增加|关注|改进|清理|排查|后续))/i;

const CAMEL_CASE_ANCHOR_RE = /\b[a-z]+[A-Z][A-Za-z0-9]*\b/;

const CONCRETE_PROOF_ANCHOR_RE =
  /(?:(?<![a-z0-9_/-])[a-z0-9_/-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|sql|json|yaml|yml|md|sh|css|html)\b|:\d+(?:-\d+)?\b|\blines?\s+\d+(?:\s*[-–~]\s*\d+)?\b|(?<![a-z0-9_])l\d+(?:\s*[-–~]\s*l?\d+)?(?![a-z0-9_])|`[^`\r\n]{1,200}`|\b[a-z]+_[a-z0-9_]+\b|(?<![a-z0-9_])[a-z0-9_]+\([^)\r\n]{0,120}\)|\b(?:sql|http|jwt|rbac|toctou|xss|csrf|ssrf|null|nan|eof|exit|401|403|404|409|500)\b|\b(?:function|method|handler|endpoint|query|transaction|lock|mutex|race|bypass|skips?|missing|returns?|throws?|writes?|reads?|updates?|deletes?|mutates?|executes?|parses?|validates?|checks?|overflow|injection|unbounded|concurrent|parallel|worktree|status|exit code|stack trace|assertion|test)\b|第\s*\d+(?:\s*[-–~～到至]\s*\d+)?\s*行|(?:^|[\s(（,，:：])行\s*\d+(?:\s*[-–~～到至]\s*\d+)?|行号\s*[:：]?\s*\d+|返回\s*(?:空值?|null|undefined|false|true|-?\d+)|状态码\s*(?:为|是|[:：])?\s*\d{3}|退出码|堆栈|报错|(?:未|没有)(?:对[^\s，,。；;]{1,12})?(?:进行|做|实施|执行)?(?:校验|检查|验证|鉴权|认证|授权|加锁|上锁|转义|过滤|判空|判零|拦截|拒绝|幂等|关闭|释放|回滚|处理错误|处理异常|捕获异常|上限限制|限制)|无(?:幂等|锁|事务|鉴权|权限校验|超时|边界检查)|直接(?:拼接|执行|写入|更新|删除|覆盖|覆写|放行|返回|信任|透传|将[^\s，,。；;]{1,16}(?:置为|改为|设为|更新为))|跳过(?:校验|检查|验证|鉴权|认证|授权|加锁|事务|审批)|(?:缺少|缺失)[^\s，,。；;]{0,12}(?:校验|检查|验证|鉴权|认证|授权|加锁|锁|幂等|转义|过滤|边界检查|边界校验|长度限制|速率限制|超时控制|事务|索引|回滚|判空|幂等保护)|先读后写|单测|单元测试|集成测试|回归测试|测试失败|用例失败|断言失败|复现步骤|触发复现|稳定复现)/i;

const TITLE_STOPWORDS = new Set([
  "a", "an", "the", "in", "on", "at", "of", "to", "for", "with", "without", "by",
  "from", "and", "or", "is", "are", "be", "can", "when", "during", "into", "via",
  "using", "does", "not",
]);

const CJK_TITLE_NOISE_RE =
  /(?:(?<!不)存在|导致|引起|引发|可能|容易|出现|发生|问题|风险|隐患|缺陷|情况|场景|相关|进行|[的了且但与及或把被])/g;

const CJK_SINGLE_CHAR_STOPWORDS = new Set([
  "在", "中", "下", "上", "时", "内", "为", "是", "有", "对", "从", "由", "向", "于", "不", "未", "已", "会", "可", "该", "此", "其",
]);

const CJK_IDEOGRAPH_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;

const CONCRETE_BASENAME_RE =
  /^(?:\.[a-z0-9_-]+|[a-z0-9_-]+\.[a-z][a-z0-9]{0,9}|makefile|dockerfile|jenkinsfile|procfile|codeowners|gemfile|rakefile|brewfile)$/i;

function hasConcreteProofAnchor(text) {
  return CAMEL_CASE_ANCHOR_RE.test(text) || CONCRETE_PROOF_ANCHOR_RE.test(text);
}

function countCjkChars(text) {
  const matches = String(text ?? "").match(CJK_IDEOGRAPH_RE);
  return matches ? matches.length : 0;
}

function getEffectiveTextLength(text) {
  const trimmed = String(text ?? "").trim();
  const cjkCount = countCjkChars(trimmed);
  return trimmed.length - cjkCount + cjkCount * 2;
}

function hasConcreteLocationAnchor(location) {
  const trimmed = String(location ?? "").trim();
  if (!trimmed || isVagueLocation(trimmed)) return false;
  const parsed = normalizeLocationPath(trimmed);
  if (parsed.line !== undefined) return true;
  const segments = parsed.fileKey.split("/").filter(Boolean);
  if (segments.length >= 2) return true;
  if (segments.length === 1 && CONCRETE_BASENAME_RE.test(segments[0])) return true;
  return hasConcreteProofAnchor(trimmed);
}

function isConcreteSupportingField(text) {
  const trimmed = String(text ?? "").trim();
  if (!trimmed) return false;
  if (
    PURE_PLACEHOLDER_EVIDENCE_RE.test(trimmed) ||
    GENERIC_SHORT_EVIDENCE_RE.test(trimmed) ||
    SUPPORTING_PLACEHOLDER_RE.test(trimmed)
  ) {
    return false;
  }
  if (SPECULATIVE_HEDGING_RE.test(trimmed) && !hasConcreteProofAnchor(trimmed)) {
    return false;
  }
  if (hasConcreteProofAnchor(trimmed)) return true;
  return getEffectiveTextLength(trimmed) >= 14;
}

function isVagueLocation(location) {
  const trimmed = String(location ?? "").trim();
  if (!trimmed) return true;
  const stripped = stripEdgeLocationPunct(trimmed);
  if (!stripped) return true;
  const normalized = stripped.toLowerCase().replace(/\s+/g, " ");
  if (VAGUE_LOCATIONS.has(normalized)) return true;
  if (stripped.length < 3) return true;
  if (/^[?.!*~-]+$/.test(stripped)) return true;
  return false;
}

function validateEvidence(evidence, finding = null) {
  const trimmed = String(evidence ?? "").trim();
  if (trimmed.length === 0) {
    return `Evidence is too short (0 chars; minimum is ${MIN_EVIDENCE_LENGTH})`;
  }
  if (PURE_PLACEHOLDER_EVIDENCE_RE.test(trimmed) || GENERIC_SHORT_EVIDENCE_RE.test(trimmed)) {
    return "Evidence is placeholder or non-specific text lacking concrete proof";
  }
  if (SPECULATIVE_HEDGING_RE.test(trimmed) && !hasConcreteProofAnchor(trimmed)) {
    return "Evidence is speculative without citing concrete code, behavior, path, or reproduction";
  }
  if (trimmed.length < MIN_EVIDENCE_LENGTH) {
    const cjkCount = countCjkChars(trimmed);
    const effectiveLength = getEffectiveTextLength(trimmed);
    const isBareAsciiWord = cjkCount === 0 && /^[a-z]+$/i.test(trimmed);
    const evidenceHasSignal =
      !isBareAsciiWord &&
      (hasConcreteProofAnchor(trimmed) ||
        (cjkCount >= 4 && effectiveLength >= MIN_EVIDENCE_LENGTH));
    const hasHolisticBacking =
      Boolean(finding && typeof finding === "object") &&
      hasConcreteLocationAnchor(finding.location) &&
      (isConcreteSupportingField(finding.attackPathOrRepro) ||
        isConcreteSupportingField(finding.verification));
    if (evidenceHasSignal && hasHolisticBacking) {
      return null;
    }
    return `Evidence is too short (${trimmed.length} chars; minimum is ${MIN_EVIDENCE_LENGTH} unless backed by concrete location, repro/verification, and specific technical evidence)`;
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
    const evidenceError = validateEvidence(finding.evidence ?? "", finding);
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
  let startIdx = 0;
  while (cleaned.startsWith("./", startIdx)) startIdx += 2;
  if (startIdx > 0) cleaned = cleaned.slice(startIdx);
  let line;
  let endLine;
  const lineMatch = cleaned.match(/(?::l?(\d+)(?::\d+)?(?:-l?(\d+)(?::\d+)?)?|#l(\d+)(?:-l?(\d+))?)$/i);
  if (lineMatch) {
    const parsedStart = Number(lineMatch[1] ?? lineMatch[3]);
    const parsedEndRaw = lineMatch[2] ?? lineMatch[4];
    const parsedEnd = parsedEndRaw !== undefined ? Number(parsedEndRaw) : parsedStart;
    if (Number.isFinite(parsedStart)) {
      const effectiveEnd = Number.isFinite(parsedEnd) ? parsedEnd : parsedStart;
      line = Math.min(parsedStart, effectiveEnd);
      endLine = Math.max(parsedStart, effectiveEnd);
    }
    cleaned = cleaned.slice(0, lineMatch.index);
  }
  return { fileKey: cleaned.replace(/\/+/g, "/"), line, endLine };
}

function normalizeTitleExact(title) {
  return String(title ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, "");
}

function tokenizeTitle(title) {
  const raw = String(title ?? "").toLowerCase();
  const result = new Set();

  const asciiTokens = raw
    .replace(/[^a-z0-9_]+/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 2 && !TITLE_STOPWORDS.has(token));
  for (const tok of asciiTokens) result.add(tok);

  // Strip generic CJK filler phrases/particles before extracting bigrams so boilerplate does not inflate overlap
  const cjkCleaned = raw.replace(CJK_TITLE_NOISE_RE, " ");
  const cjkRuns = cjkCleaned.match(/[\u4e00-\u9fff]+/g) ?? [];
  for (const run of cjkRuns) {
    if (run.length === 1) {
      if (!CJK_SINGLE_CHAR_STOPWORDS.has(run)) result.add(run);
      continue;
    }
    for (let i = 0; i < run.length - 1; i += 1) {
      result.add(run.slice(i, i + 2));
    }
  }

  return result;
}

function computeTitleOverlap(aTitle, bTitle) {
  const aTokens = tokenizeTitle(aTitle);
  const bTokens = tokenizeTitle(bTitle);
  const minTokenCount = Math.min(aTokens.size, bTokens.size);
  if (aTokens.size === 0 && bTokens.size === 0) {
    const normA = normalizeTitleExact(aTitle);
    const normB = normalizeTitleExact(bTitle);
    return { overlap: normA.length > 0 && normA === normB ? 1 : 0, minTokenCount: 0 };
  }
  if (aTokens.size === 0 || bTokens.size === 0) {
    return { overlap: 0, minTokenCount: 0 };
  }
  let shared = 0;
  for (const token of aTokens) {
    if (bTokens.has(token)) shared += 1;
  }
  // Dice coefficient: symmetric penalty against short-title-subset inflation
  const overlap = (2 * shared) / (aTokens.size + bTokens.size);
  return { overlap, minTokenCount };
}

function areFindingsDuplicate(a, b) {
  const locA = normalizeLocationPath(a.location);
  const locB = normalizeLocationPath(b.location);
  if (locA.fileKey !== locB.fileKey) return false;

  const { overlap, minTokenCount } = computeTitleOverlap(a.title, b.title);
  const hasBothLines = locA.line !== undefined && locB.line !== undefined;
  const lineDist = hasBothLines
    ? Math.max(0, Math.max(locA.line, locB.line) - Math.min(locA.endLine, locB.endLine))
    : null;

  if (hasBothLines && lineDist > 15) {
    const normA = normalizeTitleExact(a.title);
    const normB = normalizeTitleExact(b.title);
    if (normA.length > 0 && normA === normB) return true;
    return a.category === b.category && overlap >= 0.9 && minTokenCount >= 3;
  }

  if (overlap >= 0.65) return true;
  if (a.category === b.category && overlap >= 0.45) return true;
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

function buildRejectedFindingRecord(source, finding, reason) {
  return {
    source: source === "redteam" ? "redteam" : "reviewer",
    id: String(finding?.id ?? ""),
    severity: String(finding?.severity ?? ""),
    title: String(finding?.title ?? ""),
    location: String(finding?.location ?? ""),
    evidence: String(finding?.evidence ?? ""),
    blastRadius: String(finding?.blastRadius ?? ""),
    reason: String(reason ?? "Finding rejected by evidence filter"),
  };
}

function buildVerdictConflict(report, filtered, reportRejectedFindings) {
  if (!report || report.verdict !== "BLOCK") return null;
  const acceptedP0Count = filtered.accepted.filter((f) => f.severity === "P0").length;
  if (acceptedP0Count > 0) return null;

  const source = report.source === "redteam" ? "redteam" : "reviewer";
  const rejectedP0Count = reportRejectedFindings.filter((rf) => rf.severity === "P0").length;
  const reasons =
    reportRejectedFindings.length > 0
      ? [...new Set(reportRejectedFindings.map((rf) => rf.reason))]
      : ["Report returned verdict 'BLOCK' with 0 P0 findings"];
  const detailText =
    reportRejectedFindings.length > 0
      ? reportRejectedFindings
          .map((rf) => `[${rf.id || "unnamed"}] (${rf.severity || "unknown"}) ${rf.reason}`)
          .join("; ")
      : `report contained ${filtered.accepted.length} non-P0 finding(s) and 0 P0 findings`;
  const summary = `Raw ${source} verdict 'BLOCK' conflicted with 0 accepted P0 findings (${rejectedP0Count} P0 / ${reportRejectedFindings.length} total finding(s) filtered): ${detailText}`;

  return {
    source,
    verdict: "BLOCK",
    acceptedP0Count: 0,
    acceptedTotalCount: filtered.accepted.length,
    rejectedP0Count,
    rejectedCount: reportRejectedFindings.length,
    reasons,
    summary,
    rejectedFindings: reportRejectedFindings,
  };
}

function renderFixBriefMarkdown(p0, p1, p2, rejectedCount, notes, verdictConflicts = []) {
  const lines = ["# Fix Brief"];
  if (rejectedCount > 0) {
    lines.push(
      `> Filtered out ${rejectedCount} unsubstantiated finding(s) lacking concrete location or evidence.`,
    );
  }
  if (Array.isArray(verdictConflicts) && verdictConflicts.length > 0) {
    for (const conflict of verdictConflicts) {
      if (conflict?.summary) {
        lines.push(`> Verdict conflict: ${conflict.summary}`);
      }
    }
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
  const rejectedFindings = [];
  const verdictConflicts = [];
  const incoming = [];

  for (const report of [reviewer, redteam]) {
    if (!report) continue;
    const filtered = filterEvidenceBackedFindings(report);
    const reportRejectedFindings = filtered.rejected.map(({ finding, reason }) =>
      buildRejectedFindingRecord(report.source, finding, reason),
    );
    rejectedCount += reportRejectedFindings.length;
    rejectedFindings.push(...reportRejectedFindings);
    const conflict = buildVerdictConflict(report, filtered, reportRejectedFindings);
    if (conflict) {
      verdictConflicts.push(conflict);
    }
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
    rejectedFindings,
    verdictConflicts,
    fixBriefMarkdown: renderFixBriefMarkdown(p0, p1, p2, rejectedCount, undefined, verdictConflicts),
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

  const rejectedFindings = Array.isArray(merged.rejectedFindings) ? merged.rejectedFindings : [];
  const verdictConflicts = Array.isArray(merged.verdictConflicts) ? merged.verdictConflicts : [];

  return {
    p0,
    p1,
    p2,
    rejectedCount: merged.rejectedCount,
    rejectedFindings,
    verdictConflicts,
    fixBriefMarkdown: renderFixBriefMarkdown(
      p0,
      p1,
      p2,
      merged.rejectedCount,
      notes,
      verdictConflicts,
    ),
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
  const verdictConflicts = Array.isArray(input.verdictConflicts) ? input.verdictConflicts : [];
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

  if (verdictConflicts.length > 0 && unresolvedP0s.length === 0) {
    for (const conflict of verdictConflicts) {
      if (!conflict || typeof conflict !== "object") continue;
      const source = conflict.source === "redteam" ? "redteam" : "reviewer";
      const rejected = Array.isArray(conflict.rejectedFindings) ? conflict.rejectedFindings : [];
      const prioritized = rejected.filter((rf) => rf && rf.severity === "P0");
      const items = prioritized.length > 0 ? prioritized : rejected;
      if (items.length > 0) {
        for (const [idx, rf] of items.entries()) {
          const id =
            String(rf?.id ?? "").trim() || `${source.toUpperCase()}-CONFLICT-${idx + 1}`;
          const severity =
            rf?.severity === "P1" || rf?.severity === "P2" ? rf.severity : "P0";
          const title =
            String(rf?.title ?? "").trim() ||
            `Raw ${source} verdict 'BLOCK' conflicted with filtered findings`;
          const location = String(rf?.location ?? "").trim() || "(unverified)";
          const blastRadius =
            String(rf?.blastRadius ?? "").trim() ||
            "Raw BLOCK verdict could not be safely dismissed automatically";
          const rejectionReason =
            String(rf?.reason ?? "").trim() || "Rejected by evidence specificity filter";
          unresolvedFindings.push({
            id,
            source,
            severity,
            title,
            location,
            blastRadius,
            reasonUnresolved: `Raw ${source} verdict 'BLOCK' conflicted with 0 accepted P0 findings; finding rejected: ${rejectionReason}`,
          });
        }
      } else {
        unresolvedFindings.push({
          id: `${source.toUpperCase()}-BLOCK-CONFLICT`,
          source,
          severity: "P0",
          title: `Raw ${source} verdict 'BLOCK' had 0 accepted P0 findings`,
          location: "(verdict-level)",
          blastRadius: "Blocking verdict could not be safely dismissed automatically",
          reasonUnresolved:
            String(conflict.summary ?? "").trim() ||
            `Raw ${source} verdict 'BLOCK' conflicted with 0 accepted P0 findings`,
        });
      }
    }
  }

  const hasBlockingRisk = unresolvedP0s.length > 0 || verdictConflicts.length > 0;

  const verifiedCriteria = input.verifiedCriteria
    ? input.verifiedCriteria.map((entry) => ({
        criterion: entry.criterion,
        status: entry.status,
        evidence: entry.evidence,
      }))
    : (input.ticket?.acceptanceCriteria ?? []).map((criterion) => {
        if (errorDetail) {
          const status =
            (input.stopReason === "gate_failed" || input.stopReason === "unresolved_dispute") &&
            unresolvedP0s.length === 0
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
    humanOptions: buildHumanOptions(input.stopReason, hasBlockingRisk),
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
