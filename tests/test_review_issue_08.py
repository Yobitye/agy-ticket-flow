import asyncio
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.dont_write_bytecode = True
_TESTS_DIR = str(Path(__file__).resolve().parent)
if _TESTS_DIR not in sys.path:
    sys.path.insert(0, _TESTS_DIR)

import test_workflows as wf


def short_chinese_block_report(source="reviewer"):
    return {
        "source": source,
        "verdict": "BLOCK",
        "findings": [
            {
                "id": "RV-1",
                "severity": "P0",
                "category": "correctness",
                "title": "除零返回错误",
                "location": "src/types.ts:1",
                "evidence": "除数为零未拦截",
                "attackPathOrRepro": "div(1,0) 返回 Infinity，验收要求返回 null",
                "blastRadius": "零除法结果错误",
                "minimalFix": "在除法前处理 b === 0",
                "verification": "断言 div(1,0) === null",
            }
        ],
    }


def vague_block_report(source="reviewer", fid="RV-VAGUE", location="unknown", evidence="looks bad"):
    return {
        "source": source,
        "verdict": "BLOCK",
        "findings": [
            {
                "id": fid,
                "severity": "P0",
                "category": "correctness",
                "title": "Vague blocker",
                "location": location,
                "evidence": evidence,
                "attackPathOrRepro": "n/a",
                "blastRadius": "unknown",
                "minimalFix": "fix it",
                "verification": "test",
            }
        ],
    }


def concrete_p0_report(source="reviewer", fid="RV-CLARIFIED"):
    return {
        "source": source,
        "verdict": "BLOCK",
        "findings": [
            {
                "id": fid,
                "severity": "P0",
                "category": "correctness",
                "title": "Division by zero returns Infinity",
                "location": "src/types.ts:1",
                "evidence": "div(a, b) at src/types.ts:1 divides by b without checking b === 0",
                "attackPathOrRepro": "Call div(1, 0) and observe Infinity instead of null",
                "blastRadius": "Corrupts numeric results",
                "minimalFix": "Return null when b === 0",
                "verification": "Assert div(1, 0) === null",
            }
        ],
    }


class TestReviewIssue08(unittest.TestCase):
    def _run_approved_workflow(self, preset, handler, *, mission_id, ticket, max_fix_rounds=0):
        tmp = self.enterContext(tempfile.TemporaryDirectory(prefix=f"agy-iss08-{preset}-"))
        tmp_path = Path(tmp)
        repo = tmp_path / "repo"
        wf.init_real_git_repo(repo)
        with patch.dict(os.environ, {"HOME": str(tmp_path), "PLUGIN_ROOT": str(wf.ROOT)}):
            with wf.isolated_env(str(tmp_path)):
                wf_script = wf.WORKFLOWS_DIR / f"{preset}.py"
                paused = asyncio.run(
                    wf.run_generated_workflow(
                        wf_script,
                        {"cwd": str(repo), "missionId": mission_id, "ticket": ticket},
                        handler,
                        str(repo),
                    )
                )
                self.assertEqual(paused["output"]["status"], "awaiting_plan_approval", paused["output"])
                digest = paused["output"]["pendingPlanDigest"]
                wf.run_guard_cli(
                    "grant-approval",
                    "--mission",
                    mission_id,
                    "--digest",
                    digest,
                    "--cwd",
                    str(repo),
                )
                resumed = asyncio.run(
                    wf.run_generated_workflow(
                        wf_script,
                        {
                            "cwd": str(repo),
                            "missionId": mission_id,
                            "planApproved": True,
                            "approvedPlanDigest": digest,
                            "maxFixRounds": max_fix_rounds,
                        },
                        handler,
                        str(repo),
                    )
                )
                return resumed, repo

    def test_short_chinese_block_never_delivers_in_standard_and_fast(self):
        ticket = {
            "id": "T-123",
            "goal": "除法结果处理",
            "acceptanceCriteria": ["除数为零时返回 null"],
        }
        plan = wf.sample_valid_plan("T-123")
        plan["tasks"] = plan["tasks"][:1]

        for preset in ("standard", "fast"):
            with self.subTest(preset=preset):
                def handler(call):
                    t = call["type_name"]
                    if t == "ticket-flow-scout":
                        return "Context: `src/types.ts`"
                    if t == "ticket-flow-planner":
                        return plan
                    if t == "ticket-flow-worker":
                        return wf.worker_ok("Added div", ["src/types.ts"])
                    if t == "ticket-flow-reviewer":
                        return short_chinese_block_report("reviewer")
                    if t == "ticket-flow-redteam":
                        return {"source": "redteam", "verdict": "OK", "findings": []}
                    raise AssertionError(f"Unexpected call: {call}")

                res, _ = self._run_approved_workflow(
                    preset, handler, mission_id=f"short-zh-{preset}", ticket=ticket, max_fix_rounds=0
                )
                out = res["output"]
                self.assertEqual(out["status"], "residual_risk", out)
                self.assertEqual(out["stopReason"], "max_fix_rounds", out)
                unresolved_ids = [f["id"] for f in out["residualRiskMemo"]["unresolvedFindings"]]
                self.assertIn("RV-1", unresolved_ids)
                self.assertTrue(
                    any("P0=1" in line and "filtered=0" in line for line in res["logs"]),
                    res["logs"],
                )

    def test_vague_block_filtered_to_zero_never_delivers_and_preserves_reasons_in_standard_and_fast(self):
        ticket = {
            "id": "T-VAGUE",
            "goal": "除法结果处理",
            "acceptanceCriteria": ["除数为零时返回 null"],
        }
        plan = wf.sample_valid_plan("T-VAGUE")
        plan["tasks"] = plan["tasks"][:1]

        for preset in ("standard", "fast"):
            with self.subTest(preset=preset):
                def handler(call):
                    t = call["type_name"]
                    if t == "ticket-flow-scout":
                        return "Context: `src/types.ts`"
                    if t == "ticket-flow-planner":
                        return plan
                    if t == "ticket-flow-worker":
                        return wf.worker_ok("Added div", ["src/types.ts"])
                    if t == "ticket-flow-reviewer":
                        return vague_block_report("reviewer", "RV-VAGUE", "unknown", "looks bad")
                    if t == "ticket-flow-redteam":
                        return {"source": "redteam", "verdict": "OK", "findings": []}
                    raise AssertionError(f"Unexpected call: {call}")

                res, _ = self._run_approved_workflow(
                    preset, handler, mission_id=f"vague-block-{preset}", ticket=ticket, max_fix_rounds=1
                )
                out = res["output"]
                self.assertEqual(out["status"], "residual_risk", out)
                self.assertEqual(out["stopReason"], "unresolved_dispute", out)
                self.assertIn("Location 'unknown' is empty or too vague", out.get("error", ""))
                self.assertTrue(out.get("verdictConflicts"), out)
                self.assertEqual(out["verdictConflicts"][0]["source"], "reviewer")
                self.assertEqual(out["verdictConflicts"][0]["rejectedP0Count"], 1)

                # Bounded 1x clarification pass must run and include the preserved rejection reason
                rev_calls = [c for c in res["invocations"] if c["type_name"] == "ticket-flow-reviewer"]
                self.assertEqual(len(rev_calls), 2, f"Expected initial + 1x clarification only, got {len(rev_calls)}")
                self.assertIn("Location 'unknown' is empty or too vague", rev_calls[1]["prompt"])

                # ResidualRiskDecisionMemo & artifact preserve the exact rejection reason
                memo = out["residualRiskMemo"]
                self.assertEqual(len(memo["unresolvedFindings"]), 1)
                self.assertEqual(memo["unresolvedFindings"][0]["id"], "RV-VAGUE")
                self.assertIn(
                    "Location 'unknown' is empty or too vague",
                    memo["unresolvedFindings"][0]["reasonUnresolved"],
                )
                self.assertEqual(memo["verifiedCriteria"][0]["status"], "unverified")

                conflict_artifact = out["artifacts"].get("verdictConflicts")
                self.assertTrue(conflict_artifact and Path(conflict_artifact).is_file(), out["artifacts"])
                saved_conflict = json.loads(Path(conflict_artifact).read_text(encoding="utf-8"))
                self.assertIn("Location 'unknown' is empty or too vague", saved_conflict["summary"])
                self.assertEqual(saved_conflict["rejectedFindings"][0]["id"], "RV-VAGUE")

    def test_verdict_conflict_clarification_can_supplement_concrete_p0_or_retract_to_ok(self):
        ticket = {
            "id": "T-CLARIFY",
            "goal": "除法结果处理",
            "acceptanceCriteria": ["除数为零时返回 null"],
        }
        plan = wf.sample_valid_plan("T-CLARIFY")
        plan["tasks"] = plan["tasks"][:1]

        # Case A: clarification supplies concrete P0 -> triggers Stage 4 fix round -> next review OK -> delivered
        rev_calls_a = {"n": 0}

        def handler_supplement(call):
            t = call["type_name"]
            if t == "ticket-flow-scout":
                return "Context: `src/types.ts`"
            if t == "ticket-flow-planner":
                return plan
            if t == "ticket-flow-worker":
                return wf.worker_ok("Implemented or fixed", ["src/types.ts"])
            if t == "ticket-flow-reviewer":
                rev_calls_a["n"] += 1
                if rev_calls_a["n"] == 1:
                    return vague_block_report("reviewer", "RV-SHORT", "src/types.ts:1", "too short")
                if rev_calls_a["n"] == 2:
                    return concrete_p0_report("reviewer", "RV-CLARIFIED")
                return {"source": "reviewer", "verdict": "OK", "findings": []}
            if t == "ticket-flow-redteam":
                return {"source": "redteam", "verdict": "OK", "findings": []}
            raise AssertionError(f"Unexpected call: {call}")

        res_a, _ = self._run_approved_workflow(
            "standard", handler_supplement, mission_id="clarify-supp", ticket=ticket, max_fix_rounds=1
        )
        self.assertEqual(res_a["output"]["status"], "delivered", res_a["output"])
        self.assertEqual(res_a["output"]["fixRoundsExecuted"], 1)
        self.assertEqual(rev_calls_a["n"], 3)

        # Case B: clarification explicitly retracts BLOCK to OK -> delivers cleanly with 0 fix rounds
        rev_calls_b = {"n": 0}

        def handler_retract(call):
            t = call["type_name"]
            if t == "ticket-flow-scout":
                return "Context: `src/types.ts`"
            if t == "ticket-flow-worker":
                return wf.worker_ok("Done", ["src/types.ts"])
            if t == "ticket-flow-reviewer":
                rev_calls_b["n"] += 1
                if rev_calls_b["n"] == 1:
                    return vague_block_report("reviewer", "RV-RETRACT", "src/types.ts:1", "有问题")
                return {"source": "reviewer", "verdict": "OK", "findings": []}
            raise AssertionError(f"Unexpected call: {call}")

        res_b, _ = self._run_approved_workflow(
            "fast", handler_retract, mission_id="clarify-retract", ticket=ticket, max_fix_rounds=1
        )
        self.assertEqual(res_b["output"]["status"], "delivered", res_b["output"])
        self.assertEqual(res_b["output"]["fixRoundsExecuted"], 0)
        self.assertEqual(rev_calls_b["n"], 2)

    def test_stage_1_5_plan_redteam_vague_block_halts_fail_closed_and_preserves_reasons(self):
        ticket = {
            "id": "T-PLAN-RT",
            "goal": "检查计划红队阻断冲突",
            "acceptanceCriteria": ["计划评审阻断不可静默放行"],
        }
        plan = wf.sample_valid_plan("T-PLAN-RT", need_plan_redteam=True)

        with tempfile.TemporaryDirectory(prefix="agy-iss08-planrt-") as tmp:
            tmp_path = Path(tmp)
            repo = tmp_path / "repo"
            wf.init_real_git_repo(repo)
            with patch.dict(os.environ, {"HOME": str(tmp_path), "PLUGIN_ROOT": str(wf.ROOT)}):
                with wf.isolated_env(str(tmp_path)):
                    def handler(call):
                        t = call["type_name"]
                        if t == "ticket-flow-scout":
                            return "Context: `src/types.ts`"
                        if t == "ticket-flow-planner":
                            return plan
                        if t == "ticket-flow-redteam":
                            return vague_block_report("redteam", "RT-PLAN-VAGUE", "unknown", "looks bad")
                        raise AssertionError(f"Unexpected call: {call}")

                    res = asyncio.run(
                        wf.run_generated_workflow(
                            wf.WORKFLOWS_DIR / "standard.py",
                            {"cwd": str(repo), "missionId": "plan-rt-conflict", "ticket": ticket},
                            handler,
                            str(repo),
                        )
                    )
                    out = res["output"]
                    self.assertEqual(out["status"], "residual_risk", out)
                    self.assertEqual(out["stopReason"], "unresolved_dispute", out)
                    self.assertIn("Location 'unknown' is empty or too vague", out.get("error", ""))
                    rt_calls = [c for c in res["invocations"] if c["type_name"] == "ticket-flow-redteam"]
                    self.assertEqual(len(rt_calls), 2)
                    self.assertEqual(out["residualRiskMemo"]["unresolvedFindings"][0]["id"], "RT-PLAN-VAGUE")
                    self.assertIn(
                        "Location 'unknown' is empty or too vague",
                        out["residualRiskMemo"]["unresolvedFindings"][0]["reasonUnresolved"],
                    )
                    self.assertTrue(Path(out["artifacts"]["verdictConflicts"]).is_file())


if __name__ == "__main__":
    unittest.main(verbosity=2)
