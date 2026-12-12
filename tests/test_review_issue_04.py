import asyncio
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True

TESTS_DIR = Path(__file__).resolve().parent
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

import test_workflows as wf  # noqa: E402

ROOT = wf.ROOT
WORKFLOWS_DIR = wf.WORKFLOWS_DIR


def _single_task_plan(ticket_id="T-ISSUE-04"):
    plan = wf.sample_valid_plan(ticket_id)
    plan["tasks"] = plan["tasks"][:1]
    return plan


class TestReviewIssue04TicketSpecInvalidation(unittest.TestCase):
    def test_standard_updated_acceptance_criteria_replans_and_propagates_to_worker_reviewer_redteam(self):
        """Issue 04 (standard): modifying acceptanceCriteria invalidates cached plan, revokes stale grant, and propagates new criteria to worker/reviewer/redteam."""
        with tempfile.TemporaryDirectory(prefix="agy-issue04-std-ac-") as tmp:
            repo_dir = Path(tmp) / "repo"
            wf.init_real_git_repo(repo_dir)
            art_dir = Path(tmp) / "art"
            with wf.isolated_env(tmp):
                ticket_v1 = {
                    "id": "T-123",
                    "goal": "更新数据约定",
                    "acceptanceCriteria": ["只返回数字"],
                }
                plan = _single_task_plan("T-123")

                def pause_handler(call):
                    if call["type_name"] == "ticket-flow-scout":
                        return "# Context\n- `src/types.ts`"
                    if call["type_name"] == "ticket-flow-planner":
                        return plan
                    raise AssertionError(f"Unexpected call during pause: {call}")

                initial = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {
                            "ticket": ticket_v1,
                            "missionId": "m-std-ac",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                        },
                        pause_handler,
                        str(repo_dir),
                    )
                )
                self.assertEqual(initial["output"]["status"], "awaiting_plan_approval")
                old_digest = initial["output"]["pendingPlanDigest"]
                old_ticket_digest = initial["output"]["ticketDigest"]
                self.assertEqual(len(old_ticket_digest), 64)

                # Grant a CLI approval token for v1 BEFORE updating the ticket spec
                wf.run_guard_cli(
                    "grant-approval",
                    "--mission",
                    "m-std-ac",
                    "--digest",
                    old_digest,
                    "--cwd",
                    str(repo_dir),
                )

                # Update acceptanceCriteria while keeping id, goal, and missionId identical
                ticket_v2 = {
                    "id": "T-123",
                    "goal": "更新数据约定",
                    "acceptanceCriteria": ["只返回字符串"],
                }
                second = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {
                            "ticket": ticket_v2,
                            "missionId": "m-std-ac",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                        },
                        pause_handler,
                        str(repo_dir),
                    )
                )
                self.assertEqual(second["output"]["status"], "awaiting_plan_approval")
                new_ticket_digest = second["output"]["ticketDigest"]
                self.assertNotEqual(new_ticket_digest, old_ticket_digest)

                # Scout and Planner MUST have re-run with the updated criteria
                second_scouts = [c for c in second["invocations"] if c["type_name"] == "ticket-flow-scout"]
                second_planners = [c for c in second["invocations"] if c["type_name"] == "ticket-flow-planner"]
                self.assertEqual(len(second_scouts), 1)
                self.assertEqual(len(second_planners), 1)
                self.assertIn("只返回字符串", second_scouts[0]["prompt"])
                self.assertNotIn("只返回数字", second_scouts[0]["prompt"])
                self.assertIn("只返回字符串", second_planners[0]["prompt"])
                self.assertNotIn("只返回数字", second_planners[0]["prompt"])

                # Stale CLI token granted before the ticket change MUST have been revoked
                stale_resume = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {
                            "missionId": "m-std-ac",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                            "planApproved": True,
                            "approvedPlanDigest": second["output"]["pendingPlanDigest"],
                        },
                        lambda c: (_ for _ in ()).throw(AssertionError(f"Stale token must not execute: {c}")),
                        str(repo_dir),
                    )
                )
                self.assertEqual(stale_resume["output"]["status"], "awaiting_plan_approval")
                self.assertEqual(len(stale_resume["invocations"]), 0)

                # Grant fresh approval for the replanned mission and resume without passing ticket
                wf.run_guard_cli(
                    "grant-approval",
                    "--mission",
                    "m-std-ac",
                    "--digest",
                    second["output"]["pendingPlanDigest"],
                    "--cwd",
                    str(repo_dir),
                )

                def exec_handler(call):
                    if call["type_name"] == "ticket-flow-worker":
                        (repo_dir / "src" / "types.ts").write_text("export type Result = string;\n", encoding="utf-8")
                        return wf.worker_ok("Updated Result to string", ["src/types.ts"])
                    if call["type_name"] == "ticket-flow-reviewer":
                        return {"source": "reviewer", "verdict": "OK", "findings": []}
                    if call["type_name"] == "ticket-flow-redteam":
                        return {"source": "redteam", "verdict": "OK", "findings": []}
                    raise AssertionError(f"Unexpected call during execution: {call}")

                resumed = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {
                            "missionId": "m-std-ac",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                            "planApproved": True,
                            "approvedPlanDigest": second["output"]["pendingPlanDigest"],
                            "maxFixRounds": 0,
                        },
                        exec_handler,
                        str(repo_dir),
                    )
                )
                self.assertEqual(resumed["output"]["status"], "delivered")

                workers = [c for c in resumed["invocations"] if c["type_name"] == "ticket-flow-worker"]
                reviewers = [c for c in resumed["invocations"] if c["type_name"] == "ticket-flow-reviewer"]
                redteams = [c for c in resumed["invocations"] if c["type_name"] == "ticket-flow-redteam"]
                self.assertEqual(len(workers), 1)
                self.assertEqual(len(reviewers), 1)
                self.assertEqual(len(redteams), 1)
                for call in workers + reviewers + redteams:
                    self.assertIn("只返回字符串", call["prompt"], f"{call['type_name']} missed updated criteria")
                    self.assertNotIn("只返回数字", call["prompt"], f"{call['type_name']} received stale criteria")

    def test_standard_updated_constraints_and_nongoals_invalidate_plan_and_replan(self):
        """Issue 04 (standard): changing constraints or nonGoals with identical id/goal/acceptanceCriteria invalidates cached plan and re-plans."""
        with tempfile.TemporaryDirectory(prefix="agy-issue04-std-cn-") as tmp:
            repo_dir = Path(tmp) / "repo"
            wf.init_real_git_repo(repo_dir)
            art_dir = Path(tmp) / "art"
            with wf.isolated_env(tmp):
                plan = _single_task_plan("T-CN-1")

                def pause_handler(call):
                    if call["type_name"] == "ticket-flow-scout":
                        return "# Context\n- `src/types.ts`"
                    if call["type_name"] == "ticket-flow-planner":
                        return plan
                    raise AssertionError(call)

                base_ticket = {
                    "id": "T-CN-1",
                    "goal": "调整类型导出",
                    "acceptanceCriteria": ["保持单测通过"],
                    "constraints": ["只读不改配置"],
                    "nonGoals": ["不重构认证模块"],
                }
                p1 = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {"ticket": base_ticket, "missionId": "m-cn", "cwd": str(repo_dir), "artifactDir": str(art_dir)},
                        pause_handler,
                        str(repo_dir),
                    )
                )
                self.assertEqual(p1["output"]["status"], "awaiting_plan_approval")

                # 1. Change constraints only
                t_constraints = dict(base_ticket, constraints=["禁止新增外部依赖"])
                p2 = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {"ticket": t_constraints, "missionId": "m-cn", "cwd": str(repo_dir), "artifactDir": str(art_dir)},
                        pause_handler,
                        str(repo_dir),
                    )
                )
                self.assertEqual(p2["output"]["status"], "awaiting_plan_approval")
                self.assertNotEqual(p2["output"]["ticketDigest"], p1["output"]["ticketDigest"])
                self.assertEqual(len([c for c in p2["invocations"] if c["type_name"] == "ticket-flow-planner"]), 1)

                # 2. Change nonGoals only
                t_nongoals = dict(t_constraints, nonGoals=["不修改数据库迁移"])
                p3 = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {"ticket": t_nongoals, "missionId": "m-cn", "cwd": str(repo_dir), "artifactDir": str(art_dir)},
                        pause_handler,
                        str(repo_dir),
                    )
                )
                self.assertEqual(p3["output"]["status"], "awaiting_plan_approval")
                self.assertNotEqual(p3["output"]["ticketDigest"], p2["output"]["ticketDigest"])
                self.assertEqual(len([c for c in p3["invocations"] if c["type_name"] == "ticket-flow-planner"]), 1)

                # Approve and verify Worker, Reviewer, RedTeam receive latest constraints & nonGoals
                digest = p3["output"]["pendingPlanDigest"]
                wf.run_guard_cli("grant-approval", "--mission", "m-cn", "--digest", digest, "--cwd", str(repo_dir))

                def exec_handler(call):
                    if call["type_name"] == "ticket-flow-worker":
                        (repo_dir / "src" / "types.ts").write_text("export type Stable = string;\n", encoding="utf-8")
                        return wf.worker_ok("Done", ["src/types.ts"])
                    if call["type_name"] == "ticket-flow-reviewer":
                        return {"source": "reviewer", "verdict": "OK", "findings": []}
                    if call["type_name"] == "ticket-flow-redteam":
                        return {"source": "redteam", "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                delivered = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {
                            "missionId": "m-cn",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                            "planApproved": True,
                            "approvedPlanDigest": digest,
                            "maxFixRounds": 0,
                        },
                        exec_handler,
                        str(repo_dir),
                    )
                )
                self.assertEqual(delivered["output"]["status"], "delivered")
                for role in ("ticket-flow-worker", "ticket-flow-reviewer", "ticket-flow-redteam"):
                    calls = [c for c in delivered["invocations"] if c["type_name"] == role]
                    self.assertEqual(len(calls), 1, role)
                    self.assertIn("禁止新增外部依赖", calls[0]["prompt"])
                    self.assertIn("不修改数据库迁移", calls[0]["prompt"])
                    self.assertNotIn("只读不改配置", calls[0]["prompt"])
                    self.assertNotIn("不重构认证模块", calls[0]["prompt"])

    def test_fast_updated_ticket_changes_digest_rescouts_and_keeps_force_ask_guard_parity(self):
        """Issue 04 (fast): changing acceptanceCriteria/constraints/nonGoals updates fastScope & pendingPlanDigest, re-scouts, keeps guard force_ask parity, and propagates to worker & reviewer."""
        with tempfile.TemporaryDirectory(prefix="agy-issue04-fast-") as tmp:
            repo_dir = Path(tmp) / "repo"
            wf.init_real_git_repo(repo_dir)
            art_dir = Path(tmp) / "art"
            with wf.isolated_env(tmp, user_config={"hitl": "semi-auto", "hitlApprovalMode": "force_ask"}):
                scout_handler = (
                    lambda c: "# Context\n- `src/types.ts`"
                    if c["type_name"] == "ticket-flow-scout"
                    else (_ for _ in ()).throw(AssertionError(c))
                )

                t1 = {
                    "id": "T-FAST-04",
                    "goal": "更新返回约定",
                    "acceptanceCriteria": ["只返回数字"],
                    "constraints": ["仅修改 src/types.ts"],
                    "nonGoals": ["不改 src/index.ts"],
                }
                p1 = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {"ticket": t1, "missionId": "m-fast-04", "cwd": str(repo_dir), "artifactDir": str(art_dir)},
                        scout_handler,
                        str(repo_dir),
                    )
                )
                self.assertEqual(p1["output"]["status"], "awaiting_plan_approval")
                d1 = p1["output"]["pendingPlanDigest"]

                # Change acceptanceCriteria
                t2 = dict(t1, acceptanceCriteria=["只返回字符串"])
                p2 = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {"ticket": t2, "missionId": "m-fast-04", "cwd": str(repo_dir), "artifactDir": str(art_dir)},
                        scout_handler,
                        str(repo_dir),
                    )
                )
                self.assertEqual(p2["output"]["status"], "awaiting_plan_approval")
                d2 = p2["output"]["pendingPlanDigest"]
                self.assertNotEqual(d2, d1)
                self.assertEqual(len([c for c in p2["invocations"] if c["type_name"] == "ticket-flow-scout"]), 1)

                # Change constraints & nonGoals
                t3 = dict(t2, constraints=["必须保持向后兼容"], nonGoals=["不修改测试夹具"])
                p3 = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {"ticket": t3, "missionId": "m-fast-04", "cwd": str(repo_dir), "artifactDir": str(art_dir)},
                        scout_handler,
                        str(repo_dir),
                    )
                )
                self.assertEqual(p3["output"]["status"], "awaiting_plan_approval")
                d3 = p3["output"]["pendingPlanDigest"]
                self.assertNotEqual(d3, d2)
                self.assertEqual(len([c for c in p3["invocations"] if c["type_name"] == "ticket-flow-scout"]), 1)
                self.assertEqual(p3["output"]["scope"]["constraints"], ["必须保持向后兼容"])
                self.assertEqual(p3["output"]["scope"]["nonGoals"], ["不修改测试夹具"])
                self.assertEqual(p3["output"]["scope"]["ticketDigest"], p3["output"]["ticketDigest"])

                # Old digest d1 MUST be denied by PreToolUse force_ask guard
                def invoke_hook(digest_to_use):
                    payload = {
                        "hookEventName": "PreToolUse",
                        "cwd": str(repo_dir),
                        "conversationId": "conv-issue04-fa",
                        "toolCall": {
                            "id": f"tc-{digest_to_use[:8]}",
                            "name": "run_workflow",
                            "args": {
                                "ScriptPath": str(WORKFLOWS_DIR / "fast.py"),
                                "Args": {
                                    "missionId": "m-fast-04",
                                    "planApproved": True,
                                    "approvedPlanDigest": digest_to_use,
                                    "cwd": str(repo_dir),
                                },
                            },
                        },
                    }
                    proc = subprocess.run(
                        ["node", str(ROOT / "hooks" / "guard.mjs")],
                        cwd=str(ROOT),
                        input=json.dumps(payload),
                        capture_output=True,
                        text=True,
                        env=os.environ.copy(),
                        check=True,
                    )
                    return json.loads(proc.stdout)

                self.assertEqual(invoke_hook(d1)["decision"], "deny")
                # New digest d3 MUST match JS computePlanDigest(missionState.fastScope) -> force_ask
                self.assertEqual(invoke_hook(d3)["decision"], "force_ask")

                def exec_fast(call):
                    if call["type_name"] == "ticket-flow-worker":
                        (repo_dir / "src" / "types.ts").write_text("export type FastResult = string;\n", encoding="utf-8")
                        return wf.worker_ok("Done", ["src/types.ts"])
                    if call["type_name"] == "ticket-flow-reviewer":
                        return {"source": "reviewer", "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                delivered = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "missionId": "m-fast-04",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                            "planApproved": True,
                            "approvedPlanDigest": d3,
                            "maxFixRounds": 0,
                        },
                        exec_fast,
                        str(repo_dir),
                    )
                )
                self.assertEqual(delivered["output"]["status"], "delivered")
                for role in ("ticket-flow-worker", "ticket-flow-reviewer"):
                    calls = [c for c in delivered["invocations"] if c["type_name"] == role]
                    self.assertEqual(len(calls), 1, role)
                    self.assertIn("只返回字符串", calls[0]["prompt"])
                    self.assertIn("必须保持向后兼容", calls[0]["prompt"])
                    self.assertIn("不修改测试夹具", calls[0]["prompt"])
                    self.assertNotIn("只返回数字", calls[0]["prompt"])
                    self.assertNotIn("仅修改 src/types.ts", calls[0]["prompt"])

    def test_auto_match_without_mission_id_rejects_stale_state_on_spec_change(self):
        """Issue 04 (auto-match): without missionId, same id & goal with modified acceptanceCriteria/constraints must NOT reuse paused state."""
        for preset in ("standard", "fast"):
            with self.subTest(preset=preset):
                with tempfile.TemporaryDirectory(prefix=f"agy-issue04-auto-{preset}-") as tmp:
                    repo_dir = Path(tmp) / "repo"
                    wf.init_real_git_repo(repo_dir)
                    art_dir = Path(tmp) / "art"
                    with wf.isolated_env(tmp):
                        plan = _single_task_plan("T-AUTO-04")

                        def pause_handler(call):
                            if call["type_name"] == "ticket-flow-scout":
                                return "# Context\n- `src/types.ts`"
                            if call["type_name"] == "ticket-flow-planner":
                                return plan
                            raise AssertionError(call)

                        t1 = {
                            "id": "T-AUTO-04",
                            "goal": "统一响应类型",
                            "acceptanceCriteria": ["只返回数字"],
                        }
                        p1 = asyncio.run(
                            wf.run_generated_workflow(
                                WORKFLOWS_DIR / f"{preset}.py",
                                {"ticket": t1, "cwd": str(repo_dir), "artifactDir": str(art_dir)},
                                pause_handler,
                                str(repo_dir),
                            )
                        )
                        self.assertEqual(p1["output"]["status"], "awaiting_plan_approval")
                        self.assertEqual(p1["output"]["missionId"], "T-AUTO-04")

                        # Re-running with IDENTICAL ticket spec reuses cached paused state (0 agent calls)
                        p_same = asyncio.run(
                            wf.run_generated_workflow(
                                WORKFLOWS_DIR / f"{preset}.py",
                                {"ticket": dict(t1), "cwd": str(repo_dir), "artifactDir": str(art_dir)},
                                lambda c: (_ for _ in ()).throw(AssertionError(f"Identical ticket should reuse paused state: {c}")),
                                str(repo_dir),
                            )
                        )
                        self.assertEqual(p_same["output"]["status"], "awaiting_plan_approval")
                        self.assertEqual(len(p_same["invocations"]), 0)

                        # Re-running WITHOUT missionId with different acceptanceCriteria MUST NOT reuse paused state
                        t2 = {
                            "id": "T-AUTO-04",
                            "goal": "统一响应类型",
                            "acceptanceCriteria": ["只返回字符串"],
                        }
                        p2 = asyncio.run(
                            wf.run_generated_workflow(
                                WORKFLOWS_DIR / f"{preset}.py",
                                {"ticket": t2, "cwd": str(repo_dir), "artifactDir": str(art_dir)},
                                pause_handler,
                                str(repo_dir),
                            )
                        )
                        self.assertEqual(p2["output"]["status"], "awaiting_plan_approval")
                        self.assertNotEqual(p2["output"]["ticketDigest"], p1["output"]["ticketDigest"])
                        scouts = [c for c in p2["invocations"] if c["type_name"] == "ticket-flow-scout"]
                        self.assertEqual(len(scouts), 1)
                        self.assertIn("只返回字符串", scouts[0]["prompt"])
                        self.assertNotIn("只返回数字", scouts[0]["prompt"])

                        # Approve and verify Worker + Reviewer receive updated criteria
                        digest = p2["output"]["pendingPlanDigest"]
                        wf.run_guard_cli("grant-approval", "--mission", "T-AUTO-04", "--digest", digest, "--cwd", str(repo_dir))

                        def exec_handler(call):
                            if call["type_name"] == "ticket-flow-worker":
                                (repo_dir / "src" / "types.ts").write_text("export type AutoRes = string;\n", encoding="utf-8")
                                return wf.worker_ok("Done", ["src/types.ts"])
                            if call["type_name"] == "ticket-flow-reviewer":
                                return {"source": "reviewer", "verdict": "OK", "findings": []}
                            if call["type_name"] == "ticket-flow-redteam":
                                return {"source": "redteam", "verdict": "OK", "findings": []}
                            raise AssertionError(call)

                        delivered = asyncio.run(
                            wf.run_generated_workflow(
                                WORKFLOWS_DIR / f"{preset}.py",
                                {
                                    "missionId": "T-AUTO-04",
                                    "cwd": str(repo_dir),
                                    "artifactDir": str(art_dir),
                                    "planApproved": True,
                                    "approvedPlanDigest": digest,
                                    "maxFixRounds": 0,
                                },
                                exec_handler,
                                str(repo_dir),
                            )
                        )
                        self.assertEqual(delivered["output"]["status"], "delivered")
                        for c in delivered["invocations"]:
                            if c["type_name"] in ("ticket-flow-worker", "ticket-flow-reviewer", "ticket-flow-redteam"):
                                self.assertIn("只返回字符串", c["prompt"])
                                self.assertNotIn("只返回数字", c["prompt"])

    def test_security_invariants_and_prelude_helpers(self):
        """Issue 04 invariants: planApproved+ticket still fails closed, strict cross-preset cannot be bypassed via ticket change, and helpers preserve HITL fields."""
        prelude = wf.load_prelude_module()

        # 1. Unit tests for compute_ticket_digest / detect_ticket_spec_changed / normalize_mission_state / reset_mission_state_for_ticket_change
        t_a = {"id": "T-1", "goal": "Goal", "acceptanceCriteria": ["A"], "constraints": ["C1"], "nonGoals": ["N1"], "riskHints": ["R1"]}
        t_b = {"id": "T-1", "goal": "Goal", "acceptanceCriteria": ["B"], "constraints": ["C1"], "nonGoals": ["N1"], "riskHints": ["R1"]}
        t_c = {"id": "T-1", "goal": "Goal", "acceptanceCriteria": ["A"], "constraints": ["C2"], "nonGoals": ["N1"], "riskHints": ["R1"]}
        t_d = {"id": "T-1", "goal": "Goal", "acceptanceCriteria": ["A"], "constraints": ["C1"], "nonGoals": ["N2"], "riskHints": ["R1"]}
        t_e = {"id": "T-1", "goal": "Goal", "acceptanceCriteria": ["A"], "constraints": ["C1"], "nonGoals": ["N1"], "riskHints": ["R2"]}
        digests = {prelude.compute_ticket_digest(t) for t in (t_a, t_b, t_c, t_d, t_e)}
        self.assertEqual(len(digests), 5)

        legacy_state = {
            "schemaVersion": 1,
            "missionId": "m-legacy",
            "ticketId": "T-1",
            "preset": "standard",
            "completedStages": ["intake", "scout", "plan"],
            "ticket": dict(t_a),
            "plan": _single_task_plan("T-1"),
            "fastScope": {"preset": "fast"},
            "taskReceipts": {"t1": {"state": "completed"}},
            "patchManifest": [{"taskKey": "t1"}],
            "awaitingPlanApproval": True,
            "planApproved": True,
            "pendingPlanDigest": "a" * 64,
            "approvedPlanDigest": "a" * 64,
            "fixRound": 2,
            "requiredHitl": "strict",
            "requiredApprovalMode": "cli-token",
            "approvalMode": "cli-token",
        }
        self.assertFalse(prelude.detect_ticket_spec_changed(legacy_state, t_a))
        self.assertTrue(prelude.detect_ticket_spec_changed(legacy_state, t_b))

        # Tampered ticketDigest mismatch is detected fail-closed
        tampered = dict(legacy_state, ticketDigest="0" * 64)
        self.assertTrue(prelude.detect_ticket_spec_changed(tampered, t_a))

        # normalize_mission_state backfills ticketDigest and allows explicit ticket parameter to update ticket
        norm_legacy = prelude.normalize_mission_state(legacy_state, "m-legacy")
        self.assertEqual(norm_legacy["ticketDigest"], prelude.compute_ticket_digest(t_a))
        norm_updated = prelude.normalize_mission_state(legacy_state, "m-legacy", ticket=t_b)
        self.assertEqual(norm_updated["ticket"]["acceptanceCriteria"], ["B"])
        self.assertEqual(norm_updated["ticketDigest"], prelude.compute_ticket_digest(t_b))

        # reset_mission_state_for_ticket_change resets progress/artifacts while preserving preset & stricter HITL fields
        reset = prelude.reset_mission_state_for_ticket_change(legacy_state, "m-legacy", t_b, preset="standard")
        self.assertEqual(reset["ticket"]["acceptanceCriteria"], ["B"])
        self.assertEqual(reset["ticketDigest"], prelude.compute_ticket_digest(t_b))
        self.assertEqual(reset["completedStages"], [])
        self.assertIsNone(reset["plan"])
        self.assertIsNone(reset["fastScope"])
        self.assertFalse(reset["awaitingPlanApproval"])
        self.assertFalse(reset["planApproved"])
        self.assertEqual(reset["pendingPlanDigest"], "")
        self.assertEqual(reset["approvedPlanDigest"], "")
        self.assertEqual(reset["taskReceipts"], {})
        self.assertEqual(reset["patchManifest"], [])
        self.assertEqual(reset["fixRound"], 0)
        self.assertEqual(reset["preset"], "standard")
        self.assertEqual(reset["requiredHitl"], "strict")
        self.assertEqual(reset["requiredApprovalMode"], "cli-token")
        self.assertEqual(reset["approvalMode"], "cli-token")

        # 2. E2E invariants: planApproved=True + new ticket stays fail-closed, and strict cross-preset downgrade is blocked even with modified ticket
        with tempfile.TemporaryDirectory(prefix="agy-issue04-sec-") as tmp:
            repo_dir = Path(tmp) / "repo"
            wf.init_real_git_repo(repo_dir)
            art_dir = Path(tmp) / "art"
            with wf.isolated_env(tmp):
                plan = _single_task_plan("T-SEC-04")

                def strict_pause(call):
                    if call["type_name"] == "ticket-flow-scout":
                        return "# Context\n- `src/types.ts`"
                    if call["type_name"] == "ticket-flow-planner":
                        return plan
                    if call["type_name"] == "ticket-flow-redteam":
                        return {"source": "redteam", "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                t1 = {"id": "T-SEC-04", "goal": "安全约束测试", "acceptanceCriteria": ["条件A"]}
                paused = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "strict.py",
                        {"ticket": t1, "missionId": "m-sec-04", "cwd": str(repo_dir), "artifactDir": str(art_dir)},
                        strict_pause,
                        str(repo_dir),
                    )
                )
                self.assertEqual(paused["output"]["status"], "awaiting_plan_approval")
                digest = paused["output"]["pendingPlanDigest"]
                wf.run_guard_cli("grant-approval", "--mission", "m-sec-04", "--digest", digest, "--cwd", str(repo_dir))

                t2 = {"id": "T-SEC-04", "goal": "安全约束测试", "acceptanceCriteria": ["条件B"]}
                # Attempt A: planApproved=True + new ticket -> rejected fail-closed, saved state & grant untouched
                hijack = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "strict.py",
                        {
                            "ticket": t2,
                            "missionId": "m-sec-04",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                            "planApproved": True,
                            "approvedPlanDigest": digest,
                        },
                        lambda c: (_ for _ in ()).throw(AssertionError(f"Should stay paused: {c}")),
                        str(repo_dir),
                    )
                )
                self.assertEqual(hijack["output"]["status"], "awaiting_plan_approval")
                persisted = prelude.load_mission_state(str(repo_dir), "m-sec-04")
                self.assertEqual(persisted["ticket"]["acceptanceCriteria"], ["条件A"])

                # Attempt B: Cross-preset downgrade standard.py on strict mission with modified ticket -> fails closed at preflight
                downgrade = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {
                            "ticket": t2,
                            "missionId": "m-sec-04",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                        },
                        lambda c: (_ for _ in ()).throw(AssertionError(f"Cross-preset must fail at preflight: {c}")),
                        str(repo_dir),
                    )
                )
                self.assertEqual(downgrade["output"]["status"], "residual_risk")
                self.assertEqual(downgrade["output"]["stopReason"], "gate_failed")
                self.assertIn("Refusing to resume strict mission 'm-sec-04'", downgrade["output"]["error"])
                persisted_after = prelude.load_mission_state(str(repo_dir), "m-sec-04")
                self.assertEqual(persisted_after["preset"], "strict")
                self.assertEqual(persisted_after["ticket"]["acceptanceCriteria"], ["条件A"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
