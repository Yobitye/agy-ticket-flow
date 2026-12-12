// Lightweight shared guard-store matcher, MCP/workflow surface classifier, and
// state-path resolver used by both the zero-policy-import fast path in `hooks/guard.mjs`
// and the full policy engine in `core/guard-policy.mjs`.
//
// IMPORTANT: Must remain strictly lightweight and NEVER import `guard-policy.mjs`,
// `mission-state.mjs`, `plan-validator.mjs`, `skill-index.mjs`, or `yaml-lite.mjs`
// so ordinary non-ticket-flow hook invocations avoid cold-starting the full engine.

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  computeWorkspaceHash,
  expandHomePath,
  getAntigravityConfigDir,
  getTicketFlowStateRoot,
  isPathWithinDir,
  safeRealpath,
} from "./config.mjs";

export {
  computeWorkspaceHash,
  expandHomePath,
  getAntigravityConfigDir,
  getTicketFlowStateRoot,
  isPathWithinDir,
  safeRealpath,
};

export const TICKET_FLOW_RO_SERVERS = new Set([
  "ticket-flow_tf-ro",
  "tf-ro",
  "ticket-flow-ro",
]);

export const TICKET_FLOW_CTL_SERVERS = new Set([
  "ticket-flow_tf-ctl",
  "tf-ctl",
  "ticket-flow-ctl",
]);

export const TICKET_FLOW_MCP_SERVERS = new Set([
  ...TICKET_FLOW_RO_SERVERS,
  ...TICKET_FLOW_CTL_SERVERS,
]);

export const KNOWN_MCP_SERVER_PREFIXES = [
  "ticket-flow_tf-ro",
  "ticket-flow_tf-ctl",
  "ticket-flow-ro",
  "ticket-flow-ctl",
  "tf-ro",
  "tf-ctl",
];

export const TICKET_FLOW_RO_TOOLS = new Set([
  "flow_resolve_config",
  "flow_normalize_ticket",
  "flow_match_skills",
  "flow_validate_plan",
  "flow_arbiter_findings",
  "flow_prepare_args",
  "flow_guard_status",
  "flow_repo_files",
  "flow_repo_grep",
  "flow_git_diff",
  "flow_check_git_clean",
]);

export const TICKET_FLOW_CTL_TOOLS = new Set([
  "flow_mission_state",
  "flow_guard_control",
]);

export const TICKET_FLOW_MCP_TOOLS = new Set([
  ...TICKET_FLOW_RO_TOOLS,
  ...TICKET_FLOW_CTL_TOOLS,
]);

export const TICKET_FLOW_WORKFLOW_ARG_KEYS = new Set([
  "hitl",
  "hitlFloor",
  "sessionKey",
  "preReviewCommands",
  "planApproved",
  "approvedPlanDigest",
  "missionId",
  "enablePlanRedteam",
  "enablePlanRedteamFor",
  "maxDynamicSkills",
  "skillCatalogSummary",
  "injectedSkillsBlock",
  "injectedSkillsByRole",
  "nativeSkillsByRole",
  "slots",
  "redteamMode",
  "trusted",
]);

export const TICKET_FLOW_MENTION_RE = /(?:ticket[-_]flow|agy-ticket-flow)/i;

const HOME_DOT_TOKEN_RE = /^\/\.(?!\.?(?:\/|$))/;
const QUOTED_SEG_SRC = "(?:'[^']{1,256}'|\"[^\"]{1,256}\")";
const SCRIPT_HOME_EXPR_SRC =
  "(?:process\\.env(?:\\.HOME|\\[\\s*['\"]HOME['\"]\\s*\\])|os\\.environ(?:\\[\\s*['\"]HOME['\"]\\s*\\]|\\.get\\(\\s*['\"]HOME['\"][^)]*\\))|os\\.getenv\\(\\s*['\"]HOME['\"][^)]*\\)|(?:(?:require\\(\\s*['\"]os['\"]\\s*\\)|os)\\.)?homedir\\(\\s*\\)|(?:pathlib\\.)?Path\\.home\\(\\s*\\)|(?:os\\.path\\.)?expanduser\\(\\s*['\"]~['\"]\\s*\\))";
const SCRIPT_HOME_TEMPLATE_RE = new RegExp(`\\$\\{\\s*${SCRIPT_HOME_EXPR_SRC}\\s*\\}`, "g");
const SCRIPT_HOME_FSTRING_RE = new RegExp(`\\{\\s*${SCRIPT_HOME_EXPR_SRC}\\s*\\}`, "g");
const SCRIPT_HOME_PLUS_CONCAT_RE = new RegExp(
  `${SCRIPT_HOME_EXPR_SRC}((?:\\s*\\+\\s*${QUOTED_SEG_SRC})+)`,
  "g",
);
const SCRIPT_HOME_SLASH_JOIN_RE = new RegExp(
  `${SCRIPT_HOME_EXPR_SRC}((?:\\s*\\/\\s*${QUOTED_SEG_SRC})+)`,
  "g",
);
const SCRIPT_HOME_JOIN_RE = new RegExp(
  `(?:(?:[A-Za-z_$][A-Za-z0-9_$.]*|require\\(\\s*['"]path['\"]\\s*\\))\\.join\\s*\\(\\s*${SCRIPT_HOME_EXPR_SRC}((?:\\s*,\\s*${QUOTED_SEG_SRC})+)\\s*\\)|${SCRIPT_HOME_EXPR_SRC}\\s*\\.joinpath\\s*\\(\\s*(${QUOTED_SEG_SRC}(?:\\s*,\\s*${QUOTED_SEG_SRC})*)\\s*\\))`,
  "g",
);
const SCRIPT_HOME_BARE_RE = new RegExp(SCRIPT_HOME_EXPR_SRC, "g");
const SCRIPT_HAS_HOME_REF_RE = /\b(?:HOME|homedir|expanduser)\b|\bPath\.home\b/;
const SCRIPT_VAR_JOIN_RE = new RegExp(
  `(?:[A-Za-z_$][A-Za-z0-9_$.]*|require\\(\\s*['"]path['"]\\s*\\))\\.join\\s*\\(\\s*([A-Za-z_$][A-Za-z0-9_$]*)\\s*,\\s*(${QUOTED_SEG_SRC}(?:\\s*,\\s*${QUOTED_SEG_SRC})*)\\s*\\)|([A-Za-z_$][A-Za-z0-9_$]*)\\s*(?:\\.joinpath\\s*\\(\\s*(${QUOTED_SEG_SRC}(?:\\s*,\\s*${QUOTED_SEG_SRC})*)\\s*\\)|((?:\\s*\\/\\s*${QUOTED_SEG_SRC})+)|((?:\\s*\\+\\s*${QUOTED_SEG_SRC})+))`,
  "g",
);
const NON_HOME_VAR_NAMES = new Set(["cwd", "getcwd", "__dirname", "__filename", "root", "repo"]);

const CURRENT_USERNAME = (() => {
  try {
    return os.userInfo().username || process.env.USER || "";
  } catch {
    return process.env.USER || "";
  }
})();

/**
 * Resolves the canonical workspace-scoped guard state path:
 * `<stateRoot>/guard/<workspaceHash>.json`.
 * Ignores conversationId and artifactDirectoryPath so main session, subagents,
 * and workflow agents share a single canonical guard state per workspace.
 */
export function resolveGuardStatePath(cwdOrOptions, options = {}) {
  let opts = options && typeof options === "object" ? options : {};
  let first = cwdOrOptions;
  if (first && typeof first === "object") {
    opts = { ...first, ...opts };
    first = opts.cwd;
  }
  if (opts.stateFile) return path.resolve(opts.stateFile);

  const workspaceDir =
    opts.cwd ||
    (typeof first === "string" &&
    (path.isAbsolute(first) ||
      first.includes("/") ||
      first.includes("\\") ||
      first === "." ||
      first === "..")
      ? first
      : process.cwd());

  return path.join(getTicketFlowStateRoot(opts), "guard", `${computeWorkspaceHash(workspaceDir)}.json`);
}

export function extractWorkflowArgs(args) {
  if (args && typeof args.Args === "object" && args.Args !== null && !Array.isArray(args.Args)) {
    return args.Args;
  }
  if (args && typeof args.args === "object" && args.args !== null && !Array.isArray(args.args)) {
    return args.args;
  }
  return {};
}

/**
 * Detects whether a `run_workflow` call belongs to ticket-flow
 * (by script path, inline mention, or ticket-flow Args keys).
 */
export function isTicketFlowWorkflowCall(args, cwd, pkgRoot, options = {}) {
  const wfArgs = extractWorkflowArgs(args);
  for (const key of Object.keys(wfArgs)) {
    if (TICKET_FLOW_WORKFLOW_ARG_KEYS.has(key)) return true;
  }

  const scriptPath =
    typeof args?.ScriptPath === "string"
      ? args.ScriptPath.trim()
      : typeof args?.scriptPath === "string"
        ? args.scriptPath.trim()
        : "";
  if (scriptPath) {
    if (TICKET_FLOW_MENTION_RE.test(scriptPath)) return true;
    const workflowsDir = path.join(pkgRoot, "workflows");
    try {
      if (isPathWithinDir(path.resolve(cwd, expandHomePath(scriptPath)), workflowsDir)) {
        return true;
      }
    } catch {
      if (options.failClosedOnError) return true;
    }
  }

  const inlineScript =
    typeof args?.Script === "string"
      ? args.Script.trim()
      : typeof args?.script === "string"
        ? args.script.trim()
        : "";
  if (inlineScript && TICKET_FLOW_MENTION_RE.test(inlineScript)) {
    return true;
  }

  return false;
}

function parsePrefixedMcpName(rawName) {
  const rest = rawName.slice(4);
  for (const prefix of KNOWN_MCP_SERVER_PREFIXES) {
    if (rest.startsWith(`${prefix}_`) && rest.length > prefix.length + 1) {
      return {
        serverName: prefix,
        mcpTool: rest.slice(prefix.length + 1),
      };
    }
  }
  const sep = rest.indexOf("_");
  if (sep > 0) {
    return {
      serverName: rest.slice(0, sep),
      mcpTool: rest.slice(sep + 1),
    };
  }
  return {
    serverName: rest,
    mcpTool: "",
  };
}

/**
 * Unified parser for both `call_mcp_tool` and direct prefixed `mcp_<server>_<tool>` tool calls.
 * Normalizes server aliases (`ticket-flow_tf-ro`/`tf-ro`/`ticket-flow-ro`,
 * `ticket-flow_tf-ctl`/`tf-ctl`/`ticket-flow-ctl`) and prefixed `ToolName` values,
 * while failing closed on mismatched server prefixes.
 */
export function parseMcpToolCall(toolName, args) {
  const safeArgs = args && typeof args === "object" && !Array.isArray(args) ? args : {};
  const trimmedName = String(toolName ?? "").trim();

  if (trimmedName === "call_mcp_tool") {
    let serverName = String(safeArgs.ServerName ?? safeArgs.serverName ?? "").trim();
    let mcpTool = String(safeArgs.ToolName ?? safeArgs.toolName ?? "").trim();
    const mcpArgs =
      safeArgs.Arguments && typeof safeArgs.Arguments === "object" && !Array.isArray(safeArgs.Arguments)
        ? safeArgs.Arguments
        : safeArgs.arguments && typeof safeArgs.arguments === "object" && !Array.isArray(safeArgs.arguments)
          ? safeArgs.arguments
          : {};
    let serverMismatch = false;

    if (mcpTool.startsWith("mcp_")) {
      const parsed = parsePrefixedMcpName(mcpTool);
      if (!parsed.mcpTool) {
        serverMismatch = true;
      } else {
        if (!serverName) {
          serverName = parsed.serverName;
        } else if (
          parsed.serverName &&
          parsed.serverName !== serverName &&
          !(
            (TICKET_FLOW_RO_SERVERS.has(serverName) && TICKET_FLOW_RO_SERVERS.has(parsed.serverName)) ||
            (TICKET_FLOW_CTL_SERVERS.has(serverName) && TICKET_FLOW_CTL_SERVERS.has(parsed.serverName))
          )
        ) {
          serverMismatch = true;
        }
        mcpTool = parsed.mcpTool;
      }
    }

    const isRoServer = !serverMismatch && TICKET_FLOW_RO_SERVERS.has(serverName);
    const isCtlServer = !serverMismatch && TICKET_FLOW_CTL_SERVERS.has(serverName);
    const isPluginServer = isRoServer || isCtlServer;
    const isPluginMcp =
      isPluginServer || (!serverMismatch && !serverName && TICKET_FLOW_MCP_TOOLS.has(mcpTool));
    const canCtlHandshake =
      !serverMismatch && (isCtlServer || (!serverName && mcpTool === "flow_guard_control"));

    return {
      isMcp: true,
      isDirectPrefixed: false,
      serverName,
      mcpTool,
      mcpArgs,
      serverMismatch,
      isRoServer,
      isCtlServer,
      isPluginServer,
      isPluginMcp,
      canCtlHandshake,
    };
  }

  if (trimmedName.startsWith("mcp_")) {
    const parsed = parsePrefixedMcpName(trimmedName);
    const serverName = parsed.serverName;
    const mcpTool = parsed.mcpTool;
    // Require exact RO/CTL tool membership so third-party servers with colliding prefixes
    // (e.g. `mcp_tf-ro_ops_delete_all`) are NEVER misclassified as trusted plugin RO/CTL tools.
    const isRoServer = TICKET_FLOW_RO_SERVERS.has(serverName) && TICKET_FLOW_RO_TOOLS.has(mcpTool);
    const isCtlServer = TICKET_FLOW_CTL_SERVERS.has(serverName) && TICKET_FLOW_CTL_TOOLS.has(mcpTool);
    const isPluginServer = isRoServer || isCtlServer;
    return {
      isMcp: true,
      isDirectPrefixed: true,
      serverName,
      mcpTool,
      mcpArgs: safeArgs,
      serverMismatch: false,
      isRoServer,
      isCtlServer,
      isPluginServer,
      isPluginMcp: isPluginServer,
      canCtlHandshake: isCtlServer,
    };
  }

  return null;
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function buildHomeRelativeCandidates(absPath) {
  const home = os.homedir().replace(/\\/g, "/").replace(/\/+$/, "");
  const norm = absPath.replace(/\\/g, "/");
  if (!home || !norm.startsWith(`${home}/`)) return [];
  const rel = norm.slice(home.length + 1);
  return [`~/${rel}`, `$HOME/${rel}`, `\${HOME}/${rel}`];
}

function collectPathCandidates(targetPath) {
  if (!targetPath) return [];
  const resolved = path.resolve(targetPath).replace(/\\/g, "/");
  const real = safeRealpath(targetPath).replace(/\\/g, "/");
  const out = new Set([resolved, real]);
  for (const p of [resolved, real]) {
    for (const homeVar of buildHomeRelativeCandidates(p)) {
      out.add(homeVar);
    }
  }
  return [...out].filter(Boolean);
}

export function textMatchesPathCandidate(text, candidate) {
  if (!candidate || !text.includes(candidate)) return false;
  const re = new RegExp(`(?:^|[^A-Za-z0-9._-])${escapeRegExp(candidate)}(?=$|[^A-Za-z0-9._-])`);
  return re.test(text);
}

export function textMatchesExactDirCandidate(text, candidate) {
  if (!candidate || !text.includes(candidate)) return false;
  const re = new RegExp(
    `(?:^|[^A-Za-z0-9._/-])${escapeRegExp(candidate)}(?:\\/+)?(?=$|[^A-Za-z0-9._/-])`,
  );
  return re.test(text);
}

function extractQuotedSegments(rawText) {
  const segs = [];
  const qRe = /'([^']+)'|"([^"]+)"/g;
  let m;
  while ((m = qRe.exec(rawText)) !== null) {
    segs.push(m[1] ?? m[2]);
  }
  return segs;
}

function joinQuotedSegmentsWithHome(homeDirSlash, rawText, { requireLeadingDot = false, concat = false } = {}) {
  const segs = extractQuotedSegments(rawText);
  if (segs.length === 0) return null;
  if (requireLeadingDot && !/^[/\\]?\./.test(segs[0])) return null;
  const base = homeDirSlash.replace(/\/+$/, "");
  if (concat) {
    const tail = segs.map((s) => s.replace(/\\/g, "/")).join("");
    const combined = tail.startsWith("/") ? `${base}${tail}` : `${base}/${tail}`;
    return ` ${path.posix.normalize(combined)} `;
  }
  const joined = path.posix.join(base, ...segs.map((s) => s.replace(/\\/g, "/")));
  return ` ${joined} `;
}

function expandScriptHomePaths(cmd, homeDirSlash) {
  if (!SCRIPT_HAS_HOME_REF_RE.test(cmd)) return cmd;
  let out = cmd
    .replace(SCRIPT_HOME_TEMPLATE_RE, homeDirSlash)
    .replace(SCRIPT_HOME_FSTRING_RE, homeDirSlash)
    .replace(SCRIPT_HOME_JOIN_RE, (full, joinArgs, joinpathArgs) => {
      const joined = joinQuotedSegmentsWithHome(homeDirSlash, joinArgs || joinpathArgs);
      return joined ?? full;
    })
    .replace(SCRIPT_HOME_PLUS_CONCAT_RE, (full, tail) => {
      const joined = joinQuotedSegmentsWithHome(homeDirSlash, tail, { concat: true });
      return joined ?? full;
    })
    .replace(SCRIPT_HOME_SLASH_JOIN_RE, (full, tail) => {
      const joined = joinQuotedSegmentsWithHome(homeDirSlash, tail);
      return joined ?? full;
    })
    .replace(SCRIPT_HOME_BARE_RE, ` ${homeDirSlash} `);
  out = out.replace(SCRIPT_VAR_JOIN_RE, (full, v1, a1, v2, a2, a3, a4) => {
    const varName = v1 || v2 || "";
    if (!varName || NON_HOME_VAR_NAMES.has(varName.toLowerCase())) return full;
    const joined = joinQuotedSegmentsWithHome(homeDirSlash, a1 || a2 || a3 || a4 || "", {
      requireLeadingDot: true,
      concat: Boolean(a4),
    });
    return joined ?? full;
  });
  return out;
}

export function isProtectedStateWriteTarget(absTarget, stateRoot, stateFile, userConfigPath) {
  const guardDir = path.join(stateRoot, "guard");
  const missionsDir = path.join(stateRoot, "missions");
  const artifactsDir = path.join(stateRoot, "artifacts");
  const realTarget = safeRealpath(absTarget);

  if (stateFile && realTarget === safeRealpath(stateFile)) return true;
  if (userConfigPath && realTarget === safeRealpath(userConfigPath)) return true;
  if (isPathWithinDir(realTarget, guardDir) || isPathWithinDir(realTarget, missionsDir)) {
    return true;
  }
  if (isPathWithinDir(realTarget, stateRoot)) {
    const realArtifacts = safeRealpath(artifactsDir);
    const strictlyInsideArtifacts =
      isPathWithinDir(realTarget, realArtifacts) && realTarget !== realArtifacts;
    if (!strictlyInsideArtifacts) return true;
  }
  return false;
}

function expandHomeOrEnvHome(rawPath) {
  const trimmed = String(rawPath ?? "").trim();
  if (trimmed === "$HOME" || trimmed === "${HOME}") return os.homedir();
  if (trimmed.startsWith("$HOME/") || trimmed.startsWith("$HOME\\")) {
    return path.join(os.homedir(), trimmed.slice(6));
  }
  if (trimmed.startsWith("${HOME}/") || trimmed.startsWith("${HOME}\\")) {
    return path.join(os.homedir(), trimmed.slice(8));
  }
  const homeBraceMatch = trimmed.match(/^\$\{HOME(?::?[-=?][^}]*|%%?\/?|##?)\}(?:[/\\](.*))?$/);
  if (homeBraceMatch) {
    return homeBraceMatch[1] ? path.join(os.homedir(), homeBraceMatch[1]) : os.homedir();
  }
  if (CURRENT_USERNAME) {
    const tildeUser = `~${CURRENT_USERNAME}`;
    if (trimmed === tildeUser) return os.homedir();
    if (trimmed.startsWith(`${tildeUser}/`) || trimmed.startsWith(`${tildeUser}\\`)) {
      return path.join(os.homedir(), trimmed.slice(tildeUser.length + 1));
    }
  }
  return expandHomePath(trimmed);
}

function normalizeBraceRanges(pattern) {
  return pattern.replace(
    /\{([A-Za-z])\.\.([A-Za-z])(?:\.\.-?\d+)?\}|\{(-?\d+)\.\.(-?\d+)(?:\.\.-?\d+)?\}/g,
    (_match, c1, c2) => {
      if (c1 && c2) {
        const sameCase =
          (c1 >= "a" && c1 <= "z" && c2 >= "a" && c2 <= "z") ||
          (c1 >= "A" && c1 <= "Z" && c2 >= "A" && c2 <= "Z");
        if (sameCase) {
          const lo = c1 <= c2 ? c1 : c2;
          const hi = c1 <= c2 ? c2 : c1;
          return `[${lo}-${hi}]`;
        }
        return "*";
      }
      return "*";
    },
  );
}

function findFirstExpandableBrace(str) {
  for (let open = 0; open < str.length; open += 1) {
    if (str[open] !== "{") continue;
    let depth = 0;
    const parts = [];
    let segStart = open + 1;
    for (let i = open; i < str.length; i += 1) {
      if (str[i] === "{") depth += 1;
      else if (str[i] === "}") {
        depth -= 1;
        if (depth === 0) {
          parts.push(str.slice(segStart, i));
          if (parts.length > 1) {
            return { open, close: i, parts };
          }
          break;
        }
      } else if (str[i] === "," && depth === 1) {
        parts.push(str.slice(segStart, i));
        segStart = i + 1;
      }
    }
  }
  return null;
}

function isEscapingBracePart(part) {
  return (
    part.includes("..") ||
    part.startsWith("/") ||
    part.startsWith("\\") ||
    /[~$]/.test(part)
  );
}

function pushOverflowBraceVariants(cur, out, budget = 128) {
  const collapseBracesSimple = (str) => {
    let s = str;
    for (let pass = 0; pass < 32; pass += 1) {
      const rem = findFirstExpandableBrace(s);
      if (!rem) break;
      const remHasSlashOrEsc = rem.parts.some(
        (p) => isEscapingBracePart(p) || p.includes("/") || p.includes("\\"),
      );
      s = `${s.slice(0, rem.open)}${remHasSlashOrEsc ? "**" : "*"}${s.slice(rem.close + 1)}`;
    }
    return s;
  };

  const emitWithParentDepthProbes = (candidate) => {
    out.push(candidate);
    // If ** precedes .. (e.g. ./**/**/../../../../../state), also test progressive .. tails directly
    const norm = candidate.replace(/\\/g, "/");
    const ddIdx = norm.indexOf("..");
    const dsIdx = norm.indexOf("**");
    if (ddIdx !== -1 && dsIdx !== -1 && dsIdx < ddIdx) {
      let tail = norm.slice(ddIdx);
      out.push(tail);
      for (let i = 0; i < 32 && tail.startsWith("../"); i += 1) {
        tail = tail.slice(3);
        if (tail) out.push(tail);
      }
    }
  };

  const work = [cur];
  while (work.length > 0) {
    const item = work.shift();
    const found = findFirstExpandableBrace(item);
    if (!found) {
      emitWithParentDepthProbes(item);
      continue;
    }
    const prefix = item.slice(0, found.open);
    const suffix = item.slice(found.close + 1);
    const escapingParts = [];
    const seenEscaping = new Set();
    let hasPlain = false;
    let hasLocalSlash = false;
    let hasEmpty = false;
    let hasDot = false;
    for (const part of found.parts) {
      if (isEscapingBracePart(part)) {
        if (!seenEscaping.has(part)) {
          seenEscaping.add(part);
          escapingParts.push(part);
        }
      } else if (part === "") {
        hasEmpty = true;
      } else if (part === ".") {
        hasDot = true;
      } else if (part.includes("/") || part.includes("\\")) {
        hasLocalSlash = true;
      } else {
        hasPlain = true;
      }
    }

    const reducedBranches = [];
    if (hasPlain) reducedBranches.push("*");
    if (hasLocalSlash) reducedBranches.push("**");
    if (hasEmpty) reducedBranches.push("");
    if (hasDot) reducedBranches.push(".");
    // Never drop escaping branches (.., leading /, ~, $) on overflow
    reducedBranches.push(...escapingParts);
    if (reducedBranches.length === 0) reducedBranches.push("*");

    if (out.length + work.length + reducedBranches.length > budget) {
      // Budget exceeded: preserve trailing suffix on every escaping branch across all remaining groups
      let collapsed = item;
      const leftoverEscapes = [];
      const seenProbe = new Set();
      const recordEscape = (esc, rawTail) => {
        const collapsedTail = collapseBracesSimple(rawTail);
        const key = `${esc}\0${collapsedTail}`;
        if (seenProbe.has(key)) return;
        seenProbe.add(key);
        leftoverEscapes.push({ esc, collapsedTail });
      };
      for (const esc of escapingParts) {
        recordEscape(esc, suffix);
      }
      for (let pass = 0; pass < 32; pass += 1) {
        const rem = findFirstExpandableBrace(collapsed);
        if (!rem) break;
        const remTail = collapsed.slice(rem.close + 1);
        let remHasSlashOrEsc = false;
        for (const p of rem.parts) {
          if (isEscapingBracePart(p)) {
            remHasSlashOrEsc = true;
            recordEscape(p, remTail);
          } else if (p.includes("/") || p.includes("\\")) {
            remHasSlashOrEsc = true;
          }
        }
        collapsed = `${collapsed.slice(0, rem.open)}${remHasSlashOrEsc ? "**" : "*"}${remTail}`;
      }
      emitWithParentDepthProbes(collapsed);
      for (const { esc, collapsedTail } of leftoverEscapes) {
        emitWithParentDepthProbes(`${esc}${collapsedTail}`);
        if (esc.includes("..")) {
          emitWithParentDepthProbes(`**/${esc}${collapsedTail}`);
        }
      }
      continue;
    }
    for (const branch of reducedBranches) {
      work.push(`${prefix}${branch}${suffix}`);
    }
  }
}

export function expandBracesLimited(pattern, max = 32) {
  const normalized = normalizeBraceRanges(pattern);
  if (!normalized.includes("{")) return [normalized];
  const queue = [normalized];
  const out = [];
  let overflowed = false;
  while (queue.length > 0) {
    const cur = queue.shift();
    const found = findFirstExpandableBrace(cur);
    if (!found) {
      out.push(cur);
      if (out.length >= max && queue.length > 0) {
        overflowed = true;
        break;
      }
      continue;
    }
    if (out.length + queue.length + found.parts.length > max) {
      pushOverflowBraceVariants(cur, out);
      overflowed = true;
      continue;
    }
    const prefix = cur.slice(0, found.open);
    const suffix = cur.slice(found.close + 1);
    for (const part of found.parts) {
      queue.push(`${prefix}${part}${suffix}`);
    }
  }
  if (overflowed) {
    for (const leftover of queue) {
      pushOverflowBraceVariants(leftover, out);
    }
  }
  return [...new Set(out)];
}

function collectGlobPrefixes(fullPatternPosix) {
  const isAbs = fullPatternPosix.startsWith("/");
  const parts = fullPatternPosix.split("/").filter(Boolean);
  const prefixes = [];
  let seenGlob = false;
  for (let i = 0; i < parts.length; i += 1) {
    if (/[*?[]/.test(parts[i])) seenGlob = true;
    if (seenGlob) {
      prefixes.push((isAbs ? "/" : "") + parts.slice(0, i + 1).join("/"));
    }
  }
  if (prefixes.length === 0) prefixes.push(fullPatternPosix);
  return prefixes;
}

function stripShellSplices(input) {
  let cur = input;
  for (let pass = 0; pass < 6; pass += 1) {
    const next = cur
      .replace(/\$'([^']*)'/g, "$1")
      .replace(/\$"([^"]*)"/g, "$1")
      .replace(/\$\{[^{}]*\}/g, "")
      .replace(/\$\([^()]*\)/g, "")
      .replace(/`[^`]*`/g, "")
      .replace(/\$(?:[A-Za-z_][A-Za-z0-9_]*|[0-9@*#?!$-])/g, "");
    if (next === cur) break;
    cur = next;
  }
  return cur;
}

function expandDefaultShellSplices(input) {
  let cur = input;
  for (let pass = 0; pass < 6; pass += 1) {
    const next = cur.replace(
      /\$\{(?:[A-Za-z_][A-Za-z0-9_]*|[0-9]+|[@*#?!$-]):?[-=+]([^{}]*)\}/g,
      "$1",
    );
    if (next === cur) break;
    cur = next;
  }
  return stripShellSplices(cur);
}

export function shellGlobToRegExp(pattern) {
  if (pattern.length > 512) return null;
  let regex = "^";
  let i = 0;
  const len = pattern.length;
  while (i < len) {
    const ch = pattern[i];
    if (ch === "*") {
      let stars = 0;
      while (i < len && pattern[i] === "*") {
        stars += 1;
        i += 1;
      }
      regex += stars >= 2 ? ".*" : "[^/]*";
      continue;
    }
    if (ch === "?") {
      regex += "[^/]";
      i += 1;
      continue;
    }
    if (ch === "[") {
      let j = i + 1;
      let hasPosixClass = false;
      if (j < len && (pattern[j] === "!" || pattern[j] === "^")) j += 1;
      if (j < len && pattern[j] === "]") j += 1;
      while (j < len && pattern[j] !== "]") {
        if (
          pattern[j] === "[" &&
          j + 1 < len &&
          (pattern[j + 1] === ":" || pattern[j + 1] === "=" || pattern[j + 1] === ".")
        ) {
          const marker = pattern[j + 1];
          const closeClass = pattern.indexOf(`${marker}]`, j + 2);
          if (closeClass !== -1) {
            hasPosixClass = true;
            j = closeClass + 2;
            continue;
          }
        }
        j += 1;
      }
      if (j < len && pattern[j] === "]") {
        if (hasPosixClass) {
          regex += "[^/]";
        } else {
          let body = pattern.slice(i + 1, j);
          if (body.startsWith("!")) body = `^${body.slice(1)}`;
          body = body.replace(/\\/g, "\\\\");
          regex += `[${body}]`;
        }
        i = j + 1;
        continue;
      }
    }
    regex += ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    i += 1;
  }
  regex += "$";
  try {
    return new RegExp(regex);
  } catch {
    return null;
  }
}

function resolveGlobPatternPosix(rawPat, baseDir) {
  const expanded = expandHomeOrEnvHome(rawPat).replace(/\\/g, "/");
  const globIdx = expanded.search(/[*?[]/);
  if (globIdx === -1) {
    const abs = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(baseDir, expanded);
    return safeRealpath(abs).replace(/\\/g, "/").replace(/\/+$/, "");
  }
  const beforeGlob = expanded.slice(0, globIdx);
  const lastSlash = beforeGlob.lastIndexOf("/");
  let realPrefix;
  let tail;
  if (lastSlash >= 0) {
    const dirPart = lastSlash === 0 ? "/" : beforeGlob.slice(0, lastSlash);
    tail = expanded.slice(lastSlash + 1);
    const absPrefix = path.isAbsolute(dirPart)
      ? path.resolve(dirPart)
      : path.resolve(baseDir, dirPart);
    realPrefix = safeRealpath(absPrefix).replace(/\\/g, "/").replace(/\/+$/, "");
  } else {
    tail = expanded;
    realPrefix = safeRealpath(baseDir).replace(/\\/g, "/").replace(/\/+$/, "");
  }
  const combined = realPrefix ? `${realPrefix}/${tail}` : `/${tail}`;
  return path.posix.normalize(combined).replace(/\/+$/, "");
}

function collectNonTrivialAncestors(targetRealPath, trivialRoots, realCwd) {
  const out = [];
  let cursor = targetRealPath;
  while (cursor) {
    if (trivialRoots.has(cursor) || isPathWithinDir(realCwd, cursor)) {
      break;
    }
    out.push(cursor.replace(/\\/g, "/").replace(/\/+$/, ""));
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  return out;
}

function collectCommandBaseDirs(variants, cwd) {
  const dirs = new Set([cwd]);
  const cdRe =
    /(?:^|[;&|({!\n]|\b(?:then|do|else|time(?:\s+-p)?)\b)\s*(?:(?:builtin|command)(?:\s+-[pvV]+)*(?:\s+--)?\s+)*(?:cd|pushd)(?:\s+(?:-[LP@e]+\s+)*(?:--\s+)?([^\s;&|()}'"`]+|"(?:[^"\\]|\\.)*"|'(?:[^']*)')|\s*(?=$|[;&|)}\n]))/g;
  const envChdirRe =
    /\benv\b[^\n;&|]*?(?:-[A-Za-z]*C\s*|--chdir(?:\s+|=))([^\s;&|()}'"`]+|"(?:[^"\\]|\\.)*"|'(?:[^']*)')/g;
  const scriptChdirRe = /\bchdir\s*\(\s*([^\s),;]+|"(?:[^"\\]|\\.)*"|'(?:[^']*)')\s*\)/g;
  for (const text of variants) {
    let curDir = cwd;
    cdRe.lastIndex = 0;
    let m;
    while ((m = cdRe.exec(text)) !== null) {
      const rawArg = m[1];
      if (!rawArg) {
        curDir = os.homedir();
        dirs.add(curDir);
        continue;
      }
      const unquoted = rawArg.replace(/^['"]|['"]$/g, "").trim();
      if (!unquoted || unquoted === "-") continue;
      if (unquoted === "--" || /^-[LP@e]+$/.test(unquoted)) {
        curDir = os.homedir();
        dirs.add(curDir);
        continue;
      }
      const expanded = expandHomeOrEnvHome(unquoted);
      const nextDir = path.isAbsolute(expanded)
        ? path.resolve(expanded)
        : path.resolve(curDir, expanded);
      curDir = nextDir;
      dirs.add(nextDir);
    }

    envChdirRe.lastIndex = 0;
    let em;
    while ((em = envChdirRe.exec(text)) !== null) {
      const unquoted = em[1].replace(/^['"]|['"]$/g, "").trim();
      if (!unquoted) continue;
      const expanded = expandHomeOrEnvHome(unquoted);
      if (path.isAbsolute(expanded)) {
        if (dirs.size < 64) dirs.add(path.resolve(expanded));
      } else {
        const baseSnapshot = [...dirs];
        for (const base of baseSnapshot) {
          if (dirs.size >= 64) break;
          dirs.add(path.resolve(base, expanded));
        }
      }
    }

    scriptChdirRe.lastIndex = 0;
    let sm;
    while ((sm = scriptChdirRe.exec(text)) !== null) {
      const unquoted = sm[1].replace(/^['"]|['"]$/g, "").trim();
      if (!unquoted) continue;
      const expanded = expandHomeOrEnvHome(unquoted);
      if (path.isAbsolute(expanded)) {
        if (dirs.size < 64) dirs.add(path.resolve(expanded));
      } else {
        const baseSnapshot = [...dirs];
        for (const base of baseSnapshot) {
          if (dirs.size >= 64) break;
          dirs.add(path.resolve(base, expanded));
        }
      }
    }
  }
  return [...dirs];
}

function classifySingleResolvedToken(rawToken, baseDir, ctx, stopOnContainer = false) {
  if (!rawToken || rawToken.startsWith("-")) return "none";
  if (rawToken.includes("\0")) return "strict";

  const hasGlobOrBrace = /[*?[{]/.test(rawToken);
  const hasSlashOrHome =
    rawToken.includes("/") ||
    rawToken.includes("\\") ||
    rawToken.startsWith("~") ||
    rawToken.startsWith("$HOME") ||
    rawToken.startsWith("${HOME}");
  if (
    !hasSlashOrHome &&
    !hasGlobOrBrace &&
    rawToken !== ".." &&
    rawToken !== "." &&
    !ctx.protectedBasenames.has(rawToken)
  ) {
    let isSymlink = false;
    try {
      isSymlink = fs.lstatSync(path.resolve(baseDir, rawToken)).isSymbolicLink();
    } catch {
      isSymlink = false;
    }
    if (!isSymlink) return "none";
  }

  let touched = false;
  const braceExpanded = hasGlobOrBrace ? expandBracesLimited(rawToken) : [rawToken];

  const classifyConcreteRealPath = (realTok) => {
    if (ctx.trivialRoots.has(realTok) || isPathWithinDir(ctx.realCwd, realTok)) {
      return "none";
    }
    if (
      realTok === ctx.realUserConfigPath ||
      (ctx.realStateFile && realTok === ctx.realStateFile) ||
      isPathWithinDir(realTok, ctx.realGuardDir) ||
      isPathWithinDir(realTok, ctx.realMissionsDir)
    ) {
      return "strict";
    }
    if (
      isPathWithinDir(realTok, ctx.realStateRoot) ||
      isPathWithinDir(ctx.realStateRoot, realTok) ||
      isPathWithinDir(ctx.realUserConfigPath, realTok) ||
      (ctx.protectAgyConfig && isPathWithinDir(ctx.realAgyConfigDir, realTok)) ||
      (ctx.protectGemini &&
        (realTok === ctx.realGeminiDir || isPathWithinDir(ctx.realGeminiDir, realTok)))
    ) {
      return "container";
    }
    return "none";
  };

  for (const item of braceExpanded) {
    const itemHasGlob = /[*?[]/.test(item);
    if (itemHasGlob) {
      const globPatternsToCheck = [resolveGlobPatternPosix(item, baseDir)];
      if (item.includes("**") && item.includes("..")) {
        for (let depth = 0; depth <= 16; depth += 1) {
          const fill = depth === 0 ? "" : Array.from({ length: depth }, () => "d").join("/");
          const probed = item.replace(/\*\*/g, fill).replace(/\/+/g, "/");
          globPatternsToCheck.push(resolveGlobPatternPosix(probed, baseDir));
        }
      }
      for (const fullPattern of new Set(globPatternsToCheck)) {
        if (!/[*?[]/.test(fullPattern)) {
          const probedCls = classifyConcreteRealPath(safeRealpath(fullPattern));
          if (probedCls === "strict") return "strict";
          if (probedCls === "container") {
            if (stopOnContainer) return "container";
            touched = true;
          }
          continue;
        }
        for (const prefixPat of collectGlobPrefixes(fullPattern)) {
          const re = shellGlobToRegExp(prefixPat);
          if (!re) {
            if (stopOnContainer) return "container";
            touched = true;
            continue;
          }
          if (ctx.strictGlobTargets.some((t) => re.test(t))) return "strict";
          if (ctx.containerGlobTargets.some((t) => re.test(t))) {
            if (stopOnContainer) return "container";
            touched = true;
          }
        }
      }
      // Also inspect non-glob directory prefix in case glob targets inside guard/missions/stateRoot
      const globIdx = item.search(/[*?[]/);
      const prefix = item.slice(0, globIdx);
      const slashIdx = Math.max(prefix.lastIndexOf("/"), prefix.lastIndexOf("\\"));
      const dirProbe =
        slashIdx > 0 ? prefix.slice(0, slashIdx) : slashIdx === 0 ? prefix.slice(0, 1) : null;
      if (dirProbe) {
        const expDir = expandHomeOrEnvHome(dirProbe);
        const absDir = path.isAbsolute(expDir)
          ? path.resolve(expDir)
          : path.resolve(baseDir, expDir);
        const realDir = safeRealpath(absDir);
        if (!ctx.trivialRoots.has(realDir) && !isPathWithinDir(ctx.realCwd, realDir)) {
          if (
            isPathWithinDir(realDir, ctx.realGuardDir) ||
            isPathWithinDir(realDir, ctx.realMissionsDir)
          ) {
            return "strict";
          }
          if (isPathWithinDir(realDir, ctx.realStateRoot)) {
            if (stopOnContainer) return "container";
            touched = true;
          }
        }
      }
      continue;
    }

    const expanded = expandHomeOrEnvHome(item);
    const abs = path.isAbsolute(expanded)
      ? path.resolve(expanded)
      : path.resolve(baseDir, expanded);
    const realTok = safeRealpath(abs);
    const cls = classifyConcreteRealPath(realTok);
    if (cls === "strict") return "strict";
    if (cls === "container") {
      if (stopOnContainer) return "container";
      touched = true;
    }
  }
  return touched ? "container" : "none";
}

export function classifyResolvedPathToken(
  rawToken,
  baseDirs,
  ctx,
  stopOnContainer = false,
  allowHomeDotCheck = true,
) {
  const dirs = Array.isArray(baseDirs) ? baseDirs : [baseDirs];
  const baseTokens =
    rawToken.includes(",") && !rawToken.includes("{")
      ? rawToken.split(",").filter(Boolean)
      : [rawToken];
  const subTokens = [];
  const seenSubTokens = new Set();
  const pushSubToken = (s) => {
    if (s && !seenSubTokens.has(s)) {
      seenSubTokens.add(s);
      subTokens.push(s);
    }
  };
  for (const tok of baseTokens) {
    pushSubToken(tok);
    if (tok.startsWith("-") && !tok.startsWith("--") && tok.length >= 3) {
      // Extract bundled short-option anchored paths (e.g. cp -ft../state/guard, tar -xC../state)
      const anchored = tok.match(/^-[A-Za-z]+((?:~|\$\{?HOME\b|\.\.?[/\\]|\/).*)$/);
      if (anchored && anchored[1]) {
        pushSubToken(anchored[1]);
      }
      // Also strip 1..6 leading short-flag letters when remainder is a path, glob/brace, dot-entry, or protected basename
      const maxFlagPrefix = Math.min(6, tok.length - 1);
      for (let k = 1; k <= maxFlagPrefix; k += 1) {
        if (!/[A-Za-z]/.test(tok[k])) break;
        const rem = tok.slice(k + 1);
        if (
          rem &&
          (rem.includes("/") ||
            rem.includes("\\") ||
            /[*?[{]/.test(rem) ||
            rem.startsWith(".") ||
            rem.startsWith("~") ||
            ctx.protectedBasenames.has(rem))
        ) {
          pushSubToken(rem);
        }
      }
    }
  }
  let touched = false;
  for (const tok of subTokens) {
    for (const dir of dirs) {
      const res = classifySingleResolvedToken(tok, dir, ctx, stopOnContainer);
      if (res === "strict") return "strict";
      if (res === "container") {
        if (stopOnContainer) return "container";
        touched = true;
      }
    }
    if (allowHomeDotCheck && HOME_DOT_TOKEN_RE.test(tok)) {
      const resHome = classifySingleResolvedToken(tok.slice(1), os.homedir(), ctx, stopOnContainer);
      if (resHome === "strict") return "strict";
      if (resHome === "container") {
        if (stopOnContainer) return "container";
        touched = true;
      }
    }
  }
  return touched ? "container" : "none";
}

export function tokenMentionsProtectedStore(token, cwd, protectedCandidates, checkCtx) {
  if (!token) return false;
  const norm = token.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/\.(?=\/|$)/g, "");
  if (/\bticket-flow-state\b/i.test(norm)) return true;
  const stateRootCands = Array.isArray(checkCtx?.stateRootCandidates)
    ? checkCtx.stateRootCandidates
    : Array.isArray(protectedCandidates)
      ? protectedCandidates
      : [];
  const exactDirCands = Array.isArray(checkCtx?.exactDirCandidates)
    ? checkCtx.exactDirCandidates
    : [];
  if (stateRootCands.some((cand) => textMatchesPathCandidate(norm, cand))) return true;
  if (exactDirCands.some((cand) => textMatchesExactDirCandidate(norm, cand))) return true;
  return classifyResolvedPathToken(token, [cwd], checkCtx, true) !== "none";
}

/**
 * Classifies whether a shell command references any protected guard/mission/config store
 * (`"strict"`), a protected parent/container path such as `<stateRoot>` / `.gemini`
 * (`"container"`, which callers may further vet against the safe `artifacts/` allowlist),
 * or neither (`"none"`).
 *
 * When `options.stopOnContainer === true` (fast path), short-circuits immediately on the
 * first `"container"` or `"strict"` hit while remaining provably equivalent to
 * `classifyCommandGuardStoreAccess(..., { stopOnContainer: false }).level !== "none"`.
 */
export function classifyCommandGuardStoreAccess(cmd, stateRoot, stateFile, options = {}) {
  const cwd = options.cwd || process.cwd();
  if (!cmd) {
    return {
      level: "none",
      cwd,
      protectedContainerCandidates: [],
      checkCtx: null,
    };
  }
  const stopOnContainer = options.stopOnContainer === true;

  const normalizedCmd = cmd.replace(/\\\r?\n/g, "");
  const deobfuscatedA = normalizedCmd.replace(/\\(.)/g, "$1").replace(/['"]/g, "");
  const deobfuscatedB = normalizedCmd.replace(/['"]/g, "").replace(/\\(.)/g, "$1");
  const homeDirSlash = os.homedir().replace(/\\/g, "/");
  const homeExpanded = normalizedCmd.replace(
    /\$(?:\{HOME(?::?[-=?][^}]*|%%?\/?|##?)\}|HOME\b)/g,
    homeDirSlash,
  );
  const scriptHomeExpanded = expandScriptHomePaths(homeExpanded, homeDirSlash);
  const deobfuscatedVars = stripShellSplices(homeExpanded)
    .replace(/\\(.)/g, "$1")
    .replace(/['"]/g, "");
  const deobfuscatedDefaults = expandDefaultShellSplices(homeExpanded)
    .replace(/\\(.)/g, "$1")
    .replace(/['"]/g, "");
  const rawVariantEntries = [
    { text: normalizedCmd, allowHomeDotCheck: true },
    { text: normalizedCmd.replace(/\\/g, "/"), allowHomeDotCheck: false },
    { text: deobfuscatedA, allowHomeDotCheck: true },
    { text: deobfuscatedA.replace(/\\/g, "/"), allowHomeDotCheck: false },
    { text: deobfuscatedB, allowHomeDotCheck: true },
    { text: deobfuscatedB.replace(/\\/g, "/"), allowHomeDotCheck: false },
    { text: homeExpanded, allowHomeDotCheck: true },
    { text: homeExpanded.replace(/\\/g, "/"), allowHomeDotCheck: false },
    { text: scriptHomeExpanded, allowHomeDotCheck: true },
    { text: scriptHomeExpanded.replace(/\\/g, "/"), allowHomeDotCheck: false },
    { text: deobfuscatedVars, allowHomeDotCheck: true },
    { text: deobfuscatedVars.replace(/\\/g, "/"), allowHomeDotCheck: false },
    { text: deobfuscatedDefaults, allowHomeDotCheck: true },
    { text: deobfuscatedDefaults.replace(/\\/g, "/"), allowHomeDotCheck: false },
  ];
  const variantEntries = [];
  const variantFlags = new Map();
  const pushVariant = (text, allowHomeDotCheck) => {
    const existing = variantFlags.get(text);
    if (existing !== undefined) {
      if (allowHomeDotCheck && !existing.allowHomeDotCheck) {
        existing.allowHomeDotCheck = true;
      }
      return;
    }
    const entry = { text, allowHomeDotCheck };
    variantFlags.set(text, entry);
    variantEntries.push(entry);
  };
  for (const { text: v, allowHomeDotCheck } of rawVariantEntries) {
    pushVariant(v, allowHomeDotCheck);
    const collapsed = v.replace(/\/+/g, "/").replace(/\/\.(?=\/|$)/g, "");
    pushVariant(collapsed, allowHomeDotCheck);
  }
  const variants = variantEntries.map((entry) => entry.text);

  const guardDir = path.join(stateRoot, "guard");
  const missionsDir = path.join(stateRoot, "missions");
  const agyConfigDir = getAntigravityConfigDir();
  const userConfigPath = options.userConfigPath
    ? path.resolve(expandHomePath(options.userConfigPath))
    : path.join(agyConfigDir, "ticket-flow.json");
  const agyParent = path.dirname(agyConfigDir);
  const geminiDir =
    path.basename(agyConfigDir) === "config" && path.basename(agyParent) === ".gemini"
      ? agyParent
      : path.join(os.homedir(), ".gemini");

  const realCwd = safeRealpath(cwd);
  const realStateRoot = safeRealpath(stateRoot);
  const realGuardDir = safeRealpath(guardDir);
  const realMissionsDir = safeRealpath(missionsDir);
  const realStateFile = stateFile ? safeRealpath(stateFile) : null;
  const realAgyConfigDir = safeRealpath(agyConfigDir);
  const realUserConfigPath = safeRealpath(userConfigPath);
  const realGeminiDir = safeRealpath(geminiDir);
  const protectAgyConfig = !isPathWithinDir(realCwd, realAgyConfigDir);
  const protectGemini = !isPathWithinDir(realCwd, realGeminiDir);

  const strictCandidates = [
    ...collectPathCandidates(guardDir),
    ...collectPathCandidates(missionsDir),
    ...(stateFile ? collectPathCandidates(stateFile) : []),
    ...collectPathCandidates(userConfigPath),
  ];
  const stateRootCandidates = collectPathCandidates(stateRoot);
  const agyConfigCandidates = protectAgyConfig ? collectPathCandidates(agyConfigDir) : [];
  const geminiCandidates = protectGemini ? collectPathCandidates(geminiDir) : [];
  const exactDirCandidates = [...new Set([...agyConfigCandidates, ...geminiCandidates])];
  const protectedContainerCandidates = [
    ...new Set([...stateRootCandidates, ...exactDirCandidates]),
  ];

  const trivialRoots = new Set([
    path.parse(realCwd).root,
    safeRealpath(os.homedir()),
    safeRealpath(os.tmpdir()),
  ]);
  const strictGlobTargets = [
    realGuardDir,
    realMissionsDir,
    realUserConfigPath,
    ...(realStateFile ? [realStateFile] : []),
  ].map((p) => p.replace(/\\/g, "/").replace(/\/+$/, ""));
  const containerGlobTargetSet = new Set([
    ...collectNonTrivialAncestors(realStateRoot, trivialRoots, realCwd),
    ...collectNonTrivialAncestors(realUserConfigPath, trivialRoots, realCwd),
    ...(protectAgyConfig ? collectNonTrivialAncestors(realAgyConfigDir, trivialRoots, realCwd) : []),
    ...(protectGemini ? collectNonTrivialAncestors(realGeminiDir, trivialRoots, realCwd) : []),
  ]);

  const checkCtx = {
    realCwd,
    realStateRoot,
    realGuardDir,
    realMissionsDir,
    realStateFile,
    realAgyConfigDir,
    realUserConfigPath,
    realGeminiDir,
    protectAgyConfig,
    protectGemini,
    stateRootCandidates,
    exactDirCandidates,
    trivialRoots,
    strictGlobTargets,
    containerGlobTargets: [...containerGlobTargetSet],
    protectedBasenames: new Set(
      [
        path.basename(realStateRoot),
        path.basename(realAgyConfigDir),
        path.basename(realUserConfigPath),
        path.basename(realGuardDir),
        path.basename(realMissionsDir),
        ".gemini",
      ].filter(Boolean),
    ),
  };

  const makeResult = (level) => ({
    level,
    cwd,
    stateRootCandidates,
    exactDirCandidates,
    protectedContainerCandidates,
    checkCtx,
  });

  const baseDirs = collectCommandBaseDirs(variants, cwd);

  let touchesProtectedContainer = false;
  for (const dir of baseDirs) {
    if (dir === cwd) continue;
    const dirCls = classifySingleResolvedToken(dir, cwd, checkCtx, stopOnContainer);
    if (dirCls === "strict") return makeResult("strict");
    if (dirCls === "container") {
      if (stopOnContainer) return makeResult("container");
      touchesProtectedContainer = true;
    }
  }

  for (const { text, allowHomeDotCheck } of variantEntries) {
    if (/\bticket-flow-guard(?:\.mjs)?\b/i.test(text)) return makeResult("strict");
    if (/ticket-flow-state\/+(?:guard|missions)\b/i.test(text)) return makeResult("strict");
    if (/\$(?:\{)?(?:PLUGIN_DATA|AGY_TICKET_FLOW_STATE_DIR|AGY_CONFIG_DIR)(?:\})?\b/i.test(text)) {
      return makeResult("strict");
    }
    if (/\b(?:AGY_TICKET_FLOW_STATE_DIR|AGY_CONFIG_DIR)\b/.test(text)) return makeResult("strict");
    if (/(?:environ|getenv|process\.env|printenv)\b[^\n]*\bPLUGIN_DATA\b/i.test(text)) {
      return makeResult("strict");
    }
    if (/\bticket-flow\.json\b/i.test(text)) return makeResult("strict");

    for (const target of strictCandidates) {
      if (target && text.includes(target)) return makeResult("strict");
    }

    if (/\bticket-flow-state\b/i.test(text)) {
      if (stopOnContainer) return makeResult("container");
      touchesProtectedContainer = true;
    }
    if (!touchesProtectedContainer) {
      for (const cand of stateRootCandidates) {
        if (textMatchesPathCandidate(text, cand)) {
          if (stopOnContainer) return makeResult("container");
          touchesProtectedContainer = true;
          break;
        }
      }
    }
    if (!touchesProtectedContainer) {
      for (const cand of exactDirCandidates) {
        if (textMatchesExactDirCandidate(text, cand)) {
          if (stopOnContainer) return makeResult("container");
          touchesProtectedContainer = true;
          break;
        }
      }
    }

    // Resolve path-like, glob, brace, POSIX bracket class, and cd-relative tokens against cwd + command cd targets
    const roughTokenSet = new Set([
      ...text.split(/[\s"'`=;()&|<>]+/),
      ...text.split(/[\s"'`=:;()&|<>]+/),
    ]);
    for (const tok of roughTokenSet) {
      if (!tok) continue;
      const cls = classifyResolvedPathToken(tok, baseDirs, checkCtx, stopOnContainer, allowHomeDotCheck);
      if (cls === "strict") return makeResult("strict");
      if (cls === "container") {
        if (stopOnContainer) return makeResult("container");
        touchesProtectedContainer = true;
      }
    }
  }

  return makeResult(touchesProtectedContainer ? "container" : "none");
}

/**
 * Fast-path boolean predicate: returns `true` whenever a shell command may touch
 * any protected guard/mission/config/stateRoot surface (forcing escalation to full `guard-policy.mjs`).
 */
export function commandMayReferenceGuardStore(cmd, stateRoot, stateFile, options = {}) {
  return (
    classifyCommandGuardStoreAccess(cmd, stateRoot, stateFile, {
      ...options,
      stopOnContainer: true,
    }).level !== "none"
  );
}
