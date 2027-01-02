# mmx-scan

Read-only data feed for the MMX self-improvement loop (M-571 ADR slice 1, M-606).
It never changes issues, comments, memory or agents.

- `mmx-scan signals [--hours 24] [--markdown]` — correction signals for the daily
  **MMX curator** autopilot: reopens, backward status moves (Needs changes),
  moves to `blocked`, `plan_verdict` runs, REQUEST_CHANGES / rejected-plan
  comments, Owner comments (candidates; the curator decides which are
  corrections), cards with ≥2 failed runs, and pending MOCT records.
  M-929 Flow-Liveness: `untriggered_handoffs` (active-status entry, outside an active run, with no run
  in 5m), `stalled_cards`/`stalled_card_hours` (active idle >60m, no run/wakeup/
  ask), `scheduler_errors` (no-live-leader / wakeup-create-failed /
  control-plane), `paused_system_autopilots`, `dangling_agent_uuids`.
- `mmx-scan baseline [--days 7] [--markdown]` — weekly usage baseline over
  `multica issue run-messages`: share of completed runs that loaded `mmx`,
  `memory_search` / `memory_get` / `memory_note` calls, "Harness edit:"
  proposals, new active team `convention`/`rule` records. The curator's own
  autopilot runs are excluded (`--curator-agent`).
- `mmx-scan snapshot [--date YYYY-MM-DD] [--out DIR]` — M-608 daily metric
  counts, one JSON line per agent per UTC day plus a `_workspace` row (below).
- `mmx-scan dsh-telemetry --since ISO --until ISO [--sqlite PATH]` — fleet
  telemetry from the central DSH server's `sessions.sqlite`, aggregated over a
  UTC window: sessions and event counts, LLM-call token totals, tool calls and
  errors, and compactions. `PATH` defaults to `DSH_SESSIONS_SQLITE`. The database
  is opened read-only while DSH runs; a missing path or missing views is a
  clear error. The `session_*` views include forked inheritance, so a session
  count is not a once-per-event fleet total (use the base tables for that).
- `mmx-scan ac-evidence --issue ID [--json]` — M-885 AC-evidence validator for
  the `agent_review_deploy → in_review` handoff. Extracts `ACn` ids from
  `- [ ] **ACn ...**` description lines and requires a 1:1 mapping to non-empty
  evidence, either a markdown table row naming the AC or an A2UI
  `AcEvidenceReport` item (`command`/`output`/`artifact`) in a closed
  ```` ```a2ui ```` fence. Missing, duplicate or empty evidence exits 1;
  cards with zero AC lines are skipped (exit 0); `--json` for CI. Reply
  comments are included.
- `mmx-scan export --out DIR` — the incumbent harness as plain files: skills,
  agent/Role instructions + meta, Workspace Context, autopilot prompts.
  M-929: also `scheduler/version.json` (orch-sweep hash/commit, best-effort) and
  `scheduler/lint.json` (dangling archived UUIDs + paused system autopilots).
- `mmx-scan nightly --repo CHECKOUT [--push BRANCH]` — export, commit if
  changed, then snapshot every complete day without a file against that
  commit, commit, push. Idempotent: a second run the same day commits nothing.
- `mmx-scan compare --metrics DIR --target METRIC --start DAY [--canary a,b]`
  — the acceptance rule as a calculation (suggests adopt / revert /
  insufficient-data; the Architect decides).
- `mmx-scan chart --metrics DIR` — weekly loop chart (mermaid) for the Monday
  curator triage card.
- `mmx-scan.test.py` — seeded checks for the detection rules
  (`python3 -I tools/mmx-scan/mmx-scan.test.py`).
- `ac-evidence.contract.bun.ts` — M-885 Bun contract test for
  `ac-evidence --json` + additive telemetry
  (`bun test ./tools/mmx-scan/ac-evidence.contract.bun.ts`).

Detection rules and their known blind spots are in the script docstring.
Baseline to beat (M-571, 2026-11-25..27): 1/429 completed runs loaded `mmx`.

## Metric lines (M-608)

Lines hold **counts**, never ratios, so any window re-aggregates exactly.
`harness_commit` is the last incumbent-export commit when the day was
measured (for back-filled days it postdates the day).

| Field | Meaning |
|---|---|
| `cards_in_review` | cards that entered `in_review` that day, attributed to the **builder**: the agent that last moved the card forward out of `todo`/`planing_2`/`in_progress` |
| `reopens` | moves back out of `in_review`/`done` (any actor) |
| `owner_correction_comments` | Owner comments on a delivered card (`agent_review_deploy`/`in_review`/`done`) matching the "no, do X" regex (heuristic) |
| `corrected_cards` | distinct cards with a reopen or an Owner correction that day |
| `sent_back` | other backward moves (review sent the work back) |
| `request_changes` / `prs_opened` | REQUEST_CHANGES verdict comments; PRs opened, attributed by head branch `agent/<slug>/` |
| `done_cards` / `days_in_review_sum` | cards moved to `done`; days since they last entered `in_review` |
| `tokens_*` | `issue usage` of the cards in `cards_in_review` (whole card, all agents) |
| `runs` `completed` `failed` `blocked` `cancelled` | runs created that day |
| `resumes` | Orchestrator stall resumes (orch-sweep "Resume the task now" wakeups) |
| `mmx_runs` `memory_*` `harness_edit` `asks` | loop usage from run messages (curator autopilot runs excluded, counted in `curator_runs`) |
| `active_team_rules` | `_workspace` row only: active team `convention`/`rule` records at measurement time |
| `untriggered_handoffs` `stalled_cards` `stalled_card_hours` `scheduler_errors` `paused_autopilots` `dangling_uuids` | M-929 Flow-Liveness daily counts (`_workspace` row carries the day total; agent rows carry 0 so `pooled` stays exact) |
| `obscura` `a2ui_render` `a2ui_surface` | M-885 RSI telemetry from run messages: Obscura browser tool/input calls, DSH `a2ui_render` tool calls, ```` ```a2ui ```` fences in text/comment writes |
| `ac_evidence_cards` `ac_evidence_complete` `ac_evidence_gaps` | M-885 AC-evidence completeness on cards in `cards_in_review` that day: checked cards (≥1 declared AC), cards passing the 1:1 matrix, total missing/duplicate/empty gaps |

Known limits (accepted in review): `corrected_cards` is counted on the day of
the correction, not the delivery day, so a single day's ratio mixes cohorts
(pool over a window); whole-card tokens are credited to the builder, reviewer
runs on that card included; a card reopened and delivered again counts its
tokens twice. A REQUEST_CHANGES comment by the builder itself (quoting the
verdict) is not counted.

Derived metrics (`compare`, `chart`): `correction_rate` = corrected/cards,
`request_changes_per_pr`, `tokens_per_card` (input+output+cache write),
`days_in_review`, `failed_run_rate` = (failed+blocked)/runs, `resume_rate`,
`asks_per_run`, `mmx_share`, `memory_calls_per_run`, `harness_edit_per_run`,
M-929 `stalled_hours_per_card` = stalled hours/cards and
`untriggered_handoff_rate` = untriggered/runs. The composite gate scores four
components (`owner_corrections_per_card`, `tokens_per_card`, `days_in_review`,
`flow_liveness` → `stalled_hours_per_card`): a throughput win that regresses
stalls cannot pass as `kept` (survivorship-bias guard).

## SIM ledger, composite gate and rounds (M-612)

The SIM record lives in Knowledge_Documents (`sim/`, same data repo as
`mmx-harness`, because `moct` is public): `problems/P-<n>.json`, immutable
attempt files `attempts/A-<round>-<n>.json`, one verdict file per judged attempt
`attempts/A-<round>-<n>.verdict.json`, and the generated `INDEX.json`.
Files are written once and never rewritten; a verdict is a new file, and a
close is a `P-<n>.closed.json` marker. The problem→attempts link is derived by
scanning attempt files (`problem_id`), so later attempts never rewrite a
problem file.

- `mmx-scan sim new-problem --sim DIR --name .. --root-cause .. [--round N]`
- `mmx-scan sim new-attempt --sim DIR --round N --problem P-n --layer L4 --component mmx --what .. --rationale .. [...]`
  — records the adoption time (all-agent rollout); refuses any second live
  (unjudged) attempt while another live attempt is active (M-1369: one live
  edit per round, workspace-wide).
- `mmx-scan sim index --sim DIR` — regenerate `INDEX.json` (the only writer;
  never hand-edited) and check ledger integrity.
- `mmx-scan sim read --sim DIR` — proposer input: the index plus every open
  problem with all its attempts, in full. Closed problems come through the
  index only.
- `mmx-scan gate --sim DIR --metrics DIR --attempt A-<r>-<n> [--start DAY] [--end DAY] [--write]`
  — the composite gate as a calculation. Each of the three components
  (`owner_corrections_per_card`, `tokens_per_card`, `days_in_review`) is a
  z-score against the 14 days before adoption, weighted equally. `pending` when
  the windows cannot judge the edit yet (fewer than 10 after-cards, a before
  window under 14 days, an after window under 14 days): not a verdict, never
  written by `--write`, the edit stays live and is judged again on a later
  round. A component with fewer than 5 non-null before-days is skipped
  (`skipped: true`, `skip_reason`) since its fixed before window can never
  grow; when no component is usable the verdict is `inconclusive` (final,
  never `kept`) so the live slot is freed. `rejected` the moment a component
  is worse beyond its own band (final at any round). `kept` only at ≥ 14
  after-days and ≥ 10 cards, when the
  composite improves beyond its block-mean bootstrap noise band (contiguous
  k-day blocks matching the after window, date-aligned on one shared calendar
  across components to preserve correlation) and no component regresses beyond
  its own band; otherwise `inconclusive` (revert the edit from the snapshot,
  record the verdict, do not re-propose without new evidence). Zero-variance
  baselines use a finite floor + dead zone + z cap (3), never `±inf`. Collector
  failures store `None` and are skipped by `pooled` (not zero); `flow_liveness`
  is an outage-aware workspace guard that
  ignores those days. When RSI rollup data is available,
  `owner_corrections_per_card` and `days_in_review` are stratified by agent
  role/tier.
  Overlapping edits: per-agent composite gains are reported alongside. `--write`
  stores a final verdict file (immutable, once); a `pending` result writes
  nothing and exits 0. `Claude Architect adopts when the gate passes; the Owner
  gets a native `ask` only when an edit changes the meaning of Owner directive text.
- `mmx-scan rounds next [--runs N | --last-round-date DAY --round-no K] [--reset]`
  — round 1 after 10 runs, rounds 2 and 3 one day later, round 4+ every 3 days;
  a model/executor change resets the sequence.
- `mmx-scan rounds arm --last-round-date DAY --round-no K [--issue CARD] [--reset]`
  — self-arming: prints (or with `--issue`, creates) the issue wakeup that
  starts the next round on the curator card. No new cron. One live edit per
  round.

Seed problems: P1 no loop after a correction (M-604), P2 friction writing to
memory (M-605), P3 cards reach `in_review` on the artifact alone (rule
`mem_ca39eeae`).

## Edit records and acceptance

Superseded by the SIM record and `gate` above (M-571 plan rev 16): edits are
`sim/attempts/A-<round>-<n>.json`, verdicts `A-<round>-<n>.verdict.json`
(`kept|rejected|inconclusive`; `pending` is never written). The M-608 `harness-edit` card convention is
retired. `chart` counts `kept` as adopted and `rejected`/`inconclusive` as
reverted, by verdict week (`--sim`, default `<metrics>/../../sim`).
`compare` stays for ad-hoc single-metric or canary analysis; it is not the gate.

## Shared RSI core (M-867)

Adds the 6-rule pre-eval Critic, the append-only `sim/history.jsonl` ledger, the
Harness² experience library, the `mmx-retro` bundle reader, and the `gate_judge`
sparse-before-window fix.

- `mmx-scan critic --plane dsh|office --component K --diff FILE [--sim DIR|--repo DIR]`
  — deterministic rules 1 (no card/task leakage), 2 (no no-op/identical resolved
  config), 4 (single `K` component vs changed paths/keys), 5 (no private
  path/secret leakage), 6 (no `< 60m` polling, unbounded loops, or
  `delta_C` over cap); emits the Rule 3 grader-gaming review rubric; appends
  every outcome (including rejections) to `sim/history.jsonl`; exits non-zero
  on rejection. Valid `K`: dsh `dsh_instructions`, `dsh_system_prompt`,
  `dsh_guard`, `dsh_compaction`, `dsh_tools_mode`, `skill`; office `skill`,
  `office_brief`, `office_instructions`, `memory`.
- `mmx-scan history append|read|stall-check [--plane ...]` — RRSI ledger over
  `sim/history.jsonl` (15 locked fields); `stall-check` reports untried `K`
  components and sets `stall_flag` after 2 consecutive non-accepting rounds.
  M-885: optional `--signals '<json>'` writes an additive `signals` object
  (Obscura/A2UI/AC-evidence counts) without touching the 15 locked fields.
- `mmx-scan experience add|list|forget|retain|rebuild-index --repo DIR` —
  `experiences/<domain>/INDEX.md` + `entries/<id>/EXPERIENCE.md`
  (`type: win|failure`, `cue`, `lesson`, `evidence`, `source_ref`,
  `outcome_metrics`) plus full `harness/` snapshot; `add` requires non-empty
  `cue`/`lesson`/`evidence`; `retain --keep id,...` prunes the rest.
  M-885: optional `--signals TEXT` appends an additive `## Signals` section
  (parsed into `signals` on list).
- `mmx-scan retro-bundle --issue ID|--epic ID|--pr owner/repo#n|--days N`
  — one bounded read (issue/epic/PR/date window, wins and failures) for
  `mmx-retro`.
- `mmx-scan sim close-problem --sim DIR --problem P-n --reason ...` — writes the
  immutable `P-n.closed.json` marker (now exposed in the CLI).
- `gate_judge` now requires `>= 5` non-null days per component inside the
  14-day before window (sparse metrics) while keeping the 14-day span,
  `>= 10` after-cards and `>= 14` after-days; `gate --write` auto-appends
  non-pending verdicts to `sim/history.jsonl`. `CURATOR_AGENT` is the verified
  Architect Role UUID `ce07ea4f-...`.

## Requirements

Runs inside a Multica task: uses `$MULTICA_CLI_PATH` and the run token. MOCT
records are read through `multica moct-mcp` (stdio); `MOCT_WORKSPACE_ID` and
`MOCT_EXPERT_ID` default to `multica:ws:$MULTICA_WORKSPACE_ID` and
`multica:agent:$MULTICA_AGENT_ID`. If moct-be is unreachable the MOCT fields
say `unavailable` and the rest of the scan still runs.

## Deploy

The curator autopilot runs the deployed copy:

```sh
cp tools/mmx-scan/mmx-scan /mnt/workspace/bin/mmx-scan
```

Data (metrics + incumbent) lives in the **private** repo
`ddvnguyen/Knowledge_Documents`, branch `mmx-harness`, folder `mmx-harness/`
(Owner decision on M-608). `nightly` refuses a checkout on, or a push to,
`integration`/`master`/`main`/`stable`, and refuses to push to a non-private
origin. The curator autopilot runs it daily:

```sh
multica repo checkout https://github.com/ddvnguyen/Knowledge_Documents --ref mmx-harness
/mnt/workspace/bin/mmx-scan nightly --repo <checkout> --push mmx-harness
```

Rollback: pause the autopilot (`multica autopilot update <id> --status paused`).
