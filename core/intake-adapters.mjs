import { execFileSync } from "node:child_process";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isPathWithinDir, safeRealpath } from "./config.mjs";
import { parseYamlLite } from "./yaml-lite.mjs";

export const MAX_TICKET_FILE_BYTES = 64 * 1024;

const VALID_SOURCE_TYPES = new Set(["manual", "file", "github", "jira", "custom"]);
const ALLOWED_TICKET_KEYS = new Set([
  "id",
  "title",
  "source",
  "goal",
  "acceptanceCriteria",
  "nonGoals",
  "constraints",
  "riskHints",
  "openQuestions",
]);
const ALLOWED_SOURCE_KEYS = new Set(["type", "ref"]);

const RISK_HINT_RULES = [
  {
    hint: "sql",
    pattern:
      /(?:\b(?:sql|postgres(?:ql)?|mysql|sqlite|database|db\s+query|orm|select\s+\*|where\s+clause)\b|数据库|表结构|索引|事务|SQL查询|慢查询|分库|分表)/i,
  },
  {
    hint: "auth",
    pattern:
      /(?:\b(?:auth|authn|authz|authentication|authorization|rbac|acl|oauth|jwt|session\s+token|permission|privilege|login|logout)\b|鉴权|认证|授权|权限|越权|登录|登出|会话|令牌|角色控制|访问控制)/i,
  },
  {
    hint: "concurrency",
    pattern:
      /(?:\b(?:concurrency|concurrent|race\s+condition|race|toctou|lock(?:ing)?|mutex|deadlock|atomic|idempoten(?:t|cy)|parallel|double[- ]spend|oversell)\b|并发|竞态|条件竞争|死锁|互斥锁|加锁|原子操作|幂等|超卖|重复扣款|双写|并行)/i,
  },
  {
    hint: "migration",
    pattern:
      /(?:\b(?:migration|migrate|schema\s+change|backfill|rollback|downgrade|alter\s+table)\b|迁移|数据迁移|表变更|回滚|降级|字段变更|刷数|停机迁移)/i,
  },
  {
    hint: "api",
    pattern:
      /(?:\b(?:api|endpoint|contract|breaking\s+change|webhook|rest|graphql|rpc|http\s+\d{3}|status\s+code|payload)\b|接口|契约|协议|破坏性变更|不兼容|回调|状态码|入参|出参|字段兼容)/i,
  },
  {
    hint: "security",
    pattern:
      /(?:\b(?:security|xss|csrf|ssrf|injection|secret|credential|encrypt(?:ion)?|decrypt|sanitize|escape|vulnerability|exploit)\b|安全|注入|漏洞|密钥|凭据|加密|解密|脱敏|转义|跨站|提权|绕过|攻击)/i,
  },
  {
    hint: "financial",
    pattern:
      /(?:\b(?:payment|billing|invoice|refund|ledger|balance|currency|inventory|stock|checkout)\b|支付|账单|计费|退款|资金|余额|财务|库存|下单|结算|扣费|对账)/i,
  },
  {
    hint: "performance",
    pattern:
      /(?:\b(?:performance|latency|throughput|cache|caching|memory\s+leak|n\+1|timeout|rate\s+limit)\b|性能|延迟|吞吐|缓存|内存泄漏|超时|限流|熔断|热点)/i,
  },
];

const MISSING_AC_OPEN_QUESTION =
  "Acceptance criteria were not explicitly provided; confirm concrete, verifiable acceptance criteria before implementation.";

function dedupeStrings(items) {
  const seen = new Set();
  const result = [];
  for (const raw of items) {
    const cleaned = String(raw ?? "").trim();
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      result.push(cleaned);
    }
  }
  return result;
}

function toStringArray(value) {
  if (Array.isArray(value)) {
    return dedupeStrings(
      value
        .filter((item) => typeof item === "string" || typeof item === "number")
        .map((item) => String(item)),
    );
  }
  if (typeof value === "string" && value.trim()) return [value.trim()];
  return [];
}

function clampString(value, maxLength) {
  const trimmed = String(value ?? "").trim();
  if (trimmed.length <= maxLength) return trimmed;
  return trimmed.slice(0, maxLength).trimEnd();
}

function detectRiskHintsFromText(text) {
  const detected = [];
  for (const rule of RISK_HINT_RULES) {
    if (rule.pattern.test(text)) detected.push(rule.hint);
  }
  return detected;
}

const CJK_ENUM_FOLLOWUP_RE =
  /^\d{1,2}(?:\s*、\s*\d{1,2})+|^\d{1,2}(?![\d.%A-Za-z])\s*(?:号|月|季|期|层|楼|步|级|批|排|座|列|行|组|班|队|日|周|两|双|共|均|都|等)/;

function stripBulletPrefix(line) {
  const trimmed = line.trim();
  const standardMatch = trimmed.match(/^(?:[-*+•]\s+(?:\[[ xX]\]\s+)?|\d{1,2}[.)]\s+)(.+)$/);
  if (standardMatch) {
    const content = standardMatch[1].trim();
    return content || null;
  }
  const cjkNumMatch = trimmed.match(/^([1-9]\d?)、\s*(.+)$/);
  if (!cjkNumMatch) return null;
  const num = Number(cjkNumMatch[1]);
  const content = cjkNumMatch[2].trim();
  if (!content) return null;
  // Reject prose enumerations like "1、2 号窗口", "3、4 月份", "1、2、3 节点", "1、3 号窗口"
  // while preserving real Chinese numbered list items like "2、200ms 超时", "3、409 状态码", "4、100% 覆盖".
  const leadingSmallInt = content.match(/^(\d{1,2})(?![\d.%A-Za-z])/);
  if (leadingSmallInt) {
    const nextNum = Number(leadingSmallInt[1]);
    if (nextNum === num + 1) return null;
    if (nextNum > num && CJK_ENUM_FOLLOWUP_RE.test(content)) return null;
  }
  return content;
}

function extractBulletsFromBlock(block) {
  const items = [];
  for (const line of block.split(/\r?\n/)) {
    const bullet = stripBulletPrefix(line);
    if (bullet) items.push(bullet);
  }
  return dedupeStrings(items);
}

function extractLinesOrBulletsFromBlock(block) {
  const bullets = extractBulletsFromBlock(block);
  if (bullets.length > 0) return bullets;
  return dedupeStrings(
    block
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#")),
  );
}

const HEADING_KEYWORD_MAP = new Map([
  ...[
    "goal",
    "goals",
    "summary",
    "overview",
    "objective",
    "problem",
    "description",
    "background",
    "目标",
    "核心目标",
    "任务目标",
    "需求目标",
    "背景",
    "需求背景",
    "概述",
    "问题描述",
    "需求描述",
    "简介",
  ].map((k) => [k, "goal"]),
  ...[
    "acceptance criteria",
    "acceptance criterion",
    "ac",
    "definition of done",
    "requirements",
    "验收标准",
    "验收条件",
    "验收",
    "完成标准",
    "功能需求",
    "需求列表",
  ].map((k) => [k, "acceptanceCriteria"]),
  ...["non goals", "non goal", "nongoals", "nongoal", "out of scope", "非目标", "不做", "范围外", "不在范围", "不涉及"].map(
    (k) => [k, "nonGoals"],
  ),
  ...[
    "constraints",
    "constraint",
    "technical constraints",
    "guardrails",
    "boundaries",
    "约束",
    "约束条件",
    "技术约束",
    "限制",
    "限制条件",
    "边界",
    "红线",
  ].map((k) => [k, "constraints"]),
  ...["risk hints", "risks", "risk", "risk areas", "风险", "风险提示", "风险点", "潜在风险", "安全风险"].map((k) => [
    k,
    "riskHints",
  ]),
  ...[
    "open questions",
    "open question",
    "questions",
    "clarifications",
    "待确认",
    "待澄清",
    "待确认问题",
    "待确认事项",
    "开放问题",
    "疑问",
    "问题清单",
  ].map((k) => [k, "openQuestions"]),
]);

const LEADING_HEADING_NUMBER_RE =
  /^(?:[(（【]\s*(?:\d+(?:\.\d+)*|[一二三四五六七八九十百]+)\s*[)）】]\s*)?(?:\d+(?:\.\d+)+(?:\s*[.)、:：]\s*|\s+)|(?:\d+|[一二三四五六七八九十百]+)\s*[.)、:：]\s*)?/;

const INLINE_LABEL_NAMES =
  "Acceptance Criteria|Acceptance Criterion|Definition of Done|Technical Constraints|Open Questions|Open Question|Out of Scope|Risk Hints|Risk Areas|Non-Goals|Non Goals|Non-Goal|Non Goal|Constraints|Constraint|Requirements|Clarifications|Background|Objective|Overview|Questions|Summary|Guardrails|Boundaries|Goals|Goal|Risks|Risk|AC|需求目标|核心目标|任务目标|需求背景|问题描述|需求描述|验收标准|验收条件|完成标准|功能需求|需求列表|约束条件|技术约束|限制条件|风险提示|安全风险|潜在风险|风险点|待确认问题|待确认事项|待确认|待澄清|开放问题|非目标|不在范围|范围外|不涉及|不做|目标|背景|概述|约束|风险";

const INLINE_LABEL_MAX_PREFIX_CHARS = 128;

const INLINE_LABEL_EXACT_RE = new RegExp(
  `^(?:${INLINE_LABEL_NAMES})(?:\\s*[（(][^（(）)\\r\\n]{1,40}[）)]|\\s*[/／|｜]\\s*\\S(?:[^/／|｜:：\\r\\n*\`]{0,38}\\S)?)?$`,
  "i",
);

const INLINE_BOLD_LEADING_NUM_RE =
  /^(?:\d{1,2}(?:\.\d+)+(?:\s*[.)、]\s*|\s+)|(?:\d{1,2}|[一二三四五六七八九十]+)\s*[.)、]\s*)/;

function stripTrailingHeadingHashes(str) {
  let end = str.length;
  while (end > 0 && /\s/.test(str[end - 1])) end -= 1;
  let hashStart = end;
  while (hashStart > 0 && str[hashStart - 1] === "#") hashStart -= 1;
  if (hashStart < end && hashStart > 0 && /\s/.test(str[hashStart - 1])) {
    let wsStart = hashStart;
    while (wsStart > 0 && /\s/.test(str[wsStart - 1])) wsStart -= 1;
    return str.slice(0, wsStart);
  }
  return str.slice(0, end);
}

function trimEdgeChar(str, ch) {
  let start = 0;
  let end = str.length;
  while (start < end && str[start] === ch) start += 1;
  while (end > start && str[end - 1] === ch) end -= 1;
  return str.slice(start, end);
}

function stripHeadingDecoration(raw) {
  const withoutHashes = stripTrailingHeadingHashes(String(raw ?? ""));
  const withoutEmphasis = withoutHashes.replace(/[*`]+/g, "").replace(/__/g, "").trim();
  const withoutEdgeUnderscore = trimEdgeChar(withoutEmphasis, "_").trim();
  return withoutEdgeUnderscore.replace(LEADING_HEADING_NUMBER_RE, "").trim();
}

function normalizeHeadingSegment(raw) {
  return stripHeadingDecoration(raw)
    .toLowerCase()
    .replace(/[:：\-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function lookupCanonicalHeadingSegment(raw) {
  const norm = normalizeHeadingSegment(raw);
  if (!norm) return null;
  return HEADING_KEYWORD_MAP.get(norm) ?? null;
}

function canonicalHeadingKey(rawHeading) {
  const cleaned = stripHeadingDecoration(rawHeading);
  const direct = lookupCanonicalHeadingSegment(cleaned);
  if (direct) return direct;

  // Support bilingual parenthetical headings such as "验收标准 (Acceptance Criteria)"
  const innerSegments = [];
  const outerWithoutParens = cleaned
    .replace(/[（([【]([^（([【）)\]】]+)[）)\]】]/g, (_m, inner) => {
      innerSegments.push(inner);
      return " ";
    })
    .trim();

  if (outerWithoutParens && outerWithoutParens !== cleaned) {
    const outerHit = lookupCanonicalHeadingSegment(outerWithoutParens);
    if (outerHit) return outerHit;
  }

  // Support slash/pipe bilingual headings such as "约束条件 / Constraints"
  const outerParts = (outerWithoutParens || cleaned)
    .split(/[/／|｜]/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (outerParts.length > 1) {
    for (const part of outerParts) {
      const partHit = lookupCanonicalHeadingSegment(part);
      if (partHit) return partHit;
    }
  }

  for (const inner of innerSegments) {
    const innerHit = lookupCanonicalHeadingSegment(inner);
    if (innerHit) return innerHit;
    const innerParts = inner
      .split(/[/／|｜]/)
      .map((part) => part.trim())
      .filter(Boolean);
    if (innerParts.length > 1) {
      for (const part of innerParts) {
        const partHit = lookupCanonicalHeadingSegment(part);
        if (partHit) return partHit;
      }
    }
  }

  return "other";
}

function parseInlineLabelLine(line) {
  const trimmed = line.trimStart();
  if (!trimmed) return null;
  const searchHead = trimmed.slice(0, INLINE_LABEL_MAX_PREFIX_CHARS);
  const colonIdx = searchHead.search(/[:：]/);
  if (colonIdx <= 0) return null;

  const rawLeft = trimmed.slice(0, colonIdx);
  const rawRight = trimmed.slice(colonIdx + 1);

  const startsBold = rawLeft.startsWith("**") || rawLeft.startsWith("__");
  if (startsBold) {
    const delim = rawLeft.slice(0, 2);
    const trimmedLeft = rawLeft.trimEnd();
    const trimmedRight = rawRight.trimStart();
    let innerLabel = null;
    let remainder = null;

    if (trimmedLeft.length > 4 && trimmedLeft.endsWith(delim)) {
      // Colon outside bold: **目标**：实现幂等  or  **目标**：**实现幂等**
      innerLabel = trimmedLeft.slice(2, -2).trim();
      remainder = rawRight.trim();
    } else if (trimmedRight.startsWith(delim)) {
      // Colon inside bold: **目标：** 实现幂等  or  **风险提示 (Risk Hints):** 并发竞态
      innerLabel = rawLeft.slice(2).trim();
      remainder = trimmedRight.slice(2).trim();
    } else {
      return null;
    }

    const strippedNum = innerLabel.replace(INLINE_BOLD_LEADING_NUM_RE, "").trim();
    if (!INLINE_LABEL_EXACT_RE.test(strippedNum)) return null;
    const key = canonicalHeadingKey(strippedNum);
    return key === "other" ? null : { key, remainder };
  }

  const plainLabel = rawLeft.trim();
  if (!INLINE_LABEL_EXACT_RE.test(plainLabel)) return null;
  const key = canonicalHeadingKey(plainLabel);
  return key === "other" ? null : { key, remainder: rawRight.trim() };
}

function parseMarkdownBody(body) {
  const lines = body.split(/\r?\n/);
  let h1Title;
  const introLines = [];
  const sections = new Map();
  let currentSection = null;
  let inCodeFence = false;

  for (const line of lines) {
    if (/^\s*```/.test(line)) {
      inCodeFence = !inCodeFence;
      if (currentSection) sections.get(currentSection)?.push(line);
      else introLines.push(line);
      continue;
    }
    if (!inCodeFence) {
      const h1Match = line.match(/^#\s+(.+)$/);
      if (h1Match && !h1Title && currentSection === null) {
        h1Title = h1Match[1].trim();
        continue;
      }
      const headingMatch = line.match(/^#{2,3}\s+(.+)$/);
      if (headingMatch) {
        const key = canonicalHeadingKey(headingMatch[1]);
        currentSection = key;
        if (!sections.has(key)) sections.set(key, []);
        continue;
      }
      const inlineMatch = parseInlineLabelLine(line);
      if (inlineMatch) {
        currentSection = inlineMatch.key;
        if (!sections.has(inlineMatch.key)) sections.set(inlineMatch.key, []);
        if (inlineMatch.remainder) sections.get(inlineMatch.key)?.push(inlineMatch.remainder);
        continue;
      }
    }
    if (currentSection) sections.get(currentSection)?.push(line);
    else introLines.push(line);
  }

  const goalText = (sections.get("goal") ?? []).join("\n").trim();
  const introParagraph = introLines.join("\n").trim();

  return {
    h1Title,
    introParagraph,
    goal: goalText || undefined,
    acceptanceCriteria: extractLinesOrBulletsFromBlock((sections.get("acceptanceCriteria") ?? []).join("\n")),
    nonGoals: extractLinesOrBulletsFromBlock((sections.get("nonGoals") ?? []).join("\n")),
    constraints: extractLinesOrBulletsFromBlock((sections.get("constraints") ?? []).join("\n")),
    riskHints: extractLinesOrBulletsFromBlock((sections.get("riskHints") ?? []).join("\n")),
    openQuestions: extractLinesOrBulletsFromBlock((sections.get("openQuestions") ?? []).join("\n")),
  };
}

function splitFrontmatter(raw) {
  const match = raw.match(/^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return { frontmatter: {}, body: raw };
  let parsed;
  try {
    parsed = parseYamlLite(match[1]) ?? {};
  } catch (err) {
    throw new Error(`Failed to parse YAML frontmatter: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { frontmatter: {}, body: raw.slice(match[0].length) };
  }
  return { frontmatter: parsed, body: raw.slice(match[0].length) };
}

const NON_TICKET_ID_PREFIXES = new Set([
  "UTF", "UTF8", "UTF16", "UTF32",
  "SHA", "SHA1", "SHA2", "SHA3", "SHA256", "SHA512",
  "AES", "AES128", "AES256",
  "RSA", "MD", "MD5", "DES", "ECDSA", "HMAC", "PBKDF", "HKDF",
  "TLS", "SSL",
  "HTTP", "HTTPS", "GRPC", "TCP", "UDP", "DNS",
  "ISO", "RFC", "IEEE", "ANSI", "ASCII", "ECMA", "POSIX", "FIPS",
  "BASE", "BASE64", "EC", "S3", "GPT", "NODE", "ES", "K8S",
  "JWT", "OAUTH", "OIDC", "SAML", "PKCS", "X509",
  "IPV", "IP", "IPV4", "IPV6",
  "GB", "GBK", "LATIN", "WINDOWS",
  "HTML", "CSS", "YAML", "JSON", "SQL",
]);

const NON_TICKET_EXACT_IDS = new Set(["X-509", "ED-25519", "X-25519", "ED-448", "X-448"]);

const TICKET_ID_CORE_PATTERN = "[A-Z][A-Z0-9]{0,11}(?:-[A-Z0-9]{1,12}){0,2}-\\d{1,8}";

// Match plain ticket IDs or paired Markdown __ID__ bold (strictly bounded outside __ to exclude MAX_UTF-8 / FOO__ID__ / _ID_)
const GENERIC_TICKET_ID_RE = new RegExp(
  `(?<![A-Za-z0-9_-])(?:__(${TICKET_ID_CORE_PATTERN})__(?![A-Za-z0-9_-]|\\.\\d)|(${TICKET_ID_CORE_PATTERN})(?![A-Za-z0-9_-]|\\.\\d))`,
  "g",
);

const EXPLICIT_TICKET_LABEL_LINE_RE =
  /^[ \t]*(?:#+[ \t]+|[-*+•][ \t]+)?(?:\*\*|__)?(?:Ticket(?:[ \t]+ID)?|ID|工单号?)(?:[ \t]*[:：][ \t]*(?:\*\*|__)|(?:\*\*|__)?[ \t]*[:：])[ \t]*(?:\*\*|__)?[ \t]*$/i;

const EXPLICIT_LABEL_LOOKBACK_CHARS = 64;

function isBlacklistedTechStandardId(candidate) {
  if (NON_TICKET_EXACT_IDS.has(candidate)) return true;
  const firstSegment = candidate.split("-")[0];
  return NON_TICKET_ID_PREFIXES.has(firstSegment);
}

function isPrecededByExplicitTicketLabel(input, matchIndex) {
  const windowStart = Math.max(0, matchIndex - EXPLICIT_LABEL_LOOKBACK_CHARS);
  const windowText = input.slice(windowStart, matchIndex);
  const relNewline = Math.max(windowText.lastIndexOf("\n"), windowText.lastIndexOf("\r"));
  if (relNewline === -1 && windowStart > 0) return false;
  const linePrefix = relNewline !== -1 ? windowText.slice(relNewline + 1) : windowText;
  return EXPLICIT_TICKET_LABEL_LINE_RE.test(linePrefix);
}

function extractExplicitTicketId(text) {
  const input = String(text ?? "");
  for (const match of input.matchAll(GENERIC_TICKET_ID_RE)) {
    const candidate = match[1] ?? match[2];
    if (!isBlacklistedTechStandardId(candidate)) {
      return candidate;
    }
    if (isPrecededByExplicitTicketLabel(input, match.index)) {
      return candidate;
    }
  }
  return undefined;
}

function unwrapOuterBold(str) {
  const trimmed = String(str ?? "").trim();
  for (const delim of ["**", "__"]) {
    if (
      trimmed.length > 4 &&
      trimmed.startsWith(delim) &&
      trimmed.endsWith(delim) &&
      !trimmed.slice(2, -2).includes(delim)
    ) {
      return trimmed.slice(2, -2).trim();
    }
  }
  return trimmed;
}

function deriveStableManualId(text) {
  const hash = crypto.createHash("sha256").update(text.trim()).digest("hex").slice(0, 8).toUpperCase();
  return `MANUAL-${hash}`;
}

export class ManualIntakeAdapter {
  name = "manual";

  canHandle(input) {
    return String(input ?? "").trim().length > 0;
  }

  async parse(input) {
    const trimmed = String(input ?? "").trim();
    if (!trimmed) throw new Error("Manual ticket input cannot be empty");

    const parsed = parseMarkdownBody(trimmed);
    const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const originalFirstLine = unwrapOuterBold(
      (parsed.h1Title ?? lines[0] ?? "Untitled Ticket").replace(/^#+\s*/, "").trim(),
    );
    const rawFirstLine = originalFirstLine
      .replace(
        /^(?:(\*\*|__)(?:Title|Ticket(?:\s+ID)?|ID|标题|工单号?)(?:\s*[:：]\s*\1|\1\s*[:：])|(?:Title|Ticket(?:\s+ID)?|ID|标题|工单号?)\s*[:：])\s*/i,
        "",
      )
      .trim();

    const explicitId =
      extractExplicitTicketId(originalFirstLine) ?? extractExplicitTicketId(trimmed);
    const id = clampString(explicitId ?? deriveStableManualId(trimmed), 128);
    const escapedId = id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const cleanedTitle = rawFirstLine
      .replace(
        new RegExp(
          `^(?:(\\*\\*|__)${escapedId}(?:\\s*[:：\\-–—]\\s*\\1|\\1\\s*[:：\\-–—])|${escapedId}\\s*[:：\\-–—])\\s*`,
        ),
        "",
      )
      .trim();
    const title = clampString(cleanedTitle || rawFirstLine || "Untitled Ticket", 240);

    const fallbackBullets =
      parsed.acceptanceCriteria.length > 0 ? [] : extractBulletsFromBlock(parsed.introParagraph);
    const explicitAC = dedupeStrings([...parsed.acceptanceCriteria, ...fallbackBullets]);

    const openQuestions = [...parsed.openQuestions];
    let acceptanceCriteria = explicitAC;
    if (acceptanceCriteria.length === 0) {
      acceptanceCriteria = [`Deliver requested change: ${title}`];
      openQuestions.push(MISSING_AC_OPEN_QUESTION);
    }

    const goal =
      parsed.goal ||
      parsed.introParagraph
        .split(/\r?\n/)
        .filter((line) => !stripBulletPrefix(line))
        .join("\n")
        .trim() ||
      trimmed;

    return {
      id,
      title,
      source: { type: "manual", ref: "manual-input" },
      goal,
      acceptanceCriteria,
      nonGoals: dedupeStrings(parsed.nonGoals),
      constraints: dedupeStrings(parsed.constraints),
      riskHints: dedupeStrings([...parsed.riskHints, ...detectRiskHintsFromText(trimmed)]),
      openQuestions: dedupeStrings(openQuestions),
    };
  }
}

export class MarkdownFileIntakeAdapter {
  name = "markdown-file";

  canHandle(input, cwd) {
    const trimmed = String(input ?? "").trim();
    if (!trimmed || trimmed.includes("\n") || trimmed.includes("\r") || trimmed.includes("\0")) {
      return false;
    }
    if (!/\.(?:md|markdown)$/i.test(trimmed)) return false;

    const resolved = path.resolve(cwd, trimmed);
    if (fs.existsSync(resolved)) {
      try {
        return fs.statSync(resolved).isFile();
      } catch {
        return false;
      }
    }
    try {
      if (fs.lstatSync(resolved).isSymbolicLink()) return true;
    } catch {
      // Not a symlink
    }
    return trimmed.startsWith("./") || trimmed.startsWith("../") || path.isAbsolute(trimmed);
  }

  async parse(input, cwd) {
    const trimmed = String(input ?? "").trim();
    if (!trimmed || trimmed.includes("\0")) throw new Error("Invalid markdown ticket file path.");

    const resolvedPath = path.resolve(cwd, trimmed);
    const realCwd = safeRealpath(cwd);
    if (!isPathWithinDir(resolvedPath, realCwd)) {
      throw new Error(`Markdown ticket file path escapes workspace directory '${realCwd}': ${trimmed}`);
    }
    if (!fs.existsSync(resolvedPath)) {
      throw new Error(`Markdown ticket file not found: ${resolvedPath}`);
    }
    const realPath = fs.realpathSync(resolvedPath);
    const relReal = path.relative(realCwd, realPath);
    if (relReal.startsWith("..") || path.isAbsolute(relReal)) {
      throw new Error(`Markdown ticket file symlink escapes workspace directory '${realCwd}': ${trimmed}`);
    }

    const stat = fs.statSync(realPath);
    if (!stat.isFile()) throw new Error(`Markdown ticket path is not a regular file: ${resolvedPath}`);
    if (stat.size > MAX_TICKET_FILE_BYTES) {
      throw new Error(
        `Markdown ticket file exceeds maximum size of ${MAX_TICKET_FILE_BYTES} bytes (got ${stat.size} bytes): ${resolvedPath}`,
      );
    }

    const raw = fs.readFileSync(realPath, "utf8");
    const { frontmatter, body } = splitFrontmatter(raw);
    const sections = parseMarkdownBody(body);

    const fileStem = path.basename(resolvedPath, path.extname(resolvedPath));
    const fmId =
      typeof frontmatter.id === "string"
        ? frontmatter.id.trim()
        : typeof frontmatter.id === "number" && Number.isFinite(frontmatter.id)
          ? String(frontmatter.id)
          : "";
    const h1Id = extractExplicitTicketId(unwrapOuterBold(sections.h1Title ?? ""));
    const id = clampString(fmId || h1Id || fileStem || deriveStableManualId(raw), 128);
    const fmTitle = typeof frontmatter.title === "string" ? frontmatter.title.trim() : "";
    const title = clampString(fmTitle || sections.h1Title || fileStem || "Untitled Ticket", 240);
    const fmGoal = typeof frontmatter.goal === "string" ? frontmatter.goal.trim() : "";
    const goal = fmGoal || sections.goal || sections.introParagraph || title;

    const fmAC = toStringArray(frontmatter.acceptanceCriteria ?? frontmatter.acceptance_criteria);
    const combinedAC = dedupeStrings([...fmAC, ...sections.acceptanceCriteria]);
    const fmOpenQuestions = toStringArray(frontmatter.openQuestions ?? frontmatter.open_questions);
    const openQuestions = dedupeStrings([...fmOpenQuestions, ...sections.openQuestions]);

    let acceptanceCriteria = combinedAC;
    if (acceptanceCriteria.length === 0) {
      acceptanceCriteria = [`Deliver requested change: ${title}`];
      openQuestions.push(MISSING_AC_OPEN_QUESTION);
    }

    const relativeRef = path.relative(cwd, resolvedPath);
    const ref =
      relativeRef && !relativeRef.startsWith("..") && !path.isAbsolute(relativeRef)
        ? relativeRef.replace(/\\/g, "/")
        : resolvedPath;

    return {
      id,
      title,
      source: { type: "file", ref },
      goal,
      acceptanceCriteria,
      nonGoals: dedupeStrings([
        ...toStringArray(frontmatter.nonGoals ?? frontmatter.non_goals),
        ...sections.nonGoals,
      ]),
      constraints: dedupeStrings([
        ...toStringArray(frontmatter.constraints),
        ...sections.constraints,
      ]),
      riskHints: dedupeStrings([
        ...toStringArray(frontmatter.riskHints ?? frontmatter.risk_hints),
        ...sections.riskHints,
        ...detectRiskHintsFromText(`${title}\n${body}`),
      ]),
      openQuestions: dedupeStrings(openQuestions),
    };
  }
}

function parseGitHubIssueRef(input) {
  const trimmed = String(input ?? "").trim();
  if (!trimmed || trimmed.includes("\n") || trimmed.includes("\r")) return null;

  const ghShort = trimmed.match(/^gh:#?(\d+)$/i);
  if (ghShort) return { issueNumber: Number(ghShort[1]), canonicalRef: `gh:#${Number(ghShort[1])}` };

  const ghRepo = trimmed.match(/^gh:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)$/i);
  if (ghRepo) {
    return {
      issueNumber: Number(ghRepo[2]),
      repo: ghRepo[1],
      canonicalRef: `https://github.com/${ghRepo[1]}/issues/${Number(ghRepo[2])}`,
    };
  }

  const hashOnly = trimmed.match(/^#(\d+)$/);
  if (hashOnly) return { issueNumber: Number(hashOnly[1]), canonicalRef: `gh:#${Number(hashOnly[1])}` };

  const urlMatch = trimmed.match(
    /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/issues\/(\d+)(?:[/?#].*)?$/i,
  );
  if (urlMatch) {
    return {
      issueNumber: Number(urlMatch[2]),
      repo: urlMatch[1],
      canonicalRef: `https://github.com/${urlMatch[1]}/issues/${Number(urlMatch[2])}`,
    };
  }
  return null;
}

function defaultExecGh(args, cwd) {
  return execFileSync("gh", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export class GitHubIssueIntakeAdapter {
  name = "github-issue";

  constructor(options = {}) {
    this.execGh = options.execGh ?? defaultExecGh;
  }

  canHandle(input) {
    return parseGitHubIssueRef(input) !== null;
  }

  async parse(input, cwd) {
    const parsedRef = parseGitHubIssueRef(input);
    if (!parsedRef) throw new Error(`Unsupported GitHub issue reference: ${input}`);

    const args = ["issue", "view", String(parsedRef.issueNumber)];
    if (parsedRef.repo) args.push("--repo", parsedRef.repo);
    args.push("--json", "number,title,body,labels,url");

    let rawOutput;
    try {
      rawOutput = this.execGh(args, cwd);
    } catch (err) {
      throw new Error(
        `Failed to fetch GitHub issue ${parsedRef.canonicalRef} via gh CLI: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const issue = JSON.parse(rawOutput);
    const issueNumber =
      typeof issue.number === "number" && Number.isInteger(issue.number)
        ? issue.number
        : parsedRef.issueNumber;
    const title = clampString(
      typeof issue.title === "string" && issue.title.trim()
        ? issue.title
        : `GitHub Issue #${issueNumber}`,
      240,
    );
    const body = typeof issue.body === "string" ? issue.body : "";
    const sections = parseMarkdownBody(body);
    const labelNames = (issue.labels ?? [])
      .map((label) => (typeof label === "string" ? label : label?.name ?? ""))
      .map((name) => name.trim())
      .filter(Boolean);

    const openQuestions = [...sections.openQuestions];
    let acceptanceCriteria = [...sections.acceptanceCriteria];
    if (acceptanceCriteria.length === 0) {
      const bodyBullets = extractBulletsFromBlock(sections.introParagraph);
      if (bodyBullets.length > 0) acceptanceCriteria = bodyBullets;
      else {
        acceptanceCriteria = [`Resolve GitHub issue #${issueNumber}: ${title}`];
        openQuestions.push(MISSING_AC_OPEN_QUESTION);
      }
    }

    return {
      id: clampString(`GH-${issueNumber}`, 128),
      title,
      source: {
        type: "github",
        ref: typeof issue.url === "string" && issue.url.trim() ? issue.url.trim() : parsedRef.canonicalRef,
      },
      goal: sections.goal || sections.introParagraph || title,
      acceptanceCriteria: dedupeStrings(acceptanceCriteria),
      nonGoals: dedupeStrings(sections.nonGoals),
      constraints: dedupeStrings(sections.constraints),
      riskHints: dedupeStrings([
        ...sections.riskHints,
        ...detectRiskHintsFromText(`${title}\n${labelNames.join(" ")}\n${body}`),
      ]),
      openQuestions: dedupeStrings(openQuestions),
    };
  }
}

export class IntakeAdapterRegistry {
  constructor(initialAdapters = []) {
    this.adapters = [...initialAdapters];
  }

  resolve(input, cwd) {
    return this.adapters.find((adapter) => adapter.canHandle(input, cwd));
  }

  async parse(input, cwd) {
    const adapter = this.resolve(input, cwd);
    if (!adapter) {
      throw new Error(`No ticket intake adapter could handle input: ${String(input).slice(0, 80)}`);
    }
    return adapter.parse(input, cwd);
  }
}

export function createDefaultIntakeRegistry(options = {}) {
  return new IntakeAdapterRegistry([
    new GitHubIssueIntakeAdapter({ execGh: options.execGh }),
    new MarkdownFileIntakeAdapter(),
    new ManualIntakeAdapter(),
  ]);
}

function validateStringArrayField(obj, field, minItems, errors) {
  const value = obj[field];
  if (!Array.isArray(value)) {
    errors.push(`Field '${field}' must be an array of non-empty strings.`);
    return;
  }
  if (value.length < minItems) {
    errors.push(`Field '${field}' must contain at least ${minItems} item(s).`);
  }
  for (const [idx, item] of value.entries()) {
    if (typeof item !== "string" || !item.trim()) {
      errors.push(`Field '${field}[${idx}]' must be a non-empty string.`);
    }
  }
}

export function validateTicketEnvelope(ticket) {
  const errors = [];
  if (!ticket || typeof ticket !== "object" || Array.isArray(ticket)) {
    return { ok: false, errors: ["TicketEnvelope must be a plain object."] };
  }
  for (const key of Object.keys(ticket)) {
    if (!ALLOWED_TICKET_KEYS.has(key)) {
      errors.push(`Unexpected property '${key}' is not allowed on TicketEnvelope.`);
    }
  }
  if (typeof ticket.id !== "string" || !ticket.id.trim()) errors.push("Field 'id' must be a non-empty string.");
  else if (ticket.id.length > 128) errors.push(`Field 'id' exceeds maxLength 128 (got ${ticket.id.length}).`);

  if (typeof ticket.title !== "string" || !ticket.title.trim()) errors.push("Field 'title' must be a non-empty string.");
  else if (ticket.title.length > 240) errors.push(`Field 'title' exceeds maxLength 240 (got ${ticket.title.length}).`);

  if (!ticket.source || typeof ticket.source !== "object" || Array.isArray(ticket.source)) {
    errors.push("Field 'source' must be an object with 'type' and 'ref'.");
  } else {
    for (const key of Object.keys(ticket.source)) {
      if (!ALLOWED_SOURCE_KEYS.has(key)) errors.push(`Unexpected property 'source.${key}' is not allowed.`);
    }
    if (typeof ticket.source.type !== "string" || !VALID_SOURCE_TYPES.has(ticket.source.type)) {
      errors.push("Field 'source.type' must be one of manual, file, github, jira, custom.");
    }
    if (typeof ticket.source.ref !== "string" || !ticket.source.ref.trim()) {
      errors.push("Field 'source.ref' must be a non-empty string.");
    }
  }

  if (typeof ticket.goal !== "string" || !ticket.goal.trim()) errors.push("Field 'goal' must be a non-empty string.");
  validateStringArrayField(ticket, "acceptanceCriteria", 1, errors);
  validateStringArrayField(ticket, "nonGoals", 0, errors);
  validateStringArrayField(ticket, "constraints", 0, errors);
  validateStringArrayField(ticket, "riskHints", 0, errors);
  validateStringArrayField(ticket, "openQuestions", 0, errors);

  return { ok: errors.length === 0, errors };
}

export async function normalizeTicketInput(raw, cwd, registry) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) throw new Error("Ticket input cannot be empty");
  const activeRegistry = registry ?? createDefaultIntakeRegistry();
  const envelope = await activeRegistry.parse(trimmed, cwd);
  const validation = validateTicketEnvelope(envelope);
  if (!validation.ok) {
    throw new Error(`Normalized TicketEnvelope failed schema validation: ${validation.errors.join("; ")}`);
  }
  return envelope;
}
