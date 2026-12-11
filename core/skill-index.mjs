import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  expandHomePath,
  getAntigravityConfigDir,
  getPackageRoot,
  isPathWithinDir,
  safeRealpath,
} from "./config.mjs";
import { parseYamlLite } from "./yaml-lite.mjs";

const VALID_ROLES = new Set([
  "scout",
  "planner",
  "worker",
  "integrator",
  "reviewer",
  "redteam",
]);

const SOURCE_PRIORITY = {
  project: 4,
  user: 3,
  package: 2,
  config: 1,
};

const PRIORITY_BOOST = {
  high: 12,
  normal: 5,
  low: 0,
};

const PRIORITY_RANK = {
  high: 3,
  normal: 2,
  low: 1,
};

const MAX_SKILL_BYTES = 15 * 1024;
export const MAX_SKILL_READ_BYTES = 256 * 1024;
const MAX_SCAN_DEPTH = 10;
const SKIP_DIR_NAMES = new Set(["node_modules", ".git", "dist", "coverage"]);
const CHECK_SCRIPT_RE = /^check\.[^/\\]+$/i;
const FRONTMATTER_RE = /^(?:\uFEFF)?---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseStringList(value) {
  if (Array.isArray(value)) {
    return value
      .filter((item) => typeof item === "string")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  if (typeof value === "string") {
    return value
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
  }
  return [];
}

function parseRoles(value) {
  const raw = parseStringList(value);
  const out = [];
  for (const item of raw) {
    const lower = item.toLowerCase();
    if (VALID_ROLES.has(lower) && !out.includes(lower)) {
      out.push(lower);
    }
  }
  return out;
}

function parseMode(value) {
  return typeof value === "string" && value.trim().toLowerCase() === "mandatory"
    ? "mandatory"
    : "optional";
}

function parsePriority(value) {
  if (typeof value !== "string") return "normal";
  const lower = value.trim().toLowerCase();
  if (lower === "high" || lower === "low" || lower === "normal") return lower;
  return "normal";
}

function normalizePosixPath(raw) {
  let out = String(raw).trim().replace(/\\/g, "/");
  while (out.startsWith("./")) out = out.slice(2);
  return out.replace(/\/+/g, "/");
}

function escapeRegExpChar(ch) {
  return /[.+^$|()[\]{}\\*?]/.test(ch) ? `\\${ch}` : ch;
}

const MAX_GLOB_BRACE_DEPTH = 16;

function collapseConsecutiveGlobstars(segment) {
  let out = segment.replace(/\*{2,}/g, "**");
  let prev;
  do {
    prev = out;
    out = out.replace(/(^|\/)\*\*\/\*\*(?=$|\/)/g, "$1**");
  } while (out !== prev);
  return out;
}

function findMatchingBrace(str, openIdx) {
  let depth = 0;
  for (let i = openIdx; i < str.length; i += 1) {
    if (str[i] === "{") {
      depth += 1;
    } else if (str[i] === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitBraceBranches(inner) {
  const branches = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
    } else if (ch === "," && depth === 0) {
      branches.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  branches.push(inner.slice(start));
  return branches;
}

function compileGlob(segment, depth = 0) {
  const normalized = collapseConsecutiveGlobstars(segment);
  let regex = "";
  let i = 0;

  while (i < normalized.length) {
    const ch = normalized[i];
    if (ch === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regex += "(?:.*/)?";
          i += 3;
          continue;
        }
        regex += ".*";
        i += 2;
        continue;
      }
      regex += "[^/]*";
      i += 1;
      continue;
    }
    if (ch === "?") {
      regex += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "{" && depth < MAX_GLOB_BRACE_DEPTH) {
      const closeIdx = findMatchingBrace(normalized, i);
      if (closeIdx > i + 1) {
        const inner = normalized.slice(i + 1, closeIdx);
        const parts = splitBraceBranches(inner).map((branch) => compileGlob(branch, depth + 1));
        regex += `(?:${parts.join("|")})`;
        i = closeIdx + 1;
        continue;
      }
    }
    regex += escapeRegExpChar(ch);
    i += 1;
  }

  return regex;
}

/**
 * Converts a glob pattern supporting `*`, `**`, `?`, and balanced `{a,b}` groups into an anchored RegExp.
 */
export function globToRegExp(glob) {
  const norm = normalizePosixPath(glob);
  return new RegExp(`^${compileGlob(norm, 0)}$`);
}

function detectCheckScripts(skillDir, scanRootReal) {
  const scriptsDir = path.join(skillDir, "scripts");
  if (!fs.existsSync(scriptsDir)) return [];
  try {
    const skillDirReal = safeRealpath(skillDir);
    const scriptsDirReal = safeRealpath(scriptsDir);
    if (
      !isPathWithinDir(scriptsDirReal, skillDirReal) ||
      !isPathWithinDir(scriptsDirReal, scanRootReal)
    ) {
      return [];
    }
    if (!fs.statSync(scriptsDirReal).isDirectory()) return [];
    const entries = fs.readdirSync(scriptsDir, { withFileTypes: true });
    const scripts = [];
    for (const entry of entries) {
      if (!CHECK_SCRIPT_RE.test(entry.name)) continue;
      const candidate = path.resolve(scriptsDir, entry.name);
      const candidateReal = safeRealpath(candidate);
      if (
        !isPathWithinDir(candidateReal, skillDirReal) ||
        !isPathWithinDir(candidateReal, scanRootReal)
      ) {
        continue;
      }
      if (entry.isFile()) {
        scripts.push(candidate);
      } else if (entry.isSymbolicLink()) {
        try {
          if (fs.statSync(candidateReal).isFile()) scripts.push(candidate);
        } catch {
          // Broken symlink
        }
      }
    }
    return scripts.sort((a, b) => a.localeCompare(b));
  } catch {
    return [];
  }
}

function discoverSkillFiles(currentDir, scanRootReal, depth, visitedDirs, out, warnings) {
  if (depth > MAX_SCAN_DEPTH) return;
  const realDir = safeRealpath(currentDir);
  if (!isPathWithinDir(realDir, scanRootReal)) {
    warnings.push(`Skipping symlinked skill directory escaping scan root: ${currentDir}`);
    return;
  }
  if (visitedDirs.has(realDir)) return;
  visitedDirs.add(realDir);

  let entries;
  try {
    entries = fs.readdirSync(currentDir, { withFileTypes: true });
  } catch {
    return;
  }

  entries.sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isFile() && entry.name === "SKILL.md") {
      if (!isPathWithinDir(safeRealpath(fullPath), scanRootReal)) {
        warnings.push(`Skipping skill file escaping scan root: ${fullPath}`);
        continue;
      }
      out.push(path.resolve(fullPath));
    } else if (entry.isDirectory()) {
      if (SKIP_DIR_NAMES.has(entry.name)) continue;
      discoverSkillFiles(fullPath, scanRootReal, depth + 1, visitedDirs, out, warnings);
    } else if (entry.isSymbolicLink()) {
      const realTarget = safeRealpath(fullPath);
      if (!isPathWithinDir(realTarget, scanRootReal)) {
        warnings.push(`Skipping symlink escaping skill scan root: ${fullPath}`);
        continue;
      }
      try {
        const stat = fs.statSync(fullPath);
        if (stat.isFile() && entry.name === "SKILL.md") {
          out.push(path.resolve(fullPath));
        } else if (stat.isDirectory() && !SKIP_DIR_NAMES.has(entry.name)) {
          discoverSkillFiles(fullPath, scanRootReal, depth + 1, visitedDirs, out, warnings);
        }
      } catch {
        // Broken symlink
      }
    }
  }
}

function buildScanRoots(cwdResolved, config, agyConfigDir, packageRoot) {
  const nativeSpecs = [
    { dir: path.join(packageRoot, "skills"), source: "package", delivery: "native" },
    { dir: path.join(agyConfigDir, "skills"), source: "user", delivery: "native" },
    { dir: path.join(os.homedir(), ".agents", "skills"), source: "user", delivery: "native" },
  ];
  if (config.trusted) {
    nativeSpecs.push(
      { dir: path.join(cwdResolved, ".agents", "skills"), source: "project", delivery: "native" },
      { dir: path.join(cwdResolved, ".agent", "skills"), source: "project", delivery: "native" },
    );
  }

  const nativeRoots = nativeSpecs.map((spec) => path.resolve(spec.dir));
  const rootsByPath = new Map();
  for (const spec of nativeSpecs) {
    const abs = path.resolve(spec.dir);
    if (!config.trusted && spec.source !== "package" && isPathWithinDir(abs, cwdResolved)) {
      continue;
    }
    rootsByPath.set(abs, { ...spec, dir: abs });
  }

  for (const configured of config.resolvedSkillDirs ?? []) {
    const abs = path.resolve(configured.path);
    if (!config.trusted && (configured.source === "project" || isPathWithinDir(abs, cwdResolved))) {
      continue;
    }
    const isNative = nativeRoots.some((nativeRoot) => isPathWithinDir(abs, nativeRoot));
    const delivery = isNative ? "native" : "path-inject";
    const existing = rootsByPath.get(abs);
    if (!existing) {
      rootsByPath.set(abs, { dir: abs, source: configured.source, delivery });
    } else if (SOURCE_PRIORITY[configured.source] > SOURCE_PRIORITY[existing.source]) {
      rootsByPath.set(abs, {
        dir: abs,
        source: configured.source,
        delivery: existing.delivery === "native" || isNative ? "native" : "path-inject",
      });
    }
  }

  return { roots: [...rootsByPath.values()], nativeRoots };
}

function scoreTagMatches(tags, normalizedHints) {
  if (tags.length === 0 || normalizedHints.length === 0) {
    return { score: 0, reasons: [] };
  }
  const reasons = [];
  let matchedCount = 0;

  for (const tag of tags) {
    const tagLower = tag.toLowerCase();
    if (!tagLower) continue;
    const hitHint = normalizedHints.find((hint) => {
      if (hint === tagLower || hint.includes(tagLower)) return true;
      const tokens = hint.split(/[^a-z0-9_-]+/).filter((t) => t.length >= 3);
      return tokens.some((tok) => tagLower.includes(tok));
    });
    if (hitHint) {
      matchedCount += 1;
      reasons.push(`tag:${tag} matched hint '${hitHint}'`);
    }
  }

  return {
    score: Math.min(matchedCount * 20, 60),
    reasons,
  };
}

function scoreGlobMatches(fileGlobs, normalizedFiles) {
  if (fileGlobs.length === 0 || normalizedFiles.length === 0) {
    return { score: 0, reasons: [] };
  }
  const compiled = fileGlobs.map((glob) => ({ glob, re: globToRegExp(glob) }));
  const matchedFiles = new Set();
  const reasons = [];

  for (const file of normalizedFiles) {
    for (const { glob, re } of compiled) {
      if (re.test(file)) {
        if (!matchedFiles.has(file)) {
          matchedFiles.add(file);
          reasons.push(`file_glob:${glob} matched ${file}`);
        }
        break;
      }
    }
  }

  if (matchedFiles.size === 0) return { score: 0, reasons: [] };
  return {
    score: Math.min(40 + (matchedFiles.size - 1) * 15, 85),
    reasons,
  };
}

function applyPerRoleCap(sorted, roles, maxPerRole) {
  if (!maxPerRole || maxPerRole <= 0) return sorted;
  const counts = new Map();
  const kept = [];

  for (const candidate of sorted) {
    const targetRoles =
      candidate.suggestedRoles.length > 0
        ? roles && roles.length > 0
          ? candidate.suggestedRoles.filter((r) => roles.includes(r))
          : candidate.suggestedRoles
        : ["*"];

    const hasCapacity = targetRoles.some((role) => (counts.get(role) ?? 0) < maxPerRole);
    if (!hasCapacity) continue;

    kept.push(candidate);
    for (const role of targetRoles) {
      counts.set(role, (counts.get(role) ?? 0) + 1);
    }
  }
  return kept;
}

function detectCandidateConflicts(candidates) {
  const conflicts = [];
  const warnings = [];
  const seenPairs = new Set();

  for (let i = 0; i < candidates.length; i += 1) {
    for (let j = i + 1; j < candidates.length; j += 1) {
      const ca = candidates[i];
      const cb = candidates[j];
      const aConflictsB = ca.conflictsWith.includes(cb.name);
      const bConflictsA = cb.conflictsWith.includes(ca.name);
      if (!aConflictsB && !bConflictsA) continue;

      const pairKey = [ca.name, cb.name].sort().join("\0");
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);

      const reason = aConflictsB
        ? `'${ca.name}' declares conflicts_with '${cb.name}'`
        : `'${cb.name}' declares conflicts_with '${ca.name}'`;
      conflicts.push({ a: ca.name, b: cb.name, reason });
      warnings.push(`Skill conflict detected between '${ca.name}' and '${cb.name}': ${reason}.`);
    }
  }

  return { conflicts, warnings };
}

export function parseSkillFrontmatter(content, filePath) {
  const match = FRONTMATTER_RE.exec(content);
  if (!match) return null;

  let parsed;
  try {
    parsed = parseYamlLite(match[1]);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;

  const metadata = isPlainObject(parsed.metadata) ? parsed.metadata : {};
  const rawName = typeof parsed.name === "string" ? parsed.name.trim() : "";
  const fallbackName = filePath ? path.basename(path.dirname(filePath)) : "";
  const name = rawName || fallbackName;
  const description = typeof parsed.description === "string" ? parsed.description.trim() : "";
  const disableModelInvocation =
    parsed["disable-model-invocation"] === true || parsed.disableModelInvocation === true;

  return {
    name,
    description,
    filePath: filePath ? path.resolve(filePath) : "",
    dirPath: filePath ? path.dirname(path.resolve(filePath)) : "",
    roles: parseRoles(metadata.roles ?? parsed.roles),
    tags: parseStringList(metadata.tags ?? parsed.tags),
    fileGlobs: parseStringList(
      metadata.file_globs ?? metadata.fileGlobs ?? parsed.file_globs ?? parsed.fileGlobs,
    ),
    mode: parseMode(metadata.mode ?? parsed.mode),
    priority: parsePriority(metadata.priority ?? parsed.priority),
    conflictsWith: parseStringList(
      metadata.conflicts_with ?? metadata.conflictsWith ?? parsed.conflicts_with ?? parsed.conflictsWith,
    ),
    disableModelInvocation,
    byteSize: Buffer.byteLength(content, "utf-8"),
  };
}

export function scanSkillCatalog(cwd, config, options = {}) {
  const cwdResolved = path.resolve(cwd);
  const packageRoot = options.packageRoot ? path.resolve(options.packageRoot) : getPackageRoot();
  const agyConfigDir = options.agyConfigDir
    ? path.resolve(expandHomePath(options.agyConfigDir))
    : getAntigravityConfigDir();

  const { roots, nativeRoots } = buildScanRoots(cwdResolved, config, agyConfigDir, packageRoot);
  const byName = new Map();
  const scannedDirs = [];
  const warnings = [];
  const seenFileRealpaths = new Set();

  for (const root of roots) {
    if (!fs.existsSync(root.dir)) continue;
    try {
      if (!fs.statSync(root.dir).isDirectory()) continue;
    } catch {
      continue;
    }
    scannedDirs.push(root.dir);

    const scanRootReal = safeRealpath(root.dir);
    const files = [];
    discoverSkillFiles(root.dir, scanRootReal, 0, new Set(), files, warnings);

    for (const filePath of files) {
      const realFile = safeRealpath(filePath);
      if (!isPathWithinDir(realFile, scanRootReal)) {
        warnings.push(`Skipping skill file escaping scan root: ${filePath}`);
        continue;
      }
      if (seenFileRealpaths.has(realFile)) continue;
      seenFileRealpaths.add(realFile);

      let stat;
      try {
        stat = fs.statSync(realFile);
      } catch (err) {
        warnings.push(`Failed to stat skill file (${filePath}): ${err.message}`);
        continue;
      }
      if (!stat.isFile()) continue;
      if (stat.size > MAX_SKILL_READ_BYTES) {
        warnings.push(
          `Skipping oversized skill file (${filePath}): ${stat.size} bytes exceeds hard read cap of ${MAX_SKILL_READ_BYTES} bytes.`,
        );
        continue;
      }

      let content;
      try {
        content = fs.readFileSync(realFile, "utf-8");
      } catch (err) {
        warnings.push(`Failed to read skill file (${filePath}): ${err.message}`);
        continue;
      }

      const parsed = parseSkillFrontmatter(content, filePath);
      if (!parsed || !parsed.name) {
        warnings.push(`Skipping skill file with missing/invalid frontmatter: ${filePath}`);
        continue;
      }

      const byteSize = parsed.byteSize ?? Buffer.byteLength(content, "utf-8");
      if (byteSize > MAX_SKILL_BYTES) {
        warnings.push(
          `Skill '${parsed.name}' (${filePath}) is oversized (${byteSize} bytes > ${MAX_SKILL_BYTES} bytes); keep SKILL.md concise.`,
        );
      }

      const dirPath = path.dirname(filePath);
      const isInNativeDir =
        root.delivery === "native" ||
        nativeRoots.some((nativeRoot) => isPathWithinDir(filePath, nativeRoot));

      const skill = {
        name: parsed.name,
        description: parsed.description ?? "",
        filePath,
        dirPath,
        source: root.source,
        delivery: isInNativeDir ? "native" : "path-inject",
        roles: parsed.roles ?? [],
        tags: parsed.tags ?? [],
        fileGlobs: parsed.fileGlobs ?? [],
        mode: parsed.mode ?? "optional",
        priority: parsed.priority ?? "normal",
        conflictsWith: parsed.conflictsWith ?? [],
        disableModelInvocation: parsed.disableModelInvocation ?? false,
        byteSize,
        checkScripts: detectCheckScripts(dirPath, scanRootReal),
      };

      const existing = byName.get(skill.name);
      if (!existing) {
        byName.set(skill.name, skill);
        continue;
      }

      if (SOURCE_PRIORITY[skill.source] > SOURCE_PRIORITY[existing.source]) {
        warnings.push(
          `Duplicate skill '${skill.name}': '${skill.filePath}' (${skill.source}) overrides '${existing.filePath}' (${existing.source}).`,
        );
        byName.set(skill.name, skill);
      } else {
        warnings.push(
          `Duplicate skill '${skill.name}': keeping '${existing.filePath}' (${existing.source}) over '${skill.filePath}' (${skill.source}).`,
        );
      }
    }
  }

  const skills = [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { skills, byName, scannedDirs, warnings };
}

export function matchSkillsForTicket(catalog, request = {}) {
  const normalizedFiles = (request.affectedFiles ?? []).map(normalizePosixPath).filter(Boolean);
  const normalizedHints = (request.riskHints ?? [])
    .map((hint) => String(hint).trim().toLowerCase())
    .filter(Boolean);
  const requestedRoles = request.roles && request.roles.length > 0 ? request.roles : undefined;
  const hasContextSignals = normalizedFiles.length > 0 || normalizedHints.length > 0;

  const scored = [];
  for (const skill of catalog.skills) {
    if (skill.disableModelInvocation) continue;

    let matchedRoles = [];
    if (requestedRoles) {
      if (skill.roles.length > 0) {
        matchedRoles = skill.roles.filter((r) => requestedRoles.includes(r));
        if (matchedRoles.length === 0) continue;
      }
    }

    const globResult = scoreGlobMatches(skill.fileGlobs, normalizedFiles);
    const tagResult = scoreTagMatches(skill.tags, normalizedHints);
    const hasDirectSignal = globResult.score > 0 || tagResult.score > 0;

    if (hasContextSignals) {
      const universalMandatory =
        skill.mode === "mandatory" &&
        skill.fileGlobs.length === 0 &&
        (skill.roles.length === 0 || matchedRoles.length > 0);
      if (!hasDirectSignal && !universalMandatory) continue;
    } else if (requestedRoles) {
      const roleRelevant =
        matchedRoles.length > 0 || (skill.mode === "mandatory" && skill.roles.length === 0);
      if (!roleRelevant) continue;
    }

    const reasons = [...globResult.reasons, ...tagResult.reasons];
    let score = globResult.score + tagResult.score;
    if (matchedRoles.length > 0) {
      score += 10;
      reasons.push(`role:${matchedRoles.join(",")}`);
    }
    score += PRIORITY_BOOST[skill.priority];
    if (skill.priority === "high") reasons.push("priority:high");
    if (skill.mode === "mandatory") {
      score += 15;
      reasons.push("mode:mandatory");
    }

    scored.push({
      name: skill.name,
      description: skill.description,
      filePath: skill.filePath,
      delivery: skill.delivery,
      mode: skill.mode,
      priority: skill.priority,
      suggestedRoles: matchedRoles.length > 0 ? matchedRoles : [...skill.roles],
      score,
      reasons,
      conflictsWith: [...skill.conflictsWith],
      checkScripts: [...skill.checkScripts],
    });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.mode !== b.mode) return a.mode === "mandatory" ? -1 : 1;
    if (PRIORITY_RANK[b.priority] !== PRIORITY_RANK[a.priority]) {
      return PRIORITY_RANK[b.priority] - PRIORITY_RANK[a.priority];
    }
    return a.name.localeCompare(b.name);
  });

  let candidates = applyPerRoleCap(scored, requestedRoles, request.maxPerRole);
  if (typeof request.maxTotal === "number" && request.maxTotal >= 0) {
    candidates = candidates.slice(0, request.maxTotal);
  }

  const { conflicts, warnings } = detectCandidateConflicts(candidates);
  return { candidates, conflicts, warnings };
}

export function partitionSkillDelivery(selectedNames, catalog) {
  const nativeSkills = [];
  const injectedSkills = [];
  const mandatorySkills = [];
  const missingSkills = [];
  const seen = new Set();

  for (const rawName of selectedNames) {
    const name = String(rawName).trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);

    const skill = catalog.byName.get(name);
    if (!skill) {
      missingSkills.push(name);
      continue;
    }

    if (skill.delivery === "native") {
      nativeSkills.push(skill.name);
    } else {
      injectedSkills.push({
        name: skill.name,
        description: skill.description,
        filePath: skill.filePath,
        mode: skill.mode,
        checkScripts: [...skill.checkScripts],
      });
    }

    if (skill.mode === "mandatory") {
      mandatorySkills.push({
        name: skill.name,
        filePath: skill.filePath,
        delivery: skill.delivery,
      });
    }
  }

  return { nativeSkills, injectedSkills, mandatorySkills, missingSkills };
}

export function buildInjectedSkillsBlock(partition) {
  if (!partition || partition.injectedSkills.length === 0) return "";
  const lines = [
    "<ticket_flow_skills>",
    "The following domain skills come from configured custom skill directories.",
    "Use `read_file` on their absolute SKILL.md paths as required (read all `mandatory` skills before making any changes):",
  ];
  for (const skill of partition.injectedSkills) {
    lines.push("");
    lines.push(`- **${skill.name}** (\`${skill.mode}\`)`);
    if (skill.description) lines.push(`  - Description: ${skill.description}`);
    lines.push(`  - Path: \`${skill.filePath}\``);
    if (skill.checkScripts.length > 0) {
      lines.push(`  - Check scripts: ${skill.checkScripts.map((s) => `\`${s}\``).join(", ")}`);
    }
  }
  lines.push("</ticket_flow_skills>");
  return lines.join("\n");
}

export function buildMandatoryChecklistPreamble(partition) {
  if (!partition || partition.mandatorySkills.length === 0) return "";
  const lines = [
    "<mandatory_skill_protocol>",
    "MANDATORY PRE-WORK PROTOCOL — DO NOT SKIP:",
    "1. Before editing code or issuing a review verdict, you MUST call `read_file` on every mandatory skill file listed below:",
  ];
  for (const skill of partition.mandatorySkills) {
    lines.push(`   - **${skill.name}** (${skill.delivery}): \`${skill.filePath}\``);
  }
  lines.push(
    "2. At the end of your final response, include a `## Mandatory Skill Checklist Receipt` section listing each mandatory skill above with explicit pass/verified notes confirming every required check was applied.",
    "</mandatory_skill_protocol>",
  );
  return lines.join("\n");
}
