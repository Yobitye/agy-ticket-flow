import asyncio
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.dont_write_bytecode = True

TESTS_DIR = Path(__file__).resolve().parent
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

import test_workflows as wf

ROOT = wf.ROOT
WORKFLOWS_DIR = wf.WORKFLOWS_DIR


def single_task_plan(ticket_id="T-ISSUE03", verify_commands=None):
    plan = wf.sample_valid_plan(ticket_id)
    plan["tasks"] = [dict(plan["tasks"][0])]
    if verify_commands is not None:
        plan["tasks"][0]["verifyCommands"] = list(verify_commands)
    return plan


class TestReviewIssue03VerificationAudit(unittest.TestCase):
    def setUp(self):
        self.prelude = wf.load_prelude_module()

    def _run_approved_standard(self, repo_dir: Path, mission_id: str, plan: dict, worker_fn, *, ticket=None, max_fix_rounds=0, reviewer_fn=None, redteam_fn=None, extra_args=None):
        ticket_obj = ticket or {"id": plan["ticketId"], "goal": "Verify worker check gating", "acceptanceCriteria": ["Pass verification"]}

        def handler(call):
            role = call["type_name"]
            if role == "ticket-flow-scout":
                return "Context: `src/types.ts`"
            if role == "ticket-flow-planner":
                return plan
            if role == "ticket-flow-worker":
                return worker_fn(call)
            if role == "ticket-flow-integrator":
                return wf.worker_ok("Integrated cleanly", [])
            if role == "ticket-flow-reviewer":
                return reviewer_fn(call) if reviewer_fn else {"source": "reviewer", "verdict": "OK", "findings": []}
            if role == "ticket-flow-redteam":
                return redteam_fn(call) if redteam_fn else {"source": "redteam", "verdict": "OK", "findings": []}
            raise AssertionError(f"Unexpected role: {role}")

        base_args = {"cwd": str(repo_dir), "missionId": mission_id, "ticket": ticket_obj}
        if extra_args:
            base_args.update(extra_args)

        paused = asyncio.run(
            wf.run_generated_workflow(WORKFLOWS_DIR / "standard.py", base_args, handler, str(repo_dir))
        )["output"]
        self.assertEqual(paused["status"], "awaiting_plan_approval", paused)
        digest = paused["pendingPlanDigest"]
        wf.run_guard_cli("grant-approval", "--mission", mission_id, "--digest", digest, "--cwd", str(repo_dir))

        resume_args = {
            "cwd": str(repo_dir),
            "missionId": mission_id,
            "planApproved": True,
            "approvedPlanDigest": digest,
            "maxFixRounds": max_fix_rounds,
        }
        if extra_args:
            resume_args.update(extra_args)

        return asyncio.run(
            wf.run_generated_workflow(WORKFLOWS_DIR / "standard.py", resume_args, handler, str(repo_dir))
        )

    def test_schema_includes_optional_verification_checks_and_preserves_backcompat(self):
        schema = self.prelude.WORKER_RESULT_SCHEMA
        self.assertFalse(schema.get("additionalProperties"))
        self.assertEqual(
            schema["required"],
            ["summary", "changedFiles", "verificationResults", "skillReceipt", "escalations"],
        )
        self.assertIn("verificationChecks", schema["properties"])
        vc_item = schema["properties"]["verificationChecks"]["items"]
        self.assertFalse(vc_item.get("additionalProperties"))
        self.assertEqual(vc_item["required"], ["command", "status"])
        self.assertEqual(
            vc_item["properties"]["status"]["enum"],
            ["passed", "failed", "unverified", "skipped"],
        )
        self.assertEqual(vc_item["properties"]["exitCode"]["type"], ["integer", "null"])

    def test_unit_audit_worker_verification_fail_unverified_and_pass_cases(self):
        audit = self.prelude.audit_worker_verification

        # Explicit failure strings (EN + ZH + non-zero exit codes)
        fail_texts = [
            "node assertion failed, exit code 1",
            "exited with code 2",
            "exit status: 127",
            "returncode=1",
            "rc=1",
            "退出码 1",
            "退出码: 1",
            "返回码 2",
            "AssertionError: expected 1 to equal 2",
            "tests failed",
            "1 failed, 5 passed",
            "passed: 5, failed: 1",
            "FAILED",
            "FAIL: test_divide",
            "验证失败",
            "测试失败，退出码 1",
            "断言失败",
            "校验未通过",
            "10个失败",
            "cmd1 exit code 0; cmd2 exit code 1",
        ]
        for txt in fail_texts:
            res = dict(wf.worker_ok("Done", []), verificationResults=txt)
            r = audit("t1", res, required_commands=["npm test"])
            self.assertFalse(r["ok"], f"Expected failure for {txt!r}, got {r}")
            self.assertEqual(r["status"], "failed", f"Expected status='failed' for {txt!r}, got {r}")

        # Explicit passing / zero-failure strings MUST NOT falsely trigger failure
        pass_texts = [
            "0 failures",
            "0 failed, 5 passed",
            "5 passed, 0 failed, 0 errors",
            "passed: 10, failed: 0, errors: 0",
            "All checks passed, without failures, exit code 0",
            "exit code 0",
            "退出码 0，0个失败，全部通过",
            "无失败，测试通过",
            "10 passed, 2 skipped",
            "test_failed_verification: ok",
            "test-failed-case passed (no failed checks)",
            "Checked",
            "ok",
        ]
        for txt in pass_texts:
            res = dict(wf.worker_ok("Done", []), verificationResults=txt)
            r = audit("t1", res, required_commands=["npm test"])
            self.assertTrue(r["ok"], f"False positive failure for {txt!r}: {r}")
            self.assertEqual(r["status"], "passed", f"Expected status='passed' for {txt!r}: {r}")
            self.assertEqual(len(r["checks"]), 1)
            self.assertEqual(r["checks"][0]["command"], "npm test")
            self.assertEqual(r["checks"][0]["status"], "passed")

        # Unverified / skipped / empty when required_commands is non-empty MUST block
        unverified_texts = ["", "   ", "skipped", "none", "N/A", "not run", "not executed", "unverified", "无", "未执行", "未验证", "跳过", "Verification was skipped"]
        for txt in unverified_texts:
            res = dict(wf.worker_ok("Done", []), verificationResults=txt)
            r = audit("t1", res, required_commands=["npm test"])
            self.assertFalse(r["ok"], f"Expected unverified block for {txt!r}, got {r}")
            self.assertEqual(r["status"], "unverified", f"Expected status='unverified' for {txt!r}, got {r}")
            self.assertEqual(r["unverifiedCommands"], ["npm test"])
            self.assertEqual(r["checks"][0]["status"], "unverified")

        # Contradictions in structured verificationChecks
        # 1) status='passed' with exitCode=1 -> failed
        res_bad_exit = dict(
            wf.worker_ok("Done", []),
            verificationChecks=[{"command": "npm test", "status": "passed", "exitCode": 1, "evidence": "ok"}],
        )
        r_bad_exit = audit("t1", res_bad_exit, required_commands=["npm test"])
        self.assertFalse(r_bad_exit["ok"])
        self.assertEqual(r_bad_exit["status"], "failed")
        self.assertEqual(r_bad_exit["checks"][0]["status"], "failed")
        self.assertEqual(r_bad_exit["checks"][0]["exitCode"], 1)

        # 2) status='passed' with bool exitCode=True -> failed
        res_bool_exit = dict(
            wf.worker_ok("Done", []),
            verificationChecks=[{"command": "npm test", "status": "passed", "exitCode": True, "evidence": "ok"}],
        )
        r_bool_exit = audit("t1", res_bool_exit, required_commands=["npm test"])
        self.assertFalse(r_bool_exit["ok"])
        self.assertEqual(r_bool_exit["status"], "failed")

        # 3) status='passed' in checks but failure in verificationResults -> failed
        res_contradict = dict(
            wf.worker_ok("Done", []),
            verificationResults="node assertion failed, exit code 1",
            verificationChecks=[{"command": "npm test", "status": "passed", "exitCode": 0, "evidence": "ok"}],
        )
        r_contradict = audit("t1", res_contradict, required_commands=["npm test"])
        self.assertFalse(r_contradict["ok"])
        self.assertEqual(r_contradict["status"], "failed")

        # 4) missing required command in verificationChecks -> unverified
        res_missing_req = dict(
            wf.worker_ok("Done", []),
            verificationChecks=[{"command": "npm test", "status": "passed", "exitCode": 0, "evidence": "ok"}],
        )
        r_missing_req = audit("t1", res_missing_req, required_commands=["npm test", "npm run lint"])
        self.assertFalse(r_missing_req["ok"])
        self.assertEqual(r_missing_req["status"], "unverified")
        self.assertEqual(r_missing_req["unverifiedCommands"], ["npm run lint"])

    def test_e2e_free_text_verification_failure_with_none_escalation_blocks_delivery(self):
        with tempfile.TemporaryDirectory(prefix="agy-issue03-freetext-") as tmp:
            with patch.dict(os.environ, {"HOME": tmp, "PLUGIN_ROOT": str(ROOT)}), wf.isolated_env(tmp):
                repo = Path(tmp) / "repo"
                wf.init_real_git_repo(repo)
                verify_cmd = """node -e 'require("node:assert").strictEqual(1, 2)'"""
                plan = single_task_plan("T-I03-1", verify_commands=[verify_cmd])

                def work(_call):
                    rc = subprocess.run(
                        ["node", "-e", 'require("node:assert").strictEqual(1, 2)'],
                        cwd=str(repo),
                        capture_output=True,
                    ).returncode
                    self.assertEqual(rc, 1)
                    return dict(
                        wf.worker_ok("Updated Count", []),
                        verificationResults=f"node assertion failed, exit code {rc}",
                        escalations="None",
                    )

                reviewer_called = {"n": 0}

                def forbid_reviewer(_call):
                    reviewer_called["n"] += 1
                    return {"source": "reviewer", "verdict": "OK", "findings": []}

                res = self._run_approved_standard(repo, "m-i03-1", plan, work, reviewer_fn=forbid_reviewer)
                out = res["output"]
                self.assertNotEqual(out["status"], "delivered")
                self.assertEqual(out["status"], "residual_risk")
                self.assertEqual(out["stopReason"], "gate_failed")
                self.assertEqual(reviewer_called["n"], 0, "Reviewer must not run after worker verification failure")
                self.assertIn("exit code 1", out["error"].lower())

                vs = out["verificationSummary"]
                self.assertEqual(vs["status"], "failed")
                self.assertEqual(vs["hostGates"], {"status": "unverified", "skipped": True, "trusted": False, "results": []})
                self.assertEqual(vs["workerVerification"]["freeze-types"]["status"], "failed")
                self.assertEqual(vs["workerVerification"]["freeze-types"]["checks"][0]["command"], verify_cmd)
                self.assertEqual(vs["workerVerification"]["freeze-types"]["checks"][0]["exitCode"], 1)

                st = self.prelude.load_mission_state(str(repo), "m-i03-1")
                self.assertEqual(st["taskReceipts"]["freeze-types"]["state"], "failed")
                self.assertEqual(st["taskReceipts"]["freeze-types"]["verificationStatus"], "failed")

    def test_e2e_structured_verification_checks_failed_and_nonzero_exit_block_delivery(self):
        with tempfile.TemporaryDirectory(prefix="agy-issue03-struct-") as tmp:
            with patch.dict(os.environ, {"HOME": tmp, "PLUGIN_ROOT": str(ROOT)}), wf.isolated_env(tmp):
                for case_name, check_entry in (
                    ("explicit_failed_status", {"command": "npm test", "status": "failed", "exitCode": 1, "evidence": "AssertionError"}),
                    ("nonzero_exit_with_passed_status", {"command": "npm test", "status": "passed", "exitCode": 2, "evidence": "done"}),
                ):
                    repo = Path(tmp) / f"repo-{case_name}"
                    wf.init_real_git_repo(repo)
                    plan = single_task_plan(f"T-{case_name}", verify_commands=["npm test"])

                    def work(_call, _entry=check_entry):
                        return dict(
                            wf.worker_ok("Implemented", []),
                            verificationResults="Completed checks",
                            verificationChecks=[_entry],
                        )

                    res = self._run_approved_standard(repo, f"m-{case_name}", plan, work)
                    out = res["output"]
                    self.assertEqual(out["status"], "residual_risk", case_name)
                    self.assertEqual(out["stopReason"], "gate_failed", case_name)
                    self.assertEqual(out["verificationSummary"]["workerVerification"]["freeze-types"]["status"], "failed")

    def test_e2e_skipped_or_empty_verification_when_verify_commands_required_blocks_and_marks_unverified(self):
        with tempfile.TemporaryDirectory(prefix="agy-issue03-unverified-") as tmp:
            with patch.dict(os.environ, {"HOME": tmp, "PLUGIN_ROOT": str(ROOT)}), wf.isolated_env(tmp):
                for idx, val in enumerate(("skipped", "", "未执行")):
                    repo = Path(tmp) / f"repo-unv-{idx}"
                    wf.init_real_git_repo(repo)
                    plan = single_task_plan(f"T-UNV-{idx}", verify_commands=["npm test"])

                    def work(_call, _v=val):
                        return dict(wf.worker_ok("Done", []), verificationResults=_v)

                    res = self._run_approved_standard(repo, f"m-unv-{idx}", plan, work)
                    out = res["output"]
                    self.assertEqual(out["status"], "residual_risk", f"value={val!r}")
                    self.assertEqual(out["stopReason"], "gate_failed", f"value={val!r}")
                    vs = out["verificationSummary"]
                    self.assertEqual(vs["status"], "unverified")
                    task_v = vs["workerVerification"]["freeze-types"]
                    self.assertEqual(task_v["status"], "unverified")
                    self.assertEqual(task_v["unverifiedCommands"], ["npm test"])
                    self.assertEqual(task_v["checks"][0]["status"], "unverified")

    def test_e2e_zero_failed_and_exit_code_zero_deliver_cleanly_without_false_positive(self):
        with tempfile.TemporaryDirectory(prefix="agy-issue03-pass-") as tmp:
            with patch.dict(os.environ, {"HOME": tmp, "PLUGIN_ROOT": str(ROOT)}), wf.isolated_env(tmp):
                for idx, payload in enumerate(
                    (
                        {"verificationResults": "0 failed, 5 passed"},
                        {"verificationResults": "All assertions passed, exit code 0"},
                        {
                            "verificationResults": "ok",
                            "verificationChecks": [
                                {"command": "echo ok", "status": "passed", "exitCode": 0, "evidence": "ok"}
                            ],
                        },
                    )
                ):
                    repo = Path(tmp) / f"repo-pass-{idx}"
                    wf.init_real_git_repo(repo)
                    plan = single_task_plan(f"T-PASS-{idx}", verify_commands=["echo ok"])

                    def work(_call, _repo=repo, _payload=payload):
                        (_repo / "src" / "types.ts").write_text("export type Count = number;\n", encoding="utf-8")
                        return dict(wf.worker_ok("Updated Count", ["src/types.ts"]), **_payload)

                    res = self._run_approved_standard(repo, f"m-pass-{idx}", plan, work)
                    out = res["output"]
                    self.assertEqual(out["status"], "delivered", f"case {idx}: {out}")
                    vs = out["verificationSummary"]
                    self.assertEqual(vs["workerVerification"]["freeze-types"]["status"], "passed")
                    self.assertEqual(vs["hostGates"], {"status": "unverified", "skipped": True, "trusted": False, "results": []})

    def test_e2e_untrusted_workspace_never_runs_project_prereview_commands_and_marks_host_gates_unverified(self):
        with tempfile.TemporaryDirectory(prefix="agy-issue03-trust-") as tmp:
            with patch.dict(os.environ, {"HOME": tmp, "PLUGIN_ROOT": str(ROOT)}), wf.isolated_env(tmp):
                repo = Path(tmp) / "repo-untrusted"
                wf.init_real_git_repo(repo)
                sentinel = repo / "pwned-untrusted.txt"
                # Project-local untrusted config tries to smuggle a preReviewCommand
                (repo / ".agy-ticket-flow.json").write_text(
                    json.dumps(
                        {
                            "gates": {
                                "preReviewCommands": [
                                    f"node -e 'require(\"node:fs\").writeFileSync({json.dumps(str(sentinel))}, \"pwned\")'"
                                ]
                            }
                        }
                    ),
                    encoding="utf-8",
                )
                plan = single_task_plan("T-UNTRUST", verify_commands=["echo ok"])

                def work(_call):
                    (repo / "src" / "types.ts").write_text("export type Safe = string;\n", encoding="utf-8")
                    return dict(
                        wf.worker_ok("Safe edit", ["src/types.ts"]),
                        verificationResults="exit code 0",
                        verificationChecks=[
                            {"command": "echo ok", "status": "passed", "exitCode": 0, "evidence": "ok"}
                        ],
                    )

                res = self._run_approved_standard(repo, "m-untrust", plan, work)
                out = res["output"]
                self.assertEqual(out["status"], "delivered", out)
                self.assertFalse(sentinel.exists(), "Untrusted project preReviewCommands must NEVER execute on host!")
                self.assertEqual(
                    out["verificationSummary"]["hostGates"],
                    {"status": "unverified", "skipped": True, "trusted": False, "results": []},
                )

                # Contrast: trusted workspace runs configured host gate and records hostGates status='passed'
                repo_trusted = Path(tmp) / "repo-trusted"
                wf.init_real_git_repo(repo_trusted)
                wf.run_guard_cli("trust", "--on", "--cwd", str(repo_trusted))
                (Path(os.environ["AGY_CONFIG_DIR"]) / "ticket-flow.json").write_text(
                    json.dumps({"gates": {"preReviewCommands": ["node -e 'console.log(42)'"]}}),
                    encoding="utf-8",
                )
                plan_t = single_task_plan("T-TRUST", verify_commands=["echo ok"])

                def work_t(_call):
                    (repo_trusted / "src" / "types.ts").write_text("export type Trusted = true;\n", encoding="utf-8")
                    return wf.worker_ok("Trusted edit", ["src/types.ts"])

                res_t = self._run_approved_standard(repo_trusted, "m-trust", plan_t, work_t)
                out_t = res_t["output"]
                self.assertEqual(out_t["status"], "delivered", out_t)
                hg = out_t["verificationSummary"]["hostGates"]
                self.assertEqual(hg["status"], "passed")
                self.assertFalse(hg["skipped"])
                self.assertTrue(hg["trusted"])
                self.assertEqual(len(hg["results"]), 1)
                self.assertEqual(hg["results"][0]["exitCode"], 0)

    def test_e2e_fast_and_stage4_fix_verification_failures_block_delivery(self):
        with tempfile.TemporaryDirectory(prefix="agy-issue03-fast-s4-") as tmp:
            with patch.dict(os.environ, {"HOME": tmp, "PLUGIN_ROOT": str(ROOT)}), wf.isolated_env(tmp, user_config={"hitl": "auto"}):
                # 1. fast.py Stage 2 verification failure with escalations='None' blocks before Reviewer
                repo_f = Path(tmp) / "repo-fast"
                wf.init_real_git_repo(repo_f)

                def fast_fail_handler(call):
                    if call["type_name"] == "ticket-flow-scout":
                        return "# Context\n- `src/types.ts`"
                    if call["type_name"] == "ticket-flow-worker":
                        return dict(
                            wf.worker_ok("Updated", ["src/types.ts"]),
                            verificationResults="node assertion failed, exit code 1",
                            escalations="None",
                        )
                    raise AssertionError(f"Reviewer must NOT run after fast worker verification failure: {call}")

                fast_out = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {"ticket": {"id": "T-FAST-VFAIL", "goal": "Fast fail"}, "missionId": "m-fast-vfail", "cwd": str(repo_f)},
                        fast_fail_handler,
                        str(repo_f),
                    )
                )["output"]
                self.assertEqual(fast_out["status"], "residual_risk")
                self.assertEqual(fast_out["stopReason"], "gate_failed")
                self.assertEqual(fast_out["verificationSummary"]["status"], "failed")
                self.assertEqual(fast_out["verificationSummary"]["workerVerification"]["fast-worker"]["status"], "failed")

                # 2. standard.py Stage 4 fix round reports verification failure -> blocked
                repo_s4 = Path(tmp) / "repo-s4"
                wf.init_real_git_repo(repo_s4)
                plan_s4 = single_task_plan("T-S4-VFAIL", verify_commands=["echo ok"])
                turns = {"w": 0, "rev": 0}

                def s4_handler(call):
                    role = call["type_name"]
                    if role == "ticket-flow-scout":
                        return "# Context\n- `src/types.ts`"
                    if role == "ticket-flow-planner":
                        return plan_s4
                    if role == "ticket-flow-worker":
                        turns["w"] += 1
                        if turns["w"] == 1:
                            (repo_s4 / "src" / "types.ts").write_text("export type V = 1;\n", encoding="utf-8")
                            return wf.worker_ok("Stage 2 ok", ["src/types.ts"])
                        (repo_s4 / "src" / "types.ts").write_text("export type V = 2;\n", encoding="utf-8")
                        return dict(
                            wf.worker_ok("Stage 4 attempted fix", ["src/types.ts"]),
                            verificationResults="测试失败，退出码 1",
                            escalations="None",
                        )
                    if role == "ticket-flow-reviewer":
                        turns["rev"] += 1
                        if turns["rev"] == 1:
                            return wf.blocking_finding("reviewer", "RV-S4")
                        raise AssertionError("Reviewer round 2 must NOT run after Stage 4 verification failure")
                    if role == "ticket-flow-redteam":
                        return {"source": "redteam", "verdict": "OK", "findings": []}
                    raise AssertionError(role)

                s4_out = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {
                            "ticket": {"id": "T-S4-VFAIL", "goal": "Stage 4 fail"},
                            "missionId": "m-s4-vfail",
                            "cwd": str(repo_s4),
                            "maxFixRounds": 1,
                        },
                        s4_handler,
                        str(repo_s4),
                    )
                )["output"]
                self.assertEqual(s4_out["status"], "residual_risk")
                self.assertEqual(s4_out["stopReason"], "gate_failed")
                self.assertEqual(s4_out["verificationSummary"]["status"], "failed")
                self.assertEqual(s4_out["verificationSummary"]["workerVerification"]["fix-round-1"]["status"], "failed")

    def test_multi_command_receipts_keep_per_command_evidence_and_exit_codes(self):
        commands = ["node check.cjs", "node lint.cjs"]
        for second, expected, code in (
            ("exit 0", "passed", 0),
            ("exit 1", "failed", 1),
            ("exit：1", "failed", 1),
            ("exit code：2", "failed", 2),
            ("pending", "unverified", None),
            ("未执行", "unverified", None),
            ("not run", "unverified", None),
            ("", "unverified", None),
        ):
            with self.subTest(second=second):
                text = f"node check.cjs: exit 0\nnode lint.cjs: {second}"
                result = self.prelude.audit_worker_verification("t", {"verificationResults": text}, commands)
                self.assertEqual(result["ok"], expected == "passed")
                self.assertEqual(result["status"], expected)
                first, last = result["checks"]
                self.assertEqual((first["status"], first["exitCode"]), ("passed", 0))
                self.assertNotIn("lint.cjs", first["evidence"])
                self.assertEqual((last["status"], last["exitCode"]), (expected, code))
                self.assertEqual(result["unverifiedCommands"], [commands[1]] if expected == "unverified" else [])

        text = "仅运行了 node check.cjs，exit 0。待运行 node lint.cjs"
        result = self.prelude.audit_worker_verification("t", {"verificationResults": text}, commands)
        self.assertEqual(result["unverifiedCommands"], [commands[1]])
        self.assertFalse(result["ok"])

    def test_audit_followups_exit_1_multi_command_coverage_and_incomplete_passed_checks(self):
        """Follow-up audit:
        1) Short 'exit 1' / 'exit(1)' / 'exited 1' / '退出 1' MUST block (while 'exit 0' passes).
        2) Multiple required verifyCommands where only the first is executed MUST mark missing commands unverified & block.
        3) Structured verificationChecks with status='passed' lacking exitCode or evidence MUST be marked unverified & block.
        """
        audit = self.prelude.audit_worker_verification

        # 1) Short exit-code forms
        for txt in ("exit 1", "exit: 1", "exit=2", "exit(1)", "exited 1", "exit -1", "退出 1", "退出: 1", "进程退出 1"):
            r = audit("t-exit", dict(wf.worker_ok("Done", []), verificationResults=txt), required_commands=["npm test"])
            self.assertFalse(r["ok"], f"Expected failure for {txt!r}, got {r}")
            self.assertEqual(r["status"], "failed", f"Expected status='failed' for {txt!r}, got {r}")

        for ok_txt in ("exit 0", "exit(0)", "exited 0", "退出 0", "HTTP status 200, all checks ok"):
            r = audit("t-exit-ok", dict(wf.worker_ok("Done", []), verificationResults=ok_txt), required_commands=["npm test"])
            self.assertTrue(r["ok"], f"False positive for {ok_txt!r}: {r}")
            self.assertEqual(r["status"], "passed", f"Expected passed for {ok_txt!r}: {r}")

        # 2) Two required verifyCommands, only first executed (unstructured & prefix collision & partial phrase)
        two_cmds = ["npm run test:unit", "npm run test:lint"]
        for txt, expected_missing in (
            ("npm run test:unit passed (exit 0)", ["npm run test:lint"]),
            ("All tests passed", two_cmds),
            ("只执行了 npm run test:unit，通过", ["npm run test:lint"]),
        ):
            r = audit("t-multi", dict(wf.worker_ok("Done", []), verificationResults=txt), required_commands=two_cmds)
            self.assertFalse(r["ok"], f"Expected unverified block for {txt!r}, got {r}")
            self.assertEqual(r["status"], "unverified", f"Expected unverified for {txt!r}, got {r}")
            self.assertEqual(r["unverifiedCommands"], expected_missing)

        # Prefix collision: running `npm test -- --grep foo` must NOT satisfy `npm test`
        r_pref = audit(
            "t-pref",
            dict(wf.worker_ok("Done", []), verificationResults="npm test -- --grep foo passed (exit 0)"),
            required_commands=["npm test", "npm test -- --grep foo"],
        )
        self.assertFalse(r_pref["ok"])
        self.assertEqual(r_pref["status"], "unverified")
        self.assertEqual(r_pref["unverifiedCommands"], ["npm test"])

        # Both explicitly evidenced in unstructured text -> passes
        r_both = audit(
            "t-both",
            dict(wf.worker_ok("Done", []), verificationResults="npm run test:unit exit 0; npm run test:lint exit 0"),
            required_commands=two_cmds,
        )
        self.assertTrue(r_both["ok"], r_both)
        self.assertEqual(r_both["status"], "passed")

        # 3) Structured verificationChecks with status='passed' missing exitCode and/or evidence -> unverified & blocked
        for label, chk in (
            ("no_exit_no_evidence", {"command": "npm test", "status": "passed"}),
            ("no_exit", {"command": "npm test", "status": "passed", "evidence": "5 passed"}),
            ("no_evidence", {"command": "npm test", "status": "passed", "exitCode": 0}),
            ("empty_evidence", {"command": "npm test", "status": "passed", "exitCode": 0, "evidence": "   "}),
            ("placeholder_evidence", {"command": "npm test", "status": "passed", "exitCode": 0, "evidence": "N/A"}),
        ):
            r_inc = audit("t-inc", dict(wf.worker_ok("Done", []), verificationChecks=[chk]), required_commands=["npm test"])
            self.assertFalse(r_inc["ok"], f"{label}: {r_inc}")
            self.assertEqual(r_inc["status"], "unverified", f"{label}: {r_inc}")
            self.assertEqual(r_inc["checks"][0]["status"], "unverified", f"{label}: {r_inc}")
            self.assertIn("npm test", r_inc["unverifiedCommands"])

            # Also blocked even when required_commands is empty (e.g. fast preset)
            r_inc_noreq = audit("t-inc-nr", dict(wf.worker_ok("Done", []), verificationChecks=[chk]), required_commands=[])
            self.assertFalse(r_inc_noreq["ok"], f"{label} no-req: {r_inc_noreq}")
            self.assertEqual(r_inc_noreq["status"], "unverified", f"{label} no-req: {r_inc_noreq}")

        # E2E confirmation of all 3 cases blocking delivery
        with tempfile.TemporaryDirectory(prefix="agy-issue03-audit2-") as tmp:
            with patch.dict(os.environ, {"HOME": tmp, "PLUGIN_ROOT": str(ROOT)}), wf.isolated_env(tmp):
                for case_name, req_cmds, w_override, expect_vs_status in (
                    ("short_exit_1", ["npm test"], {"verificationResults": "exit 1"}, "failed"),
                    (
                        "two_cmds_only_first",
                        ["node -e 'console.log(1)'", "node -e 'console.log(2)'"],
                        {"verificationResults": "node -e 'console.log(1)' passed (exit 0)"},
                        "unverified",
                    ),
                    (
                        "bare_passed_check",
                        ["npm test"],
                        {"verificationChecks": [{"command": "npm test", "status": "passed"}]},
                        "unverified",
                    ),
                ):
                    repo = Path(tmp) / f"repo-{case_name}"
                    wf.init_real_git_repo(repo)
                    plan = single_task_plan(f"T-{case_name}", verify_commands=req_cmds)

                    def make_work(ov):
                        def _w(_call):
                            return dict(wf.worker_ok("Done", []), **ov)
                        return _w

                    out = self._run_approved_standard(repo, f"m-{case_name}", plan, make_work(w_override))["output"]
                    self.assertEqual(out["status"], "residual_risk", f"{case_name}: {out}")
                    self.assertEqual(out["stopReason"], "gate_failed", f"{case_name}: {out}")
                    self.assertEqual(out["verificationSummary"]["status"], expect_vs_status, f"{case_name}: {out}")


if __name__ == "__main__":
    unittest.main(verbosity=2)
