# agy-ticket-flow L-tier high-rigor strict workflow (Antigravity run_workflow).
# Thin declarative preset delegating to the shared DAG orchestration engine (workflows/_dag_engine.py).
# Flow: Pre-flight Trust/HITL('strict')/Guard Gate -> Stage 0 Scout + Dynamic Skill Re-Match
# -> Stage 1 Planner (+ catalog-aware sync DAG/boundary validation & 1x repair)
# -> Mandatory Stage 1.5 Pre-Plan RedTeam (+ 1x Planner revision on P0)
# -> Strict HITL Plan Approval Gate (always offline CLI digest-bound token)
# -> Stage 2 Independent Parallel Branch Lanes + Patch Delivery + Serial Write-Boundary Checks
#    + Incremental Resume + Escalation/Conflict-Marker Closure + Integrator
# -> Stage 3a Host Gates -> Stage 3b Parallel Fresh Reviewer + RedTeam
# -> Stage 4a Bounded 1-Round Two-Sided P0 Arbiter + Stage 4b Bounded Fix Loop
#    (with write-boundary & conflict-marker audit) -> Stage 5 Delivery / ResidualRisk.

try:
    _raw_args = args
except NameError:
    _raw_args = {}

await run_dag_workflow(
    _raw_args,
    preset="strict",
    default_ticket_id="T-STRICT",
    immutable_min_hitl="strict",
    force_plan_redteam=True,
    enable_arbiter=True,
)
