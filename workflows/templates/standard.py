# agy-ticket-flow M-tier flagship workflow (Antigravity run_workflow).
# Flow: Pre-flight Trust/HITL/Guard Gate -> Stage 0 Scout + Dynamic Skill Re-Match
# -> Stage 1 Planner (+ catalog-aware sync DAG/boundary validation & 1x repair)
# -> Optional Stage 1.5 Pre-Plan RedTeam (+ 1x Planner revision on P0)
# -> HITL Plan Approval Gate (canonical guard token + digest-bound + operator approvalCommand)
# -> Stage 2 Topo-layered Execution (incremental resume, parallel branch Workers + patch delivery,
#    serial write-boundary enforcement, escalation/conflict-marker closure + Integrator)
# -> Stage 3a Host Gates -> Stage 3b Parallel Fresh Reviewer + RedTeam (with per-role skills)
# -> Stage 4 Evidence Filter/Dedup + Bounded Fix Loop -> Stage 5 Delivery / ResidualRisk.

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
skill_catalog_summary = str(wf_args.get("skillCatalogSummary") or "").strip()
injected_skills = str(wf_args.get("injectedSkillsBlock") or "").strip()
injected_skills_by_role = wf_args.get("injectedSkillsByRole") if isinstance(wf_args.get("injectedSkillsByRole"), dict) else None
native_skills_by_role = wf_args.get("nativeSkillsByRole") if isinstance(wf_args.get("nativeSkillsByRole"), dict) else None

# Resolve canonical mission state & ticket before pre-flight so resume works without re-passing ticket
saved_state = None
if raw_mission_id is not None:
    mission_id = validate_mission_id(raw_mission_id)
    if plan_approved_arg or resume_from_state_arg is not False:
        saved_state = load_mission_state(cwd, mission_id)
    if saved_state and isinstance(saved_state.get("ticket"), dict) and (raw_ticket_arg is None or plan_approved_arg):
        ticket = normalize_ticket(saved_state["ticket"], default_id="T-STD")
    else:
        ticket = normalize_ticket(raw_ticket_arg, default_id="T-STD")
else:
    ticket = normalize_ticket(raw_ticket_arg, default_id="T-STD")
    mission_id = sanitize_default_mission_id(ticket["id"], fallback="T-STD")
    if plan_approved_arg or resume_from_state_arg is not False:
        cand_state = load_mission_state(cwd, mission_id)
        if cand_state:
            same_goal = isinstance(cand_state.get("ticket"), dict) and cand_state["ticket"].get("goal") == ticket["goal"]
            already_delivered = "deliver" in (cand_state.get("completedStages") or [])
            if plan_approved_arg or raw_ticket_arg is None or (same_goal and not already_delivered):
                saved_state = cand_state
    if saved_state and isinstance(saved_state.get("ticket"), dict) and (raw_ticket_arg is None or plan_approved_arg):
        ticket = normalize_ticket(saved_state["ticket"], default_id="T-STD")

has_new_ticket = bool(plan_approved_arg and raw_ticket_arg is not None)

# Pre-flight fail-closed security gates (RT-01 / RT-02 / RT-05 / P0-1 / P0-2 / P0-3)
preflight_error = None
cfg = None
guard_state = None
hitl = "semi-auto"

if "hitlFloor" in wf_args:
    preflight_error = "Args.hitlFloor is forbidden (fail-closed RT-01: HITL floor is immutable)."
elif "sessionKey" in wf_args:
    preflight_error = "Args.sessionKey is forbidden (fail-closed P0-2: session identity comes only from runtime conversation context)."
elif wf_args.get("preReviewCommands"):
    preflight_error = (
        "Args.preReviewCommands is forbidden (fail-closed RT-05): "
        "host gate commands may only come from trusted configuration."
    )
else:
    guard_state = load_guard_state(cwd)
    if is_guard_read_only(guard_state, session_key):
        preflight_error = "Refusing to run mutating standard workflow while guard readOnly mode is active (fail-closed)."
    else:
        trust_check = resolve_effective_trusted(wf_args, guard_state)
        if not trust_check["ok"]:
            preflight_error = trust_check["error"]
        else:
            trusted = trust_check["trusted"]
            cfg = load_trusted_config(cwd, trusted=trusted)
            hitl_floor = max_hitl(cfg["hitl"], get_guard_minimum_hitl(guard_state, session_key))
            hitl_check = enforce_hitl_floor(wf_args.get("hitl"), hitl_floor)
            if not hitl_check["ok"]:
                preflight_error = hitl_check["error"]
            else:
                hitl = hitl_check["hitl"]

if preflight_error:
    phase("Stage 5: Delivery")
    log(f"[standard] Pre-flight gate failed: {preflight_error}")
    out = emit_gate_failure("standard", ticket, mission_id, None, preflight_error, fix_round=0, write_files=False)
    print(json.dumps(out, indent=2, ensure_ascii=False))
else:
    artifact_dir = get_artifact_dir(wf_args, ticket["id"], cwd=cwd)
    write_artifact_json(artifact_dir, "ticket.json", ticket)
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
    planner_slot = resolve_slot_cfg(wf_args, "planner", "ticket-flow-planner", "pro")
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

    flow_state = (
        normalize_mission_state(saved_state, mission_id, ticket=ticket, preset="standard")
        if saved_state
        else create_initial_mission_state(mission_id, ticket, preset="standard")
    )

    # Stage 0: Scout + Deterministic Affected-File Extraction & Skill Re-Match
    if "scout" not in flow_state["completedStages"] or not flow_state.get("contextRef"):
        phase("Stage 0: Scout")
        log(f"[standard] Scouting workspace for {ticket['id']}")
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
            f"Perform Stage 0 read-only reconnaissance for ticket {ticket['id']} in `{cwd}`.",
            format_ticket_block(ticket),
            "Output a structured context map covering affected files/line ranges, entry points, shared contracts, test/verify commands, and concurrency/security risks.",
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
        flow_state["nextReadyAction"] = f"Generate and validate execution plan for {ticket['id']}"
        save_mission_state(cwd, mission_id, flow_state)
    elif not skill_catalog_summary and isinstance(flow_state.get("skillCatalogSummary"), str):
        skill_catalog_summary = flow_state["skillCatalogSummary"].strip()

    # Stage 1: Planner + Catalog-Aware Deterministic Validation (1x repair on error)
    plan_mutated = False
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
        planner_session = agent(
            prompt="\n\n".join(filter(None, [
                planner_skills_block,
                f"You are creating an executable DAG plan for ticket {ticket['id']} in `{cwd}`.",
                "Enforce disjoint repo-relative writeBoundaries, worktree: true for concurrent writers, no cycles, and skill budget <= " + str(max_dynamic_skills) + ".",
            ])),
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
            log(f"[standard] Plan validation failed ({len(validation['errors'])} errors); running 1x repair pass.")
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
            plan_gate_error = "Plan failed deterministic validation after 1x repair: " + "; ".join(validation["errors"])
        else:
            flow_state["plan"] = plan
            flow_state["planRef"] = write_artifact_json(artifact_dir, "plan.json", plan)
            flow_state["pendingPlanDigest"] = validation["planDigest"]
            if plan.get("sizing") in VALID_SIZINGS:
                flow_state["sizing"] = plan["sizing"]
            _mark_stage_completed(flow_state, "plan")
            flow_state["currentStage"] = "plan_redteam" if (bool(plan.get("needPlanRedteam")) or plan.get("sizing") in enable_plan_redteam_for) else "implement"
            flow_state["nextReadyAction"] = f"Complete plan checks and approval for {ticket['id']}"
            plan_mutated = True
            save_mission_state(cwd, mission_id, flow_state)

    if plan_gate_error:
        phase("Stage 5: Delivery")
        out = emit_gate_failure(
            "standard",
            ticket,
            mission_id,
            artifact_dir,
            plan_gate_error,
            fix_round=0,
            extra_artifacts={"context": flow_state.get("contextRef")},
        )
        print(json.dumps(out, indent=2, ensure_ascii=False))
    else:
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
            raise RuntimeError("Saved plan failed fail-closed resume validation: " + "; ".join(validation["errors"]))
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

        # Optional Stage 1.5: Pre-Plan RedTeam (+ 1x Planner revision on P0)
        need_plan_rt = bool(plan.get("needPlanRedteam")) or (plan.get("sizing") in enable_plan_redteam_for)
        plan_redteam_report = None
        if need_plan_rt and "plan_redteam" not in flow_state["completedStages"]:
            phase("Stage 1.5: Plan RedTeam")
            log(f"[standard] Running Stage 1.5 Plan RedTeam on sizing={plan.get('sizing')} (mode={redteam_mode})")
            cur_rendered = _ensure_rendered_skills(plan)
            plan_rt_prompt = "\n\n".join(filter(None, [
                cur_rendered.get("redteam", ""),
                f"Perform Stage 1.5 adversarial Plan Red-Team audit for ticket {ticket['id']} in `{cwd}`.",
                format_redteam_mode_instruction(redteam_mode),
                format_ticket_block(ticket),
                f"Plan JSON (`{flow_state['planRef']}`):\n```json\n{json.dumps(plan, indent=2)}\n```",
                "Hunt architectural, concurrency, trust-boundary, rollback, and hidden shared-state flaws BEFORE code is written.",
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

            if len(rt_merged["p0"]) > 0:
                log(f"[standard] Stage 1.5 Plan RedTeam raised {len(rt_merged['p0'])} P0(s); triggering 1x Planner revision.")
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
                    plan_gate_error = "Revised plan after Stage 1.5 Plan RedTeam failed validation: " + "; ".join(
                        rev_validation["errors"]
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

            if not plan_gate_error:
                _mark_stage_completed(flow_state, "plan_redteam")
                flow_state["currentStage"] = "implement"
                flow_state["nextReadyAction"] = f"Review and approve plan (digest={plan_digest[:12]}) for {ticket['id']}"
                save_mission_state(cwd, mission_id, flow_state)

        if planner_session is not None:
            del planner_session
            planner_session = None

        if plan_gate_error:
            phase("Stage 5: Delivery")
            log(f"[standard] Plan revision gate failed: {plan_gate_error}")
            out = emit_gate_failure(
                "standard",
                ticket,
                mission_id,
                artifact_dir,
                plan_gate_error,
                fix_round=0,
                extra_artifacts={"context": flow_state.get("contextRef"), "plan": flow_state.get("planRef")},
            )
            print(json.dumps(out, indent=2, ensure_ascii=False))
        else:
            # HITL Plan Approval Gate (RT-01 / RT-03 canonical single-use token + digest-bound)
            requires_approval = hitl in ("strict", "semi-auto")
            approved = verify_and_consume_workflow_approval(
                cwd=cwd,
                mission_id=mission_id,
                plan_digest=plan_digest,
                plan_approved_arg=plan_approved_arg,
                approved_digest_arg=approved_digest_arg,
                plan_mutated=plan_mutated,
                has_new_ticket=has_new_ticket,
                resume_from_state=resume_from_state_arg,
            )

            if requires_approval and not approved:
                flow_state["awaitingPlanApproval"] = True
                flow_state["planApproved"] = False
                flow_state["pendingPlanDigest"] = plan_digest
                flow_state["currentStage"] = "implement"
                flow_state["nextReadyAction"] = (
                    f"Approve plan (digest={plan_digest[:12]}) and resume mission {mission_id}"
                )
                save_mission_state(cwd, mission_id, flow_state)
                approval_cmd = format_approval_command(cwd, mission_id, plan_digest)
                pause_payload = {
                    "status": "awaiting_plan_approval",
                    "preset": "standard",
                    "ticketId": ticket["id"],
                    "missionId": mission_id,
                    "hitl": hitl,
                    "pendingPlanDigest": plan_digest,
                    "topoLayers": topo_layers,
                    "plan": plan,
                    "planRedteam": plan_redteam_report,
                    "approvalCommand": approval_cmd,
                    "nextStep": (
                        f"Review plan and grant approval via:\n  {approval_cmd}\n"
                        f"Then resume via /ticket-flow --approve-plan --resume {mission_id} "
                        f"(binding approvedPlanDigest={plan_digest})."
                    ),
                    "artifacts": {"dir": str(artifact_dir), "context": flow_state["contextRef"], "plan": flow_state["planRef"]},
                }
                log(f"[standard] Paused for HITL ({hitl}) plan approval; pendingPlanDigest={plan_digest[:12]}...")
                print(json.dumps(pause_payload, indent=2, ensure_ascii=False))
            else:
                flow_state["awaitingPlanApproval"] = False
                if requires_approval:
                    flow_state["planApproved"] = True
                    flow_state["approvedPlanDigest"] = plan_digest
                flow_state["currentStage"] = "implement"
                flow_state["nextReadyAction"] = f"Execute Stage 2 implementation tasks for {ticket['id']}"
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
                for pt in plan["tasks"]:
                    if pt["key"] in parallel_writer_keys:
                        parallel_union_boundaries.extend(pt.get("writeBoundaries") or [])
                parallel_union_boundaries = list(dict.fromkeys(parallel_union_boundaries))

                has_explicit_integrator = any(t["agentSlot"] == "integrator" for t in plan["tasks"])

                # Hydrate saved patch_manifest and completed task outputs
                patch_manifest = []
                if isinstance(flow_state.get("patchManifest"), list) and flow_state["patchManifest"]:
                    patch_manifest = copy.deepcopy(flow_state["patchManifest"])
                elif (artifact_dir / "patch-manifest.json").is_file():
                    try:
                        loaded_pm = json.loads((artifact_dir / "patch-manifest.json").read_text(encoding="utf-8"))
                        if isinstance(loaded_pm, list):
                            patch_manifest = loaded_pm
                    except Exception:
                        patch_manifest = []

                used_parallel_branches = bool(flow_state.get("usedParallelBranches")) or len(patch_manifest) > 0
                integrator_ran_after_parallel = bool(flow_state.get("integratorRanAfterParallel"))
                task_outputs = {}
                for k, rec in (flow_state.get("taskReceipts") or {}).items():
                    if isinstance(rec, dict) and rec.get("state") == "completed":
                        task_outputs[k] = hydrate_task_output(artifact_dir, k, rec)

                primary_worker_session = None
                fix_round = int(flow_state.get("fixRound") or 0)
                last_merged = {"p0": [], "p1": [], "p2": [], "rejectedCount": 0}
                stop_reason = None
                gate_error_detail = None

                live_guard = load_guard_state(cwd)
                if is_guard_read_only(live_guard, session_key):
                    stop_reason = "gate_failed"
                    gate_error_detail = "Refusing to execute mutating Stage 2 tasks while guard readOnly mode is active (fail-closed)."

                needs_integrate = used_parallel_branches or has_explicit_integrator
                stage2_already_done = (
                    "implement" in flow_state["completedStages"]
                    and (not needs_integrate or "integrate" in flow_state["completedStages"])
                )

                if stop_reason is None and not stage2_already_done:
                    phase("Stage 2: Teamwork")
                    patches_dir = artifact_dir / "patches"
                    for layer_idx, layer_keys in enumerate(topo_layers):
                        layer_tasks = [tasks_by_key[k] for k in layer_keys]
                        layer_all_writers = [t for t in layer_tasks if t["agentSlot"] in WRITER_SLOTS]
                        if len(layer_all_writers) > 1:
                            used_parallel_branches = True
                            flow_state["usedParallelBranches"] = True

                        pending_tasks = [
                            t for t in layer_tasks
                            if (flow_state["taskReceipts"].get(t["key"]) or {}).get("state") != "completed"
                        ]
                        if not pending_tasks:
                            log(f"[standard] Layer {layer_idx}: all tasks already completed ({layer_keys}); skipping.")
                            continue

                        pending_writers = [t for t in pending_tasks if t["agentSlot"] in WRITER_SLOTS]

                        if len(pending_writers) > 1:
                            used_parallel_branches = True
                            flow_state["usedParallelBranches"] = True
                            base_commit = get_git_head(cwd)
                            patches_dir.mkdir(parents=True, exist_ok=True)
                            log(
                                f"[standard] Layer {layer_idx}: launching {len(pending_writers)} isolated branch writer(s) "
                                f"and {len(pending_tasks) - len(pending_writers)} read-only task(s): {[t['key'] for t in pending_tasks]}"
                            )

                            def _make_mixed_layer_agent(t):
                                slot = slot_map[t["agentSlot"]]
                                is_writer = t["agentSlot"] in WRITER_SLOTS
                                task_skills_block = cur_rendered.get(f"task:{t['key']}", "")
                                if is_writer:
                                    expected_patch_path = str(patches_dir / f"{t['key']}.patch")
                                    t_prompt = "\n\n".join(filter(None, [
                                        task_skills_block,
                                        f"Execute task `{t['key']}` ({t['title']}) for ticket {ticket['id']} in isolated branch workspace.",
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
                                        "`changedFiles` to all modified/created repo-relative paths, and `branchStatus` to `'patched'`, `'no_changes'`, or `'failed'`.",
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
                                    f"Execute read-only {t['agentSlot']} task `{t['key']}` ({t['title']}) for ticket {ticket['id']} in `{cwd}`.",
                                    format_ticket_block(ticket),
                                    f"Read hints: {json.dumps(t['readHints'])}",
                                    f"Verify commands: {json.dumps(t['verifyCommands'])}",
                                    "Do NOT modify repository files. Return structured summary in finish JSON.",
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
                            for t, res in zip(pending_tasks, results):
                                task_outputs[t["key"]] = res
                                write_artifact_json(artifact_dir, f"task-{t['key']}.json", res)
                                w_err = check_worker_result_failure(t["key"], res)
                                if w_err:
                                    worker_failures[t["key"]] = w_err
                                if t["agentSlot"] in WRITER_SLOTS:
                                    expected_patch = str(patches_dir / f"{t['key']}.patch")
                                    reported_patch = str((res or {}).get("patchPath") or "").strip() if isinstance(res, dict) else ""
                                    branch_patch_entries.append({
                                        "taskKey": t["key"],
                                        "layerIndex": layer_idx,
                                        "patchPath": reported_patch or expected_patch,
                                        "expectedPatchPath": expected_patch,
                                        "patchesDir": str(patches_dir),
                                        "baseCommit": str((res or {}).get("baseCommit") or base_commit) if isinstance(res, dict) else base_commit,
                                        "writeBoundaries": list(t.get("writeBoundaries") or []),
                                        "changedFiles": list((res or {}).get("changedFiles") or []) if isinstance(res, dict) else [],
                                        "branchStatus": str((res or {}).get("branchStatus") or "") if isinstance(res, dict) else "failed",
                                    })

                            if worker_failures:
                                for t in pending_tasks:
                                    if t["key"] in worker_failures:
                                        flow_state["taskReceipts"][t["key"]] = {
                                            "state": "failed",
                                            "agentSlot": t["agentSlot"],
                                            "changedFiles": list((task_outputs.get(t["key"]) or {}).get("changedFiles") or []) if isinstance(task_outputs.get(t["key"]), dict) else [],
                                            "error": worker_failures[t["key"]],
                                        }
                                save_mission_state(cwd, mission_id, flow_state)
                                stop_reason = "gate_failed"
                                gate_error_detail = "; ".join(worker_failures.values())
                                log(f"[standard] Parallel layer {layer_idx} worker failed/escalated (fail-closed): {gate_error_detail}")
                                break

                            patch_res = apply_branch_patches(cwd, branch_patch_entries, patches_dir=patches_dir)
                            patch_manifest.extend(patch_res["manifest"])
                            flow_state["patchManifest"] = patch_manifest
                            integrator_ran_after_parallel = False
                            flow_state["integratorRanAfterParallel"] = False
                            write_artifact_json(artifact_dir, "patch-manifest.json", patch_manifest)
                            manifest_by_key = {m["taskKey"]: m for m in patch_res["manifest"]}
                            for t in pending_tasks:
                                m_rec = manifest_by_key.get(t["key"])
                                failed_patch = bool(m_rec and m_rec.get("applyStatus") in ("failed", "error", "boundary_violation"))
                                flow_state["taskReceipts"][t["key"]] = {
                                    "state": "failed" if failed_patch else "completed",
                                    "agentSlot": t["agentSlot"],
                                    "changedFiles": list((task_outputs.get(t["key"]) or {}).get("changedFiles") or []),
                                }
                            save_mission_state(cwd, mission_id, flow_state)
                            if not patch_res["ok"]:
                                stop_reason = "gate_failed"
                                gate_error_detail = "; ".join(patch_res["errors"])
                                log(f"[standard] Branch patch delivery failed (fail-closed): {gate_error_detail}")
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
                                if t["agentSlot"] == "integrator" and patch_manifest:
                                    extra_integ = (
                                        "Parallel Branch Patch Manifest (verify all applied patches in main workspace `cwd`; "
                                        "for any entry with `applyStatus == 'conflict'`, inspect its exact `patchPath` and `conflictDetail` "
                                        "to resolve cleanly or escalate; verify ZERO git conflict markers `<<<<<<<`, `=======`, `>>>>>>>` remain; "
                                        "run integration verification and confirm all changes are present in `cwd`):\n"
                                        f"```json\n{json.dumps(patch_manifest, indent=2)}\n```"
                                    )
                                t_prompt = "\n\n".join(filter(None, [
                                    task_skills_block,
                                    f"Execute task `{t['key']}` ({t['title']}) for ticket {ticket['id']} in `{cwd}`.",
                                    format_ticket_block(ticket),
                                    f"Write boundaries (STRICT): {json.dumps(t['writeBoundaries'])}" if is_writer else "Read-only task: do NOT edit repository files.",
                                    f"Read hints: {json.dumps(t['readHints'])}",
                                    f"Verify commands: {json.dumps(t['verifyCommands'])}",
                                    f"Upstream task results:\n{prior_summary}" if t.get("dependsOn") else "",
                                    extra_integ,
                                ]))
                                if is_writer:
                                    # Serial writers & integrators ALWAYS run on workspace="inherit" with pre/post boundary snapshot
                                    before_snap = snapshot_workspace_files(cwd)
                                    sess = agent(
                                        prompt=f"You own task `{t['key']}` for ticket {ticket['id']} in `{cwd}`. Obey writeBoundaries strictly.",
                                        schema=WORKER_RESULT_SCHEMA,
                                        role=f"{t['agentSlot'].title()}:{t['key']}",
                                        type_name=slot["agent"],
                                        workspace="inherit",
                                        model=slot["model"],
                                    )
                                    res = await sess(t_prompt, WORKER_RESULT_SCHEMA)
                                    task_outputs[t["key"]] = res
                                    write_artifact_json(artifact_dir, f"task-{t['key']}.json", res)

                                    w_err = check_worker_result_failure(t["key"], res)
                                    if w_err:
                                        flow_state["taskReceipts"][t["key"]] = {
                                            "state": "failed",
                                            "agentSlot": t["agentSlot"],
                                            "changedFiles": list(res.get("changedFiles") or []) if isinstance(res, dict) else [],
                                            "error": w_err,
                                        }
                                        save_mission_state(cwd, mission_id, flow_state)
                                        del sess
                                        stop_reason = "gate_failed"
                                        gate_error_detail = w_err
                                        log(f"[standard] Serial task '{t['key']}' failed/escalated (fail-closed): {w_err}")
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
                                            "changedFiles": bnd_res["changedFiles"],
                                            "error": bnd_err,
                                        }
                                        save_mission_state(cwd, mission_id, flow_state)
                                        del sess
                                        stop_reason = "gate_failed"
                                        gate_error_detail = bnd_err
                                        log(f"[standard] {bnd_err}")
                                        break

                                    if t["agentSlot"] == "integrator" and patch_manifest:
                                        cm_scan = scan_workspace_conflict_markers(cwd)
                                        if not cm_scan["ok"] or cm_scan["files"]:
                                            cm_err = (
                                                cm_scan["error"]
                                                if not cm_scan["ok"]
                                                else (
                                                    f"Integrator task '{t['key']}' left unresolved Git conflict markers or unmerged paths: "
                                                    + ", ".join(cm_scan["files"])
                                                )
                                            )
                                            flow_state["taskReceipts"][t["key"]] = {
                                                "state": "failed",
                                                "agentSlot": t["agentSlot"],
                                                "changedFiles": list(res.get("changedFiles") or []),
                                                "error": cm_err,
                                            }
                                            save_mission_state(cwd, mission_id, flow_state)
                                            del sess
                                            stop_reason = "gate_failed"
                                            gate_error_detail = cm_err
                                            log(f"[standard] {cm_err}")
                                            break

                                    flow_state["taskReceipts"][t["key"]] = {
                                        "state": "completed",
                                        "agentSlot": t["agentSlot"],
                                        "changedFiles": list((res or {}).get("changedFiles") or []),
                                    }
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
                                    w_err = check_worker_result_failure(t["key"], res)
                                    if w_err:
                                        flow_state["taskReceipts"][t["key"]] = {
                                            "state": "failed",
                                            "agentSlot": t["agentSlot"],
                                            "changedFiles": list(res.get("changedFiles") or []) if isinstance(res, dict) else [],
                                            "error": w_err,
                                        }
                                        save_mission_state(cwd, mission_id, flow_state)
                                        stop_reason = "gate_failed"
                                        gate_error_detail = w_err
                                        log(f"[standard] Read-only task '{t['key']}' failed/escalated (fail-closed): {w_err}")
                                        break
                                    flow_state["taskReceipts"][t["key"]] = {
                                        "state": "completed",
                                        "agentSlot": t["agentSlot"],
                                        "changedFiles": list((res or {}).get("changedFiles") or []),
                                    }
                                    save_mission_state(cwd, mission_id, flow_state)
                            if stop_reason is not None:
                                break

                if stop_reason is None and not stage2_already_done and used_parallel_branches and not integrator_ran_after_parallel:
                    phase("Stage 2b: Auto Integration")
                    integ_skills_block = cur_rendered.get("auto-integrator", "")
                    auto_before_snap = snapshot_workspace_files(cwd)
                    integ_sess = agent(
                        prompt=f"Integrate completed parallel task outputs cleanly in `{cwd}` and run full verification.",
                        schema=WORKER_RESULT_SCHEMA,
                        role=f"Integrator ({ticket['id']})",
                        type_name=integrator_slot["agent"],
                        workspace="inherit",
                        model=integrator_slot["model"],
                    )
                    integ_res = await integ_sess(
                        "\n\n".join(filter(None, [
                            integ_skills_block,
                            f"Integrate parallel branch changes for ticket {ticket['id']} in `{cwd}`.",
                            f"Write boundaries (STRICT): {json.dumps(parallel_union_boundaries)}",
                            "Verify every applied patch in main workspace `cwd`, resolve or escalate any listed conflicts using their exact `patchPath` files, "
                            "verify ZERO conflict markers (`<<<<<<<`, `=======`, `>>>>>>>`) exist anywhere in the repo, run integration verification, and confirm all changes are present in `cwd`.",
                            f"Patch manifest:\n```json\n{json.dumps(patch_manifest, indent=2)}\n```",
                            f"Task receipts:\n```json\n{json.dumps(task_outputs, indent=2)}\n```",
                        ])),
                        WORKER_RESULT_SCHEMA,
                    )
                    task_outputs["auto-integrator"] = integ_res
                    write_artifact_json(artifact_dir, "task-auto-integrator.json", integ_res)
                    i_err = check_worker_result_failure("auto-integrator", integ_res)
                    if i_err:
                        flow_state["taskReceipts"]["auto-integrator"] = {
                            "state": "failed",
                            "agentSlot": "integrator",
                            "changedFiles": list(integ_res.get("changedFiles") or []) if isinstance(integ_res, dict) else [],
                            "error": i_err,
                        }
                        save_mission_state(cwd, mission_id, flow_state)
                        del integ_sess
                        stop_reason = "gate_failed"
                        gate_error_detail = i_err
                        log(f"[standard] Auto-integrator failed/escalated (fail-closed): {i_err}")
                    else:
                        auto_bnd_res = verify_serial_write_boundaries(
                            cwd,
                            auto_before_snap,
                            parallel_union_boundaries,
                            integ_res.get("changedFiles") if isinstance(integ_res, dict) else None,
                        )
                        if not auto_bnd_res["ok"]:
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
                                "changedFiles": auto_bnd_res["changedFiles"],
                                "error": bnd_err,
                            }
                            save_mission_state(cwd, mission_id, flow_state)
                            del integ_sess
                            stop_reason = "gate_failed"
                            gate_error_detail = bnd_err
                            log(f"[standard] {bnd_err}")
                        else:
                            cm_scan = scan_workspace_conflict_markers(cwd)
                            if not cm_scan["ok"] or cm_scan["files"]:
                                cm_err = (
                                    cm_scan["error"]
                                    if not cm_scan["ok"]
                                    else (
                                        "Auto-integrator left unresolved Git conflict markers or unmerged paths: "
                                        + ", ".join(cm_scan["files"])
                                    )
                                )
                                flow_state["taskReceipts"]["auto-integrator"] = {
                                    "state": "failed",
                                    "agentSlot": "integrator",
                                    "changedFiles": list((integ_res or {}).get("changedFiles") or []),
                                    "error": cm_err,
                                }
                                save_mission_state(cwd, mission_id, flow_state)
                                del integ_sess
                                stop_reason = "gate_failed"
                                gate_error_detail = cm_err
                                log(f"[standard] {cm_err}")
                            else:
                                flow_state["taskReceipts"]["auto-integrator"] = {
                                    "state": "completed",
                                    "agentSlot": "integrator",
                                    "changedFiles": list((integ_res or {}).get("changedFiles") or []),
                                }
                                integrator_ran_after_parallel = True
                                flow_state["integratorRanAfterParallel"] = True
                                save_mission_state(cwd, mission_id, flow_state)
                                if primary_worker_session is not None:
                                    del primary_worker_session
                                primary_worker_session = integ_sess

                # Fail-closed guard: ensure no unresolved patch conflicts or conflict markers slipped past Stage 2
                if stop_reason is None:
                    has_unresolved_conflicts = any(m.get("applyStatus") == "conflict" for m in patch_manifest)
                    if has_unresolved_conflicts and not integrator_ran_after_parallel:
                        stop_reason = "gate_failed"
                        gate_error_detail = "Unresolved branch patch conflicts remain with no completed integrator after parallel layer (fail-closed)."
                    else:
                        cm_scan = scan_workspace_conflict_markers(cwd)
                        if not cm_scan["ok"]:
                            stop_reason = "gate_failed"
                            gate_error_detail = cm_scan["error"]
                        elif cm_scan["files"]:
                            stop_reason = "gate_failed"
                            gate_error_detail = "Workspace contains unresolved Git conflict markers or unmerged paths: " + ", ".join(cm_scan["files"])

                if stop_reason is None and not stage2_already_done:
                    _mark_stage_completed(flow_state, "implement")
                    if used_parallel_branches or has_explicit_integrator:
                        _mark_stage_completed(flow_state, "integrate")
                    flow_state["currentStage"] = "gate"
                    flow_state["nextReadyAction"] = f"Run Stage 3 verification gates and dual review for {ticket['id']}"
                    save_mission_state(cwd, mission_id, flow_state)

                if stop_reason is None and primary_worker_session is None:
                    primary_worker_session = agent(
                        prompt="\n\n".join(filter(None, [
                            cur_rendered.get("worker-fallback", ""),
                            f"You are the Stage 4 remediation worker for ticket {ticket['id']} in `{cwd}`.",
                        ])),
                        schema=WORKER_RESULT_SCHEMA,
                        role=f"FixWorker ({ticket['id']})",
                        type_name=worker_slot["agent"],
                        workspace="inherit",
                        model=worker_slot["model"],
                    )

                # Stage 3 + Stage 4 Bounded Review & Fix Loop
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
                    if not gate_res["ok"]:
                        gate_error_detail = str(gate_res.get("error") or gate_res.get("failedCommand") or "Host gate failed")
                        log(f"[standard] Host gate failed: {gate_error_detail}")
                        if fix_round >= max_fix_rounds or not trusted or live_read_only:
                            stop_reason = "gate_failed"
                            break
                        fix_round += 1
                        flow_state["fixRound"] = fix_round
                        flow_state["currentStage"] = "fix"
                        save_mission_state(cwd, mission_id, flow_state)
                        phase(f"Stage 4: Gate Remediation (round {fix_round}/{max_fix_rounds})")
                        fix_res = await primary_worker_session(
                            f"Pre-review host gate failed:\n{json.dumps(gate_res, indent=2)}\nFix root cause and re-verify.",
                            WORKER_RESULT_SCHEMA,
                        )
                        fix_err = check_worker_result_failure(f"gate-fix-r{fix_round}", fix_res)
                        if fix_err:
                            stop_reason = "gate_failed"
                            gate_error_detail = fix_err
                            log(f"[standard] Gate remediation failed/escalated (fail-closed): {fix_err}")
                            break
                        continue

                    diff_ref = capture_workspace_diff(cwd, artifact_dir, f"change-round-{fix_round}.diff")

                    phase(f"Stage 3b: Parallel Fresh Reviewer + RedTeam (round {fix_round})")
                    rev_prompt = "\n\n".join(filter(None, [
                        reviewer_skills_block,
                        f"Fresh-context evidence-driven code review for ticket {ticket['id']} in `{cwd}`.",
                        format_ticket_block(ticket),
                        f"Plan (`{flow_state['planRef']}`) and diff (`{diff_ref}`). Inspect diff + surrounding code.",
                        "Emit strict JSON matching schemas/finding.schema.json with source='reviewer'.",
                    ]))
                    rt_prompt = "\n\n".join(filter(None, [
                        redteam_skills_block,
                        f"Fresh-context adversarial red-team challenge for ticket {ticket['id']} in `{cwd}`.",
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
                        f"[standard] Dual review round {fix_round}: "
                        f"P0={len(last_merged['p0'])}, P1={len(last_merged['p1'])}, P2={len(last_merged['p2'])}, "
                        f"filtered={last_merged['rejectedCount']}"
                    )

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

                    phase(f"Stage 4: Bounded Fix Round {fix_round}/{max_fix_rounds}")
                    fix_brief = format_fix_brief(last_merged, fix_round, max_fix_rounds)
                    write_artifact_text(artifact_dir, f"fix-brief-{fix_round}.md", fix_brief)
                    fix_res = await primary_worker_session(
                        f"Address every blocking P0 finding surgically and re-run verification:\n\n{fix_brief}",
                        WORKER_RESULT_SCHEMA,
                    )
                    fix_err = check_worker_result_failure(f"fix-round-{fix_round}", fix_res)
                    if fix_err:
                        stop_reason = "gate_failed"
                        gate_error_detail = fix_err
                        log(f"[standard] Review fix round {fix_round} failed/escalated (fail-closed): {fix_err}")
                        break

                if primary_worker_session is not None:
                    del primary_worker_session

                phase("Stage 5: Delivery")
                if stop_reason:
                    flow_state["currentStage"] = "blocked"
                    flow_state["openFindingIds"] = [str(f["id"]) for f in last_merged["p0"] + last_merged["p1"] if f.get("id")]
                    flow_state["nextReadyAction"] = f"Human decision required ({stop_reason}) for ticket {ticket['id']}"
                    save_mission_state(cwd, mission_id, flow_state)
                    memo = build_residual_risk_memo(
                        ticket,
                        mission_id,
                        stop_reason,
                        fix_round,
                        last_merged["p0"],
                        last_merged["p1"],
                        error_detail=gate_error_detail if stop_reason == "gate_failed" else None,
                    )
                    memo_ref = write_artifact_json(artifact_dir, "residual-risk-memo.json", memo)
                    out = {
                        "status": "residual_risk",
                        "preset": "standard",
                        "ticketId": ticket["id"],
                        "missionId": mission_id,
                        "stopReason": stop_reason,
                        "fixRoundsExecuted": fix_round,
                        "residualRiskMemo": memo,
                        "artifacts": {
                            "dir": str(artifact_dir),
                            "context": flow_state["contextRef"],
                            "plan": flow_state["planRef"],
                            "residualRiskMemo": memo_ref,
                        },
                    }
                    if gate_error_detail and stop_reason == "gate_failed":
                        out["error"] = gate_error_detail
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
                        "preset": "standard",
                        "ticketId": ticket["id"],
                        "missionId": mission_id,
                        "sizing": plan.get("sizing"),
                        "fixRoundsExecuted": fix_round,
                        "taskOutputs": task_outputs,
                        "patchManifest": patch_manifest,
                        "remainingNotes": {"p1": len(last_merged["p1"]), "p2": len(last_merged["p2"])},
                        "artifacts": {"dir": str(artifact_dir), "context": flow_state["contextRef"], "plan": flow_state["planRef"]},
                    }

                print(json.dumps(out, indent=2, ensure_ascii=False))
