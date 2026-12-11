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
  { hint: "sql", pattern: /\b(?:sql|postgres(?:ql)?|mysql|sqlite|database|db\s+query|orm|select\s+\*|where\s+clause)\b/i },
  { hint: "auth", pattern: /\b(?:auth|authn|authz|authentication|authorization|rbac|acl|oauth|jwt|session\s+token|permission|privilege|login|logout)\b/i },
  { hint: "concurrency", pattern: /\b(?:concurrency|concurrent|race\s+condition|race|toctou|lock(?:ing)?|mutex|deadlock|atomic|idempoten(?:t|cy)|parallel|double[- ]spend|oversell)\b/i },
  { hint: "migration", pattern: /\b(?:migration|migrate|schema\s+change|backfill|rollback|downgrade|alter\s+table)\b/i },
  { hint: "api", pattern: /\b(?:api|endpoint|contract|breaking\s+change|webhook|rest|graphql|rpc|http\s+\d{3}|status\s+code|payload)\b/i },
  { hint: "security", pattern: /\b(?:security|xss|csrf|ssrf|injection|secret|credential|encrypt(?:ion)?|decrypt|sanitize|escape|vulnerability|exploit)\b/i },
  { hint: "financial", pattern: /\b(?:payment|billing|invoice|refund|ledger|balance|currency|inventory|stock|checkout)\b/i },
  { hint: "performance", pattern: /\b(?:performance|latency|throughput|cache|caching|memory\s+leak|n\+1|timeout|rate\s+limit)\b/i },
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

function stripBulletPrefix(line) {
  const trimmed = line.trim();
  const bulletMatch = trimmed.match(/^(?:[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)(.+)$/);
  if (!bulletMatch) return null;
  const content = bulletMatch[1].trim();
  return content || null;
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

function canonicalHeadingKey(rawHeading) {
  const norm = rawHeading.trim().toLowerCase().replace(/[:\-_]+/g, " ").replace(/\s+/g, " ");
  if (["goal", "goals", "summary", "overview", "objective", "problem", "description", "background"].includes(norm)) {
    return "goal";
  }
  if (["acceptance criteria", "acceptance criterion", "ac", "definition of done", "requirements"].includes(norm)) {
    return "acceptanceCriteria";
  }
  if (["non goals", "nongoals", "out of scope"].includes(norm)) return "nonGoals";
  if (["constraints", "technical constraints", "guardrails", "boundaries"].includes(norm)) return "constraints";
  if (["risk hints", "risks", "risk areas"].includes(norm)) return "riskHints";
  if (["open questions", "questions", "clarifications"].includes(norm)) return "openQuestions";
  return "other";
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
      const inlineLabelMatch = line.match(
        /^(Goal|Summary|Acceptance Criteria|AC|Non-Goals|Non Goals|Out of Scope|Constraints|Risk Hints|Risks|Open Questions|Questions)\s*:\s*(.*)$/i,
      );
      if (inlineLabelMatch) {
        const key = canonicalHeadingKey(inlineLabelMatch[1]);
        currentSection = key;
        if (!sections.has(key)) sections.set(key, []);
        const remainder = inlineLabelMatch[2].trim();
        if (remainder) sections.get(key)?.push(remainder);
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

function extractExplicitTicketId(text) {
  const match = text.match(/\b([A-Z][A-Z0-9]{0,11}-\d{1,8})\b/);
  return match ? match[1] : undefined;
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
    const rawFirstLine = (parsed.h1Title ?? lines[0] ?? "Untitled Ticket")
      .replace(/^#+\s*/, "")
      .replace(/^(?:Title|Ticket)\s*:\s*/i, "")
      .trim();

    const explicitId = extractExplicitTicketId(rawFirstLine) ?? extractExplicitTicketId(trimmed);
    const id = clampString(explicitId ?? deriveStableManualId(trimmed), 128);
    const cleanedTitle = rawFirstLine
      .replace(new RegExp(`^${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*[:\\-–—]\\s*`), "")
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
    const fmId = typeof frontmatter.id === "string" ? frontmatter.id.trim() : "";
    const id = clampString(fmId || fileStem || deriveStableManualId(raw), 128);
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
