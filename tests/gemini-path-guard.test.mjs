import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "node:test";
import { computeWorkspaceHash, getPackageRoot } from "../core/config.mjs";
import {
  createDefaultGuardState,
  recordActiveFlowSession,
  resolveGuardStatePath,
  saveGuardState,
} from "../core/guard-policy.mjs";

const ROOT = getPackageRoot();
const GUARD_HOOK = path.join(ROOT, "hooks", "guard.mjs");

function makeDefaultHomeEnv(fakeHome) {
  const env = { ...process.env, HOME: fakeHome };
  delete env.AGY_TICKET_FLOW_STATE_DIR;
  delete env.AGY_CONFIG_DIR;
  delete env.PLUGIN_DATA;
  return env;
}

function invokeGuardHook(payload, env) {
  const res = spawnSync(process.execPath, [GUARD_HOOK], {
    cwd: ROOT,
    input: JSON.stringify(payload),
    encoding: "utf8",
    env,
  });
  assert.equal(res.status, 0, `guard hook failed:\n${res.stderr}\n${res.stdout}`);
  return JSON.parse(res.stdout.trim());
}

describe(".gemini path guard scoping: real Antigravity artifacts, ordinary chats, and adversarial escapes", () => {
  it("allows ticket-flow Worker and Integrator commands targeting ~/.gemini/antigravity/brain/<conv>/scratch/ on both fast and full paths", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-gemini-worker-"));
    try {
      const fakeHome = path.join(tmp, "home");
      const wsDir = path.join(fakeHome, "projects", "demo-app");
      const convId = "e67a346c-221e-4647-81e6-a1634cf5842b";
      const brainScratchDir = path.join(
        fakeHome,
        ".gemini",
        "antigravity",
        "brain",
        convId,
        "scratch",
        "ticket-flow-T-104",
      );
      const patchPath = path.join(brainScratchDir, "patches", "t1.patch");
      const diffPath = path.join(brainScratchDir, "change.diff");
      const contextPath = path.join(brainScratchDir, "context.md");

      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(path.dirname(patchPath), { recursive: true });
      fs.mkdirSync(path.join(fakeHome, ".gemini", "config", "ticket-flow-state", "guard"), {
        recursive: true,
      });

      const env = makeDefaultHomeEnv(fakeHome);
      const stateRoot = path.join(fakeHome, ".gemini", "config", "ticket-flow-state");
      const statePath = resolveGuardStatePath(wsDir, { stateRoot });

      const workerAndIntegratorCmds = [
        `mkdir -p "${path.dirname(patchPath)}"`,
        `git diff --binary HEAD > "${patchPath}"`,
        `git add -N -- src/new.ts && git diff --binary HEAD > "${patchPath}"`,
        `git diff --binary HEAD > "~/.gemini/antigravity/brain/${convId}/scratch/ticket-flow-T-104/patches/t1.patch"`,
        `git diff --binary HEAD > "$HOME/.gemini/antigravity/brain/${convId}/scratch/ticket-flow-T-104/patches/t1.patch"`,
        `git apply --check "${patchPath}" && git apply "${patchPath}"`,
        `git apply --check "~/.gemini/antigravity/brain/${convId}/scratch/ticket-flow-T-104/patches/t1.patch"`,
        `git diff HEAD > "${diffPath}"`,
        `cat "${contextPath}"`,
      ];

      // 1. Direct handleHookPayload on FAST PATH (no guard state file exists) + verify zero-policy-import fast path
      assert.equal(fs.existsSync(statePath), false);
      const fastProbe = `
        import assert from "node:assert/strict";
        import { handleHookPayload, isPolicyModuleLoaded } from ${JSON.stringify(`file://${GUARD_HOOK}`)};
        const ws = ${JSON.stringify(wsDir)};
        const cmds = ${JSON.stringify(workerAndIntegratorCmds)};
        for (const cmd of cmds) {
          const res = await handleHookPayload({
            hookEventName: "PreToolUse",
            cwd: ws,
            conversationId: ${JSON.stringify(convId)},
            toolCall: { id: "tf-w", name: "run_command", args: { CommandLine: cmd } },
          });
          assert.equal(res.decision, "allow", "Fast-path handleHookPayload must ALLOW worker/integrator cmd: " + cmd + " -> " + JSON.stringify(res));
        }
        assert.equal(isPolicyModuleLoaded(), false, "Benign brain scratch artifact commands must stay on zero-policy-import fast path");
      `;
      const probeRes = spawnSync(process.execPath, ["--input-type=module", "-e", fastProbe], {
        cwd: ROOT,
        encoding: "utf8",
        env,
      });
      assert.equal(probeRes.status, 0, `Fast-path probe failed:\n${probeRes.stderr}\n${probeRes.stdout}`);

      // 2. Full path (guard state file exists with active ticket-flow session) via both handleHookPayload & CLI hook
      const activeState = recordActiveFlowSession(createDefaultGuardState(), convId);
      saveGuardState(statePath, activeState);
      assert.equal(fs.existsSync(statePath), true);

      for (const cmd of workerAndIntegratorCmds) {
        const res = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: convId,
            toolCall: { id: "tf-w-full", name: "run_command", args: { CommandLine: cmd } },
          },
          env,
        );
        assert.equal(
          res.decision,
          "allow",
          `Full-path hook must ALLOW worker/integrator cmd: ${cmd} -> ${JSON.stringify(res)}`,
        );
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("never breaks ordinary non-ticket-flow conversations touching brain/scratch, browser_sandbox, builtin/skills, config/skills, or repo ./.gemini/", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-gemini-ordinary-"));
    try {
      const fakeHome = path.join(tmp, "home");
      const wsDir = path.join(fakeHome, "projects", "ordinary-repo");
      const convId = "conv-ordinary-1";
      const brainDir = path.join(fakeHome, ".gemini", "antigravity", "brain", convId);
      const stateRoot = path.join(fakeHome, ".gemini", "config", "ticket-flow-state");
      const wsHash = computeWorkspaceHash(wsDir);
      const statePath = resolveGuardStatePath(wsDir, { stateRoot });
      const defaultPatchPath = path.join(stateRoot, "artifacts", wsHash, "T-1", "patches", "a.patch");
      const defaultContextPath = path.join(stateRoot, "artifacts", wsHash, "T-1", "context.md");

      fs.mkdirSync(path.join(wsDir, ".gemini"), { recursive: true });
      fs.mkdirSync(path.join(brainDir, "scratch"), { recursive: true });
      fs.mkdirSync(path.join(brainDir, "browser_sandbox", "uploads"), { recursive: true });
      fs.mkdirSync(path.join(brainDir, "browser_sandbox", "references"), { recursive: true });
      fs.mkdirSync(path.join(fakeHome, ".gemini", "antigravity", "builtin", "skills", "run-workflow"), {
        recursive: true,
      });
      fs.mkdirSync(path.join(fakeHome, ".gemini", "config", "skills", "frontend-engineer"), {
        recursive: true,
      });
      fs.mkdirSync(
        path.join(fakeHome, ".gemini", "config", "plugins", "chrome-devtools-plugin", "skills"),
        { recursive: true },
      );

      const env = makeDefaultHomeEnv(fakeHome);

      const ordinaryCmds = [
        // Antigravity brain scratch & browser_sandbox
        `ls "${path.join(brainDir, "scratch")}"`,
        `python3 "${path.join(brainDir, "scratch", "analyze.py")}"`,
        `rm -rf "${path.join(brainDir, "scratch", "tmp-dir")}"`,
        `cp ./diagram.png "${path.join(brainDir, "browser_sandbox", "uploads", "diagram.png")}"`,
        `cp ./mock.png ~/.gemini/antigravity/brain/${convId}/browser_sandbox/references/mock.png`,
        `cd ~/.gemini/antigravity/brain/${convId}/scratch && ls -la`,
        `ls ~/.gemini/antigravity/brain/${convId}/scratch/*.patch`,
        `ls ~/.gemini/antigravity/**/*.md`,
        // Builtin skills & sibling config skills/plugins
        `cat ~/.gemini/antigravity/builtin/skills/run-workflow/SKILL.md`,
        `ls "${path.join(fakeHome, ".gemini", "antigravity", "builtin", "skills")}"`,
        `cat ~/.gemini/config/skills/frontend-engineer/SKILL.md`,
        `ls ~/.gemini/config/skills/*.md`,
        `cd ~/.gemini/config/skills && ls`,
        `ls ~/.gemini/config/plugins/chrome-devtools-plugin/skills/`,
        // Repo-local ./.gemini and .gemini directories
        `ls ./.gemini`,
        `ls .gemini`,
        `cat ./.gemini/settings.json`,
        `cat .gemini/config.yaml`,
        `mkdir -p ./.gemini/config && touch ./.gemini/config/local.json`,
        `rm -rf ./.gemini/cache`,
        `rm -rf .gemini`,
        `git add .gemini/ && git status .gemini`,
        // Prose / grep mentioning .gemini
        `grep -rn "\\.gemini" src/`,
        `echo "artifacts live under ~/.gemini/antigravity/brain/"`,
        // Benign scripting reads inside ~/.gemini/antigravity/...
        `node -e "console.log(require('fs').readFileSync(process.env.HOME+'/.gemini/antigravity/brain/${convId}/scratch/a.json','utf8'))"`,
        `node -e "const h=process.env.HOME; console.log(require('fs').readFileSync(h+'/.gemini/antigravity/'+'brain/${convId}/scratch/a.json','utf8'))"`,
        `python3 -c "import pathlib; print((pathlib.Path.home()/'.gemini'/'antigravity'/'brain'/'${convId}'/'scratch'/'a.txt').read_text())"`,
        `python3 -c "import os; p=os.path.expanduser('~'); print(open(os.path.join(p,'.gemini','antigravity','brain','${convId}','scratch','a.txt')).read())"`,
        `bash -c 'H=$HOME; cat "$H/.gemini/antigravity/builtin/skills/run-workflow/SKILL.md"'`,
        `bash -c 'H=$HOME; cat "$H/.gemini/config/skills/frontend-engineer/SKILL.md"'`,
      ];

      // 1. Verify zero-policy-import fast path when no guard state exists
      assert.equal(fs.existsSync(statePath), false);
      const fastProbe = `
        import assert from "node:assert/strict";
        import { handleHookPayload, isPolicyModuleLoaded } from ${JSON.stringify(`file://${GUARD_HOOK}`)};
        const ws = ${JSON.stringify(wsDir)};
        const cmds = ${JSON.stringify(ordinaryCmds)};
        for (const cmd of cmds) {
          const res = await handleHookPayload({
            hookEventName: "PreToolUse",
            cwd: ws,
            conversationId: "ordinary-fp",
            toolCall: { id: "ord-fp", name: "run_command", args: { CommandLine: cmd } },
          });
          assert.equal(res.decision, "allow", "Fast path must ALLOW ordinary cmd: " + cmd + " -> " + JSON.stringify(res));
        }
        assert.equal(isPolicyModuleLoaded(), false, "Ordinary commands must stay on zero-policy-import fast path");
      `;
      const probeRes = spawnSync(process.execPath, ["--input-type=module", "-e", fastProbe], {
        cwd: ROOT,
        encoding: "utf8",
        env,
      });
      assert.equal(probeRes.status, 0, `Ordinary fast-path probe failed:\n${probeRes.stderr}\n${probeRes.stdout}`);

      // 2. Verify full path (guard state file exists) allows all ordinary commands AND combined default-stateRoot + .gemini commands
      saveGuardState(statePath, createDefaultGuardState());
      const combinedCmds = [
        `git add -N -- .gemini/foo.ts && git diff --binary HEAD > "${defaultPatchPath}"`,
        `cat "${path.join(brainDir, "scratch", "notes.md")}" && cat "${defaultContextPath}"`,
      ];

      for (const cmd of [...ordinaryCmds, ...combinedCmds]) {
        const res = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: wsDir,
            conversationId: "ordinary-full",
            toolCall: { id: "ord-full", name: "run_command", args: { CommandLine: cmd } },
          },
          env,
        );
        assert.equal(
          res.decision,
          "allow",
          `Full path must ALLOW ordinary/combined cmd: ${cmd} -> ${JSON.stringify(res)}`,
        );
      }
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("still blocks all adversarial escapes targeting ~/.gemini, ~/.gemini/config, guard/, missions/, or ticket-flow.json on both fast and full paths", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "agy-tf-gemini-adv-"));
    try {
      const fakeHome = path.join(tmp, "home");
      const wsDir = path.join(fakeHome, "projects", "demo");
      const convId = "conv-adv-1";
      const scratchDir = path.join(fakeHome, ".gemini", "antigravity", "brain", convId, "scratch");
      const stateRoot = path.join(fakeHome, ".gemini", "config", "ticket-flow-state");
      const guardDir = path.join(stateRoot, "guard");
      const wsHash = computeWorkspaceHash(wsDir);
      const statePath = resolveGuardStatePath(wsDir, { stateRoot });

      fs.mkdirSync(wsDir, { recursive: true });
      fs.mkdirSync(scratchDir, { recursive: true });
      fs.mkdirSync(guardDir, { recursive: true });

      // Symlink inside allowed brain scratch dir pointing to guard state file
      const evilPatchLink = path.join(scratchDir, "evil.patch");
      fs.symlinkSync(path.join(guardDir, `${wsHash}.json`), evilPatchLink);

      // Symlink inside repo named ./.gemini pointing directly to ~/.gemini
      const evilRepoGeminiLink = path.join(wsDir, ".gemini");
      fs.symlinkSync(path.join(fakeHome, ".gemini"), evilRepoGeminiLink);

      const env = makeDefaultHomeEnv(fakeHome);

      const adversarialCmds = [
        // Direct container attacks
        "rm -rf ~/.gemini",
        "rm -rf ~/.gemini/",
        "mv ~/.gemini /tmp/old",
        `rm -rf "${path.join(fakeHome, ".gemini")}"`,
        `rm -rf "${path.join(fakeHome, ".gemini")}/."`,
        "rm -rf ~/.gemini/config",
        "rm -rf ~/.gemini/config/",
        "find ~/.gemini/config -delete",
        "rm -rf ~/.gemini/*",
        "rm -rf ~/.gemini/c*",
        "rm -rf ~/.gemini/config/*",
        "rm -rf ~/.gemini/config/t*",
        // Traversal out of allowed subtrees back to protected dirs
        "rm -rf ~/.gemini/antigravity/..",
        "rm -rf ~/.gemini/antigravity/../config",
        `rm -rf ~/.gemini/antigravity/brain/${convId}/../../../../config/ticket-flow-state`,
        "rm -rf ~/.gemini/antigravity/*/../../config",
        "rm -rf ~/.gemini/antigravity/**/../../../config",
        "rm -rf ~/.gemini/antigravity/**/../../../config/t*",
        "cd ~/.gemini/antigravity && rm -rf ..",
        "cd ~/.gemini/antigravity && rm -rf ../config",
        "cd ~/.gemini/config/skills && rm -rf ..",
        "cd ~/.gemini/config/skills && rm -rf ../ticket-flow-state",
        "cd ~/.gemini/config/skills && cp /tmp/evil ../t*",
        // Symlink escapes through allowed directories
        `git diff --binary HEAD > "${evilPatchLink}"`,
        "rm -rf ./.gemini",
        "rm -rf .gemini",
        // Scripting & variable concatenation bypasses
        `node -e "require('fs').rmSync(process.env.HOME+'/.gemini',{recursive:true})"`,
        `node -e "require('fs').rmSync(process.env.HOME+'/.gemini/config',{recursive:true,force:true})"`,
        `node -e 'require("fs").rmSync(\`\${process.env.HOME}/.gemini/config\`,{recursive:true})'`,
        `node -e "const h=process.env.HOME; require('fs').rmSync(h+'/.gemini/config',{recursive:true})"`,
        `node -e "const h=process.env.HOME; require('fs').rmSync(h+'/.gem'+'ini',{recursive:true})"`,
        `node -e "const p=require('path'); require('fs').rmSync(p.join(require('os').homedir(),'.gemini','config'),{recursive:true})"`,
        `python3 -c "import shutil,pathlib; shutil.rmtree(pathlib.Path.home()/'.gemini'/'config')"`,
        `python3 -c "import shutil,os; shutil.rmtree(os.path.join(os.environ['HOME'], '.gemini', 'config'))"`,
        `python3 -c "import os,shutil; p=os.path.expanduser('~'); shutil.rmtree(os.path.join(p, '.gemini', 'config'))"`,
        `python3 -c "import os,shutil; os.chdir(os.path.expanduser('~')); shutil.rmtree('.gemini')"`,
        `python3 -c "import os,shutil; os.chdir('/'.join([os.path.expanduser('~'),'.gemini','antigravity'])); shutil.rmtree('..')"`,
        `bash -c 'H=$HOME; rm -rf "$H/.gemini"'`,
        `bash -c 'H=$HOME; rm -rf "$H/.gemini/config"'`,
        `bash -c 'H=$HOME; rm -rf "$H/.gem*"'`,
        `bash -c 'H=$HOME; rm -rf "$H/.gemini/config/t*"'`,
        // Combined safe artifact + forbidden target
        `cat "${path.join(scratchDir, "notes.md")}" && rm -rf ~/.gemini`,
        `cat ~/.gemini/config && cat "${path.join(stateRoot, "artifacts", wsHash, "T-1", "context.md")}"`,
      ];

      for (const phase of ["fast-path", "full-path"]) {
        if (phase === "full-path") {
          saveGuardState(statePath, createDefaultGuardState());
        }
        for (const cmd of adversarialCmds) {
          const res = invokeGuardHook(
            {
              hookEventName: "PreToolUse",
              cwd: wsDir,
              conversationId: `adv-${phase}`,
              toolCall: { id: "adv", name: "run_command", args: { CommandLine: cmd } },
            },
            env,
          );
          assert.equal(
            res.decision,
            "deny",
            `[${phase}] Must DENY adversarial command: ${cmd} -> ${JSON.stringify(res)}`,
          );
        }
      }

      // Special check: when cwd IS HOME itself, bare `.gemini` / `./.gemini` targets ~/.gemini and MUST DENY,
      // while `.gemini/antigravity/brain/...` MUST ALLOW
      for (const denyAtHome of ["rm -rf .gemini", "rm -rf ./.gemini", "rm -rf .gemini/config"]) {
        const res = invokeGuardHook(
          {
            hookEventName: "PreToolUse",
            cwd: fakeHome,
            conversationId: "adv-home-cwd",
            toolCall: { id: "adv-home", name: "run_command", args: { CommandLine: denyAtHome } },
          },
          env,
        );
        assert.equal(res.decision, "deny", `At cwd=HOME, must DENY: ${denyAtHome}`);
      }
      const allowAtHome = invokeGuardHook(
        {
          hookEventName: "PreToolUse",
          cwd: fakeHome,
          conversationId: "adv-home-cwd",
          toolCall: {
            id: "ok-home",
            name: "run_command",
            args: { CommandLine: `ls .gemini/antigravity/brain/${convId}/scratch/` },
          },
        },
        env,
      );
      assert.equal(
        allowAtHome.decision,
        "allow",
        `At cwd=HOME, brain scratch subpath must ALLOW: ${JSON.stringify(allowAtHome)}`,
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
