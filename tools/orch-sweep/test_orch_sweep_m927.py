#!/usr/bin/env python3
"""M-927 regression tests for orch-sweep live Role resolution, parked_owner_waits,
incomplete_turns persistence, and control_plane_errors self-diagnostics.

Run: python3 test_orch_sweep_m927.py  (exit 0 = all pass, TAP output)
No network, no board: all I/O fns are stubbed or use pure helpers with
injected rosters/histories.
"""
import importlib.machinery
import importlib.util
import os
import sys
from datetime import datetime, timezone

PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "orch-sweep")
loader = importlib.machinery.SourceFileLoader("m927", PATH)
spec = importlib.util.spec_from_loader("m927", loader)
s = importlib.util.module_from_spec(spec)
loader.exec_module(s)

T = datetime(2026, 12, 16, 5, 0, 0, tzinfo=timezone.utc)
LIVE_LEAD = "3e67fb09-e6c5-49c3-9e63-14c3b2f14a32"
LIVE_ENG = "01edc3a0-7079-460f-a300-6c979564c141"
LIVE_ARCH = "ce07ea4f-d46b-4a5c-9c83-f08ab16b84a9"
ARCHIVED_LEAD = "2bd96ccd-0e7a-48cb-96d4-4e90f334b6fe"

npass, nfail = 0, 0


def check(name, cond, detail=""):
    global npass, nfail
    if cond:
        npass += 1
        print(f"ok - {name} :: {detail}")
    else:
        nfail += 1
        print(f"not ok - {name} :: {detail}")


LIVE_NAMES = {
    LIVE_LEAD: {"name": "Lead", "subtype": "role", "archived_at": None, "status": "idle"},
    LIVE_ENG: {"name": "Engineer", "subtype": "role", "archived_at": None, "status": "working"},
    LIVE_ARCH: {"name": "Architect", "subtype": "role", "archived_at": None, "status": "working"},
    "b70d1cb9-97c9-41f4-a78e-d6be562b2866": {
        "name": "Freebuff Engineer", "subtype": "agent",
        "archived_at": None, "status": "idle",
        "implements_role_id": LIVE_ENG},
    ARCHIVED_LEAD: {"name": "Lead", "subtype": "agent",
                    "archived_at": "2026-12-09T17:07:30Z", "status": "working"},
    "7895c8ca-aed6-461e-9fea-a115b2681872": {
        "name": "Opus Architect", "subtype": "agent",
        "archived_at": "2026-12-02T15:43:58Z", "status": "idle"},
}

# (b) dynamic Role resolution rejects archived IDs, selects live Lead Role
resolved = s.resolve_live_roles(LIVE_NAMES)
check("b-resolve-live-lead", resolved.get("Lead") == LIVE_LEAD, str(resolved))
check("b-resolve-live-eng", resolved.get("Engineer") == LIVE_ENG, str(resolved))
check("b-resolve-live-arch", resolved.get("Architect") == LIVE_ARCH, str(resolved))
check("b-archived-excluded",
      ARCHIVED_LEAD not in resolved.values()
      and "7895c8ca-aed6-461e-9fea-a115b2681872" not in resolved.values(),
      str(resolved))
check("b-is-live-archived-false",
      s.is_live_agent(ARCHIVED_LEAD, LIVE_NAMES) is False, "archived->False")
check("b-is-live-deleted-false",
      s.is_live_agent("9ecc1dde-1c4b-4f58-a9ef-1fcf59fb8545", LIVE_NAMES) is False,
      "deleted (absent)->False")
check("b-is-live-lead-true",
      s.is_live_agent(LIVE_LEAD, LIVE_NAMES) is True, "live->True")
check("b-live-lead-pool-first",
      s.live_lead_pool(LIVE_NAMES)[0] == LIVE_LEAD
      and ARCHIVED_LEAD not in s.live_lead_pool(LIVE_NAMES)
      and "9ecc1dde-1c4b-4f58-a9ef-1fcf59fb8545" not in s.live_lead_pool(LIVE_NAMES),
      str(s.live_lead_pool(LIVE_NAMES)))
check("b-pick-live-lead",
      s.pick_escalation_agent({"items": 1}, T, {}, names=LIVE_NAMES) == LIVE_LEAD,
      str(s.pick_escalation_agent({"items": 1}, T, {}, names=LIVE_NAMES)))
arch_names = {LIVE_LEAD: {"name": "Lead", "subtype": "role",
                          "archived_at": "2026-12-09T00:00:00Z", "status": "archived"}}
check("b-pick-none-when-archived",
      s.pick_escalation_agent({"items": 1}, T, {}, names=arch_names) is None,
      "archived Lead -> None (no-live-leader)")
check("b-live-engineer-pool-filters",
      "b70d1cb9-97c9-41f4-a78e-d6be562b2866" in s.live_engineer_pool(LIVE_NAMES)
      and "934934a4-5f72-4fb4-a73a-f8f33940e271" not in s.live_engineer_pool(LIVE_NAMES),
      str(s.live_engineer_pool(LIVE_NAMES)))

# (a) answered blocked ask/plan run does not suppress stalled card
# answered ask: newer completed run with question_answer after blocked park
runs_answered = [
    {"id": "new1", "status": "completed", "completed_at": "2026-12-16T04:00:00Z",
     "trigger_evidence_kind": "question_answer",
     "attribution": {"evidence": {"kind": "question_answer", "ref_id": "q1"}}},
    {"id": "old1", "status": "blocked", "completed_at": None,
     "trigger_evidence_kind": None,
     "attribution": {"evidence": {"kind": "question_answer", "ref_id": "q1"}}},
]
check("a-answered-ask-superseded",
      s.parked_owner_waits(runs_answered, open_questions=0) == [],
      str(s.parked_owner_waits(runs_answered, open_questions=0)))
# open ask: blocked park with live question card
runs_open = [
    {"id": "old1", "status": "blocked", "completed_at": None,
     "trigger_evidence_kind": None,
     "attribution": {"evidence": {"kind": "question_answer", "ref_id": "q1"}}},
]
check("a-open-ask-kept",
      len(s.parked_owner_waits(runs_open, open_questions=1)) == 1,
      str(s.parked_owner_waits(runs_open, open_questions=1)))
# native ask: open_questions (legacy count) never reaps a parked native ask,
# because `multica question list` cannot see native ask cards. (M-927 review #3)
check("a-stale-park-not-reaped",
      len(s.parked_owner_waits(runs_open, open_questions=0)) == 1,
      str(s.parked_owner_waits(runs_open, open_questions=0)))
# answered plan verdict
runs_verdict = [
    {"id": "new1", "status": "completed", "completed_at": "2026-12-16T04:00:00Z",
     "trigger_evidence_kind": "plan_verdict",
     "attribution": {"evidence": {"kind": "plan_verdict", "ref_id": "p1"}}},
    {"id": "old1", "status": "blocked", "completed_at": None,
     "trigger_evidence_kind": None,
     "attribution": {"evidence": {"kind": "plan_verdict", "ref_id": "p1"}}},
]
check("a-answered-verdict-superseded",
      s.parked_owner_waits(runs_verdict, open_questions=None) == [],
      str(s.parked_owner_waits(runs_verdict, open_questions=None)))
# M-920 pattern: newer completed run (any) after blocked park supersedes
runs_m920 = [
    {"id": "new1", "status": "completed", "completed_at": "2026-12-16T04:00:00Z",
     "trigger_evidence_kind": "issue_assignment",
     "attribution": {"evidence": {"kind": "issue_assignment"}}},
    {"id": "old1", "status": "blocked", "completed_at": None,
     "trigger_evidence_kind": None,
     "attribution": {"evidence": {"kind": "question_answer", "ref_id": "q9"}}},
]
check("a-m920-newer-completed-supersedes",
      s.parked_owner_waits(runs_m920, open_questions=None) == [],
      str(s.parked_owner_waits(runs_m920, open_questions=None)))

# (c) incomplete_turns does not mark failed/unexecuted reruns as processed
state = {"last_sweep_at": "2026-12-15T00:00:00Z",
         "processed_run_ids": [], "counts": {}}
issues = [{"id": "iid1", "identifier": "M-1",
           "status": "in_progress", "assignee_id": "aid1"}]
hist = [{"id": "r1", "status": "completed",
         "started_at": "2026-12-15T01:00:00Z",
         "completed_at": "2026-12-15T02:00:00Z", "agent_id": "aid1"}]
res = s.classify_incomplete_turns(
    issues, {"iid1": hist}, {"iid1": []}, {"iid1": []}, {"iid1": []},
    dict(state), t=T, live_waits={})
check("c-dry-run-surfaces-action", len(res["actions"]) == 1,
      str(res["actions"]))
check("c-dry-run-marks-nothing",
      res["state"]["processed_run_ids"] == [] and res["state"]["counts"] == {},
      f"processed={res['state']['processed_run_ids']} counts={res['state']['counts']}")
# arm path: dry-run (apply=False) still marks nothing
s.sh = lambda args, timeout=90: (0, "{\"id\": \"w1\"}", "")
s.wake_refusal = lambda cid: None
s.read_wake_budget = lambda cid: ({}, "absent")
s.write_wake_budget = lambda cid, b: (True, None)
res2 = s.classify_incomplete_turns(
    issues, {"iid1": hist}, {"iid1": []}, {"iid1": []}, {"iid1": []},
    dict(state), t=T, live_waits={}, recovery_armed=False)
armed = s.arm_incomplete_turns_recovery(
    {"actions": list(res2["actions"]), "state": dict(res2["state"])},
    {"iid1": issues[0]}, apply=False, limit=6, t=T)
check("c-arm-dry-run-marks-nothing",
      armed["state"]["processed_run_ids"] == [],
      str(armed["state"]["processed_run_ids"]))
# arm path: a failed wakeup create (rc != 0) leaves processed/counts untouched
res3 = s.classify_incomplete_turns(
    issues, {"iid1": hist}, {"iid1": []}, {"iid1": []}, {"iid1": []},
    dict(state), t=T, live_waits={}, recovery_armed=False)
s.sh = lambda args, timeout=90: (3, "", "permission denied")
failed_arm = s.arm_incomplete_turns_recovery(
    {"actions": list(res3["actions"]), "state": dict(res3["state"])},
    {"iid1": issues[0]}, apply=True, limit=6, t=T)
check("c-failed-arm-marks-nothing",
      failed_arm["state"]["processed_run_ids"] == []
      and failed_arm["state"]["counts"] == {}
      and failed_arm["actions"][0].get("recovery_wake", {}).get("armed") is False,
      str(failed_arm["actions"]))

# (d) control_plane_errors flags no-live-leader, wakeup-create-failed, paused autopilots
errs_nolead = s.build_control_plane_errors(
    [], {"violators": [], "actions": [], "escalations": [],
         "leader_ping": {"reason": "no-live-leader"}},
    arch_names, {"escalation_target": LIVE_LEAD}, {}, T, autopilots=[])
check("d-flags-no-live-leader",
      any(e.get("kind") == "no-live-leader" for e in errs_nolead),
      str(errs_nolead))
v2fail = {"violators": [], "actions": [
    {"card": "M-1", "cause": "resume", "armed": False,
     "error": "rc=3 permission"}],
    "escalations": [{"card": "M-2", "reason": "wakeup-create-failed",
                     "error": "rc=3"}],
    "leader_ping": {"reason": "armed"}}
errs_fail = s.build_control_plane_errors(
    [], v2fail, LIVE_NAMES,
    {"escalation_target": LIVE_LEAD}, {}, T, autopilots=[])
check("d-flags-wakeup-create-failed",
      sum(1 for e in errs_fail if e.get("kind") == "wakeup-create-failed") >= 2,
      str(errs_fail))
paused_rows = [{"id": "1ca35239-dd25-4d8d-acab-afc629cc6145",
               "title": "Leader hourly deep checkup",
               "status": "paused", "pause_reason": "agent_runtime_required"}]
errs_paused = s.build_control_plane_errors(
    [], {"violators": []}, LIVE_NAMES,
    {"escalation_target": LIVE_LEAD}, {}, T, autopilots=paused_rows)
check("d-flags-paused-autopilot",
      any(e.get("kind") == "paused-autopilot" for e in errs_paused),
      str(errs_paused))
# archived-target config
errs_arch = s.build_control_plane_errors(
    [], {"violators": []}, LIVE_NAMES,
    {"escalation_target": ARCHIVED_LEAD}, {}, T, autopilots=[])
check("d-flags-archived-target",
      any(e.get("kind") == "archived-target" for e in errs_arch),
      str(errs_arch))
# resumable hidden
board = [{"card": "M-1", "action": "resumable"},
         {"card": "M-2", "action": "run-live"}]
errs_hidden = s.build_control_plane_errors(
    board, {"violators": [{"card": "M-2"}]}, LIVE_NAMES,
    {"escalation_target": LIVE_LEAD}, {}, T, autopilots=[])
check("d-flags-resumable-hidden",
      any(e.get("kind") == "resumable_hidden_by_ask" for e in errs_hidden),
      str(errs_hidden))
# healthy: no errors
errs_ok = s.build_control_plane_errors(
    [{"card": "M-1", "action": "run-live"}],
    {"violators": [], "actions": [], "escalations": [],
     "leader_ping": {"reason": "queue-empty"}},
    LIVE_NAMES, {"escalation_target": LIVE_LEAD,
                 "escalation_fallback": LIVE_LEAD},
    {}, T, autopilots=[])
check("d-healthy-empty", errs_ok == [], str(errs_ok))

print(f"\n# passed={npass} failed={nfail}")
sys.exit(0 if nfail == 0 else 1)
