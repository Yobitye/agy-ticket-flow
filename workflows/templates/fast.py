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
