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
if raw_mission_id is not None:
    mission_id = validate_mission_id(raw_mission_id)
    if plan_approved_arg or resume_from_state_arg is not False:
        saved_state = load_mission_state(cwd, mission_id)
    if saved_state and isinstance(saved_state.get("ticket"), dict) and (raw_ticket_arg is None or plan_approved_arg):
        ticket = normalize_ticket(saved_state["ticket"], default_id="T-FAST")
    else:
        ticket = normalize_ticket(raw_ticket_arg, default_id="T-FAST")
else:
    ticket = normalize_ticket(raw_ticket_arg, default_id="T-FAST")
    mission_id = sanitize_default_mission_id(ticket["id"], fallback="T-FAST")
    if plan_approved_arg or resume_from_state_arg is not False:
        cand_state = load_mission_state(cwd, mission_id)
        if cand_state:
            # Avoid reusing an unrelated completed/different default T-FAST mission on fresh inline invocations
            same_goal = isinstance(cand_state.get("ticket"), dict) and cand_state["ticket"].get("goal") == ticket["goal"]
            already_delivered = "deliver" in (cand_state.get("completedStages") or [])
            if plan_approved_arg or raw_ticket_arg is None or (same_goal and not already_delivered):
                saved_state = cand_state
    if saved_state and isinstance(saved_state.get("ticket"), dict) and (raw_ticket_arg is None or plan_approved_arg):
        ticket = normalize_ticket(saved_state["ticket"], default_id="T-FAST")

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
        preflight_error = "Refusing to run mutating fast workflow while guard readOnly mode is active (fail-closed)."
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
    log(f"[fast] Pre-flight gate failed: {preflight_error}")
    result = emit_gate_failure("fast", ticket, mission_id, None, preflight_error, fix_round=0, write_files=False)
    print(json.dumps(result, indent=2, ensure_ascii=False))
else:
    artifact_dir = get_artifact_dir(wf_args, ticket["id"], cwd=cwd)
    write_artifact_json(artifact_dir, "ticket.json", ticket)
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

    flow_state = (
        normalize_mission_state(saved_state, mission_id, ticket=ticket, preset="fast")
        if saved_state
        else create_initial_mission_state(mission_id, ticket, preset="fast")
    )
    flow_state["preset"] = "fast"
    flow_state["sizing"] = "S"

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
    scope_mutated = False
    if (
        "scout" not in flow_state["completedStages"]
        or not flow_state.get("contextRef")
        or not isinstance(flow_state.get("fastScope"), dict)
    ):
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
            format_ticket_block(ticket),
            "Return a concise Markdown context map: affected files/line ranges, shared contracts, verify commands, and key risks.",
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
        affected_files = list(dict.fromkeys(arg_files + discovered_files))

        skill_match = match_skills_for_workspace(
            cwd,
            trusted=trusted,
            affected_files=affected_files,
            risk_hints=ticket.get("riskHints") or [],
            roles=["worker", "reviewer"],
            max_per_role=max_dynamic_skills,
        )
        matched_skills_by_role = _collect_fast_matched_skills(skill_match)

        fast_scope = {
            "preset": "fast",
            "ticketId": ticket["id"],
            "goal": ticket["goal"],
            "acceptanceCriteria": list(ticket.get("acceptanceCriteria") or []),
            "affectedFiles": affected_files,
            "contextSha256": hashlib.sha256(str(context_md).encode("utf-8")).hexdigest(),
        }
        scope_digest = compute_plan_digest(fast_scope)

        flow_state["contextRef"] = context_ref
        flow_state["contextSummary"] = str(context_md)[:8000]
        flow_state["affectedFiles"] = affected_files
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
        context_ref = str(flow_state.get("contextRef") or "")
        if context_ref and os.path.isfile(context_ref):
            try:
                context_md = Path(context_ref).read_text(encoding="utf-8")
            except OSError:
                context_md = str(flow_state.get("contextSummary") or "")
        else:
            context_md = str(flow_state.get("contextSummary") or "")
        affected_files = list(flow_state.get("affectedFiles") or [])
        fast_scope = flow_state["fastScope"]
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
    requires_approval = hitl in ("semi-auto", "strict")
    approved = verify_and_consume_workflow_approval(
        cwd=cwd,
        mission_id=mission_id,
        plan_digest=scope_digest,
        plan_approved_arg=plan_approved_arg,
        approved_digest_arg=approved_digest_arg,
        plan_mutated=scope_mutated,
        has_new_ticket=has_new_ticket,
        resume_from_state=resume_from_state_arg,
    )

    if requires_approval and not approved:
        flow_state["awaitingPlanApproval"] = True
        flow_state["planApproved"] = False
        flow_state["pendingPlanDigest"] = scope_digest
        flow_state["currentStage"] = "implement"
        flow_state["nextReadyAction"] = f"Approve fast scope (digest={scope_digest[:12]}) and resume mission {mission_id}"
        save_mission_state(cwd, mission_id, flow_state)
        approval_cmd = format_approval_command(cwd, mission_id, scope_digest)
        pause_payload = {
            "status": "awaiting_plan_approval",
            "preset": "fast",
            "ticketId": ticket["id"],
            "missionId": mission_id,
            "hitl": hitl,
            "pendingPlanDigest": scope_digest,
            "scope": fast_scope,
            "approvalCommand": approval_cmd,
            "nextStep": (
                f"Review fast scope and grant approval via:\n  {approval_cmd}\n"
                f"Then resume via /ticket-flow --preset fast --approve-plan --resume {mission_id} "
                f"(binding approvedPlanDigest={scope_digest})."
            ),
            "artifacts": {"dir": str(artifact_dir), "context": context_ref},
        }
        log(f"[fast] Paused for HITL ({hitl}) scope approval; pendingPlanDigest={scope_digest[:12]}...")
        print(json.dumps(pause_payload, indent=2, ensure_ascii=False))
    else:
        flow_state["awaitingPlanApproval"] = False
        if requires_approval:
            flow_state["planApproved"] = True
            flow_state["approvedPlanDigest"] = scope_digest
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
        last_merged = {"p0": [], "p1": [], "p2": [], "rejectedCount": 0}
        last_gate = {"ok": True, "skipped": True, "results": []}
        stop_reason = None
        gate_error_detail = None
        worker_result = {}
        worker_session = None

        live_guard = load_guard_state(cwd)
        if is_guard_read_only(live_guard, session_key):
            stop_reason = "gate_failed"
            gate_error_detail = "Refusing to execute mutating Stage 2 worker while guard readOnly mode is active (fail-closed)."

        fast_worker_receipt = (flow_state.get("taskReceipts") or {}).get("fast-worker")
        stage2_already_done = (
            "implement" in flow_state["completedStages"]
            or (isinstance(fast_worker_receipt, dict) and fast_worker_receipt.get("state") == "completed")
        )

        if stop_reason is None and stage2_already_done:
            worker_result = hydrate_task_output(artifact_dir, "fast-worker", fast_worker_receipt)
            log(f"[fast] Stage 2 already completed for {ticket['id']}; skipping worker re-execution.")
        elif stop_reason is None:
            # Stage 2: Single Worker (kept stateful via called agent for Stage 4 fix rounds)
            phase("Stage 2: Implement")
            worker_session = agent(
                prompt="\n\n".join(filter(None, [
                    worker_skills_block,
                    f"You are implementing S-tier ticket {ticket['id']} in `{cwd}`.",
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
                format_ticket_block(ticket),
                f"Scout context artifact: `{context_ref}`\n\n{context_md[:6000]}",
                "Implement the requested change minimally, add/update focused tests, and verify with project test commands.",
            ]))
            worker_result = await worker_session(impl_prompt, WORKER_RESULT_SCHEMA)
            write_artifact_json(artifact_dir, "task-fast-worker.json", worker_result)
            worker_err = check_worker_result_failure("fast-worker", worker_result)
            if worker_err:
                flow_state["taskReceipts"]["fast-worker"] = {
                    "state": "failed",
                    "agentSlot": "worker",
                    "changedFiles": list(worker_result.get("changedFiles") or []) if isinstance(worker_result, dict) else [],
                    "error": worker_err,
                }
                save_mission_state(cwd, mission_id, flow_state)
                stop_reason = "gate_failed"
                gate_error_detail = worker_err
                log(f"[fast] Worker failed/escalated (fail-closed): {worker_err}")
            else:
                cm_scan = scan_workspace_conflict_markers(cwd)
                if not cm_scan["ok"] or cm_scan["files"]:
                    cm_err = (
                        cm_scan["error"]
                        if not cm_scan["ok"]
                        else "Workspace contains unresolved Git conflict markers or unmerged paths: " + ", ".join(cm_scan["files"])
                    )
                    flow_state["taskReceipts"]["fast-worker"] = {
                        "state": "failed",
                        "agentSlot": "worker",
                        "changedFiles": list(worker_result.get("changedFiles") or []),
                        "error": cm_err,
                    }
                    save_mission_state(cwd, mission_id, flow_state)
                    stop_reason = "gate_failed"
                    gate_error_detail = cm_err
                    log(f"[fast] Conflict-marker check failed (fail-closed): {cm_err}")
                else:
                    flow_state["taskReceipts"]["fast-worker"] = {
                        "state": "completed",
                        "agentSlot": "worker",
                        "changedFiles": list(worker_result.get("changedFiles") or []),
                    }
                    _mark_stage_completed(flow_state, "implement")
                    flow_state["currentStage"] = "gate"
                    flow_state["nextReadyAction"] = f"Run Stage 3 verification gates and review for {ticket['id']}"
                    save_mission_state(cwd, mission_id, flow_state)
                    log(f"[fast] Worker changed {len(worker_result.get('changedFiles', []))} file(s).")

        if stop_reason is None and worker_session is None:
            worker_session = agent(
                prompt="\n\n".join(filter(None, [
                    worker_skills_block,
                    f"You are the Stage 4 remediation worker for S-tier ticket {ticket['id']} in `{cwd}`.",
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
                worker_result = await worker_session(
                    f"Deterministic pre-review gate failed:\n{json.dumps(last_gate, indent=2)}\nFix the root cause and re-verify.",
                    WORKER_RESULT_SCHEMA,
                )
                fix_err = check_worker_result_failure(f"fast-gate-fix-r{fix_round}", worker_result)
                if fix_err:
                    stop_reason = "gate_failed"
                    gate_error_detail = fix_err
                    log(f"[fast] Gate fix failed/escalated (fail-closed): {fix_err}")
                    break
                continue

            diff_ref = capture_workspace_diff(cwd, artifact_dir, f"change-round-{fix_round}.diff")

            phase(f"Stage 3b: Fresh Reviewer (round {fix_round})")
            review_prompt = "\n\n".join(filter(None, [
                reviewer_skills_block,
                f"Perform fresh-context evidence-driven code review for ticket {ticket['id']} in `{cwd}`.",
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
            log(f"[fast] Review round {fix_round}: P0={len(last_merged['p0'])}, P1={len(last_merged['p1'])}, P2={len(last_merged['p2'])}")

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
            worker_result = await worker_session(
                f"Address all blocking P0 findings below surgically and re-run verification:\n\n{fix_brief}",
                WORKER_RESULT_SCHEMA,
            )
            fix_err = check_worker_result_failure(f"fast-fix-r{fix_round}", worker_result)
            if fix_err:
                stop_reason = "gate_failed"
                gate_error_detail = fix_err
                log(f"[fast] Review fix failed/escalated (fail-closed): {fix_err}")
                break

        if worker_session is not None:
            del worker_session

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
            result = {
                "status": "residual_risk",
                "preset": "fast",
                "ticketId": ticket["id"],
                "missionId": mission_id,
                "stopReason": stop_reason,
                "fixRoundsExecuted": fix_round,
                "residualRiskMemo": memo,
                "artifacts": {"dir": str(artifact_dir), "context": context_ref, "residualRiskMemo": memo_ref},
            }
            if gate_error_detail and stop_reason == "gate_failed":
                result["error"] = gate_error_detail
        else:
            _mark_stage_completed(flow_state, "gate")
            _mark_stage_completed(flow_state, "review_redteam")
            _mark_stage_completed(flow_state, "deliver")
            flow_state["currentStage"] = "deliver"
            flow_state["openFindingIds"] = []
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
                "remainingNotes": {"p1": len(last_merged["p1"]), "p2": len(last_merged["p2"])},
                "artifacts": {"dir": str(artifact_dir), "context": context_ref},
            }

        print(json.dumps(result, indent=2, ensure_ascii=False))
