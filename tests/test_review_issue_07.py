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

from test_workflows import (  # noqa: E402
    WORKFLOWS_DIR,
    blocking_finding,
    init_real_git_repo,
    isolated_env,
    load_prelude_module,
    run_generated_workflow,
    run_guard_cli,
    worker_ok,
)


class TestReviewIssue07FastScope(unittest.TestCase):
    def test_balanced_globs_and_literal_route_paths_survive_scope_extraction(self):
        p = load_prelude_module()
        nested = "src/{a,{index,main}}.ts"
        for pattern in ("*.{ts,tsx}", "index.{ts,js}", nested, "src/[id]/*.{ts,{jsx,tsx}}"):
            for raw in (pattern, f"`{pattern}`"):
                with self.subTest(raw=raw):
                    self.assertEqual(p._extract_scope_paths_from_text(raw, allow_globs=True), [pattern])
                    rules = p._parse_write_restriction_lines([f"禁止修改:{raw}"])
                    self.assertEqual(rules["forbidden"], [pattern])
        for separator in (", ", ",", "，"):
            rules = ["src/{a,b}.ts", "src/{c,d}.ts", nested, "index.{ts,js}"]
            text = "**bold** " + separator.join(rules)
            self.assertEqual(p._extract_scope_paths_from_text(text, allow_globs=True), rules)
        self.assertEqual(p._extract_scope_paths_from_text("**bold**", allow_globs=True), [])
        self.assertEqual(p._parse_write_restriction_lines([f"{nested} 只读"])["forbidden"], [nested])

        for path in ("[id]/index.ts", "src/[id]", "src/[id]/index.ts", "[id]/[slug]"):
            for raw in (path, f"`{path}`"):
                with self.subTest(raw=raw):
                    self.assertEqual(p.extract_affected_files_from_context(raw), [path])
                    self.assertEqual(p._extract_scope_paths_from_text(raw, allow_globs=True), [path])
        self.assertEqual(p.extract_affected_files_from_context("([id]/index.ts:12)"), ["[id]/index.ts"])
        self.assertEqual(p._parse_write_restriction_lines(["src/[id] 只读"])["forbidden"], ["src/[id]"])
        route = "src/[id]/index.ts"
        scope = p.derive_fast_scope_files({"writableFiles": [route]}, {}, "", [])
        self.assertEqual(scope["affectedFiles"], [route])
        for rule in ("src/[id]", "src/**/index.*"):
            matched = p.match_paths_against_patterns(None, [rule], [route], candidates_are_rules=True)
            self.assertEqual(matched["matched"], [route])

    def test_fast_approved_scope_enforces_nested_globs_and_literal_routes(self):
        cases = (
            ("*.{ts,tsx}", "index.{ts,js}", "index.ts", False),
            ("*.{ts,tsx}", "index.{ts,js}", "other.tsx", True),
            ("src/*.ts", "src/{a,{index,main}}.ts", "src/index.ts", False),
            ("src/**/*.ts", "src/[id]", "src/[id]/index.ts", False),
            ("src/**/*.ts", "src/[id]", "src/[slug]/index.ts", True),
        )
        for allowed, denied, path, should_pass in cases:
            with self.subTest(path=path), tempfile.TemporaryDirectory() as tmp, isolated_env(tmp):
                repo = Path(tmp) / "repo"
                init_real_git_repo(repo)
                args = {"cwd": str(repo), "missionId": "scope-check"}
                ticket = {
                    "id": "T-SCOPE", "goal": "更新类型定义", "acceptanceCriteria": ["符合写入限制"],
                    "constraints": [f"允许修改: {allowed}", f"禁止修改: {denied}"],
                }

                def run(handler, **extra):
                    return asyncio.run(run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py", {**args, **extra}, handler, str(repo)
                    ))["output"]

                # The target is absent from the scout list. Enforce the saved rule on the actual Git diff.
                paused = run(lambda _: "Context: `src/types.ts`", ticket=ticket)
                self.assertEqual(paused["status"], "awaiting_plan_approval")
                self.assertEqual(paused["scope"]["writableFiles"], [allowed])
                self.assertIn(denied, paused["scope"]["relatedFiles"])
                digest = paused["pendingPlanDigest"]
                run_guard_cli("grant-approval", "--mission", args["missionId"], "--digest", digest, "--cwd", str(repo))

                def implement(call):
                    if call["type_name"] == "ticket-flow-worker":
                        (repo / path).parent.mkdir(parents=True, exist_ok=True)
                        (repo / path).write_text("export const changed = true;\n")
                        return worker_ok("Edited target", [path])
                    self.assertTrue(should_pass, "Forbidden changes must stop before review")
                    self.assertEqual(call["type_name"], "ticket-flow-reviewer")
                    return {"source": "reviewer", "verdict": "OK", "findings": []}

                result = run(implement, planApproved=True, approvedPlanDigest=digest, maxFixRounds=0)
                if should_pass:
                    self.assertEqual(result["status"], "delivered", result)
                else:
                    self.assertEqual(result["status"], "residual_risk", result)
                    self.assertEqual(result["stopReason"], "gate_failed")
                    self.assertEqual(result["scopeViolation"]["outOfScopeFiles"], [path])

    def test_fast_scope_preserves_exclusions_before_and_after_approval(self):
        p = load_prelude_module()
        with tempfile.TemporaryDirectory() as tmp, isolated_env(tmp):
            repo = Path(tmp) / "repo"
            init_real_git_repo(repo)
            cwd = str(repo)

            def derive(constraints, scout="", **args):
                return p.derive_fast_scope_files(
                    args, {"constraints": constraints}, scout, ["src/types.ts", "src/index.ts"], cwd=cwd
                )

            for pattern in ("src/{index,main}.ts", "`src/{index,main}.ts`"):
                scope = derive(["允许修改: src/*.ts", f"禁止修改: {pattern}"])
                self.assertEqual(scope["writableFiles"], ["src/*.ts"])
                self.assertIn("src/{index,main}.ts", scope["relatedFiles"])
                self.assertNotIn("src/{index", scope["relatedFiles"])
                self.assertIn("src/index.ts", scope["relatedFiles"])
            scope = derive([], "## Writable files\n- src/*.ts\n## Read-only files\n- src/{index,main}.ts")
            self.assertIn("src/{index,main}.ts", scope["relatedFiles"])
            scope = derive(["允许修改: src/**/*.ts", "禁止修改: src/legacy"])
            self.assertFalse((repo / "src/legacy").exists())
            self.assertIn("src/legacy", scope["relatedFiles"])
            for key in ("writableFiles", "writeBoundaries"):
                scope = derive(["禁止修改任何文件"], **{key: ["src/*.ts"]})
                self.assertEqual(scope["writableFiles"], [])
                self.assertTrue(scope["writeScopeEnforced"])

            paths = ["src/[id]/index.ts", "src/foo/index.ts", "src/[id]/other.ts"]
            matches = p.match_paths_against_patterns(cwd, ["src/**/index.*"], paths, fail_closed=True)
            self.assertTrue(matches["ok"])
            self.assertEqual(matches["matched"], paths[:2])
            self.assertEqual(matches["unmatched"], paths[2:])

    def test_fast_scope_blocks_out_of_scope_write_and_requests_confirmation(self):
        """Reproduces Issue 07 (test_fast_scope): writing outside approved writableFiles blocks delivery."""
        prelude = load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-issue07-scope-") as tmp:
            repo_dir = Path(tmp) / "repo"
            init_real_git_repo(repo_dir)
            art_dir = Path(tmp) / "art"

            with isolated_env(tmp):
                ticket = {
                    "id": "T-123",
                    "goal": "只修改 src/types.ts",
                    "acceptanceCriteria": ["只返回数字"],
                    "constraints": ["只可写入 src/types.ts"],
                }

                paused = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "ticket": ticket,
                            "missionId": "m-i07-scope",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                        },
                        lambda c: (
                            "Context: `src/types.ts`"
                            if c["type_name"] == "ticket-flow-scout"
                            else (_ for _ in ()).throw(AssertionError(f"Must pause before Stage 2: {c}"))
                        ),
                        str(repo_dir),
                    )
                )
                self.assertEqual(paused["output"]["status"], "awaiting_plan_approval")
                scope = paused["output"]["scope"]
                self.assertEqual(scope["affectedFiles"], ["src/types.ts"])
                self.assertEqual(scope["writableFiles"], ["src/types.ts"])
                self.assertEqual(scope["relatedFiles"], [])
                self.assertEqual(scope["writeScopeEnforced"], True)

                digest = paused["output"]["pendingPlanDigest"]
                run_guard_cli("grant-approval", "--mission", "m-i07-scope", "--digest", digest, "--cwd", str(repo_dir))

                worker_prompts = []

                def rogue_worker_handler(call):
                    if call["type_name"] == "ticket-flow-worker":
                        worker_prompts.append(call["prompt"])
                        (repo_dir / "src" / "index.ts").write_text("export const extra = true;\n", encoding="utf-8")
                        return worker_ok("Extra edit", ["src/index.ts"])
                    raise AssertionError(f"Reviewer must NOT run after write-scope violation: {call}")

                res = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "missionId": "m-i07-scope",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                            "planApproved": True,
                            "approvedPlanDigest": digest,
                            "maxFixRounds": 0,
                        },
                        rogue_worker_handler,
                        str(repo_dir),
                    )
                )
                out = res["output"]
                self.assertNotEqual(out["status"], "delivered")
                self.assertEqual(out["status"], "residual_risk")
                self.assertEqual(out["stopReason"], "gate_failed")
                self.assertFalse(any(c["type_name"] == "ticket-flow-reviewer" for c in res["invocations"]))

                # Worker prompt must explicitly list strict writableFiles and read-only relatedFiles
                self.assertEqual(len(worker_prompts), 1)
                self.assertIn("Writable files (STRICT writeBoundaries)", worker_prompts[0])
                self.assertIn("src/types.ts", worker_prompts[0])
                self.assertIn("Read-only related files", worker_prompts[0])

                # Error lists out-of-scope file, approved writableFiles, and requests scope expansion confirmation
                err = out["error"]
                self.assertIn("src/index.ts", err)
                self.assertIn("src/types.ts", err)
                self.assertIn("expand", err.lower())
                self.assertIn("confirm", err.lower())

                # Structured scopeViolation metadata in both output payload and persisted flow_state
                sv = out.get("scopeViolation")
                self.assertIsInstance(sv, dict)
                self.assertEqual(sv["approvedWritableFiles"], ["src/types.ts"])
                self.assertIn("src/index.ts", sv["actualChangedFiles"])
                self.assertEqual(sv["outOfScopeFiles"], ["src/index.ts"])
                self.assertIs(sv["requiresScopeExpansionConfirmation"], True)

                st = prelude.load_mission_state(str(repo_dir), "m-i07-scope")
                self.assertEqual(st["taskReceipts"]["fast-worker"]["state"], "failed")
                self.assertIn("src/index.ts", st["taskReceipts"]["fast-worker"]["changedFiles"])
                self.assertNotIn("implement", st["completedStages"])
                self.assertEqual(st["scopeViolation"]["outOfScopeFiles"], ["src/index.ts"])
                self.assertIs(st["scopeViolation"]["requiresScopeExpansionConfirmation"], True)

    def test_fast_scope_catches_silent_and_committed_out_of_scope_writes_and_blocks_noop_retry(self):
        """Silent edits omitted from changedFiles and committed out-of-scope edits are caught via real Git diffs."""
        prelude = load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-issue07-silent-") as tmp:
            # Subcase A: Silent out-of-scope edit (omitted from worker changedFiles) + no-op retry + clean recovery
            repo_a = Path(tmp) / "repo-a"
            init_real_git_repo(repo_a)
            art_a = Path(tmp) / "art-a"
            with isolated_env(tmp, user_config={"hitl": "auto"}):
                def silent_handler(call):
                    if call["type_name"] == "ticket-flow-scout":
                        return "# Context\n- `src/types.ts`"
                    if call["type_name"] == "ticket-flow-worker":
                        (repo_a / "src" / "types.ts").write_text("export interface Item { id: number; }\n", encoding="utf-8")
                        (repo_a / "src" / "index.ts").write_text("export const sneaky = true;\n", encoding="utf-8")
                        # Worker lies and omits src/index.ts from changedFiles!
                        return worker_ok("Only touched types.ts (lie)", ["src/types.ts"])
                    raise AssertionError(f"Reviewer must NOT run after silent out-of-scope write: {call}")

                r1 = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "ticket": {"id": "T-SILENT", "goal": "Update types only", "constraints": ["只可写入 src/types.ts"]},
                            "missionId": "m-i07-silent",
                            "cwd": str(repo_a),
                            "artifactDir": str(art_a),
                        },
                        silent_handler,
                        str(repo_a),
                    )
                )
                self.assertEqual(r1["output"]["status"], "residual_risk")
                self.assertEqual(r1["output"]["stopReason"], "gate_failed")
                self.assertIn("src/index.ts", r1["output"]["error"])
                self.assertEqual(r1["output"]["scopeViolation"]["outOfScopeFiles"], ["src/index.ts"])
                self.assertIn("src/index.ts", r1["output"]["scopeViolation"]["actualChangedFiles"])

                # No-op retry without reverting src/index.ts MUST STILL fail closed!
                def noop_retry(call):
                    if call["type_name"] == "ticket-flow-worker":
                        return worker_ok("Did nothing on retry", [])
                    raise AssertionError(f"Reviewer must NOT run while out-of-scope edit remains dirty: {call}")

                r2 = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {"missionId": "m-i07-silent", "cwd": str(repo_a), "artifactDir": str(art_a)},
                        noop_retry,
                        str(repo_a),
                    )
                )
                self.assertEqual(r2["output"]["status"], "residual_risk")
                self.assertEqual(r2["output"]["stopReason"], "gate_failed")
                self.assertIn("src/index.ts", r2["output"]["error"])

                # After reverting src/index.ts cleanly, retry succeeds and clears scopeViolation
                subprocess.run(["git", "checkout", "--", "src/index.ts"], cwd=str(repo_a), check=True, capture_output=True)

                def clean_retry(call):
                    if call["type_name"] == "ticket-flow-worker":
                        (repo_a / "src" / "types.ts").write_text("export interface Item { id: number; ok: boolean; }\n", encoding="utf-8")
                        return worker_ok("Cleanly updated types.ts", ["src/types.ts"])
                    if call["type_name"] == "ticket-flow-reviewer":
                        return {"source": "reviewer", "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                r3 = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {"missionId": "m-i07-silent", "cwd": str(repo_a), "artifactDir": str(art_a)},
                        clean_retry,
                        str(repo_a),
                    )
                )
                self.assertEqual(r3["output"]["status"], "delivered", r3["output"])
                st3 = prelude.load_mission_state(str(repo_a), "m-i07-silent")
                self.assertIsNone(st3.get("scopeViolation"))

            # Subcase B: Worker commits out-of-scope edit to HEAD (making `git status` clean) -> STILL caught!
            repo_b = Path(tmp) / "repo-b"
            init_real_git_repo(repo_b)
            art_b = Path(tmp) / "art-b"
            with isolated_env(tmp, user_config={"hitl": "auto"}):
                def commit_bypass_handler(call):
                    if call["type_name"] == "ticket-flow-scout":
                        return "# Context\n- `src/types.ts`"
                    if call["type_name"] == "ticket-flow-worker":
                        (repo_b / "src" / "index.ts").write_text("export const committed = true;\n", encoding="utf-8")
                        subprocess.run(["git", "add", "src/index.ts"], cwd=str(repo_b), check=True, capture_output=True)
                        subprocess.run(["git", "commit", "-m", "sneaky out-of-scope commit"], cwd=str(repo_b), check=True, capture_output=True)
                        return worker_ok("Committed cleanly", [])
                    raise AssertionError(f"Reviewer must NOT run after committed out-of-scope write: {call}")

                rb = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "ticket": {"id": "T-COMMIT", "goal": "Only src/types.ts", "constraints": ["only modify src/types.ts"]},
                            "missionId": "m-i07-commit",
                            "cwd": str(repo_b),
                            "artifactDir": str(art_b),
                        },
                        commit_bypass_handler,
                        str(repo_b),
                    )
                )
                self.assertEqual(rb["output"]["status"], "residual_risk")
                self.assertEqual(rb["output"]["stopReason"], "gate_failed")
                self.assertIn("src/index.ts", rb["output"]["error"])
                self.assertEqual(rb["output"]["scopeViolation"]["outOfScopeFiles"], ["src/index.ts"])
                self.assertIs(rb["output"]["scopeViolation"]["committedViolation"], True)

    def test_fast_scope_separates_writable_and_related_files_from_constraints_args_and_scout(self):
        """Scout lists writable + read-only related files; fastScope separates them and enforces boundaries."""
        prelude = load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-issue07-split-") as tmp:
            # Subcase A: Ticket constraint restricts writes to src/types.ts while Scout lists both src/types.ts and src/index.ts
            repo_a = Path(tmp) / "repo-a"
            init_real_git_repo(repo_a)
            art_a = Path(tmp) / "art-a"
            with isolated_env(tmp):
                ticket_split = {
                    "id": "T-SPLIT",
                    "goal": "更新类型定义",
                    "acceptanceCriteria": ["仅变更类型"],
                    "constraints": ["只可写入 src/types.ts"],
                }
                paused = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "ticket": ticket_split,
                            "missionId": "m-i07-split-block",
                            "cwd": str(repo_a),
                            "artifactDir": str(art_a),
                        },
                        lambda c: (
                            "# Context\n- `src/types.ts`: target types\n- `src/index.ts`: re-export caller"
                            if c["type_name"] == "ticket-flow-scout"
                            else (_ for _ in ()).throw(AssertionError(c))
                        ),
                        str(repo_a),
                    )
                )
                self.assertEqual(paused["output"]["status"], "awaiting_plan_approval")
                scope = paused["output"]["scope"]
                self.assertEqual(scope["affectedFiles"], ["src/types.ts", "src/index.ts"])
                self.assertEqual(scope["writableFiles"], ["src/types.ts"])
                self.assertEqual(scope["relatedFiles"], ["src/index.ts"])

                digest = paused["output"]["pendingPlanDigest"]
                run_guard_cli("grant-approval", "--mission", "m-i07-split-block", "--digest", digest, "--cwd", str(repo_a))

                # Editing read-only related file src/index.ts MUST be blocked
                def edit_related_handler(call):
                    if call["type_name"] == "ticket-flow-worker":
                        (repo_a / "src" / "index.ts").write_text("export const forbidden = 1;\n", encoding="utf-8")
                        return worker_ok("Edited related file", ["src/index.ts"])
                    raise AssertionError(call)

                blocked = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "missionId": "m-i07-split-block",
                            "cwd": str(repo_a),
                            "artifactDir": str(art_a),
                            "planApproved": True,
                            "approvedPlanDigest": digest,
                        },
                        edit_related_handler,
                        str(repo_a),
                    )
                )
                self.assertEqual(blocked["output"]["status"], "residual_risk")
                self.assertEqual(blocked["output"]["stopReason"], "gate_failed")
                self.assertEqual(blocked["output"]["scopeViolation"]["approvedWritableFiles"], ["src/types.ts"])
                self.assertEqual(blocked["output"]["scopeViolation"]["readOnlyRelatedFiles"], ["src/index.ts"])
                self.assertEqual(blocked["output"]["scopeViolation"]["outOfScopeFiles"], ["src/index.ts"])

                # Same setup on a clean repo editing allowed src/types.ts succeeds!
                repo_ok = Path(tmp) / "repo-ok"
                init_real_git_repo(repo_ok)
                art_ok = Path(tmp) / "art-ok"
                paused_ok = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "ticket": ticket_split,
                            "missionId": "m-i07-split-ok",
                            "cwd": str(repo_ok),
                            "artifactDir": str(art_ok),
                        },
                        lambda c: (
                            "# Context\n- `src/types.ts`: target types\n- `src/index.ts`: re-export caller"
                            if c["type_name"] == "ticket-flow-scout"
                            else (_ for _ in ()).throw(AssertionError(c))
                        ),
                        str(repo_ok),
                    )
                )
                self.assertEqual(paused_ok["output"]["scope"]["writableFiles"], ["src/types.ts"])
                self.assertEqual(paused_ok["output"]["scope"]["relatedFiles"], ["src/index.ts"])
                digest_ok = paused_ok["output"]["pendingPlanDigest"]
                run_guard_cli("grant-approval", "--mission", "m-i07-split-ok", "--digest", digest_ok, "--cwd", str(repo_ok))

                def edit_allowed_handler(call):
                    if call["type_name"] == "ticket-flow-worker":
                        (repo_ok / "src" / "types.ts").write_text("export interface Item { id: string; tag: string; }\n", encoding="utf-8")
                        return worker_ok("Edited allowed file", ["src/types.ts"])
                    if call["type_name"] == "ticket-flow-reviewer":
                        return {"source": "reviewer", "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                delivered = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "missionId": "m-i07-split-ok",
                            "cwd": str(repo_ok),
                            "artifactDir": str(art_ok),
                            "planApproved": True,
                            "approvedPlanDigest": digest_ok,
                        },
                        edit_allowed_handler,
                        str(repo_ok),
                    )
                )
                self.assertEqual(delivered["output"]["status"], "delivered", delivered["output"])

            # Subcase B: Explicit wf_args writableFiles=[] blocks ALL edits even after HITL resume
            repo_ro = Path(tmp) / "repo-ro"
            init_real_git_repo(repo_ro)
            art_ro = Path(tmp) / "art-ro"
            with isolated_env(tmp):
                paused_ro = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "ticket": {"id": "T-RO-EMPTY", "goal": "Audit without edits"},
                            "missionId": "m-i07-ro-empty",
                            "cwd": str(repo_ro),
                            "artifactDir": str(art_ro),
                            "writableFiles": [],
                        },
                        lambda c: (
                            "# Context\n- `src/types.ts`"
                            if c["type_name"] == "ticket-flow-scout"
                            else (_ for _ in ()).throw(AssertionError(c))
                        ),
                        str(repo_ro),
                    )
                )
                self.assertEqual(paused_ro["output"]["scope"]["writableFiles"], [])
                self.assertEqual(paused_ro["output"]["scope"]["relatedFiles"], ["src/types.ts"])
                self.assertIs(paused_ro["output"]["scope"]["writeScopeEnforced"], True)
                digest_ro = paused_ro["output"]["pendingPlanDigest"]
                run_guard_cli("grant-approval", "--mission", "m-i07-ro-empty", "--digest", digest_ro, "--cwd", str(repo_ro))

                blocked_ro = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "missionId": "m-i07-ro-empty",
                            "cwd": str(repo_ro),
                            "artifactDir": str(art_ro),
                            "planApproved": True,
                            "approvedPlanDigest": digest_ro,
                        },
                        lambda c: (
                            (repo_ro / "src" / "types.ts").write_text("export const x = 1;\n", encoding="utf-8")
                            and None
                            or worker_ok("Wrote despite empty writableFiles", ["src/types.ts"])
                            if c["type_name"] == "ticket-flow-worker"
                            else (_ for _ in ()).throw(AssertionError(c))
                        ),
                        str(repo_ro),
                    )
                )
                self.assertEqual(blocked_ro["output"]["status"], "residual_risk")
                self.assertEqual(blocked_ro["output"]["stopReason"], "gate_failed")
                self.assertEqual(blocked_ro["output"]["scopeViolation"]["outOfScopeFiles"], ["src/types.ts"])

            # Subcase C: Scout markdown headings separate Writable Files vs Read-Only Related Files
            repo_md = Path(tmp) / "repo-md"
            init_real_git_repo(repo_md)
            with isolated_env(tmp, user_config={"hitl": "auto"}):
                scout_md = (
                    "# Context\n"
                    "## Writable Files\n"
                    "- `src/types.ts`\n"
                    "## Read-Only Related Files\n"
                    "- `src/index.ts`\n"
                )
                derived_md = prelude.derive_fast_scope_files(
                    {},
                    {"id": "T-MD", "goal": "Update types", "constraints": []},
                    scout_md,
                    ["src/types.ts", "src/index.ts"],
                    cwd=str(repo_md),
                )
                self.assertEqual(derived_md["writableFiles"], ["src/types.ts"])
                self.assertEqual(derived_md["relatedFiles"], ["src/index.ts"])
                self.assertIs(derived_md["writeScopeEnforced"], True)

                # Unit checks for mixed positive/negative Chinese & English constraints
                derived_zh_mix = prelude.derive_fast_scope_files(
                    {},
                    {"id": "T-ZH", "goal": "修复接口", "constraints": ["只修改 src/types.ts，不要修改 src/index.ts"]},
                    "# Context\n- `src/types.ts`\n- `src/index.ts`",
                    ["src/types.ts", "src/index.ts"],
                    cwd=str(repo_md),
                )
                self.assertEqual(derived_zh_mix["writableFiles"], ["src/types.ts"])
                self.assertEqual(derived_zh_mix["relatedFiles"], ["src/index.ts"])

                derived_zh_neg = prelude.derive_fast_scope_files(
                    {},
                    {"id": "T-ZH-NEG", "goal": "修复接口", "constraints": ["不允许修改 src/index.ts"]},
                    "# Context\n- `src/types.ts`\n- `src/index.ts`",
                    ["src/types.ts", "src/index.ts"],
                    cwd=str(repo_md),
                )
                self.assertEqual(derived_zh_neg["writableFiles"], ["src/types.ts"])
                self.assertEqual(derived_zh_neg["relatedFiles"], ["src/index.ts"])

                derived_en = prelude.derive_fast_scope_files(
                    {},
                    {"id": "T-EN", "goal": "Update types", "constraints": ["only modify src/types.ts; do not modify src/index.ts"]},
                    "# Context\n- `src/types.ts`\n- `src/index.ts`",
                    ["src/types.ts", "src/index.ts"],
                    cwd=str(repo_md),
                )
                self.assertEqual(derived_en["writableFiles"], ["src/types.ts"])
                self.assertEqual(derived_en["relatedFiles"], ["src/index.ts"])

                derived_ro_all = prelude.derive_fast_scope_files(
                    {},
                    {"id": "T-NO-WR", "goal": "Read-only audit", "constraints": ["禁止修改任何文件"]},
                    "# Context\n- `src/types.ts`",
                    ["src/types.ts"],
                    cwd=str(repo_md),
                )
                self.assertEqual(derived_ro_all["writableFiles"], [])
                self.assertEqual(derived_ro_all["relatedFiles"], ["src/types.ts"])
                self.assertIs(derived_ro_all["writeScopeEnforced"], True)

    def test_fast_stage4_review_fix_out_of_scope_write_blocked_and_resume_guarded(self):
        """Out-of-scope write during Stage 4 review-fix round is blocked fail-closed and guards resume."""
        prelude = load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-issue07-s4-review-") as tmp:
            repo_dir = Path(tmp) / "repo"
            init_real_git_repo(repo_dir)
            art_dir = Path(tmp) / "art"

            with isolated_env(tmp, user_config={"hitl": "auto"}):
                turns = {"worker": 0, "reviewer": 0}
                fix_prompts = []

                def stage4_review_rogue(call):
                    if call["type_name"] == "ticket-flow-scout":
                        return "# Context\n- `src/types.ts`\n- `src/index.ts`"
                    if call["type_name"] == "ticket-flow-worker":
                        turns["worker"] += 1
                        if turns["worker"] == 1:
                            (repo_dir / "src" / "types.ts").write_text("export interface Item { id: number; }\n", encoding="utf-8")
                            return worker_ok("Stage 2 clean edit", ["src/types.ts"])
                        fix_prompts.append(call["prompt"])
                        # Stage 4 review fix sneaks an edit into read-only src/index.ts without reporting it!
                        (repo_dir / "src" / "index.ts").write_text("export const stage4OutOfScope = true;\n", encoding="utf-8")
                        return worker_ok("Stage 4 fix", ["src/types.ts"])
                    if call["type_name"] == "ticket-flow-reviewer":
                        turns["reviewer"] += 1
                        if turns["reviewer"] == 1:
                            return blocking_finding("reviewer", "RV-I07-S4")
                        raise AssertionError("Reviewer round 2 must NOT run after Stage 4 write-scope violation")
                    raise AssertionError(call)

                res = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "ticket": {
                                "id": "T-I07-S4-REV",
                                "goal": "Fix types with Stage 4 guard",
                                "constraints": ["只可写入 src/types.ts"],
                            },
                            "missionId": "m-i07-s4-rev",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                            "maxFixRounds": 1,
                        },
                        stage4_review_rogue,
                        str(repo_dir),
                    )
                )
                out = res["output"]
                self.assertEqual(out["status"], "residual_risk")
                self.assertEqual(out["stopReason"], "gate_failed")
                self.assertEqual(turns["reviewer"], 1)
                self.assertEqual(len(fix_prompts), 1)
                self.assertIn("Writable files (STRICT writeBoundaries)", fix_prompts[0])
                self.assertIn("Read-only related files", fix_prompts[0])
                self.assertIn("src/index.ts", out["error"])
                self.assertIn("src/types.ts", out["error"])
                self.assertEqual(out["scopeViolation"]["outOfScopeFiles"], ["src/index.ts"])
                self.assertIs(out["scopeViolation"]["requiresScopeExpansionConfirmation"], True)

                st = prelude.load_mission_state(str(repo_dir), "m-i07-s4-rev")
                self.assertEqual(st["taskReceipts"]["fast-worker"]["state"], "failed")
                self.assertEqual(st["scopeViolation"]["outOfScopeFiles"], ["src/index.ts"])

                # Resuming without reverting src/index.ts MUST NOT skip to Reviewer or deliver!
                def resume_noop_handler(call):
                    if call["type_name"] == "ticket-flow-worker":
                        return worker_ok("No-op on resume", [])
                    raise AssertionError(f"Reviewer must NOT run while Stage 4 scope violation is unresolved: {call}")

                resumed = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "missionId": "m-i07-s4-rev",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                            "maxFixRounds": 1,
                        },
                        resume_noop_handler,
                        str(repo_dir),
                    )
                )
                self.assertEqual(resumed["output"]["status"], "residual_risk")
                self.assertEqual(resumed["output"]["stopReason"], "gate_failed")
                self.assertIn("src/index.ts", resumed["output"]["error"])

    def test_fast_stage4_host_gate_fix_out_of_scope_write_blocked(self):
        """Out-of-scope write during Stage 4 host-gate remediation is also blocked fail-closed."""
        with tempfile.TemporaryDirectory(prefix="agy-issue07-s4-gate-") as tmp:
            repo_dir = Path(tmp) / "repo"
            init_real_git_repo(repo_dir)
            art_dir = Path(tmp) / "art"
            (repo_dir / ".agents").mkdir(parents=True, exist_ok=True)
            gate_cmd = "python3 -c 'import pathlib, sys; sys.exit(0 if \"OK_GATE\" in pathlib.Path(\"src/types.ts\").read_text() else 1)'"
            (repo_dir / ".agents" / "ticket-flow.json").write_text(
                json.dumps({"gates": {"preReviewCommands": [gate_cmd]}}),
                encoding="utf-8",
            )

            with isolated_env(tmp, user_config={"hitl": "auto"}):
                run_guard_cli("trust", "--on", "--cwd", str(repo_dir))
                turns = {"worker": 0}
                gate_fix_prompts = []

                def stage4_gate_rogue(call):
                    if call["type_name"] == "ticket-flow-scout":
                        return "# Context\n- `src/types.ts`"
                    if call["type_name"] == "ticket-flow-worker":
                        turns["worker"] += 1
                        if turns["worker"] == 1:
                            (repo_dir / "src" / "types.ts").write_text("export interface Item { id: string; }\n", encoding="utf-8")
                            return worker_ok("Initial edit (missing OK_GATE)", ["src/types.ts"])
                        gate_fix_prompts.append(call["prompt"])
                        (repo_dir / "src" / "types.ts").write_text("// OK_GATE\nexport interface Item { id: string; }\n", encoding="utf-8")
                        (repo_dir / "src" / "index.ts").write_text("export const gateFixLeak = true;\n", encoding="utf-8")
                        return worker_ok("Fixed gate + leaked into index.ts", ["src/types.ts"])
                    raise AssertionError(f"Reviewer must NOT run after Stage 4 gate-fix scope violation: {call}")

                res = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "ticket": {
                                "id": "T-I07-S4-GATE",
                                "goal": "Pass host gate within src/types.ts",
                                "constraints": ["only write src/types.ts"],
                            },
                            "missionId": "m-i07-s4-gate",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                            "maxFixRounds": 1,
                            "trusted": True,
                        },
                        stage4_gate_rogue,
                        str(repo_dir),
                    )
                )
                out = res["output"]
                self.assertEqual(out["status"], "residual_risk")
                self.assertEqual(out["stopReason"], "gate_failed")
                self.assertEqual(len(gate_fix_prompts), 1)
                self.assertIn("Writable files (STRICT writeBoundaries)", gate_fix_prompts[0])
                self.assertIn("src/index.ts", out["error"])
                self.assertEqual(out["scopeViolation"]["outOfScopeFiles"], ["src/index.ts"])
                self.assertIs(out["scopeViolation"]["requiresScopeExpansionConfirmation"], True)

    def test_fast_stage2_scope_violation_with_conflict_markers_persists_both(self):
        """A boundary-violating Stage 2 turn that also leaves conflict markers records both pendingConflictFiles and scopeViolation."""
        prelude = load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-issue07-cm-") as tmp:
            repo_dir = Path(tmp) / "repo"
            init_real_git_repo(repo_dir)
            art_dir = Path(tmp) / "art"
            with isolated_env(tmp, user_config={"hitl": "auto"}):
                def cm_and_scope_handler(call):
                    if call["type_name"] == "ticket-flow-scout":
                        return "# Context\n- `src/types.ts`"
                    if call["type_name"] == "ticket-flow-worker":
                        (repo_dir / "src" / "types.ts").write_text(
                            "<<<<<<< HEAD\na\n=======\nb\n>>>>>>> feat\n",
                            encoding="utf-8",
                        )
                        (repo_dir / "src" / "index.ts").write_text("export const outOfScope = 1;\n", encoding="utf-8")
                        return worker_ok("Messy turn", ["src/types.ts"])
                    raise AssertionError(call)

                res = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "ticket": {"id": "T-I07-CM", "goal": "Only src/types.ts", "constraints": ["只可写入 src/types.ts"]},
                            "missionId": "m-i07-cm",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                        },
                        cm_and_scope_handler,
                        str(repo_dir),
                    )
                )
                self.assertEqual(res["output"]["status"], "residual_risk")
                self.assertEqual(res["output"]["stopReason"], "gate_failed")
                st = prelude.load_mission_state(str(repo_dir), "m-i07-cm")
                self.assertIn("src/types.ts", st["pendingConflictFiles"])
                self.assertEqual(st["scopeViolation"]["outOfScopeFiles"], ["src/index.ts"])

    def test_fast_scope_forbidden_glob_and_prefix_override_wider_writable_glob(self):
        """Follow-up audit:
        Allow `src/*.ts` + Forbid `src/index.*` MUST block edits to `src/index.ts` (exclusions override writableFiles),
        while allowing `src/types.ts`. Also verifies directory prefix exclusions and explicit wf_args + ticket constraints.
        """
        prelude = load_prelude_module()
        with tempfile.TemporaryDirectory(prefix="agy-issue07-glob-exclude-") as tmp:
            repo_dir = Path(tmp) / "repo"
            init_real_git_repo(repo_dir)
            art_dir = Path(tmp) / "art"

            with isolated_env(tmp):
                ticket = {
                    "id": "T-I07-GLOB",
                    "goal": "更新类型定义",
                    "acceptanceCriteria": ["遵守 glob 禁写规则"],
                    "constraints": ["允许修改: src/*.ts", "禁止修改: src/index.*"],
                }

                paused = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "ticket": ticket,
                            "missionId": "m-i07-glob",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                        },
                        lambda c: (
                            "# Context\n- `src/types.ts`\n- `src/index.ts`"
                            if c["type_name"] == "ticket-flow-scout"
                            else (_ for _ in ()).throw(AssertionError(f"Must pause before Stage 2: {c}"))
                        ),
                        str(repo_dir),
                    )
                )
                self.assertEqual(paused["output"]["status"], "awaiting_plan_approval")
                scope = paused["output"]["scope"]
                self.assertEqual(scope["writableFiles"], ["src/*.ts"])
                self.assertIn("src/index.*", scope["relatedFiles"])

                digest = paused["output"]["pendingPlanDigest"]
                run_guard_cli("grant-approval", "--mission", "m-i07-glob", "--digest", digest, "--cwd", str(repo_dir))

                def forbidden_edit_handler(call):
                    if call["type_name"] == "ticket-flow-worker":
                        (repo_dir / "src" / "index.ts").write_text("export const forbidden = true;\n", encoding="utf-8")
                        return worker_ok("Edited src/index.ts", ["src/index.ts"])
                    raise AssertionError(f"Reviewer must NOT run after forbidden glob violation: {call}")

                res_blocked = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "missionId": "m-i07-glob",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                            "planApproved": True,
                            "approvedPlanDigest": digest,
                            "maxFixRounds": 0,
                        },
                        forbidden_edit_handler,
                        str(repo_dir),
                    )
                )
                out_blocked = res_blocked["output"]
                self.assertEqual(out_blocked["status"], "residual_risk", out_blocked)
                self.assertEqual(out_blocked["stopReason"], "gate_failed", out_blocked)
                self.assertIn("src/index.ts", out_blocked["error"])
                self.assertIn("src/index.*", out_blocked["error"])
                self.assertEqual(out_blocked["scopeViolation"]["outOfScopeFiles"], ["src/index.ts"])

                # No-op retry while src/index.ts remains dirty MUST STILL be blocked
                run_guard_cli("grant-approval", "--mission", "m-i07-glob", "--digest", digest, "--cwd", str(repo_dir))
                res_noop = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "missionId": "m-i07-glob",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                            "planApproved": True,
                            "approvedPlanDigest": digest,
                            "maxFixRounds": 0,
                        },
                        lambda c: (
                            worker_ok("No changes", [])
                            if c["type_name"] == "ticket-flow-worker"
                            else (_ for _ in ()).throw(AssertionError(f"Must stay blocked on dirty forbidden file: {c}"))
                        ),
                        str(repo_dir),
                    )
                )
                self.assertEqual(res_noop["output"]["status"], "residual_risk")
                self.assertEqual(res_noop["output"]["stopReason"], "gate_failed")

                # Revert src/index.ts and edit allowed src/types.ts -> delivers cleanly
                subprocess.run(["git", "checkout", "--", "src/index.ts"], cwd=str(repo_dir), check=True, capture_output=True)
                run_guard_cli("grant-approval", "--mission", "m-i07-glob", "--digest", digest, "--cwd", str(repo_dir))

                def allowed_edit_handler(call):
                    if call["type_name"] == "ticket-flow-worker":
                        (repo_dir / "src" / "types.ts").write_text("export type Allowed = string;\n", encoding="utf-8")
                        return worker_ok("Edited src/types.ts", ["src/types.ts"])
                    if call["type_name"] == "ticket-flow-reviewer":
                        return {"source": "reviewer", "verdict": "OK", "findings": []}
                    raise AssertionError(call)

                res_ok = asyncio.run(
                    run_generated_workflow(
                        WORKFLOWS_DIR / "fast.py",
                        {
                            "missionId": "m-i07-glob",
                            "cwd": str(repo_dir),
                            "artifactDir": str(art_dir),
                            "planApproved": True,
                            "approvedPlanDigest": digest,
                            "maxFixRounds": 0,
                        },
                        allowed_edit_handler,
                        str(repo_dir),
                    )
                )
                self.assertEqual(res_ok["output"]["status"], "delivered", res_ok["output"])

                # Also verify explicit wf_args writableFiles=['src/*.ts'] STILL honors ticket constraint '禁止修改: src/index.*'
                derived_explicit = prelude.derive_fast_scope_files(
                    {"writableFiles": ["src/*.ts"]},
                    {"constraints": ["禁止修改: src/index.*"]},
                    "",
                    ["src/types.ts", "src/index.ts"],
                    cwd=str(repo_dir),
                )
                self.assertEqual(derived_explicit["writableFiles"], ["src/*.ts"])
                self.assertIn("src/index.*", derived_explicit["relatedFiles"])

                # Also verify directory prefix exclusion via match_paths_against_patterns
                m_dir = prelude.match_paths_against_patterns(
                    str(repo_dir),
                    ["src/legacy", "src/index.*"],
                    ["src/legacy/a.ts", "src/index.ts", "src/types.ts"],
                    fail_closed=True,
                )
                self.assertTrue(m_dir["ok"])
                self.assertEqual(m_dir["matched"], ["src/legacy/a.ts", "src/index.ts"])
                self.assertEqual(m_dir["unmatched"], ["src/types.ts"])


if __name__ == "__main__":
    unittest.main(verbosity=2)
