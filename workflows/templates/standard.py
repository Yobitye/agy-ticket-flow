# agy-ticket-flow M-tier flagship workflow (Antigravity run_workflow).
# Thin declarative preset delegating to the shared DAG orchestration engine (workflows/_dag_engine.py).
# Flow: Pre-flight Trust/HITL/Guard Gate -> Stage 0 Scout + Dynamic Skill Re-Match
# -> Stage 1 Planner (+ catalog-aware sync DAG/boundary validation & 1x repair)
# -> Optional Stage 1.5 Pre-Plan RedTeam (+ 1x Planner revision on P0)
# -> HITL Plan Approval Gate (canonical CLI digest token or optional semi-auto force_ask)
# -> Stage 2 Topo-layered Execution (incremental resume, parallel branch Workers + patch delivery,
#    serial write-boundary enforcement, escalation/conflict-marker closure + Integrator)
# -> Stage 3a Host Gates -> Stage 3b Parallel Fresh Reviewer + RedTeam
# -> Stage 4 Evidence Filter/Dedup + Bounded Fix Loop (with write-boundary & conflict-marker audit)
# -> Stage 5 Delivery / ResidualRisk.

try:
    _raw_args = args
except NameError:
    _raw_args = {}

await run_dag_workflow(
    _raw_args,
    preset="standard",
    default_ticket_id="T-STD",
    immutable_min_hitl=None,
    force_plan_redteam=False,
    enable_arbiter=False,
)
