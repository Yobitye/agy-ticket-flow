import asyncio
import hashlib
import os
import stat
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True

TESTS_DIR = Path(__file__).resolve().parent
ROOT = TESTS_DIR.parent
WORKFLOWS_DIR = ROOT / "workflows"
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

import test_workflows as wf


class TestReviewIssue05ContextIsolation(unittest.TestCase):
    def test_get_artifact_dir_isolates_by_mission_and_verify_context_integrity_helper(self):
        prelude = wf.load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-issue05-unit-") as tmp:
            repo_dir = Path(tmp) / "repo"
            repo_dir.mkdir(parents=True, exist_ok=True)
            with wf.isolated_env(tmp) as env_dirs:
                ws_root = (
                    env_dirs["state_dir"] / "artifacts" / prelude.compute_workspace_hash(str(repo_dir))
                ).resolve()

                dir_a = prelude.get_artifact_dir({}, "T-123", cwd=str(repo_dir), mission_id="runA").resolve()
                dir_b = prelude.get_artifact_dir({}, "T-123", cwd=str(repo_dir), mission_id="runB").resolve()
                dir_legacy = prelude.get_artifact_dir({}, "T-123", cwd=str(repo_dir)).resolve()

                self.assertNotEqual(dir_a, dir_b)
                self.assertEqual(dir_a, ws_root / "T-123" / "runA")
                self.assertEqual(dir_b, ws_root / "T-123" / "runB")
                self.assertEqual(dir_legacy, ws_root / "T-123")
                for p in (env_dirs["state_dir"] / "artifacts", ws_root, ws_root / "T-123", dir_a, dir_b):
                    self.assertEqual(stat.S_IMODE(os.stat(p).st_mode), 0o700)

                # verify_context_artifact_integrity helper checks
                ctx_file = dir_a / "context.md"
                ctx_text = "Context-A\r\n- `src/types.ts`\n"
                ctx_file.write_bytes(ctx_text.encode("utf-8"))
                expected_sha = hashlib.sha256(ctx_text.encode("utf-8")).hexdigest()

                ok_res = prelude.verify_context_artifact_integrity(str(ctx_file), expected_sha)
                self.assertTrue(ok_res["ok"], ok_res)
                self.assertEqual(ok_res["text"], ctx_text)
                self.assertEqual(ok_res["actualSha256"], expected_sha)
                self.assertEqual(ok_res["error"], "")

                no_expected_res = prelude.verify_context_artifact_integrity(str(ctx_file), "")
                self.assertTrue(no_expected_res["ok"], no_expected_res)
                self.assertEqual(no_expected_res["actualSha256"], expected_sha)

                mismatch_res = prelude.verify_context_artifact_integrity(str(ctx_file), "0" * 64)
                self.assertFalse(mismatch_res["ok"])
                self.assertEqual(mismatch_res["text"], "")
                self.assertEqual(mismatch_res["actualSha256"], expected_sha)
                self.assertIn("SHA-256 mismatch", mismatch_res["error"])

                missing_res = prelude.verify_context_artifact_integrity(str(dir_a / "missing.md"), expected_sha)
                self.assertFalse(missing_res["ok"])
                self.assertEqual(missing_res["text"], "")
                self.assertIn("missing", missing_res["error"])

                empty_res = prelude.verify_context_artifact_integrity("", expected_sha)
                self.assertFalse(empty_res["ok"])
                self.assertEqual(empty_res["text"], "")

    def test_fast_two_missions_same_ticket_isolated_default_artifact_dirs(self):
        prelude = wf.load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-issue05-fast-iso-") as tmp:
            repo_dir = Path(tmp) / "repo"
            wf.init_real_git_repo(repo_dir)
            ticket = {"id": "T-123", "goal": "Update shared types", "acceptanceCriteria": ["Export Count"]}
            with wf.isolated_env(tmp):
                pause_a = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {"ticket": ticket, "missionId": "runA", "cwd": str(repo_dir)},
                        lambda c: "Context-A: `src/types.ts`"
                        if c["type_name"] == "ticket-flow-scout"
                        else (_ for _ in ()).throw(AssertionError(c)),
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(pause_a["status"], "awaiting_plan_approval", pause_a)

                pause_b = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {"ticket": ticket, "missionId": "runB", "cwd": str(repo_dir)},
                        lambda c: "Context-B: `src/index.ts`"
                        if c["type_name"] == "ticket-flow-scout"
                        else (_ for _ in ()).throw(AssertionError(c)),
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(pause_b["status"], "awaiting_plan_approval", pause_b)

                self.assertNotEqual(pause_a["artifacts"]["dir"], pause_b["artifacts"]["dir"])
                self.assertNotEqual(pause_a["artifacts"]["context"], pause_b["artifacts"]["context"])
                self.assertEqual(Path(pause_a["artifacts"]["dir"]).name, "runA")
                self.assertEqual(Path(pause_b["artifacts"]["dir"]).name, "runB")

                state_a = prelude.load_mission_state(str(repo_dir), "runA")
                self.assertEqual(state_a["contextSha256"], pause_a["scope"]["contextSha256"])

                digest_a = pause_a["pendingPlanDigest"]
                wf.run_guard_cli("grant-approval", "--mission", "runA", "--digest", digest_a, "--cwd", str(repo_dir))

                def resume_a_handler(call):
                    if call["type_name"] == "ticket-flow-worker":
                        (repo_dir / "src/types.ts").write_text("export type Count = number;\n", encoding="utf-8")
                        return wf.worker_ok("Updated types", ["src/types.ts"])
                    if call["type_name"] == "ticket-flow-reviewer":
                        return {"source": "reviewer", "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                resumed_a = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "missionId": "runA",
                            "cwd": str(repo_dir),
                            "planApproved": True,
                            "approvedPlanDigest": digest_a,
                            "maxFixRounds": 0,
                        },
                        resume_a_handler,
                        str(repo_dir),
                    )
                )
                self.assertEqual(resumed_a["output"]["status"], "delivered", resumed_a["output"])
                worker_calls = [c for c in resumed_a["invocations"] if c["type_name"] == "ticket-flow-worker"]
                self.assertGreaterEqual(len(worker_calls), 1)
                for call in worker_calls:
                    self.assertIn("Context-A", call["prompt"])
                    self.assertNotIn("Context-B", call["prompt"])

    def test_fast_shared_explicit_artifact_dir_overwrite_fails_closed_on_approved_resume(self):
        with tempfile.TemporaryDirectory(prefix="agy-issue05-fast-shared-") as tmp:
            repo_dir = Path(tmp) / "repo"
            shared_art = Path(tmp) / "shared-art"
            wf.init_real_git_repo(repo_dir)
            ticket = {"id": "T-123", "goal": "Update shared types", "acceptanceCriteria": ["Export Count"]}
            with wf.isolated_env(tmp):
                pause_a = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "ticket": ticket,
                            "missionId": "runA",
                            "cwd": str(repo_dir),
                            "artifactDir": str(shared_art),
                        },
                        lambda c: "Context-A: `src/types.ts`"
                        if c["type_name"] == "ticket-flow-scout"
                        else (_ for _ in ()).throw(AssertionError(c)),
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(pause_a["status"], "awaiting_plan_approval", pause_a)

                # Second mission forced onto the exact same explicit artifactDir overwrites context.md
                pause_b = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "ticket": ticket,
                            "missionId": "runB",
                            "cwd": str(repo_dir),
                            "artifactDir": str(shared_art),
                        },
                        lambda c: "Context-B: `src/index.ts`"
                        if c["type_name"] == "ticket-flow-scout"
                        else (_ for _ in ()).throw(AssertionError(c)),
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(pause_b["status"], "awaiting_plan_approval", pause_b)
                self.assertEqual(pause_a["artifacts"]["context"], pause_b["artifacts"]["context"])

                digest_a = pause_a["pendingPlanDigest"]
                wf.run_guard_cli("grant-approval", "--mission", "runA", "--digest", digest_a, "--cwd", str(repo_dir))

                def forbid_any_agent(call):
                    raise AssertionError(f"No agent may run on context SHA-256 mismatch; got {call}")

                res_mismatch = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "missionId": "runA",
                            "cwd": str(repo_dir),
                            "artifactDir": str(shared_art),
                            "planApproved": True,
                            "approvedPlanDigest": digest_a,
                            "maxFixRounds": 0,
                        },
                        forbid_any_agent,
                        str(repo_dir),
                    )
                )
                self.assertEqual(res_mismatch["output"]["status"], "residual_risk", res_mismatch["output"])
                self.assertEqual(res_mismatch["output"]["stopReason"], "gate_failed")
                self.assertIn("SHA-256 mismatch", res_mismatch["output"]["error"])
                self.assertEqual(len(res_mismatch["invocations"]), 0)

                # Deleting context.md on disk before approved resume must also fail closed
                Path(pause_a["artifacts"]["context"]).unlink()
                res_missing = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "missionId": "runA",
                            "cwd": str(repo_dir),
                            "artifactDir": str(shared_art),
                            "planApproved": True,
                            "approvedPlanDigest": digest_a,
                            "maxFixRounds": 0,
                        },
                        forbid_any_agent,
                        str(repo_dir),
                    )
                )
                self.assertEqual(res_missing["output"]["status"], "residual_risk", res_missing["output"])
                self.assertEqual(res_missing["output"]["stopReason"], "gate_failed")
                self.assertIn("missing", res_missing["output"]["error"])
                self.assertEqual(len(res_missing["invocations"]), 0)

    def test_fast_tampered_context_unapproved_resume_invalidates_and_rescouts(self):
        prelude = wf.load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-issue05-fast-rescout-") as tmp:
            repo_dir = Path(tmp) / "repo"
            wf.init_real_git_repo(repo_dir)
            ticket = {"id": "T-123", "goal": "Update shared types", "acceptanceCriteria": ["Export Count"]}
            with wf.isolated_env(tmp):
                pause_1 = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {"ticket": ticket, "missionId": "runTamper", "cwd": str(repo_dir)},
                        lambda c: "Context-ORIGINAL: `src/types.ts`"
                        if c["type_name"] == "ticket-flow-scout"
                        else (_ for _ in ()).throw(AssertionError(c)),
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(pause_1["status"], "awaiting_plan_approval", pause_1)
                ctx_path = Path(pause_1["artifacts"]["context"])

                # Tamper context.md on disk
                ctx_path.write_text("Context-TAMPERED: `src/evil.ts`", encoding="utf-8")

                # Unapproved resume MUST invalidate stale scout state, re-run Scout, and pause for re-confirmation
                fresh_ctx = "Context-FRESH: `src/types.ts`"
                res_2 = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {"missionId": "runTamper", "cwd": str(repo_dir)},
                        lambda c: fresh_ctx
                        if c["type_name"] == "ticket-flow-scout"
                        else (_ for _ in ()).throw(AssertionError(f"Expected only Scout on re-scout; got {c}")),
                        str(repo_dir),
                    )
                )
                pause_2 = res_2["output"]
                self.assertEqual(pause_2["status"], "awaiting_plan_approval", pause_2)
                self.assertEqual([c["type_name"] for c in res_2["invocations"]], ["ticket-flow-scout"])
                expected_fresh_sha = hashlib.sha256(fresh_ctx.encode("utf-8")).hexdigest()
                self.assertEqual(pause_2["scope"]["contextSha256"], expected_fresh_sha)
                self.assertNotEqual(pause_2["pendingPlanDigest"], pause_1["pendingPlanDigest"])
                self.assertEqual(ctx_path.read_text(encoding="utf-8"), fresh_ctx)
                saved = prelude.load_mission_state(str(repo_dir), "runTamper")
                self.assertEqual(saved["contextSha256"], expected_fresh_sha)

                # Approving the freshly re-confirmed digest succeeds and feeds only Context-FRESH to Worker
                digest_2 = pause_2["pendingPlanDigest"]
                wf.run_guard_cli(
                    "grant-approval", "--mission", "runTamper", "--digest", digest_2, "--cwd", str(repo_dir)
                )

                def work_handler(call):
                    if call["type_name"] == "ticket-flow-worker":
                        (repo_dir / "src/types.ts").write_text("export type Count = number;\n", encoding="utf-8")
                        return wf.worker_ok("Done", ["src/types.ts"])
                    if call["type_name"] == "ticket-flow-reviewer":
                        return {"source": "reviewer", "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                delivered = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "missionId": "runTamper",
                            "cwd": str(repo_dir),
                            "planApproved": True,
                            "approvedPlanDigest": digest_2,
                            "maxFixRounds": 0,
                        },
                        work_handler,
                        str(repo_dir),
                    )
                )
                self.assertEqual(delivered["output"]["status"], "delivered", delivered["output"])
                worker_calls = [c for c in delivered["invocations"] if c["type_name"] == "ticket-flow-worker"]
                self.assertGreaterEqual(len(worker_calls), 1)
                for call in worker_calls:
                    self.assertIn("Context-FRESH", call["prompt"])
                    self.assertNotIn("Context-TAMPERED", call["prompt"])

    def test_standard_two_missions_isolated_and_context_sha256_verified_on_resume(self):
        prelude = wf.load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-issue05-std-") as tmp:
            repo_dir = Path(tmp) / "repo"
            wf.init_real_git_repo(repo_dir)
            ticket = {"id": "T-123", "goal": "Update data contract", "acceptanceCriteria": ["Export Count"]}
            plan = wf.sample_valid_plan("T-123")
            plan["tasks"] = plan["tasks"][:1]

            with wf.isolated_env(tmp):
                # 1. Default artifact dirs isolate two standard missions for the same ticket
                def make_pause_handler(ctx_text):
                    def _h(call):
                        if call["type_name"] == "ticket-flow-scout":
                            return ctx_text
                        if call["type_name"] == "ticket-flow-planner":
                            return plan
                        raise AssertionError(call)
                    return _h

                std_a = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {"ticket": ticket, "missionId": "stdA", "cwd": str(repo_dir)},
                        make_pause_handler("Std-Context-A: `src/types.ts`"),
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(std_a["status"], "awaiting_plan_approval", std_a)

                std_b = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {"ticket": ticket, "missionId": "stdB", "cwd": str(repo_dir)},
                        make_pause_handler("Std-Context-B: `src/index.ts`"),
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(std_b["status"], "awaiting_plan_approval", std_b)

                self.assertNotEqual(std_a["artifacts"]["dir"], std_b["artifacts"]["dir"])
                self.assertNotEqual(std_a["artifacts"]["context"], std_b["artifacts"]["context"])
                self.assertEqual(Path(std_a["artifacts"]["dir"]).name, "stdA")
                self.assertEqual(Path(std_b["artifacts"]["dir"]).name, "stdB")

                st_a = prelude.load_mission_state(str(repo_dir), "stdA")
                st_b = prelude.load_mission_state(str(repo_dir), "stdB")
                self.assertEqual(
                    st_a["contextSha256"],
                    hashlib.sha256("Std-Context-A: `src/types.ts`".encode("utf-8")).hexdigest(),
                )
                self.assertEqual(
                    st_b["contextSha256"],
                    hashlib.sha256("Std-Context-B: `src/index.ts`".encode("utf-8")).hexdigest(),
                )

                # 2. Shared explicit artifactDir overwrite causes approved resume of stdSharedA to fail closed
                shared_dir = Path(tmp) / "std-shared"
                sh_a = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {
                            "ticket": ticket,
                            "missionId": "stdSharedA",
                            "cwd": str(repo_dir),
                            "artifactDir": str(shared_dir),
                        },
                        make_pause_handler("Std-Shared-A: `src/types.ts`"),
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(sh_a["status"], "awaiting_plan_approval", sh_a)

                sh_b = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {
                            "ticket": ticket,
                            "missionId": "stdSharedB",
                            "cwd": str(repo_dir),
                            "artifactDir": str(shared_dir),
                        },
                        make_pause_handler("Std-Shared-B: `src/index.ts`"),
                        str(repo_dir),
                    )
                )["output"]
                self.assertEqual(sh_b["status"], "awaiting_plan_approval", sh_b)

                digest_sh_a = sh_a["pendingPlanDigest"]
                wf.run_guard_cli(
                    "grant-approval", "--mission", "stdSharedA", "--digest", digest_sh_a, "--cwd", str(repo_dir)
                )

                res_blocked = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {
                            "missionId": "stdSharedA",
                            "cwd": str(repo_dir),
                            "artifactDir": str(shared_dir),
                            "planApproved": True,
                            "approvedPlanDigest": digest_sh_a,
                            "maxFixRounds": 0,
                        },
                        lambda c: (_ for _ in ()).throw(AssertionError(f"Must fail closed before agents; got {c}")),
                        str(repo_dir),
                    )
                )
                self.assertEqual(res_blocked["output"]["status"], "residual_risk", res_blocked["output"])
                self.assertEqual(res_blocked["output"]["stopReason"], "gate_failed")
                self.assertIn("SHA-256 mismatch", res_blocked["output"]["error"])
                self.assertEqual(len(res_blocked["invocations"]), 0)

                # 3. Unapproved resume invalidates stale scout/plan, re-scouts & re-plans, and pauses for re-confirmation
                fresh_std_ctx = "Std-Shared-A-FRESH: `src/types.ts`"
                res_reconfirm = asyncio.run(
                    wf.run_generated_workflow(
                        WORKFLOWS_DIR / "standard.py",
                        {
                            "missionId": "stdSharedA",
                            "cwd": str(repo_dir),
                            "artifactDir": str(shared_dir),
                        },
                        make_pause_handler(fresh_std_ctx),
                        str(repo_dir),
                    )
                )
                self.assertEqual(res_reconfirm["output"]["status"], "awaiting_plan_approval", res_reconfirm["output"])
                self.assertEqual(
                    [c["type_name"] for c in res_reconfirm["invocations"]],
                    ["ticket-flow-scout", "ticket-flow-planner"],
                )
                planner_call = res_reconfirm["invocations"][1]
                self.assertIn("Std-Shared-A-FRESH", planner_call["prompt"])
                self.assertNotIn("Std-Shared-B", planner_call["prompt"])
                st_sh_a = prelude.load_mission_state(str(repo_dir), "stdSharedA")
                self.assertEqual(
                    st_sh_a["contextSha256"],
                    hashlib.sha256(fresh_std_ctx.encode("utf-8")).hexdigest(),
                )

    def test_skill_md_documents_mission_isolated_artifact_dir(self):
        skill_text = (ROOT / "skills" / "ticket-flow" / "SKILL.md").read_text(encoding="utf-8")
        self.assertIn(
            '"artifactDir": "<Artifact Directory Path>/scratch/ticket-flow-<ticket.id>-<missionId>"',
            skill_text,
        )
        self.assertIn("<ticketId>/<missionId>", skill_text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
