# Shared DAG multi-agent orchestration engine for standard.py and strict.py.
# Assembled after workflows/_prelude.py by scripts/build-workflows.mjs.
# Parameterizes preset policies (HITL floor, mandatory Stage 1.5 Plan RedTeam,
# and bounded 1-round two-sided Stage 4a P0 Arbiter) without duplicating ~1,100 LOC.


async def run_dag_workflow(
    wf_args,
    *,
    preset="standard",
    default_ticket_id="T-STD",
    immutable_min_hitl=None,
    force_plan_redteam=False,
    enable_arbiter=False,
):
    wf_args = wf_args if isinstance(wf_args, dict) else {}
    cwd = get_workspace_cwd(wf_args)
    session_key = get_workflow_session_key()
    trusted = False
    plan_approved_arg = bool(wf_args.get("planApproved") is True)
    approved_digest_arg = str(wf_args.get("approvedPlanDigest") or "").strip().lower()
    resume_from_state_arg = wf_args.get("resumeFromState", True)
    raw_ticket_arg = wf_args.get("ticket")
    raw_mission_id = wf_args.get("missionId")
    skill_catalog_summary = str(wf_args.get("skillCatalogSummary") or "").strip()
    injected_skills = str(wf_args.get("injectedSkillsBlock") or "").strip()
    injected_skills_by_role = (
        wf_args.get("injectedSkillsByRole")
        if isinstance(wf_args.get("injectedSkillsByRole"), dict)
        else None
    )
    native_skills_by_role = (
        wf_args.get("nativeSkillsByRole")
        if isinstance(wf_args.get("nativeSkillsByRole"), dict)
        else None
    )
    # Resolve canonical mission state & ticket before pre-flight so resume works without re-passing ticket
    saved_state = None
    candidate_state_for_reset = None
    ticket_spec_changed = False
    if raw_mission_id is not None:
        mission_id = validate_mission_id(raw_mission_id)
        if plan_approved_arg or resume_from_state_arg is not False:
            saved_state = load_mission_state(cwd, mission_id)
        if saved_state and isinstance(saved_state.get("ticket"), dict) and (raw_ticket_arg is None or plan_approved_arg):
            ticket = normalize_ticket(saved_state["ticket"], default_id=default_ticket_id)
        else:
            ticket = normalize_ticket(raw_ticket_arg, default_id=default_ticket_id)
            if saved_state and raw_ticket_arg is not None and not plan_approved_arg:
                if detect_ticket_spec_changed(saved_state, ticket):
                    ticket_spec_changed = True
                    candidate_state_for_reset = saved_state
    else:
        ticket = normalize_ticket(raw_ticket_arg, default_id=default_ticket_id)
        mission_id = sanitize_default_mission_id(ticket["id"], fallback=default_ticket_id)
        if plan_approved_arg or resume_from_state_arg is not False:
            cand_state = load_mission_state(cwd, mission_id)
            if cand_state:
                same_ticket_spec = not detect_ticket_spec_changed(cand_state, ticket)
                already_delivered = "deliver" in (cand_state.get("completedStages") or [])
                if plan_approved_arg or raw_ticket_arg is None or (same_ticket_spec and not already_delivered):
                    saved_state = cand_state
                elif raw_ticket_arg is not None and not plan_approved_arg and not same_ticket_spec and not already_delivered:
                    ticket_spec_changed = True
                    candidate_state_for_reset = cand_state
        if saved_state and isinstance(saved_state.get("ticket"), dict) and (raw_ticket_arg is None or plan_approved_arg):
            ticket = normalize_ticket(saved_state["ticket"], default_id=default_ticket_id)

    persisted_floor_state = saved_state
    if persisted_floor_state is None:
        existing_disk_state = load_mission_state(cwd, mission_id)
        if (
            isinstance(existing_disk_state, dict)
            and "deliver" not in (existing_disk_state.get("completedStages") or [])
        ):
            persisted_floor_state = existing_disk_state

    is_strict = preset == "strict" or (
        isinstance(persisted_floor_state, dict) and persisted_floor_state.get("preset") == "strict"
    )
    has_new_ticket = bool(plan_approved_arg and raw_ticket_arg is not None)

    # Pre-flight fail-closed security gates (RT-01 / RT-02 / RT-05 / P0-1 / P0-2 / P0-3)
    preflight_error = None
    cfg = None
    guard_state = None
    hitl = immutable_min_hitl or "semi-auto"

    cross_preset_error = check_cross_preset_resume(persisted_floor_state, preset, mission_id)

    if "hitlFloor" in wf_args:
        preflight_error = (
            "Args.hitlFloor is forbidden (fail-closed RT-01: strict workflow floor is immutably 'strict')."
            if immutable_min_hitl == "strict"
            else "Args.hitlFloor is forbidden (fail-closed RT-01: HITL floor is immutable)."
        )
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
            preflight_error = f"Refusing to run mutating {preset} workflow while guard readOnly mode is active (fail-closed)."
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
                if immutable_min_hitl:
                    floor_inputs.append(immutable_min_hitl)
                hitl_floor = max_hitl(*floor_inputs)
                hitl_check = enforce_hitl_floor(wf_args.get("hitl"), hitl_floor)
                if not hitl_check["ok"]:
                    preflight_error = hitl_check["error"]
                else:
                    hitl = hitl_check["hitl"]

    if preflight_error:
        phase("Stage 5: Delivery")
        log(f"[{preset}] Pre-flight gate failed: {preflight_error}")
        out = emit_gate_failure(preset, ticket, mission_id, None, preflight_error, fix_round=0, write_files=False)
        print(json.dumps(out, indent=2, ensure_ascii=False))
        return out

    artifact_dir = get_artifact_dir(wf_args, ticket["id"], cwd=cwd, mission_id=mission_id)
    write_artifact_json(artifact_dir, "ticket.json", ticket)
    repo_ctx = describe_nested_repo_context(cwd)
    nested_cwd_note = format_repo_cwd_instruction(cwd)
    effective_injected_skills = injected_skills if trusted else ""
    pre_review_cmds = list(cfg["gates"]["preReviewCommands"])
    gate_timeout_sec = max(1, int(cfg["gates"]["gateTimeoutMs"] / 1000))
    redteam_mode = cfg["gates"]["redteamMode"]
    enforce_mandatory_read = bool(cfg["skillPolicy"].get("enforceMandatoryRead", True))
    max_fix_rounds = _parse_bounded_int(
        wf_args.get("maxFixRounds"),
        cfg["gates"]["maxFixRounds"],
        0,
        10,
    )
    max_dynamic_skills = _parse_bounded_int(
        wf_args.get("maxDynamicSkills"),
        cfg["skillPolicy"]["maxDynamicSkillsPerAgent"],
        1,
        16,
    )
    arg_plan_rt = wf_args.get("enablePlanRedteamFor")
    enable_plan_redteam_for = set(cfg["gates"]["enablePlanRedteamFor"])
    if isinstance(arg_plan_rt, list):
        enable_plan_redteam_for.update(s for s in arg_plan_rt if isinstance(s, str) and s in VALID_SIZINGS)

    scout_slot = resolve_slot_cfg(wf_args, "scout", "ticket-flow-scout", "flash")
    planner_slot = resolve_slot_cfg(wf_args, "planner", "ticket-flow-planner", "inherit")
    worker_slot = resolve_slot_cfg(wf_args, "worker", "ticket-flow-worker", "inherit")
    integrator_slot = resolve_slot_cfg(wf_args, "integrator", "ticket-flow-integrator", "inherit")
    reviewer_slot = resolve_slot_cfg(wf_args, "reviewer", "ticket-flow-reviewer", "pro")
    redteam_slot = resolve_slot_cfg(wf_args, "redteam", "ticket-flow-redteam", "pro")
    slot_map = {
        "scout": scout_slot,
        "planner": planner_slot,
        "worker": worker_slot,
        "integrator": integrator_slot,
        "reviewer": reviewer_slot,
        "redteam": redteam_slot,
    }

    effective_hitl = "strict" if is_strict else hitl
    requires_approval = True if is_strict else (effective_hitl in ("strict", "semi-auto"))
    live_approval_mode = get_effective_approval_mode(cfg, effective_hitl)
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
            preset=preset,
        )
        flow_state["requiredHitl"] = effective_hitl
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
                f"[{preset}] Ticket specification changed for mission '{mission_id}' "
                f"(ticketDigest {old_digest[:12]} -> {new_digest[:12]}); "
                f"resetting mission state and re-planning from Stage 0"
                f"{' (revoked stale plan approval token)' if revoked_grant else ''}."
            )
        else:
            log(
                f"[{preset}] Mission '{mission_id}' had no persisted ticket specification; "
                f"resetting mission state for incoming ticket (ticketDigest={new_digest[:12]}) and planning from Stage 0."
            )
    else:
        flow_state = (
            normalize_mission_state(saved_state, mission_id, ticket=ticket, preset=preset)
            if saved_state
            else create_initial_mission_state(mission_id, ticket, preset=preset)
        )
    flow_state["preset"] = preset
    flow_state["requiredHitl"] = effective_hitl
    flow_state["requiredApprovalMode"] = persisted_approval_mode
    flow_state["approvalMode"] = persisted_approval_mode
    ticket = normalize_ticket(flow_state["ticket"], default_id=default_ticket_id)
    flow_state["ticket"] = ticket
    flow_state["ticketDigest"] = compute_ticket_digest(ticket)

    # Stage 0: Scout + Deterministic Affected-File Extraction & Skill Re-Match
    context_reconfirm_required = False
    if "scout" in flow_state["completedStages"] and flow_state.get("contextRef"):
        expected_ctx_sha = str(flow_state.get("contextSha256") or "").strip().lower()
        ctx_check = verify_context_artifact_integrity(flow_state.get("contextRef"), expected_ctx_sha)
        if not ctx_check["ok"]:
            if plan_approved_arg:
                phase("Stage 5: Delivery")
                flow_state["currentStage"] = "blocked"
                flow_state["planApproved"] = False
                flow_state["nextReadyAction"] = (
                    f"Re-scout and re-confirm context/plan for {ticket['id']} (context.md integrity check failed)"
                )
                save_mission_state(cwd, mission_id, flow_state)
                log(f"[{preset}] Context integrity gate failed (fail-closed): {ctx_check['error']}")
                out = emit_gate_failure(
                    preset,
                    ticket,
                    mission_id,
                    artifact_dir,
                    ctx_check["error"],
                    fix_round=int(flow_state.get("fixRound") or 0),
                    extra_artifacts={"context": flow_state.get("contextRef"), "plan": flow_state.get("planRef")},
                )
                print(json.dumps(out, indent=2, ensure_ascii=False))
                return out
            log(
                f"[{preset}] Context integrity check failed ({ctx_check['error']}); "
                "invalidating stale scout/plan state and re-scouting."
            )
            flow_state["completedStages"] = [
                s for s in flow_state["completedStages"] if s not in ("scout", "plan", "plan_redteam")
            ]
            flow_state["contextRef"] = ""
            flow_state["contextSha256"] = ""
            flow_state["contextSummary"] = ""
            flow_state["affectedFiles"] = []
            flow_state["skillCatalogSummary"] = ""
            flow_state["plan"] = None
            flow_state["planRef"] = ""
            flow_state["pendingPlanDigest"] = ""
            flow_state["approvedPlanDigest"] = ""
            flow_state["awaitingPlanApproval"] = False
            flow_state["planApproved"] = False
            context_reconfirm_required = True
        elif expected_ctx_sha:
            flow_state["contextSummary"] = ctx_check["text"][:8000]
        elif ctx_check["actualSha256"]:
            flow_state["contextSha256"] = ctx_check["actualSha256"]

    if "scout" not in flow_state["completedStages"] or not flow_state.get("contextRef"):
        phase("Stage 0: Scout")
        log(f"[{preset}] Scouting workspace for {ticket['id']}")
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
        scout_intro = (
            f"Perform thorough Stage 0 read-only reconnaissance for high-rigor L-tier ticket {ticket['id']} in `{cwd}`."
            if is_strict
            else f"Perform Stage 0 read-only reconnaissance for ticket {ticket['id']} in `{cwd}`."
        )
        scout_outro = (
            "Map affected files, entry points, shared contracts, auth/trust boundaries, concurrency locks, migrations, and verification commands."
            if is_strict
            else "Output a structured context map covering affected files/line ranges, entry points, shared contracts, test/verify commands, and concurrency/security risks."
        )
        scout_prompt = "\n\n".join(filter(None, [
            scout_skills_block,
            scout_intro,
            nested_cwd_note,
            format_ticket_block(ticket),
            scout_outro,
        ]))
        context_md = await agent(
            prompt=scout_prompt,
            schema={"type": "string"},
            role=f"Scout ({ticket['id']})",
            type_name=scout_slot["agent"],
            workspace="inherit",
            model=scout_slot["model"],
        )
        flow_state["contextRef"] = write_artifact_text(artifact_dir, "context.md", context_md)
        flow_state["contextSha256"] = hashlib.sha256(str(context_md).encode("utf-8")).hexdigest()
        flow_state["contextSummary"] = str(context_md)[:8000]

        arg_files = [str(f).strip() for f in (wf_args.get("affectedFiles") or []) if isinstance(f, str) and f.strip()]
        discovered_files = extract_affected_files_from_context(context_md, cwd=cwd)
        affected_files = list(dict.fromkeys(arg_files + discovered_files))
        flow_state["affectedFiles"] = affected_files

        skill_match = match_skills_for_workspace(
            cwd,
            trusted=trusted,
            affected_files=affected_files,
            risk_hints=ticket.get("riskHints") or [],
            roles=None,
            max_per_role=max_dynamic_skills,
        )
        matched_summary = str(skill_match.get("catalogSummary") or "").strip()
        if matched_summary:
            if not skill_catalog_summary:
                skill_catalog_summary = matched_summary
            elif discovered_files:
                skill_catalog_summary = f"{skill_catalog_summary}\n\n# Scout-Discovered Skill Matches\n{matched_summary}"
        flow_state["skillCatalogSummary"] = skill_catalog_summary

        _mark_stage_completed(flow_state, "intake")
        _mark_stage_completed(flow_state, "scout")
        flow_state["currentStage"] = "plan"
        flow_state["nextReadyAction"] = (
            f"Generate and validate L-tier execution plan for {ticket['id']}"
            if is_strict
            else f"Generate and validate execution plan for {ticket['id']}"
        )
        save_mission_state(cwd, mission_id, flow_state)
    elif not skill_catalog_summary and isinstance(flow_state.get("skillCatalogSummary"), str):
        skill_catalog_summary = flow_state["skillCatalogSummary"].strip()

    # Stage 1: Planner + Catalog-Aware Deterministic Validation (1x repair on error)
    plan_mutated = bool(ticket_spec_changed)
    plan_gate_error = None
    planner_session = None
    planner_skills_block = ""

    if "plan" not in flow_state["completedStages"] or not flow_state.get("plan"):
        phase("Stage 1: Plan & Contract")
        planner_skill_bundle = render_role_skills(
            cwd,
            [{"id": "planner", "role": "planner", "mandatory": ["contract-planning"], "optional": [], "selected": []}],
            trusted=trusted,
            enforce_mandatory_read=enforce_mandatory_read,
            fallback_injected_block=effective_injected_skills,
            injected_skills_by_role=injected_skills_by_role,
            native_skills_by_role=native_skills_by_role,
        )
        planner_skills_block = planner_skill_bundle["rendered"].get("planner", "")
        planner_standing = (
            "\n\n".join(filter(None, [
                planner_skills_block,
                f"Create an L-tier contract-first ExecutionPlan for {ticket['id']} in `{cwd}`.",
                nested_cwd_note,
                "Freeze sharedContractFiles first; isolate concurrent writers with worktree: true and strictly disjoint writeBoundaries; include an integrator task when parallel lanes exist.",
            ]))
            if is_strict
            else "\n\n".join(filter(None, [
                planner_skills_block,
                f"You are creating an executable DAG plan for ticket {ticket['id']} in `{cwd}`.",
                nested_cwd_note,
                "Enforce disjoint repo-relative writeBoundaries, worktree: true for concurrent writers, no cycles, and skill budget <= " + str(max_dynamic_skills) + ".",
            ]))
        )
        planner_session = agent(
            prompt=planner_standing,
            schema=PLAN_SCHEMA,
            role=f"Planner ({ticket['id']})",
            type_name=planner_slot["agent"],
            workspace="inherit",
            model=planner_slot["model"],
        )
        plan_prompt = "\n\n".join(filter(None, [
            planner_skills_block,
            format_ticket_block(ticket),
            f"Scout context artifact (`{flow_state['contextRef']}`):\n\n{flow_state.get('contextSummary', '')}",
            f"Candidate skills:\n{skill_catalog_summary}" if skill_catalog_summary else "",
            "Emit a strict ExecutionPlan JSON matching schemas/plan.schema.json.",
        ]))
        plan = await planner_session(plan_prompt, PLAN_SCHEMA)
        validation = validate_plan_sync(
            plan,
            max_dynamic_skills=max_dynamic_skills,
            cwd=cwd,
            trusted=trusted,
            validate_skills_against_catalog=True,
        )
        if not validation["ok"]:
            log(f"[{preset}] Plan validation failed ({len(validation['errors'])} errors); running 1x repair pass.")
            repair_prompt = (
                "Your ExecutionPlan failed deterministic validation with these errors:\n"
                + "\n".join(f"- {e}" for e in validation["errors"])
                + "\nFix every violation and re-emit a strictly valid ExecutionPlan JSON."
            )
            plan = await planner_session(repair_prompt, PLAN_SCHEMA)
            validation = validate_plan_sync(
                plan,
                max_dynamic_skills=max_dynamic_skills,
                cwd=cwd,
                trusted=trusted,
                validate_skills_against_catalog=True,
            )

        if not validation["ok"]:
            del planner_session
            planner_session = None
            plan_gate_error = (
                f"{'Strict p' if is_strict else 'P'}lan failed deterministic validation after 1x repair: "
                + "; ".join(validation["errors"])
            )
        else:
            flow_state["plan"] = plan
            flow_state["planRef"] = write_artifact_json(artifact_dir, "plan.json", plan)
            flow_state["pendingPlanDigest"] = validation["planDigest"]
            if plan.get("sizing") in VALID_SIZINGS:
                flow_state["sizing"] = plan["sizing"]
            _mark_stage_completed(flow_state, "plan")
            will_plan_rt = force_plan_redteam or bool(plan.get("needPlanRedteam")) or (plan.get("sizing") in enable_plan_redteam_for)
            flow_state["currentStage"] = "plan_redteam" if will_plan_rt else "implement"
            flow_state["nextReadyAction"] = (
                f"Run mandatory Stage 1.5 Plan RedTeam for {ticket['id']}"
                if force_plan_redteam
                else f"Complete plan checks and approval for {ticket['id']}"
            )
            plan_mutated = True
            save_mission_state(cwd, mission_id, flow_state)

    if plan_gate_error:
        phase("Stage 5: Delivery")
        out = emit_gate_failure(
            preset,
            ticket,
            mission_id,
            artifact_dir,
            plan_gate_error,
            fix_round=0,
            extra_artifacts={"context": flow_state.get("contextRef")},
        )
        print(json.dumps(out, indent=2, ensure_ascii=False))
        return out

    # Always re-validate plan & recompute topoLayers on every run/resume (RT-03)
    plan = flow_state["plan"]
    validation = validate_plan_sync(
        plan,
        max_dynamic_skills=max_dynamic_skills,
        cwd=cwd,
        trusted=trusted,
        validate_skills_against_catalog=True,
    )
    if not validation["ok"]:
        if planner_session is not None:
            del planner_session
        raise RuntimeError(f"Saved {preset} plan failed fail-closed resume validation: " + "; ".join(validation["errors"]))
    topo_layers = validation["topoLayers"]
    plan_digest = validation["planDigest"]
    flow_state["pendingPlanDigest"] = plan_digest

    # Batched per-task & per-role skill rendering for the validated plan
    _skill_cache = {"rendered": None}

    def _ensure_rendered_skills(cur_plan, force=False):
        if _skill_cache["rendered"] is None or force:
            bundle = render_role_skills(
                cwd,
                build_plan_skill_requests(cur_plan),
                trusted=trusted,
                enforce_mandatory_read=enforce_mandatory_read,
                fallback_injected_block=effective_injected_skills,
                injected_skills_by_role=injected_skills_by_role,
                native_skills_by_role=native_skills_by_role,
            )
            _skill_cache["rendered"] = bundle["rendered"]
        return _skill_cache["rendered"]

    # Stage 1.5: Plan RedTeam (mandatory in strict, conditional in standard; + 1x Planner revision on P0)
    need_plan_rt = force_plan_redteam or bool(plan.get("needPlanRedteam")) or (plan.get("sizing") in enable_plan_redteam_for)
    plan_redteam_report = None
    plan_verdict_conflict_detail = None
    plan_verdict_conflicts = []
    plan_verdict_conflicts_ref = None
    if need_plan_rt and "plan_redteam" not in flow_state["completedStages"]:
        phase("Stage 1.5: Mandatory Plan RedTeam" if force_plan_redteam else "Stage 1.5: Plan RedTeam")
        log(f"[{preset}] Running Stage 1.5 Plan RedTeam on sizing={plan.get('sizing')} (mode={redteam_mode})")
        cur_rendered = _ensure_rendered_skills(plan)
        plan_rt_prompt = "\n\n".join(filter(None, [
            cur_rendered.get("redteam", ""),
            (
                f"Perform mandatory Stage 1.5 Plan Red-Team audit for L-tier ticket {ticket['id']} in `{cwd}`."
                if force_plan_redteam
                else f"Perform Stage 1.5 adversarial Plan Red-Team audit for ticket {ticket['id']} in `{cwd}`."
            ),
            format_redteam_mode_instruction(redteam_mode),
            format_ticket_block(ticket),
            f"Plan JSON (`{flow_state['planRef']}`):\n```json\n{json.dumps(plan, indent=2)}\n```",
            "Hunt architectural, concurrency, trust-boundary, migration, rollback, and hidden shared-state flaws BEFORE code is written.",
            "Emit strict JSON matching schemas/finding.schema.json with source='redteam'.",
        ]))
        plan_redteam_report = await agent(
            prompt=plan_rt_prompt,
            schema=FINDING_SCHEMA,
            role=f"Plan RedTeam ({ticket['id']})",
            type_name=redteam_slot["agent"],
            workspace="inherit",
            model=redteam_slot["model"],
        )
        write_artifact_json(artifact_dir, "plan-redteam.json", plan_redteam_report)
        rt_merged = filter_and_merge_findings(None, plan_redteam_report)

        if len(rt_merged["p0"]) == 0 and rt_merged.get("verdictConflicts"):
            initial_plan_conflicts = list(rt_merged["verdictConflicts"])
            conflict_summary = format_verdict_conflict_summary(initial_plan_conflicts)
            log(f"[{preset}] Stage 1.5 Plan RedTeam verdict conflict; running bounded 1x clarification: {conflict_summary}")
            phase("Stage 1.5-clarify: Plan RedTeam Evidence Clarification")
            clarify_prompt = build_evidence_clarification_prompt(
                "redteam",
                ticket,
                initial_plan_conflicts[0],
                plan_redteam_report,
                context_hint=f"Plan JSON (`{flow_state['planRef']}`):\n```json\n{json.dumps(plan, indent=2)}\n```",
                skills_block=cur_rendered.get("redteam", ""),
                extra_instructions=format_redteam_mode_instruction(redteam_mode),
            )
            clarified_plan_rt = await agent(
                prompt=clarify_prompt,
                schema=FINDING_SCHEMA,
                role=f"Plan RedTeam Clarification ({ticket['id']})",
                type_name=redteam_slot["agent"],
                workspace="inherit",
                model=redteam_slot["model"],
            )
            write_artifact_json(artifact_dir, "plan-redteam-clarification.json", clarified_plan_rt)
            rt_merged = filter_and_merge_findings(None, clarified_plan_rt)
            if len(rt_merged["p0"]) == 0 and rt_merged.get("verdictConflicts"):
                plan_verdict_conflicts = list(rt_merged["verdictConflicts"])
                plan_verdict_conflict_detail = format_verdict_conflict_summary(plan_verdict_conflicts)
                plan_verdict_conflicts_ref = write_artifact_json(
                    artifact_dir,
                    "plan-redteam-verdict-conflicts.json",
                    {
                        "stage": "plan_redteam",
                        "summary": plan_verdict_conflict_detail,
                        "initialConflicts": initial_plan_conflicts,
                        "finalConflicts": plan_verdict_conflicts,
                        "rejectedFindings": rt_merged.get("rejectedFindings") or [],
                    },
                )
                log(
                    f"[{preset}] Stage 1.5 Plan RedTeam verdict conflict unresolved after 1x clarification (fail-closed): "
                    f"{plan_verdict_conflict_detail}"
                )

        if not plan_verdict_conflict_detail and len(rt_merged["p0"]) > 0:
            log(f"[{preset}] Stage 1.5 Plan RedTeam raised {len(rt_merged['p0'])} P0(s); triggering 1x Planner revision.")
            revision_prompt = (
                "Stage 1.5 Plan RedTeam identified blocking P0 flaw(s). "
                "Revise the ExecutionPlan to close every P0 while preserving all schema, DAG, and boundary constraints:\n\n"
                + format_fix_brief(rt_merged, 1, 1)
            )
            if planner_session is not None:
                revised_plan = await planner_session(revision_prompt, PLAN_SCHEMA)
            else:
                if not planner_skills_block:
                    planner_skills_block = render_role_skills(
                        cwd,
                        [{"id": "planner", "role": "planner", "mandatory": ["contract-planning"], "optional": [], "selected": []}],
                        trusted=trusted,
                        enforce_mandatory_read=enforce_mandatory_read,
                        fallback_injected_block=effective_injected_skills,
                        injected_skills_by_role=injected_skills_by_role,
                        native_skills_by_role=native_skills_by_role,
                    )["rendered"].get("planner", "")
                revised_plan = await agent(
                    prompt="\n\n".join(filter(None, [
                        planner_skills_block,
                        format_ticket_block(ticket),
                        f"Current Plan JSON:\n```json\n{json.dumps(plan, indent=2)}\n```",
                        revision_prompt,
                    ])),
                    schema=PLAN_SCHEMA,
                    role=f"Planner Revision ({ticket['id']})",
                    type_name=planner_slot["agent"],
                    workspace="inherit",
                    model=planner_slot["model"],
                )
            rev_validation = validate_plan_sync(
                revised_plan,
                max_dynamic_skills=max_dynamic_skills,
                cwd=cwd,
                trusted=trusted,
                validate_skills_against_catalog=True,
            )
            if not rev_validation["ok"]:
                plan_gate_error = (
                    f"Revised {'strict ' if is_strict else ''}plan after Stage 1.5 Plan RedTeam failed validation: "
                    + "; ".join(rev_validation["errors"])
                )
            else:
                plan = revised_plan
                topo_layers = rev_validation["topoLayers"]
                plan_digest = rev_validation["planDigest"]
                flow_state["plan"] = plan
                if plan.get("sizing") in VALID_SIZINGS:
                    flow_state["sizing"] = plan["sizing"]
                write_artifact_json(artifact_dir, "plan-revised.json", plan)
                flow_state["planRef"] = write_artifact_json(artifact_dir, "plan.json", plan)
                flow_state["pendingPlanDigest"] = plan_digest
                plan_mutated = True
                _skill_cache["rendered"] = None

        if not plan_gate_error and not plan_verdict_conflict_detail:
            _mark_stage_completed(flow_state, "plan_redteam")
            flow_state["currentStage"] = "implement"
            flow_state["nextReadyAction"] = f"Review and approve plan (digest={plan_digest[:12]}) for {ticket['id']}"
            save_mission_state(cwd, mission_id, flow_state)

    if planner_session is not None:
        del planner_session
        planner_session = None

    if plan_verdict_conflict_detail:
        phase("Stage 5: Delivery")
        flow_state["currentStage"] = "blocked"
        flow_state["nextReadyAction"] = f"Human decision required (unresolved_dispute) for ticket {ticket['id']}"
        save_mission_state(cwd, mission_id, flow_state)
        memo = build_residual_risk_memo(
            ticket,
            mission_id,
            "unresolved_dispute",
            0,
            [],
            [],
            error_detail=plan_verdict_conflict_detail,
            verdict_conflicts=plan_verdict_conflicts,
        )
        memo_ref = write_artifact_json(artifact_dir, "residual-risk-memo.json", memo)
        artifacts = {
            "dir": str(artifact_dir),
            "context": flow_state.get("contextRef"),
            "plan": flow_state.get("planRef"),
            "residualRiskMemo": memo_ref,
        }
        if plan_verdict_conflicts_ref:
            artifacts["verdictConflicts"] = plan_verdict_conflicts_ref
        out = {
            "status": "residual_risk",
            "preset": preset,
            "ticketId": ticket["id"],
            "missionId": mission_id,
            "stopReason": "unresolved_dispute",
            "error": plan_verdict_conflict_detail,
            "verdictConflicts": plan_verdict_conflicts,
            "fixRoundsExecuted": 0,
            "residualRiskMemo": memo,
            "artifacts": artifacts,
        }
        print(json.dumps(out, indent=2, ensure_ascii=False))
        return out

    if plan_gate_error:
        phase("Stage 5: Delivery")
        log(f"[{preset}] Plan revision gate failed: {plan_gate_error}")
        out = emit_gate_failure(
            preset,
            ticket,
            mission_id,
            artifact_dir,
            plan_gate_error,
            fix_round=0,
            extra_artifacts={"context": flow_state.get("contextRef"), "plan": flow_state.get("planRef")},
        )
        print(json.dumps(out, indent=2, ensure_ascii=False))
        return out

    # HITL Plan Approval Gate (RT-01 / RT-03 canonical single-use token + digest-bound; optional force_ask for semi-auto)
    requires_approval = True if is_strict else (effective_hitl in ("strict", "semi-auto") or context_reconfirm_required)
    persisted_approval_mode = approval_mode if requires_approval else saved_approval_mode
    flow_state["requiredHitl"] = effective_hitl
    flow_state["requiredApprovalMode"] = persisted_approval_mode
    flow_state["approvalMode"] = persisted_approval_mode
    approved = verify_and_consume_workflow_approval(
        cwd=cwd,
        mission_id=mission_id,
        plan_digest=plan_digest,
        plan_approved_arg=plan_approved_arg,
        approved_digest_arg=approved_digest_arg,
        plan_mutated=plan_mutated,
        has_new_ticket=has_new_ticket,
        resume_from_state=resume_from_state_arg,
        allow_force_ask=(not is_strict and approval_mode == "force_ask"),
    )

    if requires_approval and not approved:
        flow_state["awaitingPlanApproval"] = True
        flow_state["planApproved"] = False
        flow_state["pendingPlanDigest"] = plan_digest
        flow_state["requiredHitl"] = effective_hitl
        flow_state["requiredApprovalMode"] = approval_mode
        flow_state["approvalMode"] = approval_mode
        flow_state["currentStage"] = "implement"
        flow_state["nextReadyAction"] = (
            f"Approve {'strict ' if is_strict else ''}plan (digest={plan_digest[:12]}) and resume mission {mission_id}"
        )
        save_mission_state(cwd, mission_id, flow_state)
        approval_cmd = format_approval_command(cwd, mission_id, plan_digest)
        resume_cmd_flag = "--preset strict " if is_strict else ""
        next_step_text = (
            f"Approval mode is 'force_ask': review plan and resume via "
            f"/ticket-flow {resume_cmd_flag}--approve-plan --resume {mission_id} "
            f"(binding approvedPlanDigest={plan_digest}); Antigravity will prompt interactive confirmation before Stage 2.\n"
            f"Alternatively, grant via operator CLI:\n  {approval_cmd}"
            if approval_mode == "force_ask"
            else (
                f"Approve {'strict ' if is_strict else ''}plan via:\n  {approval_cmd}\n"
                f"Then resume via /ticket-flow {resume_cmd_flag}--approve-plan --resume {mission_id} "
                f"(binding approvedPlanDigest={plan_digest})."
            )
        )
        pause_payload = {
            "status": "awaiting_plan_approval",
            "preset": preset,
            "ticketId": ticket["id"],
            "ticketDigest": flow_state["ticketDigest"],
            "missionId": mission_id,
            "hitl": effective_hitl,
            "approvalMode": approval_mode,
            "pendingPlanDigest": plan_digest,
            "topoLayers": topo_layers,
            "plan": plan,
            "planRedteam": plan_redteam_report,
            "approvalCommand": approval_cmd,
            "nextStep": next_step_text,
            "artifacts": {"dir": str(artifact_dir), "context": flow_state["contextRef"], "plan": flow_state["planRef"]},
        }
        log(f"[{preset}] Paused for HITL ({effective_hitl}, mode={approval_mode}) plan approval; pendingPlanDigest={plan_digest[:12]}...")
        print(json.dumps(pause_payload, indent=2, ensure_ascii=False))
        return pause_payload

    flow_state["awaitingPlanApproval"] = False
    if requires_approval:
        flow_state["planApproved"] = True
        flow_state["approvedPlanDigest"] = plan_digest
    flow_state["requiredHitl"] = effective_hitl
    flow_state["requiredApprovalMode"] = persisted_approval_mode
    flow_state["approvalMode"] = persisted_approval_mode
    flow_state["currentStage"] = "implement"
    flow_state["nextReadyAction"] = f"Execute Stage 2 {'high-rigor ' if is_strict else 'implementation '}tasks for {ticket['id']}"
    save_mission_state(cwd, mission_id, flow_state)

    cur_rendered = _ensure_rendered_skills(plan)

    # Stage 2: Execute DAG tasks layer by layer (with incremental resume strictly AFTER approval!)
    tasks_by_key = {t["key"]: t for t in plan["tasks"]}
    parallel_writer_keys = set()
    for l_keys in topo_layers:
        l_writers = [tasks_by_key[k] for k in l_keys if tasks_by_key[k]["agentSlot"] in WRITER_SLOTS]
        if len(l_writers) > 1:
            for lw in l_writers:
                parallel_writer_keys.add(lw["key"])
    for pt in plan["tasks"]:
        if pt["agentSlot"] in WRITER_SLOTS and pt.get("worktree"):
            parallel_writer_keys.add(pt["key"])

    parallel_union_boundaries = []
    all_plan_write_boundaries = []
    for pt in plan["tasks"]:
        pt_bounds = [b.strip() for b in (pt.get("writeBoundaries") or []) if isinstance(b, str) and b.strip()]
        if pt["agentSlot"] in WRITER_SLOTS:
            all_plan_write_boundaries.extend(pt_bounds)
        if pt["key"] in parallel_writer_keys:
            parallel_union_boundaries.extend(pt_bounds)
    parallel_union_boundaries = list(dict.fromkeys(parallel_union_boundaries))
    all_plan_write_boundaries = list(dict.fromkeys(all_plan_write_boundaries))

    has_explicit_integrator = any(t["agentSlot"] == "integrator" for t in plan["tasks"])

    # Hydrate saved patch_manifest and completed task outputs strictly AFTER approval.
    # Only trust patchManifest persisted in this mission's canonical flow_state;
    # never inherit a stale patch-manifest.json from disk across missions.
    patch_manifest = []
    if isinstance(flow_state.get("patchManifest"), list) and flow_state["patchManifest"]:
        patch_manifest = copy.deepcopy(flow_state["patchManifest"])

    used_parallel_branches = bool(flow_state.get("usedParallelBranches")) or len(patch_manifest) > 0
    integrator_ran_after_parallel = bool(flow_state.get("integratorRanAfterParallel"))
    task_outputs = {}
    for k, rec in (flow_state.get("taskReceipts") or {}).items():
        if isinstance(rec, dict) and rec.get("state") == "completed":
            task_outputs[k] = hydrate_task_output(artifact_dir, k, rec)

    primary_worker_session = None
    fix_round = int(flow_state.get("fixRound") or 0)
    arbiter_executed = bool(flow_state.get("arbiterExecuted"))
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

    live_guard = load_guard_state(cwd)
    if is_guard_read_only(live_guard, session_key):
        stop_reason = "gate_failed"
        gate_error_detail = "Refusing to execute mutating Stage 2 tasks while guard readOnly mode is active (fail-closed)."

    needs_integrate = used_parallel_branches or has_explicit_integrator
    stage2_already_done = (
        "implement" in flow_state["completedStages"]
        and (not needs_integrate or "integrate" in flow_state["completedStages"])
    )

    def _collect_stage2_touched_paths():
        touched = []
        seen = set()
        for p in flow_state.get("pendingConflictFiles") or []:
            if isinstance(p, str) and p.strip() and p not in seen:
                seen.add(p)
                touched.append(p)
        for m in patch_manifest:
            if not isinstance(m, dict):
                continue
            for p in list(m.get("changedFiles") or []) + list(m.get("files") or []):
                if isinstance(p, str) and p.strip() and p not in seen:
                    seen.add(p)
                    touched.append(p)
        for rec in (flow_state.get("taskReceipts") or {}).values():
            if not isinstance(rec, dict):
                continue
            for p in rec.get("changedFiles") or []:
                if isinstance(p, str) and p.strip() and p not in seen:
                    seen.add(p)
                    touched.append(p)
        return touched

    def _capture_pending_conflicts(snap, extra_targets=None):
        pending_cm = list(flow_state.get("pendingConflictFiles") or [])
        targets = list(dict.fromkeys(pending_cm + list(extra_targets or [])))
        scan = scan_workspace_conflict_markers(
            cwd,
            before_snap=snap,
            target_paths=targets if targets else None,
        )
        if scan.get("files"):
            _record_pending_conflict_files(flow_state, scan["files"])
        return scan

    stage2_before_snap = None
    if stop_reason is None and not stage2_already_done:
        stage2_before_snap = snapshot_workspace_files(cwd)
        phase("Stage 2: High-Rigor Teamwork" if is_strict else "Stage 2: Teamwork")
        patches_dir = artifact_dir / "patches"
        for layer_idx, layer_keys in enumerate(topo_layers):
            layer_tasks = [tasks_by_key[k] for k in layer_keys]
            layer_all_writers = [t for t in layer_tasks if t["agentSlot"] in WRITER_SLOTS]
            if len(layer_all_writers) > 1 and repo_ctx["canBranch"]:
                used_parallel_branches = True
                flow_state["usedParallelBranches"] = True

            pending_tasks = [
                t for t in layer_tasks
                if (flow_state["taskReceipts"].get(t["key"]) or {}).get("state") != "completed"
            ]
            if not pending_tasks:
                log(f"[{preset}] Layer {layer_idx}: all tasks already completed ({layer_keys}); skipping.")
                continue

            pending_writers = [t for t in pending_tasks if t["agentSlot"] in WRITER_SLOTS]

            if len(pending_writers) > 1 and not repo_ctx["canBranch"]:
                log(
                    f"[{preset}] Layer {layer_idx}: target repo '{cwd}' is nested inside workspace "
                    f"'{repo_ctx['workspaceRoot']}' (rel='{repo_ctx['relPath'] or '.'}'); executing "
                    f"{len(pending_writers)} disjoint writer task(s) sequentially on workspace='inherit' "
                    f"with pre/post writeBoundaries auditing instead of workspace='branch'."
                )

            if len(pending_writers) > 1 and repo_ctx["canBranch"]:
                used_parallel_branches = True
                flow_state["usedParallelBranches"] = True
                patch_attempt = int(flow_state.get("patchAttempt") or 0) + 1
                flow_state["patchAttempt"] = patch_attempt
                save_mission_state(cwd, mission_id, flow_state)

                base_commit = get_git_head(cwd)
                patches_dir.mkdir(parents=True, exist_ok=True)
                safe_mission_seg = sanitize_default_mission_id(mission_id, fallback="mission")
                if len(safe_mission_seg) > 80:
                    m_hash = hashlib.sha256(str(mission_id).encode("utf-8")).hexdigest()[:8]
                    safe_mission_seg = f"{safe_mission_seg[:71]}-{m_hash}"
                attempt_dir_name = f"{safe_mission_seg}-l{layer_idx}-a{patch_attempt}-{secrets.token_hex(4)}"
                attempt_patches_dir = patches_dir / attempt_dir_name
                if attempt_patches_dir.is_symlink():
                    attempt_patches_dir.unlink()
                elif attempt_patches_dir.exists():
                    shutil.rmtree(attempt_patches_dir)
                attempt_patches_dir.mkdir(parents=True, exist_ok=True)
                log(
                    f"[{preset}] Layer {layer_idx} (attempt {patch_attempt}): launching {len(pending_writers)} isolated branch writer(s) "
                    f"and {len(pending_tasks) - len(pending_writers)} read-only task(s): {[t['key'] for t in pending_tasks]}"
                )

                def _make_mixed_layer_agent(t):
                    slot = slot_map[t["agentSlot"]]
                    is_writer = t["agentSlot"] in WRITER_SLOTS
                    task_skills_block = cur_rendered.get(f"task:{t['key']}", "")
                    if is_writer:
                        expected_patch_path = str(attempt_patches_dir / f"{t['key']}.patch")
                        t_prompt = "\n\n".join(filter(None, [
                            task_skills_block,
                            f"Execute {'strict ' if is_strict else ''}task `{t['key']}` ({t['title']}) for ticket {ticket['id']} in isolated branch workspace.",
                            format_ticket_block(ticket),
                            f"Base commit: `{base_commit or '(unborn)'}`",
                            f"Write boundaries (STRICT): {json.dumps(t['writeBoundaries'])}",
                            f"Read hints: {json.dumps(t['readHints'])}",
                            f"Verify commands: {json.dumps(t['verifyCommands'])}",
                            f"Scout context (`{flow_state['contextRef']}`):\n{flow_state.get('contextSummary', '')[:4000]}",
                            "MANDATORY PATCH DELIVERY PROTOCOL (fail-closed):\n"
                            f"1. Edit ONLY files inside writeBoundaries: {json.dumps(t['writeBoundaries'])}.\n"
                            f"2. Mark any newly created untracked files inside writeBoundaries as intent-to-add with "
                            f"`git add -N -- <new-files-in-writeBoundaries>` and export ALL changes (including binary deltas) to `{expected_patch_path}`:\n"
                            f"   `git diff --binary HEAD > \"{expected_patch_path}\"`\n"
                            f"3. In your finish JSON, set `patchPath` to `{expected_patch_path}`, `baseCommit` to `{base_commit}`, "
                            "`changedFiles` to all modified/created repo-relative paths, and `branchStatus` to `'patched'`, `'no_changes'`, or `'failed'`.\n"
                            "4. Run every command in `verifyCommands` and populate `verificationChecks` in your finish JSON with "
                            "`{command, status, exitCode, evidence}` (status: `'passed'`|`'failed'`|`'unverified'`|`'skipped'`) for each command.",
                        ]))
                        return agent(
                            prompt=t_prompt,
                            schema=WORKER_RESULT_SCHEMA,
                            role=f"{t['agentSlot'].title()}:{t['key']}",
                            type_name=slot["agent"],
                            workspace="branch",
                            model=slot["model"],
                        )
                    t_prompt = "\n\n".join(filter(None, [
                        task_skills_block,
                        f"Execute read-only {'strict ' if is_strict else ''}{t['agentSlot']} task `{t['key']}` ({t['title']}) for ticket {ticket['id']} in `{cwd}`.",
                        format_ticket_block(ticket),
                        f"Read hints: {json.dumps(t['readHints'])}",
                        f"Verify commands: {json.dumps(t['verifyCommands'])}",
                        "Do NOT modify repository files. Run any assigned `verifyCommands`, populate `verificationChecks` with `{command, status, exitCode, evidence}`, and return structured summary in finish JSON.",
                    ]))
                    return agent(
                        prompt=t_prompt,
                        schema=WORKER_RESULT_SCHEMA,
                        role=f"{t['agentSlot'].title()}:{t['key']}",
                        type_name=slot["agent"],
                        workspace="inherit",
                        model=slot["model"],
                    )

                results = await parallel(pending_tasks, _make_mixed_layer_agent)
                branch_patch_entries = []
                worker_failures = {}
                task_v_audits = {}
                for t, res in zip(pending_tasks, results):
                    task_outputs[t["key"]] = res
                    write_artifact_json(artifact_dir, f"task-{t['key']}.json", res)
                    req_verify = t.get("verifyCommands")
                    v_audit = audit_worker_verification(t["key"], res, required_commands=req_verify)
                    task_v_audits[t["key"]] = v_audit
                    w_err = check_worker_result_failure(t["key"], res, required_commands=req_verify)
                    if w_err:
                        worker_failures[t["key"]] = w_err
                    if t["agentSlot"] in WRITER_SLOTS:
                        expected_patch = str(attempt_patches_dir / f"{t['key']}.patch")
                        branch_status = str((res or {}).get("branchStatus") or "").strip() if isinstance(res, dict) else "failed"
                        reported_patch = str((res or {}).get("patchPath") or "").strip() if isinstance(res, dict) else ""
                        entry_patch_path = reported_patch if branch_status == "no_changes" else (reported_patch or expected_patch)
                        branch_patch_entries.append({
                            "taskKey": t["key"],
                            "layerIndex": layer_idx,
                            "missionId": mission_id,
                            "patchAttempt": patch_attempt,
                            "patchPath": entry_patch_path,
                            "expectedPatchPath": expected_patch,
                            "patchesDir": str(attempt_patches_dir),
                            "baseCommit": str((res or {}).get("baseCommit") or base_commit) if isinstance(res, dict) else base_commit,
                            "writeBoundaries": list(t.get("writeBoundaries") or []),
                            "changedFiles": list((res or {}).get("changedFiles") or []) if isinstance(res, dict) else [],
                            "branchStatus": branch_status,
                        })

                if worker_failures:
                    for t in pending_tasks:
                        if t["key"] in worker_failures:
                            t_va = task_v_audits[t["key"]]
                            flow_state["taskReceipts"][t["key"]] = {
                                "state": "failed",
                                "agentSlot": t["agentSlot"],
                                "changedFiles": list((task_outputs.get(t["key"]) or {}).get("changedFiles") or []) if isinstance(task_outputs.get(t["key"]), dict) else [],
                                "verificationStatus": t_va["status"],
                                "verificationChecks": t_va["checks"],
                                "error": worker_failures[t["key"]],
                            }
                    save_mission_state(cwd, mission_id, flow_state)
                    stop_reason = "gate_failed"
                    gate_error_detail = "; ".join(worker_failures.values())
                    log(f"[{preset}] Parallel layer {layer_idx} worker failed/escalated (fail-closed): {gate_error_detail}")
                    break

                patch_res = apply_branch_patches(cwd, branch_patch_entries, patches_dir=attempt_patches_dir)
                new_manifest_keys = {
                    m.get("taskKey")
                    for m in patch_res["manifest"]
                    if isinstance(m, dict) and m.get("taskKey")
                }
                patch_manifest = [
                    m for m in patch_manifest
                    if not (
                        isinstance(m, dict)
                        and m.get("taskKey") in new_manifest_keys
                        and m.get("applyStatus") in ("error", "boundary_violation", "failed", "conflict")
                    )
                ]
                patch_manifest.extend(patch_res["manifest"])
                flow_state["patchManifest"] = patch_manifest
                integrator_ran_after_parallel = False
                flow_state["integratorRanAfterParallel"] = False
                write_artifact_json(artifact_dir, "patch-manifest.json", patch_manifest)
                manifest_by_key = {m["taskKey"]: m for m in patch_res["manifest"]}
                for t in pending_tasks:
                    m_rec = manifest_by_key.get(t["key"])
                    apply_status = m_rec.get("applyStatus") if isinstance(m_rec, dict) else ""
                    t_va = task_v_audits[t["key"]]
                    receipt_changed = list(
                        dict.fromkeys(
                            list((m_rec or {}).get("changedFiles") or [])
                            + list((task_outputs.get(t["key"]) or {}).get("changedFiles") or [])
                        )
                    )
                    if apply_status in ("failed", "error", "boundary_violation"):
                        flow_state["taskReceipts"][t["key"]] = {
                            "state": "failed",
                            "agentSlot": t["agentSlot"],
                            "applyStatus": apply_status,
                            "changedFiles": receipt_changed,
                            "verificationStatus": t_va["status"],
                            "verificationChecks": t_va["checks"],
                            "error": str((m_rec or {}).get("conflictDetail") or f"Branch patch delivery failed ({apply_status})"),
                        }
                    elif apply_status == "conflict":
                        flow_state["taskReceipts"][t["key"]] = {
                            "state": "conflict",
                            "agentSlot": t["agentSlot"],
                            "applyStatus": "conflict",
                            "files": list((m_rec or {}).get("files") or []),
                            "changedFiles": receipt_changed,
                            "verificationStatus": t_va["status"],
                            "verificationChecks": t_va["checks"],
                            "error": str((m_rec or {}).get("conflictDetail") or f"Branch patch conflict for task '{t['key']}'"),
                        }
                    else:
                        flow_state["taskReceipts"][t["key"]] = {
                            "state": "completed",
                            "agentSlot": t["agentSlot"],
                            "changedFiles": receipt_changed,
                            "verificationStatus": t_va["status"],
                            "verificationChecks": t_va["checks"],
                        }
                save_mission_state(cwd, mission_id, flow_state)
                if not patch_res["ok"]:
                    _capture_pending_conflicts(stage2_before_snap, _collect_stage2_touched_paths())
                    save_mission_state(cwd, mission_id, flow_state)
                    stop_reason = "gate_failed"
                    gate_error_detail = "; ".join(patch_res["errors"])
                    log(f"[{preset}] Branch patch delivery failed (fail-closed): {gate_error_detail}")
                    break
            else:
                for t in pending_tasks:
                    slot = slot_map[t["agentSlot"]]
                    is_writer = t["agentSlot"] in WRITER_SLOTS
                    task_skills_block = cur_rendered.get(f"task:{t['key']}", "")
                    prior_summary = json.dumps(
                        {dep: task_outputs.get(dep, {}) for dep in t.get("dependsOn") or []},
                        indent=2,
                    )
                    extra_integ = ""
                    effective_prompt_bounds = (
                        list(dict.fromkeys(list(t.get("writeBoundaries") or []) + parallel_union_boundaries))
                        if t["agentSlot"] == "integrator"
                        else list(t.get("writeBoundaries") or [])
                    )
                    own_conflict_entries = [
                        m_entry
                        for m_entry in patch_manifest
                        if isinstance(m_entry, dict)
                        and m_entry.get("taskKey") == t["key"]
                        and m_entry.get("applyStatus") == "conflict"
                    ]
                    if t["agentSlot"] == "integrator" and patch_manifest:
                        extra_integ = (
                            "Parallel Branch Patch Manifest (verify all applied patches in main workspace `cwd`; "
                            "for EVERY entry with `applyStatus == 'conflict'`, inspect its exact `patchPath`, `files`, and `conflictDetail`, "
                            "actually apply/merge the resolution into the listed target file(s) in `cwd` or escalate in `escalations`; "
                            "optionally report per-conflict outcomes in `conflictResolutions: [{taskKey, status: 'resolved'|'unresolved'|'dropped', files, summary}]` — "
                            "the orchestrator deterministically verifies actual substantive workspace edits in `cwd` and halts fail-closed if any conflict remains unresolved; "
                            "verify ZERO git conflict markers `<<<<<<<`, `=======`, `>>>>>>>` remain; "
                            "run integration verification and confirm all changes are present in `cwd`):\n"
                            f"```json\n{json.dumps(patch_manifest, indent=2)}\n```"
                        )
                    elif own_conflict_entries:
                        extra_integ = (
                            f"Prior Patch Conflict Retry for task `{t['key']}` (your previous branch patch conflicted in `cwd`; "
                            "inspect the exact `patchPath`, `files`, and `conflictDetail` below and apply substantive merged code edits "
                            "directly to every listed conflicted target file in `cwd`, or escalate in `escalations` — "
                            "no-op or whitespace-only edits will fail closed):\n"
                            f"```json\n{json.dumps(own_conflict_entries, indent=2)}\n```"
                        )
                    t_prompt = "\n\n".join(filter(None, [
                        task_skills_block,
                        f"Execute {'strict ' if is_strict else ''}task `{t['key']}` ({t['title']}) for ticket {ticket['id']} in `{cwd}`.",
                        nested_cwd_note,
                        format_ticket_block(ticket),
                        f"Write boundaries (STRICT): {json.dumps(effective_prompt_bounds)}" if is_writer else "Read-only task: do NOT edit repository files.",
                        f"Read hints: {json.dumps(t['readHints'])}",
                        f"Verify commands: {json.dumps(t['verifyCommands'])}",
                        "Run every command in `verifyCommands` and populate `verificationChecks` in your finish JSON with "
                        "`{command, status, exitCode, evidence}` (status: `'passed'`|`'failed'`|`'unverified'`|`'skipped'`) for each command.",
                        f"Upstream task results:\n{prior_summary}" if t.get("dependsOn") else "",
                        extra_integ,
                    ]))
                    if is_writer:
                        # Serial writers & integrators ALWAYS run on workspace="inherit" with pre/post boundary snapshot
                        before_snap = snapshot_workspace_files(cwd)
                        before_conflict_texts = (
                            snapshot_conflict_target_texts(
                                cwd,
                                patch_manifest,
                                task_keys=None if t["agentSlot"] == "integrator" else {t["key"]},
                            )
                            if (t["agentSlot"] == "integrator" or own_conflict_entries)
                            else {}
                        )
                        sess = agent(
                            prompt=f"You own {'strict ' if is_strict else ''}task `{t['key']}` for ticket {ticket['id']} in `{cwd}`. Obey writeBoundaries strictly.",
                            schema=WORKER_RESULT_SCHEMA,
                            role=f"{t['agentSlot'].title()}:{t['key']}",
                            type_name=slot["agent"],
                            workspace="inherit",
                            model=slot["model"],
                        )
                        res = await sess(t_prompt, WORKER_RESULT_SCHEMA)
                        task_outputs[t["key"]] = res
                        write_artifact_json(artifact_dir, f"task-{t['key']}.json", res)

                        req_verify = t.get("verifyCommands")
                        v_audit = audit_worker_verification(t["key"], res, required_commands=req_verify)
                        w_err = check_worker_result_failure(t["key"], res, required_commands=req_verify)
                        if w_err:
                            cm_fail_scan = _capture_pending_conflicts(
                                (stage2_before_snap or before_snap) if (t["agentSlot"] == "integrator" and patch_manifest) else before_snap,
                                _collect_stage2_touched_paths() if (t["agentSlot"] == "integrator" and patch_manifest) else None,
                            )
                            flow_state["taskReceipts"][t["key"]] = {
                                "state": "failed",
                                "agentSlot": t["agentSlot"],
                                "changedFiles": list(
                                    dict.fromkeys(
                                        (list(res.get("changedFiles") or []) if isinstance(res, dict) else [])
                                        + list(cm_fail_scan.get("files") or [])
                                    )
                                ),
                                "verificationStatus": v_audit["status"],
                                "verificationChecks": v_audit["checks"],
                                "error": w_err,
                            }
                            save_mission_state(cwd, mission_id, flow_state)
                            del sess
                            stop_reason = "gate_failed"
                            gate_error_detail = w_err
                            log(f"[{preset}] Serial task '{t['key']}' failed/escalated (fail-closed): {w_err}")
                            break

                        if t["agentSlot"] == "integrator":
                            allowed_bounds = list(dict.fromkeys(list(t.get("writeBoundaries") or []) + parallel_union_boundaries))
                        else:
                            allowed_bounds = list(t.get("writeBoundaries") or [])

                        bnd_res = verify_serial_write_boundaries(
                            cwd,
                            before_snap,
                            allowed_bounds,
                            res.get("changedFiles") if isinstance(res, dict) else None,
                        )
                        if not bnd_res["ok"]:
                            cm_bnd_scan = _capture_pending_conflicts(
                                (stage2_before_snap or before_snap) if (t["agentSlot"] == "integrator" and patch_manifest) else before_snap,
                                _collect_stage2_touched_paths() if (t["agentSlot"] == "integrator" and patch_manifest) else None,
                            )
                            v_detail = "; ".join(
                                f"{v.get('path', '?')}: {v.get('reason', 'outside boundary')}"
                                if isinstance(v, dict)
                                else str(v)
                                for v in bnd_res["violations"]
                            )
                            bnd_err = f"Serial writer task '{t['key']}' violated writeBoundaries {allowed_bounds}: {v_detail}"
                            flow_state["taskReceipts"][t["key"]] = {
                                "state": "failed",
                                "agentSlot": t["agentSlot"],
                                "changedFiles": list(
                                    dict.fromkeys(
                                        list(bnd_res["changedFiles"])
                                        + list(cm_bnd_scan.get("files") or [])
                                    )
                                ),
                                "verificationStatus": v_audit["status"],
                                "verificationChecks": v_audit["checks"],
                                "error": bnd_err,
                            }
                            save_mission_state(cwd, mission_id, flow_state)
                            del sess
                            stop_reason = "gate_failed"
                            gate_error_detail = bnd_err
                            log(f"[{preset}] {bnd_err}")
                            break

                        pending_cm = list(flow_state.get("pendingConflictFiles") or [])
                        if t["agentSlot"] == "integrator" and patch_manifest:
                            cm_scan = scan_workspace_conflict_markers(
                                cwd,
                                before_snap=stage2_before_snap or before_snap,
                                target_paths=_collect_stage2_touched_paths(),
                            )
                        else:
                            cm_scan = scan_workspace_conflict_markers(
                                cwd,
                                before_snap=before_snap,
                                target_paths=pending_cm if pending_cm else None,
                            )
                        if not cm_scan["ok"] or cm_scan["files"]:
                            if cm_scan["files"]:
                                _record_pending_conflict_files(flow_state, cm_scan["files"])
                            task_label = (
                                f"Integrator task '{t['key']}'"
                                if t["agentSlot"] == "integrator"
                                else f"Serial writer task '{t['key']}'"
                            )
                            cm_err = (
                                cm_scan["error"]
                                if not cm_scan["ok"]
                                else (
                                    f"{task_label} left unresolved Git conflict markers or unmerged paths: "
                                    + ", ".join(cm_scan["files"])
                                )
                            )
                            failed_changed_files = list(
                                dict.fromkeys(
                                    list(bnd_res.get("changedFiles") or [])
                                    + list((res or {}).get("changedFiles") or [])
                                    + list(cm_scan.get("files") or [])
                                )
                            )
                            flow_state["taskReceipts"][t["key"]] = {
                                "state": "failed",
                                "agentSlot": t["agentSlot"],
                                "changedFiles": failed_changed_files,
                                "verificationStatus": v_audit["status"],
                                "verificationChecks": v_audit["checks"],
                                "error": cm_err,
                            }
                            save_mission_state(cwd, mission_id, flow_state)
                            del sess
                            stop_reason = "gate_failed"
                            gate_error_detail = cm_err
                            log(f"[{preset}] {cm_err}")
                            break

                        _clear_pending_conflict_files(flow_state)
                        completed_changed_files = list(
                            bnd_res.get("changedFiles") or list((res or {}).get("changedFiles") or [])
                        )
                        if t["agentSlot"] == "integrator" and any(
                            isinstance(m_entry, dict) and m_entry.get("applyStatus") == "conflict"
                            for m_entry in patch_manifest
                        ):
                            rec_res = reconcile_integrator_conflicts(
                                patch_manifest,
                                flow_state,
                                t["key"],
                                res,
                                bnd_res.get("actualChangedFiles") or [],
                                tasks_by_key=tasks_by_key,
                                cwd=cwd,
                                before_file_snapshots=before_conflict_texts,
                            )
                            flow_state["patchManifest"] = patch_manifest
                            write_artifact_json(artifact_dir, "patch-manifest.json", patch_manifest)
                            if rec_res["unresolved"]:
                                conflict_err = format_unresolved_conflicts_error(rec_res["unresolved"])
                                flow_state["taskReceipts"][t["key"]] = {
                                    "state": "failed",
                                    "agentSlot": t["agentSlot"],
                                    "changedFiles": list(completed_changed_files),
                                    "verificationStatus": v_audit["status"],
                                    "verificationChecks": v_audit["checks"],
                                    "error": conflict_err,
                                }
                                save_mission_state(cwd, mission_id, flow_state)
                                del sess
                                stop_reason = "gate_failed"
                                gate_error_detail = conflict_err
                                log(f"[{preset}] {conflict_err}")
                                break
                        elif own_conflict_entries:
                            rec_res = reconcile_integrator_conflicts(
                                patch_manifest,
                                flow_state,
                                t["key"],
                                res,
                                bnd_res.get("actualChangedFiles") or [],
                                tasks_by_key=tasks_by_key,
                                cwd=cwd,
                                before_file_snapshots=before_conflict_texts,
                                task_keys={t["key"]},
                                resolved_status="applied_serial",
                                verification_status=v_audit["status"],
                                verification_checks=v_audit["checks"],
                            )
                            flow_state["patchManifest"] = patch_manifest
                            write_artifact_json(artifact_dir, "patch-manifest.json", patch_manifest)
                            if rec_res["unresolved"]:
                                conflict_err = format_unresolved_conflicts_error(
                                    rec_res["unresolved"],
                                    prefix=f"Serial retry of conflicted task '{t['key']}' did not resolve branch patch conflict(s)",
                                )
                                save_mission_state(cwd, mission_id, flow_state)
                                del sess
                                stop_reason = "gate_failed"
                                gate_error_detail = conflict_err
                                log(f"[{preset}] {conflict_err}")
                                break

                        flow_state["taskReceipts"][t["key"]] = {
                            "state": "completed",
                            "agentSlot": t["agentSlot"],
                            "changedFiles": list(completed_changed_files),
                            "verificationStatus": v_audit["status"],
                            "verificationChecks": v_audit["checks"],
                        }
                        manifest_updated = False
                        for m_entry in patch_manifest:
                            if (
                                isinstance(m_entry, dict)
                                and m_entry.get("taskKey") == t["key"]
                                and m_entry.get("applyStatus") in ("error", "boundary_violation", "failed")
                            ):
                                m_entry["applyStatus"] = "applied_serial"
                                m_entry["conflictDetail"] = ""
                                m_entry["changedFiles"] = list(completed_changed_files)
                                m_entry["conflictResolution"] = None
                                m_entry["resolvedBy"] = t["key"]
                                manifest_updated = True
                        if manifest_updated:
                            flow_state["patchManifest"] = patch_manifest
                            write_artifact_json(artifact_dir, "patch-manifest.json", patch_manifest)
                        if t["agentSlot"] == "integrator":
                            integrator_ran_after_parallel = True
                            flow_state["integratorRanAfterParallel"] = True
                        save_mission_state(cwd, mission_id, flow_state)
                        if primary_worker_session is not None:
                            del primary_worker_session
                        primary_worker_session = sess
                    else:
                        res = await agent(
                            prompt=t_prompt,
                            schema=WORKER_RESULT_SCHEMA,
                            role=f"{t['agentSlot'].title()}:{t['key']}",
                            type_name=slot["agent"],
                            workspace="inherit",
                            model=slot["model"],
                        )
                        task_outputs[t["key"]] = res
                        write_artifact_json(artifact_dir, f"task-{t['key']}.json", res)
                        req_verify = t.get("verifyCommands")
                        v_audit = audit_worker_verification(t["key"], res, required_commands=req_verify)
                        w_err = check_worker_result_failure(t["key"], res, required_commands=req_verify)
                        if w_err:
                            if stage2_before_snap is not None:
                                _capture_pending_conflicts(stage2_before_snap, _collect_stage2_touched_paths())
                            flow_state["taskReceipts"][t["key"]] = {
                                "state": "failed",
                                "agentSlot": t["agentSlot"],
                                "changedFiles": list(res.get("changedFiles") or []) if isinstance(res, dict) else [],
                                "verificationStatus": v_audit["status"],
                                "verificationChecks": v_audit["checks"],
                                "error": w_err,
                            }
                            save_mission_state(cwd, mission_id, flow_state)
                            stop_reason = "gate_failed"
                            gate_error_detail = w_err
                            log(f"[{preset}] Read-only task '{t['key']}' failed/escalated (fail-closed): {w_err}")
                            break
                        flow_state["taskReceipts"][t["key"]] = {
                            "state": "completed",
                            "agentSlot": t["agentSlot"],
                            "changedFiles": list((res or {}).get("changedFiles") or []),
                            "verificationStatus": v_audit["status"],
                            "verificationChecks": v_audit["checks"],
                        }
                        save_mission_state(cwd, mission_id, flow_state)
                if stop_reason is not None:
                    break

    # Auto-integrator fallback when parallel branches ran without a subsequent integrator
    if stop_reason is None and not stage2_already_done and used_parallel_branches and not integrator_ran_after_parallel:
        phase("Stage 2b: Auto Integration")
        integ_skills_block = cur_rendered.get("auto-integrator", "")
        auto_before_snap = snapshot_workspace_files(cwd)
        auto_before_conflict_texts = snapshot_conflict_target_texts(cwd, patch_manifest)
        integ_sess = agent(
            prompt=f"Integrate completed parallel {'strict ' if is_strict else ''}task outputs cleanly in `{cwd}` and run full verification.",
            schema=WORKER_RESULT_SCHEMA,
            role=f"Integrator ({ticket['id']})",
            type_name=integrator_slot["agent"],
            workspace="inherit",
            model=integrator_slot["model"],
        )
        integ_res = await integ_sess(
            "\n\n".join(filter(None, [
                integ_skills_block,
                f"Integrate parallel branch changes for {'strict ' if is_strict else ''}ticket {ticket['id']} in `{cwd}`.",
                format_ticket_block(ticket),
                f"Write boundaries (STRICT): {json.dumps(parallel_union_boundaries)}",
                "Verify every applied patch in main workspace `cwd`; for EVERY entry with `applyStatus == 'conflict'`, "
                "inspect its exact `patchPath`, `files`, and `conflictDetail`, actually apply/merge the resolution into the listed target file(s) in `cwd` "
                "or escalate in `escalations` (optionally report per-conflict outcomes in `conflictResolutions: [{taskKey, status: 'resolved'|'unresolved'|'dropped', files, summary}]` — "
                "the orchestrator deterministically verifies actual workspace edits in `cwd` and halts fail-closed if any conflict remains unresolved); "
                "verify ZERO conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) exist anywhere in the repo, run integration verification, "
                "populate `verificationChecks` with `{command, status, exitCode, evidence}`, and confirm all changes are present in `cwd`.",
                f"Patch manifest:\n```json\n{json.dumps(patch_manifest, indent=2)}\n```",
                f"Task receipts:\n```json\n{json.dumps(task_outputs, indent=2)}\n```",
            ])),
            WORKER_RESULT_SCHEMA,
        )
        task_outputs["auto-integrator"] = integ_res
        write_artifact_json(artifact_dir, "task-auto-integrator.json", integ_res)
        integ_v_audit = audit_worker_verification("auto-integrator", integ_res)
        i_err = check_worker_result_failure("auto-integrator", integ_res)
        if i_err:
            cm_i_scan = _capture_pending_conflicts(
                stage2_before_snap or auto_before_snap,
                _collect_stage2_touched_paths(),
            )
            flow_state["taskReceipts"]["auto-integrator"] = {
                "state": "failed",
                "agentSlot": "integrator",
                "changedFiles": list(
                    dict.fromkeys(
                        (list(integ_res.get("changedFiles") or []) if isinstance(integ_res, dict) else [])
                        + list(cm_i_scan.get("files") or [])
                    )
                ),
                "verificationStatus": integ_v_audit["status"],
                "verificationChecks": integ_v_audit["checks"],
                "error": i_err,
            }
            save_mission_state(cwd, mission_id, flow_state)
            del integ_sess
            stop_reason = "gate_failed"
            gate_error_detail = i_err
            log(f"[{preset}] Auto-integrator failed/escalated (fail-closed): {i_err}")
        else:
            auto_bnd_res = verify_serial_write_boundaries(
                cwd,
                auto_before_snap,
                parallel_union_boundaries,
                integ_res.get("changedFiles") if isinstance(integ_res, dict) else None,
            )
            if not auto_bnd_res["ok"]:
                cm_ab_scan = _capture_pending_conflicts(
                    stage2_before_snap or auto_before_snap,
                    _collect_stage2_touched_paths(),
                )
                v_detail = "; ".join(
                    f"{v.get('path', '?')}: {v.get('reason', 'outside boundary')}"
                    if isinstance(v, dict)
                    else str(v)
                    for v in auto_bnd_res["violations"]
                )
                bnd_err = f"Auto-integrator violated parallel writeBoundaries {parallel_union_boundaries}: {v_detail}"
                flow_state["taskReceipts"]["auto-integrator"] = {
                    "state": "failed",
                    "agentSlot": "integrator",
                    "changedFiles": list(
                        dict.fromkeys(
                            list(auto_bnd_res["changedFiles"])
                            + list(cm_ab_scan.get("files") or [])
                        )
                    ),
                    "verificationStatus": integ_v_audit["status"],
                    "verificationChecks": integ_v_audit["checks"],
                    "error": bnd_err,
                }
                save_mission_state(cwd, mission_id, flow_state)
                del integ_sess
                stop_reason = "gate_failed"
                gate_error_detail = bnd_err
                log(f"[{preset}] {bnd_err}")
            else:
                cm_scan = scan_workspace_conflict_markers(
                    cwd,
                    before_snap=stage2_before_snap or auto_before_snap,
                    target_paths=_collect_stage2_touched_paths(),
                )
                if not cm_scan["ok"] or cm_scan["files"]:
                    if cm_scan["files"]:
                        _record_pending_conflict_files(flow_state, cm_scan["files"])
                    cm_err = (
                        cm_scan["error"]
                        if not cm_scan["ok"]
                        else (
                            "Auto-integrator left unresolved Git conflict markers or unmerged paths: "
                            + ", ".join(cm_scan["files"])
                        )
                    )
                    auto_failed_files = list(
                        dict.fromkeys(
                            list(auto_bnd_res.get("changedFiles") or [])
                            + list((integ_res or {}).get("changedFiles") or [])
                            + list(cm_scan.get("files") or [])
                        )
                    )
                    flow_state["taskReceipts"]["auto-integrator"] = {
                        "state": "failed",
                        "agentSlot": "integrator",
                        "changedFiles": auto_failed_files,
                        "verificationStatus": integ_v_audit["status"],
                        "verificationChecks": integ_v_audit["checks"],
                        "error": cm_err,
                    }
                    save_mission_state(cwd, mission_id, flow_state)
                    del integ_sess
                    stop_reason = "gate_failed"
                    gate_error_detail = cm_err
                    log(f"[{preset}] {cm_err}")
                else:
                    _clear_pending_conflict_files(flow_state)
                    auto_completed_files = list(
                        auto_bnd_res.get("changedFiles") or list((integ_res or {}).get("changedFiles") or [])
                    )
                    auto_conflict_err = None
                    if any(
                        isinstance(m_entry, dict) and m_entry.get("applyStatus") == "conflict"
                        for m_entry in patch_manifest
                    ):
                        rec_res = reconcile_integrator_conflicts(
                            patch_manifest,
                            flow_state,
                            "auto-integrator",
                            integ_res,
                            auto_bnd_res.get("actualChangedFiles") or [],
                            tasks_by_key=tasks_by_key,
                            cwd=cwd,
                            before_file_snapshots=auto_before_conflict_texts,
                        )
                        flow_state["patchManifest"] = patch_manifest
                        write_artifact_json(artifact_dir, "patch-manifest.json", patch_manifest)
                        if rec_res["unresolved"]:
                            auto_conflict_err = format_unresolved_conflicts_error(rec_res["unresolved"])
                    if auto_conflict_err:
                        flow_state["taskReceipts"]["auto-integrator"] = {
                            "state": "failed",
                            "agentSlot": "integrator",
                            "changedFiles": auto_completed_files,
                            "verificationStatus": integ_v_audit["status"],
                            "verificationChecks": integ_v_audit["checks"],
                            "error": auto_conflict_err,
                        }
                        save_mission_state(cwd, mission_id, flow_state)
                        del integ_sess
                        stop_reason = "gate_failed"
                        gate_error_detail = auto_conflict_err
                        log(f"[{preset}] {auto_conflict_err}")
                    else:
                        flow_state["taskReceipts"]["auto-integrator"] = {
                            "state": "completed",
                            "agentSlot": "integrator",
                            "changedFiles": auto_completed_files,
                            "verificationStatus": integ_v_audit["status"],
                            "verificationChecks": integ_v_audit["checks"],
                        }
                        integrator_ran_after_parallel = True
                        flow_state["integratorRanAfterParallel"] = True
                        save_mission_state(cwd, mission_id, flow_state)
                        if primary_worker_session is not None:
                            del primary_worker_session
                        primary_worker_session = integ_sess

    # Fail-closed guard: ensure no unresolved patch conflicts or conflict markers slipped past Stage 2
    if stop_reason is None:
        unresolved_conflicts = [
            m for m in patch_manifest
            if isinstance(m, dict) and m.get("applyStatus") == "conflict"
        ]
        if unresolved_conflicts:
            stop_reason = "gate_failed"
            gate_error_detail = format_unresolved_conflicts_error(
                unresolved_conflicts,
                prefix="Unresolved branch patch conflict(s) remain after Stage 2 (fail-closed)",
            )
            log(f"[{preset}] {gate_error_detail}")
        else:
            if stage2_before_snap is not None:
                cm_scan = scan_workspace_conflict_markers(
                    cwd,
                    before_snap=stage2_before_snap,
                    target_paths=_collect_stage2_touched_paths(),
                )
            else:
                cm_scan = scan_workspace_conflict_markers(
                    cwd,
                    target_paths=_collect_stage2_touched_paths(),
                )
            if not cm_scan["ok"]:
                stop_reason = "gate_failed"
                gate_error_detail = cm_scan["error"]
            elif cm_scan["files"]:
                _record_pending_conflict_files(flow_state, cm_scan["files"])
                save_mission_state(cwd, mission_id, flow_state)
                stop_reason = "gate_failed"
                gate_error_detail = "Workspace contains unresolved Git conflict markers or unmerged paths: " + ", ".join(cm_scan["files"])
            elif flow_state.get("pendingConflictFiles"):
                _clear_pending_conflict_files(flow_state)
                save_mission_state(cwd, mission_id, flow_state)

    if stop_reason is None and not stage2_already_done:
        _mark_stage_completed(flow_state, "implement")
        if used_parallel_branches or has_explicit_integrator:
            _mark_stage_completed(flow_state, "integrate")
        flow_state["currentStage"] = "gate"
        flow_state["nextReadyAction"] = f"Run Stage 3 verification gates and dual review for {ticket['id']}"
        save_mission_state(cwd, mission_id, flow_state)

    if stop_reason is None and primary_worker_session is None and all_plan_write_boundaries:
        primary_worker_session = agent(
            prompt="\n\n".join(filter(None, [
                cur_rendered.get("worker-fallback", ""),
                f"You are the Stage 4 remediation worker for {'strict ' if is_strict else ''}ticket {ticket['id']} in `{cwd}`.",
                nested_cwd_note,
                f"Obey plan writeBoundaries strictly: {json.dumps(all_plan_write_boundaries)}",
            ])),
            schema=WORKER_RESULT_SCHEMA,
            role=f"FixWorker ({ticket['id']})",
            type_name=worker_slot["agent"],
            workspace="inherit",
            model=worker_slot["model"],
        )

    def _audit_stage4_fix(label, before_snap, fix_res):
        stage4_verifications[label] = audit_worker_verification(label, fix_res)
        fix_err = check_worker_result_failure(label, fix_res)
        if fix_err:
            cm_early = _capture_pending_conflicts(before_snap)
            if cm_early.get("files"):
                save_mission_state(cwd, mission_id, flow_state)
            return fix_err
        bnd_res = verify_serial_write_boundaries(
            cwd,
            before_snap,
            all_plan_write_boundaries,
            fix_res.get("changedFiles") if isinstance(fix_res, dict) else None,
        )
        if not bnd_res["ok"]:
            cm_early = _capture_pending_conflicts(before_snap)
            if cm_early.get("files"):
                save_mission_state(cwd, mission_id, flow_state)
            v_detail = "; ".join(
                f"{v.get('path', '?')}: {v.get('reason', 'outside boundary')}"
                if isinstance(v, dict)
                else str(v)
                for v in bnd_res["violations"]
            )
            return f"Stage 4 remediation '{label}' violated plan writeBoundaries {all_plan_write_boundaries}: {v_detail}"
        pending_cm = list(flow_state.get("pendingConflictFiles") or [])
        cm_scan = scan_workspace_conflict_markers(
            cwd,
            before_snap=before_snap,
            target_paths=pending_cm if pending_cm else None,
        )
        if not cm_scan["ok"]:
            return cm_scan["error"]
        if cm_scan["files"]:
            _record_pending_conflict_files(flow_state, cm_scan["files"])
            save_mission_state(cwd, mission_id, flow_state)
            return (
                f"Stage 4 remediation '{label}' left unresolved Git conflict markers or unmerged paths: "
                + ", ".join(cm_scan["files"])
            )
        if pending_cm:
            _clear_pending_conflict_files(flow_state)
            save_mission_state(cwd, mission_id, flow_state)
        return None

    # Stage 3 + Stage 4 (Dual Review + Optional Two-Sided P0 Arbiter + Bounded Fix Loop with Boundary/Conflict Audits)
    reviewer_skills_block = cur_rendered.get("reviewer", "")
    redteam_skills_block = cur_rendered.get("redteam", "")

    while stop_reason is None:
        phase(f"Stage 3a: Host Gates (round {fix_round})")
        live_guard = load_guard_state(cwd)
        live_read_only = is_guard_read_only(live_guard, session_key)
        gate_res = await run_host_gates(
            pre_review_cmds,
            cwd,
            timeout_sec=gate_timeout_sec,
            trusted=trusted,
            read_only=live_read_only,
        )
        last_gate = gate_res
        if not gate_res["ok"]:
            gate_error_detail = str(gate_res.get("error") or gate_res.get("failedCommand") or "Host gate failed")
            log(f"[{preset}] Host gate failed: {gate_error_detail}")
            if fix_round >= max_fix_rounds or not trusted or live_read_only:
                stop_reason = "gate_failed"
                break
            if not all_plan_write_boundaries:
                stop_reason = "gate_failed"
                gate_error_detail = "Stage 4 remediation refused: plan defines no writer writeBoundaries (fail-closed)."
                log(f"[{preset}] {gate_error_detail}")
                break
            fix_round += 1
            flow_state["fixRound"] = fix_round
            flow_state["currentStage"] = "fix"
            save_mission_state(cwd, mission_id, flow_state)
            phase(f"Stage 4: Gate Remediation (round {fix_round}/{max_fix_rounds})")
            fix_before_snap = snapshot_workspace_files(cwd)
            fix_res = await primary_worker_session(
                "\n\n".join(filter(None, [
                    f"Pre-review host gate failed:\n{json.dumps(gate_res, indent=2)}",
                    f"Write boundaries (STRICT): {json.dumps(all_plan_write_boundaries)}",
                    "Fix root cause within writeBoundaries, re-verify, and populate `verificationChecks` with `{command, status, exitCode, evidence}`.",
                ])),
                WORKER_RESULT_SCHEMA,
            )
            audit_err = _audit_stage4_fix(f"gate-fix-r{fix_round}", fix_before_snap, fix_res)
            if audit_err:
                stop_reason = "gate_failed"
                gate_error_detail = audit_err
                log(f"[{preset}] Gate remediation failed audit (fail-closed): {audit_err}")
                break
            continue

        diff_ref = capture_workspace_diff(cwd, artifact_dir, f"change-round-{fix_round}.diff")

        phase(f"Stage 3b: Parallel Fresh Reviewer + RedTeam (round {fix_round})")
        rev_prompt = "\n\n".join(filter(None, [
            reviewer_skills_block,
            f"{'Strict f' if is_strict else 'F'}resh-context evidence-driven code review for ticket {ticket['id']} in `{cwd}`.",
            nested_cwd_note,
            format_ticket_block(ticket),
            f"Plan (`{flow_state['planRef']}`) and diff (`{diff_ref}`). Inspect diff + surrounding code.",
            "Emit strict JSON matching schemas/finding.schema.json with source='reviewer'.",
        ]))
        rt_prompt = "\n\n".join(filter(None, [
            redteam_skills_block,
            f"{'Strict f' if is_strict else 'F'}resh-context adversarial red-team challenge for ticket {ticket['id']} in `{cwd}`.",
            nested_cwd_note,
            format_redteam_mode_instruction(redteam_mode),
            format_ticket_block(ticket),
            f"Plan (`{flow_state['planRef']}`) and diff (`{diff_ref}`). Hunt exploits, races, trust bypasses, and rollback flaws.",
            "Emit strict JSON matching schemas/finding.schema.json with source='redteam'.",
        ]))

        review_specs = [
            ("reviewer", reviewer_slot, rev_prompt, f"Reviewer R{fix_round}"),
            ("redteam", redteam_slot, rt_prompt, f"RedTeam R{fix_round}"),
        ]
        reports = await parallel(
            review_specs,
            lambda s: agent(
                prompt=s[2],
                schema=FINDING_SCHEMA,
                role=f"{s[3]} ({ticket['id']})",
                type_name=s[1]["agent"],
                workspace="inherit",
                model=s[1]["model"],
            ),
        )
        reviewer_report, redteam_report = reports[0], reports[1]
        write_artifact_json(artifact_dir, f"review-round-{fix_round}.json", reviewer_report)
        write_artifact_json(artifact_dir, f"redteam-round-{fix_round}.json", redteam_report)

        last_merged = filter_and_merge_findings(reviewer_report, redteam_report)
        prev_open = set(flow_state.get("openFindingIds") or [])
        cur_open_ids = [str(f["id"]) for f in last_merged["p0"] + last_merged["p1"] if f.get("id")]
        cur_open_set = set(cur_open_ids)
        resolved_set = set(flow_state.get("resolvedFindingIds") or []) | (prev_open - cur_open_set)
        flow_state["openFindingIds"] = cur_open_ids
        flow_state["resolvedFindingIds"] = sorted(resolved_set)
        log(
            f"[{preset}] Dual review round {fix_round}: "
            f"P0={len(last_merged['p0'])}, P1={len(last_merged['p1'])}, P2={len(last_merged['p2'])}, "
            f"filtered={last_merged['rejectedCount']}"
        )

        if last_merged.get("verdictConflicts"):
            conflict_summary = format_verdict_conflict_summary(last_merged["verdictConflicts"])
            log(f"[{preset}] Verdict conflict on round {fix_round}: {conflict_summary}")

        # Fail-closed handling when raw BLOCK verdict conflicts with 0 accepted P0 findings:
        # run a bounded 1x evidence clarification pass; if still unresolved, escalate to human decision.
        if len(last_merged["p0"]) == 0 and last_merged.get("verdictConflicts"):
            initial_conflicts = list(last_merged["verdictConflicts"])
            conflict_by_source = {
                c["source"]: c
                for c in initial_conflicts
                if isinstance(c, dict) and c.get("source") in ("reviewer", "redteam")
            }
            clarify_specs = []
            if "reviewer" in conflict_by_source:
                clarify_specs.append((
                    "reviewer",
                    reviewer_slot,
                    build_evidence_clarification_prompt(
                        "reviewer",
                        ticket,
                        conflict_by_source["reviewer"],
                        reviewer_report,
                        context_hint=f"Plan (`{flow_state['planRef']}`) and diff (`{diff_ref}`). Inspect diff + surrounding code.",
                        skills_block=reviewer_skills_block,
                    ),
                    f"Reviewer Clarification R{fix_round}",
                ))
            if "redteam" in conflict_by_source:
                clarify_specs.append((
                    "redteam",
                    redteam_slot,
                    build_evidence_clarification_prompt(
                        "redteam",
                        ticket,
                        conflict_by_source["redteam"],
                        redteam_report,
                        context_hint=f"Plan (`{flow_state['planRef']}`) and diff (`{diff_ref}`). Inspect diff + surrounding code.",
                        skills_block=redteam_skills_block,
                        extra_instructions=format_redteam_mode_instruction(redteam_mode),
                    ),
                    f"RedTeam Clarification R{fix_round}",
                ))

            if clarify_specs:
                phase(f"Stage 3b-clarify: Evidence Clarification (round {fix_round})")
                clarified_reports = await parallel(
                    clarify_specs,
                    lambda s: agent(
                        prompt=s[2],
                        schema=FINDING_SCHEMA,
                        role=f"{s[3]} ({ticket['id']})",
                        type_name=s[1]["agent"],
                        workspace="inherit",
                        model=s[1]["model"],
                    ),
                )
                for spec, clarified in zip(clarify_specs, clarified_reports):
                    if spec[0] == "reviewer":
                        reviewer_report = clarified
                        write_artifact_json(artifact_dir, f"review-round-{fix_round}-clarification.json", reviewer_report)
                    else:
                        redteam_report = clarified
                        write_artifact_json(artifact_dir, f"redteam-round-{fix_round}-clarification.json", redteam_report)

                last_merged = filter_and_merge_findings(reviewer_report, redteam_report)
                cur_open_ids = [str(f["id"]) for f in last_merged["p0"] + last_merged["p1"] if f.get("id")]
                cur_open_set = set(cur_open_ids)
                resolved_set = set(flow_state.get("resolvedFindingIds") or []) | (prev_open - cur_open_set)
                flow_state["openFindingIds"] = cur_open_ids
                flow_state["resolvedFindingIds"] = sorted(resolved_set)
                log(
                    f"[{preset}] Dual review round {fix_round} after clarification: "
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
                    f"[{preset}] Verdict conflict remained unresolved after 1x clarification (fail-closed): "
                    f"{dispute_error_detail}"
                )
                break

        # Bounded 1-round Two-Sided P0 Arbiter (enabled on strict preset)
        if enable_arbiter:
            rev_p0s = [f for f in last_merged["p0"] if f["source"] == "reviewer"]
            rt_p0s = [f for f in last_merged["p0"] if f["source"] == "redteam"]
            if (
                not arbiter_executed
                and len(rt_p0s) > 0
                and len(rev_p0s) == 0
                and reviewer_report.get("verdict") in ("OK", "OK_WITH_NOTES")
            ):
                arbiter_executed = True
                flow_state["arbiterExecuted"] = True
                flow_state["currentStage"] = "arbiter"
                flow_state["nextReadyAction"] = f"Run bounded 1-round P0 arbiter cross-examination for {ticket['id']}"
                save_mission_state(cwd, mission_id, flow_state)
                phase("Stage 4a: Bounded 1-Round P0 Arbiter Cross-Exam")

                capped_claims = rt_p0s[:5]
                overflow_claims = rt_p0s[5:]
                if overflow_claims:
                    log(
                        f"[{preset}] {len(overflow_claims)} disputed RedTeam P0(s) exceed 5-claim arbiter cap "
                        "and will be escalated directly to human decision memo."
                    )

                reviewer_arbiter_res = await agent(
                    prompt=(
                        "Bounded 1-round P0 Arbiter Cross-Examination (Reviewer pass). "
                        "Reviewer returned OK while RedTeam raised P0 findings. "
                        "Rule strictly on concrete code/repro evidence (`upheld` | `dismissed` | `escalate_human`) "
                        "with role='reviewer':\n\n"
                        + json.dumps(capped_claims, indent=2)
                    ),
                    schema=ARBITER_SCHEMA,
                    role=f"Reviewer Arbiter ({ticket['id']})",
                    type_name=reviewer_slot["agent"],
                    workspace="inherit",
                    model=reviewer_slot["model"],
                )
                write_artifact_json(artifact_dir, "arbiter-resolutions.json", reviewer_arbiter_res)

                rev_rulings_map = {
                    r["findingId"]: r
                    for r in (reviewer_arbiter_res.get("resolutions") or [])
                    if isinstance(r, dict) and isinstance(r.get("findingId"), str)
                }
                reviewer_dismissed_claims = [
                    f for f in capped_claims if rev_rulings_map.get(f["id"], {}).get("ruling") == "dismissed"
                ]

                redteam_arbiter_res = None
                if reviewer_dismissed_claims:
                    log(
                        f"[{preset}] Reviewer proposed dismissing {len(reviewer_dismissed_claims)} RedTeam P0(s); "
                        "running RedTeam 1-round rebuttal."
                    )
                    dismissal_details = [
                        {
                            "finding": f,
                            "reviewerDismissal": rev_rulings_map[f["id"]],
                        }
                        for f in reviewer_dismissed_claims
                    ]
                    redteam_arbiter_res = await agent(
                        prompt=(
                            "Bounded 1-round P0 Arbiter Rebuttal (RedTeam pass). "
                            "Reviewer proposed dismissing your P0 finding(s) below. "
                            "A P0 is dismissed ONLY if BOTH Reviewer AND RedTeam rule 'dismissed'. "
                            "Emit strict ArbiterResolution JSON with role='redteam' "
                            "(`dismissed` to concede | `upheld` or `escalate_human` to contest):\n\n"
                            + json.dumps(dismissal_details, indent=2)
                        ),
                        schema=ARBITER_SCHEMA,
                        role=f"RedTeam Arbiter ({ticket['id']})",
                        type_name=redteam_slot["agent"],
                        workspace="inherit",
                        model=redteam_slot["model"],
                    )
                    write_artifact_json(artifact_dir, "arbiter-redteam-rebuttal.json", redteam_arbiter_res)

                reconciled = reconcile_arbiter_rulings(
                    rt_p0s,
                    reviewer_arbiter_res,
                    redteam_arbiter_res,
                    cap=5,
                )
                last_merged["p0"] = reconciled["remainingP0"]
                last_merged.pop("fixBriefMarkdown", None)
                _mark_stage_completed(flow_state, "arbiter")
                dismissed_ids = {str(f["id"]) for f in reconciled["dismissed"] if f.get("id")}
                if dismissed_ids:
                    flow_state["resolvedFindingIds"] = sorted(set(flow_state.get("resolvedFindingIds") or []) | dismissed_ids)
                flow_state["openFindingIds"] = [str(f["id"]) for f in last_merged["p0"] + last_merged["p1"] if f.get("id")]
                if reconciled["needsHumanEscalation"]:
                    stop_reason = "unresolved_dispute"
                    break

        if len(last_merged["p0"]) == 0:
            break
        if fix_round >= max_fix_rounds:
            stop_reason = "max_fix_rounds"
            break
        if not all_plan_write_boundaries:
            stop_reason = "gate_failed"
            gate_error_detail = "Stage 4 remediation refused: plan defines no writer writeBoundaries (fail-closed)."
            log(f"[{preset}] {gate_error_detail}")
            break

        fix_round += 1
        flow_state["fixRound"] = fix_round
        _mark_stage_completed(flow_state, "gate")
        _mark_stage_completed(flow_state, "review_redteam")
        flow_state["currentStage"] = "fix"
        flow_state["nextReadyAction"] = f"Execute bounded fix round {fix_round}/{max_fix_rounds} for {ticket['id']}"
        save_mission_state(cwd, mission_id, flow_state)

        phase(f"Stage 4{'b' if enable_arbiter else ''}: Bounded Fix Round {fix_round}/{max_fix_rounds}")
        fix_brief = format_fix_brief(last_merged, fix_round, max_fix_rounds)
        write_artifact_text(artifact_dir, f"fix-brief-{fix_round}.md", fix_brief)
        fix_before_snap = snapshot_workspace_files(cwd)
        fix_res = await primary_worker_session(
            "\n\n".join(filter(None, [
                f"Write boundaries (STRICT): {json.dumps(all_plan_write_boundaries)}",
                f"Address every blocking P0 finding surgically within writeBoundaries, re-run verification, and populate `verificationChecks` with `{{command, status, exitCode, evidence}}`:\n\n{fix_brief}",
            ])),
            WORKER_RESULT_SCHEMA,
        )
        audit_err = _audit_stage4_fix(f"fix-round-{fix_round}", fix_before_snap, fix_res)
        if audit_err:
            stop_reason = "gate_failed"
            gate_error_detail = audit_err
            log(f"[{preset}] Review fix round {fix_round} failed audit (fail-closed): {audit_err}")
            break

    if primary_worker_session is not None:
        del primary_worker_session

    phase("Stage 5: Delivery")
    verification_summary = build_verification_summary(
        flow_state.get("taskReceipts"),
        host_gate_res=last_gate,
        trusted=trusted,
        extra_verifications=stage4_verifications,
        task_outputs=task_outputs,
        plan=plan,
    )
    if stop_reason:
        flow_state["currentStage"] = "blocked"
        flow_state["openFindingIds"] = [str(f["id"]) for f in last_merged["p0"] + last_merged["p1"] if f.get("id")]
        flow_state["nextReadyAction"] = f"Human decision required ({stop_reason}) for ticket {ticket['id']}"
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
        artifacts = {
            "dir": str(artifact_dir),
            "context": flow_state["contextRef"],
            "plan": flow_state["planRef"],
            "residualRiskMemo": memo_ref,
        }
        if verdict_conflicts_ref:
            artifacts["verdictConflicts"] = verdict_conflicts_ref
        out = {
            "status": "residual_risk",
            "preset": preset,
            "ticketId": ticket["id"],
            "missionId": mission_id,
            "stopReason": stop_reason,
            "fixRoundsExecuted": fix_round,
            "patchManifest": patch_manifest,
            "residualRiskMemo": memo,
            "verificationSummary": verification_summary,
            "artifacts": artifacts,
        }
        if effective_error_detail:
            out["error"] = effective_error_detail
        if last_merged.get("verdictConflicts"):
            out["verdictConflicts"] = last_merged["verdictConflicts"]
    else:
        _mark_stage_completed(flow_state, "gate")
        _mark_stage_completed(flow_state, "review_redteam")
        _mark_stage_completed(flow_state, "deliver")
        flow_state["currentStage"] = "deliver"
        flow_state["openFindingIds"] = []
        flow_state["nextReadyAction"] = f"Ticket {ticket['id']} delivered"
        save_mission_state(cwd, mission_id, flow_state)
        out = {
            "status": "delivered",
            "preset": preset,
            "ticketId": ticket["id"],
            "missionId": mission_id,
            "sizing": plan.get("sizing"),
            "fixRoundsExecuted": fix_round,
            "taskOutputs": task_outputs,
            "patchManifest": patch_manifest,
            "verificationSummary": verification_summary,
            "remainingNotes": {"p1": len(last_merged["p1"]), "p2": len(last_merged["p2"])},
            "artifacts": {"dir": str(artifact_dir), "context": flow_state["contextRef"], "plan": flow_state["planRef"]},
        }

    print(json.dumps(out, indent=2, ensure_ascii=False))
    return out
