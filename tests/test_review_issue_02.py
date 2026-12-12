import asyncio
import json
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.dont_write_bytecode = True

TESTS_DIR = Path(__file__).resolve().parent
if str(TESTS_DIR) not in sys.path:
    sys.path.insert(0, str(TESTS_DIR))

import test_workflows as wf


def _approve_and_run_standard(
    repo: Path,
    art: Path,
    mission_id: str,
    ticket: dict,
    plan: dict,
    resume_handler,
):
    def stage1_handler(call):
        if call["type_name"] == "ticket-flow-scout":
            return "# Context\n- `src/types.ts`\n- `src/existing-a.ts`"
        if call["type_name"] == "ticket-flow-planner":
            return plan
        raise AssertionError(f"Unexpected agent during Stage 1 pause: {call}")

    paused = asyncio.run(
        wf.run_generated_workflow(
            wf.WORKFLOWS_DIR / "standard.py",
            {
                "ticket": ticket,
                "missionId": mission_id,
                "cwd": str(repo),
                "artifactDir": str(art),
                "hitl": "semi-auto",
            },
            stage1_handler,
            str(repo),
        )
    )
    assert paused["output"]["status"] == "awaiting_plan_approval", paused["output"]
    digest = paused["output"]["pendingPlanDigest"]
    wf.run_guard_cli("grant-approval", "--mission", mission_id, "--digest", digest, "--cwd", str(repo))
    return asyncio.run(
        wf.run_generated_workflow(
            wf.WORKFLOWS_DIR / "standard.py",
            {
                "missionId": mission_id,
                "cwd": str(repo),
                "artifactDir": str(art),
                "planApproved": True,
                "approvedPlanDigest": digest,
                "maxFixRounds": 0,
            },
            resume_handler,
            str(repo),
        )
    )


class TestReviewIssue02PatchConflicts(unittest.TestCase):
    def test_conflict_resolution_requires_patch_edits_and_correct_file_operation(self):
        p = wf.load_prelude_module()
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "app config.ts"
            patch = Path(tmp) / "branch.patch"
            header = "diff --git a/app config.ts b/app config.ts\n"
            patch.write_text(
                header + "--- a/app config.ts\n+++ b/app config.ts\n@@ -1 +1 @@\n"
                "-const url = 'old';\n+const url = 'https://host/a b';\n"
            )
            original = "const url = 'workspace';\n"
            target.write_text(original)
            before = p._read_workspace_file_state(tmp, target.name)
            info = p._extract_patch_file_substantive_info(patch)[target.name]
            self.assertFalse(p._extract_patch_file_substantive_info(patch, "invalid-digest"))

            def verify(delta):
                after = p._read_workspace_file_state(tmp, target.name)
                return p._has_substantive_conflict_resolution(target.name, before, after, delta)[0]

            for content in (
                original.strip() + " // TODO\n",
                original.replace(" = ", "="),
                original + "const unrelated = true;\n",
                original + "/*\nconst url = 'https://host/a b';\n*/\n",
                "const url = 'https://host/ab';\n",
            ):
                with self.subTest(content=content):
                    target.write_text(content)
                    self.assertFalse(verify(info))
            target.write_text("const url='https://host/a b'; // merged\n")
            self.assertTrue(verify(info))
            self.assertFalse(verify(None))
            patch.write_text(header + "deleted file mode 100644\n--- a/app config.ts\n+++ /dev/null\n")
            delete = p._extract_patch_file_substantive_info(patch)[target.name]
            self.assertFalse(verify(delete))
            target.unlink()
            self.assertFalse(verify(info))
            self.assertTrue(verify(delete))

    def test_apply_branch_patches_returns_has_conflicts_and_exact_files(self):
        prelude = wf.load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-i02-unit-") as tmp:
            repo = Path(tmp) / "repo"
            base_commit = wf.init_real_git_repo(repo)
            patches_dir = Path(tmp) / "patches"
            patches_dir.mkdir(parents=True, exist_ok=True)
            patch_path = patches_dir / "lane-a.patch"

            # Create a real patch against HEAD modifying src/existing-a.ts
            clone_dir = Path(tmp) / "clone"
            subprocess.run(["git", "clone", str(repo), str(clone_dir)], check=True, capture_output=True)
            (clone_dir / "src" / "existing-a.ts").write_text("export const existingA = 'lane-a';\n", encoding="utf-8")
            diff_bytes = subprocess.run(
                ["git", "diff", "--binary", "HEAD"], cwd=str(clone_dir), check=True, capture_output=True
            ).stdout
            patch_path.write_bytes(diff_bytes)

            # Mutate main repo so git apply --check conflicts
            (repo / "src" / "existing-a.ts").write_text("export const existingA = 'workspace';\n", encoding="utf-8")

            res = prelude.apply_branch_patches(
                str(repo),
                [
                    {
                        "taskKey": "lane-a",
                        "layerIndex": 1,
                        "patchPath": str(patch_path),
                        "expectedPatchPath": str(patch_path),
                        "patchesDir": str(patches_dir),
                        "baseCommit": base_commit,
                        "writeBoundaries": ["src/existing-a.ts"],
                        "changedFiles": [],
                        "branchStatus": "patched",
                    }
                ],
                patches_dir=patches_dir,
            )
            self.assertTrue(res["ok"])
            self.assertTrue(res["hasConflicts"])
            self.assertEqual(len(res["conflicts"]), 1)
            entry = res["manifest"][0]
            self.assertEqual(entry["taskKey"], "lane-a")
            self.assertEqual(entry["applyStatus"], "conflict")
            self.assertEqual(entry["files"], ["src/existing-a.ts"])
            self.assertEqual(entry["changedFiles"], ["src/existing-a.ts"])
            self.assertIsNone(entry["conflictResolution"])
            self.assertEqual(entry["resolvedBy"], "")

    def test_conflict_noop_explicit_integrator_blocks_fail_closed(self):
        prelude = wf.load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-i02-noop-") as tmp:
            repo = Path(tmp) / "repo"
            wf.init_real_git_repo(repo)
            art = Path(tmp) / "art"
            target = repo / "src" / "existing-a.ts"
            target.write_text("export const existingA = 'workspace';\n", encoding="utf-8")

            with wf.isolated_env(tmp):
                plan = wf.sample_valid_plan("T-I02-NOOP", include_integrator=True)

                def resume_handler(call):
                    role = call["role"] or ""
                    if role.endswith(":freeze-types"):
                        return wf.worker_ok("ok", [])
                    if role.endswith(":lane-a"):
                        return wf.run_worker_in_real_git_clone(
                            repo,
                            call["prompt"],
                            edits={"src/existing-a.ts": "export const existingA = 'lane-a';\n"},
                        )
                    if role.endswith(":lane-b"):
                        return wf.run_worker_in_real_git_clone(
                            repo,
                            call["prompt"],
                            new_files={"src/b.ts": "export const b = 1;\n"},
                        )
                    if call["type_name"] == "ticket-flow-integrator":
                        return wf.worker_ok("No changes", [])
                    raise AssertionError(f"Reviewer/RedTeam must NOT run after unresolved conflict: {call}")

                res = _approve_and_run_standard(
                    repo,
                    art,
                    "m-i02-noop",
                    {"id": "T-I02-NOOP", "goal": "Block unresolved conflict on no-op integrator"},
                    plan,
                    resume_handler,
                )
                out = res["output"]
                self.assertNotEqual(out["status"], "delivered", out)
                self.assertEqual(out["status"], "residual_risk")
                self.assertEqual(out["stopReason"], "gate_failed")
                self.assertIn("lane-a", out["error"])
                self.assertIn("src/existing-a.ts", out["error"])

                state = prelude.load_mission_state(str(repo), "m-i02-noop")
                self.assertNotEqual(state["taskReceipts"]["lane-a"]["state"], "completed")
                self.assertEqual(state["taskReceipts"]["lane-a"]["state"], "conflict")
                self.assertEqual(state["taskReceipts"]["lane-b"]["state"], "completed")
                self.assertEqual(state["taskReceipts"]["integrate"]["state"], "failed")
                self.assertFalse(state.get("integratorRanAfterParallel"))

                pm_disk = json.loads((art / "patch-manifest.json").read_text(encoding="utf-8"))
                by_key = {m["taskKey"]: m for m in pm_disk}
                self.assertEqual(by_key["lane-a"]["applyStatus"], "conflict")
                self.assertEqual(by_key["lane-a"]["files"], ["src/existing-a.ts"])
                self.assertFalse(by_key["lane-a"]["conflictResolution"]["verifiedInWorkspace"])
                self.assertEqual(by_key["lane-b"]["applyStatus"], "applied")

    def test_conflict_lying_integrator_and_staging_without_edit_still_blocked(self):
        prelude = wf.load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-i02-lie-") as tmp:
            # Subcase A: Integrator lies in changedFiles AND conflictResolutions without editing cwd
            repo_a = Path(tmp) / "repo-a"
            wf.init_real_git_repo(repo_a)
            (repo_a / "src" / "existing-a.ts").write_text("export const existingA = 'workspace';\n", encoding="utf-8")

            # Subcase B: Integrator stages unchanged pre-existing file (git add) without changing content
            repo_b = Path(tmp) / "repo-b"
            wf.init_real_git_repo(repo_b)
            (repo_b / "src" / "existing-a.ts").write_text("export const existingA = 'workspace';\n", encoding="utf-8")

            # Subcase C: Integrator only edits unrelated src/index.ts and lies about src/existing-a.ts
            repo_c = Path(tmp) / "repo-c"
            wf.init_real_git_repo(repo_c)
            (repo_c / "src" / "existing-a.ts").write_text("export const existingA = 'workspace';\n", encoding="utf-8")

            with wf.isolated_env(tmp):
                plan = wf.sample_valid_plan("T-I02-LIE", include_integrator=True)

                for label, repo, mission_id, integ_action in (
                    ("lie-no-disk-edit", repo_a, "m-i02-lie-a", "lie"),
                    ("stage-unchanged-file", repo_b, "m-i02-lie-b", "git-add"),
                    ("edit-unrelated-only", repo_c, "m-i02-lie-c", "unrelated"),
                ):
                    art = Path(tmp) / f"art-{mission_id}"

                    def make_handler(cur_repo, action):
                        def handler(call):
                            role = call["role"] or ""
                            if role.endswith(":freeze-types"):
                                return wf.worker_ok("ok", [])
                            if role.endswith(":lane-a"):
                                return wf.run_worker_in_real_git_clone(
                                    cur_repo,
                                    call["prompt"],
                                    edits={"src/existing-a.ts": "export const existingA = 'lane-a';\n"},
                                )
                            if role.endswith(":lane-b"):
                                return wf.run_worker_in_real_git_clone(
                                    cur_repo,
                                    call["prompt"],
                                    new_files={"src/b.ts": "export const b = 1;\n"},
                                )
                            if call["type_name"] == "ticket-flow-integrator":
                                if action == "git-add":
                                    subprocess.run(
                                        ["git", "add", "src/existing-a.ts"],
                                        cwd=str(cur_repo),
                                        check=True,
                                        capture_output=True,
                                    )
                                elif action == "unrelated":
                                    (cur_repo / "src" / "index.ts").write_text(
                                        "export * from './types';\nexport * from './b';\n",
                                        encoding="utf-8",
                                    )
                                return {
                                    **wf.worker_ok("Claimed resolved", ["src/existing-a.ts"]),
                                    "conflictResolutions": [
                                        {
                                            "taskKey": "lane-a",
                                            "status": "resolved",
                                            "files": ["src/existing-a.ts"],
                                            "summary": "Claimed resolved without real edit",
                                        }
                                    ],
                                }
                            raise AssertionError(f"[{label}] Must not reach review on unverified conflict: {call}")

                        return handler

                    res = _approve_and_run_standard(
                        repo,
                        art,
                        mission_id,
                        {"id": "T-I02-LIE", "goal": f"Lying integrator ({label})"},
                        plan,
                        make_handler(repo, integ_action),
                    )
                    out = res["output"]
                    self.assertEqual(out["status"], "residual_risk", f"{label}: {out}")
                    self.assertEqual(out["stopReason"], "gate_failed", f"{label}: {out}")
                    self.assertIn("lane-a", out["error"], f"{label}: {out}")
                    self.assertIn("src/existing-a.ts", out["error"], f"{label}: {out}")
                    state = prelude.load_mission_state(str(repo), mission_id)
                    self.assertEqual(state["taskReceipts"]["lane-a"]["state"], "conflict", label)

    def test_conflict_genuinely_resolved_by_explicit_and_auto_integrator_delivers(self):
        prelude = wf.load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-i02-resolve-") as tmp:
            # Subcase A: Explicit integrator genuinely edits src/existing-a.ts (no conflictResolutions field -> backward compat)
            repo_exp = Path(tmp) / "repo-exp"
            wf.init_real_git_repo(repo_exp)
            (repo_exp / "src" / "existing-a.ts").write_text("export const existingA = 'workspace';\n", encoding="utf-8")

            # Subcase B: Auto-integrator (include_integrator=False) no-op blocks, genuine edit delivers
            repo_auto_noop = Path(tmp) / "repo-auto-noop"
            wf.init_real_git_repo(repo_auto_noop)
            (repo_auto_noop / "src" / "existing-a.ts").write_text("export const existingA = 'workspace';\n", encoding="utf-8")

            repo_auto_ok = Path(tmp) / "repo-auto-ok"
            wf.init_real_git_repo(repo_auto_ok)
            (repo_auto_ok / "src" / "existing-a.ts").write_text("export const existingA = 'workspace';\n", encoding="utf-8")

            with wf.isolated_env(tmp):
                plan_exp = wf.sample_valid_plan("T-I02-EXP", include_integrator=True)
                art_exp = Path(tmp) / "art-exp"

                def exp_handler(call):
                    role = call["role"] or ""
                    if role.endswith(":freeze-types"):
                        return wf.worker_ok("ok", [])
                    if role.endswith(":lane-a"):
                        return wf.run_worker_in_real_git_clone(
                            repo_exp,
                            call["prompt"],
                            edits={"src/existing-a.ts": "export const existingA = 'lane-a';\n"},
                        )
                    if role.endswith(":lane-b"):
                        return wf.run_worker_in_real_git_clone(
                            repo_exp,
                            call["prompt"],
                            new_files={"src/b.ts": "export const b = 1;\n"},
                        )
                    if call["type_name"] == "ticket-flow-integrator":
                        (repo_exp / "src" / "existing-a.ts").write_text(
                            "export const existingA = 'workspace+lane-a';\n", encoding="utf-8"
                        )
                        return wf.worker_ok("Merged lane-a cleanly", ["src/existing-a.ts"])
                    if call["type_name"] in ("ticket-flow-reviewer", "ticket-flow-redteam"):
                        return {"source": call["type_name"].split("-")[-1], "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                res_exp = _approve_and_run_standard(
                    repo_exp,
                    art_exp,
                    "m-i02-exp",
                    {"id": "T-I02-EXP", "goal": "Explicit integrator resolves conflict"},
                    plan_exp,
                    exp_handler,
                )
                self.assertEqual(res_exp["output"]["status"], "delivered", res_exp["output"])
                self.assertIn("'workspace+lane-a'", (repo_exp / "src" / "existing-a.ts").read_text(encoding="utf-8"))

                state_exp = prelude.load_mission_state(str(repo_exp), "m-i02-exp")
                self.assertEqual(state_exp["taskReceipts"]["lane-a"]["state"], "completed")
                self.assertEqual(state_exp["taskReceipts"]["integrate"]["state"], "completed")
                for label, pm in (
                    ("output", res_exp["output"]["patchManifest"]),
                    ("artifact", json.loads((art_exp / "patch-manifest.json").read_text(encoding="utf-8"))),
                    ("state", state_exp["patchManifest"]),
                ):
                    by_key = {m["taskKey"]: m for m in pm}
                    self.assertEqual(by_key["lane-a"]["applyStatus"], "resolved_by_integrator", label)
                    self.assertEqual(by_key["lane-a"]["conflictResolvedBy"], "integrate", label)
                    self.assertEqual(by_key["lane-a"]["conflictDetail"], "", label)
                    self.assertEqual(by_key["lane-a"]["resolvedFiles"], ["src/existing-a.ts"], label)

                # Auto-integrator Subcase B1: No-op auto-integrator -> blocked
                plan_auto = wf.sample_valid_plan("T-I02-AUTO", include_integrator=False)
                art_auto_noop = Path(tmp) / "art-auto-noop"

                def auto_noop_handler(call):
                    role = call["role"] or ""
                    if role.endswith(":freeze-types"):
                        return wf.worker_ok("ok", [])
                    if role.endswith(":lane-a"):
                        return wf.run_worker_in_real_git_clone(
                            repo_auto_noop,
                            call["prompt"],
                            edits={"src/existing-a.ts": "export const existingA = 'lane-a';\n"},
                        )
                    if role.endswith(":lane-b"):
                        return wf.run_worker_in_real_git_clone(
                            repo_auto_noop,
                            call["prompt"],
                            new_files={"src/b.ts": "export const b = 1;\n"},
                        )
                    if call["type_name"] == "ticket-flow-integrator":
                        return wf.worker_ok("No changes", [])
                    raise AssertionError(f"Auto-integrator no-op must block before review: {call}")

                res_auto_noop = _approve_and_run_standard(
                    repo_auto_noop,
                    art_auto_noop,
                    "m-i02-auto-noop",
                    {"id": "T-I02-AUTO", "goal": "Auto-integrator no-op blocks"},
                    plan_auto,
                    auto_noop_handler,
                )
                self.assertEqual(res_auto_noop["output"]["status"], "residual_risk")
                self.assertEqual(res_auto_noop["output"]["stopReason"], "gate_failed")
                self.assertIn("lane-a", res_auto_noop["output"]["error"])
                state_auto_noop = prelude.load_mission_state(str(repo_auto_noop), "m-i02-auto-noop")
                self.assertEqual(state_auto_noop["taskReceipts"]["lane-a"]["state"], "conflict")
                self.assertEqual(state_auto_noop["taskReceipts"]["auto-integrator"]["state"], "failed")

                # Auto-integrator Subcase B2: Auto-integrator genuinely resolves -> delivers
                art_auto_ok = Path(tmp) / "art-auto-ok"

                def auto_ok_handler(call):
                    role = call["role"] or ""
                    if role.endswith(":freeze-types"):
                        return wf.worker_ok("ok", [])
                    if role.endswith(":lane-a"):
                        return wf.run_worker_in_real_git_clone(
                            repo_auto_ok,
                            call["prompt"],
                            edits={"src/existing-a.ts": "export const existingA = 'lane-a';\n"},
                        )
                    if role.endswith(":lane-b"):
                        return wf.run_worker_in_real_git_clone(
                            repo_auto_ok,
                            call["prompt"],
                            new_files={"src/b.ts": "export const b = 1;\n"},
                        )
                    if call["type_name"] == "ticket-flow-integrator":
                        (repo_auto_ok / "src" / "existing-a.ts").write_text(
                            "export const existingA = 'auto-merged-lane-a';\n", encoding="utf-8"
                        )
                        return {
                            **wf.worker_ok("Auto-resolved lane-a", ["src/existing-a.ts"]),
                            "conflictResolutions": [
                                {
                                    "taskKey": "lane-a",
                                    "status": "resolved",
                                    "files": ["src/existing-a.ts"],
                                    "summary": "Merged workspace and lane-a changes cleanly",
                                }
                            ],
                        }
                    if call["type_name"] in ("ticket-flow-reviewer", "ticket-flow-redteam"):
                        return {"source": call["type_name"].split("-")[-1], "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                res_auto_ok = _approve_and_run_standard(
                    repo_auto_ok,
                    art_auto_ok,
                    "m-i02-auto-ok",
                    {"id": "T-I02-AUTO", "goal": "Auto-integrator resolves conflict"},
                    plan_auto,
                    auto_ok_handler,
                )
                self.assertEqual(res_auto_ok["output"]["status"], "delivered", res_auto_ok["output"])
                state_auto_ok = prelude.load_mission_state(str(repo_auto_ok), "m-i02-auto-ok")
                self.assertEqual(state_auto_ok["taskReceipts"]["lane-a"]["state"], "completed")
                self.assertEqual(state_auto_ok["taskReceipts"]["auto-integrator"]["state"], "completed")
                by_key_auto = {m["taskKey"]: m for m in res_auto_ok["output"]["patchManifest"]}
                self.assertEqual(by_key_auto["lane-a"]["applyStatus"], "resolved_by_integrator")
                self.assertEqual(by_key_auto["lane-a"]["conflictResolvedBy"], "auto-integrator")

    def test_partial_conflict_resolution_blocks_listing_only_remaining_lane(self):
        prelude = wf.load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-i02-partial-") as tmp:
            repo = Path(tmp) / "repo"
            wf.init_real_git_repo(repo)
            # Commit src/existing-b.ts so both lanes can produce conflicting patches on disjoint files
            (repo / "src" / "existing-b.ts").write_text("export const existingB = 'v1';\n", encoding="utf-8")
            subprocess.run(["git", "add", "src/existing-b.ts"], cwd=str(repo), check=True, capture_output=True)
            subprocess.run(["git", "commit", "-m", "add existing-b"], cwd=str(repo), check=True, capture_output=True)

            # Dirty both files in main workspace so BOTH lane-a and lane-b patches conflict
            (repo / "src" / "existing-a.ts").write_text("export const existingA = 'ws-a';\n", encoding="utf-8")
            (repo / "src" / "existing-b.ts").write_text("export const existingB = 'ws-b';\n", encoding="utf-8")

            plan = wf.sample_valid_plan("T-I02-PARTIAL", include_integrator=True)
            for t in plan["tasks"]:
                if t["key"] == "lane-b":
                    t["writeBoundaries"] = ["src/existing-b.ts", "src/b.ts"]

            art = Path(tmp) / "art"
            with wf.isolated_env(tmp):
                def resume_handler(call):
                    role = call["role"] or ""
                    if role.endswith(":freeze-types"):
                        return wf.worker_ok("ok", [])
                    if role.endswith(":lane-a"):
                        return wf.run_worker_in_real_git_clone(
                            repo,
                            call["prompt"],
                            edits={"src/existing-a.ts": "export const existingA = 'lane-a';\n"},
                        )
                    if role.endswith(":lane-b"):
                        return wf.run_worker_in_real_git_clone(
                            repo,
                            call["prompt"],
                            edits={"src/existing-b.ts": "export const existingB = 'lane-b';\n"},
                        )
                    if call["type_name"] == "ticket-flow-integrator":
                        # Only resolve lane-a; forget lane-b!
                        (repo / "src" / "existing-a.ts").write_text(
                            "export const existingA = 'ws-a+lane-a';\n", encoding="utf-8"
                        )
                        return wf.worker_ok("Resolved lane-a only", ["src/existing-a.ts"])
                    raise AssertionError(f"Must not reach review while lane-b remains unresolved: {call}")

                res = _approve_and_run_standard(
                    repo,
                    art,
                    "m-i02-partial",
                    {"id": "T-I02-PARTIAL", "goal": "Partial conflict resolution blocks on remaining lane"},
                    plan,
                    resume_handler,
                )
                out = res["output"]
                self.assertEqual(out["status"], "residual_risk", out)
                self.assertEqual(out["stopReason"], "gate_failed")
                self.assertIn("lane-b", out["error"])
                self.assertIn("src/existing-b.ts", out["error"])
                self.assertNotIn("lane-a", out["error"])

                state = prelude.load_mission_state(str(repo), "m-i02-partial")
                self.assertEqual(state["taskReceipts"]["lane-a"]["state"], "completed")
                self.assertEqual(state["taskReceipts"]["lane-b"]["state"], "conflict")
                self.assertEqual(state["taskReceipts"]["integrate"]["state"], "failed")

                by_key = {m["taskKey"]: m for m in out["patchManifest"]}
                self.assertEqual(by_key["lane-a"]["applyStatus"], "resolved_by_integrator")
                self.assertEqual(by_key["lane-b"]["applyStatus"], "conflict")

    def test_explicit_unresolved_or_dropped_conflict_resolution_blocks_even_after_edit(self):
        prelude = wf.load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-i02-explicit-unres-") as tmp:
            with wf.isolated_env(tmp):
                plan = wf.sample_valid_plan("T-I02-UNRES", include_integrator=True)
                for reported_status in ("unresolved", "dropped"):
                    repo = Path(tmp) / f"repo-{reported_status}"
                    wf.init_real_git_repo(repo)
                    (repo / "src" / "existing-a.ts").write_text("export const existingA = 'workspace';\n", encoding="utf-8")
                    art = Path(tmp) / f"art-{reported_status}"
                    mission_id = f"m-i02-{reported_status}"

                    def make_handler(cur_repo, status_val):
                        def handler(call):
                            role = call["role"] or ""
                            if role.endswith(":freeze-types"):
                                return wf.worker_ok("ok", [])
                            if role.endswith(":lane-a"):
                                return wf.run_worker_in_real_git_clone(
                                    cur_repo,
                                    call["prompt"],
                                    edits={"src/existing-a.ts": "export const existingA = 'lane-a';\n"},
                                )
                            if role.endswith(":lane-b"):
                                return wf.run_worker_in_real_git_clone(
                                    cur_repo,
                                    call["prompt"],
                                    new_files={"src/b.ts": "export const b = 1;\n"},
                                )
                            if call["type_name"] == "ticket-flow-integrator":
                                # Even if the file changed on disk, explicit unresolved/dropped MUST stay blocked!
                                (cur_repo / "src" / "existing-a.ts").write_text(
                                    "export const existingA = 'tentative';\n", encoding="utf-8"
                                )
                                return {
                                    **wf.worker_ok("Needs human decision", ["src/existing-a.ts"]),
                                    "conflictResolutions": [
                                        {
                                            "taskKey": "lane-a",
                                            "status": status_val,
                                            "files": ["src/existing-a.ts"],
                                            "summary": f"Marked {status_val} by integrator",
                                        }
                                    ],
                                }
                            raise AssertionError(f"Must block when integrator reports {status_val}: {call}")

                        return handler

                    res = _approve_and_run_standard(
                        repo,
                        art,
                        mission_id,
                        {"id": "T-I02-UNRES", "goal": f"Explicit {reported_status} blocks"},
                        plan,
                        make_handler(repo, reported_status),
                    )
                    out = res["output"]
                    self.assertEqual(out["status"], "residual_risk", f"{reported_status}: {out}")
                    self.assertEqual(out["stopReason"], "gate_failed", f"{reported_status}: {out}")
                    self.assertIn("lane-a", out["error"])
                    self.assertIn(reported_status, out["error"])
                    state = prelude.load_mission_state(str(repo), mission_id)
                    self.assertEqual(state["taskReceipts"]["lane-a"]["state"], "conflict")

    def test_conflict_reapproved_resume_noop_worker_and_blank_line_bypass_blocked(self):
        """Follow-up audit:
        1) Re-approving & resuming after conflict where serial retry Worker makes NO edits MUST stay blocked.
        2) Integrator appending only a blank line (or comment-only line) without changing business code MUST stay blocked.
        """
        prelude = wf.load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-i02-audit2-") as tmp:
            # Scenario A: Re-approve & resume -> serial retry of lane-a makes no changes -> blocked; real edit -> delivers
            repo_a = Path(tmp) / "repo-resume"
            wf.init_real_git_repo(repo_a)
            (repo_a / "src" / "existing-a.ts").write_text("export const existingA = 'workspace';\n", encoding="utf-8")
            art_a = Path(tmp) / "art-resume"

            # Scenario B: Explicit & auto-integrator append only a blank line or comment -> blocked
            repo_b1 = Path(tmp) / "repo-blank"
            wf.init_real_git_repo(repo_b1)
            (repo_b1 / "src" / "existing-a.ts").write_text("export const existingA = 'workspace';\n", encoding="utf-8")
            art_b1 = Path(tmp) / "art-blank"

            repo_b2 = Path(tmp) / "repo-comment"
            wf.init_real_git_repo(repo_b2)
            (repo_b2 / "src" / "existing-a.ts").write_text("export const existingA = 'workspace';\n", encoding="utf-8")
            art_b2 = Path(tmp) / "art-comment"

            with wf.isolated_env(tmp):
                plan_a = wf.sample_valid_plan("T-I02-RES", include_integrator=False)
                # Run 1: lane-a conflicts, auto-integrator no-ops -> gate_failed
                def run1_handler(call):
                    role = call["role"] or ""
                    if role.endswith(":freeze-types"):
                        return wf.worker_ok("ok", [])
                    if role.endswith(":lane-a"):
                        return wf.run_worker_in_real_git_clone(
                            repo_a,
                            call["prompt"],
                            edits={"src/existing-a.ts": "export const existingA = 'lane-a';\n"},
                        )
                    if role.endswith(":lane-b"):
                        return wf.run_worker_in_real_git_clone(
                            repo_a,
                            call["prompt"],
                            new_files={"src/b.ts": "export const b = 1;\n"},
                        )
                    if call["type_name"] == "ticket-flow-integrator":
                        return wf.worker_ok("No changes", [])
                    raise AssertionError(call)

                r1 = _approve_and_run_standard(
                    repo_a,
                    art_a,
                    "m-i02-res",
                    {"id": "T-I02-RES", "goal": "Resume after conflict"},
                    plan_a,
                    run1_handler,
                )
                self.assertEqual(r1["output"]["status"], "residual_risk")
                self.assertEqual(r1["output"]["stopReason"], "gate_failed")
                st1 = prelude.load_mission_state(str(repo_a), "m-i02-res")
                self.assertEqual(st1["taskReceipts"]["lane-a"]["state"], "conflict")
                digest_a = st1["pendingPlanDigest"]

                # Run 2: Re-approve & resume; lane-a runs serially as the sole pending writer and does NOTHING -> MUST block!
                wf.run_guard_cli("grant-approval", "--mission", "m-i02-res", "--digest", digest_a, "--cwd", str(repo_a))

                def run2_noop_worker(call):
                    role = call["role"] or ""
                    if role.endswith(":lane-a"):
                        self.assertEqual(call["workspace"], "inherit")
                        return wf.worker_ok("No changes on retry", [])
                    raise AssertionError(f"Must block immediately when serial retry of conflicted lane-a does nothing: {call}")

                r2 = asyncio.run(
                    wf.run_generated_workflow(
                        wf.WORKFLOWS_DIR / "standard.py",
                        {
                            "missionId": "m-i02-res",
                            "cwd": str(repo_a),
                            "artifactDir": str(art_a),
                            "planApproved": True,
                            "approvedPlanDigest": digest_a,
                            "maxFixRounds": 0,
                        },
                        run2_noop_worker,
                        str(repo_a),
                    )
                )
                self.assertEqual(r2["output"]["status"], "residual_risk", r2["output"])
                self.assertEqual(r2["output"]["stopReason"], "gate_failed", r2["output"])
                self.assertIn("lane-a", r2["output"]["error"])
                st2 = prelude.load_mission_state(str(repo_a), "m-i02-res")
                self.assertEqual(st2["taskReceipts"]["lane-a"]["state"], "conflict")
                pm2 = {m["taskKey"]: m for m in st2["patchManifest"]}
                self.assertEqual(pm2["lane-a"]["applyStatus"], "conflict")

                # Run 3: Re-approve & resume; serial retry of lane-a only appends a blank line -> STILL blocked!
                wf.run_guard_cli("grant-approval", "--mission", "m-i02-res", "--digest", digest_a, "--cwd", str(repo_a))

                def run3_blank_worker(call):
                    role = call["role"] or ""
                    if role.endswith(":lane-a"):
                        p = repo_a / "src" / "existing-a.ts"
                        p.write_text(p.read_text(encoding="utf-8") + "\n", encoding="utf-8")
                        return wf.worker_ok("Appended blank line", ["src/existing-a.ts"])
                    raise AssertionError(f"Blank-line retry MUST stay blocked: {call}")

                r3 = asyncio.run(
                    wf.run_generated_workflow(
                        wf.WORKFLOWS_DIR / "standard.py",
                        {
                            "missionId": "m-i02-res",
                            "cwd": str(repo_a),
                            "artifactDir": str(art_a),
                            "planApproved": True,
                            "approvedPlanDigest": digest_a,
                            "maxFixRounds": 0,
                        },
                        run3_blank_worker,
                        str(repo_a),
                    )
                )
                self.assertEqual(r3["output"]["status"], "residual_risk", r3["output"])
                self.assertEqual(r3["output"]["stopReason"], "gate_failed", r3["output"])
                self.assertIn("lane-a", r3["output"]["error"])

                # Run 4: Genuine substantive edit on serial retry resolves lane-a and delivers cleanly
                wf.run_guard_cli("grant-approval", "--mission", "m-i02-res", "--digest", digest_a, "--cwd", str(repo_a))

                def run4_real_worker(call):
                    role = call["role"] or ""
                    if role.endswith(":lane-a"):
                        (repo_a / "src" / "existing-a.ts").write_text(
                            "export const existingA = 'workspace+lane-a';\n", encoding="utf-8"
                        )
                        return wf.worker_ok("Applied lane-a changes", ["src/existing-a.ts"])
                    if call["type_name"] == "ticket-flow-integrator":
                        return wf.worker_ok("Verified integration", [])
                    if call["type_name"] in ("ticket-flow-reviewer", "ticket-flow-redteam"):
                        return {"source": call["type_name"].split("-")[-1], "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                r4 = asyncio.run(
                    wf.run_generated_workflow(
                        wf.WORKFLOWS_DIR / "standard.py",
                        {
                            "missionId": "m-i02-res",
                            "cwd": str(repo_a),
                            "artifactDir": str(art_a),
                            "planApproved": True,
                            "approvedPlanDigest": digest_a,
                            "maxFixRounds": 0,
                        },
                        run4_real_worker,
                        str(repo_a),
                    )
                )
                self.assertEqual(r4["output"]["status"], "delivered", r4["output"])
                pm4 = {m["taskKey"]: m for m in r4["output"]["patchManifest"]}
                self.assertEqual(pm4["lane-a"]["applyStatus"], "applied_serial")

                # Scenario B: Integrator only appends a blank line or dummy comment -> blocked!
                for label, repo_b, art_b, mission_b, suffix in (
                    ("blank-line", repo_b1, art_b1, "m-i02-blank", "\n"),
                    ("comment-only", repo_b2, art_b2, "m-i02-comment", "// noop comment\n"),
                ):
                    plan_b = wf.sample_valid_plan("T-I02-WS", include_integrator=True)

                    def make_ws_handler(cur_repo, add_text):
                        def handler(call):
                            role = call["role"] or ""
                            if role.endswith(":freeze-types"):
                                return wf.worker_ok("ok", [])
                            if role.endswith(":lane-a"):
                                return wf.run_worker_in_real_git_clone(
                                    cur_repo,
                                    call["prompt"],
                                    edits={"src/existing-a.ts": "export const existingA = 'lane-a';\n"},
                                )
                            if role.endswith(":lane-b"):
                                return wf.run_worker_in_real_git_clone(
                                    cur_repo,
                                    call["prompt"],
                                    new_files={"src/b.ts": "export const b = 1;\n"},
                                )
                            if call["type_name"] == "ticket-flow-integrator":
                                p = cur_repo / "src" / "existing-a.ts"
                                p.write_text(p.read_text(encoding="utf-8") + add_text, encoding="utf-8")
                                return wf.worker_ok("Pretended to resolve", ["src/existing-a.ts"])
                            raise AssertionError(f"[{label}] Must not reach review: {call}")

                        return handler

                    rb = _approve_and_run_standard(
                        repo_b,
                        art_b,
                        mission_b,
                        {"id": "T-I02-WS", "goal": f"Reject {label} conflict bypass"},
                        plan_b,
                        make_ws_handler(repo_b, suffix),
                    )
                    self.assertEqual(rb["output"]["status"], "residual_risk", f"{label}: {rb['output']}")
                    self.assertEqual(rb["output"]["stopReason"], "gate_failed", f"{label}: {rb['output']}")
                    self.assertIn("lane-a", rb["output"]["error"], label)
                    stb = prelude.load_mission_state(str(repo_b), mission_b)
                    self.assertEqual(stb["taskReceipts"]["lane-a"]["state"], "conflict", label)


if __name__ == "__main__":
    unittest.main(verbosity=2)
