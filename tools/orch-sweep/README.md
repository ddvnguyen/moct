# orch-sweep

Deterministic board sweep for the Multica Orchestrator tick: one pass over the
live board (issues, runs, wakeups, PRs, quota ledger, committee seats, queues).

- `orch-sweep` — the script (canonical source, M-927). Run with no flags for
  the full tick JSON; `--stuck-list` prints only the compact M-268 committee
  slice `{at, tool, mode, hash, triggers, items}`.
- `orch-sweep.test.sh` — seeded verification for the stuck-list mode
  (M-268 acceptance: fires once on a seeded case, silent on the same hash;
  M-704: stale-parked cards excluded) + `main()` contract (prints JSON).
- `test_orch_sweep_m927.py` — M-927 regression tests (25 cases): live Role
  resolution, parked_owner_waits superseding, incomplete_turns persistence,
  control_plane_errors diagnostics. Run: `python3 test_orch_sweep_m927.py`.
- `orch-sweep.json` — sweep config (escalation targets = live Lead Role
  `71e495e4`; never point at archived `2bd96ccd`).

## M-927: live Roles, parked waits, incomplete turns, self-diagnostics

- **Live Role resolution:** `resolve_live_roles()` queries
  `multica agent list` (`subtype == role`, `archived_at is None`) for
  Lead/Engineer/Architect. `LEAD_POOL` / `ARCHITECT_POOL` / `REVIEWERS_ORDER`
  / `ENGINEERS_ORDER` are legacy fallbacks filtered by `is_live_agent()`;
  `live_lead_pool()` / `live_engineer_pool()` / `live_reviewer_pool()` are the
  runtime pools. `pick_escalation_agent` returns the live Lead Role
  `71e495e4` or `None` (`no-live-leader`); never auto-wakes the Architect
  (Owner 01a24ee3/01a24ee6). `GITHUB_REPOS` refreshes from
  `multica repo list` with fallback.
- **Parked owner waits:** a `blocked` run is an Owner wait only when no newer
  run supersedes it (`question_answer`/`plan_verdict` or any newer
  completed/active run) and live open questions confirm it.
- **Incomplete turns:** `processed_run_ids` advance only after the recovery
  wake arms with verified exit 0 (`arm_incomplete_turns_recovery`); dry run
  marks nothing.
- **Self-diagnostics:** top-level `control_plane_errors[]` + `anomalies`
  (`no-live-leader`, `archived-target`, `wakeup-create-failed`,
  `resumable_hidden_by_ask`, `paused-autopilot`). `--gate` always wakes on
  control-plane errors; the apply path arms an Orchestrator wake with 60-min
  cooldown (never suppressed indefinitely).

## Stuck-list triggers (M-268, deterministic, no LLM judgment)

From the sweep board, wake the Leader when ANY holds:

- (a) green PR with no verdict on its SHA for >30 min, on a card with no live
  run and no pending wakeup (verdict-amendment M-268: driven cards excluded);
- (b) card idle >2 h with a resume already tried
  (`orch_baseline.resume.<card>.count>=1`);
- (c) card `blocked` >4 h (M-704: stale-parked >=72h excluded);
- (d) ≥3 cards share one `failure_class`/`reason` code.

Items are `{card, trigger, age_min, pr}`. The `hash` covers stable identity
only (card+trigger+pr) — `age_min` drifts every minute and must not re-arm
the wake. The Orchestrator tick compares the hash against M-86 `stuck_list`
and arms at most one wakeup per 60 min / 4 per day on M-269.

## Deploy

This repo copy is the source of truth. The tick runs the deployed copy at
`/mnt/workspace/bin/orch-sweep` — copy it there after review (no `.bak`
hotfixes; git-first flow):

```sh
# from repo root ddvnguyen/moct on branch m927-orch-sweep-live-roles:
python3 tools/orch-sweep/test_orch_sweep_m927.py
bash tools/orch-sweep/orch-sweep.test.sh
cp tools/orch-sweep/orch-sweep /mnt/workspace/bin/orch-sweep
cp tools/orch-sweep/orch-sweep.json /mnt/workspace/bin/orch-sweep.json
/mnt/workspace/bin/orch-sweep --apply --dry-run | python3 -c "import json,sys; d=json.load(sys.stdin); print('leader_ping:', d['v2']['leader_ping']); print('control_plane_errors:', d.get('control_plane_errors'))"
```

Rollback: `git checkout HEAD -- tools/orch-sweep/orch-sweep` + reinstall;
for M-268 remove the trigger paragraph from the Orchestrator instructions +
tick autopilot.
