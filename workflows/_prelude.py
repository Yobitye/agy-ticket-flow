# Shared prelude for agy-ticket-flow Antigravity run_workflow Python scripts.
# Assembled into standalone workflows/{fast,standard,strict}.py via scripts/build-workflows.mjs
# because Antigravity run_workflow executes standalone scripts without local module imports.
# Deterministic policy, config, plan validation, skill matching/rendering, boundary checks,
# and finding arbitration delegate to the single-source Node core via scripts/ticket-flow-cli.mjs.

import copy
import hashlib
import json
import os
import posixpath
import re
import secrets
import shlex
import subprocess
import time
from datetime import datetime, timezone
from pathlib import Path

HITL_RANK = {"auto": 0, "semi-auto": 1, "strict": 2}
VALID_HITL_MODES = {"auto", "semi-auto", "strict"}
VALID_SIZINGS = {"S", "M", "L"}
VALID_REDTEAM_MODES = {"static", "static-plus-repro"}
VALID_AGY_MODELS = {"inherit", "flash_lite", "flash", "pro"}
WRITER_SLOTS = {"worker", "integrator"}
VALID_PRESETS = {"fast", "standard", "strict"}

SAFE_MISSION_ID_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")
HEX_DIGEST_RE = re.compile(r"^[0-9a-f]{1,128}$", re.IGNORECASE)
SHELL_META_RE = re.compile(r"(?:;|&&|\|\||\||`|\$\(|>|<|\n|\r)")
HUNK_HEADER_RE = re.compile(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@")
NONE_ESCALATION_RE = re.compile(
    r"^(?:none|n/?a|nil|null|no|no escalations?|none assigned|-)\.?$",
    re.IGNORECASE,
)
UNMERGED_GIT_CODES = {"UU", "AA", "DD", "AU", "UA", "DU", "UD"}
CONFLICT_START_LABELED_RE = re.compile(r"^<{7}\s+\S")
CONFLICT_END_LABELED_RE = re.compile(r"^>{7}\s+\S")
CONFLICT_START_BARE_RE = re.compile(r"^<{7}(?:\s|$)")
CONFLICT_MID_RE = re.compile(r"^={7}$")
CONFLICT_END_BARE_RE = re.compile(r"^>{7}(?:\s|$)")
URL_RE = re.compile(r"https?://\S+", re.IGNORECASE)
BACKTICK_TOKEN_RE = re.compile(r"`([^`\r\n]{1,300})`")
BARE_PATH_RE = re.compile(
    r"(?<![A-Za-z0-9_./:@\\-])"
    r"((?:\./)?[A-Za-z0-9_.-]+(?:/[A-Za-z0-9_.-]+)+(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)?"
    r"|[A-Za-z0-9_-]+\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|php|sql|json|yaml|yml|toml|md|sh|css|scss|html|xml|proto|graphql|tf)\b(?::\d+(?:-\d+)?|#L\d+(?:-L?\d+)?)?"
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
        "skillReceipt": {"type": "string"},
        "escalations": {"type": "string"},
        "baseCommit": {"type": "string"},
        "patchPath": {"type": "string"},
        "branchStatus": {"type": "string", "enum": ["patched", "no_changes", "failed"]},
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


def get_workspace_cwd(wf_args):
    explicit = wf_args.get("cwd") if isinstance(wf_args, dict) else None
    if isinstance(explicit, str) and explicit.strip():
        return os.path.abspath(explicit.strip())
    try:
        ws = WORKSPACES
    except NameError:
        ws = ()
    if ws and len(ws) > 0:
        return os.path.abspath(ws[0])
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
    plugin_data = os.environ.get("PLUGIN_DATA", "").strip()
    if plugin_data:
        return os.path.abspath(os.path.expanduser(plugin_data))
    return os.path.join(get_agy_config_dir(), "ticket-flow-state")


def compute_workspace_hash(cwd):
    return hashlib.sha256(os.path.realpath(cwd).encode("utf-8")).hexdigest()[:16]


def _find_plugin_root_from_path(candidate_path):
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
        if (cur / "scripts" / "ticket-flow-cli.mjs").is_file():
            return str(cur)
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

    cwd_found = _find_plugin_root_from_path(os.getcwd())
    if cwd_found:
        return cwd_found

    return os.path.abspath(os.getcwd())


def resolve_guard_cli_path():
    return os.path.join(resolve_plugin_root(), "scripts", "ticket-flow-guard.mjs")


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
        raise RuntimeError(f"Node bridge CLI not found at '{cli_path}' (fail-closed).")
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
    return fallback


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
    requested = bool(isinstance(wf_args, dict) and wf_args.get("trusted") is True)
    if not requested:
        return {"ok": True, "trusted": False, "error": ""}
    if not isinstance(guard_state, dict) or guard_state.get("trustedWorkspace") is not True:
        return {
            "ok": False,
            "trusted": False,
            "error": (
                "Args.trusted=true requires explicit operator workspace trust via "
                "'ticket-flow-guard.mjs trust --on --cwd <ws>' (fail-closed RT-05)."
            ),
        }
    return {"ok": True, "trusted": True, "error": ""}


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


def create_initial_mission_state(mission_id, ticket, preset="standard"):
    norm_preset = preset if preset in VALID_PRESETS else "standard"
    default_sizing = "L" if norm_preset == "strict" else ("S" if norm_preset == "fast" else "M")
    t_dict = dict(ticket) if isinstance(ticket, dict) else {}
    ticket_id = str(t_dict.get("id") or mission_id or "T-FLOW").strip() or "T-FLOW"
    source = t_dict.get("source") if isinstance(t_dict.get("source"), dict) else {}
    ticket_ref = str(source.get("ref") or "workflow-args").strip() or "workflow-args"
    return {
        "schemaVersion": 1,
        "missionId": str(mission_id),
        "ticketId": ticket_id,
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
        "nextReadyAction": f"Begin intake and scout for ticket {ticket_id}",
        "updatedAt": now_iso(),
        "ticket": t_dict,
        "contextRef": "",
        "contextSummary": "",
        "affectedFiles": [],
        "plan": None,
        "planRef": "",
        "patchManifest": [],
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

    ticket_id = str(merged.get("ticketId") or "").strip()
    if not ticket_id:
        ticket_id = base["ticketId"]
    merged["ticketId"] = ticket_id

    ticket_ref = str(merged.get("ticketRef") or "").strip()
    if not ticket_ref:
        ticket_ref = base["ticketRef"]
    merged["ticketRef"] = ticket_ref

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
    merged["nextReadyAction"] = str(merged.get("nextReadyAction") or base["nextReadyAction"])
    merged["updatedAt"] = str(merged.get("updatedAt") or now_iso())

    if not isinstance(merged.get("ticket"), dict) and isinstance(ticket, dict):
        merged["ticket"] = dict(ticket)
    merged.setdefault("contextRef", "")
    merged.setdefault("contextSummary", "")
    if not isinstance(merged.get("affectedFiles"), list):
        merged["affectedFiles"] = []
    merged.setdefault("plan", None)
    merged.setdefault("planRef", "")
    if not isinstance(merged.get("patchManifest"), list):
        merged["patchManifest"] = []
    merged["usedParallelBranches"] = bool(merged.get("usedParallelBranches"))
    merged["integratorRanAfterParallel"] = bool(merged.get("integratorRanAfterParallel"))
    merged["arbiterExecuted"] = bool(merged.get("arbiterExecuted"))
    return merged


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


def get_artifact_dir(wf_args, ticket_id, cwd=None):
    explicit = wf_args.get("artifactDir") if isinstance(wf_args, dict) else None
    if isinstance(explicit, str) and explicit.strip():
        out = Path(explicit.strip()).resolve()
        out.mkdir(parents=True, exist_ok=True)
        return out
    safe_id = sanitize_default_mission_id(ticket_id, fallback="ticket")
    ws_hash = compute_workspace_hash(cwd or os.getcwd())
    artifacts_root = Path(get_state_root()) / "artifacts"
    ws_dir = artifacts_root / ws_hash
    out = ws_dir / safe_id
    out.mkdir(parents=True, exist_ok=True, mode=0o700)
    for d in (artifacts_root, ws_dir, out):
        try:
            os.chmod(d, 0o700)
        except OSError:
            pass
    return out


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
    return {
        "summary": str(rec.get("summary") or f"Restored completed task '{task_key}' from mission state."),
        "changedFiles": list(rec.get("changedFiles") or []),
        "verificationResults": "restored",
        "skillReceipt": "restored",
        "escalations": "None",
    }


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


def extract_affected_files_from_context(context_md, cwd=None):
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
        cand = raw.strip().lstrip("\"'([").rstrip(".,;:)]}\"'")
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

        if not looks_like_file and not exists_in_cwd:
            continue
        if norm not in seen:
            seen.add(norm)
            out.append(norm)
            if len(out) >= 64:
                break
    return out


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


def check_worker_result_failure(task_key, res):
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
    saw_start = False
    saw_mid_after_start = False
    for raw_line in str(text or "").splitlines():
        line = raw_line.rstrip("\r")
        if CONFLICT_START_LABELED_RE.match(line) or CONFLICT_END_LABELED_RE.match(line):
            return True
        if CONFLICT_START_BARE_RE.match(line):
            saw_start = True
        elif saw_start and CONFLICT_MID_RE.match(line):
            saw_mid_after_start = True
        elif saw_mid_after_start and CONFLICT_END_BARE_RE.match(line):
            return True
    return False


def scan_workspace_conflict_markers(cwd):
    offending = set()
    candidates = []
    real_cwd = os.path.realpath(cwd)
    has_git_dir = os.path.exists(os.path.join(real_cwd, ".git"))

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
            return {"ok": True, "files": [], "error": ""}
        return {
            "ok": False,
            "files": [],
            "error": f"git status failed during conflict-marker scan (fail-closed): {err_text or f'exit code {proc.returncode}'}",
        }

    for xy, rel_path, _ in _parse_git_status_z(proc.stdout):
        norm = _normalize_boundary(rel_path)
        if not norm or _is_unsafe_path(norm) or _is_ignored_runtime_path(norm):
            continue
        if xy in UNMERGED_GIT_CODES:
            offending.add(norm)
            continue
        if "D" in xy and not os.path.exists(os.path.join(real_cwd, norm)):
            continue
        candidates.append(norm)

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

    for raw_rep in reported_changed_files or []:
        if not isinstance(raw_rep, str) or not raw_rep.strip():
            continue
        cleaned = raw_rep.strip()
        if _is_ignored_runtime_path(cleaned):
            continue
        changed.add(cleaned)

    changed_sorted = sorted(changed)
    if not changed_sorted:
        return {"ok": True, "changedFiles": [], "violations": []}

    bounds = [str(b) for b in (allowed_boundaries or []) if isinstance(b, str) and b.strip()]
    if not bounds:
        violations = [
            {"path": p, "reason": "No writeBoundaries permitted for this task (empty writeBoundaries)."}
            for p in changed_sorted
        ]
        return {"ok": False, "changedFiles": changed_sorted, "violations": violations}

    chk = check_boundaries_via_bridge(cwd, bounds, changed_sorted)
    violations = list(chk.get("violations") or [])
    for u in chk.get("unsafePaths") or []:
        if not any(isinstance(v, dict) and v.get("path") == u for v in violations):
            violations.append({"path": u, "reason": f"Unsafe path '{u}'"})
    ok = bool(chk.get("ok")) and len(violations) == 0
    return {"ok": ok, "changedFiles": changed_sorted, "violations": violations}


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
        effective_patches_dir = entry.get("patchesDir") or patches_dir
        if not effective_patches_dir and entry.get("expectedPatchPath"):
            effective_patches_dir = os.path.dirname(str(entry["expectedPatchPath"]))

        item_record = {
            "taskKey": task_key,
            "patchPath": raw_patch_path,
            "baseCommit": base_commit,
            "changedFiles": changed_files,
            "applyStatus": "pending",
            "conflictDetail": "",
        }

        if branch_status == "failed":
            msg = f"Task '{task_key}': branch worker reported branchStatus='failed'."
            errors.append(msg)
            item_record["applyStatus"] = "failed"
            item_record["conflictDetail"] = msg
            manifest.append(item_record)
            continue

        # Validate patchPath containment against patches_dir (no traversal)
        if raw_patch_path:
            if "\0" in raw_patch_path or ".." in raw_patch_path.replace("\\", "/").split("/"):
                msg = f"Task '{task_key}': unsafe patchPath traversal '{raw_patch_path}'."
                errors.append(msg)
                item_record["applyStatus"] = "error"
                item_record["conflictDetail"] = msg
                manifest.append(item_record)
                continue
            real_patch_path = os.path.realpath(raw_patch_path)
            if effective_patches_dir:
                real_pdir = os.path.realpath(str(effective_patches_dir))
                try:
                    inside_pdir = os.path.commonpath([real_pdir, real_patch_path]) == real_pdir and real_patch_path != real_pdir
                except ValueError:
                    inside_pdir = False
                if not inside_pdir:
                    msg = f"Task '{task_key}': patchPath '{raw_patch_path}' escapes artifact_dir/patches."
                    errors.append(msg)
                    item_record["applyStatus"] = "error"
                    item_record["conflictDetail"] = msg
                    manifest.append(item_record)
                    continue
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
                "files": parsed_paths,
                "applyStatus": "conflict",
                "conflictDetail": detail,
            }
            conflicts.append(conflict_rec)
            item_record["patchPath"] = real_patch_path
            item_record["applyStatus"] = "conflict"
            item_record["conflictDetail"] = detail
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
                "files": parsed_paths,
                "applyStatus": "applied",
            }
        )
        item_record["patchPath"] = real_patch_path
        item_record["applyStatus"] = "applied"
        manifest.append(item_record)

    return {
        "ok": len(errors) == 0,
        "applied": applied,
        "conflicts": conflicts,
        "errors": errors,
        "manifest": manifest,
    }


async def run_host_gates(commands, cwd, timeout_sec=180, trusted=False, read_only=False):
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
    results = []
    for raw_cmd in commands:
        cmd = str(raw_cmd or "").strip()
        if not cmd:
            results.append({"command": str(raw_cmd), "ok": False, "exitCode": -1, "output": "Empty gate command rejected."})
            return {"ok": False, "skipped": False, "failedCommand": str(raw_cmd), "error": "Empty gate command.", "results": results}

        if call_tool_fn is not None:
            try:
                tool_res = await call_tool_fn(
                    "run_command",
                    CommandLine=cmd,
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

            ok = True
            exit_code = 0
            out_text = ""
            if isinstance(tool_res, dict):
                out_text = str(
                    tool_res.get("output")
                    or ((str(tool_res.get("stdout") or "") + "\n" + str(tool_res.get("stderr") or "")).strip())
                    or tool_res.get("error")
                    or ""
                )[-4000:]
                if tool_res.get("decision") == "deny" or tool_res.get("denied") is True or tool_res.get("ok") is False:
                    ok = False
                    exit_code = int(tool_res.get("exitCode", tool_res.get("returncode", -1)) or -1)
                else:
                    raw_code = tool_res.get("exitCode", tool_res.get("exit_code", tool_res.get("returncode", 0)))
                    if isinstance(raw_code, int) and not isinstance(raw_code, bool) and raw_code != 0:
                        ok = False
                        exit_code = raw_code
            else:
                out_text = str(tool_res or "")[-4000:]
                m_exit = re.search(r"(?:^|\n)Command exited with code (\d+)", out_text)
                if m_exit and int(m_exit.group(1)) != 0:
                    ok = False
                    exit_code = int(m_exit.group(1))

            results.append({"command": cmd, "ok": ok, "exitCode": exit_code, "output": out_text})
            if not ok:
                return {"ok": False, "skipped": False, "failedCommand": cmd, "results": results}
            continue

        # Fallback without call_tool: reject shell metacharacters, split with shlex, execute with shell=False
        if SHELL_META_RE.search(cmd):
            msg = f"Rejected host gate command containing shell metacharacters (fail-closed): {cmd}"
            results.append({"command": cmd, "ok": False, "exitCode": -1, "output": msg})
            return {"ok": False, "skipped": False, "failedCommand": cmd, "error": msg, "results": results}

        try:
            argv = shlex.split(cmd)
        except ValueError as exc:
            msg = f"Failed to parse host gate command '{cmd}': {exc}"
            results.append({"command": cmd, "ok": False, "exitCode": -1, "output": msg})
            return {"ok": False, "skipped": False, "failedCommand": cmd, "error": msg, "results": results}

        if not argv:
            msg = f"Empty argv after parsing host gate command '{cmd}'."
            results.append({"command": cmd, "ok": False, "exitCode": -1, "output": msg})
            return {"ok": False, "skipped": False, "failedCommand": cmd, "error": msg, "results": results}

        try:
            proc = subprocess.run(
                argv,
                shell=False,
                cwd=cwd,
                capture_output=True,
                text=True,
                timeout=effective_timeout,
            )
            ok = proc.returncode == 0
            results.append(
                {
                    "command": cmd,
                    "ok": ok,
                    "exitCode": proc.returncode,
                    "output": ((proc.stdout or "") + "\n" + (proc.stderr or "")).strip()[-4000:],
                }
            )
            if not ok:
                return {"ok": False, "skipped": False, "failedCommand": cmd, "results": results}
        except subprocess.TimeoutExpired:
            results.append({"command": cmd, "ok": False, "exitCode": -1, "output": f"Timed out after {effective_timeout}s"})
            return {"ok": False, "skipped": False, "failedCommand": cmd, "results": results}
        except OSError as exc:
            results.append({"command": cmd, "ok": False, "exitCode": -1, "output": str(exc)[-4000:]})
            return {"ok": False, "skipped": False, "failedCommand": cmd, "error": str(exc), "results": results}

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
        "fixBriefMarkdown": str(merged.get("fixBriefMarkdown") or ""),
    }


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
):
    combined = list(unresolved_p0 or []) + list(unresolved_p1 or [])
    rev_items = [f for f in combined if isinstance(f, dict) and f.get("source") != "redteam"]
    rt_items = [f for f in combined if isinstance(f, dict) and f.get("source") == "redteam"]
    payload = {
        "reviewerReport": {"source": "reviewer", "verdict": "BLOCK", "findings": rev_items} if rev_items else None,
        "redteamReport": {"source": "redteam", "verdict": "BLOCK", "findings": rt_items} if rt_items else None,
        "ticket": ticket if isinstance(ticket, dict) else {"id": "T-FLOW", "acceptanceCriteria": []},
        "missionId": str(mission_id or ""),
        "stopReason": str(stop_reason or "gate_failed"),
        "roundsExecuted": max(0, int(rounds_executed or 0)),
        "errorDetail": str(error_detail) if error_detail else None,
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
