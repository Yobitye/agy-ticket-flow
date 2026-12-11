import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { isPathWithinDir, safeRealpath } from "./config.mjs";
import { globToRegExp } from "./skill-index.mjs";

const DEFAULT_IGNORE_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  ".nuxt",
  "__pycache__",
  ".venv",
  "venv",
  "target",
]);

const SAFE_GIT_REF_RE =
  /^(?!-)(?:(?!\.\.)[A-Za-z0-9._/@^~-])+(?:\.{2,3}(?![.-])(?:(?!\.\.)[A-Za-z0-9._/@^~-])+)?$/;
const MAX_REGEX_QUERY_LENGTH = 256;
const MAX_UNBOUNDED_QUANTIFIERS = 2;
const MAX_TOTAL_REPEATING_QUANTIFIERS = 6;
const MAX_OPTIONAL_QUANTIFIERS = 8;
const MAX_ALTERNATION_BRANCHES = 6;
const MAX_BOUNDED_RANGE_UPPER = 32;
const MAX_BOUNDED_EXACT_COUNT = 64;
const MAX_GREP_FILE_BYTES = 512 * 1024;
export const MAX_GREP_LINE_CHARS = 2048;
const MAX_DIFF_CHARS = 120 * 1024;

const DISJOINT_SHORTHAND_PAIRS = new Set([
  "\\s|\\w",
  "\\w|\\s",
  "\\s|\\d",
  "\\d|\\s",
  "\\s|\\S",
  "\\S|\\s",
  "\\w|\\W",
  "\\W|\\w",
  "\\d|\\D",
  "\\D|\\d",
]);

function readQuantifierAt(pattern, pos) {
  if (pos >= pattern.length) return null;
  const ch = pattern[pos];
  if (ch === "*" || ch === "+") {
    const endIdx = pattern[pos + 1] === "?" ? pos + 2 : pos + 1;
    return {
      endIdx,
      isRepeating: true,
      isUnbounded: true,
      isOptional: false,
      isVariableRange: true,
    };
  }
  if (ch === "?") {
    const endIdx = pattern[pos + 1] === "?" ? pos + 2 : pos + 1;
    return {
      endIdx,
      isRepeating: false,
      isUnbounded: false,
      isOptional: true,
      isVariableRange: false,
    };
  }
  if (ch === "{") {
    const m = pattern.slice(pos).match(/^\{(\d+)(?:,(\d*))?\}(\??)/);
    if (m) {
      const min = Number(m[1]);
      const hasComma = m[0].includes(",");
      const maxStr = m[2];
      const max = hasComma ? (maxStr === "" ? Infinity : Number(maxStr)) : min;
      const isUnbounded = hasComma
        ? maxStr === "" || max > MAX_BOUNDED_RANGE_UPPER
        : min > MAX_BOUNDED_EXACT_COUNT;
      const isRepeating = hasComma ? (maxStr === "" ? true : max > 1) : min > 1;
      const isOptional = hasComma && min === 0 && max === 1;
      const isVariableRange = hasComma && (maxStr === "" || min !== max);
      return {
        endIdx: pos + m[0].length,
        isRepeating,
        isUnbounded,
        isOptional,
        isVariableRange,
      };
    }
  }
  return null;
}

function getLiteralAtomChar(atom) {
  if (typeof atom !== "string") return null;
  if (atom === "." || atom === "(group)" || atom.startsWith("[")) return null;
  if (atom.length === 1) return atom;
  if (atom.length === 2 && atom[0] === "\\") {
    const code = atom[1];
    if ("sSwWdDbB".includes(code)) return null;
    if (code === "t") return "\t";
    if (code === "n") return "\n";
    if (code === "r") return "\r";
    return code;
  }
  return null;
}

function atomsCanOverlap(atomA, atomB, flags) {
  if (!atomA || !atomB) return true;
  if (atomA === "." || atomB === "." || atomA === "(group)" || atomB === "(group)") {
    return true;
  }
  if (DISJOINT_SHORTHAND_PAIRS.has(`${atomA}|${atomB}`)) {
    return false;
  }
  const litA = getLiteralAtomChar(atomA);
  const litB = getLiteralAtomChar(atomB);
  if (litA !== null && litB !== null) {
    return flags.includes("i") ? litA.toLowerCase() === litB.toLowerCase() : litA === litB;
  }
  if (litA !== null) {
    try {
      return new RegExp(`^${atomB}$`, flags).test(litA);
    } catch {
      return true;
    }
  }
  if (litB !== null) {
    try {
      return new RegExp(`^${atomA}$`, flags).test(litB);
    } catch {
      return true;
    }
  }
  return true;
}

export function compileSafeRegex(pattern, flags = "") {
  if (pattern.length > MAX_REGEX_QUERY_LENGTH) {
    throw new Error(
      `Regex query exceeds maximum length of ${MAX_REGEX_QUERY_LENGTH} characters (ReDoS guard).`,
    );
  }

  let compiled;
  try {
    compiled = new RegExp(pattern, flags);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid regex pattern in flow_repo_grep: ${msg}`);
  }

  const groupStack = [];
  let unboundedCount = 0;
  let totalRepeatingCount = 0;
  let optionalCount = 0;
  let alternationCount = 0;
  let hasBackreference = false;
  let prevTokenWasBacktracking = false;
  let prevBacktrackingAtom = null;

  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];

    if (ch === "(") {
      groupStack.push({ hasQuantifier: false, hasAlternation: false });
      // Skip non-capturing/lookaround group header syntax (?..., e.g. (?:, (?=, (?!, (?<=, (?<!, (?<name>
      if (pattern[i + 1] === "?") {
        if (pattern[i + 2] === "<" && (pattern[i + 3] === "=" || pattern[i + 3] === "!")) {
          i += 3;
        } else if (pattern[i + 2] === "<") {
          const closeAngle = pattern.indexOf(">", i + 3);
          if (closeAngle !== -1) i = closeAngle;
        } else {
          i += 2;
        }
      }
      continue;
    }

    if (ch === "|") {
      alternationCount += 1;
      if (alternationCount > MAX_ALTERNATION_BRANCHES) {
        throw new Error(
          `Regex query rejected by ReDoS guard: at most ${MAX_ALTERNATION_BRANCHES} alternation operators are permitted.`,
        );
      }
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1].hasAlternation = true;
      }
      prevTokenWasBacktracking = false;
      prevBacktrackingAtom = null;
      continue;
    }

    if (ch === ")") {
      const frame = groupStack.pop();
      if (!frame) continue;
      const quant = readQuantifierAt(pattern, i + 1);
      if (quant) {
        if (quant.isOptional) {
          optionalCount += 1;
          if (optionalCount > MAX_OPTIONAL_QUANTIFIERS) {
            throw new Error(
              `Regex query rejected by ReDoS guard: at most ${MAX_OPTIONAL_QUANTIFIERS} optional quantifiers are permitted.`,
            );
          }
        }
        if (quant.isRepeating) {
          totalRepeatingCount += 1;
          if (totalRepeatingCount > MAX_TOTAL_REPEATING_QUANTIFIERS) {
            throw new Error(
              `Regex query rejected by ReDoS guard: at most ${MAX_TOTAL_REPEATING_QUANTIFIERS} repeating quantifiers are permitted.`,
            );
          }
        }
        if (quant.isRepeating && (frame.hasQuantifier || frame.hasAlternation)) {
          throw new Error(
            "Regex query rejected by ReDoS guard: nested quantifiers or quantified alternation are not permitted.",
          );
        }
        if (quant.isUnbounded) {
          unboundedCount += 1;
          if (unboundedCount > MAX_UNBOUNDED_QUANTIFIERS) {
            throw new Error(
              `Regex query rejected by ReDoS guard: at most ${MAX_UNBOUNDED_QUANTIFIERS} unbounded quantifiers are permitted.`,
            );
          }
        }
        if (quant.isUnbounded || quant.isVariableRange) {
          if (prevTokenWasBacktracking) {
            throw new Error(
              "Regex query rejected by ReDoS guard: adjacent variable-range or unbounded quantifiers are not permitted.",
            );
          }
          prevTokenWasBacktracking = true;
          prevBacktrackingAtom = "(group)";
        } else {
          prevTokenWasBacktracking = false;
          prevBacktrackingAtom = null;
        }
        i = quant.endIdx - 1;
      } else {
        prevTokenWasBacktracking = false;
        prevBacktrackingAtom = null;
      }
      if (groupStack.length > 0) {
        const parent = groupStack[groupStack.length - 1];
        if (quant || frame.hasQuantifier) parent.hasQuantifier = true;
        if (frame.hasAlternation) parent.hasAlternation = true;
      }
      continue;
    }

    if (ch === "^" || ch === "$") {
      prevTokenWasBacktracking = false;
      prevBacktrackingAtom = null;
      continue;
    }

    let atom = ch;
    let endAtomIdx = i;

    if (ch === "\\") {
      const next = pattern[i + 1] ?? "";
      endAtomIdx = Math.min(i + 1, pattern.length - 1);
      if (next >= "1" && next <= "9") {
        hasBackreference = true;
        const backrefQuant = readQuantifierAt(pattern, endAtomIdx + 1);
        if (backrefQuant) {
          throw new Error(
            "Regex query rejected by ReDoS guard: backreferences combined with quantifiers are not permitted.",
          );
        }
        prevTokenWasBacktracking = false;
        prevBacktrackingAtom = null;
        i = endAtomIdx;
        continue;
      }
      if (next === "b" || next === "B") {
        prevTokenWasBacktracking = false;
        prevBacktrackingAtom = null;
        i = endAtomIdx;
        continue;
      }
      atom = `\\${next}`;
    } else if (ch === "[") {
      let j = i + 1;
      while (j < pattern.length) {
        if (pattern[j] === "\\") {
          j += 2;
          continue;
        }
        if (pattern[j] === "]") break;
        j += 1;
      }
      endAtomIdx = Math.min(j, pattern.length - 1);
      atom = pattern.slice(i, endAtomIdx + 1);
    }

    const quant = readQuantifierAt(pattern, endAtomIdx + 1);
    if (quant) {
      if (quant.isOptional) {
        optionalCount += 1;
        if (optionalCount > MAX_OPTIONAL_QUANTIFIERS) {
          throw new Error(
            `Regex query rejected by ReDoS guard: at most ${MAX_OPTIONAL_QUANTIFIERS} optional quantifiers are permitted.`,
          );
        }
      }
      if (quant.isRepeating) {
        totalRepeatingCount += 1;
        if (totalRepeatingCount > MAX_TOTAL_REPEATING_QUANTIFIERS) {
          throw new Error(
            `Regex query rejected by ReDoS guard: at most ${MAX_TOTAL_REPEATING_QUANTIFIERS} repeating quantifiers are permitted.`,
          );
        }
      }
      if (groupStack.length > 0) {
        groupStack[groupStack.length - 1].hasQuantifier = true;
      }
      if (quant.isUnbounded) {
        unboundedCount += 1;
        if (unboundedCount > MAX_UNBOUNDED_QUANTIFIERS) {
          throw new Error(
            `Regex query rejected by ReDoS guard: at most ${MAX_UNBOUNDED_QUANTIFIERS} unbounded quantifiers are permitted.`,
          );
        }
      }
      if (quant.isUnbounded || quant.isVariableRange) {
        if (prevTokenWasBacktracking && atomsCanOverlap(prevBacktrackingAtom, atom, flags)) {
          throw new Error(
            "Regex query rejected by ReDoS guard: adjacent overlapping variable-range or unbounded quantifiers are not permitted.",
          );
        }
        prevTokenWasBacktracking = true;
        prevBacktrackingAtom = atom;
      } else {
        prevTokenWasBacktracking = false;
        prevBacktrackingAtom = null;
      }
      i = quant.endIdx - 1;
    } else {
      prevTokenWasBacktracking = false;
      prevBacktrackingAtom = null;
      i = endAtomIdx;
    }
  }

  if (hasBackreference && unboundedCount > 0) {
    throw new Error(
      "Regex query rejected by ReDoS guard: backreferences combined with quantifiers are not permitted.",
    );
  }

  return compiled;
}

function toPosixRel(rootReal, fullPath) {
  return path.relative(rootReal, fullPath).replace(/\\/g, "/");
}

/**
 * Lists repository-relative files safely within `cwd`, supporting optional glob/prefix filtering.
 */
export function listRepoFiles(cwd, options = {}) {
  const realRoot = safeRealpath(cwd);
  const maxFiles = Math.max(1, Math.min(2000, Math.floor(options.maxFiles ?? 300)));
  const maxDepth = Math.max(1, Math.min(16, Math.floor(options.maxDepth ?? 8)));
  const globRe = options.glob ? globToRegExp(options.glob) : null;
  const subDir = options.subdir ? path.resolve(realRoot, options.subdir) : realRoot;
  const realStart = safeRealpath(subDir);

  if (!isPathWithinDir(realStart, realRoot)) {
    throw new Error(`Requested subdir '${options.subdir}' escapes workspace root.`);
  }

  const results = [];
  let truncated = false;
  const visited = new Set();

  function walk(dir, depth) {
    if (truncated || depth > maxDepth) return;
    const realDir = safeRealpath(dir);
    if (!isPathWithinDir(realDir, realRoot) || visited.has(realDir)) return;
    visited.add(realDir);

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      if (truncated) return;
      if (DEFAULT_IGNORE_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      const realFull = safeRealpath(fullPath);
      if (!isPathWithinDir(realFull, realRoot)) continue;
      const realRel = toPosixRel(realRoot, realFull);
      if (realRel && realRel.split("/").some((seg) => DEFAULT_IGNORE_DIRS.has(seg))) continue;

      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const rel = toPosixRel(realRoot, fullPath);
        if (!globRe || globRe.test(rel)) {
          results.push(rel);
          if (results.length >= maxFiles) {
            truncated = true;
            return;
          }
        }
      } else if (entry.isSymbolicLink()) {
        let stat;
        try {
          stat = fs.statSync(realFull);
        } catch {
          continue; // Broken symlink
        }
        if (stat.isDirectory()) {
          walk(fullPath, depth + 1);
        } else if (stat.isFile()) {
          const rel = toPosixRel(realRoot, fullPath);
          if (!globRe || globRe.test(rel)) {
            results.push(rel);
            if (results.length >= maxFiles) {
              truncated = true;
              return;
            }
          }
        }
      }
    }
  }

  walk(realStart, 0);
  return { root: realRoot, files: results, count: results.length, truncated };
}

/**
 * Searches workspace files with a regex or literal query, returning exact `file:line` matches.
 */
export function grepRepoFiles(cwd, options = {}) {
  const query = String(options.query ?? "").trim();
  if (!query) throw new Error("flow_repo_grep requires a non-empty 'query'.");

  const isRegex = Boolean(options.isRegex);
  const caseSensitive = options.caseSensitive !== false;
  const flags = caseSensitive ? "" : "i";
  const matcher = isRegex
    ? compileSafeRegex(query, flags)
    : new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), flags);

  const maxMatches = Math.max(1, Math.min(500, Math.floor(options.maxMatches ?? 80)));
  const listing = listRepoFiles(cwd, {
    subdir: options.subdir,
    glob: options.glob,
    maxFiles: 1500,
    maxDepth: 12,
  });

  const matches = [];
  let truncated = false;

  for (const relFile of listing.files) {
    if (truncated) break;
    const absPath = path.join(listing.root, relFile);
    let stat;
    try {
      stat = fs.statSync(absPath);
    } catch {
      continue;
    }
    if (!stat.isFile() || stat.size > MAX_GREP_FILE_BYTES) continue;

    let buf;
    try {
      buf = fs.readFileSync(absPath);
    } catch {
      continue;
    }
    // Skip binary files containing NUL bytes
    if (buf.includes(0)) continue;

    const lines = buf.toString("utf8").split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      if (isRegex && lines[i].length > MAX_GREP_LINE_CHARS) continue;
      if (matcher.test(lines[i])) {
        matches.push({
          file: relFile,
          line: i + 1,
          location: `${relFile}:${i + 1}`,
          text: lines[i].slice(0, 300),
        });
        if (matches.length >= maxMatches) {
          truncated = true;
          break;
        }
      }
    }
  }

  return { query, isRegex, matches, count: matches.length, truncated };
}

/**
 * Produces a read-only Git diff (working tree + untracked summary, or an explicit ref range).
 */
export function getGitDiff(cwd, options = {}) {
  const realRoot = safeRealpath(cwd);
  const refRange = typeof options.refRange === "string" ? options.refRange.trim() : "";
  const stagedOnly = Boolean(options.stagedOnly);
  const pathFilter = typeof options.pathFilter === "string" ? options.pathFilter.trim() : "";

  if (refRange && (refRange.length > 256 || !SAFE_GIT_REF_RE.test(refRange))) {
    throw new Error(`Invalid git refRange '${refRange}'.`);
  }
  if (pathFilter && (pathFilter.startsWith("-") || pathFilter.includes("\0") || pathFilter.includes(".."))) {
    throw new Error(`Invalid pathFilter '${pathFilter}'.`);
  }

  const gitArgs = ["diff", "--no-color"];
  if (refRange) {
    gitArgs.push("--end-of-options", refRange);
  } else if (stagedOnly) {
    gitArgs.push("--cached");
  } else {
    gitArgs.push("HEAD");
  }
  if (pathFilter) {
    gitArgs.push("--", pathFilter);
  }

  let diffText = "";
  let fallbackUsed = false;
  try {
    diffText = execFileSync("git", gitArgs, {
      cwd: realRoot,
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (err) {
    // Handle unborn HEAD (initial commit not yet made) gracefully
    if (!refRange && !stagedOnly) {
      fallbackUsed = true;
      diffText = execFileSync("git", ["diff", "--no-color", ...(pathFilter ? ["--", pathFilter] : [])], {
        cwd: realRoot,
        encoding: "utf8",
        maxBuffer: 8 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } else {
      const msg = err?.stderr ? String(err.stderr).trim() : err instanceof Error ? err.message : String(err);
      throw new Error(`git diff failed: ${msg}`);
    }
  }

  let untrackedFiles = [];
  if (!refRange) {
    try {
      const untrackedOut = execFileSync(
        "git",
        ["ls-files", "--others", "--exclude-standard", ...(pathFilter ? ["--", pathFilter] : [])],
        { cwd: realRoot, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
      );
      untrackedFiles = untrackedOut.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
    } catch {
      untrackedFiles = [];
    }
  }

  const truncated = diffText.length > MAX_DIFF_CHARS;
  const outputDiff = truncated
    ? `${diffText.slice(0, MAX_DIFF_CHARS)}\n\n... [diff truncated at ${MAX_DIFF_CHARS} chars; narrow with pathFilter] ...`
    : diffText;

  return {
    root: realRoot,
    refRange: refRange || (stagedOnly ? "--cached" : fallbackUsed ? "working-tree" : "HEAD"),
    diff: outputDiff,
    truncated,
    untrackedFiles,
  };
}
