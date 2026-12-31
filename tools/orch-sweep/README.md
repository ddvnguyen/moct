# orch-sweep

Deterministic board sweep for the Multica Orchestrator tick: one pass over the
live board (issues, runs, wakeups, PRs, quota ledger, committee seats, queues).

- `orch-sweep` — the script. Run with no flags for the full tick JSON,
  including the `v2` block (invariant, blocked kinds, wakes, Leader queue).
  `--apply` is the only mode that writes: it arms the v2 wakes, records the
  per-card budget, and backfills difficulty fields (see M-676 below) before
  routing. `--invariant` and `--blocked-kinds` print those slices and
  write nothing. `--role-pilot-config <path>` (default `role-pilot.json` beside
  the script) and `--max-role-pilot-cards N` (default 20) tune the M-588 role
  split; `--apply` is what records an arm. Role readiness is decided by a
  `agent role-route` CLI probe (see below), not by the agent row. `--stuck-list` prints the compact M-268 committee slice
  `{at, tool, mode, hash, triggers, items}` (deprecated alias, one release);
  `--free-questions [--hours N]` (default 24) prints the M-328 slice
  `{at, tool, mode, hours, issues_scanned, comments_flagged, offenders[]}` for
  the daily ticket. `--illegal-endings [--hours N]` (default 24) prints the
  M-391 slice `{at, tool, mode, hours, issues_scanned, checked,
  comments_flagged, offenders[]}` for the daily ticket: agent comments with
  illegal turn-ending language (`standing by`, `waiting for review`,
  `<role> needed` with no trigger, `next:`/`next step` to nobody,
  `someone should`, `to-do for` nobody). The full result also includes the
  M-393 `incomplete_turns` report; `--apply-incomplete-turns` persists its
  run-ID ledger (see the M-927 section for live Role resolution, parked waits,
  recovery arming and control-plane diagnostics).
- `orch-sweep-gate` — the 10-minute host gate wrapper (M-705 Phase 3). Runs `orch-sweep --gate` read-only and POSTs to the `Orchestrating` webhook only when `should_wake` is true, with a 60-minute floor between posts (`ORCH_GATE_MIN_INTERVAL_MIN`, reason churn bypasses the same-reasons dedupe), a 30-minute same-reasons dedupe, and `provider_429_cooldown` / `autopilot_running` guards. `orch-sweep-gate.test.sh` stubs the sweep/curl CLIs and asserts the floor plus idle-tick state handling.
- `orch-sweep-gate.{service,timer}` — user systemd units (10-minute timer); `orch-sweep-gate.mode.env.example` — gate config template (defaults `log_only`; the host `mode.env` overrides).
- `orch-sweep.test.sh` — seeded verification (123 cases) for the stuck-list mode
  (M-268 acceptance: fires once on a seeded case, silent on the same hash),
  the M-328 matcher/exemption cases (trailing `?`, Owner-decision phrases,
  WAKEUP/evidence/fenced-code exclusions, ask-card exemption), the M-393
  incomplete-turn cases, the M-391 illegal-endings cases (signals, exclusions,
  same-run driver exemption), and the M-392 v2 cases (invariant satisfiers, blocked
  kinds, wake budget, dry-run zero writes, batched Leader ping), plus the
  M-588 B1b role-split cases (arm stability, 30 % ±1.5 over 10k uuids, pct=0,
  never re-split, dry run writes nothing, cards with runs, unreadable runs,
  `pre_assigned`, and a failed write that keeps the arm), plus the B1d/G1
  route-probe cases: an `offline`/unbound agent row no longer gates a Role;
  the fake `multica` on `PATH` answers `agent role-route`; flag off, no online
  runtime, stale runtime, no capacity, all tiers manual/cooldown, and a probe
  error each land on `named` with a precise `reason`. The harness puts a
  `multica` shim on `PATH` (empty JSON for any un-stubbed call except a seeded
  `role-route`), so it runs in CI where no CLI exists. The M-676 `difficulty-*`
  cases use an in-memory source and a scratch ledger: dry run, unset cards
  only, existing values untouched, cap, failed write, missing script, rollback
  by the real `tier-difficulty --unset`, and unchanged board/routing.
- `test_orch_sweep_m927.py` — M-927 regression tests (26 cases): live Role
  resolution (archived IDs rejected), parked_owner_waits superseding and
  native-ask handling, incomplete_turns persistence (dry run / failed arm mark
  nothing), and `control_plane_errors` diagnostics. Run:
  `python3 tools/orch-sweep/test_orch_sweep_m927.py`.
- `tick-prompt-delta.md` — the Orchestrator prompt text to apply with the
  deploy; without it the tick still carries the hash gate and v2 is inert.


## M-927: live Roles, parked waits, incomplete turns, self-diagnostics

- **Live Role resolution:** `resolve_live_roles()` reads `multica agent list`
  (`subtype == role`, `archived_at is None`) for Lead/Engineer/Architect, and
  `GITHUB_REPOS` refreshes from `multica repo list` with a fallback. `LEAD_POOL`,
  `ARCHITECT_POOL`, `REVIEWERS_ORDER` and `ENGINEERS_ORDER` remain legacy
  fallbacks filtered by `is_live_agent()`; the runtime pools
  (`live_lead_pool()`, `live_engineer_pool()`, `live_reviewer_pool()`) contain
  only live IDs. `pick_escalation_agent` returns the live Lead Role
  `3e67fb09-e6c5-49c3-9e63-14c3b2f14a32` or `None` (`no-live-leader`);
  `arm_wake` redirects archived targets to the live Lead and never auto-wakes
  the Architect Role (Owner decisions 01a24ee3/01a24ee6). `orch-sweep.json`
  targets the live Lead Role.
- **Parked owner waits:** a `blocked` run is an Owner wait only when no newer
  run supersedes it — a `question_answer`/`plan_verdict` run for the same ref,
  or any newer completed/active run. Native ask cards have no CLI
  list-by-issue (`multica question list` sees only legacy structured
  questions), so a parked native ask's open state is the run itself; the
  legacy count is never used to reap it. A parked `question_answer`,
  `question_card` or `plan_verdict` still suppresses D2 violators and keeps
  the card out of `leader_queue` until answered, expired or withdrawn.
- **Incomplete turns:** `classify_incomplete_turns` surfaces actions without
  advancing state. `arm_incomplete_turns_recovery` arms one one-shot recovery
  wake per action in apply mode and records `processed_run_ids` / counts only
  on verified `wakeup create` exit 0. Dry runs and failed arms leave the ledger
  untouched so the next tick retries.
- **Self-diagnostics:** top-level `control_plane_errors[]` plus `anomalies`
  flag `no-live-leader`, `archived-target`, `wakeup-create-failed`,
  `resumable_hidden_by_ask` (resumable cards hidden from `v2.violators`, with
  card list) and paused system autopilots (`Leader hourly deep checkup`,
  `Orchestrating`, `MMX curator`, `Orchestrator daily rollover`). `--gate`
  always wakes on control-plane errors; apply mode arms an Orchestrator wake
  with a 60-minute cooldown from M-86 metadata (never suppressed indefinitely
  by hash dedupe).

## Stale wakes: the 3-day rule (M-704, Owner 2026-12-02)

Nothing auto-wakes a card with no activity for 72 h.

- `--apply` disables enabled wakeups on non-terminal and `in_review` cards idle
  >=72 h, on `done`/`cancelled` cards and in cancelled projects. The one kind
  kept: an event rule filtered on a member actor with `on_timeout` other than
  `wake`. `stale_wakeups` lists them (`would_disable` in a dry run). To restore
  one, read it with `multica issue wakeup get` and re-save it with `update`.
- The sweep arms no wake on a parked card, the Leader card `M-269` included, and
  lists none in `v2.blocked`, `v2.leader_queue`, `stuck`, `gate_waiting`,
  `todo_reroutes` or `queues`. A live wakeup or a planned timer exempts nothing.
- **Activity** is: anything by a member (and the system note that the Owner
  answered a question card); `created` / `status_changed`; an agent comment
  whose run was not started by a wakeup and whose first 240 characters do not
  read as a re-check, "no change" or tick report; a PR with the M-key in its
  title opened, merged or given a new head commit; a live non-wake run on a
  non-terminal card. Source: `issue timeline --since`, `issue runs`, `gh`.
  Consequence: work done inside a timer run counts only through a status or PR
  change.
- An unreadable timeline is reported in `stale_wakeups.errors`: nothing is
  disabled or armed on that card.
- Not enforceable from here: a timer that fires between two ticks, or on a card
  that crossed 72 h since the last tick. That needs a server-side check in
  multica-x when a wakeup fires.

## Invariant, blocked kinds, event wakes (M-392, D2/D3/D4)

**D2 invariant.** Every non-terminal card must have an active run, a live
wakeup, or an open ask. `in_review`, `done` and `cancelled` are Owner-held and
out of scope. `--invariant` prints `{checked, scope, cap, satisfied_by,
violators[], violators_after[], escalations[]}`; each violator carries the one
driver it would use (`wake:<cause>`, `ask`, `reassign`, `inspect`). A
quota-cooling assignee never gets the 1-minute wake (M-693): with a known
`cooldown_until` within 24 h the driver is one-shot `wake:cooldown` armed
`--after <reset>m`, otherwise it is `reassign` to the next eligible agent and
the card joins `leader_queue.reassign`. An open
ask satisfies D2: legacy structured questions come from `question list`, and a
native ask card is read from its still-parked run (`issue runs` shows a
`blocked`, unfinished run with `question_answer` evidence and the card id).
A run parked on a plan verdict (`plan_verdict` evidence, `blocked`, no
`completed_at`) is the same open Owner wait (M-657): D2 counts it as satisfied,
`leader_queue.plans` omits it, and its `gate_waiting` row is marked
`routable: false` / `waiting_on_owner`, so the card is never rerouted while the
Owner's verdict is pending. There is no CLI list of native ask cards by issue —
`question-card show` needs a card id and the asking agent's or project lead's
permission. An
answered or expired ask cancels the park, so it no longer satisfies D2 and a
stale card returns to the Leader queue.

Batched Leader work lands in `leader_queue` and is delivered by ONE
`leader_ping` wake on `M-269` — at most one per 60 min, none while a Leader
wake is pending, none on an empty queue. An unchanged queue (identity = queue
kind + cards/PR heads; idle minutes and the idle-engineer list excluded) is
re-armed at most once per 6 h, recorded in the Leader card's
`leader_queue_arm` metadata; a new or changed item uses the 60 min spacing.
That replaces the stuck-list hash gate and the global 4/day cap.

**D3 blocked kinds.** `blocked` is never parked. `metadata block_kind`
(`owner | dependency | agent`) plus `block_on` (`M-key` or `PR#n`) is the
contract; without it the sweep falls back deterministically (open ask → owner,
open blocker or issue ref → dependency, else agent) and stamps `kind_source`.
An unknown metadata value is `unverified` and gets no automatic action.
Drivers: Owner → one batched ask per cluster (same `block_on`); dependency →
`wakeup --until-issue|--until-pr|--until-children-done` with an expiry and
`--on-timeout wake`; agent → resume the assignee, or reassign when its account
is cooling. The "after 2 failed resumes → blocked" rule is gone.

**D4 wakes.** Wakes come from events/conditions the platform actually has and
every one is one-shot or expiring. Budget is per card per ICT day: 6 wakes
(`--max-wakes-per-card`, stored in card metadata `wake_budget` as
`{d, n, last, esc}`). At the limit the sweep refuses, logs ONE escalation for
that day (`esc`) and reports it; a failed `wakeup create` spends no budget.
A delay (`--after`) is armed as the platform's `at` kind — with the default
event kind the server rejects it with "select at least one supported event" —
and the test stub enforces that rule plus "conditions use event kind" so a
malformed flag set fails here instead of silently arming nothing.

**Coverage is verified, not assumed.** `violators_after` drops a card only when
its wake actually armed or its Leader queue was actually delivered by an armed
ping. A create failure, a budget refusal, an unreadable card, or a ping that
did not leave the box all stay listed, alongside their `escalations` entry.

**Bound.** `--max-invariant-cards` (default 60) caps one pass, keeping every
`blocked` card and then the oldest idle of the rest; `scope` reports the true
total so a cap cannot truncate silently. Read cost per checked card is one
`issue runs` + one `wakeup list`, plus one `question list` only when neither
the run nor the wakeup satisfies it.

## Role pilot split (M-588 B1b)

A deterministic 30 % A/B split of new work between the **Engineer Role** and the
named agents. The result is a `role_pilot` block in every sweep JSON.

**Bucket.** `int(sha256(issue_uuid).hexdigest()[:8], 16) % 100`. The card uuid,
not the identifier, so the answer is the same on any host and never drifts. The
card is in the role arm iff `bucket < pct`.

**Config.** `role-pilot.json` beside the script (override with
`--role-pilot-config`):

```json
{"pct": 30, "engineer_role_id": "…", "lead_role_id": "…", "max_wip": 1}
```

A missing or malformed file fails closed: `pct=0`, `status` is
`config_missing` / `config_invalid`, and every candidate card is recorded
`named` with that reason.

**Who is eligible.** A `todo` / `in_progress` card that has no recorded arm, no
runs yet, and is either unassigned or already assigned to the Engineer Role.
Cards already recorded are counted in `counts.existing` and never re-split.
Cards assigned to any other agent are `pre_assigned` — a hand-routed card is
never relabelled. Cards with runs are `already_run`; an unreadable
`issue runs` (or a missing CLI) is `runs_unreadable` and the card keeps no arm.
`--max-role-pilot-cards` caps the per-pass `issue runs` calls; anything left
over is `truncated`.

**Readiness, fail closed (M-588 B1d / G1).** A Role is `status=offline` and
`runtime_bound=false` forever by construction, so those agent-row fields are
**not** consulted any more. The role arm needs both Roles ready by *route*:
not archived, the workspace flag on, at least one tier that is enabled, not
`manual_only`, not in cooldown, with a member runtime that is `online`, fresh
(`runtime_last_seen_at` within 15 minutes) and has a free slot; the Engineer
Role must also be below `max_wip`. Any failure records `named` with a precise
`reason` and appends `{card, reason, arm}` to `skipped[]`, so a go-live period
with no route is visible as `counts.fallback` rather than silently filling the
control group. Reason codes: `role_flag_off`, `role_route_unreadable` (probe
error, including a missing CLI command), `role_route_no_eligible_tier` (all
tiers disabled/manual/cooldown), `role_route_no_online_runtime` (no online and
fresh member), `role_route_no_capacity` (online but no free slot). Archive /
WIP / unknown still use `role_*` / `lead_*` prefixes.

**Route read (the smallest read-only endpoint).** The probe calls:

```
multica agent role-route <role-id> --output json
```

and expects (read-only, one call per Role; no key or secret in the output):

```json
{"flag_on": true, "tiers": [
  {"name": "go-hy4", "enabled": true, "manual_only": false, "cooldown_until": null,
   "members": [{"runtime_id": "…", "runtime_status": "online",
                "runtime_last_seen_at": "2026-11-26T09:00:00Z", "free_slots": 3}]}
]}
```

**Gap:** no `multica` CLI command and no API the sweep already uses exposes
`model_tier_role` / tier members today (confirmed with `multica --help`,
`agent --help` and the B4 tier-pick audit). The sweep therefore fails closed
with `role_route_unreadable` until that narrow read exists; go-live needs the
CLI binding above added to `multica-x`. The sweep never guesses a DB path.
The probe result is echoed in `engineer_role.route` / `lead_role.route` in the
sweep JSON.

**Record.** With `--apply` (the only write mode) the arm is written once as
card metadata `role_pilot`:

```json
{"arm":"named","bucket":5,"pct":30,"reason":"role_route_no_capacity","at":"2026-11-26T09:00:00Z"}
```

`role` cards also get `engineer_id` (assignee) and `reviewer_id` (the
Management Role) in the `eligible[]` entry. A failed metadata write is
reported in `recorded[]` with `written:false` and **does not change that
pass's routing** — the arm was decided before the write.

Block shape: `{status, pct, config, apply, engineer_role, lead_role,
eligible[], skipped[], recorded[], counts{role,named,skipped,existing,fallback,
intended_role}, truncated}`. `counts.fallback` is the intent-to-treat count:
cards that hashed into the role arm but were routed `named` because a Role was
unavailable.

## Difficulty backfill (M-676)

`--apply` fills `important_level` / `complexity` on cards that have **both**
fields unset, immediately before the role-pilot / routing step reads them. The
M-423 resolver reads a missing field as 1/1, so without this the tier quality
floor never rises for cards created without planning (M-588 B4).

**Rules live in one place.** The sweep imports
`tools/tier-pick-audit/tier-difficulty` (M-598) and calls its `build_plan` /
`apply_plan` / `load_ledger` functions; no derivation rule is copied here. It
finds the script either beside itself (the installed layout) or at
`../tier-pick-audit/tier-difficulty` (the repo layout). Override with
`--difficulty-script <path>` or `TIER_DIFFICULTY_PATH`.

**Same facts as the standalone tool.** `fetch_issues()` requests `properties`
with `--resolve-properties` (an unset card returns `[]`) plus `labels` and
`parent_issue_id`; the risk-label and epic-parent rules therefore fire exactly
as they do in `tier-difficulty`. Backlog cards are read separately *for the
child count only* and are never write candidates (`--apply` still touches only
todo/planing_2/in_progress). A row whose `properties` key is missing or is not
a list is reported `properties_unreadable` and skipped — never mistaken for an
unset card.

**Scope is narrower than the standalone tool.** Only `todo`, `planing_2` and
`in_progress` cards with neither field present are written. A card with any
existing value — including the 1/1 a previous tick derived — is skipped with
reason `skip-has-value`; closed/review statuses are `skip-status`. An existing
human value is therefore never changed, and every card gets both fields at
once (no half-set cards).

**Ledger.** Writes go to the same ledger format as `tier-difficulty`, at the
stable host path `/mnt/workspace/tier-difficulty/ledger.json` (override with
`--difficulty-ledger <path>`). Rollback is the standalone tool:

```sh
tier-difficulty --unset --ledger /mnt/workspace/tier-difficulty/ledger.json
```

**Bound and fail open.** `--max-difficulty-writes N` (default 10) caps property
writes per pass; a card that does not fit the remaining budget is reported
`cap` and picked up on a later tick. The ledger is proven writable *before*
the first card is touched (an unwritable ledger means zero writes), and it is
saved after every landed write, so an exception later in the pass cannot lose
the rollback entry for writes that already happened. A missing script,
unreadable ledger, CLI error or timeout (`--difficulty-script`,
`TIER_DIFFICULTY_PATH`, 15 s write timeout) only adds an error to the report —
routing, sweep output and the exit code are unchanged. The full JSON carries
`difficulty: {status, apply, cap, ledger, script, set[], skipped[], errors[],
would_set[], counts{}}`; without `--apply` it is `status: "not-applied"` and
nothing is written.

The seeded offline cases (`difficulty-*` in `orch-sweep.test.sh`) cover dry-run
purity, existing values untouched, the per-pass cap, a failed write, a missing
script, ledger rollback by the real `tier-difficulty --unset`, unchanged
board/routing in a sweep, the real `fetch_issues()` path through a `multica`
shim that honours `--fields` / `--resolve-properties` (label and epic-parent
derivation, valued and unreadable rows skipped), an unwritable ledger causing
zero writes, and a mid-apply exception keeping the landed ledger entries.

## Stuck-list triggers (M-268, deterministic, no LLM judgment)

From the sweep board, wake the Leader when ANY holds:

- (a) green PR with no verdict on its SHA for >30 min, on a card with no live
  run and no pending wakeup (verdict-amendment M-268: driven cards excluded);
- (b) card idle >2 h with a resume already tried
  (`orch_baseline.resume.<card>.count>=1`);
- (c) card `blocked` >4 h;
- (d) ≥3 cards share one **problem** code: any `failure_class`, or a `reason`
  of `dead-wakeup` / `partial-stop` / `wakeup-stale` / `idle`. Healthy or
  routing reasons (`run-live`, `fresh`, `live-wakeup`, `cooldown-routing`) do
  not count — they do not mean a card needs committee action (M-649).

Items are `{card, trigger, age_min, pr}`. The `hash` covers stable identity
only (card+trigger+pr) — `age_min` drifts every minute and must not re-arm
the wake. The Orchestrator tick compares the hash against M-86 `stuck_list`
and arms at most one wakeup per 60 min / 4 per day on M-269.

## Free-questions check (M-328, heuristic, no LLM call)
Flags agent comments that read as free-text questions to the Owner with no
ask card from the same run: agent-authored `comment` (system /
progress_update never count) inside `--hours`, no `[WAKEUP]` marker, not an
evidence block, whose last non-empty line (fences stripped) ends in `?` or
names an Owner decision ("owner, please decide", "which option",
"approve plan v<N>", "one decision for the owner"). Exempt when a run on the
issue already carries the ask: `trigger_comment_id` match, a
`question_answer`/`question_card` run ref within ±15 min, or the comment's
`source_task_id`. Chat-mode tasks (runs without an issue thread) are exempt
by construction — there is no thread to park a card in (M-325 decision).

Output `offenders[]` are `{card, comment, agent, created_at, signal}`: the
daily-ticket paste (issue, comment id, agent), once per comment. The check
never writes to cards. 7-day dry run: `m328-dry-run.md` (2 offenders on the
board slice, FP rate 0/9 on all unique flagged comments).

## Illegal-endings check (M-391, heuristic, no LLM call)

Text-pattern complement to the M-393 state-delta incomplete-turn detector
(M-393 looks at run/status/wakeup deltas, never at comment wording; this
check looks only at wording, never at deltas). Flags agent comments that
end a turn with language the turn-end contract forbids: the run stops
without handing off, advancing the issue, asking, or arming a wakeup.
Same one-`--since`-pass-per-issue architecture as M-328, read-only: no
card writes, no metadata writes.

Signals (case-insensitive, fenced code stripped before matching):

- `standing-by`: `standing by` / `stand by`;
- `waiting-for-review`: `waiting for review`;
- `role-needed`: `<role> needed` with no trigger (lane operator,
  claude/opus architect, architect, leader, owner, operator, reviewer);
- `next-unnamed`: `next:` / `next step` assigning work to an unnamed person;
- `someone-should`: `someone should`;
- `todo-for-unnamed`: `to-do for` / `todo for` an unnamed owner.

Exclusions (mirroring M-328): `[WAKEUP]` markers, evidence blocks, fenced
code, and any comment on an issue that already has an open ask card
(`freeq_has_ask_card`, same run) or an enabled wakeup armed by the same
run (same `source_task_id` / `trigger_comment_id`, or created within
15 min after the comment). The `role-needed` / `next-unnamed` /
`someone-should` / `todo-for-unnamed` signals are additionally skipped
when the comment names an owner (`@mention` or `mention://` link):
naming someone IS a trigger.

Output `offenders[]` are `{card, comment, agent, created_at, signal}`,
sorted by `(card, created_at)`: the daily-ticket paste, once per comment.

## Incomplete-turn detector (M-393, D6)

The full sweep examines at most 40 `in_progress` / `planing_2` issues per
pass, rotating the issue cursor when the board is larger. It considers only
completed runs newer than the saved sweep boundary. A run is a no-delta
candidate only while its issue remains in a working status and assigned to the
run's agent, and only when its run window has no status/assignee activity,
agent-authored comment, or created wakeup. M-720: a run that checked in
(`multica issue checkin` or `wakeup checkin`, a `wakeup_checkin` activity naming
the run) also ends cleanly if the card has an unexpired wakeup that passes the
board's liveness rules at sweep time, or a wakeup fired after the run ended and
started a run. A live wakeup without a check-in, or a check-in without such a
wait, still counts as incomplete. Failed/cancelled runs and terminal
issue states are ignored. Unreadable or ambiguous history yields a `skipped`
entry and does not advance the boundary.

`incomplete_turns.actions[]` is deduplicated by run ID and contains the action,
issue/run/agent IDs, occurrence number, target agent, and reminder text. The
Orchestrator applies `requeue_same_agent` by posting the action's reminder
once, then calling `multica issue rerun-task <run-id>` on occurrence 1. The
CLI's `rerun-task --help` has no reminder/instruction flag, so the comment is
a separate action. Occurrence 2 posts one reminder and calls
`multica issue assign <issue-id> --to-id 3e67fb09-e6c5-49c3-9e63-14c3b2f14a32`
(Lead Role). It takes no further action at occurrence 3. If Lead is already the
agent, the action is `leader_noop`; do not assign it to itself. Use
`--apply-incomplete-turns` only on a tick that consumes the emitted actions.
The classifier is pure: actions are surfaced without changing counts.
`--apply-incomplete-turns` (or `--apply`) arms one recovery wake per action and
persists `processed_run_ids`/counts only when the wake actually armed (exit 0);
a dry run or failed wake leaves the ledger untouched for retry. A changed run
resets the `(issue, agent)` count. The normal sweep remains read-only.

### Task-completion hook finding

Verified with Multica CLI `multica main-0.9.0-4190621-20261115-054651Z`:
`multica issue --help` exposes `rerun-task`, `timeline`, and `runs`, but no
completion-rejection switch or hook. In `multica-x`,
`server/internal/handler/daemon.go:5066-5174` accepts and commits a valid
`/complete` callback, then calls `DecideContinueUnfinishedStep`; that is a
post-completion continuation hook, not a rejection hook. The policy in
`server/internal/service/continue_unfinished.go:19-26,34-61` queues up to two
same-agent continuations after a clean no-progress completion, then routes
continued silence to the Orchestrator. No completion-reject hook was found in
those paths. Other runtime/provider completion hooks were not exhaustively
searched and remain unverified.

 ## Jev stall-resume shadow (M-670, opt-in, log only)

The server's `stall_resume_reclaim` hook observes a claim-path redelivery of a
dispatched task, not the card-level "resume this stalled card" decision. That
decision is this sweep's `board[].action` / `reason`. The shadow observes it
without changing the sweep: with the flag on, off, slow or failing, the
actions, writes, stdout and exit code are identical.

Run the sweep with `--jev-shadow` to enable. It reads only three lines from
`--jev-env-file` (default `~/.local/share/multica/.env`): `JEV_API_BASE`,
`JEV_MODEL`, `JEV_API_KEY`. The key is used in the Authorization header only —
it is never copied, printed or logged. The model stays the free one.

For every board card with no active run whose action is `resumable`,
`wakeup-pending` or `cooldown-routing`, the shadow POSTs
`{JEV_API_BASE}/systemone` with `{state, model, questions}` in the same shape
as `server/internal/jev` in `multica-x`. `state` is structured metadata only
(status, assignee type, idle minutes, run/wakeup/PR facts, wakeup fired/age/dead/
stale, account cooling, failure class): no titles, bodies, comments or error
text. The slim wakeup facts are built from the sweep's own wakeups and passed
to the shadow outside the board, so the printed sweep output stays identical
with the flag on or off.

Since M-675 the single `noul` question is neutral: "Should the operator start a
new run for this card now?" — it never calls the card "stalled" and never sends
the sweep's computed `action` / `reason` / `expected` in the request. Its
criteria state the resume policy in plain words using the sweep's own
thresholds (`IDLE_THRESHOLD_MIN`, `STALE_WAKEUP_HOURS`): `true` means nothing
else will move the card (no pending wakeup, no recent activity, no cooling
account) or its wakeup is dead/stale; `false` means a live wakeup, recent
activity or a cooldown already covers it. `noul >= 0.5` reads as `resume`.
The question wording is versioned (`question_version`, currently 2) so a week
of the old leading wording can never be compared with the new one.

Quota is deliberately shared in spirit with the server shadow: at most one
call per (card, action) stall episode, a per-hour cap (`--jev-hour-cap`,
default 20) and a 429 pause honouring `Retry-After` (default 1h, max 24h), all
persisted in `<dir>/state.json` across ticks. Calls are bounded per call
(2s) and per pass (30s).

Rows go to UTC day files `<dir>/<YYYY-MM-DD>.jsonl` (default dir
`/mnt/workspace/orch-shadow`, override with `--jev-shadow-dir`):
`time`, `card`, `action`, `reason`, `expected`, `answer`, `agreed`,
`error_kind`, `model`, `latency_ms`, `state` (the metadata-only payload sent
to Jev), and `question_version` (2 for rows written after M-675; rows without
the field count as version 1). `expected` is `resume` for `resumable`
and `not_resume` for the other two actions, so agreement covers both classes.

`--jev-report [--jev-report-days N]` prints agreement per action grouped under
`versions` (e.g. `"1"` / `"2"`); rows from different question versions are
never mixed in one bucket. Offline seeded coverage is in `orch-sweep.test.sh`
(`jev-*` cases: disabled, identical output, yes/no, cap, 429, episode dedupe,
key redaction, sanitized state, timeout, report, versioned report, neutral
payload, request leak, state facts).

## Delegated waits, retired-model guard, and `--gate` (M-705)

- **Delegated `wait` metadata:** Agents waiting on external facts set card metadata `wait` (`gh-run:<owner/repo>:<run_id>`, `health:<url>#<sha>`, or free text) plus optional `wait_timeout_min` (default `60` from `orch-sweep.json`, overridable via `--config` / `--wait-timeout-min`). A live `wait` satisfies D2 (`satisfied_by.wait`). When met, `--apply` arms a `wait-met` wakeup for the assignee (respecting quota cooling and the 3-day rule) and deletes `wait`. When unmet past `wait_timeout_min` (also applied to unfired native `--until-*` condition wakeups), it enters `leader_queue.overdue_waits` and escalates **once per wait** (`wait_escalated` metadata) to the live `Lead` Role (`71e495e4`); never auto-wakes the Architect Role (Owner decisions 01a24ee3/01a24ee6). Owner waits (`open_asks`, `wait_for_decision`) and stale >=72 h cards are never escalated.
- **`model_not_found` guard:** `classify_failure` classifies retired/missing model errors as `model_not_found`; `propose_driver` routes them to `leader_queue.model_errors` once per `(agent, model)` (`model_error_escalated` on M-86) instead of arming 1-minute retries.
- **`--gate` (read-only) & Jev handover:** `orch-sweep --gate` runs read-only and prints `{should_wake, reasons[], actions[{card, facts, allowed_actions}], counts{}}` with strictly non-prose facts and `allowed_actions` drawn from `["wake", "reassign", "escalate", "noop"]`. A 10-minute host systemd timer runs `--gate` and triggers the `Orchestrating` webhook only when `should_wake` is true.

## Deploy

This repo copy is the source of truth. The tick runs the deployed copy at
`/mnt/workspace/bin/orch-sweep` — copy it there after review, together with the
gate wrapper, config and the prompt text from `tick-prompt-delta.md`:

```sh
# from repo root ddvnguyen/moct:
python3 tools/orch-sweep/test_orch_sweep_m927.py
bash tools/orch-sweep/orch-sweep.test.sh
cp tools/orch-sweep/orch-sweep /mnt/workspace/bin/orch-sweep
cp tools/orch-sweep/orch-sweep-gate /mnt/workspace/bin/orch-sweep-gate
cp tools/orch-sweep/orch-sweep.json /mnt/workspace/bin/orch-sweep.json
# read-only check (no --apply). There is no --dry-run flag: --apply writes.
/mnt/workspace/bin/orch-sweep | python3 -c "import json,sys; d=json.load(sys.stdin); print('leader_ping:', d['v2']['leader_ping']); print('control_plane_errors:', d.get('control_plane_errors'))"
```

`orch-sweep` and `orch-sweep-gate` must be installed **side by side** — the
sweep imports the script next to itself. Do not install them or edit the
autopilot from a build PR: the Leader does that after review. No `.bak-*`
hotfixes; git-first flow.

Rollback: `git checkout <prev> -- tools/orch-sweep/orch-sweep` and reinstall.
Rollback for M-268: remove the trigger paragraph from the Orchestrator
instructions + tick autopilot; the committee stops because no wakeups arrive.
Rollback for M-392: restore the previous script and prompt text; the only v2
state is per-card `wake_budget` metadata, which is inert without the sweep.
