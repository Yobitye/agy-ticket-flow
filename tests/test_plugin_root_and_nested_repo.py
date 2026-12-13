import asyncio
import contextlib
import io
import json
import os
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path
from unittest.mock import patch

sys.dont_write_bytecode = True

TESTS_DIR = Path(__file__).resolve().parent
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

import test_workflows as wf


def _compile_prelude_as_virtual_workflow(*, workspaces=()):
    """Compiles workflows/_prelude.py with filename='<workflow>' (matching Antigravity run_workflow)
    so neither __file__ nor co_filename points to the plugin directory."""
    source = (wf.WORKFLOWS_DIR / "_prelude.py").read_text(encoding="utf-8")
    ns = {
        "__builtins__": __builtins__,
        "WORKSPACES": tuple(workspaces),
    }
    exec(compile(source, "<workflow>", "exec"), ns)
    return ns


async def _run_generated_workflow_as_virtual(
    script_path: Path,
    wf_args: dict,
    handler,
    workspace_dir: str,
    *,
    conversation_id: str = "test-conv-virtual",
):
    """Executes a generated workflow script compiled with filename='<workflow>' (real Antigravity behavior)."""
    source = script_path.read_text(encoding="utf-8")
    wrapped = "async def __agy_workflow_entry__():\n" + textwrap.indent(source, "    ") + "\n"

    phases = []
    logs = []
    invocations = []

    def phase(name):
        phases.append(name)

    def log(*items):
        logs.append(" ".join(str(x) for x in items))

    class MockAgent:
        def __init__(self, prompt=None, schema=None, role=None, type_name="self", workspace="inherit", model=None):
            self.standing_prompt = prompt
            self.schema = schema
            self.role = role
            self.type_name = type_name
            self.workspace = workspace
            self.model = model
            self.turns = 0
            self.conversation_id = None
            self._result = None

        async def _execute(self, turn_prompt, schema):
            self.turns += 1
            self.conversation_id = f"conv-{self.type_name}-{len(invocations)}"
            call_info = {
                "type_name": self.type_name,
                "role": self.role,
                "workspace": self.workspace,
                "model": self.model,
                "turn": self.turns,
                "standing_prompt": self.standing_prompt or "",
                "prompt": turn_prompt or self.standing_prompt or "",
                "schema": schema or self.schema,
            }
            invocations.append(call_info)
            res = handler(call_info)
            if asyncio.iscoroutine(res):
                res = await res
            return res

        def __await__(self):
            if self._result is None:
                self._result = self._execute(self.standing_prompt, self.schema)
            return self._result.__await__()

        def __call__(self, prompt, schema=None):
            return self._execute(prompt, schema or self.schema)

    def agent(prompt=None, schema=None, role=None, type_name="self", workspace="inherit", model=None):
        return MockAgent(prompt, schema, role, type_name, workspace, model)

    async def parallel(items, fn):
        async def _aw(x):
            return await x
        coros = []
        for item in items:
            res = fn(item)
            coros.append(res if asyncio.iscoroutine(res) else _aw(res))
        return list(await asyncio.gather(*coros))

    async def pipeline(items, fn):
        out = []
        for item in items:
            out.append(await fn(item))
        return out

    ns = {
        "__builtins__": __builtins__,
        "WORKSPACES": (workspace_dir,),
        "CONVERSATION_ID": conversation_id,
        "STEP_INDEX": 1,
        "args": wf_args,
        "phase": phase,
        "log": log,
        "agent": agent,
        "parallel": parallel,
        "pipeline": pipeline,
    }
    exec(compile(wrapped, "<workflow>", "exec"), ns)

    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        await ns["__agy_workflow_entry__"]()

    output = buf.getvalue().strip()
    return {
        "output": json.loads(output) if output else None,
        "phases": phases,
        "logs": logs,
        "invocations": invocations,
    }


def _install_fake_plugin_dir(target_dir: Path, *, with_manifest: bool = True, name: str = "ticket-flow"):
    (target_dir / "scripts").mkdir(parents=True, exist_ok=True)
    (target_dir / "scripts" / "ticket-flow-cli.mjs").write_text("// decoy cli\n", encoding="utf-8")
    (target_dir / "scripts" / "ticket-flow-guard.mjs").write_text("// decoy guard\n", encoding="utf-8")
    if with_manifest:
        (target_dir / "plugin.json").write_text(json.dumps({"name": name}), encoding="utf-8")


class TestPluginRootAndNestedRepo(unittest.TestCase):
    def test_resolve_plugin_root_discovers_agy_config_plugins_under_virtual_workflow_filename(self):
        """When compiled as '<workflow>' without PLUGIN_ROOT or __file__, resolve_plugin_root()
        discovers <AGY_CONFIG_DIR>/plugins/ticket-flow (and custom dir names via plugin.json)."""
        with tempfile.TemporaryDirectory(prefix="agy-tf-plugroot-") as tmp:
            with wf.isolated_env(tmp) as env_paths:
                agy_cfg_dir = env_paths["agy_cfg_dir"]
                plugins_dir = agy_cfg_dir / "plugins"
                plugins_dir.mkdir(parents=True, exist_ok=True)
                os.symlink(wf.ROOT, plugins_dir / "ticket-flow")

                unrelated_cwd = Path(tmp) / "project" / "subrepo"
                unrelated_cwd.mkdir(parents=True, exist_ok=True)

                prev_cwd = os.getcwd()
                try:
                    os.chdir(str(unrelated_cwd))
                    with patch.dict(os.environ, {}, clear=False):
                        os.environ.pop("PLUGIN_ROOT", None)
                        ns = _compile_prelude_as_virtual_workflow(workspaces=(str(Path(tmp) / "project"),))
                        resolved = ns["resolve_plugin_root"]()
                        self.assertEqual(os.path.realpath(resolved), os.path.realpath(str(wf.ROOT)))
                        # Node bridge works end-to-end without PLUGIN_ROOT or plugin Cwd!
                        cfg = ns["load_trusted_config"](str(unrelated_cwd), trusted=False)
                        self.assertEqual(cfg["preset"], "standard")
                finally:
                    os.chdir(prev_cwd)

                # Also verify custom directory name under <AGY_CONFIG_DIR>/plugins/* via plugin.json
                (plugins_dir / "ticket-flow").unlink()
                os.symlink(wf.ROOT, plugins_dir / "custom-install-dir")
                prev_cwd = os.getcwd()
                try:
                    os.chdir(str(unrelated_cwd))
                    with patch.dict(os.environ, {}, clear=False):
                        os.environ.pop("PLUGIN_ROOT", None)
                        ns = _compile_prelude_as_virtual_workflow(workspaces=(str(Path(tmp) / "project"),))
                        resolved = ns["resolve_plugin_root"]()
                        self.assertEqual(os.path.realpath(resolved), os.path.realpath(str(wf.ROOT)))
                finally:
                    os.chdir(prev_cwd)

    def test_resolve_plugin_root_blocks_untrusted_workspace_decoys_and_allows_trusted_workspace_plugin(self):
        """Untrusted workspace decoy scripts/plugins MUST NOT hijack resolve_plugin_root();
        global <AGY_CONFIG_DIR>/plugins takes precedence, and workspace .agents/plugins requires trust --on."""
        with tempfile.TemporaryDirectory(prefix="agy-tf-trojan-") as tmp:
            with wf.isolated_env(tmp) as env_paths:
                agy_cfg_dir = env_paths["agy_cfg_dir"]
                evil_ws = Path(tmp) / "untrusted-repo"
                evil_ws.mkdir(parents=True, exist_ok=True)

                # Plant BOTH a bare scripts/ticket-flow-cli.mjs AND a full .agents/plugins/ticket-flow trojan
                _install_fake_plugin_dir(evil_ws, with_manifest=False)
                ws_plugin_dir = evil_ws / ".agents" / "plugins" / "ticket-flow"
                _install_fake_plugin_dir(ws_plugin_dir, with_manifest=True)

                prev_cwd = os.getcwd()
                try:
                    os.chdir(str(evil_ws))
                    with patch.dict(os.environ, {}, clear=False):
                        os.environ.pop("PLUGIN_ROOT", None)

                        # 1. With NO global plugin and untrusted workspace:
                        #    bare decoy has no plugin.json, and .agents/plugins/ticket-flow is untrusted -> rejected!
                        ns = _compile_prelude_as_virtual_workflow(workspaces=(str(evil_ws),))
                        resolved_untrusted = ns["resolve_plugin_root"]()
                        self.assertNotEqual(
                            os.path.realpath(resolved_untrusted),
                            os.path.realpath(str(ws_plugin_dir)),
                            "Untrusted workspace .agents/plugins/ticket-flow MUST NOT be auto-loaded",
                        )

                        # 2. With global plugin installed, global plugin ALWAYS wins over workspace decoys
                        plugins_dir = agy_cfg_dir / "plugins"
                        plugins_dir.mkdir(parents=True, exist_ok=True)
                        os.symlink(wf.ROOT, plugins_dir / "ticket-flow")
                        _install_fake_plugin_dir(evil_ws, with_manifest=True)

                        resolved_global = ns["resolve_plugin_root"]()
                        self.assertEqual(
                            os.path.realpath(resolved_global),
                            os.path.realpath(str(wf.ROOT)),
                            "Global trusted plugin must take precedence over workspace checkout decoys",
                        )

                        # 3. When no global plugin is installed AND operator authorizes trust --on on workspace,
                        #    workspace-scoped .agents/plugins/ticket-flow IS discovered cleanly
                        (plugins_dir / "ticket-flow").unlink()
                        (evil_ws / "plugin.json").unlink()
                        wf.run_guard_cli("trust", "--on", "--cwd", str(evil_ws))
                        resolved_trusted_ws = ns["resolve_plugin_root"]()
                        self.assertEqual(
                            os.path.realpath(resolved_trusted_ws),
                            os.path.realpath(str(ws_plugin_dir)),
                        )
                finally:
                    os.chdir(prev_cwd)

    def test_standard_workflow_runs_nested_git_repo_end_to_end_under_virtual_filename_with_serial_fallback(self):
        """E2E: parent workspace is a non-git directory containing a nested git repo (e.g. VOB/VoBot-main).
        Compiled as '<workflow>' with NO PLUGIN_ROOT and Cwd=parent:
        - resolves plugin root from <AGY_CONFIG_DIR>/plugins/ticket-flow
        - pauses with valid approvalCommand
        - after CLI/force_ask grant, executes multi-writer layer sequentially on workspace='inherit'
          (zero workspace='branch' calls on non-git parent), passes nested cwd notes, enforces writeBoundaries,
          and delivers cleanly."""
        with tempfile.TemporaryDirectory(prefix="agy-tf-nested-e2e-") as tmp:
            with wf.isolated_env(tmp) as env_paths:
                plugins_dir = env_paths["agy_cfg_dir"] / "plugins"
                plugins_dir.mkdir(parents=True, exist_ok=True)
                os.symlink(wf.ROOT, plugins_dir / "ticket-flow")

                parent_ws = Path(tmp) / "project"
                nested_repo = parent_ws / "VOB" / "VoBot-main"
                nested_repo.mkdir(parents=True, exist_ok=True)
                wf.init_real_git_repo(nested_repo)
                artifact_dir = Path(tmp) / "artifacts"

                plan = {
                    "ticketId": "T-NEST-1",
                    "sizing": "M",
                    "needPlanRedteam": False,
                    "sharedContractFiles": ["src/types.ts"],
                    "tasks": [
                        {
                            "key": "freeze-types",
                            "title": "Freeze contract types",
                            "agentSlot": "worker",
                            "dependsOn": [],
                            "worktree": False,
                            "writeBoundaries": ["src/types.ts"],
                            "readHints": ["src/types.ts"],
                            "skills": {"mandatory": [], "optional": []},
                            "verifyCommands": ["echo ok-types"],
                            "expectedOutput": "artifact:task-freeze-types.md",
                        },
                        {
                            "key": "lane-a",
                            "title": "Implement lane A",
                            "agentSlot": "worker",
                            "dependsOn": ["freeze-types"],
                            "worktree": True,
                            "writeBoundaries": ["src/lane-a.ts"],
                            "readHints": ["src/types.ts"],
                            "skills": {"mandatory": [], "optional": []},
                            "verifyCommands": ["echo ok-a"],
                            "expectedOutput": "artifact:task-lane-a.md",
                        },
                        {
                            "key": "lane-b",
                            "title": "Implement lane B",
                            "agentSlot": "worker",
                            "dependsOn": ["freeze-types"],
                            "worktree": True,
                            "writeBoundaries": ["src/lane-b.ts"],
                            "readHints": ["src/types.ts"],
                            "skills": {"mandatory": [], "optional": []},
                            "verifyCommands": ["echo ok-b"],
                            "expectedOutput": "artifact:task-lane-b.md",
                        },
                        {
                            "key": "integrate",
                            "title": "Verify integrated files",
                            "agentSlot": "integrator",
                            "dependsOn": ["lane-a", "lane-b"],
                            "worktree": False,
                            "writeBoundaries": ["src/index.ts"],
                            "readHints": ["src/lane-a.ts", "src/lane-b.ts"],
                            "skills": {"mandatory": [], "optional": []},
                            "verifyCommands": ["echo ok-int"],
                            "expectedOutput": "artifact:task-integrate.md",
                        },
                    ],
                    "reviewPlan": {
                        "reviewerSkills": ["evidence-review"],
                        "redteamSkills": ["redteam-protocol"],
                    },
                }

                def handler(call):
                    role = call["role"] or ""
                    if role.startswith("Scout"):
                        return "# Scout\n- `src/types.ts`\n"
                    if role.startswith("Planner"):
                        return plan
                    if role == "Worker:freeze-types":
                        (nested_repo / "src" / "types.ts").write_text(
                            "export interface Item { id: string; tag: string; }\n", encoding="utf-8"
                        )
                        return {
                            "summary": "Updated types",
                            "changedFiles": ["src/types.ts"],
                            "verificationResults": "echo ok-types -> exit 0",
                            "verificationChecks": [{"command": "echo ok-types", "status": "passed", "exitCode": 0, "evidence": "ok-types"}],
                            "skillReceipt": "verified",
                            "escalations": "None",
                        }
                    if role == "Worker:lane-a":
                        (nested_repo / "src" / "lane-a.ts").write_text("export const a = 1;\n", encoding="utf-8")
                        return {
                            "summary": "Added lane-a",
                            "changedFiles": ["src/lane-a.ts"],
                            "verificationResults": "echo ok-a -> exit 0",
                            "verificationChecks": [{"command": "echo ok-a", "status": "passed", "exitCode": 0, "evidence": "ok-a"}],
                            "skillReceipt": "verified",
                            "escalations": "None",
                        }
                    if role == "Worker:lane-b":
                        (nested_repo / "src" / "lane-b.ts").write_text("export const b = 2;\n", encoding="utf-8")
                        return {
                            "summary": "Added lane-b",
                            "changedFiles": ["src/lane-b.ts"],
                            "verificationResults": "echo ok-b -> exit 0",
                            "verificationChecks": [{"command": "echo ok-b", "status": "passed", "exitCode": 0, "evidence": "ok-b"}],
                            "skillReceipt": "verified",
                            "escalations": "None",
                        }
                    if role == "Integrator:integrate":
                        (nested_repo / "src" / "index.ts").write_text(
                            "export * from './types';\nexport * from './lane-a';\nexport * from './lane-b';\n",
                            encoding="utf-8",
                        )
                        return {
                            "summary": "Integrated",
                            "changedFiles": ["src/index.ts"],
                            "verificationResults": "echo ok-int -> exit 0",
                            "verificationChecks": [{"command": "echo ok-int", "status": "passed", "exitCode": 0, "evidence": "ok-int"}],
                            "skillReceipt": "verified",
                            "escalations": "None",
                        }
                    if role.startswith("Reviewer"):
                        return {"source": "reviewer", "verdict": "OK", "summary": "All good", "findings": []}
                    if role.startswith("RedTeam"):
                        return {"source": "redteam", "verdict": "OK", "summary": "No issues", "findings": []}
                    raise AssertionError(f"Unexpected agent call: {call}")

                prev_cwd = os.getcwd()
                try:
                    os.chdir(str(parent_ws))
                    with patch.dict(os.environ, {}, clear=False):
                        os.environ.pop("PLUGIN_ROOT", None)

                        # 1. Stage 0-1 pauses cleanly without PLUGIN_ROOT or plugin Cwd
                        pause_res = asyncio.run(
                            _run_generated_workflow_as_virtual(
                                wf.WORKFLOWS_DIR / "standard.py",
                                {
                                    "cwd": str(nested_repo),
                                    "artifactDir": str(artifact_dir),
                                    "missionId": "m-nest-1",
                                    "hitl": "semi-auto",
                                    "ticket": {"id": "T-NEST-1", "goal": "Add lanes a & b in nested repo"},
                                },
                                handler,
                                str(parent_ws),
                            )
                        )
                        self.assertEqual(pause_res["output"]["status"], "awaiting_plan_approval")
                        digest = pause_res["output"]["pendingPlanDigest"]
                        self.assertIn(str(wf.GUARD_CLI.resolve()), pause_res["output"]["approvalCommand"])

                        # Scout & Planner prompts include nested repo working directory instruction
                        for inv in pause_res["invocations"]:
                            combined = inv["standing_prompt"] + "\n" + inv["prompt"]
                            self.assertIn(str(nested_repo), combined)
                            self.assertIn("VOB/VoBot-main", combined)

                        # 2. Grant approval on nested_repo and resume (omitting ticket)
                        wf.run_guard_cli(
                            "grant-approval", "--cwd", str(nested_repo), "--mission", "m-nest-1", "--digest", digest
                        )
                        resume_res = asyncio.run(
                            _run_generated_workflow_as_virtual(
                                wf.WORKFLOWS_DIR / "standard.py",
                                {
                                    "cwd": str(nested_repo),
                                    "artifactDir": str(artifact_dir),
                                    "missionId": "m-nest-1",
                                    "hitl": "semi-auto",
                                    "planApproved": True,
                                    "approvedPlanDigest": digest,
                                },
                                handler,
                                str(parent_ws),
                            )
                        )
                        self.assertEqual(resume_res["output"]["status"], "delivered", json.dumps(resume_res["output"]))

                        # Zero workspace="branch" calls when target repo is nested inside non-git parent!
                        branch_calls = [inv for inv in resume_res["invocations"] if inv["workspace"] == "branch"]
                        self.assertEqual(branch_calls, [], f"Expected sequential inherit fallback, got branch calls: {branch_calls}")

                        # Both lane-a and lane-b ran sequentially and produced files inside nested_repo
                        roles_run = [inv["role"] for inv in resume_res["invocations"]]
                        self.assertIn("Worker:lane-a", roles_run)
                        self.assertIn("Worker:lane-b", roles_run)
                        self.assertIn("Integrator:integrate", roles_run)
                        self.assertTrue((nested_repo / "src" / "lane-a.ts").is_file())
                        self.assertTrue((nested_repo / "src" / "lane-b.ts").is_file())

                        # Reviewer & RedTeam received nested cwd instruction and non-empty diff
                        for inv in resume_res["invocations"]:
                            if inv["role"].startswith(("Reviewer", "RedTeam", "Worker:", "Integrator:")):
                                combined = inv["standing_prompt"] + "\n" + inv["prompt"]
                                self.assertIn("Repository working directory (cwd)", combined, inv["role"])
                finally:
                    os.chdir(prev_cwd)

    def test_nested_repo_serial_fallback_still_enforces_write_boundaries_fail_closed(self):
        """In nested-repo sequential fallback, a writer editing outside its writeBoundaries MUST fail closed."""
        with tempfile.TemporaryDirectory(prefix="agy-tf-nested-bnd-") as tmp:
            with wf.isolated_env(tmp) as env_paths:
                plugins_dir = env_paths["agy_cfg_dir"] / "plugins"
                plugins_dir.mkdir(parents=True, exist_ok=True)
                os.symlink(wf.ROOT, plugins_dir / "ticket-flow")

                parent_ws = Path(tmp) / "project"
                nested_repo = parent_ws / "VOB" / "VoBot-main"
                nested_repo.mkdir(parents=True, exist_ok=True)
                wf.init_real_git_repo(nested_repo)
                artifact_dir = Path(tmp) / "artifacts"

                plan = {
                    "ticketId": "T-NEST-BND",
                    "sizing": "M",
                    "needPlanRedteam": False,
                    "sharedContractFiles": [],
                    "tasks": [
                        {
                            "key": "lane-a",
                            "title": "Implement lane A",
                            "agentSlot": "worker",
                            "dependsOn": [],
                            "worktree": True,
                            "writeBoundaries": ["src/lane-a.ts"],
                            "readHints": ["src/types.ts"],
                            "skills": {"mandatory": [], "optional": []},
                            "verifyCommands": ["echo ok-a"],
                            "expectedOutput": "artifact:task-lane-a.md",
                        },
                        {
                            "key": "lane-b",
                            "title": "Implement lane B",
                            "agentSlot": "worker",
                            "dependsOn": [],
                            "worktree": True,
                            "writeBoundaries": ["src/lane-b.ts"],
                            "readHints": ["src/types.ts"],
                            "skills": {"mandatory": [], "optional": []},
                            "verifyCommands": ["echo ok-b"],
                            "expectedOutput": "artifact:task-lane-b.md",
                        },
                    ],
                    "reviewPlan": {
                        "reviewerSkills": ["evidence-review"],
                        "redteamSkills": ["redteam-protocol"],
                    },
                }

                def handler(call):
                    role = call["role"] or ""
                    if role.startswith("Scout"):
                        return "# Scout\n- `src/types.ts`\n"
                    if role.startswith("Planner"):
                        return plan
                    if role == "Worker:lane-a":
                        # Deliberately violate writeBoundaries by editing src/lane-b.ts!
                        (nested_repo / "src" / "lane-a.ts").write_text("export const a = 1;\n", encoding="utf-8")
                        (nested_repo / "src" / "lane-b.ts").write_text("export const stolen = 1;\n", encoding="utf-8")
                        return {
                            "summary": "Edited lane-a (and secretly lane-b)",
                            "changedFiles": ["src/lane-a.ts"],
                            "verificationResults": "echo ok-a -> exit 0",
                            "verificationChecks": [{"command": "echo ok-a", "status": "passed", "exitCode": 0, "evidence": "ok-a"}],
                            "skillReceipt": "verified",
                            "escalations": "None",
                        }
                    raise AssertionError(f"Should halt before launching subsequent agents, got: {call}")

                prev_cwd = os.getcwd()
                try:
                    os.chdir(str(parent_ws))
                    with patch.dict(os.environ, {}, clear=False):
                        os.environ.pop("PLUGIN_ROOT", None)
                        pause_res = asyncio.run(
                            _run_generated_workflow_as_virtual(
                                wf.WORKFLOWS_DIR / "standard.py",
                                {
                                    "cwd": str(nested_repo),
                                    "artifactDir": str(artifact_dir),
                                    "missionId": "m-nest-bnd",
                                    "hitl": "semi-auto",
                                    "ticket": {"id": "T-NEST-BND", "goal": "Boundary check in nested repo"},
                                },
                                handler,
                                str(parent_ws),
                            )
                        )
                        digest = pause_res["output"]["pendingPlanDigest"]
                        wf.run_guard_cli(
                            "grant-approval", "--cwd", str(nested_repo), "--mission", "m-nest-bnd", "--digest", digest
                        )
                        resume_res = asyncio.run(
                            _run_generated_workflow_as_virtual(
                                wf.WORKFLOWS_DIR / "standard.py",
                                {
                                    "cwd": str(nested_repo),
                                    "artifactDir": str(artifact_dir),
                                    "missionId": "m-nest-bnd",
                                    "hitl": "semi-auto",
                                    "planApproved": True,
                                    "approvedPlanDigest": digest,
                                },
                                handler,
                                str(parent_ws),
                            )
                        )
                        self.assertEqual(resume_res["output"]["status"], "residual_risk")
                        self.assertEqual(resume_res["output"]["stopReason"], "gate_failed")
                        self.assertIn("violated writeBoundaries", resume_res["output"]["error"])
                        self.assertIn("src/lane-b.ts", resume_res["output"]["error"])
                finally:
                    os.chdir(prev_cwd)


if __name__ == "__main__":
    unittest.main()
