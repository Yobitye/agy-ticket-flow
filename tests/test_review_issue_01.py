import asyncio
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "tests"))

import test_workflows as wf


def _pause_and_approve(repo_dir: Path, mission_id: str, ticket: dict, handler, *, preset="standard", artifact_dir: str | None = None):
    pause_args = {
        "ticket": ticket,
        "missionId": mission_id,
        "cwd": str(repo_dir),
    }
    if artifact_dir is not None:
        pause_args["artifactDir"] = artifact_dir

    paused = asyncio.run(
        wf.run_generated_workflow(
            wf.WORKFLOWS_DIR / f"{preset}.py",
            pause_args,
            handler,
            str(repo_dir),
        )
    )
    if paused["output"]["status"] != "awaiting_plan_approval":
        raise AssertionError(f"Expected awaiting_plan_approval, got: {paused['output']}")
    digest = paused["output"]["pendingPlanDigest"]
    wf.run_guard_cli("grant-approval", "--mission", mission_id, "--digest", digest, "--cwd", str(repo_dir))
    return paused["output"], digest


def _resume_approved(repo_dir: Path, mission_id: str, digest: str, handler, *, preset="standard", artifact_dir: str | None = None):
    resume_args = {
        "missionId": mission_id,
        "cwd": str(repo_dir),
        "planApproved": True,
        "approvedPlanDigest": digest,
        "maxFixRounds": 0,
    }
    if artifact_dir is not None:
        resume_args["artifactDir"] = artifact_dir

    return asyncio.run(
        wf.run_generated_workflow(
            wf.WORKFLOWS_DIR / f"{preset}.py",
            resume_args,
            handler,
            str(repo_dir),
        )
    )


class TestReviewIssue01PatchIsolation(unittest.TestCase):
    def test_get_artifact_dir_isolates_by_mission_id_and_preserves_backward_compat(self):
        prelude = wf.load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-issue01-artdir-") as tmp:
            repo_dir = Path(tmp) / "repo"
            wf.init_real_git_repo(repo_dir)
            with wf.isolated_env(tmp) as env_dirs:
                ws_hash = prelude.compute_workspace_hash(str(repo_dir))
                ws_root = (env_dirs["state_dir"] / "artifacts" / ws_hash).resolve()

                # Backward-compatible call without mission_id
                legacy_dir = prelude.get_artifact_dir({}, "T-123", cwd=str(repo_dir)).resolve()
                self.assertEqual(legacy_dir, ws_root / "T-123")
                self.assertEqual(stat.S_IMODE(os.stat(legacy_dir).st_mode), 0o700)

                # Mission-isolated calls produce distinct 0o700 directories under <ticket>/<mission>
                dir_a = prelude.get_artifact_dir({}, "T-123", cwd=str(repo_dir), mission_id="run-a").resolve()
                dir_b = prelude.get_artifact_dir({}, "T-123", cwd=str(repo_dir), mission_id="run-b").resolve()
                self.assertEqual(dir_a, ws_root / "T-123" / "run-a")
                self.assertEqual(dir_b, ws_root / "T-123" / "run-b")
                self.assertNotEqual(dir_a, dir_b)
                self.assertEqual(stat.S_IMODE(os.stat(dir_a.parent).st_mode), 0o700)
                self.assertEqual(stat.S_IMODE(os.stat(dir_a).st_mode), 0o700)
                self.assertEqual(stat.S_IMODE(os.stat(dir_b).st_mode), 0o700)

                # Explicit artifactDir still takes precedence
                explicit_path = Path(tmp) / "explicit-shared"
                dir_exp = prelude.get_artifact_dir(
                    {"artifactDir": str(explicit_path)}, "T-123", cwd=str(repo_dir), mission_id="run-a"
                ).resolve()
                self.assertEqual(dir_exp, explicit_path.resolve())

    def test_no_changes_across_two_missions_with_default_artifact_dir(self):
        with tempfile.TemporaryDirectory(prefix="agy-issue01-default-") as tmp:
            repo_dir = Path(tmp) / "repo"
            wf.init_real_git_repo(repo_dir)
            target = repo_dir / "src" / "existing-a.ts"
            original = target.read_text(encoding="utf-8")
            ticket = {"id": "T-123", "goal": "Parallel no_changes isolation"}
            plan = wf.sample_valid_plan("T-123")

            with wf.isolated_env(tmp):
                def stage1_handler(call):
                    if call["type_name"] == "ticket-flow-scout":
                        return "# Context\n- `src/existing-a.ts`"
                    if call["type_name"] == "ticket-flow-planner":
                        return plan
                    raise AssertionError(f"Unexpected pre-approval call: {call}")

                def run1_handler(call):
                    role = call["role"] or ""
                    if call["type_name"] == "ticket-flow-worker":
                        if role.endswith(":lane-a"):
                            return wf.run_worker_in_real_git_clone(
                                repo_dir,
                                call["prompt"],
                                edits={"src/existing-a.ts": "export const existingA = 'previous';\n"},
                            )
                        if call["workspace"] == "branch":
                            return dict(wf.worker_ok("No changes", []), branchStatus="no_changes")
                        return wf.worker_ok("No changes", [])
                    if call["type_name"] == "ticket-flow-integrator":
                        return wf.worker_ok("Integrated", [])
                    if call["type_name"] in ("ticket-flow-reviewer", "ticket-flow-redteam"):
                        return {"source": call["type_name"].split("-")[-1], "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                paused1, digest1 = _pause_and_approve(repo_dir, "mission-first", ticket, stage1_handler)
                res1 = _resume_approved(repo_dir, "mission-first", digest1, run1_handler)["output"]
                self.assertEqual(res1["status"], "delivered", res1)
                self.assertIn("'previous'", target.read_text(encoding="utf-8"))

                # Restore original file content, run a brand new mission where all workers report no_changes
                target.write_text(original, encoding="utf-8")

                def run2_handler(call):
                    if call["type_name"] == "ticket-flow-worker":
                        return dict(wf.worker_ok("No changes", []), branchStatus="no_changes")
                    if call["type_name"] == "ticket-flow-integrator":
                        return wf.worker_ok("No changes", [])
                    if call["type_name"] in ("ticket-flow-reviewer", "ticket-flow-redteam"):
                        return {"source": call["type_name"].split("-")[-1], "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                paused2, digest2 = _pause_and_approve(repo_dir, "mission-second", ticket, stage1_handler)
                self.assertNotEqual(paused1["artifacts"]["dir"], paused2["artifacts"]["dir"])

                res2 = _resume_approved(repo_dir, "mission-second", digest2, run2_handler)["output"]
                self.assertEqual(res2["status"], "delivered", res2)
                self.assertEqual(target.read_text(encoding="utf-8"), original)
                manifest2 = res2["patchManifest"]
                self.assertEqual(len(manifest2), 2)
                self.assertTrue(all(m["applyStatus"] == "no_changes" for m in manifest2), manifest2)
                self.assertTrue(all(m.get("missionId") == "mission-second" for m in manifest2), manifest2)
                self.assertTrue(all(m.get("patchPath") == "" for m in manifest2), manifest2)

    def test_no_changes_and_manifest_isolation_with_shared_explicit_artifact_dir(self):
        with tempfile.TemporaryDirectory(prefix="agy-issue01-shared-") as tmp:
            repo_dir = Path(tmp) / "repo"
            wf.init_real_git_repo(repo_dir)
            shared_art = str(Path(tmp) / "shared-artifacts")
            target = repo_dir / "src" / "existing-a.ts"
            original = target.read_text(encoding="utf-8")
            ticket = {"id": "T-123", "goal": "Shared artifactDir isolation"}
            parallel_plan = wf.sample_valid_plan("T-123")
            serial_plan = wf.sample_valid_plan("T-123")
            serial_plan["tasks"] = serial_plan["tasks"][:1]

            with wf.isolated_env(tmp):
                def stage1_parallel(call):
                    if call["type_name"] == "ticket-flow-scout":
                        return "# Context\n- `src/existing-a.ts`"
                    if call["type_name"] == "ticket-flow-planner":
                        return parallel_plan
                    raise AssertionError(call)

                def run1_handler(call):
                    role = call["role"] or ""
                    if call["type_name"] == "ticket-flow-worker":
                        if role.endswith(":lane-a"):
                            return wf.run_worker_in_real_git_clone(
                                repo_dir,
                                call["prompt"],
                                edits={"src/existing-a.ts": "export const existingA = 'previous';\n"},
                            )
                        if call["workspace"] == "branch":
                            return dict(wf.worker_ok("No changes", []), branchStatus="no_changes")
                        return wf.worker_ok("No changes", [])
                    if call["type_name"] == "ticket-flow-integrator":
                        return wf.worker_ok("Integrated", [])
                    if call["type_name"] in ("ticket-flow-reviewer", "ticket-flow-redteam"):
                        return {"source": call["type_name"].split("-")[-1], "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                _, d1 = _pause_and_approve(repo_dir, "shared-m1", ticket, stage1_parallel, artifact_dir=shared_art)
                r1 = _resume_approved(repo_dir, "shared-m1", d1, run1_handler, artifact_dir=shared_art)["output"]
                self.assertEqual(r1["status"], "delivered", r1)
                self.assertIn("'previous'", target.read_text(encoding="utf-8"))
                self.assertTrue((Path(shared_art) / "patch-manifest.json").is_file())

                # Restore original file, run mission 2 against the EXACT SAME shared artifactDir
                target.write_text(original, encoding="utf-8")

                def run2_no_changes(call):
                    if call["type_name"] == "ticket-flow-worker":
                        return dict(wf.worker_ok("No changes", []), branchStatus="no_changes")
                    if call["type_name"] == "ticket-flow-integrator":
                        return wf.worker_ok("No changes", [])
                    if call["type_name"] in ("ticket-flow-reviewer", "ticket-flow-redteam"):
                        return {"source": call["type_name"].split("-")[-1], "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                _, d2 = _pause_and_approve(repo_dir, "shared-m2", ticket, stage1_parallel, artifact_dir=shared_art)
                r2 = _resume_approved(repo_dir, "shared-m2", d2, run2_no_changes, artifact_dir=shared_art)["output"]
                self.assertEqual(r2["status"], "delivered", r2)
                self.assertEqual(target.read_text(encoding="utf-8"), original)
                self.assertEqual(len(r2["patchManifest"]), 2)
                self.assertTrue(all(m["applyStatus"] == "no_changes" for m in r2["patchManifest"]), r2["patchManifest"])
                self.assertTrue(all(m.get("missionId") == "shared-m2" for m in r2["patchManifest"]), r2["patchManifest"])

                # Mission 3 (serial-only plan) sharing the SAME artifactDir where patch-manifest.json exists on disk
                # must NEVER inherit patch-manifest.json or trigger auto-integrator!
                def stage1_serial(call):
                    if call["type_name"] == "ticket-flow-scout":
                        return "# Context\n- `src/types.ts`"
                    if call["type_name"] == "ticket-flow-planner":
                        return serial_plan
                    raise AssertionError(call)

                def run3_serial(call):
                    if call["type_name"] == "ticket-flow-worker":
                        return wf.worker_ok("No changes", [])
                    if call["type_name"] == "ticket-flow-integrator":
                        raise AssertionError("Serial mission must not inherit stale patch-manifest.json or run auto-integrator")
                    if call["type_name"] in ("ticket-flow-reviewer", "ticket-flow-redteam"):
                        return {"source": call["type_name"].split("-")[-1], "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                _, d3 = _pause_and_approve(repo_dir, "shared-m3-serial", ticket, stage1_serial, artifact_dir=shared_art)
                r3 = _resume_approved(repo_dir, "shared-m3-serial", d3, run3_serial, artifact_dir=shared_art)["output"]
                self.assertEqual(r3["status"], "delivered", r3)
                self.assertEqual(r3["patchManifest"], [])

    def test_retry_attempt_isolation_never_replays_stale_patch_and_rejects_prior_attempt_path(self):
        prelude = wf.load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-issue01-retry-") as tmp:
            ticket = {"id": "T-RETRY", "goal": "Retry attempt patch isolation"}
            plan = wf.sample_valid_plan("T-RETRY")

            def make_stage1():
                def stage1(call):
                    if call["type_name"] == "ticket-flow-scout":
                        return "# Context\n- `src/existing-a.ts`"
                    if call["type_name"] == "ticket-flow-planner":
                        return plan
                    raise AssertionError(call)
                return stage1

            # Subcase A: Attempt 1 writes a real patch for lane-a while lane-b fails;
            # Attempt 2 resumes same mission in parallel with no_changes -> never replays attempt 1's patch!
            repo_a = Path(tmp) / "repo-a"
            wf.init_real_git_repo(repo_a)
            art_a = str(Path(tmp) / "art-a")
            target_a = repo_a / "src" / "existing-a.ts"
            original_a = target_a.read_text(encoding="utf-8")

            with wf.isolated_env(tmp):
                attempt1_patch_paths = {}

                def a_attempt1(call):
                    role = call["role"] or ""
                    if role.endswith(":freeze-types"):
                        return wf.worker_ok("Froze types", [])
                    if role.endswith(":lane-a"):
                        res = wf.run_worker_in_real_git_clone(
                            repo_a,
                            call["prompt"],
                            edits={"src/existing-a.ts": "export const existingA = 'stale-attempt-1';\n"},
                        )
                        attempt1_patch_paths["lane-a"] = res["patchPath"]
                        return res
                    if role.endswith(":lane-b"):
                        return dict(wf.worker_ok("Transient branch failure", []), branchStatus="failed")
                    raise AssertionError(f"Should stop after lane-b worker failure: {call}")

                _, da = _pause_and_approve(repo_a, "m-retry-a", ticket, make_stage1(), artifact_dir=art_a)
                ra1 = _resume_approved(repo_a, "m-retry-a", da, a_attempt1, artifact_dir=art_a)["output"]
                self.assertEqual(ra1["status"], "residual_risk")
                self.assertEqual(ra1["stopReason"], "gate_failed")
                self.assertTrue(Path(attempt1_patch_paths["lane-a"]).is_file())
                self.assertEqual(target_a.read_text(encoding="utf-8"), original_a)
                self.assertEqual(prelude.load_mission_state(str(repo_a), "m-retry-a")["patchAttempt"], 1)

                wf.run_guard_cli("grant-approval", "--mission", "m-retry-a", "--digest", da, "--cwd", str(repo_a))
                attempt2_expected_paths = {}

                def a_attempt2_no_changes(call):
                    role = call["role"] or ""
                    if role.endswith(":lane-a") or role.endswith(":lane-b"):
                        self.assertEqual(call["workspace"], "branch")
                        attempt2_expected_paths[role] = wf.extract_patch_path(call["prompt"])
                        return dict(wf.worker_ok("No changes", []), branchStatus="no_changes")
                    if call["type_name"] == "ticket-flow-integrator":
                        return wf.worker_ok("Integrated", [])
                    if call["type_name"] in ("ticket-flow-reviewer", "ticket-flow-redteam"):
                        return {"source": call["type_name"].split("-")[-1], "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                ra2 = _resume_approved(repo_a, "m-retry-a", da, a_attempt2_no_changes, artifact_dir=art_a)["output"]
                self.assertEqual(ra2["status"], "delivered", ra2)
                self.assertEqual(target_a.read_text(encoding="utf-8"), original_a)
                self.assertNotEqual(
                    Path(attempt2_expected_paths["Worker:lane-a"]).parent,
                    Path(attempt1_patch_paths["lane-a"]).parent,
                )
                self.assertTrue(all(m["applyStatus"] == "no_changes" for m in ra2["patchManifest"]), ra2["patchManifest"])
                self.assertTrue(all(m.get("patchAttempt") == 2 for m in ra2["patchManifest"]), ra2["patchManifest"])

            # Subcase B: Attempt 1 writes patch for lane-a while lane-b fails;
            # Attempt 2 tries to explicitly reference attempt 1's patchPath -> rejected fail-closed!
            repo_b = Path(tmp) / "repo-b"
            wf.init_real_git_repo(repo_b)
            art_b = str(Path(tmp) / "art-b")
            target_b = repo_b / "src" / "existing-a.ts"
            original_b = target_b.read_text(encoding="utf-8")

            with wf.isolated_env(tmp):
                b_attempt1_patch = {}

                def b_attempt1(call):
                    role = call["role"] or ""
                    if role.endswith(":freeze-types"):
                        return wf.worker_ok("Froze types", [])
                    if role.endswith(":lane-a"):
                        res = wf.run_worker_in_real_git_clone(
                            repo_b,
                            call["prompt"],
                            edits={"src/existing-a.ts": "export const existingA = 'stale-attempt-1';\n"},
                        )
                        b_attempt1_patch["lane-a"] = res["patchPath"]
                        return res
                    if role.endswith(":lane-b"):
                        return dict(wf.worker_ok("Transient fail", []), branchStatus="failed")
                    raise AssertionError(call)

                _, db = _pause_and_approve(repo_b, "m-retry-b", ticket, make_stage1(), artifact_dir=art_b)
                rb1 = _resume_approved(repo_b, "m-retry-b", db, b_attempt1, artifact_dir=art_b)["output"]
                self.assertEqual(rb1["status"], "residual_risk")

                wf.run_guard_cli("grant-approval", "--mission", "m-retry-b", "--digest", db, "--cwd", str(repo_b))

                def b_attempt2_replay_old_path(call):
                    role = call["role"] or ""
                    if role.endswith(":lane-a"):
                        return {
                            "summary": "Replaying attempt 1 patch",
                            "changedFiles": ["src/existing-a.ts"],
                            "verificationResults": "0 failures",
                            "skillReceipt": "verified",
                            "escalations": "None",
                            "patchPath": b_attempt1_patch["lane-a"],
                            "branchStatus": "patched",
                        }
                    if role.endswith(":lane-b"):
                        return dict(wf.worker_ok("No changes", []), branchStatus="no_changes")
                    raise AssertionError(f"Must reject stale attempt-1 patchPath: {call}")

                rb2 = _resume_approved(repo_b, "m-retry-b", db, b_attempt2_replay_old_path, artifact_dir=art_b)["output"]
                self.assertEqual(rb2["status"], "residual_risk")
                self.assertEqual(rb2["stopReason"], "gate_failed")
                self.assertIn("escapes", rb2["error"])
                self.assertEqual(target_b.read_text(encoding="utf-8"), original_b)
                self.assertEqual(prelude.load_mission_state(str(repo_b), "m-retry-b")["patchAttempt"], 2)

            # Subcase C: Attempt 1 writes patch 'attempt-1' while lane-b fails;
            # Attempt 2 writes new patch 'attempt-2' -> applies 'attempt-2' cleanly!
            repo_c = Path(tmp) / "repo-c"
            wf.init_real_git_repo(repo_c)
            art_c = str(Path(tmp) / "art-c")
            target_c = repo_c / "src" / "existing-a.ts"

            with wf.isolated_env(tmp):
                def c_attempt1(call):
                    role = call["role"] or ""
                    if role.endswith(":freeze-types"):
                        return wf.worker_ok("Froze types", [])
                    if role.endswith(":lane-a"):
                        return wf.run_worker_in_real_git_clone(
                            repo_c,
                            call["prompt"],
                            edits={"src/existing-a.ts": "export const existingA = 'attempt-1';\n"},
                        )
                    if role.endswith(":lane-b"):
                        return dict(wf.worker_ok("Transient fail", []), branchStatus="failed")
                    raise AssertionError(call)

                _, dc = _pause_and_approve(repo_c, "m-retry-c", ticket, make_stage1(), artifact_dir=art_c)
                rc1 = _resume_approved(repo_c, "m-retry-c", dc, c_attempt1, artifact_dir=art_c)["output"]
                self.assertEqual(rc1["status"], "residual_risk")

                wf.run_guard_cli("grant-approval", "--mission", "m-retry-c", "--digest", dc, "--cwd", str(repo_c))

                def c_attempt2(call):
                    role = call["role"] or ""
                    if role.endswith(":lane-a"):
                        return wf.run_worker_in_real_git_clone(
                            repo_c,
                            call["prompt"],
                            edits={"src/existing-a.ts": "export const existingA = 'attempt-2';\n"},
                        )
                    if role.endswith(":lane-b"):
                        return dict(wf.worker_ok("No changes", []), branchStatus="no_changes")
                    if call["type_name"] == "ticket-flow-integrator":
                        return wf.worker_ok("Integrated", [])
                    if call["type_name"] in ("ticket-flow-reviewer", "ticket-flow-redteam"):
                        return {"source": call["type_name"].split("-")[-1], "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                rc2 = _resume_approved(repo_c, "m-retry-c", dc, c_attempt2, artifact_dir=art_c)["output"]
                self.assertEqual(rc2["status"], "delivered", rc2)
                self.assertEqual(target_c.read_text(encoding="utf-8"), "export const existingA = 'attempt-2';\n")

    def test_apply_branch_patches_no_changes_never_applies_stale_file_and_rejects_inconsistencies(self):
        prelude = wf.load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-issue01-unit-") as tmp:
            repo_dir = Path(tmp) / "repo"
            base_commit = wf.init_real_git_repo(repo_dir)
            target = repo_dir / "src" / "existing-a.ts"
            original = target.read_text(encoding="utf-8")

            # Create a real, valid, non-empty patch file on disk
            patches_dir = Path(tmp) / "patches"
            patches_dir.mkdir(parents=True, exist_ok=True)
            stale_patch = patches_dir / "lane-a.patch"
            clone_dir = Path(tmp) / "clone"
            subprocess.run(["git", "clone", str(repo_dir), str(clone_dir)], check=True, capture_output=True)
            (clone_dir / "src" / "existing-a.ts").write_text("export const existingA = 'stale';\n", encoding="utf-8")
            diff_bytes = subprocess.run(
                ["git", "diff", "--binary", "HEAD"], cwd=str(clone_dir), check=True, capture_output=True
            ).stdout
            stale_patch.write_bytes(diff_bytes)

            # 1. branchStatus='no_changes' with omitted patchPath even when stale file exists at expectedPatchPath -> NEVER applied!
            res_ok = prelude.apply_branch_patches(
                str(repo_dir),
                [
                    {
                        "taskKey": "lane-a",
                        "layerIndex": 1,
                        "patchPath": "",
                        "expectedPatchPath": str(stale_patch),
                        "patchesDir": str(patches_dir),
                        "baseCommit": base_commit,
                        "writeBoundaries": ["src/existing-a.ts"],
                        "changedFiles": [],
                        "branchStatus": "no_changes",
                    }
                ],
                patches_dir=patches_dir,
            )
            self.assertTrue(res_ok["ok"], res_ok)
            self.assertEqual(res_ok["applied"], [])
            self.assertEqual(res_ok["manifest"][0]["applyStatus"], "no_changes")
            self.assertEqual(res_ok["manifest"][0]["patchPath"], "")
            self.assertEqual(target.read_text(encoding="utf-8"), original)

            # 2. branchStatus='no_changes' with explicitly reported non-empty patchPath -> fail-closed & NEVER applied!
            res_inconsistent_patch = prelude.apply_branch_patches(
                str(repo_dir),
                [
                    {
                        "taskKey": "lane-a",
                        "layerIndex": 1,
                        "patchPath": str(stale_patch),
                        "expectedPatchPath": str(stale_patch),
                        "patchesDir": str(patches_dir),
                        "baseCommit": base_commit,
                        "writeBoundaries": ["src/existing-a.ts"],
                        "changedFiles": [],
                        "branchStatus": "no_changes",
                    }
                ],
                patches_dir=patches_dir,
            )
            self.assertFalse(res_inconsistent_patch["ok"])
            self.assertEqual(res_inconsistent_patch["manifest"][0]["applyStatus"], "error")
            self.assertEqual(target.read_text(encoding="utf-8"), original)

            # 3. branchStatus='no_changes' with non-empty changedFiles -> fail-closed & NEVER applied!
            res_inconsistent_files = prelude.apply_branch_patches(
                str(repo_dir),
                [
                    {
                        "taskKey": "lane-a",
                        "layerIndex": 1,
                        "patchPath": "",
                        "expectedPatchPath": str(stale_patch),
                        "patchesDir": str(patches_dir),
                        "baseCommit": base_commit,
                        "writeBoundaries": ["src/existing-a.ts"],
                        "changedFiles": ["src/existing-a.ts"],
                        "branchStatus": "no_changes",
                    }
                ],
                patches_dir=patches_dir,
            )
            self.assertFalse(res_inconsistent_files["ok"])
            self.assertEqual(res_inconsistent_files["manifest"][0]["applyStatus"], "error")
            self.assertEqual(target.read_text(encoding="utf-8"), original)

            # 4. branchStatus='no_changes' with explicitly reported 0-byte empty patch inside patches_dir -> ok no_changes!
            empty_patch = patches_dir / "lane-empty.patch"
            empty_patch.write_text("", encoding="utf-8")
            res_empty = prelude.apply_branch_patches(
                str(repo_dir),
                [
                    {
                        "taskKey": "lane-empty",
                        "layerIndex": 1,
                        "patchPath": str(empty_patch),
                        "expectedPatchPath": str(empty_patch),
                        "patchesDir": str(patches_dir),
                        "baseCommit": base_commit,
                        "writeBoundaries": ["src/existing-a.ts"],
                        "changedFiles": [],
                        "branchStatus": "no_changes",
                    }
                ],
                patches_dir=patches_dir,
            )
            self.assertTrue(res_empty["ok"], res_empty)
            self.assertEqual(res_empty["manifest"][0]["applyStatus"], "no_changes")
            self.assertEqual(res_empty["manifest"][0]["patchPath"], "")
            self.assertEqual(target.read_text(encoding="utf-8"), original)

            # 5. branchStatus='no_changes' with patchPath escaping patches_dir -> fail-closed!
            outside_patch = Path(tmp) / "outside.patch"
            outside_patch.write_text("", encoding="utf-8")
            res_escape = prelude.apply_branch_patches(
                str(repo_dir),
                [
                    {
                        "taskKey": "lane-escape",
                        "layerIndex": 1,
                        "patchPath": str(outside_patch),
                        "expectedPatchPath": str(empty_patch),
                        "patchesDir": str(patches_dir),
                        "baseCommit": base_commit,
                        "writeBoundaries": ["src/existing-a.ts"],
                        "changedFiles": [],
                        "branchStatus": "no_changes",
                    }
                ],
                patches_dir=patches_dir,
            )
            self.assertFalse(res_escape["ok"])
            self.assertEqual(res_escape["manifest"][0]["applyStatus"], "error")
            self.assertIn("escapes", res_escape["errors"][0])
            self.assertEqual(target.read_text(encoding="utf-8"), original)


if __name__ == "__main__":
    unittest.main()
