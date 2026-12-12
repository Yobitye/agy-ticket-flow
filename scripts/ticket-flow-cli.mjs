#!/usr/bin/env node
// Unified zero-token CLI bridge to agy-ticket-flow deterministic core tools.
// Exposes both existing MCP tool dispatches and internal `_bridge_*` deterministic
// commands used by Python workflows (single-source Node engine, zero guard mutation).

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  applyArbiterResolutions,
  buildResidualRiskMemo,
  detectP0Disputes,
  formatResidualRiskMarkdown,
  mergeAndDeduplicateFindings,
} from "../core/arbiter.mjs";
import {
  expandHomePath,
  getPackageRoot,
  isPathWithinDir,
  resolveFlowConfig,
  safeRealpath,
} from "../core/config.mjs";
import {
  checkWriteBoundaryAccess,
  matchesWriteBoundary,
} from "../core/guard-policy.mjs";
import {
  computePlanDigest,
  isUnsafePath,
  normalizeBoundary,
  validatePlan,
} from "../core/plan-validator.mjs";
import {
  buildInjectedSkillsBlock,
  buildMandatoryChecklistPreamble,
  matchSkillsForTicket,
  partitionSkillDelivery,
  scanSkillCatalog,
} from "../core/skill-index.mjs";
import { assertTrustedWorkspace, dispatchToolCall } from "../mcp/server.mjs";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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

function requireCwd(args, cmdName) {
  if (typeof args?.cwd !== "string" || !args.cwd.trim() || args.cwd.includes("\0")) {
    throw new Error(`${cmdName} requires an explicit non-empty 'cwd' string.`);
  }
  return path.resolve(args.cwd.trim());
}

function parseOptionalCwd(args, cmdName) {
  if (!Object.prototype.hasOwnProperty.call(args, "cwd") || args.cwd === undefined) {
    return undefined;
  }
  if (typeof args.cwd !== "string") {
    throw new Error(`${cmdName}: 'cwd' must be a string when provided (fail-closed).`);
  }
  if (args.cwd.includes("\0")) {
    throw new Error(`${cmdName}: 'cwd' must not contain NUL bytes (fail-closed).`);
  }
  const trimmed = args.cwd.trim();
  return trimmed.length > 0 ? path.resolve(trimmed) : undefined;
}

function formatSkillCatalogSummary(catalog, matchResult) {
  const candidates = Array.isArray(matchResult?.candidates) ? matchResult.candidates : [];
  const items =
    candidates.length > 0
      ? candidates
      : (catalog?.skills ?? []).filter((s) => !s.disableModelInvocation).slice(0, 20);
  if (items.length === 0) return "";

  const lines = [];
  for (const item of items) {
    const roles =
      Array.isArray(item.suggestedRoles) && item.suggestedRoles.length > 0
        ? item.suggestedRoles
        : Array.isArray(item.roles)
          ? item.roles
          : [];
    const roleTag = roles.length > 0 ? ` roles=[${roles.join(",")}]` : "";
    const desc = item.description ? `: ${item.description}` : "";
    lines.push(`- ${item.name} (${item.mode}, ${item.delivery}${roleTag})${desc}`);
  }
  return lines.join("\n");
}

function getRoleList(mapObj, role) {
  if (!role || FORBIDDEN_KEYS.has(role) || !isPlainObject(mapObj)) return [];
  if (!Object.prototype.hasOwnProperty.call(mapObj, role)) return [];
  return Array.isArray(mapObj[role]) ? mapObj[role] : [];
}

function resolveValidatedInlinePath(rawPath, cwd, trusted, realScannedDirs) {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) return null;
  const expanded = expandHomePath(rawPath.trim());
  if (!expanded) return null;
  const absPath = path.resolve(cwd, expanded);
  const realCandidate = safeRealpath(absPath);
  if (!trusted && isPathWithinDir(realCandidate, cwd)) {
    return null;
  }
  if (!realScannedDirs.some((realScanDir) => isPathWithinDir(realCandidate, realScanDir))) {
    return null;
  }
  return realCandidate;
}

function addUniqueStrings(source, targetNames, seen, mandatorySet = null) {
  if (!Array.isArray(source)) return;
  for (const raw of source) {
    if (typeof raw !== "string") continue;
    const name = raw.trim();
    if (!name) continue;
    if (mandatorySet) mandatorySet.add(name);
    if (!seen.has(name)) {
      seen.add(name);
      targetNames.push(name);
    }
  }
}

export async function dispatchBridgeCommand(cmdName, args = {}) {
  if (!isPlainObject(args)) {
    throw new Error(`${cmdName} expects a JSON object payload.`);
  }

  const packageRoot = getPackageRoot();

  switch (cmdName) {
    case "_bridge_resolve_config": {
      const cwd = requireCwd(args, "_bridge_resolve_config");
      const trusted = assertTrustedWorkspace(cwd, args.trusted, "_bridge_resolve_config");
      const overrides = {};
      if (isPlainObject(args.overrides)) {
        if (args.overrides.preset !== undefined) overrides.preset = args.overrides.preset;
        if (args.overrides.hitl !== undefined) overrides.hitl = args.overrides.hitl;
        if (args.overrides.maxFixRounds !== undefined) {
          overrides.maxFixRounds = args.overrides.maxFixRounds;
        }
      }
      const config = resolveFlowConfig(
        cwd,
        trusted,
        Object.keys(overrides).length > 0 ? overrides : undefined,
        { packageRoot },
      );
      return {
        config,
        guardCliPath: path.join(packageRoot, "scripts", "ticket-flow-guard.mjs"),
        workflowScripts: {
          fast: path.join(packageRoot, "workflows", "fast.py"),
          standard: path.join(packageRoot, "workflows", "standard.py"),
          strict: path.join(packageRoot, "workflows", "strict.py"),
        },
      };
    }

    case "_bridge_validate_plan": {
      const cwd = parseOptionalCwd(args, "_bridge_validate_plan");
      const trusted = assertTrustedWorkspace(cwd, args.trusted, "_bridge_validate_plan");

      let config = cwd
        ? resolveFlowConfig(cwd, trusted, undefined, { packageRoot })
        : { skillPolicy: { maxDynamicSkillsPerAgent: 4, enforceMandatoryRead: true } };

      if (
        typeof args.maxDynamicSkills === "number" &&
        Number.isInteger(args.maxDynamicSkills) &&
        args.maxDynamicSkills > 0
      ) {
        config = {
          ...config,
          skillPolicy: {
            ...(config.skillPolicy ?? {}),
            maxDynamicSkillsPerAgent: args.maxDynamicSkills,
          },
        };
      }

      const catalog =
        cwd && args.validateSkillsAgainstCatalog !== false
          ? scanSkillCatalog(cwd, config, { packageRoot })
          : null;

      const validation = validatePlan(args.plan, catalog, config, cwd ? { cwd } : {});
      const errorDetails = Array.isArray(validation.errors) ? validation.errors : [];
      const errors = errorDetails.map((item) =>
        typeof item === "string" ? item : item?.message || JSON.stringify(item),
      );
      const warnings = (Array.isArray(validation.warnings) ? validation.warnings : []).map((w) =>
        typeof w === "string" ? w : w?.message || String(w),
      );

      return {
        ok: Boolean(validation.ok),
        errors,
        errorDetails,
        warnings,
        topoLayers: Array.isArray(validation.topoLayers) ? validation.topoLayers : [],
        planDigest: typeof validation.planDigest === "string" ? validation.planDigest : "",
      };
    }

    case "_bridge_plan_digest": {
      if (!Object.prototype.hasOwnProperty.call(args, "plan") || args.plan === undefined) {
        throw new Error("_bridge_plan_digest requires a 'plan' field.");
      }
      return {
        planDigest: computePlanDigest(args.plan),
      };
    }

    case "_bridge_match_skills": {
      const cwd = requireCwd(args, "_bridge_match_skills");
      const trusted = assertTrustedWorkspace(cwd, args.trusted, "_bridge_match_skills");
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
      const catalogSummary = formatSkillCatalogSummary(catalog, matchResult);

      return {
        matchResult,
        partition,
        enforceMandatoryRead,
        injectedBlockPreview,
        catalogSummary,
      };
    }

    case "_bridge_render_role_skills": {
      const cwd = requireCwd(args, "_bridge_render_role_skills");
      const trusted = assertTrustedWorkspace(cwd, args.trusted, "_bridge_render_role_skills");
      const config = resolveFlowConfig(cwd, trusted, undefined, { packageRoot });
      const effectiveEnforceMandatoryRead =
        typeof args.enforceMandatoryRead === "boolean"
          ? args.enforceMandatoryRead
          : config.skillPolicy?.enforceMandatoryRead === true;
      // Never echo unvalidated fallbackInjectedBlock verbatim when workspace is untrusted
      const fallbackInjectedBlock =
        trusted && typeof args.fallbackInjectedBlock === "string"
          ? args.fallbackInjectedBlock
          : "";
      const injectedByRole = isPlainObject(args.injectedSkillsByRole)
        ? args.injectedSkillsByRole
        : {};
      const nativeByRole = isPlainObject(args.nativeSkillsByRole)
        ? args.nativeSkillsByRole
        : {};
      const requests = Array.isArray(args.requests) ? args.requests : [];

      const catalog = scanSkillCatalog(cwd, config, { packageRoot });
      const realScannedDirs = (catalog.scannedDirs ?? []).map((dir) => safeRealpath(dir));
      const rendered = {};
      const missingById = {};

      for (const req of requests) {
        if (!isPlainObject(req)) continue;
        const id = typeof req.id === "string" ? req.id.trim() : "";
        if (!id || FORBIDDEN_KEYS.has(id)) continue;
        const role = typeof req.role === "string" ? req.role.trim() : "";

        const mergedNames = [];
        const seen = new Set();
        const mandatorySet = new Set();
        const inlineInjectedByName = new Map();

        addUniqueStrings(req.mandatory, mergedNames, seen, mandatorySet);
        addUniqueStrings(req.optional, mergedNames, seen);
        addUniqueStrings(req.selected, mergedNames, seen);
        addUniqueStrings(getRoleList(nativeByRole, role), mergedNames, seen);

        for (const item of getRoleList(injectedByRole, role)) {
          if (typeof item === "string") {
            const name = item.trim();
            if (name && !seen.has(name)) {
              seen.add(name);
              mergedNames.push(name);
            }
          } else if (isPlainObject(item)) {
            const name = typeof item.name === "string" ? item.name.trim() : "";
            if (!name) continue;
            if (item.mode === "mandatory") mandatorySet.add(name);
            if (!seen.has(name)) {
              seen.add(name);
              mergedNames.push(name);
            }
            const filePath = typeof item.filePath === "string" ? item.filePath.trim() : "";
            if (filePath && !inlineInjectedByName.has(name)) {
              inlineInjectedByName.set(name, {
                name,
                description: typeof item.description === "string" ? item.description.trim() : "",
                filePath,
                mode: item.mode === "mandatory" ? "mandatory" : "optional",
                checkScripts: Array.isArray(item.checkScripts)
                  ? item.checkScripts
                      .filter((s) => typeof s === "string" && s.trim().length > 0)
                      .map((s) => s.trim())
                  : [],
              });
            }
          }
        }

        const basePartition = partitionSkillDelivery(mergedNames, catalog);
        const nativeSkills = [...basePartition.nativeSkills];
        const injectedSkills = basePartition.injectedSkills.map((s) => ({
          ...s,
          mode: mandatorySet.has(s.name) ? "mandatory" : s.mode,
        }));
        const mandatorySkills = basePartition.mandatorySkills.map((s) => ({ ...s }));
        const mandatorySeen = new Set(mandatorySkills.map((s) => s.name));
        const missingSkills = [];

        for (const missingName of basePartition.missingSkills) {
          const inlineSkill = inlineInjectedByName.get(missingName);
          if (inlineSkill) {
            const validatedFilePath = resolveValidatedInlinePath(
              inlineSkill.filePath,
              cwd,
              trusted,
              realScannedDirs,
            );
            let scriptsValid = true;
            const validatedCheckScripts = [];
            for (const rawScript of inlineSkill.checkScripts ?? []) {
              const validScript = resolveValidatedInlinePath(
                rawScript,
                cwd,
                trusted,
                realScannedDirs,
              );
              if (!validScript) {
                scriptsValid = false;
                break;
              }
              validatedCheckScripts.push(validScript);
            }

            if (validatedFilePath && scriptsValid) {
              const elevatedMode = mandatorySet.has(missingName) ? "mandatory" : inlineSkill.mode;
              injectedSkills.push({
                ...inlineSkill,
                filePath: validatedFilePath,
                checkScripts: validatedCheckScripts,
                mode: elevatedMode,
              });
              if (elevatedMode === "mandatory" && !mandatorySeen.has(missingName)) {
                mandatorySeen.add(missingName);
                mandatorySkills.push({
                  name: inlineSkill.name,
                  filePath: validatedFilePath,
                  delivery: "path-inject",
                });
              }
              continue;
            }
          }
          missingSkills.push(missingName);
        }

        // Elevate any catalog skill listed in `mandatory` into `mandatorySkills`
        for (const name of mandatorySet) {
          if (mandatorySeen.has(name)) continue;
          const catSkill = catalog.byName.get(name);
          if (catSkill) {
            mandatorySeen.add(name);
            mandatorySkills.push({
              name: catSkill.name,
              filePath: catSkill.filePath,
              delivery: catSkill.delivery,
            });
          }
        }

        const finalPartition = {
          nativeSkills,
          injectedSkills,
          mandatorySkills,
          missingSkills,
        };

        const resolvedCount = nativeSkills.length + injectedSkills.length;
        let block = [
          buildInjectedSkillsBlock(finalPartition),
          effectiveEnforceMandatoryRead ? buildMandatoryChecklistPreamble(finalPartition) : "",
        ]
          .filter(Boolean)
          .join("\n\n");

        if (resolvedCount === 0 && fallbackInjectedBlock) {
          block = fallbackInjectedBlock;
        }

        defineSafeProperty(rendered, id, block);
        if (missingSkills.length > 0) {
          defineSafeProperty(missingById, id, missingSkills);
        }
      }

      return {
        enforceMandatoryRead: effectiveEnforceMandatoryRead,
        rendered,
        missingById,
      };
    }

    case "_bridge_arbiter_findings": {
      const reviewer = args.reviewerReport ?? null;
      const redteam = args.redteamReport ?? null;
      const merged = mergeAndDeduplicateFindings(reviewer, redteam);
      const disputes = detectP0Disputes(reviewer, redteam, args.workerDisputes);
      const applied =
        Array.isArray(args.resolutions) && args.resolutions.length > 0
          ? applyArbiterResolutions(merged, args.resolutions)
          : null;

      const activeP0 = applied ? applied.p0 : merged.p0;
      const activeP1 = applied ? applied.p1 : merged.p1;
      const effectiveVerdictConflicts = Array.isArray(args.verdictConflicts)
        ? args.verdictConflicts
        : merged.verdictConflicts;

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
        applied,
        rejectedFindings: merged.rejectedFindings,
        verdictConflicts: merged.verdictConflicts,
        residualRiskMemo,
        residualRiskMarkdown,
      };
    }

    case "_bridge_check_boundaries": {
      if (!Array.isArray(args.boundaries) || !Array.isArray(args.paths)) {
        throw new Error("_bridge_check_boundaries requires array fields 'boundaries' and 'paths'.");
      }
      const boundaries = args.boundaries;
      const paths = args.paths;
      const cwd = parseOptionalCwd(args, "_bridge_check_boundaries") ?? null;
      const realRoot = cwd ? safeRealpath(cwd) : null;

      const violations = [];
      const unsafePaths = [];

      for (const rawPath of paths) {
        const pathStr = typeof rawPath === "string" ? rawPath : String(rawPath ?? "");
        if (typeof rawPath !== "string" || isUnsafePath(rawPath)) {
          unsafePaths.push(pathStr);
          violations.push({
            path: pathStr,
            reason: `Path '${pathStr}' is unsafe (must be repo-relative without '..', '~', '.', or '.git').`,
          });
          continue;
        }

        const normPath = normalizeBoundary(rawPath);

        if (realRoot) {
          const absTarget = path.resolve(realRoot, normPath);
          const realTarget = safeRealpath(absTarget);
          const relToRoot = normalizeBoundary(path.relative(realRoot, realTarget));
          if (!isPathWithinDir(realTarget, realRoot)) {
            unsafePaths.push(pathStr);
            violations.push({
              path: pathStr,
              reason: `Write path '${pathStr}' resolves outside workspace root '${realRoot}'.`,
            });
            continue;
          }
          if (!relToRoot || relToRoot === "." || relToRoot.split("/").includes(".git")) {
            unsafePaths.push(pathStr);
            violations.push({
              path: pathStr,
              reason: `Write path '${pathStr}' targets protected workspace root or .git.`,
            });
            continue;
          }

          if (boundaries.length === 0) {
            violations.push({
              path: pathStr,
              reason: `Write path '${normPath}' is outside active writeBoundaries [].`,
            });
            continue;
          }

          const rawMatched = boundaries.some((b) => matchesWriteBoundary(normPath, b));
          const access = checkWriteBoundaryAccess(normPath, realRoot, boundaries);
          if (!rawMatched || !access.ok) {
            violations.push({
              path: pathStr,
              reason: access.ok
                ? `Write path '${normPath}' is outside active writeBoundaries [${boundaries.join(", ")}].`
                : access.reason,
            });
          }
        } else {
          const matched = boundaries.some((b) => matchesWriteBoundary(normPath, b));
          if (!matched) {
            violations.push({
              path: pathStr,
              reason: `Write path '${normPath}' is outside active writeBoundaries [${boundaries.join(", ")}].`,
            });
          }
        }
      }

      return {
        ok: violations.length === 0 && unsafePaths.length === 0,
        violations,
        unsafePaths,
      };
    }

    default:
      return dispatchToolCall(cmdName, args, { mode: "ro" });
  }
}

async function main() {
  const [, , toolName, maybeJson] = process.argv;
  if (!toolName) {
    console.error("Usage: node scripts/ticket-flow-cli.mjs <tool_name> [json_args | -]");
    process.exit(2);
  }

  let raw = maybeJson ?? "";
  if (raw === "-" || (!raw && !process.stdin.isTTY)) {
    raw = fs.readFileSync(0, "utf8").trim();
  }

  const args = raw ? JSON.parse(raw) : {};
  const result = await dispatchBridgeCommand(toolName, args);
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
}

const isMain =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isMain) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
