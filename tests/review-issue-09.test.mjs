import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import {
  formatConfigSummary,
  PRESET_MIN_HITL,
  resolveFlowConfig,
} from "../core/config.mjs";
import { dispatchToolCall } from "../mcp/server.mjs";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

async function withIsolatedConfigEnv(tmpDir, fn) {
  const prevConfigDir = process.env.AGY_CONFIG_DIR;
  const prevStateDir = process.env.AGY_TICKET_FLOW_STATE_DIR;
  const configDir = path.join(tmpDir, "agy-config");
  const stateDir = path.join(tmpDir, "agy-state");
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  process.env.AGY_CONFIG_DIR = configDir;
  process.env.AGY_TICKET_FLOW_STATE_DIR = stateDir;
  try {
    return await fn({ configDir, stateDir });
  } finally {
    if (prevConfigDir === undefined) {
      delete process.env.AGY_CONFIG_DIR;
    } else {
      process.env.AGY_CONFIG_DIR = prevConfigDir;
    }
    if (prevStateDir === undefined) {
      delete process.env.AGY_TICKET_FLOW_STATE_DIR;
    } else {
      process.env.AGY_TICKET_FLOW_STATE_DIR = prevStateDir;
    }
  }
}

describe("Review Issue 09: preset-coupled effective HITL floor and approvalMode resolution", () => {
  it("elevates hitl to 'strict' and hitlApprovalMode to 'cli-token' for resolveFlowConfig({ preset: 'strict' })", () => {
    const tmp = makeTempDir("agy-tf-issue09-cli-");
    try {
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });
      const missingUserCfg = path.join(tmp, "missing-user.json");

      assert.equal(PRESET_MIN_HITL.strict, "strict");

      const cfg = resolveFlowConfig(wsDir, false, { preset: "strict" }, {
        userConfigPath: missingUserCfg,
      });
      assert.equal(cfg.preset, "strict");
      assert.equal(cfg.hitl, "strict");
      assert.equal(cfg.hitlApprovalMode, "cli-token");
      assert.deepEqual(cfg.warnings, []);

      const summary = formatConfigSummary(cfg);
      assert.match(summary, /preset=strict \| hitl=strict \| approvalMode=cli-token/);

      // Non-strict presets preserve package default hitl='semi-auto' and hitlApprovalMode='force_ask'
      const stdCfg = resolveFlowConfig(wsDir, false, { preset: "standard" }, {
        userConfigPath: missingUserCfg,
      });
      assert.equal(stdCfg.preset, "standard");
      assert.equal(stdCfg.hitl, "semi-auto");
      assert.equal(stdCfg.hitlApprovalMode, "force_ask");

      const fastCfg = resolveFlowConfig(wsDir, false, { preset: "fast" }, {
        userConfigPath: missingUserCfg,
      });
      assert.equal(fastCfg.preset, "fast");
      assert.equal(fastCfg.hitl, "semi-auto");
      assert.equal(fastCfg.hitlApprovalMode, "force_ask");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("returns hitl='strict' and hitlApprovalMode='cli-token' from MCP flow_resolve_config({ cwd, preset: 'strict' }) and hands off cleanly to flow_prepare_args", async () => {
    const tmp = makeTempDir("agy-tf-issue09-mcp-");
    try {
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });

      await withIsolatedConfigEnv(tmp, async () => {
        const resolved = await dispatchToolCall(
          "flow_resolve_config",
          { cwd: wsDir, preset: "strict" },
          { mode: "ro" },
        );
        assert.equal(resolved.config.preset, "strict");
        assert.equal(resolved.config.hitl, "strict");
        assert.equal(resolved.config.hitlApprovalMode, "cli-token");
        assert.match(resolved.summary, /preset=strict \| hitl=strict \| approvalMode=cli-token/);

        const prepared = await dispatchToolCall(
          "flow_prepare_args",
          {
            args: {
              cwd: wsDir,
              missionId: "issue-09-strict",
              hitl: resolved.config.hitl,
              ticket: { id: "T-09", goal: "Verify strict preset handoff" },
            },
          },
          { mode: "ro" },
        );
        assert.equal(prepared.validationError, null);
        assert.equal(prepared.args.hitl, "strict");

        // Weakening hitl under preset='strict' via MCP must reject fail-closed
        await assert.rejects(
          () =>
            dispatchToolCall(
              "flow_resolve_config",
              { cwd: wsDir, preset: "strict", hitl: "semi-auto" },
              { mode: "ro" },
            ),
          /cannot weaken preset 'strict' immutable HITL floor 'strict'/i,
        );
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("rejects weakening strict preset HITL floor or invalid preset overrides fail-closed", () => {
    const tmp = makeTempDir("agy-tf-issue09-failclosed-");
    try {
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(wsDir, { recursive: true });
      const userCfg = path.join(tmp, "user-ticket-flow.json");

      for (const weakHitl of ["semi-auto", "auto"]) {
        assert.throws(
          () =>
            resolveFlowConfig(
              wsDir,
              false,
              { preset: "strict", hitl: weakHitl },
              { userConfigPath: userCfg },
            ),
          /cannot weaken preset 'strict' immutable HITL floor 'strict'/i,
        );
      }

      // Invalid cliOverrides.preset must fail closed
      assert.throws(
        () =>
          resolveFlowConfig(wsDir, false, { preset: "nonexistent" }, { userConfigPath: userCfg }),
        /Invalid preset override/i,
      );

      // Even when user config uses init auto ({ preset: 'fast', hitl: 'auto', hitlApprovalMode: 'force_ask' }),
      // overriding to preset='strict' elevates to strict + cli-token, and weaker hitl overrides still throw fail-closed
      fs.writeFileSync(
        userCfg,
        JSON.stringify({ preset: "fast", hitl: "auto", hitlApprovalMode: "force_ask" }),
        "utf8",
      );
      const fromAuto = resolveFlowConfig(wsDir, false, { preset: "strict" }, {
        userConfigPath: userCfg,
      });
      assert.equal(fromAuto.preset, "strict");
      assert.equal(fromAuto.hitl, "strict");
      assert.equal(fromAuto.hitlApprovalMode, "cli-token");

      assert.throws(
        () =>
          resolveFlowConfig(
            wsDir,
            false,
            { preset: "strict", hitl: "semi-auto" },
            { userConfigPath: userCfg },
          ),
        /cannot weaken preset 'strict' immutable HITL floor 'strict'/i,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("resolves user/project config preset='strict' (without explicit hitl) and strict hitl to cli-token", () => {
    const tmp = makeTempDir("agy-tf-issue09-files-");
    try {
      const wsDir = path.join(tmp, "repo");
      fs.mkdirSync(path.join(wsDir, ".agents"), { recursive: true });
      const userCfg = path.join(tmp, "user-ticket-flow.json");

      // 1. User config sets preset: 'strict' without explicit hitl
      fs.writeFileSync(userCfg, JSON.stringify({ preset: "strict" }), "utf8");
      const userStrict = resolveFlowConfig(wsDir, false, undefined, { userConfigPath: userCfg });
      assert.equal(userStrict.preset, "strict");
      assert.equal(userStrict.hitl, "strict");
      assert.equal(userStrict.hitlApprovalMode, "cli-token");
      assert.deepEqual(userStrict.warnings, []);

      // Attempting to weaken hitl via CLI when user config has preset='strict' must throw fail-closed
      assert.throws(
        () =>
          resolveFlowConfig(wsDir, false, { hitl: "semi-auto" }, { userConfigPath: userCfg }),
        /cannot weaken preset 'strict' immutable HITL floor 'strict'/i,
      );

      // 2. Trusted project config sets preset: 'strict' without explicit hitl
      fs.rmSync(userCfg, { force: true });
      fs.writeFileSync(
        path.join(wsDir, ".agents", "ticket-flow.json"),
        JSON.stringify({ preset: "strict" }),
        "utf8",
      );
      const untrustedProj = resolveFlowConfig(wsDir, false, undefined, { userConfigPath: userCfg });
      assert.equal(untrustedProj.preset, "standard");
      assert.equal(untrustedProj.hitl, "semi-auto");
      assert.equal(untrustedProj.hitlApprovalMode, "force_ask");

      const trustedProj = resolveFlowConfig(wsDir, true, undefined, { userConfigPath: userCfg });
      assert.equal(trustedProj.preset, "strict");
      assert.equal(trustedProj.hitl, "strict");
      assert.equal(trustedProj.hitlApprovalMode, "cli-token");

      // 3. Explicit hitl='strict' under preset='standard' (even if force_ask configured) ALWAYS yields cli-token
      fs.writeFileSync(
        userCfg,
        JSON.stringify({ preset: "standard", hitl: "strict", hitlApprovalMode: "force_ask" }),
        "utf8",
      );
      const explicitStrictHitl = resolveFlowConfig(wsDir, false, undefined, {
        userConfigPath: userCfg,
      });
      assert.equal(explicitStrictHitl.preset, "standard");
      assert.equal(explicitStrictHitl.hitl, "strict");
      assert.equal(explicitStrictHitl.hitlApprovalMode, "cli-token");
      assert.ok(
        explicitStrictHitl.warnings.some((w) => /requires hitlApprovalMode 'cli-token'/i.test(w)),
      );

      // CLI override { hitl: 'strict' } over default config also yields cli-token
      fs.rmSync(userCfg, { force: true });
      const cliStrictHitl = resolveFlowConfig(wsDir, false, { hitl: "strict" }, {
        userConfigPath: userCfg,
      });
      assert.equal(cliStrictHitl.preset, "standard");
      assert.equal(cliStrictHitl.hitl, "strict");
      assert.equal(cliStrictHitl.hitlApprovalMode, "cli-token");
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
