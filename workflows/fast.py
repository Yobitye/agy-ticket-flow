# AUTO-GENERATED FILE — DO NOT EDIT DIRECTLY.
# Source: workflows/_prelude.py + workflows/templates/fast.py
# Rebuild: node ./scripts/build-workflows.mjs
# Shared prelude for agy-ticket-flow Antigravity run_workflow Python scripts.
# Assembled into standalone workflows/{fast,standard,strict}.py via scripts/build-workflows.mjs
# because Antigravity run_workflow executes standalone scripts without local module imports.
# Deterministic policy, config, plan validation, skill matching/rendering, boundary checks,
# and finding arbitration delegate to the single-source Node core via scripts/ticket-flow-cli.mjs.

import asyncio
import copy
import hashlib
import json
import os
import posixpath
import re
import secrets
import shlex
import shutil
import subprocess
import time
from collections import Counter
from datetime import datetime, timezone
from pathlib import Path

HITL_RANK = {"auto": 0, "semi-auto": 1, "strict": 2}
VALID_HITL_MODES = {"auto", "semi-auto", "strict"}
APPROVAL_MODE_RANK = {"force_ask": 0, "cli-token": 1}
VALID_APPROVAL_MODES = {"force_ask", "cli-token"}
VALID_SIZINGS = {"S", "M", "L"}
VALID_REDTEAM_MODES = {"static", "static-plus-repro"}
VALID_AGY_MODELS = {"inherit", "flash_lite", "flash", "pro"}
WRITER_SLOTS = {"worker", "integrator"}
VALID_PRESETS = {"fast", "standard", "strict"}

SAFE_MISSION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
HEX_DIGEST_RE = re.compile(r"^[0-9a-f]{1,128}$", re.IGNORECASE)
SHELL_META_RE = re.compile(r"(?:;|\|\||\||`|\$\(|>|<|\n|\r|\x00)")
FALLBACK_UNSUPPORTED_SHELL_BUILTINS = {
    "cd",
    "pushd",
    "popd",
    "export",
    "unset",
    "source",
    ".",
    "eval",
    "exec",
    "alias",
}
HUNK_HEADER_RE = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
NONE_ESCALATION_RE = re.compile(
    r"^(?:none|n/?a|nil|null|no|no escalations?|none assigned|-)\.?$",
    re.IGNORECASE,
)
VALID_VERIFICATION_CHECK_STATUSES = {"passed", "failed", "unverified", "skipped"}
VERIFICATION_EXIT_CODE_RE = re.compile(
    r"(?:"
    r"\b(?:exit[\s_-]*(?:code|status)|return[\s_-]*code|returncode)\s*(?:[:：=]|is|was|of)?\s*(-?\d+)\b"
    r"|\bexited\s+with\s+(?:(?:exit\s+)?(?:code|status)\s+)?(-?\d+)\b"
    r"|\b(?:exit|exited)\s*\(\s*(-?\d+)\s*\)"
    r"|\b(?:exit|exited)\s*(?:[:：=])?\s*(-?\d+)\b(?!\s*(?:ms|sec|secs|min|mins|hr|hrs|%))"
    r"|\brc\s*[:：=]\s*(-?\d+)\b"
    r"|(?:退出状态码|退出状态|退出码|返回码|(?:进程)?退出)\s*(?:[:：=为是])?\s*(-?\d+)"
    r")",
    re.IGNORECASE,
)
VERIFICATION_PARTIAL_EXEC_RE = re.compile(
    r"(?:"
    r"\b(?:only\s+(?:ran|executed|tested|checked|verified)|(?:ran|executed|tested)\s+only)\b"
    r"|\b(?:skipped|did\s+not\s+run|didn't\s+run|omitted)\s+(?:the\s+)?(?:rest|other|remaining|second|next)\b"
    r"|(?:只|仅)(?:执行|运行|跑|测试|验证)了"
    r"|(?:其余|剩下|剩余|第二条|后续)(?:命令|测试|检查)?(?:未执行|未运行|未跑|跳过)"
    r")",
    re.IGNORECASE,
)
VERIFICATION_NEGATED_NONZERO_RE = re.compile(
    r"(?:"
    r"\b(?:no|zero|without(?:\s+any)?|not|never)\s+non-?zero\s+(?:exit\s+(?:code|status)|return\s*code)\b"
    r"|(?:无|没有|未出现|非)\s*非(?:零|0)\s*(?:退出码|返回码)"
    r")",
    re.IGNORECASE,
)
VERIFICATION_NONZERO_EXIT_TEXT_RE = re.compile(
    r"(?:"
    r"\bnon-?zero\s+(?:exit\s+(?:code|status)|return\s*code)\b"
    r"|非(?:零|0)\s*(?:退出码|返回码)"
    r")",
    re.IGNORECASE,
)
VERIFICATION_BENIGN_ZERO_RE = re.compile(
    r"(?:"
    r"\b(?:0|zero|no|none|nothing|neither|without(?:\s+any)?)\s+"
    r"(?:(?:unit|integration|e2e|regression|smoke|required|verify|verification|host|gate|lint|typecheck|build|spec|suite|test|tests|check|checks|assertion|assertions|case|cases|command|commands)\s+){0,2}"
    r"(?:failed|failing|failures?|errors?)\b"
    r"|\b(?:failed|failing|failures?|errors?)\s*[:=]\s*0\b(?!\d)"
    r"|\b(?:not|never)\s+failed\b"
    r"|\bfix(?:ed|es|ing)?\s+\d+\s+(?:failures?|errors?)\b"
    r"|(?<!\d)(?:0|零)\s*(?:个|项|条|例)?\s*(?:失败|报错|错误|未通过|不通过)"
    r"|(?:无|没有|未出现|未发生)\s*(?:任何)?\s*(?:验证|测试|断言|校验|检查|构建|编译|运行|执行|命令|门禁)?\s*(?:失败|报错|错误|未通过|不通过)"
    r"|(?:失败|报错|错误|未通过)\s*(?:数)?\s*[:：=]\s*0(?!\d)"
    r")",
    re.IGNORECASE,
)
VERIFICATION_FAILURE_EN_RE = re.compile(
    r"(?:"
    r"\bassertion\s+failed\b"
    r"|\bassertionerror\b"
    r"|\b(?:test|tests|suite|spec|specs|check|checks|verification|verify|command|cmd|build|compile|compilation|lint|linter|typecheck|type-check|gate|gates|pytest|unittest|jest|vitest|mocha)\s+(?:has\s+|have\s+)?failed\b"
    r"|\b(?:test|tests|check|checks|verification|build|lint|typecheck|assertion)\s+errors?\b"
    r"|\bfailed\s+to\s+(?:pass|run|execute|compile|build|verify|validate|apply|connect|start)\b"
    r"|\b[1-9]\d*\s+(?:(?:unit|integration|e2e|regression|test|tests|check|checks|assertion|assertions|case|cases)\s+)?(?:failed|failing|failures?|errors?)\b"
    r"|\b(?:failed|failing|failures?|errors?)\s*[:=]\s*[1-9]\d*\b"
    r"|(?<![A-Za-z0-9_-])(?:tests?|checks?|verification|status|result)(?:\s*[:=]\s*|\s+-\s+)fail(?:ed)?(?![A-Za-z0-9_-])"
    r"|(?<![A-Za-z0-9_-])failed(?![A-Za-z0-9_-])"
    r"|^\s*fail\s*[.!]?\s*$"
    r")",
    re.IGNORECASE,
)
VERIFICATION_FAILURE_CASE_SENSITIVE_RE = re.compile(
    r"(?:^\s*FAIL(?:\s|:|$)|(?:^|[\s(\[,;])FAIL(?:\s*[:)\],;]|\s+\[|\s*$)|(?<![A-Za-z0-9_-])FAILED(?![A-Za-z0-9_-]))",
    re.MULTILINE,
)
VERIFICATION_FAILURE_ZH_RE = re.compile(
    r"(?:"
    r"(?:验证|测试|断言|校验|检查|构建|编译|运行|执行|命令|门禁|用例|单测|回归)\s*失败"
    r"|(?:验证|测试|断言|校验|检查|门禁|用例|单测|回归)?\s*(?:未通过|不通过)"
    r"|断言错误|测试报错|验证报错|校验报错"
    r"|[1-9]\d*\s*(?:项|条|个|例)?\s*(?:失败|未通过|报错)"
    r"|失败\s*(?:数)?\s*[:：=]\s*[1-9]\d*"
    r"|^\s*失败\s*[。.!！]?\s*$"
    r")"
)
VERIFICATION_UNVERIFIED_EXACT_RE = re.compile(
    r"^(?:"
    r"none|n/?a|nil|null|-+|--+|tbd|todo|unknown|pending"
    r"|skip(?:ped)?|unverified|not\s+(?:verified|run|executed|tested|checked|performed)"
    r"|(?:did\s+not|didn't)\s+(?:run|execute|verify|test)"
    r"|no\s+(?:tests?|checks?|verification|commands?)\s+(?:run|executed|performed)"
    r"|no\s+verification"
    r"|(?:unable|could\s+not|couldn't|cannot)\s+(?:to\s+)?(?:run|execute|verify)"
    r"|无|暂无|未执行|未运行|未验证|未测试|未检查|未校验|跳过|已跳过|略过|无法运行|无法执行|待验证|待确认"
    r")[\s.。!！]*$",
    re.IGNORECASE,
)
VERIFICATION_BENIGN_SKIPPED_RE = re.compile(
    r"(?:"
    r"\b(?:0|zero|no)\s+(?:tests?\s+|checks?\s+)?skipped\b"
    r"|\bskipped\s*[:=]\s*0\b(?!\d)"
    r"|(?<!\d)(?:0|零|无)\s*(?:个|项|条)?\s*跳过"
    r")",
    re.IGNORECASE,
)
VERIFICATION_UNVERIFIED_PHRASE_RE = re.compile(
    r"(?:"
    r"\b(?:verification|verify|checks?|tests?|commands?)\s+(?:was\s+|were\s+|is\s+|are\s+)?(?:skipped|unverified|not\s+(?:run|executed|verified|performed))\b"
    r"|\bskipped\s+(?:verification|verify|checks?|tests?|commands?)\b"
    r"|\b(?:did\s+not|didn't|unable\s+to|could\s+not|couldn't|cannot)\s+(?:run|execute|verify)\b"
    r"|\b(?:pending|unverified|not\s+(?:yet\s+)?(?:run|executed|verified|tested|checked|performed|passed))\b"
    r"|(?:未|待|尚未|无法)(?:执行|运行|验证|测试|检查|校验|跑)"
    r"|(?:^|[:：]\s*)(?:skip(?:ped)?\b|已?跳过)"
    r"|(?:验证|检查|校验|测试|命令)\s*(?:被)?\s*(?:跳过|未执行|未运行|未验证|无法运行|无法执行)"
    r"|(?:跳过|未执行|未运行|未验证|无法运行|无法执行)\s*(?:了)?\s*(?:验证|检查|校验|测试|命令)"
    r")",
    re.IGNORECASE,
)
UNMERGED_GIT_CODES = {"UU", "AA", "DD", "AU", "UA", "DU", "UD"}
CONFLICT_START_RE = re.compile(r"^<{7}(?:\s|$)")
CONFLICT_BASE_RE = re.compile(r"^\|{7}(?:\s|$)")
CONFLICT_MID_RE = re.compile(r"^={7}\s*$")
CONFLICT_END_RE = re.compile(r"^>{7}(?:\s|$)")
URL_RE = re.compile(r"https?://\S+", re.IGNORECASE)
BACKTICK_TOKEN_RE = re.compile(r"`([^`\r\n]{1,300})`")
BARE_PATH_RE = re.compile(
    r"(?<![A-Za-z0-9_./:@\\-])"
    r"((?:\./)?[A-Za-z0-9_.\[\]-]+(?:/[A-Za-z0-9_.\[\]-]+)+(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)?"
    r"|[A-Za-z0-9_\[\]-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|sql|json|yaml|yml|toml|md|sh|css|scss|html|xml|proto|graphql|tf)\b(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)?"
    r"|\b(?:Makefile|Dockerfile|Jenkinsfile|Procfile|CODEOWNERS|Gemfile|Rakefile|Brewfile)\b)"
)
KNOWN_EXTENSIONLESS_FILES = {
    "Makefile",
    "Dockerfile",
    "Jenkinsfile",
    "Procfile",
    "LICENSE",
    "CODEOWNERS",
    "Gemfile",
    "Rakefile",
    "Brewfile",
}
FILE_EXT_RE = re.compile(r"\.[A-Za-z][A-Za-z0-9]{0,9}$")
LINE_SUFFIX_RE = re.compile(r"(?::\d+(?:-\d+)?|#l\d+(?:-l?\d+)?)$", re.IGNORECASE)
MAX_UNTRACKED_DIFF_BYTES = 256 * 1024
MAX_CONFLICT_SCAN_BYTES = 2 * 1024 * 1024

MISSION_STAGE_ORDER = [
    "intake",
    "scout",
    "plan",
    "plan_redteam",
    "implement",
    "integrate",
    "gate",
    "review_redteam",
    "arbiter",
    "fix",
    "deliver",
]
VALID_MISSION_STAGES = set(MISSION_STAGE_ORDER) | {"blocked"}

PLAN_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": [
        "ticketId",
        "sizing",
        "needPlanRedteam",
        "sharedContractFiles",
        "tasks",
        "reviewPlan",
    ],
    "properties": {
        "ticketId": {"type": "string", "minLength": 1},
        "sizing": {"type": "string", "enum": ["S", "M", "L"]},
        "needPlanRedteam": {"type": "boolean"},
        "sharedContractFiles": {"type": "array", "items": {"type": "string", "minLength": 1}},
        "tasks": {
            "type": "array",
            "minItems": 1,
            "maxItems": 32,
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": [
                    "key",
                    "title",
                    "agentSlot",
                    "dependsOn",
                    "worktree",
                    "writeBoundaries",
                    "readHints",
                    "skills",
                    "verifyCommands",
                    "expectedOutput",
                ],
                "properties": {
                    "key": {"type": "string", "pattern": r"^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$"},
                    "title": {"type": "string", "minLength": 1},
                    "agentSlot": {
                        "type": "string",
                        "enum": ["scout", "planner", "worker", "integrator", "reviewer", "redteam"],
                    },
                    "dependsOn": {"type": "array", "items": {"type": "string", "minLength": 1}},
                    "worktree": {"type": "boolean"},
                    "writeBoundaries": {"type": "array", "items": {"type": "string", "minLength": 1}},
                    "readHints": {"type": "array", "items": {"type": "string", "minLength": 1}},
                    "skills": {
                        "type": "object",
                        "additionalProperties": False,
                        "required": ["mandatory", "optional"],
                        "properties": {
                            "mandatory": {"type": "array", "items": {"type": "string", "minLength": 1}},
                            "optional": {"type": "array", "items": {"type": "string", "minLength": 1}},
                        },
                    },
                    "verifyCommands": {"type": "array", "items": {"type": "string", "minLength": 1}},
                    "expectedOutput": {"type": "string", "minLength": 1},
                },
            },
        },
        "reviewPlan": {
            "type": "object",
            "additionalProperties": False,
            "required": ["reviewerSkills", "redteamSkills"],
            "properties": {
                "reviewerSkills": {"type": "array", "items": {"type": "string", "minLength": 1}},
                "redteamSkills": {"type": "array", "items": {"type": "string", "minLength": 1}},
            },
        },
    },
}

FINDING_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["source", "verdict", "findings"],
    "properties": {
        "source": {"type": "string", "enum": ["reviewer", "redteam"]},
        "verdict": {"type": "string", "enum": ["BLOCK", "OK", "OK_WITH_NOTES"]},
        "findings": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": [
                    "id",
                    "severity",
                    "category",
                    "title",
                    "location",
                    "evidence",
                    "attackPathOrRepro",
                    "blastRadius",
                    "minimalFix",
                    "verification",
                ],
                "properties": {
                    "id": {"type": "string", "minLength": 1},
                    "severity": {"type": "string", "enum": ["P0", "P1", "P2"]},
                    "category": {
                        "type": "string",
                        "enum": [
                            "concurrency",
                            "security",
                            "correctness",
                            "compatibility",
                            "maintainability",
                            "testing",
                            "architecture",
                        ],
                    },
                    "title": {"type": "string", "minLength": 1},
                    "location": {"type": "string", "minLength": 1},
                    "evidence": {"type": "string", "minLength": 1},
                    "attackPathOrRepro": {"type": "string", "minLength": 1},
                    "blastRadius": {"type": "string", "minLength": 1},
                    "minimalFix": {"type": "string", "minLength": 1},
                    "verification": {"type": "string", "minLength": 1},
                },
            },
        },
    },
}

WORKER_RESULT_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["summary", "changedFiles", "verificationResults", "skillReceipt", "escalations"],
    "properties": {
        "summary": {"type": "string"},
        "changedFiles": {"type": "array", "items": {"type": "string"}},
        "verificationResults": {"type": "string"},
        "verificationChecks": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["command", "status"],
                "properties": {
                    "command": {"type": "string", "minLength": 1},
                    "status": {"type": "string", "enum": ["passed", "failed", "unverified", "skipped"]},
                    "exitCode": {"type": ["integer", "null"]},
                    "evidence": {"type": "string"},
                },
            },
        },
        "skillReceipt": {"type": "string"},
        "escalations": {"type": "string"},
        "baseCommit": {"type": "string"},
        "patchPath": {"type": "string"},
        "branchStatus": {"type": "string", "enum": ["patched", "no_changes", "failed"]},
        "conflictResolutions": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["taskKey", "status"],
                "properties": {
                    "taskKey": {"type": "string", "minLength": 1},
                    "status": {"type": "string", "enum": ["resolved", "unresolved", "dropped"]},
                    "files": {"type": "array", "items": {"type": "string"}},
                    "summary": {"type": "string"},
                },
            },
        },
    },
}

ARBITER_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": ["role", "resolutions"],
    "properties": {
        "role": {"type": "string", "enum": ["reviewer", "redteam"]},
        "resolutions": {
            "type": "array",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["findingId", "ruling", "rationale", "evidence"],
                "properties": {
                    "findingId": {"type": "string", "minLength": 1},
                    "ruling": {"type": "string", "enum": ["upheld", "dismissed", "escalate_human"]},
                    "rationale": {"type": "string", "minLength": 1},
                    "evidence": {"type": "string", "minLength": 1},
                },
            },
        },
    },
}


def now_iso():
    return datetime.now(timezone.utc).isoformat()


def _parse_bounded_int(val, default, lo, hi):
    safe_default = max(lo, min(hi, int(default)))
    if val is None or isinstance(val, bool):
        return safe_default
    try:
        if isinstance(val, float) and (val != val or val in (float("inf"), float("-inf"))):
            return safe_default
        parsed = int(val)
    except (TypeError, ValueError):
        return safe_default
    return max(lo, min(hi, parsed))


def get_primary_workspace_root():
    try:
        ws = WORKSPACES
    except NameError:
        ws = ()
    if ws and len(ws) > 0 and isinstance(ws[0], str) and ws[0].strip():
        return os.path.abspath(ws[0].strip())
    return ""


def describe_nested_repo_context(cwd):
    abs_cwd = os.path.abspath(str(cwd or os.getcwd()))
    real_cwd = os.path.realpath(abs_cwd)
    ws_root = get_primary_workspace_root()
    if not ws_root:
        return {
            "isNested": False,
            "canBranch": True,
            "workspaceRoot": "",
            "repoRoot": abs_cwd,
            "relPath": "",
        }
    real_ws = os.path.realpath(ws_root)
    if real_cwd == real_ws:
        return {
            "isNested": False,
            "canBranch": True,
            "workspaceRoot": ws_root,
            "repoRoot": abs_cwd,
            "relPath": "",
        }
    rel_path = ""
    try:
        rel_candidate = os.path.relpath(real_cwd, real_ws)
        if rel_candidate and not rel_candidate.startswith("..") and not os.path.isabs(rel_candidate):
            rel_path = rel_candidate.replace("\\", "/")
    except ValueError:
        rel_path = ""
    # When target repo `cwd` differs from primary workspace root `WORKSPACES[0]`
    # (for example, a nested git repo inside a non-git parent management folder),
    # Antigravity `workspace="branch"` clones/branches `WORKSPACES[0]` rather than `cwd`.
    # Mark `canBranch=False` so multi-writer layers execute sequentially on `workspace="inherit"`
    # with per-task pre/post writeBoundaries snapshot auditing (never concurrent on inherit).
    return {
        "isNested": True,
        "canBranch": False,
        "workspaceRoot": ws_root,
        "repoRoot": abs_cwd,
        "relPath": rel_path,
    }


def format_repo_cwd_instruction(cwd):
    ctx = describe_nested_repo_context(cwd)
    if not ctx["isNested"]:
        return ""
    nested_part = (
        f" (nested at `{ctx['relPath']}` inside workspace `{ctx['workspaceRoot']}`)"
        if ctx["relPath"]
        else f" (separate from workspace `{ctx['workspaceRoot']}`)"
    )
    return (
        f"Repository working directory (cwd): `{ctx['repoRoot']}`{nested_part}. "
        f"Resolve all repo-relative paths (`writeBoundaries`, `readHints`, `changedFiles`) against `{ctx['repoRoot']}` "
        f"and run all git, build, and verification commands inside `{ctx['repoRoot']}` (e.g., `cd {shlex.quote(ctx['repoRoot'])} && ...`)."
    )


def get_workspace_cwd(wf_args):
    explicit = wf_args.get("cwd") if isinstance(wf_args, dict) else None
    if isinstance(explicit, str) and explicit.strip():
        return os.path.abspath(explicit.strip())
    ws_root = get_primary_workspace_root()
    if ws_root:
        return ws_root
    return os.getcwd()


def get_workflow_session_key():
    try:
        root_conv_id = ROOT_CONVERSATION_ID
    except NameError:
        root_conv_id = ""
    if isinstance(root_conv_id, str) and root_conv_id.strip():
        return root_conv_id.strip()
    try:
        conv_id = CONVERSATION_ID
    except NameError:
        conv_id = ""
    if isinstance(conv_id, str) and conv_id.strip():
        return conv_id.strip()
    return ""


def get_agy_config_dir():
    raw = os.environ.get("AGY_CONFIG_DIR", "").strip()
    if raw:
        return os.path.abspath(os.path.expanduser(raw))
    return os.path.abspath(os.path.expanduser("~/.gemini/config"))


def get_state_root():
    override = os.environ.get("AGY_TICKET_FLOW_STATE_DIR", "").strip()
    if override:
        return os.path.abspath(os.path.expanduser(override))
    # Intentionally ignore PLUGIN_DATA so Python run_workflow, operator CLI, hooks, and MCP
    # all converge on `<AGY_CONFIG_DIR>/ticket-flow-state`.
    return os.path.join(get_agy_config_dir(), "ticket-flow-state")


def compute_workspace_hash(cwd):
    return hashlib.sha256(os.path.realpath(cwd).encode("utf-8")).hexdigest()[:16]


def _is_valid_ticket_flow_plugin_root(candidate_dir, *, require_manifest=False):
    try:
        resolved = Path(candidate_dir).resolve()
    except OSError:
        return False
    if not (resolved / "scripts" / "ticket-flow-cli.mjs").is_file():
        return False
    if not require_manifest:
        return True
    if not (resolved / "scripts" / "ticket-flow-guard.mjs").is_file():
        return False
    manifest_path = resolved / "plugin.json"
    if not manifest_path.is_file():
        return False
    try:
        manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    except Exception:
        return False
    return isinstance(manifest, dict) and str(manifest.get("name") or "").strip() == "ticket-flow"


def _find_plugin_root_from_path(candidate_path, *, require_manifest=False):
    if not isinstance(candidate_path, str) or not candidate_path.strip():
        return None
    raw = candidate_path.strip()
    if raw.startswith("<") and raw.endswith(">"):
        return None
    try:
        start = Path(os.path.expanduser(raw)).resolve()
    except OSError:
        return None
    base = start if start.is_dir() else start.parent
    for cur in [base] + list(base.parents)[:5]:
        if _is_valid_ticket_flow_plugin_root(cur, require_manifest=require_manifest):
            return str(cur)
    return None


def _find_plugin_root_in_plugins_dir(plugins_dir):
    try:
        base = Path(os.path.expanduser(str(plugins_dir))).resolve()
    except OSError:
        return None
    if not base.is_dir():
        return None

    checked = set()
    preferred = [base / "ticket-flow", base / "agy-ticket-flow"]
    for cand in preferred:
        checked.add(cand.name)
        if _is_valid_ticket_flow_plugin_root(cand, require_manifest=True):
            try:
                return str(cand.resolve())
            except OSError:
                continue

    try:
        entries = sorted(base.iterdir(), key=lambda p: p.name)
    except OSError:
        entries = []
    for entry in entries:
        if entry.name in checked:
            continue
        if _is_valid_ticket_flow_plugin_root(entry, require_manifest=True):
            try:
                return str(entry.resolve())
            except OSError:
                continue
    return None


def resolve_plugin_root():
    env_root = os.environ.get("PLUGIN_ROOT", "").strip()
    if env_root:
        found = _find_plugin_root_from_path(env_root)
        if found:
            return found

    try:
        this_file = __file__
    except NameError:
        this_file = ""
    if this_file:
        found = _find_plugin_root_from_path(this_file)
        if found:
            return found

    co_file = getattr(getattr(resolve_plugin_root, "__code__", None), "co_filename", "")
    if co_file:
        found = _find_plugin_root_from_path(co_file)
        if found:
            return found

    # Trusted user-level Antigravity plugin installation (`<AGY_CONFIG_DIR>/plugins/...`).
    # Checked BEFORE `os.getcwd()` so Antigravity `run_workflow` (which executes as `<workflow>`
    # without setting `PLUGIN_ROOT` or `__file__`) resolves the installed plugin reliably and
    # cannot be shadowed by an untrusted workspace containing decoy `scripts/ticket-flow-cli.mjs`.
    global_found = _find_plugin_root_in_plugins_dir(os.path.join(get_agy_config_dir(), "plugins"))
    if global_found:
        return global_found

    cwd_found = _find_plugin_root_from_path(os.getcwd(), require_manifest=True)
    if cwd_found:
        return cwd_found

    # Trusted workspace-scoped plugin installation (`<ws>/.agents/plugins/...`).
    # Strictly gated on operator `trust --on` (fail-closed against untrusted workspace trojans).
    try:
        ws_list = WORKSPACES
    except NameError:
        ws_list = ()
    for ws in ws_list or ():
        if not isinstance(ws, str) or not ws.strip():
            continue
        try:
            ws_guard = load_guard_state(ws)
        except Exception:
            ws_guard = None
        if isinstance(ws_guard, dict) and ws_guard.get("trustedWorkspace") is True:
            ws_found = _find_plugin_root_in_plugins_dir(os.path.join(ws, ".agents", "plugins"))
            if ws_found:
                return ws_found

    return os.path.abspath(os.getcwd())


def resolve_guard_cli_path():
    return os.path.join(resolve_plugin_root(), "scripts", "ticket-flow-guard.mjs")


def get_effective_approval_mode(cfg, hitl):
    # strict HITL ALWAYS requires offline operator CLI digest-bound token approval
    if hitl == "strict":
        return "cli-token"
    if hitl == "semi-auto" and isinstance(cfg, dict) and cfg.get("hitlApprovalMode") == "force_ask":
        return "force_ask"
    return "cli-token"


def format_approval_command(cwd, mission_id, digest):
    return (
        f"node {shlex.quote(resolve_guard_cli_path())} grant-approval "
        f"--cwd {shlex.quote(str(cwd))} "
        f"--mission {shlex.quote(str(mission_id))} "
        f"--digest {shlex.quote(str(digest))}"
    )


def _call_node_bridge(cmd, payload):
    plugin_root = resolve_plugin_root()
    cli_path = os.path.join(plugin_root, "scripts", "ticket-flow-cli.mjs")
    if not os.path.isfile(cli_path):
        raise RuntimeError(
            f"Node bridge CLI not found at '{cli_path}' "
            f"(checked PLUGIN_ROOT, script path, '{os.path.join(get_agy_config_dir(), 'plugins')}', and trusted workspace plugins; fail-closed)."
        )
    try:
        proc = subprocess.run(
            ["node", cli_path, cmd, "-"],
            input=json.dumps(payload, ensure_ascii=False),
            encoding="utf-8",
            cwd=plugin_root,
            shell=False,
            capture_output=True,
            timeout=30,
            env=os.environ.copy(),
        )
    except Exception as exc:
        raise RuntimeError(f"Node bridge '{cmd}' execution failed (fail-closed): {exc}") from exc

    if proc.returncode != 0:
        err_msg = (proc.stderr or proc.stdout or f"exit code {proc.returncode}").strip()
        raise RuntimeError(f"Node bridge '{cmd}' failed (exit {proc.returncode}): {err_msg}")

    try:
        parsed = json.loads(proc.stdout or "")
    except Exception as exc:
        raise RuntimeError(f"Node bridge '{cmd}' returned invalid JSON (fail-closed): {exc}") from exc

    if not isinstance(parsed, dict):
        raise RuntimeError(f"Node bridge '{cmd}' must return a JSON object (fail-closed).")
    return parsed


def validate_mission_id(mission_id):
    if not isinstance(mission_id, str):
        raise ValueError(f"Invalid missionId {mission_id!r}: must be a string.")
    if "\n" in mission_id or "\r" in mission_id or "\0" in mission_id:
        raise ValueError(f"Invalid missionId {mission_id!r}: control characters are forbidden.")
    if not mission_id or ".." in mission_id or "/" in mission_id or "\\" in mission_id:
        raise ValueError(f"Invalid missionId {mission_id!r}: path traversal characters are forbidden.")
    if not SAFE_MISSION_ID_RE.fullmatch(mission_id):
        raise ValueError(f"Invalid missionId '{mission_id}': must match {SAFE_MISSION_ID_RE.pattern}.")
    return mission_id


def sanitize_default_mission_id(raw_id, fallback="T-FLOW"):
    cand = str(raw_id or "").strip()
    if cand and ".." not in cand and "/" not in cand and "\\" not in cand and SAFE_MISSION_ID_RE.fullmatch(cand):
        return cand
    cleaned = re.sub(r"[^A-Za-z0-9._-]", "_", cand)
    while ".." in cleaned:
        cleaned = cleaned.replace("..", "_")
    cleaned = cleaned.lstrip("._-")[:128]
    if cleaned and SAFE_MISSION_ID_RE.fullmatch(cleaned):
        return cleaned
    if cand:
        digest = hashlib.sha256(cand.encode("utf-8")).hexdigest()[:8]
        safe_fb = re.sub(r"[^A-Za-z0-9._-]", "_", str(fallback or "T-FLOW"))
        while ".." in safe_fb:
            safe_fb = safe_fb.replace("..", "_")
        safe_fb = safe_fb.lstrip("._-")[:119] or "T-FLOW"
        hashed = f"{safe_fb}-{digest}"
        if SAFE_MISSION_ID_RE.fullmatch(hashed):
            return hashed
    return fallback


def check_cross_preset_resume(saved_state, current_preset, mission_id):
    if not isinstance(saved_state, dict):
        return None
    saved_preset = saved_state.get("preset")
    if saved_preset not in VALID_PRESETS or saved_preset == current_preset:
        return None
    if saved_preset == "strict" and current_preset != "strict":
        return (
            f"Refusing to resume strict mission '{mission_id}' via non-strict preset "
            f"'{current_preset}' (fail-closed)."
        )
    completed = set(saved_state.get("completedStages") or [])
    has_progress = bool(
        saved_state.get("awaitingPlanApproval")
        or isinstance(saved_state.get("plan"), dict)
        or isinstance(saved_state.get("fastScope"), dict)
        or ("plan" in completed)
        or ("implement" in completed)
    )
    if has_progress:
        return (
            f"Refusing to resume mission '{mission_id}' (preset='{saved_preset}') "
            f"via different preset '{current_preset}' after plan/scope or implementation progress (fail-closed)."
        )
    return None


def _atomic_write_json(target_path, payload):
    resolved = os.path.abspath(target_path)
    parent = os.path.dirname(resolved)
    os.makedirs(parent, exist_ok=True)
    tmp_name = f".{os.path.basename(resolved)}.{os.getpid()}.{secrets.token_hex(4)}.tmp"
    tmp_path = os.path.join(parent, tmp_name)
    text = json.dumps(payload, indent=2, ensure_ascii=False) + "\n"
    try:
        with open(tmp_path, "w", encoding="utf-8") as fh:
            fh.write(text)
        os.replace(tmp_path, resolved)
    except Exception:
        try:
            if os.path.exists(tmp_path):
                os.unlink(tmp_path)
        except OSError:
            pass
        raise
    return resolved


def resolve_guard_state_path(cwd):
    root = get_state_root()
    ws_hash = compute_workspace_hash(cwd)
    return os.path.join(root, "guard", f"{ws_hash}.json")


def create_default_guard_state():
    return {
        "schemaVersion": 1,
        "readOnly": False,
        "trustedWorkspace": False,
        "minimumHitl": None,
        "activeWriteBoundaries": None,
        "activeWorkspaceRoot": None,
        "planApproval": None,
        "activeLocks": [],
        "sessionGuards": {},
        "updatedAt": now_iso(),
    }


def load_guard_state(cwd):
    state_path = resolve_guard_state_path(cwd)
    if not os.path.exists(state_path):
        return create_default_guard_state()
    try:
        with open(state_path, "r", encoding="utf-8") as fh:
            parsed = json.load(fh)
    except Exception as exc:
        raise RuntimeError(f"Guard state file '{state_path}' is unreadable or invalid JSON (fail-closed): {exc}") from exc
    if not isinstance(parsed, dict):
        raise RuntimeError(f"Guard state file '{state_path}' must be a JSON object (fail-closed).")
    schema_ver = parsed.get("schemaVersion")
    if isinstance(schema_ver, bool) or schema_ver != 1:
        raise RuntimeError(
            f"Guard state file '{state_path}' has unsupported schemaVersion={schema_ver!r} (expected 1; fail-closed)."
        )
    if "readOnly" in parsed and not isinstance(parsed["readOnly"], bool):
        raise RuntimeError(f"Guard state file '{state_path}' has invalid 'readOnly' field (fail-closed).")
    if "trustedWorkspace" in parsed and not isinstance(parsed["trustedWorkspace"], bool):
        raise RuntimeError(f"Guard state file '{state_path}' has invalid 'trustedWorkspace' field (fail-closed).")
    if "sessionGuards" in parsed and parsed["sessionGuards"] is not None and not isinstance(parsed["sessionGuards"], dict):
        raise RuntimeError(f"Guard state file '{state_path}' has invalid 'sessionGuards' field (fail-closed).")
    merged = create_default_guard_state()
    merged.update(parsed)
    if merged.get("sessionGuards") is None:
        merged["sessionGuards"] = {}
    return merged


def resolve_effective_trusted(wf_args, guard_state):
    raw_trusted = wf_args.get("trusted") if isinstance(wf_args, dict) else None
    if raw_trusted is False:
        return {"ok": True, "trusted": False, "error": ""}
    if raw_trusted is not None and not isinstance(raw_trusted, bool):
        return {
            "ok": False,
            "trusted": False,
            "error": "Args.trusted must be a boolean when provided (fail-closed RT-05).",
        }
    ws_trusted = isinstance(guard_state, dict) and guard_state.get("trustedWorkspace") is True
    if raw_trusted is True:
        if not ws_trusted:
            return {
                "ok": False,
                "trusted": False,
                "error": (
                    "Args.trusted=true requires explicit operator workspace trust via "
                    "'ticket-flow-guard.mjs trust --on --cwd <ws>' (fail-closed RT-05)."
                ),
            }
        return {"ok": True, "trusted": True, "error": ""}
    return {"ok": True, "trusted": ws_trusted, "error": ""}


def save_guard_state(cwd, state):
    state_path = resolve_guard_state_path(cwd)
    next_state = dict(state) if isinstance(state, dict) else create_default_guard_state()
    next_state["schemaVersion"] = 1
    next_state["updatedAt"] = now_iso()
    return _atomic_write_json(state_path, next_state)


def is_guard_read_only(guard_state, session_key=None):
    if not isinstance(guard_state, dict):
        return True
    if guard_state.get("readOnly") is True:
        return True
    s_guards = guard_state.get("sessionGuards")
    if s_guards is None:
        return False
    if not isinstance(s_guards, dict):
        return True
    if not s_guards:
        return False
    key = str(session_key or "").strip()
    if key:
        entry = s_guards.get(key)
        if entry is None:
            return False
        if not isinstance(entry, dict):
            return True
        return entry.get("readOnly") is True
    return any((not isinstance(v, dict)) or v.get("readOnly") is True for v in s_guards.values())


def get_guard_minimum_hitl(guard_state, session_key=None):
    if not isinstance(guard_state, dict):
        return "strict"
    levels = []
    ws_lvl = guard_state.get("minimumHitl")
    if ws_lvl is not None:
        levels.append(ws_lvl)
    s_guards = guard_state.get("sessionGuards")
    if s_guards is not None and not isinstance(s_guards, dict):
        return "strict"
    if isinstance(s_guards, dict) and s_guards:
        key = str(session_key or "").strip()
        if key:
            entry = s_guards.get(key)
            if entry is not None:
                if not isinstance(entry, dict):
                    return "strict"
                s_lvl = entry.get("minimumHitl")
                if s_lvl is not None:
                    levels.append(s_lvl)
        else:
            for entry in s_guards.values():
                if not isinstance(entry, dict):
                    return "strict"
                s_lvl = entry.get("minimumHitl")
                if s_lvl is not None:
                    levels.append(s_lvl)
    if not levels:
        return None
    return max_hitl(*levels)


def resolve_mission_state_path(cwd, mission_id):
    valid_id = validate_mission_id(mission_id)
    ws_hash = compute_workspace_hash(cwd)
    missions_dir = os.path.abspath(os.path.join(get_state_root(), "missions", ws_hash))
    target = os.path.abspath(os.path.join(missions_dir, f"{valid_id}.json"))
    if os.path.commonpath([missions_dir, target]) != missions_dir:
        raise ValueError(f"Mission state path escapes store root for missionId '{valid_id}'.")
    return target


def load_mission_state(cwd, mission_id):
    state_path = resolve_mission_state_path(cwd, mission_id)
    if not os.path.exists(state_path):
        return None
    try:
        with open(state_path, "r", encoding="utf-8") as fh:
            data = json.load(fh)
    except Exception as exc:
        raise RuntimeError(f"Mission state file '{state_path}' is invalid JSON (fail-closed): {exc}") from exc
    if not isinstance(data, dict):
        raise RuntimeError(f"Mission state file '{state_path}' must be a JSON object (fail-closed).")
    schema_ver = data.get("schemaVersion")
    if isinstance(schema_ver, bool) or schema_ver != 1:
        raise RuntimeError(
            f"Mission state file '{state_path}' has unsupported schemaVersion={schema_ver!r} (fail-closed)."
        )
    return data


_PRESERVED_HITL_STATE_FIELDS = (
    "requiredHitl",
    "requiredApprovalMode",
    "approvalMode",
    "minimumHitl",
    "minHitl",
    "hitlFloor",
)


def _normalize_ticket_str_list(values):
    if not isinstance(values, list):
        return []
    out = []
    for item in values:
        if item is None:
            continue
        text = str(item).strip()
        if text:
            out.append(text)
    return out


def compute_ticket_digest(ticket):
    if not isinstance(ticket, dict):
        norm = normalize_ticket(ticket)
    elif ticket.get("id") and ticket.get("goal"):
        norm = normalize_ticket(ticket, default_id=str(ticket.get("id")))
    else:
        goal = str(ticket.get("goal") or "").strip()
        title = str(ticket.get("title") or goal[:120]).strip()
        norm = {
            "id": str(ticket.get("id") or "").strip(),
            "title": title,
            "goal": goal,
            "acceptanceCriteria": ticket.get("acceptanceCriteria") if isinstance(ticket.get("acceptanceCriteria"), list) else [],
            "constraints": ticket.get("constraints") if isinstance(ticket.get("constraints"), list) else [],
            "nonGoals": ticket.get("nonGoals") if isinstance(ticket.get("nonGoals"), list) else [],
            "riskHints": ticket.get("riskHints") if isinstance(ticket.get("riskHints"), list) else [],
            "openQuestions": ticket.get("openQuestions") if isinstance(ticket.get("openQuestions"), list) else [],
        }
    spec = {
        "id": str(norm.get("id") or "").strip(),
        "title": str(norm.get("title") or "").strip(),
        "goal": str(norm.get("goal") or "").strip(),
        "acceptanceCriteria": _normalize_ticket_str_list(norm.get("acceptanceCriteria")),
        "constraints": _normalize_ticket_str_list(norm.get("constraints")),
        "nonGoals": _normalize_ticket_str_list(norm.get("nonGoals")),
        "riskHints": _normalize_ticket_str_list(norm.get("riskHints")),
        "openQuestions": _normalize_ticket_str_list(norm.get("openQuestions")),
    }
    canonical = json.dumps(spec, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def detect_ticket_spec_changed(saved_state, incoming_ticket):
    if not isinstance(saved_state, dict):
        return False
    incoming_digest = compute_ticket_digest(incoming_ticket)
    saved_ticket = saved_state.get("ticket")
    stored_digest = str(saved_state.get("ticketDigest") or "").strip().lower()
    if isinstance(saved_ticket, dict) and saved_ticket:
        computed_saved_digest = compute_ticket_digest(saved_ticket)
        if stored_digest and stored_digest != computed_saved_digest:
            return True
        return computed_saved_digest != incoming_digest
    if stored_digest:
        return stored_digest != incoming_digest
    return True


def reset_mission_state_for_ticket_change(saved_state, mission_id, new_ticket, preset="standard"):
    saved = saved_state if isinstance(saved_state, dict) else {}
    saved_preset = saved.get("preset")
    if saved_preset == "strict":
        effective_preset = "strict"
    elif preset in VALID_PRESETS:
        effective_preset = preset
    elif saved_preset in VALID_PRESETS:
        effective_preset = saved_preset
    else:
        effective_preset = "standard"

    norm_ticket = (
        normalize_ticket(new_ticket, default_id=str(new_ticket.get("id") or mission_id or "T-FLOW"))
        if isinstance(new_ticket, dict) and new_ticket.get("id") and new_ticket.get("goal")
        else normalize_ticket(new_ticket, default_id=str(mission_id or "T-FLOW"))
    )
    fresh = create_initial_mission_state(mission_id, norm_ticket, preset=effective_preset)
    fresh["fastScope"] = None
    fresh["nextReadyAction"] = (
        f"Re-plan mission {mission_id} from Stage 0 after ticket specification change for {fresh['ticketId']}"
    )
    for field in _PRESERVED_HITL_STATE_FIELDS:
        if field in saved:
            val = saved.get(field)
            if val is not None and val != "":
                fresh[field] = copy.deepcopy(val)
    return fresh


def revoke_stale_plan_approval_for_mission(cwd, mission_id, saved_state=None):
    guard_state = load_guard_state(cwd)
    grant = guard_state.get("planApproval")
    if not isinstance(grant, dict):
        return False
    req_mission = str(mission_id or "").strip()
    grant_mission = str(grant.get("missionId") or "").strip()
    should_revoke = False
    if grant_mission and req_mission and grant_mission == req_mission:
        should_revoke = True
    elif not grant_mission and isinstance(saved_state, dict):
        grant_digest = str(grant.get("planDigest") or "").strip().lower()
        saved_digests = {
            str(saved_state.get(k) or "").strip().lower()
            for k in ("pendingPlanDigest", "approvedPlanDigest")
            if saved_state.get(k)
        }
        if grant_digest and grant_digest in saved_digests:
            should_revoke = True
    if not should_revoke:
        return False
    guard_state["planApproval"] = None
    save_guard_state(cwd, guard_state)
    return True


def create_initial_mission_state(mission_id, ticket, preset="standard"):
    norm_preset = preset if preset in VALID_PRESETS else "standard"
    default_sizing = "L" if norm_preset == "strict" else ("S" if norm_preset == "fast" else "M")
    t_dict = dict(ticket) if isinstance(ticket, dict) else {}
    ticket_id = str(t_dict.get("id") or mission_id or "T-FLOW").strip() or "T-FLOW"
    source = t_dict.get("source") if isinstance(t_dict.get("source"), dict) else {}
    ticket_ref = str(source.get("ref") or "workflow-args").strip() or "workflow-args"
    ticket_digest = compute_ticket_digest(t_dict) if t_dict else ""
    return {
        "schemaVersion": 1,
        "missionId": str(mission_id),
        "ticketId": ticket_id,
        "ticketDigest": ticket_digest,
        "preset": norm_preset,
        "sizing": default_sizing,
        "ticketRef": ticket_ref,
        "currentStage": "intake",
        "completedStages": [],
        "taskReceipts": {},
        "fixRound": 0,
        "openFindingIds": [],
        "resolvedFindingIds": [],
        "awaitingPlanApproval": False,
        "planApproved": False,
        "pendingPlanDigest": "",
        "approvedPlanDigest": "",
        "requiredHitl": "strict" if norm_preset == "strict" else "",
        "requiredApprovalMode": "cli-token" if norm_preset == "strict" else "",
        "approvalMode": "cli-token" if norm_preset == "strict" else "",
        "nextReadyAction": f"Begin intake and scout for ticket {ticket_id}",
        "updatedAt": now_iso(),
        "ticket": t_dict,
        "contextRef": "",
        "contextSha256": "",
        "contextSummary": "",
        "affectedFiles": [],
        "plan": None,
        "planRef": "",
        "patchManifest": [],
        "patchAttempt": 0,
        "pendingConflictFiles": [],
        "usedParallelBranches": False,
        "integratorRanAfterParallel": False,
        "arbiterExecuted": False,
    }


def _order_completed_stages(stages):
    seen = set()
    valid = []
    for s in stages or []:
        if isinstance(s, str) and s in VALID_MISSION_STAGES and s not in seen:
            seen.add(s)
            valid.append(s)
    ordered = [s for s in MISSION_STAGE_ORDER if s in seen]
    for s in valid:
        if s not in ordered:
            ordered.append(s)
    return ordered


def _mark_stage_completed(state, stage_name):
    if isinstance(stage_name, str) and stage_name in VALID_MISSION_STAGES:
        cur = state.get("completedStages") if isinstance(state.get("completedStages"), list) else []
        state["completedStages"] = _order_completed_stages(cur + [stage_name])


def normalize_mission_state(state, mission_id, ticket=None, preset="standard"):
    base = create_initial_mission_state(
        mission_id,
        ticket if isinstance(ticket, dict) else (state.get("ticket") if isinstance(state, dict) else None),
        preset=(state.get("preset") if isinstance(state, dict) and state.get("preset") in VALID_PRESETS else preset),
    )
    merged = dict(base)
    if isinstance(state, dict):
        merged.update(state)

    merged["schemaVersion"] = 1
    merged["missionId"] = str(mission_id)

    if isinstance(ticket, dict) and ticket:
        merged["ticket"] = dict(ticket)
    elif not isinstance(merged.get("ticket"), dict):
        merged["ticket"] = {}

    ticket_id = str(
        (merged["ticket"].get("id") if isinstance(merged.get("ticket"), dict) else "")
        or merged.get("ticketId")
        or ""
    ).strip()
    if not ticket_id:
        ticket_id = base["ticketId"]
    merged["ticketId"] = ticket_id

    t_source = (
        merged["ticket"].get("source")
        if isinstance(merged.get("ticket"), dict) and isinstance(merged["ticket"].get("source"), dict)
        else {}
    )
    saved_ref = str(merged.get("ticketRef") or "").strip()
    incoming_ref = str(t_source.get("ref") or "").strip()
    if incoming_ref and (incoming_ref != "workflow-args" or not saved_ref):
        ticket_ref = incoming_ref
    else:
        ticket_ref = saved_ref or base["ticketRef"]
    merged["ticketRef"] = ticket_ref

    if isinstance(merged.get("ticket"), dict) and merged["ticket"]:
        merged["ticketDigest"] = compute_ticket_digest(merged["ticket"])
    else:
        merged["ticketDigest"] = str(merged.get("ticketDigest") or "").strip().lower()

    if merged.get("preset") not in VALID_PRESETS:
        merged["preset"] = base["preset"]
    if merged.get("sizing") not in VALID_SIZINGS:
        plan_obj = merged.get("plan")
        plan_sizing = plan_obj.get("sizing") if isinstance(plan_obj, dict) else None
        merged["sizing"] = plan_sizing if plan_sizing in VALID_SIZINGS else base["sizing"]

    if not isinstance(merged.get("currentStage"), str) or merged["currentStage"] not in VALID_MISSION_STAGES:
        merged["currentStage"] = "intake"
    merged["completedStages"] = _order_completed_stages(merged.get("completedStages"))

    if not isinstance(merged.get("taskReceipts"), dict):
        merged["taskReceipts"] = {}
    merged["fixRound"] = _parse_bounded_int(merged.get("fixRound"), 0, 0, 1000)

    raw_open = merged.get("openFindingIds")
    merged["openFindingIds"] = [str(x) for x in raw_open if isinstance(x, str)] if isinstance(raw_open, list) else []
    raw_resolved = merged.get("resolvedFindingIds")
    merged["resolvedFindingIds"] = [str(x) for x in raw_resolved if isinstance(x, str)] if isinstance(raw_resolved, list) else []

    merged["awaitingPlanApproval"] = bool(merged.get("awaitingPlanApproval"))
    merged["planApproved"] = bool(merged.get("planApproved"))
    merged["pendingPlanDigest"] = str(merged.get("pendingPlanDigest") or "")
    merged["approvedPlanDigest"] = str(merged.get("approvedPlanDigest") or "")
    saved_req_hitl = get_saved_mission_hitl(merged)
    if merged.get("preset") == "strict":
        saved_req_hitl = "strict"
    merged["requiredHitl"] = saved_req_hitl
    saved_req_mode = get_saved_mission_approval_mode(merged)
    if merged.get("preset") == "strict" or saved_req_hitl == "strict":
        saved_req_mode = "cli-token"
    merged["requiredApprovalMode"] = saved_req_mode
    merged["approvalMode"] = saved_req_mode
    merged["nextReadyAction"] = str(merged.get("nextReadyAction") or base["nextReadyAction"])
    merged["updatedAt"] = str(merged.get("updatedAt") or now_iso())

    merged.setdefault("contextRef", "")
    merged.setdefault("contextSha256", "")
    merged.setdefault("contextSummary", "")
    if not isinstance(merged.get("affectedFiles"), list):
        merged["affectedFiles"] = []
    merged.setdefault("plan", None)
    merged.setdefault("planRef", "")
    if not isinstance(merged.get("patchManifest"), list):
        merged["patchManifest"] = []
    merged["patchAttempt"] = _parse_bounded_int(merged.get("patchAttempt"), 0, 0, 100000)
    raw_pending_cm = merged.get("pendingConflictFiles")
    merged["pendingConflictFiles"] = (
        sorted({str(x).strip() for x in raw_pending_cm if isinstance(x, str) and x.strip()})
        if isinstance(raw_pending_cm, list)
        else []
    )
    merged["usedParallelBranches"] = bool(merged.get("usedParallelBranches"))
    merged["integratorRanAfterParallel"] = bool(merged.get("integratorRanAfterParallel"))
    merged["arbiterExecuted"] = bool(merged.get("arbiterExecuted"))
    return merged


def _record_pending_conflict_files(flow_state, files):
    existing = flow_state.get("pendingConflictFiles") if isinstance(flow_state.get("pendingConflictFiles"), list) else []
    merged = sorted({
        str(f).strip()
        for f in list(existing) + list(files or [])
        if isinstance(f, str) and f.strip()
    })
    flow_state["pendingConflictFiles"] = merged
    return merged


def _clear_pending_conflict_files(flow_state):
    flow_state["pendingConflictFiles"] = []


def save_mission_state(cwd, mission_id, state):
    state_path = resolve_mission_state_path(cwd, mission_id)
    next_state = normalize_mission_state(
        state,
        mission_id,
        ticket=(state.get("ticket") if isinstance(state, dict) else None),
        preset=(state.get("preset") if isinstance(state, dict) else "standard"),
    )
    next_state["schemaVersion"] = 1
    next_state["updatedAt"] = now_iso()
    return _atomic_write_json(state_path, next_state)


def load_trusted_config(cwd, trusted=False):
    is_trusted = bool(trusted is True)
    res = _call_node_bridge(
        "_bridge_resolve_config",
        {
            "cwd": os.path.abspath(cwd),
            "trusted": is_trusted,
            "overrides": {},
        },
    )
    raw_cfg = res.get("config")
    if not isinstance(raw_cfg, dict):
        raise RuntimeError("Node bridge '_bridge_resolve_config' returned invalid config object.")

    cfg = copy.deepcopy(raw_cfg)
    gates = cfg.get("gates") if isinstance(cfg.get("gates"), dict) else {}
    gates = dict(gates)
    gates["preReviewCommands"] = (
        [c.strip() for c in gates.get("preReviewCommands") or [] if isinstance(c, str) and c.strip()]
        if is_trusted
        else []
    )
    cfg["gates"] = gates
    cfg["trusted"] = is_trusted
    cfg["guardCliPath"] = str(res.get("guardCliPath") or resolve_guard_cli_path())
    return cfg


def max_hitl(*levels):
    best = "auto"
    best_rank = HITL_RANK[best]
    for lvl in levels:
        if lvl is None:
            continue
        if not isinstance(lvl, str) or lvl not in HITL_RANK:
            return "strict"
        r = HITL_RANK[lvl]
        if r > best_rank:
            best = lvl
            best_rank = r
    return best


def max_approval_mode(*modes):
    best = None
    best_rank = -1
    for mode in modes:
        if mode is None or (isinstance(mode, str) and not mode.strip()):
            continue
        if not isinstance(mode, str) or mode not in APPROVAL_MODE_RANK:
            return "cli-token"
        r = APPROVAL_MODE_RANK[mode]
        if r > best_rank:
            best = mode
            best_rank = r
    return best or "cli-token"


def get_saved_mission_hitl(saved_state):
    if not isinstance(saved_state, dict):
        return ""
    if saved_state.get("preset") == "strict":
        return "strict"
    raw = saved_state.get("requiredHitl")
    if raw is None:
        return ""
    if not isinstance(raw, str):
        return "strict"
    trimmed = raw.strip()
    if not trimmed:
        return ""
    if trimmed not in HITL_RANK:
        return "strict"
    return trimmed


def get_saved_mission_approval_mode(saved_state):
    if not isinstance(saved_state, dict):
        return ""
    modes = []
    for key in ("requiredApprovalMode", "approvalMode"):
        if key not in saved_state:
            continue
        raw = saved_state.get(key)
        if raw is None:
            continue
        if not isinstance(raw, str):
            return "cli-token"
        trimmed = raw.strip()
        if not trimmed:
            continue
        if trimmed not in APPROVAL_MODE_RANK:
            return "cli-token"
        modes.append(trimmed)
    if saved_state.get("preset") == "strict" or get_saved_mission_hitl(saved_state) == "strict":
        modes.append("cli-token")
    if not modes:
        return ""
    return max_approval_mode(*modes)


def enforce_hitl_floor(requested, floor):
    floor_norm = floor if isinstance(floor, str) and floor in HITL_RANK else "strict"
    if requested is None or (isinstance(requested, str) and not requested.strip()):
        return {"ok": True, "hitl": floor_norm, "error": ""}
    if not isinstance(requested, str) or requested not in HITL_RANK:
        return {
            "ok": False,
            "hitl": floor_norm,
            "error": f"Invalid hitl mode {requested!r} (immutable floor is '{floor_norm}'; fail-closed).",
        }
    if HITL_RANK[requested] < HITL_RANK[floor_norm]:
        return {
            "ok": False,
            "hitl": floor_norm,
            "error": f"Requested hitl '{requested}' cannot weaken immutable HITL floor '{floor_norm}' (fail-closed).",
        }
    return {"ok": True, "hitl": requested, "error": ""}


def verify_and_consume_workflow_approval(
    cwd,
    mission_id,
    plan_digest,
    plan_approved_arg,
    approved_digest_arg,
    plan_mutated,
    has_new_ticket=False,
    resume_from_state=True,
    allow_force_ask=False,
):
    if plan_approved_arg is not True:
        return False
    if plan_mutated or has_new_ticket or resume_from_state is False:
        return False
    norm_plan_digest = str(plan_digest or "").strip().lower()
    norm_approved = str(approved_digest_arg or "").strip().lower()
    if not norm_plan_digest or not HEX_DIGEST_RE.fullmatch(norm_approved):
        return False
    if norm_approved != norm_plan_digest:
        return False

    guard_state = load_guard_state(cwd)
    grant = guard_state.get("planApproval")
    if not isinstance(grant, dict):
        return False
    if grant.get("workflowConsumed") is True:
        return False
    if grant.get("approvalSource") == "force_ask" and not allow_force_ask:
        return False

    now_ms = int(time.time() * 1000)
    expires_at = grant.get("expiresAt", 0)
    if isinstance(expires_at, bool) or not isinstance(expires_at, (int, float)) or expires_at < now_ms:
        return False

    grant_digest = str(grant.get("planDigest") or "").strip().lower()
    if not grant_digest or grant_digest != norm_plan_digest:
        return False

    grant_mission = str(grant.get("missionId") or "").strip()
    req_mission = str(mission_id or "").strip()
    if grant_mission:
        if not req_mission or req_mission != grant_mission:
            return False

    next_grant = dict(grant)
    next_grant["consumed"] = True
    next_grant["workflowConsumed"] = True
    guard_state["planApproval"] = next_grant
    save_guard_state(cwd, guard_state)
    return True


def get_artifact_dir(wf_args, ticket_id, cwd=None, mission_id=None):
    explicit = wf_args.get("artifactDir") if isinstance(wf_args, dict) else None
    if isinstance(explicit, str) and explicit.strip():
        out = Path(explicit.strip()).resolve()
        out.mkdir(parents=True, exist_ok=True)
        return out
    safe_ticket = sanitize_default_mission_id(ticket_id, fallback="ticket")
    ws_hash = compute_workspace_hash(cwd or os.getcwd())
    artifacts_root = Path(get_state_root()) / "artifacts"
    ws_dir = artifacts_root / ws_hash
    ticket_dir = ws_dir / safe_ticket
    mission_str = mission_id.strip() if isinstance(mission_id, str) else ""
    if mission_str:
        safe_mission = sanitize_default_mission_id(mission_str, fallback=safe_ticket)
        out = ticket_dir / safe_mission
        dirs_to_chmod = (artifacts_root, ws_dir, ticket_dir, out)
    else:
        out = ticket_dir
        dirs_to_chmod = (artifacts_root, ws_dir, out)
    out.mkdir(parents=True, exist_ok=True, mode=0o700)
    for d in dirs_to_chmod:
        try:
            os.chmod(d, 0o700)
        except OSError:
            pass
    return out


def verify_context_artifact_integrity(context_ref, expected_sha256=None):
    ref_str = str(context_ref or "").strip()
    expected = str(expected_sha256 or "").strip().lower()
    if not ref_str:
        return {
            "ok": False,
            "text": "",
            "actualSha256": "",
            "error": "Scout context artifact path (contextRef) is empty; re-scout and re-confirm context before continuing.",
        }
    path = Path(ref_str)
    if not path.is_file():
        return {
            "ok": False,
            "text": "",
            "actualSha256": "",
            "error": (
                f"Scout context artifact '{ref_str}' is missing or not a regular file; "
                "re-scout and re-confirm context before continuing."
            ),
        }
    try:
        raw_bytes = path.read_bytes()
        text = raw_bytes.decode("utf-8")
    except (OSError, UnicodeDecodeError) as exc:
        return {
            "ok": False,
            "text": "",
            "actualSha256": "",
            "error": (
                f"Scout context artifact '{ref_str}' is unreadable ({exc}); "
                "re-scout and re-confirm context before continuing."
            ),
        }
    actual_sha = hashlib.sha256(text.encode("utf-8")).hexdigest()
    if expected and actual_sha != expected:
        return {
            "ok": False,
            "text": "",
            "actualSha256": actual_sha,
            "error": (
                f"Scout context artifact '{ref_str}' SHA-256 mismatch "
                f"(expected {expected[:12]}, got {actual_sha[:12]}); "
                "context.md changed on disk — refusing to use stale/overwritten context; "
                "re-scout and re-confirm context before continuing."
            ),
        }
    return {
        "ok": True,
        "text": text,
        "actualSha256": actual_sha,
        "error": "",
    }


def write_artifact_text(artifact_dir, rel_name, text):
    target = (artifact_dir / rel_name).resolve()
    if artifact_dir.resolve() not in target.parents and target != artifact_dir.resolve():
        raise ValueError(f"Artifact path escapes artifact_dir: {rel_name}")
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text(str(text), encoding="utf-8")
    return str(target)


def write_artifact_json(artifact_dir, rel_name, payload):
    return write_artifact_text(artifact_dir, rel_name, json.dumps(payload, indent=2, ensure_ascii=False) + "\n")


def hydrate_task_output(artifact_dir, task_key, receipt=None):
    art_path = artifact_dir / f"task-{task_key}.json"
    if art_path.is_file():
        try:
            parsed = json.loads(art_path.read_text(encoding="utf-8"))
            if isinstance(parsed, dict):
                return parsed
        except Exception:
            pass
    rec = receipt if isinstance(receipt, dict) else {}
    out = {
        "summary": str(rec.get("summary") or f"Restored completed task '{task_key}' from mission state."),
        "changedFiles": list(rec.get("changedFiles") or []),
        "verificationResults": "restored",
        "skillReceipt": "restored",
        "escalations": "None",
    }
    if isinstance(rec.get("verificationChecks"), list):
        out["verificationChecks"] = copy.deepcopy(rec["verificationChecks"])
    return out


def normalize_ticket(raw_ticket, default_id="T-FLOW"):
    if isinstance(raw_ticket, dict) and raw_ticket.get("id") and raw_ticket.get("goal"):
        t = dict(raw_ticket)
        t.setdefault("title", str(t["goal"])[:120])
        t.setdefault("source", {"type": "manual", "ref": "workflow-args"})
        t.setdefault("acceptanceCriteria", [f"Deliver requested change: {t['title']}"])
        t.setdefault("nonGoals", [])
        t.setdefault("constraints", [])
        t.setdefault("riskHints", [])
        t.setdefault("openQuestions", [])
        return t
    text = str(raw_ticket or "").strip() or "Implement requested engineering change."
    title = text.splitlines()[0].strip()[:120]
    return {
        "id": default_id,
        "title": title,
        "source": {"type": "manual", "ref": "workflow-args"},
        "goal": text,
        "acceptanceCriteria": [f"Deliver requested change cleanly and pass all verification checks: {title}"],
        "nonGoals": [],
        "constraints": [],
        "riskHints": [],
        "openQuestions": [],
    }


def format_ticket_block(ticket):
    lines = [
        f"Ticket ID: {ticket['id']}",
        f"Title: {ticket['title']}",
        f"Goal: {ticket['goal']}",
        "Acceptance Criteria:",
    ]
    for ac in ticket.get("acceptanceCriteria", []):
        lines.append(f"  - {ac}")
    if ticket.get("nonGoals"):
        lines.append("Non-Goals:")
        for ng in ticket["nonGoals"]:
            lines.append(f"  - {ng}")
    if ticket.get("constraints"):
        lines.append("Constraints:")
        for c in ticket["constraints"]:
            lines.append(f"  - {c}")
    if ticket.get("riskHints"):
        lines.append("Risk Hints: " + ", ".join(ticket["riskHints"]))
    return "\n".join(lines)


def format_redteam_mode_instruction(redteam_mode):
    if redteam_mode == "static-plus-repro":
        return (
            "RedTeam Mode: static-plus-repro — perform adversarial static code/design review AND "
            "isolated read-only reproduction probes where safe; cite exact commands and outputs."
        )
    return (
        "RedTeam Mode: static — perform strict static adversarial analysis only; "
        "do NOT execute mutating probes or modify workspace files."
    )


def resolve_slot_cfg(wf_args, slot_name, default_agent, default_model="inherit"):
    slots = wf_args.get("slots") if isinstance(wf_args, dict) else None
    cfg = slots.get(slot_name) if isinstance(slots, dict) else None
    agent_name = default_agent
    model_tier = default_model
    if isinstance(cfg, dict):
        if isinstance(cfg.get("agent"), str) and cfg["agent"].strip():
            agent_name = cfg["agent"].strip()
        cand_model = cfg.get("agyModelTier") or cfg.get("model")
        if isinstance(cand_model, str) and cand_model.strip().lower() in VALID_AGY_MODELS:
            model_tier = cand_model.strip().lower()
    return {"agent": agent_name, "model": model_tier}


def compute_plan_digest(plan):
    canonical = json.dumps(plan, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _normalize_boundary(raw):
    trimmed = str(raw or "").strip().replace("\\", "/")
    if not trimmed:
        return ""
    norm = posixpath.normpath(trimmed)
    return norm[:-1] if len(norm) > 1 and norm.endswith("/") else norm


def _is_unsafe_path(raw):
    if not isinstance(raw, str) or "\0" in raw or "\n" in raw or "\r" in raw:
        return True
    trimmed = raw.strip().replace("\\", "/")
    if not trimmed or trimmed.startswith("/") or trimmed.startswith("~") or re.match(r"^[A-Za-z]:", trimmed):
        return True
    if re.search(r"(?:^|[,{])(?:/|~|[A-Za-z]:)", trimmed):
        return True
    if re.search(r"(?:^|[/,{])\.{2}(?:$|[/,}])", trimmed):
        return True
    if re.search(r"(?:^|[/,{])\.git(?:$|[/,}])", trimmed):
        return True
    norm = _normalize_boundary(trimmed)
    if not norm or norm in (".", "..") or norm.startswith("/") or norm.startswith("~") or re.match(r"^[A-Za-z]:", norm):
        return True
    if re.search(r"(?:^|[/,{])\.{2}(?:$|[/,}])", norm):
        return True
    if re.search(r"(?:^|[/,{])\.git(?:$|[/,}])", norm):
        return True
    return False


def _is_ignored_runtime_path(rel_path):
    norm = _normalize_boundary(rel_path)
    return (
        norm == ".agents/ticket-flow-state"
        or norm.startswith(".agents/ticket-flow-state/")
        or norm == ".pi/subagents"
        or norm.startswith(".pi/subagents/")
    )


def validate_plan_sync(
    plan,
    max_dynamic_skills=4,
    cwd=None,
    trusted=False,
    validate_skills_against_catalog=False,
):
    effective_cwd = os.path.abspath(cwd) if isinstance(cwd, str) and cwd.strip() else os.getcwd()
    res = _call_node_bridge(
        "_bridge_validate_plan",
        {
            "plan": plan,
            "cwd": effective_cwd,
            "trusted": bool(trusted is True),
            "maxDynamicSkills": _parse_bounded_int(max_dynamic_skills, 4, 1, 16),
            "validateSkillsAgainstCatalog": bool(validate_skills_against_catalog is True),
        },
    )
    return {
        "ok": bool(res.get("ok")),
        "errors": list(res.get("errors") or []),
        "errorDetails": list(res.get("errorDetails") or []),
        "warnings": list(res.get("warnings") or []),
        "topoLayers": list(res.get("topoLayers") or []),
        "planDigest": str(res.get("planDigest") or ""),
    }


def match_skills_for_workspace(
    cwd,
    trusted=False,
    affected_files=None,
    risk_hints=None,
    roles=None,
    max_per_role=4,
):
    res = _call_node_bridge(
        "_bridge_match_skills",
        {
            "cwd": os.path.abspath(cwd),
            "trusted": bool(trusted is True),
            "affectedFiles": [str(f).strip() for f in (affected_files or []) if isinstance(f, str) and f.strip()],
            "riskHints": [str(h).strip() for h in (risk_hints or []) if isinstance(h, str) and h.strip()],
            "roles": [str(r).strip() for r in (roles or []) if isinstance(r, str) and r.strip()],
            "maxPerRole": _parse_bounded_int(max_per_role, 4, 1, 16),
        },
    )
    return {
        "matchResult": res.get("matchResult") if isinstance(res.get("matchResult"), dict) else {"candidates": [], "conflicts": [], "warnings": []},
        "partition": res.get("partition") if isinstance(res.get("partition"), dict) else {},
        "enforceMandatoryRead": bool(res.get("enforceMandatoryRead", True)),
        "injectedBlockPreview": str(res.get("injectedBlockPreview") or ""),
        "catalogSummary": str(res.get("catalogSummary") or ""),
    }


def render_role_skills(
    cwd,
    requests,
    trusted=False,
    enforce_mandatory_read=True,
    fallback_injected_block="",
    injected_skills_by_role=None,
    native_skills_by_role=None,
):
    norm_reqs = []
    for req in requests or []:
        if not isinstance(req, dict):
            continue
        req_id = str(req.get("id") or "").strip()
        if not req_id:
            continue
        norm_reqs.append(
            {
                "id": req_id,
                "role": str(req.get("role") or "worker").strip(),
                "mandatory": [str(s).strip() for s in (req.get("mandatory") or []) if isinstance(s, str) and s.strip()],
                "optional": [str(s).strip() for s in (req.get("optional") or []) if isinstance(s, str) and s.strip()],
                "selected": [str(s).strip() for s in (req.get("selected") or []) if isinstance(s, str) and s.strip()],
            }
        )
    is_trusted = bool(trusted is True)
    res = _call_node_bridge(
        "_bridge_render_role_skills",
        {
            "cwd": os.path.abspath(cwd),
            "trusted": is_trusted,
            "enforceMandatoryRead": bool(enforce_mandatory_read),
            "fallbackInjectedBlock": str(fallback_injected_block or "") if is_trusted else "",
            "injectedSkillsByRole": injected_skills_by_role if isinstance(injected_skills_by_role, dict) else None,
            "nativeSkillsByRole": native_skills_by_role if isinstance(native_skills_by_role, dict) else None,
            "requests": norm_reqs,
        },
    )
    return {
        "enforceMandatoryRead": bool(res.get("enforceMandatoryRead", enforce_mandatory_read)),
        "rendered": dict(res.get("rendered") or {}),
        "missingById": dict(res.get("missingById") or {}),
    }


def build_plan_skill_requests(plan):
    reqs = []
    for t in (plan.get("tasks") or []) if isinstance(plan, dict) else []:
        if not isinstance(t, dict) or not t.get("key"):
            continue
        sk = t.get("skills") if isinstance(t.get("skills"), dict) else {}
        reqs.append(
            {
                "id": f"task:{t['key']}",
                "role": str(t.get("agentSlot") or "worker"),
                "mandatory": list(sk.get("mandatory") or []),
                "optional": list(sk.get("optional") or []),
                "selected": [],
            }
        )
    rp = plan.get("reviewPlan") if isinstance(plan, dict) and isinstance(plan.get("reviewPlan"), dict) else {}
    reqs.append(
        {
            "id": "reviewer",
            "role": "reviewer",
            "mandatory": ["evidence-review"],
            "optional": [],
            "selected": list(rp.get("reviewerSkills") or []),
        }
    )
    reqs.append(
        {
            "id": "redteam",
            "role": "redteam",
            "mandatory": ["redteam-protocol"],
            "optional": [],
            "selected": list(rp.get("redteamSkills") or []),
        }
    )
    reqs.append(
        {
            "id": "auto-integrator",
            "role": "integrator",
            "mandatory": [],
            "optional": [],
            "selected": [],
        }
    )
    reqs.append(
        {
            "id": "worker-fallback",
            "role": "worker",
            "mandatory": [],
            "optional": [],
            "selected": [],
        }
    )
    return reqs


def check_boundaries_via_bridge(cwd, boundaries, paths):
    res = _call_node_bridge(
        "_bridge_check_boundaries",
        {
            "cwd": os.path.abspath(cwd),
            "boundaries": [str(b) for b in (boundaries or [])],
            "paths": [str(p) for p in (paths or [])],
        },
    )
    return {
        "ok": bool(res.get("ok")),
        "violations": list(res.get("violations") or []),
        "unsafePaths": list(res.get("unsafePaths") or []),
    }


def extract_affected_files_from_context(context_md, cwd=None, *, include_directory_rules=False):
    text = str(context_md or "")
    if not text.strip():
        return []
    cleaned_text = URL_RE.sub(" ", text)
    real_cwd = os.path.realpath(cwd) if isinstance(cwd, str) and cwd.strip() else None

    raw_candidates = []
    for m in BACKTICK_TOKEN_RE.finditer(cleaned_text):
        tok = m.group(1).strip()
        if not tok or any(ch.isspace() for ch in tok):
            continue
        raw_candidates.append(tok)
    for m in BARE_PATH_RE.finditer(cleaned_text):
        raw_candidates.append(m.group(1).strip())

    out = []
    seen = set()
    for raw in raw_candidates:
        cand = raw.strip().rstrip(".,;:!?")
        if len(cand) >= 2 and (cand[0], cand[-1]) in (('"', '"'), ("'", "'"), ("(", ")")):
            cand = cand[1:-1]
        # Keep literal route segments such as [id]/page.ts and src/[id].
        if re.fullmatch(r"\[[^\[\]]+\]", cand) and ("/" in cand or "." in cand):
            cand = cand[1:-1]
        if not cand or "://" in cand or "@" in cand:
            continue
        cand = LINE_SUFFIX_RE.sub("", cand)
        cand = cand.replace("\\", "/")
        while cand.startswith("./"):
            cand = cand[2:]
        if not cand or _is_unsafe_path(cand):
            continue
        norm = _normalize_boundary(cand)
        if not norm or norm in (".", "..") or _is_ignored_runtime_path(norm):
            continue

        base = posixpath.basename(norm)
        looks_like_file = bool(FILE_EXT_RE.search(base) or base in KNOWN_EXTENSIONLESS_FILES)
        exists_in_cwd = False
        if real_cwd:
            target = os.path.join(real_cwd, norm)
            real_target = os.path.realpath(target)
            try:
                inside = os.path.commonpath([real_cwd, real_target]) == real_cwd and real_target != real_cwd
            except ValueError:
                inside = False
            if not inside:
                continue
            exists_in_cwd = os.path.exists(target)

        directory_rule = "/" in norm and (include_directory_rules or (base.startswith("[") and base.endswith("]")))
        if not looks_like_file and not exists_in_cwd and not directory_rule:
            continue
        if norm not in seen:
            seen.add(norm)
            out.append(norm)
            if len(out) >= 64:
                break
    return out


FAST_GLOB_CHAR_RE = re.compile(r"[*?{}]")
# Consume a run of candidate characters, then split only top-level commas.
FAST_BARE_GLOB_RE = re.compile(
    r"(?<![A-Za-z0-9_./:@\\-])"
    r"([A-Za-z0-9_./*?\[\]{},-]+)"
)
FAST_WRITE_ALLOW_RE = re.compile(
    r"(?<![不勿未非])(?:只可|仅可|只能|仅能|只允许|仅允许|只限|仅限|只|仅)\s*(?:写入|修改|编辑|改动|变更|更新|改|写)"
    r"|(?<![不勿未非])(?:允许写入|允许修改|可写范围|写入范围|可写文件)\s*(?:[:：=为是]|仅限|限于)?"
    r"|\bonly\s+(?:modify|write(?:\s+to)?|edit|change|touch|update)\b"
    r"|\b(?:modify|write(?:\s+to)?|edit|change|touch|update)\s+only\b"
    r"|\brestrict(?:ed|ing)?\s+(?:writes?|edits?|changes?|modifications?)\s+to\b"
    r"|\b(?:limit(?:ed)?|scope(?:d)?)\s+(?:writes?|edits?|changes?|modifications?)\s+to\b"
    r"|\b(?:allowed|permitted)\s+(?:writable|write)\s+(?:files?|paths?|scope|boundaries)\b(?:\s*[:=])?"
    r"|(?<!non-)(?<!non )(?<!un)\b(?:writable\s*files?|write\s*boundaries|write\s*scope)\s*[:=]"
    r"|(?<!non-)(?<!non )(?<!un)\bwritable\s*:",
    re.IGNORECASE,
)
FAST_WRITE_ALLOW_SUFFIX_RE = re.compile(
    r"\b(?:modify|write(?:\s+to)?|edit|change|touch|update)\s+([^;；。\n]{1,240}?)\s+only\b",
    re.IGNORECASE,
)
FAST_WRITE_FORBID_RE = re.compile(
    r"(?:不要|不得|禁止|不可|不能|严禁|切勿|勿|请勿|不允许)\s*(?:写入|修改|编辑|改动|变更|触碰|动|改|写)"
    r"|(?:只读|仅供阅读|仅供参考|仅作参考|只供参考|不可写)"
    r"|\b(?:do\s+not|don['’]t|never|must\s+not|cannot|can['’]t|forbid(?:den)?|prohibit(?:ed)?)\s+(?:modify|write(?:\s+to)?|edit|change|touch|update)\b"
    r"|\b(?:forbidden|denied|disallowed|excluded)\s*(?:files?|paths?|patterns?|boundaries|scope)?\s*[:=]"
    r"|\b(?:read[- ]?only|reference[- ]?only|for\s+reference(?:\s+only)?|non[- ]?writable)\b",
    re.IGNORECASE,
)
FAST_NO_WRITES_RE = re.compile(
    r"(?:禁止|不得|不要|严禁|不可|不能|不允许)\s*(?:写入|修改|编辑|改动|变更)\s*任何文件"
    r"|\b(?:do\s+not|don['’]t|never|must\s+not)\s+(?:modify|write(?:\s+to)?|edit|change)\s+any\s+files?\b"
    r"|\bno\s+(?:file\s+)?(?:writes?|edits?|modifications?)\s+(?:allowed|permitted)\b",
    re.IGNORECASE,
)
FAST_CLAUSE_DELIMITERS = ";；。，,(（【\n"
FAST_MD_HEADING_RE = re.compile(r"^\s*#{1,6}\s+(.+?)\s*$")
FAST_CTX_READONLY_HEADING_RE = re.compile(
    r"(?:read[- ]?only|reference[- ]?only|reference\s+files?|non[- ]?writable|do\s+not\s+(?:modify|edit|write)"
    r"|仅供阅读|仅供参考|仅作参考|只读|不可写|禁止修改)",
    re.IGNORECASE,
)
FAST_CTX_WRITABLE_HEADING_RE = re.compile(
    r"(?:writable\s+files?|write\s+boundar|files?\s+to\s+(?:modify|edit|change|update)|target\s+files?"
    r"|可写文件|允许写入|允许修改|修改范围|待修改)",
    re.IGNORECASE,
)
FAST_CTX_READONLY_LINE_RE = re.compile(
    r"(?:\bread[- ]?only\b|\breference[- ]?only\b|\bfor\s+reference(?:\s+only)?\b|\bnon[- ]?writable\b"
    r"|\bdo\s+not\s+(?:modify|edit|write)\b|仅供阅读|仅供参考|仅作参考|只读|不可写|禁止修改|不要修改)",
    re.IGNORECASE,
)
FAST_CTX_WRITABLE_LINE_RE = re.compile(
    r"(?:(?<!non-)(?<!non )(?<!un)\bwritable\b|(?<![不勿未非])(?:可写|允许修改|允许写入))",
    re.IGNORECASE,
)


def _split_scope_tokens(text, delimiters=","):
    """Keep nested brace alternatives together without expanding them."""
    start = depth = 0
    for i, char in enumerate(text):
        if char == "{":
            depth += 1
        elif char == "}":
            if not depth:
                return
            depth -= 1
        elif not depth and char in delimiters:
            yield text[start:i]
            start = i + 1
    if not depth:
        yield text[start:]


def _extract_scope_paths_from_text(text, cwd=None, allow_globs=False):
    raw_text = str(text or "")
    if not raw_text.strip():
        return []
    if not allow_globs:
        return extract_affected_files_from_context(raw_text, cwd=cwd)

    cleaned = URL_RE.sub(" ", raw_text)
    glob_candidates = []

    def collect_glob(match):
        tok = match.group(1).strip()
        if not FAST_GLOB_CHAR_RE.search(tok) or not FAST_BARE_GLOB_RE.fullmatch(tok):
            return match.group(0)
        plain_parts = []
        for part in _split_scope_tokens(tok):
            if FAST_GLOB_CHAR_RE.search(part):
                glob_candidates.append((part, match.re is BACKTICK_TOKEN_RE))
                plain_parts.append(" ")
            else:
                plain_parts.append(part)
        return ",".join(plain_parts)

    # Do not also interpret the fixed prefix of a glob as a directory rule.
    plain = BACKTICK_TOKEN_RE.sub(collect_glob, cleaned)
    plain = FAST_BARE_GLOB_RE.sub(collect_glob, plain)
    out = extract_affected_files_from_context(plain, cwd=cwd, include_directory_rules=True)
    seen = set(out)

    for raw, is_backtick in glob_candidates:
        cand = raw.rstrip(".")
        if not cand or "://" in cand or "@" in cand:
            continue
        cand = cand.replace("\\", "/")
        while cand.startswith("./"):
            cand = cand[2:]
        if not cand or _is_unsafe_path(cand):
            continue
        if not is_backtick:
            # Avoid matching Markdown emphasis like `**bold**` as a glob
            if (
                "/" not in cand
                and not re.search(r"\*\.[A-Za-z][A-Za-z0-9]{0,9}$", cand)
                and not re.fullmatch(r"[A-Za-z0-9_-]+\.\*", cand)
                and not (FILE_EXT_RE.search(cand) and any(c in cand for c in "?{"))
                and not (".{" in cand and cand.endswith("}"))
            ):
                continue
        norm = _normalize_boundary(cand)
        if not norm or norm in (".", "..") or _is_ignored_runtime_path(norm):
            continue
        if norm not in seen:
            seen.add(norm)
            out.append(norm)
            if len(out) >= 64:
                break
    return out


def _parse_write_restriction_lines(lines, cwd=None, allow_positive=True):
    allowed = []
    forbidden = []
    no_writes = False
    for entry in lines or []:
        if not isinstance(entry, str) or not entry.strip():
            continue
        for line in entry.splitlines():
            if not line.strip():
                continue
            if FAST_NO_WRITES_RE.search(line):
                no_writes = True

            forbid_spans = [(m.start(), m.end(), "forbid") for m in FAST_WRITE_FORBID_RE.finditer(line)]
            allow_spans = []
            if allow_positive:
                for m in FAST_WRITE_ALLOW_RE.finditer(line):
                    if any(not (m.end() <= fs or m.start() >= fe) for fs, fe, _ in forbid_spans):
                        continue
                    allow_spans.append((m.start(), m.end(), "allow"))

            spans = sorted(forbid_spans + allow_spans, key=lambda x: (x[0], x[1]))
            for idx, (start, end, kind) in enumerate(spans):
                next_start = spans[idx + 1][0] if idx + 1 < len(spans) else len(line)
                after_seg = line[end:next_start].lstrip(" \t:：=")
                if kind == "allow":
                    for p in _extract_scope_paths_from_text(after_seg, cwd=cwd, allow_globs=True):
                        if p not in allowed:
                            allowed.append(p)
                else:
                    found_after = _extract_scope_paths_from_text(after_seg, cwd=cwd, allow_globs=True)
                    if found_after:
                        for p in found_after:
                            if p not in forbidden:
                                forbidden.append(p)
                    else:
                        prev_end = spans[idx - 1][1] if idx > 0 else 0
                        before_seg = line[prev_end:start]
                        parts = list(_split_scope_tokens(before_seg, FAST_CLAUSE_DELIMITERS))
                        clause = parts[-1] if parts else ""
                        for p in _extract_scope_paths_from_text(clause, cwd=cwd, allow_globs=True):
                            if p not in forbidden:
                                forbidden.append(p)

            if allow_positive:
                for m in FAST_WRITE_ALLOW_SUFFIX_RE.finditer(line):
                    if any(not (m.end() <= fs or m.start() >= fe) for fs, fe, _ in forbid_spans):
                        continue
                    for p in _extract_scope_paths_from_text(m.group(1), cwd=cwd, allow_globs=True):
                        if p not in allowed:
                            allowed.append(p)

    forbidden_set = set(forbidden)
    allowed = [p for p in allowed if p not in forbidden_set]
    return {"allowed": allowed, "forbidden": forbidden, "noWrites": no_writes}


def _split_context_writable_and_related(context_md, cwd=None):
    ctx_writable = []
    ctx_readonly = []
    ctx_neutral = []
    section = "neutral"

    for raw_line in str(context_md or "").splitlines():
        heading_m = FAST_MD_HEADING_RE.match(raw_line)
        if heading_m:
            heading_text = heading_m.group(1)
            if FAST_CTX_READONLY_HEADING_RE.search(heading_text):
                section = "readonly"
            elif FAST_CTX_WRITABLE_HEADING_RE.search(heading_text):
                section = "writable"
            else:
                section = "neutral"
            continue

        paths = _extract_scope_paths_from_text(raw_line, cwd=cwd, allow_globs=True)
        if not paths:
            continue
        has_ro = bool(FAST_CTX_READONLY_LINE_RE.search(raw_line))
        has_wr = bool(FAST_CTX_WRITABLE_LINE_RE.search(raw_line))
        if has_ro and not has_wr:
            target = ctx_readonly
        elif has_wr and not has_ro:
            target = ctx_writable
        elif section == "readonly":
            target = ctx_readonly
        elif section == "writable":
            target = ctx_writable
        else:
            target = ctx_neutral

        for p in paths:
            if p not in target:
                target.append(p)

    return ctx_writable, ctx_readonly, ctx_neutral


def match_paths_against_patterns(cwd, patterns, candidate_paths, fail_closed=False, *, candidates_are_rules=False):
    """Deterministically matches concrete candidate paths against exact/prefix/glob patterns.

    Uses the canonical Node bridge (`check_boundaries_via_bridge`) whenever glob patterns
    are present so JS `matchesWriteBoundary` / `globToRegExp` remains the single source of truth.
    """
    norm_patterns = []
    for raw_pat in patterns or []:
        if not isinstance(raw_pat, str) or not raw_pat.strip():
            continue
        norm_p = _normalize_boundary(raw_pat)
        if norm_p and not _is_unsafe_path(norm_p) and norm_p not in norm_patterns:
            norm_patterns.append(norm_p)

    norm_candidates = []
    for raw_c in candidate_paths or []:
        if not isinstance(raw_c, str) or not raw_c.strip():
            continue
        norm_c = _normalize_boundary(raw_c)
        if norm_c and norm_c not in norm_candidates:
            norm_candidates.append(norm_c)

    if not norm_patterns or not norm_candidates:
        return {"ok": True, "matched": [], "unmatched": list(norm_candidates), "error": ""}

    exact_or_prefix = [p for p in norm_patterns if not FAST_GLOB_CHAR_RE.search(p)]
    glob_patterns = [p for p in norm_patterns if FAST_GLOB_CHAR_RE.search(p)]

    matched = []
    remaining = []
    for cand in norm_candidates:
        if any(cand == b or cand.startswith(b + "/") for b in exact_or_prefix):
            matched.append(cand)
        else:
            remaining.append(cand)

    if not remaining or not glob_patterns:
        return {"ok": True, "matched": matched, "unmatched": remaining, "error": ""}

    # A name from Git such as src/[id]/index.ts is always a concrete path.
    concrete_remaining = []
    for cand in remaining:
        if candidates_are_rules and FAST_GLOB_CHAR_RE.search(cand):
            if cand in norm_patterns:
                matched.append(cand)
        else:
            concrete_remaining.append(cand)

    if not concrete_remaining:
        matched_set = set(matched)
        return {
            "ok": True,
            "matched": matched,
            "unmatched": [c for c in norm_candidates if c not in matched_set],
            "error": "",
        }

    eff_cwd = cwd if (isinstance(cwd, str) and cwd.strip()) else os.getcwd()
    try:
        chk = check_boundaries_via_bridge(eff_cwd, norm_patterns, concrete_remaining)
    except Exception as exc:
        if fail_closed:
            return {
                "ok": False,
                "matched": [],
                "unmatched": list(norm_candidates),
                "error": f"Failed to evaluate read-only/forbidden patterns {norm_patterns} via boundary bridge (fail-closed): {exc}",
            }
        matched_set = set(matched)
        return {
            "ok": True,
            "matched": matched,
            "unmatched": [c for c in norm_candidates if c not in matched_set],
            "error": "",
        }

    violated_set = set()
    for v in chk.get("violations") or []:
        if isinstance(v, dict) and isinstance(v.get("path"), str):
            violated_set.add(_normalize_boundary(v["path"]))
    unsafe_set = {_normalize_boundary(u) for u in (chk.get("unsafePaths") or []) if isinstance(u, str)}

    for cand in concrete_remaining:
        if cand not in violated_set and cand not in unsafe_set:
            matched.append(cand)

    matched_set = set(matched)
    return {
        "ok": True,
        "matched": matched,
        "unmatched": [c for c in norm_candidates if c not in matched_set],
        "error": "",
    }


def _filter_uncovered_paths(paths, writable_files, cwd=None):
    if not paths:
        return []
    if not writable_files:
        return list(dict.fromkeys(paths))
    res = match_paths_against_patterns(cwd, writable_files, paths, fail_closed=False)
    return list(dict.fromkeys(res["unmatched"]))


def _exclude_forbidden_paths(paths, forbidden_patterns, cwd=None, *, candidates_are_rules=False):
    if not paths or not forbidden_patterns:
        return list(paths or [])
    res = match_paths_against_patterns(cwd, forbidden_patterns, paths, candidates_are_rules=candidates_are_rules)
    matched_set = set(res["matched"])
    forbidden_set = set(forbidden_patterns)
    return [p for p in paths if p not in matched_set and p not in forbidden_set]


def derive_fast_scope_files(wf_args, ticket, context_md, affected_files, cwd=None):
    base_affected = list(
        dict.fromkeys(
            _normalize_boundary(f)
            for f in (affected_files or [])
            if isinstance(f, str) and f.strip()
        )
    )
    base_affected = [f for f in base_affected if f]

    # Always parse ticket/arg forbidden restrictions so exclusions apply across ALL priorities
    t_dict = ticket if isinstance(ticket, dict) else {}
    c_parsed = _parse_write_restriction_lines(t_dict.get("constraints") or [], cwd=cwd, allow_positive=True)
    g_parsed = _parse_write_restriction_lines(
        [t_dict.get("goal")] if isinstance(t_dict.get("goal"), str) else [],
        cwd=cwd,
        allow_positive=True,
    )
    ng_parsed = _parse_write_restriction_lines(t_dict.get("nonGoals") or [], cwd=cwd, allow_positive=False)

    arg_forbidden = []
    if isinstance(wf_args, dict):
        for arg_key in ("forbiddenFiles", "deniedWriteBoundaries", "relatedFiles"):
            raw_list = wf_args.get(arg_key)
            if isinstance(raw_list, list):
                for item in raw_list:
                    if isinstance(item, str) and item.strip():
                        norm = _normalize_boundary(item)
                        if norm and norm not in arg_forbidden:
                            arg_forbidden.append(norm)

    ticket_forbidden = list(
        dict.fromkeys(arg_forbidden + c_parsed["forbidden"] + g_parsed["forbidden"] + ng_parsed["forbidden"])
    )

    if any(parsed["noWrites"] for parsed in (c_parsed, g_parsed, ng_parsed)):
        return {
            "affectedFiles": base_affected,
            "writableFiles": [],
            "relatedFiles": list(dict.fromkeys(base_affected + ticket_forbidden)),
            "writeScopeEnforced": True,
            "source": "ticket_constraint",
        }

    # Priority (a): explicit wf_args writableFiles / writeBoundaries
    has_explicit_arg = isinstance(wf_args, dict) and (
        ("writableFiles" in wf_args and isinstance(wf_args.get("writableFiles"), list))
        or ("writeBoundaries" in wf_args and isinstance(wf_args.get("writeBoundaries"), list))
    )
    if has_explicit_arg:
        raw_explicit = []
        if isinstance(wf_args.get("writableFiles"), list):
            raw_explicit.extend(wf_args.get("writableFiles"))
        if isinstance(wf_args.get("writeBoundaries"), list):
            raw_explicit.extend(wf_args.get("writeBoundaries"))
        writable_files = list(
            dict.fromkeys(
                _normalize_boundary(p)
                for p in raw_explicit
                if isinstance(p, str) and p.strip()
            )
        )
        writable_files = [p for p in writable_files if p]
        if ticket_forbidden:
            writable_files = _exclude_forbidden_paths(writable_files, ticket_forbidden, cwd=cwd, candidates_are_rules=True)
        uncovered = _filter_uncovered_paths(base_affected, writable_files, cwd=cwd)
        matched_forbidden_affected = (
            match_paths_against_patterns(cwd, ticket_forbidden, base_affected, fail_closed=False)["matched"]
            if ticket_forbidden
            else []
        )
        related_files = list(dict.fromkeys(uncovered + matched_forbidden_affected + ticket_forbidden))
        concrete_writable = [
            p for p in writable_files if not FAST_GLOB_CHAR_RE.search(p) and not _is_unsafe_path(p)
        ]
        all_affected = list(dict.fromkeys(base_affected + concrete_writable))
        return {
            "affectedFiles": all_affected,
            "writableFiles": writable_files,
            "relatedFiles": related_files,
            "writeScopeEnforced": True,
            "source": "explicit",
        }

    # Priority (b): ticket constraints / goal / nonGoals write restrictions
    ticket_allowed = list(c_parsed["allowed"] if c_parsed["allowed"] else g_parsed["allowed"])
    if ticket_forbidden:
        ticket_allowed = _exclude_forbidden_paths(ticket_allowed, ticket_forbidden, cwd=cwd, candidates_are_rules=True)

    if ticket_allowed:
        writable_files = list(dict.fromkeys(ticket_allowed))
        uncovered = _filter_uncovered_paths(base_affected, writable_files, cwd=cwd)
        matched_forbidden_affected = (
            match_paths_against_patterns(cwd, ticket_forbidden, base_affected, fail_closed=False)["matched"]
            if ticket_forbidden
            else []
        )
        related_files = list(dict.fromkeys(uncovered + matched_forbidden_affected + ticket_forbidden))
        concrete_writable = [
            p for p in writable_files if not FAST_GLOB_CHAR_RE.search(p) and not _is_unsafe_path(p)
        ]
        all_affected = list(dict.fromkeys(base_affected + concrete_writable))
        return {
            "affectedFiles": all_affected,
            "writableFiles": writable_files,
            "relatedFiles": related_files,
            "writeScopeEnforced": True,
            "source": "ticket_constraint",
        }

    # Priority (c): Scout context_md writable vs read-only separation (plus negative-only ticket constraints)
    ctx_writable, ctx_readonly, _ = _split_context_writable_and_related(context_md, cwd=cwd)
    all_forbidden_patterns = list(dict.fromkeys(ticket_forbidden + ctx_readonly))
    if ctx_writable:
        writable_files = _exclude_forbidden_paths(ctx_writable, all_forbidden_patterns, cwd=cwd, candidates_are_rules=True)
        matched_forbidden_affected = (
            match_paths_against_patterns(cwd, all_forbidden_patterns, base_affected, fail_closed=False)["matched"]
            if all_forbidden_patterns
            else []
        )
        related_files = list(
            dict.fromkeys(
                _filter_uncovered_paths(base_affected, writable_files, cwd=cwd)
                + matched_forbidden_affected
                + ticket_forbidden
                + [p for p in ctx_readonly if p not in writable_files]
            )
        )
        return {
            "affectedFiles": base_affected,
            "writableFiles": writable_files,
            "relatedFiles": related_files,
            "writeScopeEnforced": True,
            "source": "scout",
        }

    if ctx_readonly or ticket_forbidden:
        writable_files = _exclude_forbidden_paths(base_affected, all_forbidden_patterns, cwd=cwd)
        matched_forbidden_affected = (
            match_paths_against_patterns(cwd, all_forbidden_patterns, base_affected, fail_closed=False)["matched"]
            if all_forbidden_patterns
            else []
        )
        related_files = list(
            dict.fromkeys(
                matched_forbidden_affected
                + ticket_forbidden
                + ctx_readonly
            )
        )
        return {
            "affectedFiles": base_affected,
            "writableFiles": writable_files,
            "relatedFiles": related_files,
            "writeScopeEnforced": bool(writable_files or ctx_readonly),
            "source": "scout" if (writable_files or ctx_readonly) else "unscoped",
        }

    # Priority (d): default — all scouted affectedFiles are writable; empty means unscoped (safe paths only)
    if base_affected:
        return {
            "affectedFiles": base_affected,
            "writableFiles": list(base_affected),
            "relatedFiles": [],
            "writeScopeEnforced": True,
            "source": "scout",
        }

    return {
        "affectedFiles": [],
        "writableFiles": [],
        "relatedFiles": [],
        "writeScopeEnforced": False,
        "source": "unscoped",
    }


def extract_non_empty_escalation(res):
    if not isinstance(res, dict):
        return ""
    raw = res.get("escalations")
    if raw is None or isinstance(raw, bool):
        return ""
    if isinstance(raw, list):
        parts = []
        for item in raw:
            s = str(item or "").strip()
            if s and not NONE_ESCALATION_RE.fullmatch(s):
                parts.append(s)
        return "; ".join(parts)
    text = str(raw).strip()
    if not text or NONE_ESCALATION_RE.fullmatch(text):
        return ""
    return text


def _normalize_verify_command(cmd):
    return " ".join(str(cmd or "").strip().split())


def _audit_command_results(label, commands, text):
    """Associate each legacy result with its own command, never a neighbouring exit code."""
    names = {_normalize_verify_command(cmd): cmd for cmd in commands}
    # Prefer the longest command when one is a prefix of another. Command text
    # (e.g. node -e "process.exit(1)") must not be interpreted as its result.
    alternatives = [r"[ \t]+".join(map(re.escape, name.split())) for name in sorted(names, key=len, reverse=True)]
    pattern = re.compile(
        r"(?<![\w./-])(?:" + "|".join(alternatives) + r")(?=$|[\s;,：:\)\]\}\"'\x60|—–。，；!?！？])"
    )
    matches = list(pattern.finditer(text))
    overall = _analyze_verification_text(pattern.sub(" ", text))
    by_command = {}
    for i, match in enumerate(matches):
        cmd = names[_normalize_verify_command(match.group())]
        end = matches[i + 1].start() if i + 1 < len(matches) else len(text)
        result = re.split(r"[\r\n;；。]", text[match.end():end], maxsplit=1)[0].strip(" \t\x60'\":：,，-")
        audit = _analyze_verification_text(result)
        # A bare mention (including a planned command) is not a successful run.
        if audit["failed"]:
            status = "failed"
        elif audit["unverified"] or not (
            audit["hasExplicitZeroExit"] or re.search(r"\b(?:passed|ok|success(?:ful)?)\b|通过|成功", result, re.I)
        ):
            status = "unverified"
        else:
            status = "passed"
        record = {
            "command": cmd,
            "status": status,
            "exitCode": None if status == "unverified" else audit["exitCode"],
            "evidence": (result or "command mentioned without a result")[:500],
        }
        # Do not allow a repeated success to hide a failure or an ambiguous result.
        prev = by_command.get(cmd)
        if not prev or status == "failed" or prev["status"] == "passed":
            by_command[cmd] = record

    checks = [
        by_command.get(cmd, {
            "command": cmd, "status": "unverified", "exitCode": None,
            "evidence": "missing per-command verification result",
        })
        for cmd in commands
    ]
    missing = [c["command"] for c in checks if c["status"] == "unverified"]
    failed = [c["command"] for c in checks if c["status"] == "failed"]
    status, error = "passed", None
    if failed or overall["failed"]:
        status = "failed"
        reason = ", ".join(failed) or overall["failReason"]
        error = f"Task '{label}' failed verification: {reason}"
    elif missing or overall["unverified"] or (len(commands) > 1 and VERIFICATION_PARTIAL_EXEC_RE.search(text)):
        status = "unverified"
        reason = ", ".join(missing) or overall["unverifiedReason"] or "partial execution reported"
        error = f"Task '{label}' verification incomplete: {reason}. Provide per-command verificationChecks."
    return {
        "ok": status == "passed", "status": status, "error": error,
        "checks": checks, "unverifiedCommands": missing,
    }


def _analyze_verification_text(text):
    raw = str(text or "").strip()
    if not raw:
        return {
            "failed": False,
            "failReason": None,
            "unverified": True,
            "unverifiedReason": "empty verificationResults",
            "exitCode": None,
            "hasExplicitZeroExit": False,
        }

    nonzero_exit = None
    saw_zero_exit = False
    for m in VERIFICATION_EXIT_CODE_RE.finditer(raw):
        val_str = next((g for g in m.groups() if g is not None), None)
        if val_str is None:
            continue
        try:
            code = int(val_str)
        except ValueError:
            continue
        if code != 0:
            if nonzero_exit is None:
                nonzero_exit = code
        else:
            saw_zero_exit = True

    if nonzero_exit is not None:
        return {
            "failed": True,
            "failReason": f"non-zero exit code {nonzero_exit}",
            "unverified": False,
            "unverifiedReason": None,
            "exitCode": nonzero_exit,
            "hasExplicitZeroExit": False,
        }

    masked_nonzero = VERIFICATION_NEGATED_NONZERO_RE.sub(" ", raw)
    nz_match = VERIFICATION_NONZERO_EXIT_TEXT_RE.search(masked_nonzero)
    if nz_match:
        return {
            "failed": True,
            "failReason": f"failure indicator '{nz_match.group(0).strip()}'",
            "unverified": False,
            "unverifiedReason": None,
            "exitCode": None,
            "hasExplicitZeroExit": False,
        }

    masked_fail = VERIFICATION_BENIGN_ZERO_RE.sub(" ", raw)
    fail_match = (
        VERIFICATION_FAILURE_EN_RE.search(masked_fail)
        or VERIFICATION_FAILURE_CASE_SENSITIVE_RE.search(masked_fail)
        or VERIFICATION_FAILURE_ZH_RE.search(masked_fail)
    )
    if fail_match:
        return {
            "failed": True,
            "failReason": f"failure indicator '{fail_match.group(0).strip()}'",
            "unverified": False,
            "unverifiedReason": None,
            "exitCode": None,
            "hasExplicitZeroExit": saw_zero_exit,
        }

    if VERIFICATION_UNVERIFIED_EXACT_RE.fullmatch(raw):
        return {
            "failed": False,
            "failReason": None,
            "unverified": True,
            "unverifiedReason": f"unverified/skipped verificationResults '{raw[:80]}'",
            "exitCode": 0 if saw_zero_exit else None,
            "hasExplicitZeroExit": saw_zero_exit,
        }

    masked_skip = VERIFICATION_BENIGN_SKIPPED_RE.sub(" ", raw)
    unv_match = VERIFICATION_UNVERIFIED_PHRASE_RE.search(masked_skip)
    if unv_match:
        return {
            "failed": False,
            "failReason": None,
            "unverified": True,
            "unverifiedReason": f"unverified/skipped verificationResults '{unv_match.group(0).strip()}'",
            "exitCode": 0 if saw_zero_exit else None,
            "hasExplicitZeroExit": saw_zero_exit,
        }

    return {
        "failed": False,
        "failReason": None,
        "unverified": False,
        "unverifiedReason": None,
        "exitCode": 0 if saw_zero_exit else None,
        "hasExplicitZeroExit": saw_zero_exit,
    }


def audit_worker_verification(task_key, res, required_commands=None):
    label = str(task_key or "worker")
    req_cmds = []
    seen_req = set()
    for c in (required_commands or []):
        if isinstance(c, str) and c.strip():
            s = c.strip()
            norm = _normalize_verify_command(s)
            if norm not in seen_req:
                seen_req.add(norm)
                req_cmds.append(s)

    if not isinstance(res, dict):
        return {
            "ok": False,
            "status": "failed",
            "error": f"Task '{label}' returned malformed worker result (expected object, got {type(res).__name__}).",
            "checks": [
                {"command": cmd, "status": "unverified", "exitCode": None, "evidence": "malformed worker result"}
                for cmd in req_cmds
            ],
            "unverifiedCommands": list(req_cmds),
        }

    raw_text = res.get("verificationResults")
    text = raw_text.strip() if isinstance(raw_text, str) else ""
    text_audit = _analyze_verification_text(text)

    has_checks_field = "verificationChecks" in res and res.get("verificationChecks") is not None
    raw_checks = res.get("verificationChecks")

    if has_checks_field:
        if not isinstance(raw_checks, list):
            return {
                "ok": False,
                "status": "failed",
                "error": f"Task '{label}' returned malformed verificationChecks (expected list, got {type(raw_checks).__name__}).",
                "checks": [
                    {"command": cmd, "status": "unverified", "exitCode": None, "evidence": "malformed verificationChecks"}
                    for cmd in req_cmds
                ],
                "unverifiedCommands": list(req_cmds),
            }

        if len(raw_checks) > 0:
            normalized_checks = []
            failed_details = []
            incomplete_passed_details = []
            checks_by_norm = {}
            reported_unverified = []
            passed_count = 0

            for idx, item in enumerate(raw_checks):
                if not isinstance(item, dict):
                    err_msg = f"verificationChecks[{idx}] is not an object"
                    normalized_checks.append(
                        {"command": f"(invalid-check-{idx})", "status": "failed", "exitCode": None, "evidence": err_msg}
                    )
                    failed_details.append(err_msg)
                    continue

                cmd = str(item.get("command") or "").strip()
                raw_status = item.get("status")
                raw_exit = item.get("exitCode")
                ev = str(item.get("evidence") or "").strip()

                if not cmd:
                    err_msg = f"verificationChecks[{idx}] missing command"
                    normalized_checks.append(
                        {"command": f"(missing-command-{idx})", "status": "failed", "exitCode": None, "evidence": err_msg}
                    )
                    failed_details.append(err_msg)
                    continue

                if not isinstance(raw_status, str) or raw_status not in VALID_VERIFICATION_CHECK_STATUSES:
                    err_msg = f"command '{cmd}' has invalid status {raw_status!r}"
                    normalized_checks.append(
                        {"command": cmd, "status": "failed", "exitCode": None, "evidence": err_msg}
                    )
                    failed_details.append(err_msg)
                    continue

                exit_code = None
                exit_invalid = False
                if raw_exit is not None:
                    if isinstance(raw_exit, int) and not isinstance(raw_exit, bool):
                        exit_code = raw_exit
                    else:
                        exit_invalid = True

                effective_status = raw_status
                fail_reason = None
                if exit_invalid:
                    effective_status = "failed"
                    fail_reason = f"command '{cmd}' has invalid exitCode {raw_exit!r}"
                elif exit_code is not None and exit_code != 0:
                    effective_status = "failed"
                    fail_reason = f"command '{cmd}' exited with code {exit_code}"
                elif effective_status == "failed":
                    fail_reason = f"command '{cmd}' reported status='failed'"
                    if ev:
                        fail_reason += f" ({ev[:160]})"
                elif effective_status == "passed":
                    ev_audit = _analyze_verification_text(ev) if ev else None
                    if ev_audit is not None and ev_audit["failed"]:
                        effective_status = "failed"
                        if exit_code is None and ev_audit["exitCode"] is not None:
                            exit_code = ev_audit["exitCode"]
                        fail_reason = f"command '{cmd}' evidence contradicted passed status ({ev_audit['failReason']})"
                    else:
                        missing_proof = []
                        if exit_code is None:
                            missing_proof.append("missing exitCode (expected 0)")
                        if not ev:
                            missing_proof.append("missing verification evidence")
                        elif ev_audit is not None and ev_audit["unverified"]:
                            missing_proof.append(f"unverified evidence ({ev_audit['unverifiedReason']})")
                        if missing_proof:
                            effective_status = "unverified"
                            proof_note = "; ".join(missing_proof)
                            ev = f"{ev} ({proof_note})" if ev else proof_note
                            incomplete_passed_details.append(
                                f"command '{cmd}' marked passed without required proof ({proof_note})"
                            )

                rec = {
                    "command": cmd,
                    "status": effective_status,
                    "exitCode": exit_code,
                    "evidence": ev[:500],
                }
                normalized_checks.append(rec)
                norm_cmd = _normalize_verify_command(cmd)
                prev = checks_by_norm.get(norm_cmd)
                if prev is None or effective_status == "failed" or (prev["status"] != "failed" and effective_status == "passed"):
                    checks_by_norm[norm_cmd] = rec

                if effective_status == "failed":
                    failed_details.append(fail_reason or f"command '{cmd}' failed")
                elif effective_status in ("unverified", "skipped"):
                    if cmd not in reported_unverified:
                        reported_unverified.append(cmd)
                elif effective_status == "passed":
                    passed_count += 1

            req_unverified = []
            for req_cmd in req_cmds:
                matched = checks_by_norm.get(_normalize_verify_command(req_cmd))
                if matched is None:
                    normalized_checks.append(
                        {
                            "command": req_cmd,
                            "status": "unverified",
                            "exitCode": None,
                            "evidence": "missing from verificationChecks",
                        }
                    )
                    req_unverified.append(req_cmd)
                elif matched["status"] in ("unverified", "skipped"):
                    req_unverified.append(req_cmd)

            all_unverified = list(dict.fromkeys(req_unverified + reported_unverified))

            if failed_details or text_audit["failed"]:
                reasons = list(failed_details)
                if text_audit["failed"]:
                    reasons.append(f"verificationResults indicated failure ({text_audit['failReason']}): {text[:240]}")
                return {
                    "ok": False,
                    "status": "failed",
                    "error": f"Task '{label}' failed verification: " + "; ".join(reasons),
                    "checks": normalized_checks,
                    "unverifiedCommands": all_unverified,
                }

            if req_unverified or incomplete_passed_details:
                err_parts = []
                if incomplete_passed_details:
                    err_parts.extend(incomplete_passed_details)
                missing_only = [
                    c for c in req_unverified
                    if not any(f"command '{c}' marked passed without required proof" in d for d in incomplete_passed_details)
                ]
                if missing_only:
                    err_parts.append(f"required verification command(s) unverified/skipped: {', '.join(missing_only)}")
                return {
                    "ok": False,
                    "status": "unverified",
                    "error": f"Task '{label}' verification incomplete: " + "; ".join(err_parts),
                    "checks": normalized_checks,
                    "unverifiedCommands": all_unverified,
                }

            if not req_cmds and reported_unverified and passed_count == 0:
                return {
                    "ok": False,
                    "status": "unverified",
                    "error": f"Task '{label}' reported only unverified/skipped verificationChecks: {', '.join(reported_unverified)}",
                    "checks": normalized_checks,
                    "unverifiedCommands": all_unverified,
                }

            return {
                "ok": True,
                "status": "passed",
                "error": None,
                "checks": normalized_checks,
                "unverifiedCommands": all_unverified,
            }

        # Explicit empty verificationChecks: []
        if text_audit["failed"]:
            checks = (
                [{"command": cmd, "status": "failed", "exitCode": text_audit["exitCode"], "evidence": text[:500]} for cmd in req_cmds]
                if req_cmds
                else [{"command": "(worker verificationResults)", "status": "failed", "exitCode": text_audit["exitCode"], "evidence": text[:500]}]
            )
            return {
                "ok": False,
                "status": "failed",
                "error": f"Task '{label}' reported verification failure ({text_audit['failReason']}): {text[:300]}",
                "checks": checks,
                "unverifiedCommands": [],
            }
        if req_cmds:
            checks = [
                {"command": cmd, "status": "unverified", "exitCode": None, "evidence": "empty verificationChecks"}
                for cmd in req_cmds
            ]
            return {
                "ok": False,
                "status": "unverified",
                "error": f"Task '{label}' provided empty verificationChecks for required command(s): {', '.join(req_cmds)}",
                "checks": checks,
                "unverifiedCommands": list(req_cmds),
            }

    # Unstructured / legacy verificationResults path
    if len(req_cmds) > 1 or (req_cmds and VERIFICATION_PARTIAL_EXEC_RE.search(text)):
        return _audit_command_results(label, req_cmds, text)

    if text_audit["failed"]:
        checks = (
            [{"command": cmd, "status": "failed", "exitCode": text_audit["exitCode"], "evidence": text[:500]} for cmd in req_cmds]
            if req_cmds
            else [{"command": "(worker verificationResults)", "status": "failed", "exitCode": text_audit["exitCode"], "evidence": text[:500]}]
        )
        return {
            "ok": False,
            "status": "failed",
            "error": f"Task '{label}' reported verification failure ({text_audit['failReason']}): {text[:300]}",
            "checks": checks,
            "unverifiedCommands": [],
        }

    if text_audit["unverified"]:
        if req_cmds:
            checks = [
                {
                    "command": cmd,
                    "status": "unverified",
                    "exitCode": None,
                    "evidence": text[:500] or "missing verificationResults",
                }
                for cmd in req_cmds
            ]
            return {
                "ok": False,
                "status": "unverified",
                "error": f"Task '{label}' left required verification command(s) unverified ({text_audit['unverifiedReason']}): {', '.join(req_cmds)}",
                "checks": checks,
                "unverifiedCommands": list(req_cmds),
            }
        return {
            "ok": True,
            "status": "unverified",
            "error": None,
            "checks": [
                {
                    "command": "(worker verificationResults)",
                    "status": "unverified",
                    "exitCode": None,
                    "evidence": text[:500] or "missing verificationResults",
                }
            ],
            "unverifiedCommands": [],
        }

    inferred_exit = 0 if text_audit["hasExplicitZeroExit"] else None

    checks = (
        [{"command": cmd, "status": "passed", "exitCode": inferred_exit, "evidence": text[:500]} for cmd in req_cmds]
        if req_cmds
        else [{"command": "(worker verificationResults)", "status": "passed", "exitCode": inferred_exit, "evidence": text[:500]}]
    )
    return {
        "ok": True,
        "status": "passed",
        "error": None,
        "checks": checks,
        "unverifiedCommands": [],
    }


def build_verification_summary(
    task_receipts,
    host_gate_res=None,
    trusted=False,
    extra_verifications=None,
    task_outputs=None,
    plan=None,
):
    if not isinstance(host_gate_res, dict) or host_gate_res.get("skipped") is True:
        host_gates = {
            "status": "unverified",
            "skipped": True,
            "trusted": bool(trusted),
            "results": [],
        }
    else:
        host_gates = {
            "status": "passed" if host_gate_res.get("ok") else "failed",
            "skipped": False,
            "trusted": bool(trusted),
            "results": list(host_gate_res.get("results") or []),
        }
        if host_gate_res.get("failedCommand"):
            host_gates["failedCommand"] = host_gate_res["failedCommand"]
        if host_gate_res.get("error"):
            host_gates["error"] = host_gate_res["error"]

    plan_verify_by_key = {}
    if isinstance(plan, dict) and isinstance(plan.get("tasks"), list):
        for t in plan["tasks"]:
            if isinstance(t, dict) and isinstance(t.get("key"), str):
                plan_verify_by_key[t["key"]] = list(t.get("verifyCommands") or [])

    worker_verification = {}
    for k, rec in (task_receipts or {}).items():
        if not isinstance(rec, dict):
            continue
        v_status = rec.get("verificationStatus")
        v_checks = rec.get("verificationChecks")
        if v_status not in ("passed", "failed", "unverified") or not isinstance(v_checks, list):
            t_out = (task_outputs or {}).get(k) if isinstance(task_outputs, dict) else None
            if isinstance(t_out, dict):
                fallback_audit = audit_worker_verification(k, t_out, required_commands=plan_verify_by_key.get(k))
                v_status = fallback_audit["status"]
                v_checks = fallback_audit["checks"]
            else:
                v_status = "unverified"
                v_checks = []
        failed_cmds = [
            c["command"] for c in v_checks if isinstance(c, dict) and c.get("status") == "failed" and c.get("command")
        ]
        unverified_cmds = [
            c["command"]
            for c in v_checks
            if isinstance(c, dict) and c.get("status") in ("unverified", "skipped") and c.get("command")
        ]
        worker_verification[str(k)] = {
            "status": v_status,
            "checks": list(v_checks),
            "failedCommands": failed_cmds,
            "unverifiedCommands": unverified_cmds,
        }

    for k, audit in (extra_verifications or {}).items():
        if not isinstance(audit, dict):
            continue
        v_checks = list(audit.get("checks") or [])
        v_status = audit.get("status") if audit.get("status") in ("passed", "failed", "unverified") else "unverified"
        failed_cmds = [
            c["command"] for c in v_checks if isinstance(c, dict) and c.get("status") == "failed" and c.get("command")
        ]
        unverified_cmds = [
            c["command"]
            for c in v_checks
            if isinstance(c, dict) and c.get("status") in ("unverified", "skipped") and c.get("command")
        ]
        worker_verification[str(k)] = {
            "status": v_status,
            "checks": v_checks,
            "failedCommands": failed_cmds,
            "unverifiedCommands": unverified_cmds,
        }

    worker_statuses = [entry["status"] for entry in worker_verification.values()]
    if host_gates["status"] == "failed" or "failed" in worker_statuses:
        overall_status = "failed"
    elif "unverified" in worker_statuses or (not worker_statuses and host_gates["status"] == "unverified"):
        overall_status = "unverified"
    elif host_gates["status"] == "passed":
        overall_status = "passed"
    else:
        overall_status = "passed_worker_only"

    return {
        "status": overall_status,
        "hostGates": host_gates,
        "workerVerification": worker_verification,
    }


def check_worker_result_failure(task_key, res, required_commands=None):
    label = str(task_key or "worker")
    if not isinstance(res, dict):
        return f"Task '{label}' returned malformed worker result (expected object, got {type(res).__name__})."
    if res.get("branchStatus") == "failed":
        detail = str(res.get("summary") or res.get("verificationResults") or "").strip()
        suffix = f": {detail}" if detail else ""
        return f"Task '{label}' reported branchStatus='failed'{suffix}"
    esc = extract_non_empty_escalation(res)
    if esc:
        return f"Task '{label}' raised escalation (fail-closed): {esc}"
    v_audit = audit_worker_verification(label, res, required_commands=required_commands)
    if not v_audit["ok"]:
        return v_audit["error"]
    return None


def _parse_git_status_z(raw_bytes):
    """Parses `git status --porcelain -z -uall` into list of (xy, path, orig_path_or_None)."""
    records = []
    tokens = (raw_bytes or b"").split(b"\x00")
    i = 0
    n = len(tokens)
    while i < n:
        tok = tokens[i]
        i += 1
        if not tok or len(tok) < 4:
            continue
        xy = tok[:2].decode("ascii", errors="replace")
        rel_path = tok[3:].decode("utf-8", errors="replace")
        orig_path = None
        if ("R" in xy or "C" in xy) and i < n:
            orig_path = tokens[i].decode("utf-8", errors="replace")
            i += 1
        records.append((xy, rel_path, orig_path))
    return records


def _hash_workspace_file(real_cwd, rel_path):
    norm = _normalize_boundary(rel_path)
    if not norm or _is_unsafe_path(norm):
        return "unsafe"
    candidate = os.path.join(real_cwd, norm)
    if os.path.islink(candidate):
        try:
            return f"symlink:{os.readlink(candidate)}"
        except OSError:
            return "symlink:unreadable"
    real_target = os.path.realpath(candidate)
    try:
        inside = os.path.commonpath([real_cwd, real_target]) == real_cwd
    except ValueError:
        inside = False
    if not inside:
        return "outside"
    if not os.path.exists(real_target):
        return "missing"
    if os.path.isdir(real_target):
        return "dir"
    try:
        h = hashlib.sha256()
        with open(real_target, "rb") as fh:
            while True:
                chunk = fh.read(65536)
                if not chunk:
                    break
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return "unreadable"


def _text_has_conflict_markers(text):
    # Require a complete conflict block structure:
    #   <<<<<<< [label]  ->  [||||||| base]  ->  =======[ws]  ->  >>>>>>> [label]
    # Prevents false positives on single-line blockquote markers (e.g. `>>>>>>> Note`)
    # or Setext Markdown headings (`=======`).
    state = 0  # 0=outside, 1=saw <<<<<<<, 2=saw ======= after <<<<<<<
    for raw_line in str(text or "").splitlines():
        line = raw_line.rstrip("\r")
        if state == 0:
            if CONFLICT_START_RE.match(line):
                state = 1
        elif state == 1:
            if CONFLICT_MID_RE.match(line):
                state = 2
            elif CONFLICT_START_RE.match(line) or CONFLICT_BASE_RE.match(line):
                state = 1
            elif CONFLICT_END_RE.match(line):
                state = 0
        else:
            if CONFLICT_END_RE.match(line):
                return True
            if CONFLICT_START_RE.match(line):
                state = 1
    return False


def scan_workspace_conflict_markers(cwd, *, before_snap=None, target_paths=None):
    offending = set()
    candidates = []
    seen_candidates = set()
    real_cwd = os.path.realpath(cwd)
    has_git_dir = os.path.exists(os.path.join(real_cwd, ".git"))

    def _add_candidate(rel):
        norm = _normalize_boundary(rel)
        if not norm or _is_unsafe_path(norm) or _is_ignored_runtime_path(norm):
            return
        if norm not in seen_candidates:
            seen_candidates.add(norm)
            candidates.append(norm)

    if isinstance(before_snap, dict) and before_snap.get("gitError"):
        return {
            "ok": False,
            "files": [],
            "error": f"Pre-task snapshot recorded git error during conflict-marker scan (fail-closed): {before_snap['gitError']}",
        }

    try:
        proc = subprocess.run(
            ["git", "status", "--porcelain", "-z", "-uall"],
            cwd=cwd,
            shell=False,
            capture_output=True,
            timeout=30,
        )
    except Exception as exc:
        return {
            "ok": False,
            "files": [],
            "error": f"git status failed during conflict-marker scan (fail-closed): {exc}",
        }

    if proc.returncode != 0:
        err_text = (proc.stderr or proc.stdout or b"").decode("utf-8", errors="replace").strip()
        if "not a git repository" in err_text.lower() and not has_git_dir:
            if isinstance(before_snap, dict) and before_snap.get("isGit"):
                return {
                    "ok": False,
                    "files": [],
                    "error": "Git repository state changed unexpectedly during conflict-marker scan (fail-closed).",
                }
            return {"ok": True, "files": [], "error": ""}
        return {
            "ok": False,
            "files": [],
            "error": f"git status failed during conflict-marker scan (fail-closed): {err_text or f'exit code {proc.returncode}'}",
        }

    if isinstance(before_snap, dict) and not before_snap.get("isGit"):
        return {
            "ok": False,
            "files": [],
            "error": "Git repository state changed unexpectedly during conflict-marker scan (fail-closed).",
        }

    before_entries = before_snap.get("entries") or {} if isinstance(before_snap, dict) else None
    scoped_to_targets_only = before_snap is None and target_paths is not None

    for xy, rel_path, _ in _parse_git_status_z(proc.stdout):
        norm = _normalize_boundary(rel_path)
        if not norm or _is_unsafe_path(norm) or _is_ignored_runtime_path(norm):
            continue
        # Always report all unmerged index paths globally, regardless of before_snap / target_paths.
        if xy in UNMERGED_GIT_CODES:
            offending.add(norm)
            continue
        if scoped_to_targets_only:
            continue
        if "D" in xy and not os.path.exists(os.path.join(real_cwd, norm)):
            continue
        if before_entries is not None:
            prev = before_entries.get(norm)
            if isinstance(prev, dict) and prev.get("hash") == _hash_workspace_file(real_cwd, norm):
                continue
        _add_candidate(norm)

    # Also inspect files modified in commits created since before_snap (blocks `git commit` bypass!)
    if isinstance(before_snap, dict):
        before_head = str(before_snap.get("head") or "")
        after_head = get_git_head(cwd)
        if after_head != before_head:
            if before_head and not after_head:
                return {
                    "ok": False,
                    "files": sorted(offending),
                    "error": f"Git HEAD became unreadable/missing during conflict-marker scan (was {before_head}; fail-closed).",
                }
            diff_cmd = (
                ["git", "diff", "--name-only", "-z", f"{before_head}..HEAD"]
                if before_head
                else ["git", "ls-tree", "-r", "--name-only", "-z", "HEAD"]
            )
            try:
                diff_proc = subprocess.run(
                    diff_cmd,
                    cwd=cwd,
                    shell=False,
                    capture_output=True,
                    timeout=30,
                )
            except Exception as exc:
                return {
                    "ok": False,
                    "files": sorted(offending),
                    "error": f"Failed to inspect committed files during conflict-marker scan (fail-closed): {exc}",
                }
            if diff_proc.returncode != 0:
                err_detail = (diff_proc.stderr or diff_proc.stdout or b"").decode("utf-8", errors="replace").strip()
                return {
                    "ok": False,
                    "files": sorted(offending),
                    "error": (
                        f"Git commit diff inspection failed during conflict-marker scan "
                        f"(exit {diff_proc.returncode}; fail-closed): {err_detail}"
                    ),
                }
            if diff_proc.stdout:
                for raw_tok in diff_proc.stdout.split(b"\x00"):
                    if not raw_tok:
                        continue
                    _add_candidate(raw_tok.decode("utf-8", errors="replace"))

    if target_paths is not None:
        for raw_tp in target_paths:
            if isinstance(raw_tp, str) and raw_tp.strip():
                _add_candidate(raw_tp)

    for norm in candidates:
        if norm in offending:
            continue
        full = os.path.join(real_cwd, norm)
        if os.path.islink(full):
            continue
        real_file = os.path.realpath(full)
        try:
            inside = os.path.commonpath([real_cwd, real_file]) == real_cwd and real_file != real_cwd
        except ValueError:
            inside = False
        if not inside or not os.path.isfile(real_file):
            continue
        try:
            if os.path.getsize(real_file) > MAX_CONFLICT_SCAN_BYTES:
                continue
            raw = Path(real_file).read_bytes()
        except OSError:
            continue
        if b"\x00" in raw:
            continue
        text = raw.decode("utf-8", errors="replace")
        if _text_has_conflict_markers(text):
            offending.add(norm)

    return {"ok": True, "files": sorted(offending), "error": ""}


def snapshot_workspace_files(cwd):
    real_cwd = os.path.realpath(cwd)
    has_git_dir = os.path.exists(os.path.join(real_cwd, ".git"))
    git_error = ""
    try:
        proc = subprocess.run(
            ["git", "status", "--porcelain", "-z", "-uall"],
            cwd=cwd,
            shell=False,
            capture_output=True,
            timeout=30,
        )
    except Exception as exc:
        proc = None
        git_error = str(exc)

    if proc is not None and proc.returncode == 0:
        head = get_git_head(cwd)
        entries = {}
        for xy, rel_path, orig_path in _parse_git_status_z(proc.stdout):
            norm = _normalize_boundary(rel_path)
            if norm and not _is_ignored_runtime_path(norm):
                entries[norm] = {
                    "status": xy,
                    "hash": _hash_workspace_file(real_cwd, norm),
                }
            if orig_path:
                orig_norm = _normalize_boundary(orig_path)
                if orig_norm and not _is_ignored_runtime_path(orig_norm):
                    entries[orig_norm] = {
                        "status": f"orig:{xy}",
                        "hash": _hash_workspace_file(real_cwd, orig_norm),
                    }
        return {"isGit": True, "head": head, "entries": entries, "gitError": ""}

    if proc is not None and proc.returncode != 0:
        err_text = (proc.stderr or proc.stdout or b"").decode("utf-8", errors="replace").strip()
        if has_git_dir or "not a git repository" not in err_text.lower():
            git_error = err_text or f"git status exited with code {proc.returncode}"

    # Non-Git fallback: snapshot regular workspace files
    entries = {}
    skip_dirs = {".git", "node_modules", ".pi"}
    for root, dirs, files in os.walk(real_cwd):
        dirs[:] = [d for d in dirs if d not in skip_dirs]
        rel_root = os.path.relpath(root, real_cwd).replace("\\", "/")
        for fname in files:
            rel = fname if rel_root == "." else f"{rel_root}/{fname}"
            norm = _normalize_boundary(rel)
            if not norm or _is_ignored_runtime_path(norm):
                continue
            entries[norm] = {"status": "fs", "hash": _hash_workspace_file(real_cwd, norm)}
    return {"isGit": False, "head": "", "entries": entries, "gitError": git_error}


def verify_serial_write_boundaries(cwd, before_snap, allowed_boundaries, reported_changed_files=None):
    after_snap = snapshot_workspace_files(cwd)

    if after_snap.get("gitError"):
        return {
            "ok": False,
            "changedFiles": [],
            "actualChangedFiles": [],
            "violations": [
                {
                    "path": ".",
                    "reason": f"Git status failed during write-boundary verification (fail-closed): {after_snap['gitError']}",
                }
            ],
        }

    if bool((before_snap or {}).get("isGit")) != bool(after_snap.get("isGit")):
        return {
            "ok": False,
            "changedFiles": [],
            "actualChangedFiles": [],
            "violations": [
                {
                    "path": ".",
                    "reason": "Git repository state changed unexpectedly during task execution (fail-closed).",
                }
            ],
        }

    changed = set()

    before_entries = (before_snap or {}).get("entries") or {}
    after_entries = after_snap.get("entries") or {}

    for path_key in set(before_entries.keys()) | set(after_entries.keys()):
        if _is_ignored_runtime_path(path_key):
            continue
        if before_entries.get(path_key) != after_entries.get(path_key):
            changed.add(path_key)

    before_head = str((before_snap or {}).get("head") or "")
    after_head = str(after_snap.get("head") or "")
    if after_snap.get("isGit") and after_head != before_head:
        if before_head and not after_head:
            return {
                "ok": False,
                "changedFiles": sorted(changed),
                "actualChangedFiles": sorted(changed),
                "violations": [
                    {
                        "path": ".",
                        "reason": f"Git HEAD became unreadable/missing after task execution (was {before_head}; fail-closed).",
                    }
                ],
            }
        if before_head:
            diff_cmd = ["git", "diff", "--name-only", "-z", f"{before_head}..HEAD"]
        else:
            diff_cmd = ["git", "ls-tree", "-r", "--name-only", "-z", "HEAD"]
        try:
            proc = subprocess.run(diff_cmd, cwd=cwd, shell=False, capture_output=True, timeout=30)
        except Exception as exc:
            return {
                "ok": False,
                "changedFiles": sorted(changed),
                "actualChangedFiles": sorted(changed),
                "violations": [
                    {
                        "path": ".",
                        "reason": f"Failed to inspect committed changes via {' '.join(diff_cmd)} (fail-closed): {exc}",
                    }
                ],
            }
        if proc.returncode != 0:
            err_detail = (proc.stderr or proc.stdout or b"").decode("utf-8", errors="replace").strip()
            return {
                "ok": False,
                "changedFiles": sorted(changed),
                "actualChangedFiles": sorted(changed),
                "violations": [
                    {
                        "path": ".",
                        "reason": f"Git commit diff inspection failed (exit {proc.returncode}; fail-closed): {err_detail}",
                    }
                ],
            }
        if proc.stdout:
            for raw_tok in proc.stdout.split(b"\x00"):
                if not raw_tok:
                    continue
                p = _normalize_boundary(raw_tok.decode("utf-8", errors="replace"))
                if p and not _is_ignored_runtime_path(p):
                    changed.add(p)

    # Ground-truth workspace content edits (before folding in reported changedFiles).
    # Exclude pre-existing dirty files whose on-disk content hash did not change (e.g., staging/committing unchanged text).
    real_cwd = os.path.realpath(cwd)
    actual_changed = set()
    for p in changed:
        if p in before_entries:
            b_hash = before_entries[p].get("hash")
            a_hash = after_entries[p].get("hash") if p in after_entries else _hash_workspace_file(real_cwd, p)
            if b_hash is not None and a_hash == b_hash:
                continue
        actual_changed.add(p)
    actual_changed_sorted = sorted(actual_changed)

    for raw_rep in reported_changed_files or []:
        if not isinstance(raw_rep, str) or not raw_rep.strip():
            continue
        cleaned = raw_rep.strip()
        if _is_ignored_runtime_path(cleaned):
            continue
        changed.add(cleaned)

    changed_sorted = sorted(changed)
    if not changed_sorted:
        return {"ok": True, "changedFiles": [], "actualChangedFiles": actual_changed_sorted, "violations": []}

    bounds = [str(b) for b in (allowed_boundaries or []) if isinstance(b, str) and b.strip()]
    if not bounds:
        violations = [
            {"path": p, "reason": "No writeBoundaries permitted for this task (empty writeBoundaries)."}
            for p in changed_sorted
        ]
        return {
            "ok": False,
            "changedFiles": changed_sorted,
            "actualChangedFiles": actual_changed_sorted,
            "violations": violations,
        }

    chk = check_boundaries_via_bridge(cwd, bounds, changed_sorted)
    violations = list(chk.get("violations") or [])
    for u in chk.get("unsafePaths") or []:
        if not any(isinstance(v, dict) and v.get("path") == u for v in violations):
            violations.append({"path": u, "reason": f"Unsafe path '{u}'"})
    ok = bool(chk.get("ok")) and len(violations) == 0
    return {
        "ok": ok,
        "changedFiles": changed_sorted,
        "actualChangedFiles": actual_changed_sorted,
        "violations": violations,
    }


def get_git_head(cwd):
    try:
        proc = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            cwd=cwd,
            shell=False,
            capture_output=True,
            text=True,
            timeout=15,
        )
        return proc.stdout.strip() if proc.returncode == 0 else ""
    except Exception:
        return ""


def _unescape_git_path(raw):
    s = raw.strip()
    if len(s) >= 2 and s.startswith('"') and s.endswith('"'):
        inner = s[1:-1]
        out = bytearray()
        i = 0
        n = len(inner)
        while i < n:
            if inner[i] == "\\" and i + 1 < n:
                nxt = inner[i + 1]
                if nxt in "01234567" and i + 3 < n and all(c in "01234567" for c in inner[i + 1 : i + 4]):
                    out.append(int(inner[i + 1 : i + 4], 8))
                    i += 4
                    continue
                esc_map = {"n": b"\n", "r": b"\r", "t": b"\t", "\\": b"\\", '"': b'"'}
                if nxt in esc_map:
                    out.extend(esc_map[nxt])
                else:
                    out.extend(nxt.encode("utf-8"))
                i += 2
            else:
                out.extend(inner[i].encode("utf-8"))
                i += 1
        return out.decode("utf-8", errors="replace")
    return s


def _strip_patch_prefix(raw, prefixes):
    unquoted = _unescape_git_path(raw)
    if not unquoted or unquoted == "/dev/null":
        return None
    for pfx in prefixes:
        if unquoted.startswith(pfx):
            return unquoted[len(pfx) :]
    return unquoted


def _split_quoted_token(s):
    if not s.startswith('"'):
        parts = s.split(None, 1)
        return parts[0], (parts[1] if len(parts) > 1 else "")
    i = 1
    n = len(s)
    while i < n:
        if s[i] == "\\" and i + 1 < n:
            i += 2
            continue
        if s[i] == '"':
            return s[: i + 1], s[i + 1 :].lstrip()
        i += 1
    return s, ""


def _parse_diff_git_header(line):
    rest = line[len("diff --git ") :].strip()
    if not rest:
        return []
    if rest.startswith('"'):
        left, rem = _split_quoted_token(rest)
        right, _ = _split_quoted_token(rem) if rem else ("", "")
    elif ' "b/' in rest:
        idx = rest.find(' "b/')
        left = rest[:idx]
        right = rest[idx + 1 :]
    elif rest.startswith("a/") and " b/" in rest:
        splits = []
        pos = 0
        while True:
            idx = rest.find(" b/", pos)
            if idx == -1:
                break
            splits.append((rest[:idx], rest[idx + 1 :]))
            pos = idx + 1
        chosen = None
        for l_cand, r_cand in splits:
            if l_cand[2:] == r_cand[2:]:
                chosen = (l_cand, r_cand)
                break
        left, right = chosen if chosen else splits[0]
    else:
        parts = rest.split(None, 1)
        left = parts[0]
        right = parts[1] if len(parts) > 1 else ""
    out = []
    for raw, pfx in ((left, ("a/",)), (right, ("b/",))):
        p = _strip_patch_prefix(raw, pfx)
        if p:
            out.append(p)
    return out


def _analyze_patch_text(patch_text):
    paths = []
    seen = set()

    def _add(p):
        if p and p != "/dev/null" and p not in seen:
            seen.add(p)
            paths.append(p)

    old_rem = 0
    new_rem = 0
    in_binary = False
    in_diff_git = False
    saw_binary = False
    saw_minus = False
    saw_plus = False
    saw_hunk = False
    has_bare_unified = False

    for line in str(patch_text or "").splitlines():
        if line.startswith("diff --git "):
            old_rem = 0
            new_rem = 0
            in_binary = False
            in_diff_git = True
            saw_binary = False
            saw_minus = False
            saw_plus = False
            saw_hunk = False
            for p in _parse_diff_git_header(line):
                _add(p)
            continue

        if in_binary:
            if line == "":
                in_binary = False
                continue
            if line.startswith(("--- ", "+++ ")):
                in_binary = False
            else:
                continue

        if old_rem > 0 or new_rem > 0:
            if line.startswith(" ") or line == "":
                old_rem = max(0, old_rem - 1)
                new_rem = max(0, new_rem - 1)
                continue
            if line.startswith("-"):
                old_rem = max(0, old_rem - 1)
                continue
            if line.startswith("+"):
                new_rem = max(0, new_rem - 1)
                continue
            if line.startswith("\\"):
                continue
            old_rem = 0
            new_rem = 0

        if line == "GIT binary patch":
            in_binary = True
            saw_binary = True
            in_diff_git = False
            continue
        m_hunk = HUNK_HEADER_RE.match(line)
        if m_hunk:
            old_rem = int(m_hunk.group(2)) if m_hunk.group(2) is not None else 1
            new_rem = int(m_hunk.group(4)) if m_hunk.group(4) is not None else 1
            saw_hunk = True
            continue
        if line.startswith("--- "):
            if not in_diff_git or saw_minus or saw_hunk or saw_binary:
                has_bare_unified = True
            saw_minus = True
            raw = line[4:]
            if not raw.startswith('"') and "\t" in raw:
                raw = raw.split("\t", 1)[0]
            _add(_strip_patch_prefix(raw, ("a/",)))
            continue
        if line.startswith("+++ "):
            if not in_diff_git or saw_plus or saw_hunk or saw_binary:
                has_bare_unified = True
            saw_plus = True
            raw = line[4:]
            if not raw.startswith('"') and "\t" in raw:
                raw = raw.split("\t", 1)[0]
            _add(_strip_patch_prefix(raw, ("b/",)))
            continue
        for hdr in ("rename from ", "rename to ", "copy from ", "copy to "):
            if line.startswith(hdr):
                _add(_unescape_git_path(line[len(hdr) :]))
                break

    return {"paths": paths, "hasBareUnified": has_bare_unified}


def _git_apply_numstat_paths(cwd, patch_path):
    try:
        proc = subprocess.run(
            ["git", "apply", "--numstat", "-z", patch_path],
            cwd=cwd,
            shell=False,
            capture_output=True,
            timeout=60,
        )
    except Exception as exc:
        return {"ok": False, "paths": [], "error": f"git apply --numstat -z failed to execute: {exc}"}
    if proc.returncode != 0:
        err_text = ((proc.stderr or b"") + b"\n" + (proc.stdout or b"")).decode("utf-8", errors="replace").strip()[-2000:]
        return {"ok": False, "paths": [], "error": f"git apply --numstat -z rejected patch (exit {proc.returncode}): {err_text}"}

    raw = proc.stdout or b""
    tokens = raw.split(b"\x00")
    paths = []
    seen = set()

    def _add_bytes(p_bytes):
        p = p_bytes.decode("utf-8", errors="replace")
        if p and p not in seen:
            seen.add(p)
            paths.append(p)

    i = 0
    n = len(tokens)
    while i < n:
        tok = tokens[i]
        i += 1
        if not tok:
            continue
        parts = tok.split(b"\t", 2)
        if len(parts) < 3:
            return {"ok": False, "paths": [], "error": f"Malformed git apply --numstat -z record: {tok!r}"}
        path_part = parts[2]
        if path_part == b"":
            if i + 1 < n:
                _add_bytes(tokens[i])
                _add_bytes(tokens[i + 1])
                i += 2
            else:
                return {"ok": False, "paths": [], "error": "Truncated rename record in git apply --numstat -z output."}
        else:
            _add_bytes(path_part)
    return {"ok": True, "paths": paths, "error": ""}


def _git_apply_summary_check(cwd, patch_path):
    try:
        proc = subprocess.run(
            ["git", "apply", "--summary", patch_path],
            cwd=cwd,
            shell=False,
            capture_output=True,
            text=True,
            timeout=60,
        )
    except Exception as exc:
        return {"ok": False, "error": f"git apply --summary failed to execute: {exc}"}
    if proc.returncode != 0:
        err_text = ((proc.stderr or "") + "\n" + (proc.stdout or "")).strip()[-2000:]
        return {"ok": False, "error": f"git apply --summary rejected patch (exit {proc.returncode}): {err_text}"}
    summary = proc.stdout or ""
    if re.search(r"\bmode\s+120000\b", summary) or re.search(r"=>\s*120000\b", summary) or re.search(r"\b120000\s*=>", summary):
        return {"ok": False, "error": "Patch creates or modifies a symlink (mode 120000), which is forbidden."}
    return {"ok": True, "error": ""}


def _validate_patch_path_confinement(task_key, raw_patch_path, effective_patches_dir):
    if "\0" in raw_patch_path or ".." in raw_patch_path.replace("\\", "/").split("/"):
        return {
            "ok": False,
            "realPath": "",
            "error": f"Task '{task_key}': unsafe patchPath traversal '{raw_patch_path}'.",
        }
    real_patch_path = os.path.realpath(raw_patch_path)
    if effective_patches_dir:
        real_pdir = os.path.realpath(str(effective_patches_dir))
        try:
            inside_pdir = os.path.commonpath([real_pdir, real_patch_path]) == real_pdir and real_patch_path != real_pdir
        except ValueError:
            inside_pdir = False
        if not inside_pdir:
            return {
                "ok": False,
                "realPath": "",
                "error": f"Task '{task_key}': patchPath '{raw_patch_path}' escapes artifact_dir/patches.",
            }
    return {"ok": True, "realPath": real_patch_path, "error": ""}


def apply_branch_patches(cwd, patch_entries, patches_dir=None):
    applied = []
    conflicts = []
    errors = []
    manifest = []

    ordered = sorted(
        list(patch_entries or []),
        key=lambda e: (int(e.get("layerIndex", 0)) if isinstance(e, dict) else 0, str((e or {}).get("taskKey") or "")),
    )

    for entry in ordered:
        if not isinstance(entry, dict):
            errors.append("Invalid patch entry (must be an object).")
            continue
        task_key = str(entry.get("taskKey") or "unknown")
        branch_status = str(entry.get("branchStatus") or "").strip()
        raw_patch_path = str(entry.get("patchPath") or "").strip()
        write_boundaries = [str(b) for b in (entry.get("writeBoundaries") or []) if isinstance(b, str) and b.strip()]
        changed_files = [str(f).strip() for f in (entry.get("changedFiles") or []) if str(f).strip()]
        base_commit = str(entry.get("baseCommit") or "").strip()
        effective_patches_dir = patches_dir or entry.get("patchesDir")
        if not effective_patches_dir and entry.get("expectedPatchPath"):
            effective_patches_dir = os.path.dirname(str(entry["expectedPatchPath"]))

        item_record = {
            "taskKey": task_key,
            "patchPath": raw_patch_path,
            "baseCommit": base_commit,
            "files": [],
            "changedFiles": changed_files,
            "applyStatus": "pending",
            "conflictDetail": "",
            "conflictResolution": None,
            "resolvedBy": "",
        }
        if isinstance(entry.get("missionId"), str) and entry["missionId"].strip():
            item_record["missionId"] = entry["missionId"].strip()
        if isinstance(entry.get("patchAttempt"), int) and not isinstance(entry.get("patchAttempt"), bool):
            item_record["patchAttempt"] = entry["patchAttempt"]

        if branch_status == "failed":
            msg = f"Task '{task_key}': branch worker reported branchStatus='failed'."
            errors.append(msg)
            item_record["applyStatus"] = "failed"
            item_record["conflictDetail"] = msg
            manifest.append(item_record)
            continue

        # Handle branchStatus == "no_changes" BEFORE reading or applying any patch file.
        if branch_status == "no_changes":
            if changed_files:
                msg = (
                    f"Task '{task_key}': branch worker reported branchStatus='no_changes' "
                    f"with non-empty changedFiles {changed_files} (fail-closed)."
                )
                errors.append(msg)
                item_record["applyStatus"] = "error"
                item_record["conflictDetail"] = msg
                manifest.append(item_record)
                continue
            if raw_patch_path:
                conf = _validate_patch_path_confinement(task_key, raw_patch_path, effective_patches_dir)
                if not conf["ok"]:
                    errors.append(conf["error"])
                    item_record["applyStatus"] = "error"
                    item_record["conflictDetail"] = conf["error"]
                    manifest.append(item_record)
                    continue
                real_reported = conf["realPath"]
                if real_reported and os.path.exists(real_reported):
                    if not os.path.isfile(real_reported):
                        msg = (
                            f"Task '{task_key}': branch worker reported branchStatus='no_changes' "
                            f"with non-file patchPath '{raw_patch_path}' (fail-closed)."
                        )
                        errors.append(msg)
                        item_record["applyStatus"] = "error"
                        item_record["conflictDetail"] = msg
                        manifest.append(item_record)
                        continue
                    try:
                        reported_text = Path(real_reported).read_text(encoding="utf-8", errors="replace")
                    except Exception as exc:
                        msg = f"Task '{task_key}': unable to read patch '{raw_patch_path}': {exc}"
                        errors.append(msg)
                        item_record["applyStatus"] = "error"
                        item_record["conflictDetail"] = msg
                        manifest.append(item_record)
                        continue
                    if reported_text.strip():
                        msg = (
                            f"Task '{task_key}': branch worker reported branchStatus='no_changes' "
                            f"but patchPath '{raw_patch_path}' contains non-empty diff content (fail-closed)."
                        )
                        errors.append(msg)
                        item_record["applyStatus"] = "error"
                        item_record["conflictDetail"] = msg
                        manifest.append(item_record)
                        continue
            item_record["patchPath"] = ""
            item_record["applyStatus"] = "no_changes"
            manifest.append(item_record)
            continue

        if branch_status and branch_status != "patched":
            msg = f"Task '{task_key}': unsupported branchStatus '{branch_status}' (fail-closed)."
            errors.append(msg)
            item_record["applyStatus"] = "error"
            item_record["conflictDetail"] = msg
            manifest.append(item_record)
            continue

        # Validate patchPath containment against patches_dir (no traversal)
        if raw_patch_path:
            conf = _validate_patch_path_confinement(task_key, raw_patch_path, effective_patches_dir)
            if not conf["ok"]:
                errors.append(conf["error"])
                item_record["applyStatus"] = "error"
                item_record["conflictDetail"] = conf["error"]
                manifest.append(item_record)
                continue
            real_patch_path = conf["realPath"]
        else:
            real_patch_path = ""

        patch_exists = bool(real_patch_path and os.path.isfile(real_patch_path))
        patch_text = ""
        if patch_exists:
            try:
                patch_text = Path(real_patch_path).read_text(encoding="utf-8", errors="replace")
            except Exception as exc:
                msg = f"Task '{task_key}': unable to read patch '{raw_patch_path}': {exc}"
                errors.append(msg)
                item_record["applyStatus"] = "error"
                item_record["conflictDetail"] = msg
                manifest.append(item_record)
                continue

        if not patch_text.strip():
            if changed_files:
                msg = f"Task '{task_key}': Branch worker reported changedFiles but produced empty/missing patch"
                errors.append(msg)
                item_record["applyStatus"] = "error"
                item_record["conflictDetail"] = msg
                manifest.append(item_record)
                continue
            if branch_status == "patched":
                msg = f"Task '{task_key}': Branch worker reported branchStatus='patched' but produced empty/missing patch"
                errors.append(msg)
                item_record["applyStatus"] = "error"
                item_record["conflictDetail"] = msg
                manifest.append(item_record)
                continue
            item_record["patchPath"] = ""
            item_record["applyStatus"] = "no_changes"
            manifest.append(item_record)
            continue

        # Layer 1: Python patch text analyzer (reject bare unified diffs outside diff --git blocks)
        analyzed = _analyze_patch_text(patch_text)
        if analyzed["hasBareUnified"]:
            msg = (
                f"Task '{task_key}': patch contains bare '---'/'+++' unified diff section "
                "outside a 'diff --git' block (fail-closed)."
            )
            errors.append(msg)
            item_record["applyStatus"] = "boundary_violation"
            item_record["conflictDetail"] = msg
            manifest.append(item_record)
            continue

        # Layer 2: Git's authoritative patch parser (git apply --numstat -z & --summary)
        numstat_res = _git_apply_numstat_paths(cwd, real_patch_path)
        if not numstat_res["ok"]:
            msg = f"Task '{task_key}': {numstat_res['error']}"
            errors.append(msg)
            item_record["applyStatus"] = "error"
            item_record["conflictDetail"] = msg
            manifest.append(item_record)
            continue

        summary_res = _git_apply_summary_check(cwd, real_patch_path)
        if not summary_res["ok"]:
            msg = f"Task '{task_key}': {summary_res['error']}"
            errors.append(msg)
            item_record["applyStatus"] = "boundary_violation"
            item_record["conflictDetail"] = msg
            manifest.append(item_record)
            continue

        # Reject symlink creation/modification (git mode 120000) in raw patch headers too (defense-in-depth)
        if re.search(r"(?m)^(?:(?:new|old) (?:file )?mode 120000\b|index [0-9a-f]+\.\.[0-9a-f]+ 120000\b)", patch_text):
            msg = f"Task '{task_key}': patch attempts to create or modify a symlink (mode 120000), which is forbidden."
            errors.append(msg)
            item_record["applyStatus"] = "boundary_violation"
            item_record["conflictDetail"] = msg
            manifest.append(item_record)
            continue

        # Layer 3: Validate the UNION of paths from git apply --numstat -z AND _analyze_patch_text + changedFiles via Node bridge
        parsed_paths = []
        seen_union = set()
        for p in numstat_res["paths"] + analyzed["paths"]:
            if p and p not in seen_union:
                seen_union.add(p)
                parsed_paths.append(p)

        if not parsed_paths:
            msg = f"Task '{task_key}': non-empty patch '{raw_patch_path}' yielded zero parseable target file paths."
            errors.append(msg)
            item_record["applyStatus"] = "error"
            item_record["conflictDetail"] = msg
            manifest.append(item_record)
            continue

        item_record["files"] = list(parsed_paths)
        all_check_paths = list(dict.fromkeys(parsed_paths + changed_files))
        boundary_error = None
        if not write_boundaries:
            boundary_error = f"Task '{task_key}': empty writeBoundaries forbids modifying {all_check_paths}."
        else:
            bnd_res = check_boundaries_via_bridge(cwd, write_boundaries, all_check_paths)
            if (not bnd_res["ok"]) or bnd_res.get("violations") or bnd_res.get("unsafePaths"):
                reasons = []
                for v in bnd_res.get("violations") or []:
                    if isinstance(v, dict):
                        reasons.append(f"{v.get('path', '?')}: {v.get('reason', 'boundary violation')}")
                    else:
                        reasons.append(str(v))
                for u in bnd_res.get("unsafePaths") or []:
                    reasons.append(f"unsafe path '{u}'")
                boundary_error = (
                    f"Task '{task_key}': writeBoundaries violation against {write_boundaries} "
                    f"({'; '.join(reasons) or 'outside boundary'})."
                )

        if boundary_error is not None:
            errors.append(boundary_error)
            item_record["applyStatus"] = "boundary_violation"
            item_record["conflictDetail"] = boundary_error
            manifest.append(item_record)
            continue

        # Run git apply --check, then git apply
        try:
            check_proc = subprocess.run(
                ["git", "apply", "--check", real_patch_path],
                cwd=cwd,
                shell=False,
                capture_output=True,
                text=True,
                timeout=60,
            )
        except Exception as exc:
            msg = f"Task '{task_key}': git apply --check failed to execute: {exc}"
            errors.append(msg)
            item_record["applyStatus"] = "error"
            item_record["conflictDetail"] = msg
            manifest.append(item_record)
            continue

        if check_proc.returncode != 0:
            detail = ((check_proc.stderr or "") + "\n" + (check_proc.stdout or "")).strip()[-2000:]
            conflict_rec = {
                "taskKey": task_key,
                "patchPath": real_patch_path,
                "files": list(parsed_paths),
                "applyStatus": "conflict",
                "conflictDetail": detail,
            }
            conflicts.append(conflict_rec)
            item_record["patchPath"] = real_patch_path
            item_record["patchSha256"] = hashlib.sha256(patch_text.encode("utf-8")).hexdigest()
            item_record["files"] = list(parsed_paths)
            item_record["changedFiles"] = list(dict.fromkeys(parsed_paths + changed_files))
            item_record["applyStatus"] = "conflict"
            item_record["conflictDetail"] = detail
            item_record["conflictResolution"] = None
            item_record["resolvedBy"] = ""
            manifest.append(item_record)
            continue

        try:
            apply_proc = subprocess.run(
                ["git", "apply", real_patch_path],
                cwd=cwd,
                shell=False,
                capture_output=True,
                text=True,
                timeout=60,
            )
        except Exception as exc:
            msg = f"Task '{task_key}': git apply failed to execute: {exc}"
            errors.append(msg)
            item_record["applyStatus"] = "error"
            item_record["conflictDetail"] = msg
            manifest.append(item_record)
            continue

        if apply_proc.returncode != 0:
            detail = ((apply_proc.stderr or "") + "\n" + (apply_proc.stdout or "")).strip()[-2000:]
            msg = f"Task '{task_key}': git apply failed after --check succeeded: {detail}"
            errors.append(msg)
            item_record["applyStatus"] = "error"
            item_record["conflictDetail"] = msg
            manifest.append(item_record)
            continue

        applied.append(
            {
                "taskKey": task_key,
                "patchPath": real_patch_path,
                "files": list(parsed_paths),
                "applyStatus": "applied",
            }
        )
        item_record["patchPath"] = real_patch_path
        item_record["files"] = list(parsed_paths)
        item_record["changedFiles"] = list(dict.fromkeys(parsed_paths + changed_files))
        item_record["applyStatus"] = "applied"
        manifest.append(item_record)

    return {
        "ok": len(errors) == 0,
        "hasConflicts": len(conflicts) > 0,
        "applied": applied,
        "conflicts": conflicts,
        "errors": errors,
        "manifest": manifest,
    }


def format_unresolved_conflicts_error(
    unresolved_entries,
    prefix="Unresolved branch patch conflict(s) remain after integration",
):
    parts = []
    for entry in unresolved_entries or []:
        if not isinstance(entry, dict):
            continue
        tk = str(entry.get("taskKey") or "unknown")
        cr = entry.get("conflictResolution") if isinstance(entry.get("conflictResolution"), dict) else {}
        missing = [
            str(f).strip()
            for f in (cr.get("missingFiles") or entry.get("files") or entry.get("changedFiles") or [])
            if str(f).strip()
        ]
        reason = str(cr.get("reason") or "").strip()
        bits = []
        if missing:
            bits.append(f"files: {', '.join(missing)}")
        if reason:
            bits.append(reason)
        if bits:
            parts.append(f"{tk} ({'; '.join(bits)})")
        else:
            parts.append(tk)
    if not parts:
        return f"{prefix}."
    return f"{prefix}: {'; '.join(parts)}."


MAX_CONFLICT_VERIFY_BYTES = 2 * 1024 * 1024


def _read_workspace_file_state(cwd, rel_path):
    norm = _normalize_boundary(rel_path)
    if not norm or _is_unsafe_path(norm):
        return {"exists": False, "isBinary": False, "text": "", "sha256": ""}
    real_cwd = os.path.realpath(cwd)
    candidate = os.path.join(real_cwd, norm)
    if os.path.islink(candidate):
        try:
            target = os.readlink(candidate)
        except OSError:
            target = ""
        return {
            "exists": True,
            "isBinary": True,
            "text": "",
            "sha256": f"symlink:{target}",
        }
    real_target = os.path.realpath(candidate)
    try:
        inside = os.path.commonpath([real_cwd, real_target]) == real_cwd and real_target != real_cwd
    except ValueError:
        inside = False
    if not inside or not os.path.isfile(real_target):
        return {"exists": False, "isBinary": False, "text": "", "sha256": ""}
    try:
        size = os.path.getsize(real_target)
        h = hashlib.sha256()
        if size > MAX_CONFLICT_VERIFY_BYTES:
            with open(real_target, "rb") as fh:
                while True:
                    chunk = fh.read(65536)
                    if not chunk:
                        break
                    h.update(chunk)
            return {"exists": True, "isBinary": True, "text": "", "sha256": h.hexdigest()}
        raw = Path(real_target).read_bytes()
        h.update(raw)
        if b"\x00" in raw:
            return {"exists": True, "isBinary": True, "text": "", "sha256": h.hexdigest()}
        return {
            "exists": True,
            "isBinary": False,
            "text": raw.decode("utf-8", errors="replace"),
            "sha256": h.hexdigest(),
        }
    except OSError:
        return {"exists": False, "isBinary": False, "text": "", "sha256": ""}


def snapshot_conflict_target_texts(cwd, patch_manifest, task_keys=None):
    allowed_keys = set(task_keys) if task_keys is not None else None
    snaps = {}
    for entry in patch_manifest or []:
        if not isinstance(entry, dict) or entry.get("applyStatus") != "conflict":
            continue
        ekey = str(entry.get("taskKey") or "")
        if allowed_keys is not None and ekey not in allowed_keys:
            continue
        raw_targets = list(entry.get("files") or []) or list(entry.get("changedFiles") or [])
        for tf in raw_targets:
            norm = _normalize_boundary(tf)
            if norm and norm not in snaps:
                snaps[norm] = _read_workspace_file_state(cwd, norm)
    return snaps


def _extract_patch_file_substantive_info(patch_path, expected_digest=None):
    """Read the changed lines and file operation from the original Git patch."""
    if not patch_path:
        return {}
    try:
        patch_text = Path(patch_path).read_text(encoding="utf-8", errors="replace")
    except (OSError, ValueError):
        return {}
    if expected_digest and hashlib.sha256(patch_text.encode("utf-8")).hexdigest() != expected_digest:
        return {}

    info = {}
    entry = None
    in_hunk = False
    for line in patch_text.splitlines():
        if line.startswith("diff --git "):
            in_hunk = False
            paths = _parse_diff_git_header(line)
            entry = None
            if len(paths) == 2 and paths[0] == paths[1]:
                path = _normalize_boundary(paths[1])
                entry = info.setdefault(path, {"added": [], "removed": [], "delete": False})
        elif entry is not None:
            if HUNK_HEADER_RE.match(line):
                in_hunk = True
            elif in_hunk:
                if line.startswith("+"):
                    entry["added"].append(line[1:])
                elif line.startswith("-"):
                    entry["removed"].append(line[1:])
            elif line.startswith("deleted file mode ") or line == "+++ /dev/null":
                entry["delete"] = True
    return info


# Retain string literals as single tokens, including embedded spaces and comment markers.
_CONFLICT_LITERAL = r"""'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|\x60(?:\\.|[^\x60\\\n])*\x60"""


def _conflict_lines(text, rel_path):
    ext = os.path.splitext(rel_path)[1].lower()
    if ext in (".py", ".rb", ".sh", ".yaml", ".yml", ".toml"):
        comment = r"#[^\n]*"
    elif ext == ".sql":
        comment = r"--[^\n]*|/\*[\s\S]*?(?:\*/|\Z)"
    elif ext in (".md", ".markdown", ".mdx", ".rst", ".txt"):
        comment = r"(?!)"
    else:
        comment = r"//[^\n]*|/\*[\s\S]*?(?:\*/|\Z)"
    tokens = re.compile(_CONFLICT_LITERAL + r"|(?P<comment>" + comment + r")|\w+|\S|\n")
    lines = Counter()
    # Match over the entire file so a line inside a block comment cannot stand in for code.
    current = []
    for m in tokens.finditer(text):
        if m.lastgroup == "comment":
            continue
        if m.group() == "\n":
            if current:
                lines[tuple(current)] += 1
                current = []
        else:
            current.append(m.group())
    if current:
        lines[tuple(current)] += 1
    return lines


def _merged_literal_line(expected, actual):
    """A combined string value may retain the patch value in the same statement."""
    if len(expected) != len(actual):
        return False
    for want, got in zip(expected, actual):
        if want == got:
            continue
        if not re.fullmatch(_CONFLICT_LITERAL, want) or not re.fullmatch(_CONFLICT_LITERAL, got):
            return False
        value = want[1:-1]
        if not value or not re.search(r"(?<!\w)" + re.escape(value) + r"(?!\w)", got[1:-1]):
            return False
    return True


def _has_substantive_conflict_resolution(rel_path, before_state, after_state, patch_file_info=None):
    if not isinstance(before_state, dict) or not isinstance(after_state, dict):
        return False, "missing workspace snapshot"
    if not patch_file_info:
        return False, "original patch unavailable, changed or unsupported; review the merge manually"
    if patch_file_info["delete"]:
        if before_state["exists"] and not after_state["exists"]:
            return True, ""
        return False, "patch requires deletion of this file"
    if not after_state["exists"]:
        return False, "patch requires a file, but the target is missing"
    if before_state["sha256"] == after_state["sha256"]:
        return False, "file content unchanged in workspace"
    if before_state["isBinary"] or after_state["isBinary"]:
        return False, "cannot verify binary or oversized merge automatically"

    old = patch_file_info["removed"]
    new = patch_file_info["added"]
    before, after = before_state["text"], after_state["text"]
    removed = _conflict_lines("\n".join(old), rel_path)
    added = _conflict_lines("\n".join(new), rel_path)
    if added == removed:
        # Comment-only and formatting patches still need their specific raw edits.
        expected = Counter(new) - Counter(old)
        deletions = Counter(old) - Counter(new)
        old_lines, new_lines = Counter(before.splitlines()), Counter(after.splitlines())
        if not (expected or deletions) or not expected <= new_lines - old_lines or not deletions <= old_lines - new_lines:
            return False, "could not verify the requested text-only edits"
        return True, ""

    old_lines = _conflict_lines(before, rel_path)
    new_lines = _conflict_lines(after, rel_path)
    expected = added - removed
    deletions = removed - added
    actual_added = new_lines - old_lines
    actual_removed = old_lines - new_lines
    if not expected:
        if not deletions <= actual_removed:
            return False, "removed lines do not match the patch"
        return True, ""
    if not (deletions & old_lines) <= actual_removed:
        return False, "superseded patch lines are still present"

    # A conflict can replace a different baseline. Require the patch's new code
    # in the actual delta rather than accepting arbitrary edits to this file.
    missing = expected - actual_added
    extra = actual_added - expected
    for line, count in missing.items():
        for candidate in extra:
            if extra[candidate] and _merged_literal_line(line, candidate):
                used = min(count, extra[candidate])
                count -= used
                extra[candidate] -= used
                if not count:
                    break
        if count:
            return False, "patch additions not verified in workspace; review the merge manually"
    return True, ""


def reconcile_integrator_conflicts(
    patch_manifest,
    flow_state,
    integrator_key,
    integ_res,
    actual_changed_files,
    tasks_by_key=None,
    *,
    cwd=None,
    before_file_snapshots=None,
    task_keys=None,
    resolved_status="resolved_by_integrator",
    verification_status=None,
    verification_checks=None,
):
    """Deterministically verifies per-conflict resolution against actual workspace edits.

    Caller must ALREADY verify zero remaining git conflict markers via
    `scan_workspace_conflict_markers` before invoking this helper.
    """
    tasks_by_key = tasks_by_key if isinstance(tasks_by_key, dict) else {}
    allowed_keys = set(task_keys) if task_keys is not None else None
    receipts = flow_state.get("taskReceipts")
    if not isinstance(receipts, dict):
        receipts = {}
        flow_state["taskReceipts"] = receipts

    resolutions_by_key = {}
    raw_resolutions = integ_res.get("conflictResolutions") if isinstance(integ_res, dict) else None
    if isinstance(raw_resolutions, list):
        for item in raw_resolutions:
            if not isinstance(item, dict):
                continue
            tk = str(item.get("taskKey") or "").strip()
            if tk:
                resolutions_by_key[tk] = item

    actual_changed_set = set()
    for raw_p in actual_changed_files or []:
        norm = _normalize_boundary(raw_p)
        if norm and not _is_ignored_runtime_path(norm):
            actual_changed_set.add(norm)

    integ_summary = str((integ_res or {}).get("summary") or "").strip() if isinstance(integ_res, dict) else ""

    resolved = []
    unresolved = []
    touched_manifest = False

    for entry in patch_manifest or []:
        if not isinstance(entry, dict) or entry.get("applyStatus") != "conflict":
            continue
        entry_key = str(entry.get("taskKey") or "unknown")
        if allowed_keys is not None and entry_key not in allowed_keys:
            continue
        touched_manifest = True
        reported = resolutions_by_key.get(entry_key)
        reported_status = (
            str(reported.get("status") or "").strip().lower()
            if isinstance(reported, dict)
            else ""
        )
        reported_summary = (
            str(reported.get("summary") or "").strip()
            if isinstance(reported, dict)
            else ""
        )
        reported_files = []
        if isinstance(reported, dict) and isinstance(reported.get("files"), list):
            for rf in reported.get("files") or []:
                norm_rf = _normalize_boundary(rf)
                if norm_rf and norm_rf not in reported_files:
                    reported_files.append(norm_rf)

        raw_targets = list(entry.get("files") or [])
        if not raw_targets:
            raw_targets = list(entry.get("changedFiles") or [])
        target_files = []
        for tf in raw_targets:
            norm_tf = _normalize_boundary(tf)
            if norm_tf and norm_tf not in target_files:
                target_files.append(norm_tf)

        missing_targets = [tf for tf in target_files if tf not in actual_changed_set]
        missing_reported = [rf for rf in reported_files if rf not in actual_changed_set]

        nonsubstantive_details = []
        nonsubstantive_files = []
        check_files = list(target_files or reported_files)
        if not check_files or not cwd or not isinstance(before_file_snapshots, dict):
            nonsubstantive_details.append("missing conflict target or workspace snapshot")
        else:
            patch_info = _extract_patch_file_substantive_info(entry.get("patchPath"), entry.get("patchSha256"))
            for cf in check_files:
                if cf not in actual_changed_set:
                    continue
                before_st = before_file_snapshots.get(cf)
                after_st = _read_workspace_file_state(cwd, cf)
                is_sub, sub_reason = _has_substantive_conflict_resolution(
                    cf, before_st, after_st, patch_file_info=patch_info.get(cf)
                )
                if not is_sub:
                    nonsubstantive_files.append(cf)
                    nonsubstantive_details.append(f"{cf}: {sub_reason}")

        failure_reason = ""
        if reported_status in ("unresolved", "dropped"):
            suffix = f": {reported_summary}" if reported_summary else ""
            failure_reason = f"integrator reported '{reported_status}'{suffix}"
        elif reported is not None and reported_status and reported_status != "resolved":
            failure_reason = f"unrecognized conflictResolution status '{reported_status}'"
        elif not actual_changed_set:
            failure_reason = "no workspace edits made to resolve conflict"
        elif target_files and missing_targets:
            failure_reason = f"target file(s) unchanged in workspace: {', '.join(missing_targets)}"
        elif (not target_files) and reported_files and missing_reported:
            failure_reason = f"reported resolution file(s) unchanged in workspace: {', '.join(missing_reported)}"
        elif (not target_files) and reported is not None and reported_status != "resolved":
            failure_reason = "conflict resolution not confirmed"
        elif nonsubstantive_details:
            failure_reason = "no substantive code change in conflicted target file(s): " + "; ".join(nonsubstantive_details)

        if not failure_reason:
            resolved_files = list(target_files or reported_files or sorted(actual_changed_set))
            entry["applyStatus"] = resolved_status
            entry["conflictResolvedBy"] = integrator_key
            entry["resolvedBy"] = integrator_key
            entry["conflictDetail"] = ""
            entry["resolvedFiles"] = list(resolved_files)
            entry["conflictResolution"] = {
                "status": "resolved",
                "resolvedBy": integrator_key,
                "files": list(resolved_files),
                "summary": reported_summary or integ_summary,
                "verifiedInWorkspace": True,
            }
            prev_rec = receipts.get(entry_key) if isinstance(receipts.get(entry_key), dict) else {}
            agent_slot = (
                prev_rec.get("agentSlot")
                or (tasks_by_key.get(entry_key) or {}).get("agentSlot")
                or "worker"
            )
            prev_changed = [
                str(p).strip()
                for p in (prev_rec.get("changedFiles") or [])
                if str(p).strip()
            ]
            merged_changed = list(dict.fromkeys(prev_changed + resolved_files))
            next_rec = {
                "state": "completed",
                "agentSlot": agent_slot,
                "applyStatus": resolved_status,
                "resolvedBy": integrator_key,
                "changedFiles": merged_changed,
            }
            eff_v_status = verification_status if verification_status is not None else prev_rec.get("verificationStatus")
            eff_v_checks = verification_checks if verification_checks is not None else prev_rec.get("verificationChecks")
            if eff_v_status is not None:
                next_rec["verificationStatus"] = eff_v_status
            if eff_v_checks is not None:
                next_rec["verificationChecks"] = eff_v_checks
            receipts[entry_key] = next_rec
            resolved.append(entry)
        else:
            unverified_files = list(dict.fromkeys(missing_targets + missing_reported + nonsubstantive_files)) or list(target_files)
            entry["conflictResolution"] = {
                "status": "dropped" if reported_status == "dropped" else "unresolved",
                "attemptedBy": integrator_key,
                "missingFiles": unverified_files,
                "verifiedInWorkspace": False,
                "reason": failure_reason,
                "summary": reported_summary,
            }
            prev_rec = receipts.get(entry_key) if isinstance(receipts.get(entry_key), dict) else {}
            agent_slot = (
                prev_rec.get("agentSlot")
                or (tasks_by_key.get(entry_key) or {}).get("agentSlot")
                or "worker"
            )
            prev_changed = [
                str(p).strip()
                for p in (prev_rec.get("changedFiles") or entry.get("changedFiles") or [])
                if str(p).strip()
            ]
            next_rec = {
                "state": "conflict",
                "agentSlot": agent_slot,
                "applyStatus": "conflict",
                "files": list(target_files),
                "changedFiles": prev_changed,
                "error": failure_reason,
            }
            eff_v_status = verification_status if verification_status is not None else prev_rec.get("verificationStatus")
            eff_v_checks = verification_checks if verification_checks is not None else prev_rec.get("verificationChecks")
            if eff_v_status is not None:
                next_rec["verificationStatus"] = eff_v_status
            if eff_v_checks is not None:
                next_rec["verificationChecks"] = eff_v_checks
            receipts[entry_key] = next_rec
            unresolved.append(entry)

    return {
        "touched": touched_manifest,
        "resolved": resolved,
        "unresolved": unresolved,
        "allResolved": len(unresolved) == 0,
    }


EXIT_CODE_RE = re.compile(r"^Command exited with code (-?\d+)\.?$")
BACKGROUND_TASK_RE = re.compile(
    r"(?:running as a background task|^\s*Status:\s*RUNNING\b)",
    re.IGNORECASE | re.MULTILINE,
)
TASK_ID_RE = re.compile(
    r"(?:(?:with\s+)?task\s+id(?:\s*:\s*|\s+)|\btask\s*:\s*)([^\s\r\n,]+)",
    re.IGNORECASE,
)
ENVELOPE_BODY_SEP_RE = re.compile(r"(?:\n\n|^(?:Command output|Log output):)", re.MULTILINE)
ENVELOPE_HEADER_LINE_RE = re.compile(
    r"^(?:Task(?:\s+id)?\s*:|Status\s*:|Log\s*:|Task logs are available at\s*:|"
    r"Duration\s*:|Last progress\s*:|(?:Tool|Command)\s+is\s+running\s+as\s+a\s+background\s+task\b|"
    r"Command exited with code -?\d+\.?$)",
    re.IGNORECASE,
)


def _extract_task_id(text):
    m = TASK_ID_RE.search(text or "")
    if not m:
        return ""
    return m.group(1).strip().rstrip(".,;:").strip('"\'').rstrip(".,;:")


def _extract_envelope_header_text(full_text):
    norm = str(full_text or "").replace("\r\n", "\n").replace("\r", "\n")
    sep_match = ENVELOPE_BODY_SEP_RE.search(norm)
    if sep_match is not None:
        return norm[: sep_match.start()], True
    return norm, False


def _extract_leading_envelope_headers(text):
    headers = []
    saw_meta_header = False
    for raw_ln in str(text or "").splitlines():
        stripped = raw_ln.strip()
        if not stripped:
            if headers:
                break
            continue
        if ENVELOPE_HEADER_LINE_RE.match(stripped):
            headers.append(stripped)
            if not EXIT_CODE_RE.fullmatch(stripped):
                saw_meta_header = True
        else:
            break
    return headers, saw_meta_header


def _parse_envelope_text(full_text):
    header_or_norm, has_explicit_sep = _extract_envelope_header_text(full_text)
    if has_explicit_sep:
        leading_headers, _ = _extract_leading_envelope_headers(header_or_norm)
        if not leading_headers:
            return {"state": "unknown"}
        header_block = "\n".join(leading_headers)
        if BACKGROUND_TASK_RE.search(header_block):
            return {"state": "running", "taskId": _extract_task_id(header_block)}
        for ln in leading_headers:
            m_exit = EXIT_CODE_RE.fullmatch(ln)
            if m_exit:
                return {"state": "done", "exitCode": int(m_exit.group(1))}
        return {"state": "unknown"}

    raw_lines = header_or_norm.splitlines()
    non_empty_lines = [ln.strip() for ln in raw_lines if ln.strip()]
    if not non_empty_lines:
        return {"state": "unknown"}

    leading_headers, saw_meta_header = _extract_leading_envelope_headers(header_or_norm)
    if leading_headers:
        header_block = "\n".join(leading_headers)
        if BACKGROUND_TASK_RE.search(header_block):
            return {"state": "running", "taskId": _extract_task_id(header_block)}
        for ln in leading_headers:
            m_exit = EXIT_CODE_RE.fullmatch(ln)
            if m_exit:
                return {"state": "done", "exitCode": int(m_exit.group(1))}
        if saw_meta_header:
            return {"state": "unknown"}

    edge_lines = [non_empty_lines[0]]
    if len(non_empty_lines) > 1:
        edge_lines.append(non_empty_lines[-1])
    edge_block = "\n".join(edge_lines)
    if BACKGROUND_TASK_RE.search(edge_block):
        return {"state": "running", "taskId": _extract_task_id(edge_block)}
    for ln in edge_lines:
        m_exit = EXIT_CODE_RE.fullmatch(ln)
        if m_exit:
            return {"state": "done", "exitCode": int(m_exit.group(1))}
    return {"state": "unknown"}


def _parse_run_command_tool_result(tool_res):
    if isinstance(tool_res, dict):
        full_text = str(
            tool_res.get("output")
            or ((str(tool_res.get("stdout") or "") + "\n" + str(tool_res.get("stderr") or "")).strip())
            or tool_res.get("error")
            or ""
        )
        out_text = full_text[-4000:]
        if tool_res.get("decision") == "deny" or tool_res.get("denied") is True:
            return {
                "state": "done",
                "ok": False,
                "exitCode": -1,
                "output": out_text,
                "error": out_text or "Host gate run_command call was denied (fail-closed).",
            }

        status_str = str(tool_res.get("status") or "").strip().lower()
        explicit_task_id = str(tool_res.get("taskId") or tool_res.get("task_id") or "").strip().strip('"\'').rstrip(".,;:")

        raw_code = None
        for code_key in ("exitCode", "exit_code", "returncode"):
            if code_key in tool_res and tool_res[code_key] is not None:
                raw_code = tool_res[code_key]
                break

        if status_str in ("running", "background", "pending", "in_progress") and raw_code is None:
            header_text, _ = _extract_envelope_header_text(full_text)
            leading_headers, _ = _extract_leading_envelope_headers(header_text)
            task_id = explicit_task_id or _extract_task_id("\n".join(leading_headers))
            return {"state": "running", "taskId": task_id, "output": out_text}

        if isinstance(raw_code, int) and not isinstance(raw_code, bool):
            ok_val = (raw_code == 0) and (tool_res.get("ok") is not False)
            return {
                "state": "done",
                "ok": ok_val,
                "exitCode": raw_code if ok_val or raw_code != 0 else -1,
                "output": out_text,
                "error": "" if ok_val else (str(tool_res.get("error") or "") or f"Command exited with code {raw_code}"),
            }

        if tool_res.get("ok") is False:
            return {
                "state": "done",
                "ok": False,
                "exitCode": -1,
                "output": out_text,
                "error": str(tool_res.get("error") or out_text or "Host gate command reported ok=False."),
            }

        env = _parse_envelope_text(full_text)
        if env["state"] == "running":
            task_id = explicit_task_id or env.get("taskId") or ""
            return {"state": "running", "taskId": task_id, "output": out_text}
        if env["state"] == "done":
            code = env["exitCode"]
            ok_val = (code == 0) and (tool_res.get("ok") is not False)
            return {
                "state": "done",
                "ok": ok_val,
                "exitCode": code if ok_val or code != 0 else -1,
                "output": out_text,
                "error": "" if ok_val else f"Command exited with code {code}",
            }

        if tool_res.get("ok") is True:
            return {"state": "done", "ok": True, "exitCode": 0, "output": out_text, "error": ""}

        return {
            "state": "unknown",
            "output": out_text,
            "error": "Host gate call_tool('run_command') returned dict without verifiable exit code (fail-closed).",
        }

    full_text = str(tool_res or "")
    out_text = full_text[-4000:]
    env = _parse_envelope_text(full_text)
    if env["state"] == "running":
        return {
            "state": "running",
            "taskId": env.get("taskId") or "",
            "output": out_text,
        }
    if env["state"] == "done":
        code = env["exitCode"]
        return {
            "state": "done",
            "ok": code == 0,
            "exitCode": code,
            "output": out_text,
            "error": "" if code == 0 else f"Command exited with code {code}",
        }
    return {
        "state": "unknown",
        "output": out_text,
        "error": "Host gate call_tool('run_command') returned output without an explicit exit code (fail-closed).",
    }


def _parse_fallback_gate_segments(cmd):
    if SHELL_META_RE.search(cmd):
        return None, f"Rejected host gate command containing shell metacharacters (fail-closed): {cmd}"

    segments = []
    buf = []
    in_single = False
    in_double = False
    i = 0
    n = len(cmd)
    while i < n:
        ch = cmd[i]
        if in_single:
            buf.append(ch)
            if ch == "'":
                in_single = False
            i += 1
            continue
        if ch == "\\":
            if i + 1 < n:
                buf.append(ch)
                buf.append(cmd[i + 1])
                i += 2
            else:
                buf.append(ch)
                i += 1
            continue
        if in_double:
            buf.append(ch)
            if ch == '"':
                in_double = False
            i += 1
            continue
        if ch == "'":
            in_single = True
            buf.append(ch)
            i += 1
            continue
        if ch == '"':
            in_double = True
            buf.append(ch)
            i += 1
            continue
        if ch == "&":
            if i + 1 < n and cmd[i + 1] == "&" and not (i + 2 < n and cmd[i + 2] == "&"):
                seg_text = "".join(buf).strip()
                if not seg_text:
                    return None, f"Rejected host gate command with empty '&&' segment (fail-closed): {cmd}"
                segments.append(seg_text)
                buf = []
                i += 2
                continue
            return None, f"Rejected host gate command containing shell metacharacters (fail-closed): {cmd}"
        buf.append(ch)
        i += 1

    if in_single or in_double:
        return None, f"Failed to parse host gate command '{cmd}': unclosed quote"

    tail = "".join(buf).strip()
    if not tail:
        if segments:
            return None, f"Rejected host gate command with empty '&&' segment (fail-closed): {cmd}"
        return None, f"Empty argv after parsing host gate command '{cmd}'."
    segments.append(tail)

    parsed_argvs = []
    for seg_text in segments:
        try:
            argv = shlex.split(seg_text)
        except ValueError as exc:
            return None, f"Failed to parse host gate command '{cmd}': {exc}"
        if not argv:
            return None, f"Empty argv after parsing host gate command '{cmd}'."
        if argv[0] in FALLBACK_UNSUPPORTED_SHELL_BUILTINS:
            return None, (
                f"Rejected host gate command using shell builtin '{argv[0]}' in shell=False fallback mode "
                f"(split into separate commands or run inside Antigravity call_tool): {cmd}"
            )
        parsed_argvs.append(argv)

    return parsed_argvs, ""


async def run_host_gates(commands, cwd, timeout_sec=180, trusted=False, read_only=False, poll_interval_sec=0.5):
    if not commands:
        return {"ok": True, "skipped": True, "results": []}
    if read_only:
        return {
            "ok": False,
            "skipped": False,
            "error": "Refusing to execute host gates in read-only mode (fail-closed).",
            "results": [],
        }
    if not trusted:
        return {
            "ok": False,
            "skipped": False,
            "error": "Refusing to execute preReviewCommands in untrusted workspace (fail-closed).",
            "results": [],
        }

    call_tool_fn = globals().get("call_tool") if "call_tool" in globals() and callable(globals()["call_tool"]) else None
    if call_tool_fn is None:
        try:
            if callable(call_tool):
                call_tool_fn = call_tool
        except NameError:
            call_tool_fn = None

    effective_timeout = max(1, int(timeout_sec))
    effective_poll = max(0.01, float(poll_interval_sec))
    default_tool_cwd = os.getcwd()
    try:
        ws = WORKSPACES
    except NameError:
        ws = ()
    if ws and len(ws) > 0 and isinstance(ws[0], str) and ws[0].strip():
        default_tool_cwd = ws[0]
    needs_cd = bool(cwd) and os.path.realpath(cwd) != os.path.realpath(default_tool_cwd)
    results = []
    for raw_cmd in commands:
        cmd = str(raw_cmd or "").strip()
        if not cmd:
            results.append({"command": str(raw_cmd), "ok": False, "exitCode": -1, "output": "Empty gate command rejected."})
            return {"ok": False, "skipped": False, "failedCommand": str(raw_cmd), "error": "Empty gate command.", "results": results}

        if call_tool_fn is not None:
            effective_cmd = f"cd {shlex.quote(os.path.abspath(cwd))} && ({cmd})" if needs_cd else cmd
            started_at = time.monotonic()
            try:
                tool_res = await call_tool_fn(
                    "run_command",
                    CommandLine=effective_cmd,
                    WaitMsBeforeAsync=min(10000, int(effective_timeout * 1000)),
                    toolSummary=f"Host gate: {cmd[:40]}",
                )
            except Exception as exc:
                err_text = str(exc)[-4000:]
                results.append({"command": cmd, "ok": False, "exitCode": -1, "output": err_text})
                return {
                    "ok": False,
                    "skipped": False,
                    "failedCommand": cmd,
                    "error": err_text,
                    "results": results,
                }

            parsed = _parse_run_command_tool_result(tool_res)

            # Handle >10s backgrounded run_command tasks fail-closed: poll manage_task until an
            # explicit exit code is observed or timeout expires; NEVER assume ok=True without exit code 0.
            if parsed["state"] == "running":
                task_id = parsed.get("taskId") or ""
                if not task_id:
                    msg = (
                        "Host gate command was backgrounded (exceeded WaitMsBeforeAsync) without a trackable "
                        "task ID or verifiable exit code (fail-closed)."
                    )
                    results.append({"command": cmd, "ok": False, "exitCode": -1, "output": parsed["output"]})
                    return {"ok": False, "skipped": False, "failedCommand": cmd, "error": msg, "results": results}

                deadline = started_at + effective_timeout
                last_output = parsed["output"]
                poll_err = None
                resolved = None
                while time.monotonic() < deadline:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0:
                        break
                    await asyncio.sleep(min(effective_poll, remaining))
                    try:
                        status_res = await call_tool_fn("manage_task", Action="status", TaskId=task_id)
                    except Exception as exc:
                        poll_err = (
                            f"Host gate command was backgrounded (task '{task_id}') and manage_task status polling "
                            f"failed without a verifiable exit code (fail-closed): {exc}"
                        )
                        break
                    status_parsed = _parse_run_command_tool_result(status_res)
                    last_output = status_parsed.get("output") or last_output
                    if status_parsed["state"] == "done":
                        resolved = status_parsed
                        break
                    if status_parsed["state"] == "unknown":
                        poll_err = (
                            f"Host gate background task '{task_id}' terminated without an explicit exit code "
                            f"(fail-closed): {status_parsed.get('error') or last_output[-300:]}"
                        )
                        break

                if resolved is not None:
                    parsed = resolved
                else:
                    if poll_err is None:
                        try:
                            await call_tool_fn("manage_task", Action="kill", TaskId=task_id)
                        except Exception:
                            pass
                        poll_err = (
                            f"Host gate background task '{task_id}' timed out after {effective_timeout}s "
                            "without producing an explicit exit code (fail-closed)."
                        )
                    results.append({"command": cmd, "ok": False, "exitCode": -1, "output": last_output})
                    return {"ok": False, "skipped": False, "failedCommand": cmd, "error": poll_err, "results": results}

            if parsed["state"] != "done":
                err_msg = parsed.get("error") or "Host gate command did not return a verifiable exit code (fail-closed)."
                results.append({"command": cmd, "ok": False, "exitCode": -1, "output": parsed.get("output", "")})
                return {"ok": False, "skipped": False, "failedCommand": cmd, "error": err_msg, "results": results}

            ok = bool(parsed["ok"])
            exit_code = int(parsed["exitCode"])
            out_text = parsed.get("output", "")
            results.append({"command": cmd, "ok": ok, "exitCode": exit_code, "output": out_text})
            if not ok:
                err_msg = parsed.get("error") or f"Host gate command exited with code {exit_code}."
                return {"ok": False, "skipped": False, "failedCommand": cmd, "error": err_msg, "results": results}
            continue

        # Fallback without call_tool: allow safe sequential `&&` chaining (strictly shell=False,
        # rejecting all other shell metacharacters like ;, |, ||, &, `, $(), >, <, newlines, and builtins).
        parsed_argvs, parse_err = _parse_fallback_gate_segments(cmd)
        if parse_err:
            results.append({"command": cmd, "ok": False, "exitCode": -1, "output": parse_err})
            return {"ok": False, "skipped": False, "failedCommand": cmd, "error": parse_err, "results": results}

        deadline = time.monotonic() + effective_timeout
        combined_chunks = []
        last_exit_code = 0
        seg_ok = True
        seg_error = None
        for argv in parsed_argvs:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                seg_ok = False
                last_exit_code = -1
                combined_chunks.append(f"Timed out after {effective_timeout}s")
                break
            try:
                proc = subprocess.run(
                    argv,
                    shell=False,
                    cwd=cwd,
                    capture_output=True,
                    text=True,
                    timeout=remaining,
                )
            except subprocess.TimeoutExpired:
                seg_ok = False
                last_exit_code = -1
                combined_chunks.append(f"Timed out after {effective_timeout}s")
                break
            except OSError as exc:
                seg_ok = False
                last_exit_code = -1
                seg_error = str(exc)
                combined_chunks.append(seg_error)
                break

            seg_out = ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()
            if seg_out:
                combined_chunks.append(seg_out)
            last_exit_code = proc.returncode
            if proc.returncode != 0:
                seg_ok = False
                break

        combined_output = "\n".join(combined_chunks).strip()[-4000:]
        results.append(
            {
                "command": cmd,
                "ok": seg_ok,
                "exitCode": last_exit_code,
                "output": combined_output,
            }
        )
        if not seg_ok:
            fail_payload = {"ok": False, "skipped": False, "failedCommand": cmd, "results": results}
            if seg_error is not None:
                fail_payload["error"] = seg_error
            return fail_payload

    return {"ok": True, "skipped": False, "results": results}


def capture_workspace_diff(cwd, artifact_dir, filename="change.diff"):
    diff_parts = []
    try:
        proc = subprocess.run(
            ["git", "diff", "--no-color", "HEAD"],
            cwd=cwd,
            shell=False,
            capture_output=True,
            text=True,
            timeout=30,
        )
        if proc.returncode == 0:
            if proc.stdout:
                diff_parts.append(proc.stdout)
        else:
            inside = subprocess.run(
                ["git", "rev-parse", "--is-inside-work-tree"],
                cwd=cwd,
                shell=False,
                capture_output=True,
                text=True,
                timeout=10,
            )
            head_check = subprocess.run(
                ["git", "rev-parse", "--verify", "HEAD"],
                cwd=cwd,
                shell=False,
                capture_output=True,
                text=True,
                timeout=10,
            )
            if inside.returncode == 0 and head_check.returncode != 0:
                proc2 = subprocess.run(
                    ["git", "diff", "--no-color"],
                    cwd=cwd,
                    shell=False,
                    capture_output=True,
                    text=True,
                    timeout=30,
                )
                if proc2.returncode == 0:
                    if proc2.stdout:
                        diff_parts.append(proc2.stdout)
                else:
                    err_msg = (proc2.stderr or proc2.stdout or f"exit code {proc2.returncode}").strip()
                    return write_artifact_text(artifact_dir, filename, f"# [capture_workspace_diff ERROR]: {err_msg}\n")
            else:
                err_msg = (proc.stderr or proc.stdout or f"exit code {proc.returncode}").strip()
                return write_artifact_text(artifact_dir, filename, f"# [capture_workspace_diff ERROR]: {err_msg}\n")

        # Append untracked files as standard unified diff hunks
        untracked = subprocess.run(
            ["git", "ls-files", "--others", "--exclude-standard"],
            cwd=cwd,
            shell=False,
            capture_output=True,
            text=True,
            timeout=30,
        )
        if untracked.returncode == 0 and untracked.stdout:
            real_cwd = os.path.realpath(cwd)
            for raw_line in untracked.stdout.splitlines():
                if not raw_line.strip():
                    continue
                unquoted = _unescape_git_path(raw_line)
                if _is_unsafe_path(unquoted):
                    continue
                rel_posix = _normalize_boundary(unquoted)
                if _is_ignored_runtime_path(rel_posix):
                    continue
                candidate = os.path.join(real_cwd, rel_posix)
                real_file = os.path.realpath(candidate)
                try:
                    inside_repo = os.path.commonpath([real_cwd, real_file]) == real_cwd and real_file != real_cwd
                except ValueError:
                    inside_repo = False
                if not inside_repo or not os.path.isfile(real_file):
                    continue
                file_size = os.path.getsize(real_file)
                if file_size > MAX_UNTRACKED_DIFF_BYTES:
                    diff_parts.append(
                        f"diff --git a/{rel_posix} b/{rel_posix}\n"
                        "new file mode 100644\n"
                        f"# [capture_workspace_diff NOTE]: skipped untracked file '{rel_posix}' ({file_size} bytes > {MAX_UNTRACKED_DIFF_BYTES} bytes)\n"
                    )
                    continue
                raw_bytes = Path(real_file).read_bytes()
                if b"\x00" in raw_bytes:
                    diff_parts.append(
                        f"diff --git a/{rel_posix} b/{rel_posix}\n"
                        "new file mode 100644\n"
                        f"# [capture_workspace_diff NOTE]: skipped binary untracked file '{rel_posix}'\n"
                    )
                    continue
                text = raw_bytes.decode("utf-8", errors="replace")
                lines = text.splitlines()
                if lines:
                    hunk_lines = [
                        f"diff --git a/{rel_posix} b/{rel_posix}",
                        "new file mode 100644",
                        "--- /dev/null",
                        f"+++ b/{rel_posix}",
                        f"@@ -0,0 +1,{len(lines)} @@",
                    ] + [f"+{ln}" for ln in lines]
                    if not text.endswith("\n"):
                        hunk_lines.append("\\ No newline at end of file")
                    diff_parts.append("\n".join(hunk_lines) + "\n")
                else:
                    diff_parts.append(
                        f"diff --git a/{rel_posix} b/{rel_posix}\n"
                        "new file mode 100644\n"
                        "--- /dev/null\n"
                        f"+++ b/{rel_posix}\n"
                    )
    except Exception as exc:
        return write_artifact_text(artifact_dir, filename, f"# [capture_workspace_diff ERROR]: {exc}\n")

    combined = "".join(p if (not p or p.endswith("\n")) else p + "\n" for p in diff_parts)
    return write_artifact_text(artifact_dir, filename, combined)


def filter_and_merge_findings(reviewer_report, redteam_report):
    res = _call_node_bridge(
        "_bridge_arbiter_findings",
        {
            "reviewerReport": reviewer_report if isinstance(reviewer_report, dict) else None,
            "redteamReport": redteam_report if isinstance(redteam_report, dict) else None,
            "ticket": None,
            "missionId": "",
            "stopReason": None,
            "roundsExecuted": 0,
            "errorDetail": None,
        },
    )
    merged = res.get("merged") if isinstance(res.get("merged"), dict) else {}
    return {
        "p0": list(merged.get("p0") or []),
        "p1": list(merged.get("p1") or []),
        "p2": list(merged.get("p2") or []),
        "rejectedCount": int(merged.get("rejectedCount") or 0),
        "rejectedFindings": list(merged.get("rejectedFindings") or []),
        "verdictConflicts": list(merged.get("verdictConflicts") or []),
        "fixBriefMarkdown": str(merged.get("fixBriefMarkdown") or ""),
    }


def format_verdict_conflict_summary(verdict_conflicts):
    parts = []
    for conflict in verdict_conflicts or []:
        if not isinstance(conflict, dict):
            continue
        summary = str(conflict.get("summary") or "").strip()
        if summary:
            parts.append(summary)
            continue
        source = str(conflict.get("source") or "reviewer")
        reasons = [str(r).strip() for r in (conflict.get("reasons") or []) if str(r).strip()]
        reason_str = "; ".join(reasons) if reasons else "0 accepted P0 findings remained after filtering"
        parts.append(f"Raw {source} verdict 'BLOCK' conflicted with 0 accepted P0 findings: {reason_str}")
    return " | ".join(parts) if parts else "Raw BLOCK verdict conflicted with 0 accepted P0 findings."


def build_evidence_clarification_prompt(
    source_name,
    ticket,
    conflict,
    original_report,
    context_hint="",
    skills_block="",
    extra_instructions="",
):
    rejected_items = (conflict or {}).get("rejectedFindings") if isinstance(conflict, dict) else []
    rejection_lines = []
    for item in rejected_items or []:
        if not isinstance(item, dict):
            continue
        fid = str(item.get("id") or "unnamed")
        sev = str(item.get("severity") or "P0")
        title = str(item.get("title") or "")
        loc = str(item.get("location") or "")
        evid = str(item.get("evidence") or "")
        reason = str(item.get("reason") or "Rejected by evidence specificity filter")
        rejection_lines.append(
            f"- [{fid}] ({sev}) {title} | location=`{loc}` | evidence=`{evid}` | rejectedReason: {reason}"
        )
    if not rejection_lines:
        reasons = (conflict or {}).get("reasons") if isinstance(conflict, dict) else []
        for r in reasons or ["Report returned verdict 'BLOCK' with 0 P0 findings"]:
            rejection_lines.append(f"- {r}")

    return "\n\n".join(filter(None, [
        skills_block,
        f"Bounded 1-round evidence clarification pass for ticket {ticket['id']} (source='{source_name}').",
        extra_instructions,
        format_ticket_block(ticket),
        context_hint,
        "Your previous report returned verdict='BLOCK', yet 0 P0 findings passed the deterministic evidence specificity filter.",
        "Rejected findings and preserved rejection reasons:\n" + "\n".join(rejection_lines),
        f"Previous raw report:\n```json\n{json.dumps(original_report or {}, indent=2, ensure_ascii=False)}\n```",
        (
            "Re-evaluate strictly on concrete workspace/plan evidence. Either:\n"
            "1. Supplement each genuine blocking P0 with exact `location` (`file:line`), concrete factual `evidence`, "
            "reproducible `attackPathOrRepro`, and concrete `verification`, OR\n"
            "2. Explicitly downgrade `verdict` to `'OK'` or `'OK_WITH_NOTES'` if no concrete P0 blocker exists.\n"
            f"Emit strict JSON matching schemas/finding.schema.json with source='{source_name}'."
        ),
    ]))


def reconcile_arbiter_rulings(disputed_p0s, reviewer_arbiter_res, redteam_arbiter_res=None, cap=5):
    capped = list((disputed_p0s or [])[:cap])
    overflow = list((disputed_p0s or [])[cap:])

    rev_rulings = {}
    if isinstance(reviewer_arbiter_res, dict):
        for r in reviewer_arbiter_res.get("resolutions") or []:
            if isinstance(r, dict) and isinstance(r.get("findingId"), str):
                rev_rulings[r["findingId"]] = r.get("ruling")

    rt_rulings = {}
    if isinstance(redteam_arbiter_res, dict):
        for r in redteam_arbiter_res.get("resolutions") or []:
            if isinstance(r, dict) and isinstance(r.get("findingId"), str):
                rt_rulings[r["findingId"]] = r.get("ruling")

    dismissed = []
    upheld = []
    escalated = []

    for f in capped:
        fid = f.get("id")
        rev_r = rev_rulings.get(fid)
        if rev_r == "dismissed":
            # Reviewer can NEVER unilaterally dismiss a RedTeam P0; requires mutual dismissal
            if rt_rulings.get(fid) == "dismissed":
                dismissed.append(f)
            else:
                escalated.append(f)
        elif rev_r == "upheld":
            upheld.append(f)
        else:
            escalated.append(f)

    for f in overflow:
        escalated.append(f)

    remaining_p0 = upheld + escalated
    return {
        "dismissed": dismissed,
        "upheld": upheld,
        "escalated": escalated,
        "overflow": overflow,
        "remainingP0": remaining_p0,
        "needsHumanEscalation": len(escalated) > 0,
    }


def format_fix_brief(merged, fix_round, max_fix_rounds):
    header = f"# Fix Brief (Round {fix_round}/{max_fix_rounds})"
    raw_md = str((merged or {}).get("fixBriefMarkdown") or "").strip()
    if raw_md:
        if raw_md.startswith("# Fix Brief"):
            return header + raw_md[len("# Fix Brief") :]
        return f"{header}\n\n{raw_md}"
    lines = [header]
    rejected = int((merged or {}).get("rejectedCount") or 0)
    if rejected > 0:
        lines.append(f"> Filtered {rejected} unsubstantiated finding(s).")
    for heading, bucket in (("P0 — Blocking", (merged or {}).get("p0") or []), ("P1 — Should Fix", (merged or {}).get("p1") or [])):
        lines.append(f"\n## {heading} ({len(bucket)})")
        if not bucket:
            lines.append("- None")
        for f in bucket:
            lines.extend([
                f"- **[{f['id']}] ({f['source']} / {f['category']}) {f['title']}**",
                f"  - Location: `{f['location']}`",
                f"  - Evidence: {f['evidence']}",
                f"  - Repro / Attack Path: {f['attackPathOrRepro']}",
                f"  - Minimal Fix: {f['minimalFix']}",
                f"  - Verification: {f['verification']}",
            ])
    return "\n".join(lines)


def build_residual_risk_memo(
    ticket,
    mission_id,
    stop_reason,
    rounds_executed,
    unresolved_p0,
    unresolved_p1=None,
    error_detail=None,
    verdict_conflicts=None,
):
    combined = list(unresolved_p0 or []) + list(unresolved_p1 or [])
    rev_items = [f for f in combined if isinstance(f, dict) and f.get("source") != "redteam"]
    rt_items = [f for f in combined if isinstance(f, dict) and f.get("source") == "redteam"]
    rev_verdict = "BLOCK" if any(f.get("severity") == "P0" for f in rev_items) else "OK_WITH_NOTES"
    rt_verdict = "BLOCK" if any(f.get("severity") == "P0" for f in rt_items) else "OK_WITH_NOTES"
    payload = {
        "reviewerReport": {"source": "reviewer", "verdict": rev_verdict, "findings": rev_items} if rev_items else None,
        "redteamReport": {"source": "redteam", "verdict": rt_verdict, "findings": rt_items} if rt_items else None,
        "ticket": ticket if isinstance(ticket, dict) else {"id": "T-FLOW", "acceptanceCriteria": []},
        "missionId": str(mission_id or ""),
        "stopReason": str(stop_reason or "gate_failed"),
        "roundsExecuted": max(0, int(rounds_executed or 0)),
        "errorDetail": str(error_detail) if error_detail else None,
        "verdictConflicts": list(verdict_conflicts or []),
    }
    res = _call_node_bridge("_bridge_arbiter_findings", payload)
    memo = res.get("residualRiskMemo")
    if isinstance(memo, dict):
        return memo
    raise RuntimeError("Node bridge '_bridge_arbiter_findings' did not return residualRiskMemo.")


def emit_gate_failure(
    preset,
    ticket,
    mission_id,
    artifact_dir,
    error_detail,
    fix_round=0,
    extra_artifacts=None,
    write_files=True,
):
    memo = build_residual_risk_memo(
        ticket,
        mission_id,
        "gate_failed",
        fix_round,
        [],
        [],
        error_detail=error_detail,
    )
    artifacts = {}
    if write_files and artifact_dir is not None:
        memo_ref = write_artifact_json(artifact_dir, "residual-risk-memo.json", memo)
        artifacts = {"dir": str(artifact_dir), "residualRiskMemo": memo_ref}
    if isinstance(extra_artifacts, dict):
        for k, v in extra_artifacts.items():
            if v:
                artifacts[k] = v
    return {
        "status": "residual_risk",
        "preset": preset,
        "ticketId": ticket["id"],
        "missionId": mission_id,
        "stopReason": "gate_failed",
        "error": error_detail,
        "fixRoundsExecuted": fix_round,
        "residualRiskMemo": memo,
        "artifacts": artifacts,
    }

# === PRESET: fast ===

# agy-ticket-flow S-tier fast preset (Antigravity run_workflow).
# Flow: Pre-flight Trust/HITL/Guard Gate -> Stage 0 Scout + Dynamic Skill Re-Match
# -> HITL Scope Approval Gate (for semi-auto / strict; bypass only on auto)
# -> Stage 2 Single Worker -> Stage 3a Host Gates -> Stage 3b Fresh Reviewer
# -> Stage 4 Bounded Fix Loop -> Stage 5 Delivery / ResidualRisk.

try:
    _raw_args = args
except NameError:
    _raw_args = {}
wf_args = _raw_args if isinstance(_raw_args, dict) else {}
cwd = get_workspace_cwd(wf_args)
session_key = get_workflow_session_key()
trusted = False
plan_approved_arg = bool(wf_args.get("planApproved") is True)
approved_digest_arg = str(wf_args.get("approvedPlanDigest") or "").strip().lower()
resume_from_state_arg = wf_args.get("resumeFromState", True)
raw_ticket_arg = wf_args.get("ticket")
raw_mission_id = wf_args.get("missionId")
injected_skills = str(wf_args.get("injectedSkillsBlock") or "").strip()
injected_skills_by_role = wf_args.get("injectedSkillsByRole") if isinstance(wf_args.get("injectedSkillsByRole"), dict) else None
native_skills_by_role = wf_args.get("nativeSkillsByRole") if isinstance(wf_args.get("nativeSkillsByRole"), dict) else None

# Resolve canonical mission state & ticket before pre-flight so resume works without re-passing ticket
saved_state = None
candidate_state_for_reset = None
ticket_spec_changed = False
if raw_mission_id is not None:
    mission_id = validate_mission_id(raw_mission_id)
    if plan_approved_arg or resume_from_state_arg is not False:
        saved_state = load_mission_state(cwd, mission_id)
    if saved_state and isinstance(saved_state.get("ticket"), dict) and (raw_ticket_arg is None or plan_approved_arg):
        ticket = normalize_ticket(saved_state["ticket"], default_id="T-FAST")
    else:
        ticket = normalize_ticket(raw_ticket_arg, default_id="T-FAST")
        if saved_state and raw_ticket_arg is not None and not plan_approved_arg:
            if detect_ticket_spec_changed(saved_state, ticket):
                ticket_spec_changed = True
                candidate_state_for_reset = saved_state
else:
    ticket = normalize_ticket(raw_ticket_arg, default_id="T-FAST")
    mission_id = sanitize_default_mission_id(ticket["id"], fallback="T-FAST")
    if plan_approved_arg or resume_from_state_arg is not False:
        cand_state = load_mission_state(cwd, mission_id)
        if cand_state:
            # Avoid reusing an unrelated completed/different default T-FAST mission on fresh inline invocations
            same_ticket_spec = not detect_ticket_spec_changed(cand_state, ticket)
            already_delivered = "deliver" in (cand_state.get("completedStages") or [])
            if plan_approved_arg or raw_ticket_arg is None or (same_ticket_spec and not already_delivered):
                saved_state = cand_state
            elif raw_ticket_arg is not None and not plan_approved_arg and not same_ticket_spec and not already_delivered:
                ticket_spec_changed = True
                candidate_state_for_reset = cand_state
    if saved_state and isinstance(saved_state.get("ticket"), dict) and (raw_ticket_arg is None or plan_approved_arg):
        ticket = normalize_ticket(saved_state["ticket"], default_id="T-FAST")

persisted_floor_state = saved_state
if persisted_floor_state is None:
    existing_disk_state = load_mission_state(cwd, mission_id)
    if (
        isinstance(existing_disk_state, dict)
        and "deliver" not in (existing_disk_state.get("completedStages") or [])
    ):
        persisted_floor_state = existing_disk_state

has_new_ticket = bool(plan_approved_arg and raw_ticket_arg is not None)

# Pre-flight fail-closed security gates (RT-01 / RT-02 / RT-05 / P0-1 / P0-2 / P0-3)
preflight_error = None
cfg = None
guard_state = None
hitl = "semi-auto"

cross_preset_error = check_cross_preset_resume(persisted_floor_state, "fast", mission_id)

if "hitlFloor" in wf_args:
    preflight_error = "Args.hitlFloor is forbidden (fail-closed RT-01: HITL floor is immutable)."
elif "sessionKey" in wf_args:
    preflight_error = "Args.sessionKey is forbidden (fail-closed P0-2: session identity comes only from runtime conversation context)."
elif wf_args.get("preReviewCommands"):
    preflight_error = (
        "Args.preReviewCommands is forbidden (fail-closed RT-05): "
        "host gate commands may only come from trusted configuration."
    )
elif cross_preset_error:
    preflight_error = cross_preset_error
else:
    guard_state = load_guard_state(cwd)
    if is_guard_read_only(guard_state, session_key):
        preflight_error = "Refusing to run mutating fast workflow while guard readOnly mode is active (fail-closed)."
    else:
        trust_check = resolve_effective_trusted(wf_args, guard_state)
        if not trust_check["ok"]:
            preflight_error = trust_check["error"]
        else:
            trusted = trust_check["trusted"]
            cfg = load_trusted_config(cwd, trusted=trusted)
            floor_inputs = [cfg["hitl"], get_guard_minimum_hitl(guard_state, session_key)]
            saved_hitl = get_saved_mission_hitl(persisted_floor_state)
            if saved_hitl:
                floor_inputs.append(saved_hitl)
            hitl_floor = max_hitl(*floor_inputs)
            hitl_check = enforce_hitl_floor(wf_args.get("hitl"), hitl_floor)
            if not hitl_check["ok"]:
                preflight_error = hitl_check["error"]
            else:
                hitl = hitl_check["hitl"]

if preflight_error:
    phase("Stage 5: Delivery")
    log(f"[fast] Pre-flight gate failed: {preflight_error}")
    result = emit_gate_failure("fast", ticket, mission_id, None, preflight_error, fix_round=0, write_files=False)
    print(json.dumps(result, indent=2, ensure_ascii=False))
else:
    artifact_dir = get_artifact_dir(wf_args, ticket["id"], cwd=cwd, mission_id=mission_id)
    write_artifact_json(artifact_dir, "ticket.json", ticket)
    nested_cwd_note = format_repo_cwd_instruction(cwd)
    effective_injected_skills = injected_skills if trusted else ""
    pre_review_cmds = list(cfg["gates"]["preReviewCommands"])
    gate_timeout_sec = max(1, int(cfg["gates"]["gateTimeoutMs"] / 1000))
    enforce_mandatory_read = bool(cfg["skillPolicy"].get("enforceMandatoryRead", True))
    max_fix_rounds = _parse_bounded_int(
        wf_args.get("maxFixRounds"),
        min(1, cfg["gates"]["maxFixRounds"]),
        0,
        10,
    )
    max_dynamic_skills = _parse_bounded_int(
        wf_args.get("maxDynamicSkills"),
        cfg["skillPolicy"]["maxDynamicSkillsPerAgent"],
        1,
        16,
    )

    scout_slot = resolve_slot_cfg(wf_args, "scout", "ticket-flow-scout", "flash")
    worker_slot = resolve_slot_cfg(wf_args, "worker", "ticket-flow-worker", "inherit")
    reviewer_slot = resolve_slot_cfg(wf_args, "reviewer", "ticket-flow-reviewer", "pro")

    requires_approval = hitl in ("semi-auto", "strict")
    live_approval_mode = get_effective_approval_mode(cfg, hitl)
    saved_approval_mode = get_saved_mission_approval_mode(persisted_floor_state)
    approval_mode = max_approval_mode(live_approval_mode, saved_approval_mode)
    persisted_approval_mode = approval_mode if requires_approval else saved_approval_mode

    if ticket_spec_changed:
        old_ticket = candidate_state_for_reset.get("ticket") if isinstance(candidate_state_for_reset, dict) else None
        old_digest = (
            str(candidate_state_for_reset.get("ticketDigest") or "").strip().lower()
            if isinstance(candidate_state_for_reset, dict)
            else ""
        )
        if not old_digest and isinstance(old_ticket, dict) and old_ticket:
            old_digest = compute_ticket_digest(old_ticket)
        flow_state = reset_mission_state_for_ticket_change(
            candidate_state_for_reset,
            mission_id,
            ticket,
            preset="fast",
        )
        flow_state["requiredHitl"] = hitl
        flow_state["requiredApprovalMode"] = persisted_approval_mode
        flow_state["approvalMode"] = persisted_approval_mode
        revoked_grant = revoke_stale_plan_approval_for_mission(
            cwd,
            mission_id,
            saved_state=candidate_state_for_reset,
        )
        save_mission_state(cwd, mission_id, flow_state)
        new_digest = flow_state["ticketDigest"]
        if old_digest:
            log(
                f"[fast] Ticket specification changed for mission '{mission_id}' "
                f"(ticketDigest {old_digest[:12]} -> {new_digest[:12]}); "
                f"resetting mission state and re-scouting from Stage 0"
                f"{' (revoked stale plan approval token)' if revoked_grant else ''}."
            )
        else:
            log(
                f"[fast] Mission '{mission_id}' had no persisted ticket specification; "
                f"resetting mission state for incoming ticket (ticketDigest={new_digest[:12]}) and scouting from Stage 0."
            )
    else:
        flow_state = (
            normalize_mission_state(saved_state, mission_id, ticket=ticket, preset="fast")
            if saved_state
            else create_initial_mission_state(mission_id, ticket, preset="fast")
        )
    flow_state["preset"] = "fast"
    flow_state["sizing"] = "S"
    flow_state["requiredHitl"] = hitl
    flow_state["requiredApprovalMode"] = persisted_approval_mode
    flow_state["approvalMode"] = persisted_approval_mode
    ticket = normalize_ticket(flow_state["ticket"], default_id="T-FAST")
    flow_state["ticket"] = ticket
    flow_state["ticketDigest"] = compute_ticket_digest(ticket)

    def _collect_fast_matched_skills(skill_match_res):
        candidates = ((skill_match_res or {}).get("matchResult") or {}).get("candidates") or []
        by_role = {"worker": {"mandatory": [], "optional": []}, "reviewer": {"mandatory": [], "optional": []}}
        for role_name in ("worker", "reviewer"):
            mand = []
            opt = []
            for cand in candidates:
                if not isinstance(cand, dict) or not cand.get("name"):
                    continue
                s_roles = cand.get("suggestedRoles") or []
                if s_roles and role_name not in s_roles:
                    continue
                if len(mand) + len(opt) >= max_dynamic_skills:
                    break
                cname = str(cand["name"]).strip()
                if not cname:
                    continue
                if cand.get("mode") == "mandatory":
                    if cname not in mand:
                        mand.append(cname)
                else:
                    if cname not in opt and cname not in mand:
                        opt.append(cname)
            by_role[role_name] = {"mandatory": mand, "optional": opt}
        return by_role

    # Stage 0: Scout + Deterministic Affected-File Extraction & Skill Re-Match
    scope_mutated = bool(ticket_spec_changed)
    context_integrity_error = None
    context_reconfirm_required = False
    scope_digest = ""
    context_ref = ""
    context_md = ""
    affected_files = []
    writable_files = []
    related_files = []
    write_scope_enforced = False
    has_saved_scout = (
        "scout" in flow_state["completedStages"]
        and bool(flow_state.get("contextRef"))
        and isinstance(flow_state.get("fastScope"), dict)
    )
    if has_saved_scout:
        saved_fast_scope = flow_state["fastScope"]
        scope_ctx_sha = str(saved_fast_scope.get("contextSha256") or "").strip().lower()
        state_ctx_sha = str(flow_state.get("contextSha256") or "").strip().lower()
        if scope_ctx_sha and state_ctx_sha and scope_ctx_sha != state_ctx_sha:
            ctx_check = {
                "ok": False,
                "text": "",
                "actualSha256": "",
                "error": (
                    f"Mission state contextSha256 mismatch between fastScope ({scope_ctx_sha[:12]}) "
                    f"and mission state ({state_ctx_sha[:12]}); re-scout and re-confirm context before continuing."
                ),
            }
        else:
            expected_ctx_sha = scope_ctx_sha or state_ctx_sha
            ctx_check = verify_context_artifact_integrity(flow_state.get("contextRef"), expected_ctx_sha)
        if not ctx_check["ok"]:
            if plan_approved_arg:
                context_integrity_error = ctx_check["error"]
            else:
                log(
                    f"[fast] Context integrity check failed ({ctx_check['error']}); "
                    "invalidating stale scout state and re-scouting."
                )
                flow_state["completedStages"] = [s for s in flow_state["completedStages"] if s != "scout"]
                flow_state["contextRef"] = ""
                flow_state["contextSha256"] = ""
                flow_state["contextSummary"] = ""
                flow_state["affectedFiles"] = []
                flow_state["writableFiles"] = []
                flow_state["relatedFiles"] = []
                flow_state["scopeViolation"] = None
                flow_state["fastScope"] = None
                flow_state["pendingPlanDigest"] = ""
                flow_state["approvedPlanDigest"] = ""
                flow_state["awaitingPlanApproval"] = False
                flow_state["planApproved"] = False
                flow_state["matchedSkillsByRole"] = None
                context_reconfirm_required = True
                has_saved_scout = False
        else:
            context_ref = str(flow_state.get("contextRef") or "")
            context_md = ctx_check["text"]
            if not state_ctx_sha and ctx_check["actualSha256"]:
                flow_state["contextSha256"] = ctx_check["actualSha256"]

    if context_integrity_error:
        pass
    elif not has_saved_scout:
        phase("Stage 0: Scout")
        log(f"[fast] Scouting workspace for {ticket['id']}")
        scout_skill_bundle = render_role_skills(
            cwd,
            [{"id": "scout", "role": "scout", "mandatory": ["ticket-intake"], "optional": [], "selected": []}],
            trusted=trusted,
            enforce_mandatory_read=enforce_mandatory_read,
            fallback_injected_block=effective_injected_skills,
            injected_skills_by_role=injected_skills_by_role,
            native_skills_by_role=native_skills_by_role,
        )
        scout_skills_block = scout_skill_bundle["rendered"].get("scout", "")
        scout_prompt = "\n\n".join(filter(None, [
            scout_skills_block,
            f"Perform fast Stage 0 read-only reconnaissance for ticket {ticket['id']} in `{cwd}`.",
            nested_cwd_note,
            format_ticket_block(ticket),
            "Return a concise Markdown context map: writable target files vs read-only related/reference files (with line ranges), shared contracts, verify commands, and key risks.",
        ]))
        context_md = await agent(
            prompt=scout_prompt,
            schema={"type": "string"},
            role=f"Scout ({ticket['id']})",
            type_name=scout_slot["agent"],
            workspace="inherit",
            model=scout_slot["model"],
        )
        context_ref = write_artifact_text(artifact_dir, "context.md", context_md)
        arg_files = [str(f).strip() for f in (wf_args.get("affectedFiles") or []) if isinstance(f, str) and f.strip()]
        discovered_files = extract_affected_files_from_context(context_md, cwd=cwd)
        raw_affected_files = list(dict.fromkeys(arg_files + discovered_files))
        scope_files = derive_fast_scope_files(wf_args, ticket, context_md, raw_affected_files, cwd=cwd)
        affected_files = list(scope_files["affectedFiles"])
        writable_files = list(scope_files["writableFiles"])
        related_files = list(scope_files["relatedFiles"])
        write_scope_enforced = bool(scope_files["writeScopeEnforced"])

        skill_match = match_skills_for_workspace(
            cwd,
            trusted=trusted,
            affected_files=affected_files,
            risk_hints=ticket.get("riskHints") or [],
            roles=["worker", "reviewer"],
            max_per_role=max_dynamic_skills,
        )
        matched_skills_by_role = _collect_fast_matched_skills(skill_match)

        context_sha256 = hashlib.sha256(str(context_md).encode("utf-8")).hexdigest()
        fast_scope = {
            "preset": "fast",
            "ticketId": ticket["id"],
            "goal": ticket["goal"],
            "acceptanceCriteria": list(ticket.get("acceptanceCriteria") or []),
            "constraints": list(ticket.get("constraints") or []),
            "nonGoals": list(ticket.get("nonGoals") or []),
            "riskHints": list(ticket.get("riskHints") or []),
            "ticketDigest": flow_state["ticketDigest"],
            "affectedFiles": affected_files,
            "writableFiles": writable_files,
            "relatedFiles": related_files,
            "writeScopeEnforced": write_scope_enforced,
            "contextSha256": context_sha256,
        }
        scope_digest = compute_plan_digest(fast_scope)

        flow_state["contextRef"] = context_ref
        flow_state["contextSha256"] = context_sha256
        flow_state["contextSummary"] = str(context_md)[:8000]
        flow_state["affectedFiles"] = affected_files
        flow_state["writableFiles"] = writable_files
        flow_state["relatedFiles"] = related_files
        flow_state["fastScope"] = fast_scope
        flow_state["pendingPlanDigest"] = scope_digest
        flow_state["matchedSkillsByRole"] = matched_skills_by_role
        _mark_stage_completed(flow_state, "intake")
        _mark_stage_completed(flow_state, "scout")
        flow_state["currentStage"] = "implement"
        flow_state["nextReadyAction"] = f"Approve fast scope (digest={scope_digest[:12]}) and implement {ticket['id']}"
        scope_mutated = True
        save_mission_state(cwd, mission_id, flow_state)
    else:
        fast_scope = flow_state["fastScope"]
        affected_files = list(
            fast_scope.get("affectedFiles")
            if isinstance(fast_scope.get("affectedFiles"), list)
            else (flow_state.get("affectedFiles") or [])
        )
        if isinstance(fast_scope.get("writableFiles"), list):
            writable_files = [
                _normalize_boundary(p)
                for p in fast_scope.get("writableFiles")
                if isinstance(p, str) and p.strip()
            ]
            writable_files = [p for p in dict.fromkeys(writable_files) if p]
        else:
            writable_files = list(affected_files)
        if isinstance(fast_scope.get("relatedFiles"), list):
            related_files = [
                _normalize_boundary(p)
                for p in fast_scope.get("relatedFiles")
                if isinstance(p, str) and p.strip()
            ]
            related_files = [p for p in dict.fromkeys(related_files) if p]
        else:
            related_files = []
        if isinstance(fast_scope.get("writeScopeEnforced"), bool):
            write_scope_enforced = fast_scope["writeScopeEnforced"]
        else:
            write_scope_enforced = bool(writable_files)
        scope_digest = compute_plan_digest(fast_scope)
        flow_state["pendingPlanDigest"] = scope_digest
        matched_skills_by_role = flow_state.get("matchedSkillsByRole")
        if not isinstance(matched_skills_by_role, dict):
            skill_match = match_skills_for_workspace(
                cwd,
                trusted=trusted,
                affected_files=affected_files,
                risk_hints=ticket.get("riskHints") or [],
                roles=["worker", "reviewer"],
                max_per_role=max_dynamic_skills,
            )
            matched_skills_by_role = _collect_fast_matched_skills(skill_match)
            flow_state["matchedSkillsByRole"] = matched_skills_by_role

    # HITL Scope Approval Gate (enforced for semi-auto / strict; auto proceeds directly)
    requires_approval = hitl in ("semi-auto", "strict") or context_reconfirm_required
    persisted_approval_mode = approval_mode if requires_approval else saved_approval_mode
    flow_state["requiredHitl"] = hitl
    flow_state["requiredApprovalMode"] = persisted_approval_mode
    flow_state["approvalMode"] = persisted_approval_mode
    approved = (
        False
        if context_integrity_error
        else verify_and_consume_workflow_approval(
            cwd=cwd,
            mission_id=mission_id,
            plan_digest=scope_digest,
            plan_approved_arg=plan_approved_arg,
            approved_digest_arg=approved_digest_arg,
            plan_mutated=scope_mutated,
            has_new_ticket=has_new_ticket,
            resume_from_state=resume_from_state_arg,
            allow_force_ask=(approval_mode == "force_ask"),
        )
    )

    if context_integrity_error:
        phase("Stage 5: Delivery")
        flow_state["currentStage"] = "blocked"
        flow_state["planApproved"] = False
        flow_state["nextReadyAction"] = (
            f"Re-scout and re-confirm context for {ticket['id']} (context.md integrity check failed)"
        )
        save_mission_state(cwd, mission_id, flow_state)
        log(f"[fast] Context integrity gate failed (fail-closed): {context_integrity_error}")
        result = emit_gate_failure(
            "fast",
            ticket,
            mission_id,
            artifact_dir,
            context_integrity_error,
            fix_round=int(flow_state.get("fixRound") or 0),
            extra_artifacts={"context": flow_state.get("contextRef")},
        )
        print(json.dumps(result, indent=2, ensure_ascii=False))
    elif requires_approval and not approved:
        flow_state["awaitingPlanApproval"] = True
        flow_state["planApproved"] = False
        flow_state["pendingPlanDigest"] = scope_digest
        flow_state["requiredHitl"] = hitl
        flow_state["requiredApprovalMode"] = approval_mode
        flow_state["approvalMode"] = approval_mode
        flow_state["currentStage"] = "implement"
        flow_state["nextReadyAction"] = f"Approve fast scope (digest={scope_digest[:12]}) and resume mission {mission_id}"
        save_mission_state(cwd, mission_id, flow_state)
        approval_cmd = format_approval_command(cwd, mission_id, scope_digest)
        next_step_text = (
            f"Approval mode is 'force_ask': review fast scope and resume via "
            f"/ticket-flow --preset fast --approve-plan --resume {mission_id} "
            f"(binding approvedPlanDigest={scope_digest}); Antigravity will prompt interactive confirmation before Stage 2.\n"
            f"Alternatively, grant via operator CLI:\n  {approval_cmd}"
            if approval_mode == "force_ask"
            else (
                f"Review fast scope and grant approval via:\n  {approval_cmd}\n"
                f"Then resume via /ticket-flow --preset fast --approve-plan --resume {mission_id} "
                f"(binding approvedPlanDigest={scope_digest})."
            )
        )
        pause_payload = {
            "status": "awaiting_plan_approval",
            "preset": "fast",
            "ticketId": ticket["id"],
            "ticketDigest": flow_state["ticketDigest"],
            "missionId": mission_id,
            "hitl": hitl,
            "approvalMode": approval_mode,
            "pendingPlanDigest": scope_digest,
            "scope": fast_scope,
            "approvalCommand": approval_cmd,
            "nextStep": next_step_text,
            "artifacts": {"dir": str(artifact_dir), "context": context_ref},
        }
        log(
            f"[fast] Paused for HITL ({hitl}, mode={approval_mode}) scope approval; pendingPlanDigest={scope_digest[:12]}... "
            f"writableFiles={writable_files} relatedFiles={related_files}"
        )
        print(json.dumps(pause_payload, indent=2, ensure_ascii=False))
    else:
        flow_state["awaitingPlanApproval"] = False
        if requires_approval:
            flow_state["planApproved"] = True
            flow_state["approvedPlanDigest"] = scope_digest
        flow_state["requiredHitl"] = hitl
        flow_state["requiredApprovalMode"] = persisted_approval_mode
        flow_state["approvalMode"] = persisted_approval_mode
        flow_state["currentStage"] = "implement"
        flow_state["nextReadyAction"] = f"Implement S-tier ticket {ticket['id']}"
        save_mission_state(cwd, mission_id, flow_state)

        worker_matched = matched_skills_by_role.get("worker") if isinstance(matched_skills_by_role, dict) else {}
        reviewer_matched = matched_skills_by_role.get("reviewer") if isinstance(matched_skills_by_role, dict) else {}
        role_skill_bundle = render_role_skills(
            cwd,
            [
                {
                    "id": "worker",
                    "role": "worker",
                    "mandatory": list((worker_matched or {}).get("mandatory") or []),
                    "optional": list((worker_matched or {}).get("optional") or []),
                    "selected": [],
                },
                {
                    "id": "reviewer",
                    "role": "reviewer",
                    "mandatory": ["evidence-review"],
                    "optional": list((reviewer_matched or {}).get("optional") or []),
                    "selected": list((reviewer_matched or {}).get("mandatory") or []),
                },
            ],
            trusted=trusted,
            enforce_mandatory_read=enforce_mandatory_read,
            fallback_injected_block=effective_injected_skills,
            injected_skills_by_role=injected_skills_by_role,
            native_skills_by_role=native_skills_by_role,
        )
        worker_skills_block = role_skill_bundle["rendered"].get("worker", "")
        reviewer_skills_block = role_skill_bundle["rendered"].get("reviewer", "")

        fix_round = int(flow_state.get("fixRound") or 0)
        last_merged = {
            "p0": [],
            "p1": [],
            "p2": [],
            "rejectedCount": 0,
            "rejectedFindings": [],
            "verdictConflicts": [],
        }
        last_gate = None
        stage4_verifications = {}
        stop_reason = None
        gate_error_detail = None
        dispute_error_detail = None
        verdict_conflicts_ref = None
        last_scope_violation = None
        worker_result = {}
        worker_session = None

        live_guard = load_guard_state(cwd)
        if is_guard_read_only(live_guard, session_key):
            stop_reason = "gate_failed"
            gate_error_detail = "Refusing to execute mutating Stage 2 worker while guard readOnly mode is active (fail-closed)."

        fast_worker_receipt = (flow_state.get("taskReceipts") or {}).get("fast-worker")
        worker_receipt_failed = isinstance(fast_worker_receipt, dict) and fast_worker_receipt.get("state") == "failed"
        stage2_already_done = (
            not worker_receipt_failed
            and (
                "implement" in flow_state["completedStages"]
                or (isinstance(fast_worker_receipt, dict) and fast_worker_receipt.get("state") == "completed")
            )
        )

        def _capture_fast_pending_conflicts(snap):
            pending_cm = list(flow_state.get("pendingConflictFiles") or [])
            scan = scan_workspace_conflict_markers(
                cwd,
                before_snap=snap,
                target_paths=pending_cm if pending_cm else None,
            )
            if scan.get("files"):
                _record_pending_conflict_files(flow_state, scan["files"])
            return scan

        def _format_fast_scope_guidance():
            if write_scope_enforced:
                return "\n".join([
                    f"Writable files (STRICT writeBoundaries): {json.dumps(writable_files, ensure_ascii=False)}",
                    f"Read-only related files: {json.dumps(related_files, ensure_ascii=False)}",
                    "You MUST ONLY modify files inside Writable files (STRICT writeBoundaries). "
                    "Do NOT edit Read-only related files or any out-of-scope file; "
                    "if scope expansion is required, stop and report it in escalations.",
                ])
            lines = [
                "Writable files (STRICT writeBoundaries): [] (unscoped fast run; repo-relative safe paths only)",
                f"Read-only related files: {json.dumps(related_files, ensure_ascii=False)}",
            ]
            if related_files:
                lines.append("Do NOT modify any file listed in Read-only related files.")
            return "\n".join(lines)

        def _build_fast_scope_violation_result(phase_label, actual_changed, violations, before_snap=None):
            out_of_scope = list(
                dict.fromkeys(
                    str(v.get("path")).strip()
                    for v in (violations or [])
                    if isinstance(v, dict) and isinstance(v.get("path"), str) and v.get("path").strip()
                )
            )
            if not out_of_scope:
                out_of_scope = list(actual_changed)
            v_detail = "; ".join(
                f"{v.get('path', '?')}: {v.get('reason', 'outside approved writableFiles')}"
                if isinstance(v, dict)
                else str(v)
                for v in (violations or [])
            )
            approved_display = json.dumps(writable_files, ensure_ascii=False)
            related_display = json.dumps(related_files, ensure_ascii=False)
            out_display = ", ".join(out_of_scope) if out_of_scope else "(unknown)"
            err_msg = (
                f"{phase_label} modified out-of-scope file(s) [{out_display}] outside approved writableFiles "
                f"{approved_display} (read-only relatedFiles={related_display}; "
                f"actual changedFiles={json.dumps(actual_changed, ensure_ascii=False)}): {v_detail}. "
                f"Delivery blocked. Please confirm whether to expand the approved write scope (writableFiles) "
                f"to include [{out_display}] and re-approve, or revert the out-of-scope edits."
            )
            before_head = str((before_snap or {}).get("head") or "")
            after_head = get_git_head(cwd) if isinstance(before_snap, dict) and before_snap.get("isGit") else ""
            committed_violation = bool(before_head and after_head and after_head != before_head)
            scope_violation = {
                "phase": phase_label,
                "approvedWritableFiles": list(writable_files),
                "readOnlyRelatedFiles": list(related_files),
                "actualChangedFiles": list(actual_changed),
                "outOfScopeFiles": out_of_scope,
                "violations": list(violations or []),
                "requiresScopeExpansionConfirmation": True,
                "committedViolation": committed_violation,
                "beforeHead": before_head,
                "afterHead": after_head,
            }
            return {
                "ok": False,
                "changedFiles": list(actual_changed),
                "error": err_msg,
                "scopeViolation": scope_violation,
            }

        def _check_unresolved_fast_scope_violation(phase_label):
            prev = flow_state.get("scopeViolation")
            if not isinstance(prev, dict):
                return None
            prev_out = [
                _normalize_boundary(p)
                for p in (prev.get("outOfScopeFiles") or [])
                if isinstance(p, str) and p.strip()
            ]
            prev_out = [p for p in dict.fromkeys(prev_out) if p and p != "."]
            if not prev_out:
                return None

            rel_match = (
                match_paths_against_patterns(cwd, related_files, prev_out, fail_closed=True)
                if related_files
                else {"ok": True, "matched": [], "unmatched": list(prev_out), "error": ""}
            )
            if not rel_match["ok"]:
                return _build_fast_scope_violation_result(
                    phase_label,
                    prev_out,
                    [{"path": ".", "reason": rel_match["error"]}],
                )
            forbidden_prev = list(rel_match["matched"])
            if write_scope_enforced:
                still_disallowed = list(
                    dict.fromkeys(
                        _filter_uncovered_paths(prev_out, writable_files, cwd=cwd)
                        + forbidden_prev
                    )
                )
            else:
                still_disallowed = list(
                    dict.fromkeys(
                        forbidden_prev + [p for p in prev_out if _is_unsafe_path(p)]
                    )
                )
            if not still_disallowed:
                return None

            cur_snap = snapshot_workspace_files(cwd)
            if cur_snap.get("gitError"):
                return _build_fast_scope_violation_result(
                    phase_label,
                    still_disallowed,
                    [{"path": ".", "reason": f"Git status failed while verifying prior scope violation (fail-closed): {cur_snap['gitError']}"}],
                )
            if not cur_snap.get("isGit"):
                return None

            cur_entries = cur_snap.get("entries") or {}
            dirty_unresolved = [p for p in still_disallowed if p in cur_entries]
            committed_unresolved = []
            if prev.get("committedViolation") and prev.get("beforeHead"):
                cur_head = str(cur_snap.get("head") or "")
                if not cur_head:
                    committed_unresolved = list(still_disallowed)
                elif cur_head != str(prev.get("beforeHead")):
                    try:
                        d_proc = subprocess.run(
                            ["git", "diff", "--name-only", "-z", f"{prev['beforeHead']}..HEAD"],
                            cwd=cwd,
                            shell=False,
                            capture_output=True,
                            timeout=30,
                        )
                        if d_proc.returncode != 0:
                            committed_unresolved = list(still_disallowed)
                        else:
                            committed_paths = {
                                _normalize_boundary(tok.decode("utf-8", errors="replace"))
                                for tok in (d_proc.stdout or b"").split(b"\x00")
                                if tok
                            }
                            committed_unresolved = [p for p in still_disallowed if p in committed_paths]
                    except Exception:
                        committed_unresolved = list(still_disallowed)

            unresolved = list(dict.fromkeys(dirty_unresolved + committed_unresolved))
            if not unresolved:
                return None

            violations = [
                {
                    "path": p,
                    "reason": f"Unresolved out-of-scope edit remains in workspace outside approved writableFiles {writable_files}.",
                }
                for p in unresolved
            ]
            res = _build_fast_scope_violation_result(phase_label, unresolved, violations)
            if committed_unresolved:
                res["scopeViolation"]["committedViolation"] = True
                res["scopeViolation"]["beforeHead"] = str(prev.get("beforeHead") or "")
                res["scopeViolation"]["afterHead"] = str(cur_snap.get("head") or "")
            return res

        def _verify_fast_write_scope(phase_label, before_snap, w_res):
            reported_files = list(w_res.get("changedFiles") or []) if isinstance(w_res, dict) else []
            allowed_bounds = list(writable_files) if write_scope_enforced else ["**"]
            bnd_res = verify_serial_write_boundaries(
                cwd,
                before_snap,
                allowed_bounds,
                reported_files,
            )
            violations = list(bnd_res.get("violations") or [])
            actual_changed = list(bnd_res.get("changedFiles") or [])

            if related_files and actual_changed:
                rel_match = match_paths_against_patterns(cwd, related_files, actual_changed, fail_closed=True)
                if not rel_match["ok"]:
                    violations.append({"path": ".", "reason": rel_match["error"]})
                else:
                    existing_v_paths = {
                        _normalize_boundary(v.get("path"))
                        for v in violations
                        if isinstance(v, dict) and isinstance(v.get("path"), str)
                    }
                    for norm_ch in rel_match["matched"]:
                        if norm_ch not in existing_v_paths:
                            violations.append(
                                {
                                    "path": norm_ch,
                                    "reason": (
                                        f"Write path '{norm_ch}' matches read-only/forbidden pattern "
                                        f"in relatedFiles {related_files} (exclusions override writableFiles)."
                                    ),
                                }
                            )
                            existing_v_paths.add(norm_ch)

            if not bnd_res["ok"] or violations:
                return _build_fast_scope_violation_result(
                    phase_label,
                    actual_changed,
                    violations,
                    before_snap=before_snap,
                )

            unresolved = _check_unresolved_fast_scope_violation(phase_label)
            if unresolved is not None:
                return unresolved

            return {"ok": True, "changedFiles": actual_changed, "error": "", "scopeViolation": None}

        if stop_reason is None and stage2_already_done:
            worker_result = hydrate_task_output(artifact_dir, "fast-worker", fast_worker_receipt)
            unresolved_scope = _check_unresolved_fast_scope_violation("Stage 2 resume")
            if unresolved_scope is not None:
                flow_state["scopeViolation"] = unresolved_scope["scopeViolation"]
                save_mission_state(cwd, mission_id, flow_state)
                stop_reason = "gate_failed"
                gate_error_detail = unresolved_scope["error"]
                last_scope_violation = unresolved_scope["scopeViolation"]
                log(f"[fast] Resume write-scope check failed (fail-closed): {gate_error_detail}")
            else:
                if flow_state.get("scopeViolation"):
                    flow_state["scopeViolation"] = None
                    save_mission_state(cwd, mission_id, flow_state)
                resume_cm_targets = list(
                    dict.fromkeys(
                        list(flow_state.get("pendingConflictFiles") or [])
                        + list((fast_worker_receipt or {}).get("changedFiles") or [])
                    )
                )
                cm_scan = scan_workspace_conflict_markers(cwd, target_paths=resume_cm_targets)
                if not cm_scan["ok"] or cm_scan["files"]:
                    if cm_scan["files"]:
                        _record_pending_conflict_files(flow_state, cm_scan["files"])
                    cm_err = (
                        cm_scan["error"]
                        if not cm_scan["ok"]
                        else "Workspace contains unresolved Git conflict markers or unmerged paths: " + ", ".join(cm_scan["files"])
                    )
                    save_mission_state(cwd, mission_id, flow_state)
                    stop_reason = "gate_failed"
                    gate_error_detail = cm_err
                    log(f"[fast] Resume conflict-marker check failed (fail-closed): {cm_err}")
                else:
                    if flow_state.get("pendingConflictFiles"):
                        _clear_pending_conflict_files(flow_state)
                        save_mission_state(cwd, mission_id, flow_state)
                    log(f"[fast] Stage 2 already completed for {ticket['id']}; skipping worker re-execution.")
        elif stop_reason is None:
            # Stage 2: Single Worker (kept stateful via called agent for Stage 4 fix rounds)
            phase("Stage 2: Implement")
            scope_guidance = _format_fast_scope_guidance()
            worker_session = agent(
                prompt="\n\n".join(filter(None, [
                    worker_skills_block,
                    f"You are implementing S-tier ticket {ticket['id']} in `{cwd}`.",
                    nested_cwd_note,
                    scope_guidance,
                    "Follow all constraints, keep diffs minimal, run targeted tests, and report structured results.",
                ])),
                schema=WORKER_RESULT_SCHEMA,
                role=f"Worker ({ticket['id']})",
                type_name=worker_slot["agent"],
                workspace="inherit",
                model=worker_slot["model"],
            )

            impl_prompt = "\n\n".join(filter(None, [
                worker_skills_block,
                nested_cwd_note,
                format_ticket_block(ticket),
                scope_guidance,
                f"Scout context artifact: `{context_ref}`\n\n{context_md[:6000]}",
                "Implement the requested change minimally, add/update focused tests, verify with project test commands, "
                "and populate `verificationChecks` in your finish JSON with `{command, status, exitCode, evidence}` "
                "(status: `'passed'`|`'failed'`|`'unverified'`|`'skipped'`).",
            ]))
            stage2_before_snap = snapshot_workspace_files(cwd)
            worker_result = await worker_session(impl_prompt, WORKER_RESULT_SCHEMA)
            write_artifact_json(artifact_dir, "task-fast-worker.json", worker_result)
            worker_v_audit = audit_worker_verification("fast-worker", worker_result)
            worker_err = check_worker_result_failure("fast-worker", worker_result)
            if worker_err:
                cm_early = _capture_fast_pending_conflicts(stage2_before_snap)
                flow_state["taskReceipts"]["fast-worker"] = {
                    "state": "failed",
                    "agentSlot": "worker",
                    "changedFiles": list(
                        dict.fromkeys(
                            (list(worker_result.get("changedFiles") or []) if isinstance(worker_result, dict) else [])
                            + list(cm_early.get("files") or [])
                        )
                    ),
                    "verificationStatus": worker_v_audit["status"],
                    "verificationChecks": worker_v_audit["checks"],
                    "error": worker_err,
                }
                save_mission_state(cwd, mission_id, flow_state)
                stop_reason = "gate_failed"
                gate_error_detail = worker_err
                log(f"[fast] Worker failed/escalated (fail-closed): {worker_err}")
            else:
                bnd_check = _verify_fast_write_scope("Stage 2 implementation", stage2_before_snap, worker_result)
                if not bnd_check["ok"]:
                    cm_early = _capture_fast_pending_conflicts(stage2_before_snap)
                    flow_state["taskReceipts"]["fast-worker"] = {
                        "state": "failed",
                        "agentSlot": "worker",
                        "changedFiles": list(
                            dict.fromkeys(
                                list(bnd_check["changedFiles"])
                                + list(cm_early.get("files") or [])
                            )
                        ),
                        "verificationStatus": worker_v_audit["status"],
                        "verificationChecks": worker_v_audit["checks"],
                        "error": bnd_check["error"],
                    }
                    flow_state["scopeViolation"] = bnd_check["scopeViolation"]
                    save_mission_state(cwd, mission_id, flow_state)
                    stop_reason = "gate_failed"
                    gate_error_detail = bnd_check["error"]
                    last_scope_violation = bnd_check["scopeViolation"]
                    log(f"[fast] Write-scope boundary check failed (fail-closed): {bnd_check['error']}")
                else:
                    pending_cm = list(flow_state.get("pendingConflictFiles") or [])
                    cm_scan = scan_workspace_conflict_markers(
                        cwd,
                        before_snap=stage2_before_snap,
                        target_paths=pending_cm if pending_cm else None,
                    )
                    if not cm_scan["ok"] or cm_scan["files"]:
                        if cm_scan["files"]:
                            _record_pending_conflict_files(flow_state, cm_scan["files"])
                        cm_err = (
                            cm_scan["error"]
                            if not cm_scan["ok"]
                            else "Workspace contains unresolved Git conflict markers or unmerged paths: " + ", ".join(cm_scan["files"])
                        )
                        failed_files = list(
                            dict.fromkeys(
                                list(bnd_check["changedFiles"])
                                + list(worker_result.get("changedFiles") or [])
                                + list(cm_scan.get("files") or [])
                            )
                        )
                        flow_state["taskReceipts"]["fast-worker"] = {
                            "state": "failed",
                            "agentSlot": "worker",
                            "changedFiles": failed_files,
                            "verificationStatus": worker_v_audit["status"],
                            "verificationChecks": worker_v_audit["checks"],
                            "error": cm_err,
                        }
                        save_mission_state(cwd, mission_id, flow_state)
                        stop_reason = "gate_failed"
                        gate_error_detail = cm_err
                        log(f"[fast] Conflict-marker check failed (fail-closed): {cm_err}")
                    else:
                        _clear_pending_conflict_files(flow_state)
                        flow_state["scopeViolation"] = None
                        verified_changed = list(
                            dict.fromkeys(
                                list(bnd_check["changedFiles"])
                                + list(worker_result.get("changedFiles") or [])
                            )
                        )
                        flow_state["taskReceipts"]["fast-worker"] = {
                            "state": "completed",
                            "agentSlot": "worker",
                            "changedFiles": verified_changed,
                            "verificationStatus": worker_v_audit["status"],
                            "verificationChecks": worker_v_audit["checks"],
                        }
                        _mark_stage_completed(flow_state, "implement")
                        flow_state["currentStage"] = "gate"
                        flow_state["nextReadyAction"] = f"Run Stage 3 verification gates and review for {ticket['id']}"
                        save_mission_state(cwd, mission_id, flow_state)
                        log(f"[fast] Worker changed {len(verified_changed)} file(s).")

        if stop_reason is None and worker_session is None:
            worker_session = agent(
                prompt="\n\n".join(filter(None, [
                    worker_skills_block,
                    f"You are the Stage 4 remediation worker for S-tier ticket {ticket['id']} in `{cwd}`.",
                    nested_cwd_note,
                    _format_fast_scope_guidance(),
                    "Follow all constraints, keep diffs minimal, run targeted tests, and report structured results.",
                ])),
                schema=WORKER_RESULT_SCHEMA,
                role=f"FixWorker ({ticket['id']})",
                type_name=worker_slot["agent"],
                workspace="inherit",
                model=worker_slot["model"],
            )

        # Stage 3a: Deterministic Host Gates + Stage 3b: Fresh Reviewer + Stage 4: Bounded Fix Loop
        while stop_reason is None:
            phase(f"Stage 3a: Host Gates (round {fix_round})")
            live_guard = load_guard_state(cwd)
            live_read_only = is_guard_read_only(live_guard, session_key)
            last_gate = await run_host_gates(
                pre_review_cmds,
                cwd,
                timeout_sec=gate_timeout_sec,
                trusted=trusted,
                read_only=live_read_only,
            )
            if not last_gate["ok"]:
                gate_error_detail = str(last_gate.get("error") or last_gate.get("failedCommand") or "Host gate failed")
                log(f"[fast] Host gate failed: {gate_error_detail}")
                if fix_round >= max_fix_rounds or not trusted or live_read_only:
                    stop_reason = "gate_failed"
                    break
                fix_round += 1
                flow_state["fixRound"] = fix_round
                flow_state["currentStage"] = "fix"
                save_mission_state(cwd, mission_id, flow_state)
                phase(f"Stage 4: Gate Fix (round {fix_round}/{max_fix_rounds})")
                fix_before_snap = snapshot_workspace_files(cwd)
                worker_result = await worker_session(
                    "\n\n".join([
                        _format_fast_scope_guidance(),
                        f"Deterministic pre-review gate failed:\n{json.dumps(last_gate, indent=2)}\n"
                        "Fix the root cause, re-verify, and populate `verificationChecks` with `{command, status, exitCode, evidence}`.",
                    ]),
                    WORKER_RESULT_SCHEMA,
                )
                gate_fix_label = f"fast-gate-fix-r{fix_round}"
                stage4_verifications[gate_fix_label] = audit_worker_verification(gate_fix_label, worker_result)
                fix_err = check_worker_result_failure(gate_fix_label, worker_result)
                if fix_err:
                    cm_early = _capture_fast_pending_conflicts(fix_before_snap)
                    if cm_early.get("files"):
                        save_mission_state(cwd, mission_id, flow_state)
                    stop_reason = "gate_failed"
                    gate_error_detail = fix_err
                    log(f"[fast] Gate fix failed/escalated (fail-closed): {fix_err}")
                    break
                bnd_check = _verify_fast_write_scope(
                    f"Stage 4 gate fix (round {fix_round})",
                    fix_before_snap,
                    worker_result,
                )
                if not bnd_check["ok"]:
                    cm_early = _capture_fast_pending_conflicts(fix_before_snap)
                    prev_receipt = (flow_state.get("taskReceipts") or {}).get("fast-worker") or {}
                    flow_state["taskReceipts"]["fast-worker"] = {
                        "state": "failed",
                        "agentSlot": "worker",
                        "changedFiles": list(
                            dict.fromkeys(
                                list(prev_receipt.get("changedFiles") or [])
                                + list(bnd_check["changedFiles"])
                                + list(cm_early.get("files") or [])
                            )
                        ),
                        "error": bnd_check["error"],
                    }
                    flow_state["scopeViolation"] = bnd_check["scopeViolation"]
                    save_mission_state(cwd, mission_id, flow_state)
                    stop_reason = "gate_failed"
                    gate_error_detail = bnd_check["error"]
                    last_scope_violation = bnd_check["scopeViolation"]
                    log(f"[fast] Gate fix write-scope boundary check failed (fail-closed): {bnd_check['error']}")
                    break
                pending_cm = list(flow_state.get("pendingConflictFiles") or [])
                cm_scan = scan_workspace_conflict_markers(
                    cwd,
                    before_snap=fix_before_snap,
                    target_paths=pending_cm if pending_cm else None,
                )
                if not cm_scan["ok"] or cm_scan["files"]:
                    if cm_scan["files"]:
                        _record_pending_conflict_files(flow_state, cm_scan["files"])
                        save_mission_state(cwd, mission_id, flow_state)
                    stop_reason = "gate_failed"
                    gate_error_detail = (
                        cm_scan["error"]
                        if not cm_scan["ok"]
                        else "Stage 4 gate fix left unresolved Git conflict markers or unmerged paths: " + ", ".join(cm_scan["files"])
                    )
                    log(f"[fast] Gate fix conflict-marker check failed (fail-closed): {gate_error_detail}")
                    break
                if pending_cm or flow_state.get("scopeViolation"):
                    _clear_pending_conflict_files(flow_state)
                    flow_state["scopeViolation"] = None
                    save_mission_state(cwd, mission_id, flow_state)
                continue

            diff_ref = capture_workspace_diff(cwd, artifact_dir, f"change-round-{fix_round}.diff")

            phase(f"Stage 3b: Fresh Reviewer (round {fix_round})")
            review_prompt = "\n\n".join(filter(None, [
                reviewer_skills_block,
                f"Perform fresh-context evidence-driven code review for ticket {ticket['id']} in `{cwd}`.",
                nested_cwd_note,
                format_ticket_block(ticket),
                f"Unified diff artifact: `{diff_ref}` (also inspect via `flow_git_diff` and `read_file`).",
                f"Worker summary: {worker_result.get('summary', '')}",
                "Emit strict JSON matching schemas/finding.schema.json with source='reviewer'.",
            ]))
            reviewer_report = await agent(
                prompt=review_prompt,
                schema=FINDING_SCHEMA,
                role=f"Reviewer R{fix_round} ({ticket['id']})",
                type_name=reviewer_slot["agent"],
                workspace="inherit",
                model=reviewer_slot["model"],
            )
            write_artifact_json(artifact_dir, f"review-round-{fix_round}.json", reviewer_report)
            last_merged = filter_and_merge_findings(reviewer_report, None)
            log(
                f"[fast] Review round {fix_round}: "
                f"P0={len(last_merged['p0'])}, P1={len(last_merged['p1'])}, P2={len(last_merged['p2'])}, "
                f"filtered={last_merged['rejectedCount']}"
            )

            if len(last_merged["p0"]) == 0 and last_merged.get("verdictConflicts"):
                initial_conflicts = list(last_merged["verdictConflicts"])
                conflict_summary = format_verdict_conflict_summary(initial_conflicts)
                log(f"[fast] Verdict conflict on round {fix_round}; running bounded 1x clarification: {conflict_summary}")
                phase(f"Stage 3b-clarify: Evidence Clarification (round {fix_round})")
                clarify_prompt = build_evidence_clarification_prompt(
                    "reviewer",
                    ticket,
                    initial_conflicts[0],
                    reviewer_report,
                    context_hint=(
                        f"Unified diff artifact: `{diff_ref}` (also inspect via `flow_git_diff` and `read_file`).\n"
                        f"Worker summary: {worker_result.get('summary', '')}"
                    ),
                    skills_block=reviewer_skills_block,
                )
                reviewer_report = await agent(
                    prompt=clarify_prompt,
                    schema=FINDING_SCHEMA,
                    role=f"Reviewer Clarification R{fix_round} ({ticket['id']})",
                    type_name=reviewer_slot["agent"],
                    workspace="inherit",
                    model=reviewer_slot["model"],
                )
                write_artifact_json(artifact_dir, f"review-round-{fix_round}-clarification.json", reviewer_report)
                last_merged = filter_and_merge_findings(reviewer_report, None)
                log(
                    f"[fast] Review round {fix_round} after clarification: "
                    f"P0={len(last_merged['p0'])}, P1={len(last_merged['p1'])}, P2={len(last_merged['p2'])}, "
                    f"filtered={last_merged['rejectedCount']}"
                )
                if len(last_merged["p0"]) == 0 and last_merged.get("verdictConflicts"):
                    dispute_error_detail = format_verdict_conflict_summary(last_merged["verdictConflicts"])
                    verdict_conflicts_ref = write_artifact_json(
                        artifact_dir,
                        f"verdict-conflicts-round-{fix_round}.json",
                        {
                            "round": fix_round,
                            "summary": dispute_error_detail,
                            "initialConflicts": initial_conflicts,
                            "finalConflicts": last_merged["verdictConflicts"],
                            "rejectedFindings": last_merged.get("rejectedFindings") or [],
                        },
                    )
                    stop_reason = "unresolved_dispute"
                    log(
                        f"[fast] Verdict conflict remained unresolved after 1x clarification (fail-closed): "
                        f"{dispute_error_detail}"
                    )
                    break

            if len(last_merged["p0"]) == 0:
                break
            if fix_round >= max_fix_rounds:
                stop_reason = "max_fix_rounds"
                break

            fix_round += 1
            flow_state["fixRound"] = fix_round
            _mark_stage_completed(flow_state, "gate")
            _mark_stage_completed(flow_state, "review_redteam")
            flow_state["currentStage"] = "fix"
            flow_state["nextReadyAction"] = f"Execute bounded fix round {fix_round}/{max_fix_rounds} for {ticket['id']}"
            save_mission_state(cwd, mission_id, flow_state)

            phase(f"Stage 4: Fix Round {fix_round}/{max_fix_rounds}")
            fix_brief = format_fix_brief(last_merged, fix_round, max_fix_rounds)
            write_artifact_text(artifact_dir, f"fix-brief-{fix_round}.md", fix_brief)
            fix_before_snap = snapshot_workspace_files(cwd)
            worker_result = await worker_session(
                "\n\n".join([
                    _format_fast_scope_guidance(),
                    f"Address all blocking P0 findings below surgically, re-run verification, and populate `verificationChecks` with `{{command, status, exitCode, evidence}}`:\n\n{fix_brief}",
                ]),
                WORKER_RESULT_SCHEMA,
            )
            review_fix_label = f"fast-fix-r{fix_round}"
            stage4_verifications[review_fix_label] = audit_worker_verification(review_fix_label, worker_result)
            fix_err = check_worker_result_failure(review_fix_label, worker_result)
            if fix_err:
                cm_early = _capture_fast_pending_conflicts(fix_before_snap)
                if cm_early.get("files"):
                    save_mission_state(cwd, mission_id, flow_state)
                stop_reason = "gate_failed"
                gate_error_detail = fix_err
                log(f"[fast] Review fix failed/escalated (fail-closed): {fix_err}")
                break
            bnd_check = _verify_fast_write_scope(
                f"Stage 4 review fix (round {fix_round})",
                fix_before_snap,
                worker_result,
            )
            if not bnd_check["ok"]:
                cm_early = _capture_fast_pending_conflicts(fix_before_snap)
                prev_receipt = (flow_state.get("taskReceipts") or {}).get("fast-worker") or {}
                flow_state["taskReceipts"]["fast-worker"] = {
                    "state": "failed",
                    "agentSlot": "worker",
                    "changedFiles": list(
                        dict.fromkeys(
                            list(prev_receipt.get("changedFiles") or [])
                            + list(bnd_check["changedFiles"])
                            + list(cm_early.get("files") or [])
                        )
                    ),
                    "error": bnd_check["error"],
                }
                flow_state["scopeViolation"] = bnd_check["scopeViolation"]
                save_mission_state(cwd, mission_id, flow_state)
                stop_reason = "gate_failed"
                gate_error_detail = bnd_check["error"]
                last_scope_violation = bnd_check["scopeViolation"]
                log(f"[fast] Review fix write-scope boundary check failed (fail-closed): {bnd_check['error']}")
                break
            pending_cm = list(flow_state.get("pendingConflictFiles") or [])
            cm_scan = scan_workspace_conflict_markers(
                cwd,
                before_snap=fix_before_snap,
                target_paths=pending_cm if pending_cm else None,
            )
            if not cm_scan["ok"] or cm_scan["files"]:
                if cm_scan["files"]:
                    _record_pending_conflict_files(flow_state, cm_scan["files"])
                    save_mission_state(cwd, mission_id, flow_state)
                stop_reason = "gate_failed"
                gate_error_detail = (
                    cm_scan["error"]
                    if not cm_scan["ok"]
                    else "Stage 4 review fix left unresolved Git conflict markers or unmerged paths: " + ", ".join(cm_scan["files"])
                )
                log(f"[fast] Review fix conflict-marker check failed (fail-closed): {gate_error_detail}")
                break
            if pending_cm or flow_state.get("scopeViolation"):
                _clear_pending_conflict_files(flow_state)
                flow_state["scopeViolation"] = None
                save_mission_state(cwd, mission_id, flow_state)

        if worker_session is not None:
            del worker_session

        phase("Stage 5: Delivery")
        verification_summary = build_verification_summary(
            flow_state.get("taskReceipts"),
            host_gate_res=last_gate,
            trusted=trusted,
            extra_verifications=stage4_verifications,
            task_outputs={"fast-worker": worker_result} if isinstance(worker_result, dict) and worker_result else None,
        )
        if stop_reason:
            flow_state["currentStage"] = "blocked"
            flow_state["openFindingIds"] = [str(f["id"]) for f in last_merged["p0"] + last_merged["p1"] if f.get("id")]
            flow_state["nextReadyAction"] = (
                f"Confirm write scope expansion or revert out-of-scope edits for ticket {ticket['id']}"
                if last_scope_violation
                else f"Human decision required ({stop_reason}) for ticket {ticket['id']}"
            )
            if last_scope_violation:
                flow_state["scopeViolation"] = last_scope_violation
            save_mission_state(cwd, mission_id, flow_state)
            effective_error_detail = (
                gate_error_detail
                if stop_reason == "gate_failed"
                else (dispute_error_detail if stop_reason == "unresolved_dispute" else None)
            )
            memo = build_residual_risk_memo(
                ticket,
                mission_id,
                stop_reason,
                fix_round,
                last_merged["p0"],
                last_merged["p1"],
                error_detail=effective_error_detail,
                verdict_conflicts=last_merged.get("verdictConflicts") or [],
            )
            memo_ref = write_artifact_json(artifact_dir, "residual-risk-memo.json", memo)
            artifacts = {"dir": str(artifact_dir), "context": context_ref, "residualRiskMemo": memo_ref}
            if verdict_conflicts_ref:
                artifacts["verdictConflicts"] = verdict_conflicts_ref
            result = {
                "status": "residual_risk",
                "preset": "fast",
                "ticketId": ticket["id"],
                "missionId": mission_id,
                "stopReason": stop_reason,
                "fixRoundsExecuted": fix_round,
                "residualRiskMemo": memo,
                "verificationSummary": verification_summary,
                "artifacts": artifacts,
            }
            if effective_error_detail:
                result["error"] = effective_error_detail
            if last_merged.get("verdictConflicts"):
                result["verdictConflicts"] = last_merged["verdictConflicts"]
            if last_scope_violation:
                result["scopeViolation"] = last_scope_violation
                result["changedFiles"] = list(last_scope_violation.get("actualChangedFiles") or [])
        else:
            _mark_stage_completed(flow_state, "gate")
            _mark_stage_completed(flow_state, "review_redteam")
            _mark_stage_completed(flow_state, "deliver")
            flow_state["currentStage"] = "deliver"
            flow_state["openFindingIds"] = []
            flow_state["scopeViolation"] = None
            flow_state["nextReadyAction"] = f"Ticket {ticket['id']} delivered"
            save_mission_state(cwd, mission_id, flow_state)
            result = {
                "status": "delivered",
                "preset": "fast",
                "ticketId": ticket["id"],
                "missionId": mission_id,
                "fixRoundsExecuted": fix_round,
                "changedFiles": worker_result.get("changedFiles", []),
                "summary": worker_result.get("summary", ""),
                "verificationSummary": verification_summary,
                "remainingNotes": {"p1": len(last_merged["p1"]), "p2": len(last_merged["p2"])},
                "artifacts": {"dir": str(artifact_dir), "context": context_ref},
            }

        print(json.dumps(result, indent=2, ensure_ascii=False))
