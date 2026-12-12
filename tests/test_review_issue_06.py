import asyncio
import json
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.dont_write_bytecode = True

TESTS_DIR = Path(__file__).resolve().parent
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

import test_workflows as wf  # noqa: E402

ROOT = wf.ROOT
WORKFLOWS_DIR = wf.WORKFLOWS_DIR


def _single_task_plan(ticket_id="T-I06"):
    plan = wf.sample_valid_plan(ticket_id)
    plan["tasks"] = plan["tasks"][:1]
    return plan


class TestReviewIssue06ApprovalPersistence(unittest.TestCase):
    def test_prelude_monotonic_helpers_and_fail_closed_parsing(self):
        prelude = wf.load_prelude_module()

        self.assertEqual(prelude.max_approval_mode("force_ask", ""), "force_ask")
        self.assertEqual(prelude.max_approval_mode("force_ask", None), "force_ask")
        self.assertEqual(prelude.max_approval_mode("force_ask", "cli-token"), "cli-token")
        self.assertEqual(prelude.max_approval_mode("cli-token", "force_ask"), "cli-token")
        self.assertEqual(prelude.max_approval_mode("force_ask", "bogus"), "cli-token")
        self.assertEqual(prelude.max_approval_mode(123), "cli-token")
        self.assertEqual(prelude.max_approval_mode("", None), "cli-token")

        self.assertEqual(prelude.get_saved_mission_hitl(None), "")
        self.assertEqual(prelude.get_saved_mission_hitl({"preset": "standard"}), "")
        self.assertEqual(prelude.get_saved_mission_hitl({"preset": "strict"}), "strict")
        self.assertEqual(prelude.get_saved_mission_hitl({"preset": "standard", "requiredHitl": "strict"}), "strict")
        self.assertEqual(prelude.get_saved_mission_hitl({"preset": "standard", "requiredHitl": "semi-auto"}), "semi-auto")
        self.assertEqual(prelude.get_saved_mission_hitl({"preset": "standard", "requiredHitl": "invalid"}), "strict")
        self.assertEqual(prelude.get_saved_mission_hitl({"preset": "standard", "requiredHitl": 42}), "strict")

        self.assertEqual(prelude.get_saved_mission_approval_mode(None), "")
        self.assertEqual(prelude.get_saved_mission_approval_mode({"preset": "standard"}), "")
        self.assertEqual(
            prelude.get_saved_mission_approval_mode({"preset": "standard", "requiredApprovalMode": "force_ask"}),
            "force_ask",
        )
        self.assertEqual(
            prelude.get_saved_mission_approval_mode({"preset": "standard", "approvalMode": "cli-token"}),
            "cli-token",
        )
        self.assertEqual(
            prelude.get_saved_mission_approval_mode(
                {"preset": "standard", "requiredApprovalMode": "force_ask", "approvalMode": "cli-token"}
            ),
            "cli-token",
        )
        self.assertEqual(
            prelude.get_saved_mission_approval_mode(
                {"preset": "standard", "requiredHitl": "strict", "requiredApprovalMode": "force_ask"}
            ),
            "cli-token",
        )
        self.assertEqual(
            prelude.get_saved_mission_approval_mode({"preset": "standard", "requiredApprovalMode": "bogus"}),
            "cli-token",
        )

    def test_standard_strict_hitl_persists_across_mission_id_only_resume_and_blocks_downgrade_and_force_ask(self):
        with tempfile.TemporaryDirectory(prefix="agy-issue06-std-") as tmp:
            repo_dir = Path(tmp) / "repo"
            wf.init_real_git_repo(repo_dir)
            with wf.isolated_env(tmp, user_config={"hitl": "semi-auto", "hitlApprovalMode": "force_ask"}):
                plan = _single_task_plan("T-STD-I06")

                def pause_handler(call):
                    if call["type_name"] == "ticket-flow-scout":
                        return "# Context\n- `src/types.ts`"
                    if call["type_name"] == "ticket-flow-planner":
                        return plan
                    raise AssertionError(f"Unexpected subagent call during pause: {call}")

                # 1. Start standard mission with single-run tightened hitl='strict'
                initial = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {
                            "cwd": str(repo_dir),
                            "missionId": "m-std-strict",
                            "hitl": "strict",
                            "ticket": {"id": "T-STD-I06", "goal": "Tightened standard approval persistence"},
                        },
                        pause_handler,
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(initial["status"], "awaiting_plan_approval", initial)
                self.assertEqual(initial["hitl"], "strict")
                self.assertEqual(initial["approvalMode"], "cli-token")
                digest = initial["pendingPlanDigest"]

                prelude = wf.load_prelude_module()
                saved = prelude.load_mission_state(str(repo_dir), "m-std-strict")
                self.assertEqual(saved["requiredHitl"], "strict")
                self.assertEqual(saved["requiredApprovalMode"], "cli-token")
                self.assertEqual(saved["approvalMode"], "cli-token")

                def forbid_agents(call):
                    raise AssertionError(f"No agent should run: {call}")

                # 2. Resume passing ONLY missionId -> MUST keep hitl='strict' and approvalMode='cli-token'
                resumed = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {"cwd": str(repo_dir), "missionId": "m-std-strict"},
                        forbid_agents,
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(resumed["status"], "awaiting_plan_approval", resumed)
                self.assertEqual(resumed["hitl"], "strict")
                self.assertEqual(resumed["approvalMode"], "cli-token")

                # 3. Attempting to weaken persisted strict floor via hitl='semi-auto' or 'auto' -> fail-closed
                for weak_hitl in ("semi-auto", "auto"):
                    weak = asyncio.run(
                        wf.run_generated_workflow(
                            WORKFLOWS_DIR / "standard.py",
                            {"cwd": str(repo_dir), "missionId": "m-std-strict", "hitl": weak_hitl},
                            forbid_agents,
                            str(repo_dir),
                        )
                    )
                    self.assertEqual(weak["output"]["status"], "residual_risk", weak["output"])
                    self.assertEqual(weak["output"]["stopReason"], "gate_failed", weak["output"])
                    self.assertIn("strict", weak["output"]["error"])
                    self.assertEqual(len(weak["invocations"]), 0)

                # 4. Attempting to bypass via resumeFromState=False on undelivered mission -> still enforces strict floor
                bypass_reset = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {
                            "cwd": str(repo_dir),
                            "missionId": "m-std-strict",
                            "resumeFromState": False,
                            "hitl": "semi-auto",
                            "ticket": {"id": "T-STD-I06", "goal": "Reset attempt"},
                        },
                        forbid_agents,
                        str(repo_dir),
                    )
                )
                self.assertEqual(bypass_reset["output"]["status"], "residual_risk")
                self.assertEqual(bypass_reset["output"]["stopReason"], "gate_failed")
                self.assertEqual(len(bypass_reset["invocations"]), 0)

                # 5. Planting a force_ask grant on a mission that persisted cli-token -> rejected fail-closed
                g_state = prelude.load_guard_state(str(repo_dir))
                g_state["planApproval"] = {
                    "missionId": "m-std-strict",
                    "planDigest": digest,
                    "expiresAt": int(time.time() * 1000) + 60_000,
                    "consumed": True,
                    "workflowConsumed": False,
                    "approvalSource": "force_ask",
                }
                prelude.save_guard_state(str(repo_dir), g_state)

                fa_attempt = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {
                            "cwd": str(repo_dir),
                            "missionId": "m-std-strict",
                            "planApproved": True,
                            "approvedPlanDigest": digest,
                        },
                        forbid_agents,
                        str(repo_dir),
                    )
                )
                self.assertEqual(fa_attempt["output"]["status"], "awaiting_plan_approval", fa_attempt["output"])
                self.assertEqual(fa_attempt["output"]["hitl"], "strict")
                self.assertEqual(fa_attempt["output"]["approvalMode"], "cli-token")
                self.assertEqual(len(fa_attempt["invocations"]), 0)

                # 6. Offline operator CLI token succeeds and delivers cleanly
                wf.run_guard_cli(
                    "grant-approval", "--mission", "m-std-strict", "--digest", digest, "--cwd", str(repo_dir)
                )

                def exec_handler(call):
                    if call["type_name"] == "ticket-flow-worker":
                        (repo_dir / "src" / "types.ts").write_text("export interface Item { id: string; ok: boolean; }\n")
                        return wf.worker_ok("Updated types", ["src/types.ts"])
                    if call["type_name"] == "ticket-flow-reviewer":
                        return {"source": "reviewer", "verdict": "OK", "findings": []}
                    if call["type_name"] == "ticket-flow-redteam":
                        return {"source": "redteam", "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                delivered = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {
                            "cwd": str(repo_dir),
                            "missionId": "m-std-strict",
                            "planApproved": True,
                            "approvedPlanDigest": digest,
                            "maxFixRounds": 0,
                        },
                        exec_handler,
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(delivered["status"], "delivered", delivered)
                saved_after = prelude.load_mission_state(str(repo_dir), "m-std-strict")
                self.assertEqual(saved_after["requiredHitl"], "strict")
                self.assertEqual(saved_after["requiredApprovalMode"], "cli-token")

    def test_fast_strict_hitl_persists_across_mission_id_only_resume_and_blocks_downgrade_and_force_ask(self):
        with tempfile.TemporaryDirectory(prefix="agy-issue06-fast-") as tmp:
            repo_dir = Path(tmp) / "repo"
            wf.init_real_git_repo(repo_dir)
            with wf.isolated_env(tmp, user_config={"hitl": "semi-auto", "hitlApprovalMode": "force_ask"}):
                def scout_only(call):
                    if call["type_name"] == "ticket-flow-scout":
                        return "# Context\n- `src/types.ts`"
                    raise AssertionError(call)

                # 1. Start fast mission with hitl='strict'
                initial = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "cwd": str(repo_dir),
                            "missionId": "m-fast-strict",
                            "hitl": "strict",
                            "ticket": {"id": "T-FAST-I06", "goal": "Tightened fast approval persistence"},
                        },
                        scout_only,
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(initial["status"], "awaiting_plan_approval", initial)
                self.assertEqual(initial["hitl"], "strict")
                self.assertEqual(initial["approvalMode"], "cli-token")
                digest = initial["pendingPlanDigest"]

                prelude = wf.load_prelude_module()
                saved = prelude.load_mission_state(str(repo_dir), "m-fast-strict")
                self.assertEqual(saved["requiredHitl"], "strict")
                self.assertEqual(saved["requiredApprovalMode"], "cli-token")
                self.assertEqual(saved["approvalMode"], "cli-token")

                def forbid_agents(call):
                    raise AssertionError(f"No agent should run: {call}")

                # 2. Resume passing ONLY missionId -> MUST keep hitl='strict' and approvalMode='cli-token'
                resumed = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {"cwd": str(repo_dir), "missionId": "m-fast-strict"},
                        forbid_agents,
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(resumed["status"], "awaiting_plan_approval", resumed)
                self.assertEqual(resumed["hitl"], "strict")
                self.assertEqual(resumed["approvalMode"], "cli-token")

                # 3. Attempting to resume with weaker hitl='semi-auto' -> rejected fail-closed
                weak = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {"cwd": str(repo_dir), "missionId": "m-fast-strict", "hitl": "semi-auto"},
                        forbid_agents,
                        str(repo_dir),
                    )
                )
                self.assertEqual(weak["output"]["status"], "residual_risk", weak["output"])
                self.assertEqual(weak["output"]["stopReason"], "gate_failed", weak["output"])
                self.assertIn("strict", weak["output"]["error"])
                self.assertEqual(len(weak["invocations"]), 0)

                # 4. Planting a force_ask grant -> rejected fail-closed
                g_state = prelude.load_guard_state(str(repo_dir))
                g_state["planApproval"] = {
                    "missionId": "m-fast-strict",
                    "planDigest": digest,
                    "expiresAt": int(time.time() * 1000) + 60_000,
                    "consumed": True,
                    "workflowConsumed": False,
                    "approvalSource": "force_ask",
                }
                prelude.save_guard_state(str(repo_dir), g_state)

                fa_attempt = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "cwd": str(repo_dir),
                            "missionId": "m-fast-strict",
                            "planApproved": True,
                            "approvedPlanDigest": digest,
                        },
                        forbid_agents,
                        str(repo_dir),
                    )
                )
                self.assertEqual(fa_attempt["output"]["status"], "awaiting_plan_approval", fa_attempt["output"])
                self.assertEqual(fa_attempt["output"]["hitl"], "strict")
                self.assertEqual(fa_attempt["output"]["approvalMode"], "cli-token")
                self.assertEqual(len(fa_attempt["invocations"]), 0)

                # 5. Offline operator CLI token succeeds and delivers
                wf.run_guard_cli(
                    "grant-approval", "--mission", "m-fast-strict", "--digest", digest, "--cwd", str(repo_dir)
                )

                def fast_exec(call):
                    if call["type_name"] == "ticket-flow-worker":
                        (repo_dir / "src" / "types.ts").write_text("export interface Item { id: string; fast: boolean; }\n")
                        return wf.worker_ok("Fast update", ["src/types.ts"])
                    if call["type_name"] == "ticket-flow-reviewer":
                        return {"source": "reviewer", "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                delivered = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "cwd": str(repo_dir),
                            "missionId": "m-fast-strict",
                            "planApproved": True,
                            "approvedPlanDigest": digest,
                            "maxFixRounds": 0,
                        },
                        fast_exec,
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(delivered["status"], "delivered", delivered)

    def test_monotonic_upgrade_from_semi_auto_to_strict_persists(self):
        with tempfile.TemporaryDirectory(prefix="agy-issue06-upgrade-") as tmp:
            repo_dir = Path(tmp) / "repo"
            wf.init_real_git_repo(repo_dir)
            with wf.isolated_env(tmp, user_config={"hitl": "semi-auto", "hitlApprovalMode": "force_ask"}):
                plan = _single_task_plan("T-UPG-I06")

                def pause_handler(call):
                    if call["type_name"] == "ticket-flow-scout":
                        return "# Context\n- `src/types.ts`"
                    if call["type_name"] == "ticket-flow-planner":
                        return plan
                    raise AssertionError(call)

                first = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {
                            "cwd": str(repo_dir),
                            "missionId": "m-upgrade",
                            "ticket": {"id": "T-UPG-I06", "goal": "Start semi-auto then tighten"},
                        },
                        pause_handler,
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(first["status"], "awaiting_plan_approval")
                self.assertEqual(first["hitl"], "semi-auto")
                self.assertEqual(first["approvalMode"], "force_ask")

                def forbid_agents(call):
                    raise AssertionError(call)

                # Tightening on resume upgrades persisted floor monotonically to strict + cli-token
                upgraded = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {"cwd": str(repo_dir), "missionId": "m-upgrade", "hitl": "strict"},
                        forbid_agents,
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(upgraded["status"], "awaiting_plan_approval")
                self.assertEqual(upgraded["hitl"], "strict")
                self.assertEqual(upgraded["approvalMode"], "cli-token")

                # Subsequent missionId-only resume retains upgraded strict + cli-token
                after = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {"cwd": str(repo_dir), "missionId": "m-upgrade"},
                        forbid_agents,
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(after["status"], "awaiting_plan_approval")
                self.assertEqual(after["hitl"], "strict")
                self.assertEqual(after["approvalMode"], "cli-token")


if __name__ == "__main__":
    unittest.main()
