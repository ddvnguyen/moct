#!/usr/bin/env python3
"""M-1264 regression tests for orch-sweep wait-met accounting of refused wakes.

Before M-1264 a wait-met card whose wakeup was refused (permission-blocked) or
whose create failed was silently counted as covered: no escalation, and the
violator loop's second chance never re-woke it. Now:

  * wake_result_accounting() classifies one arm_wake result;
  * the wait-met loop (normal + cooldown branches) escalates refusals/failures,
    records them in wait_refused_cards, and leaves the card uncovered;
  * the violator loop skips those cards so they are never woken/escalated twice;
  * build_control_plane_errors surfaces both escalation reasons.

Run: python3 test_orch_sweep_m1264.py  (exit 0 = all pass, TAP output)
No network, no board: all I/O fns are stubbed; sweep_v2 runs on fake facts.
"""
import importlib.machinery
import importlib.util
import os
from datetime import datetime, timedelta, timezone

PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "orch-sweep")
loader = importlib.machinery.SourceFileLoader("m1264", PATH)
spec = importlib.util.spec_from_loader("m1264", loader)
s = importlib.util.module_from_spec(spec)
loader.exec_module(s)

T = datetime(2026, 1, 12, 12, 0, 0, tzinfo=timezone.utc)
CARD = "M-1264"
WID = "uuid-" + CARD
ENG = "eng-1"

npass, nfail = 0, 0


def check(name, cond, detail=""):
    global npass, nfail
    if cond:
        npass += 1
        print(f"ok - {name} :: {detail}")
    else:
        nfail += 1
        print(f"not ok - {name} :: {detail}")


# ---------------------------------------------------------------- (a) unit
# wake_result_accounting: one arm_wake result in, escalation-or-None out.
check("a-armed-none",
      s.wake_result_accounting(CARD, {"armed": True, "wakeup_kind": "condition"}) is None)
check("a-dryrun-none",
      s.wake_result_accounting(CARD, {"armed": False, "dry_run": True}) is None)

ref = s.wake_result_accounting(CARD, {
    "armed": False, "refused": "permission-blocked", "cause": "wait-met",
    "escalate": True, "escalation_logged": True, "budget_before": 3})
check("a-refused-reason",
      bool(ref) and ref.get("reason") == "permission-blocked" and ref.get("card") == CARD,
      str(ref))
check("a-refused-fields",
      bool(ref) and ref.get("cause") == "wait-met" and ref.get("escalate") is True
      and ref.get("logged") is True and ref.get("budget_before") == 3, str(ref))

fail = s.wake_result_accounting(CARD, {"armed": False, "error": "gh: HTTP 500"})
check("a-create-failed",
      bool(fail) and fail.get("reason") == "wakeup-create-failed"
      and fail.get("card") == CARD and fail.get("error") == "gh: HTTP 500", str(fail))

nd = s.wake_result_accounting(CARD, "gh: HTTP 403 forbidden")
check("a-non-dict-is-failure",
      bool(nd) and nd.get("reason") == "wakeup-create-failed"
      and "403" in str(nd.get("error")), str(nd))


# ------------------------------------------------------- (b) sweep_v2 harness
def run_sweep(arm_result, *, cooling_until=None, apply=False, as_violator=True):
    """One sweep_v2 pass over a single wait-met in_progress card with every
    I/O function stubbed. Returns (v2_out, arm_wake_calls, clear_wait_calls)."""
    issue = {"id": "issue-1", "identifier": CARD, "status": "in_progress",
             "assignee_id": ENG,
             "last_activity_at": (T - timedelta(minutes=2)).isoformat()}
    fact = {"card": CARD, "id": WID, "status": "in_progress",
            "assignee_id": ENG, "assignee_type": "agent",
            "idle_min": 5, "stale": False, "active_run": None, "open_asks": 0,
            "prs": [], "owner_wait_kinds": [], "no_tick": False,
            "wait_eval": {"state": "met", "spec": "--until-status done",
                          "detail": "owner replied"}}
    viol = []
    if as_violator:
        viol = [{"card": CARD, "status": "in_progress", "assignee_id": ENG,
                 "idle_min": 5,
                 "proposed": {"action": "wake", "cause": "resume",
                              "flags": ["--after", "1m"]}}]
    calls, clear_calls = [], []

    def fake_collect(i, *a, **kw):
        return dict(fact)

    def fake_inv(f, scope_total=None):
        return {"checked": len(f), "scope": scope_total or len(f),
                "satisfied_by": {}, "violators": [dict(v) for v in viol]}

    def fake_arm(card, wid, cause, flags, ap, lim, t, **kw):
        calls.append({"card": card, "cause": cause, "flags": list(flags or []),
                      "apply": ap, "agent_id": kw.get("agent_id")})
        return dict(arm_result) if isinstance(arm_result, dict) else arm_result

    def fake_clear(cid):
        clear_calls.append(cid)
        return True, {}

    def fake_sh(args, timeout=90):
        if args[0:3] == ["multica", "agent", "tasks"]:
            return 0, "[]", ""
        raise AssertionError("unexpected shell call in test: %r" % (args,))

    s.collect_v2_facts = fake_collect
    s.build_invariant = fake_inv
    s.arm_wake = fake_arm
    s.ping_leader = lambda *a, **k: {"arm": False, "items": 0, "reason": "stub"}
    s.resolve_standing_cards = lambda scfg=None: {"M-86"}
    s.load_sweep_config = lambda path=None: {}
    s.clear_wait_metadata = fake_clear
    s.sh = fake_sh
    s.read_breaker_state = lambda: {"sent": {}, "pending": {}}
    s.write_breaker_state = lambda st: None
    s.notify_leader = lambda *a, **k: {"ok": True, "agent": s.CLAUDE_ARC_ID, "armed": True}

    agent_row = {}
    if cooling_until:
        agent_row = {ENG: {"cooldown_until": cooling_until.isoformat(),
                           "state": "ok"}}
    out = s.sweep_v2([issue], T, {}, [], apply, 6, 40, agent_row, [], {})
    return out, calls, clear_calls


# (b1) armed wake: covers the card, no escalation, wait metadata cleared.
out, calls, clears = run_sweep({"armed": True, "wakeup_kind": "condition"})
check("b1-armed-one-waitmet-call",
      len(calls) == 1 and calls[0]["cause"] == "wait-met", str(calls))
check("b1-armed-no-escalation", out["escalations"] == [], str(out["escalations"]))
check("b1-armed-covers",
      out["covered"].get(CARD) == "wakeup:wait-met", str(out["covered"]))
check("b1-armed-no-post-violators", out["violators_after"] == [],
      str(out["violators_after"]))
check("b1-dryrun-keeps-wait",
      clears == [] and out["wait_actions"][0].get("wait_cleared") is False,
      f"clears={clears} wa={out['wait_actions']}")

# (b1b) apply=True: an armed wait-met wake clears the wait metadata.
out, calls, clears = run_sweep({"armed": True, "wakeup_kind": "condition"},
                               apply=True)
check("b1b-armed-apply-clears-wait",
      clears == [WID] and out["wait_actions"][0].get("wait_cleared") is True,
      f"clears={clears} wa={out['wait_actions']}")

# (b2) dry-run wake counts as delivered (never escalates).
out, calls, clears = run_sweep({"armed": False, "dry_run": True})
check("b2-dryrun-covers-no-escalation",
      out["covered"].get(CARD) == "wakeup:wait-met" and out["escalations"] == []
      and clears == [], str(out))

# (b3) refused wake: escalates once, does NOT cover, violator loop must not
# re-wake (still exactly one arm_wake call) and must not double-escalate.
out, calls, clears = run_sweep({
    "armed": False, "refused": "permission-blocked", "cause": "wait-met",
    "escalate": True, "escalation_logged": True, "budget_before": 2})
esc = out["escalations"]
check("b3-refused-escalates-once",
      len(esc) == 1 and esc[0].get("reason") == "permission-blocked"
      and esc[0].get("card") == CARD, str(esc))
check("b3-refused-flags",
      bool(esc) and esc[0].get("escalate") is True and esc[0].get("logged") is True
      and esc[0].get("budget_before") == 2, str(esc))
check("b3-refused-not-covered", CARD not in out["covered"], str(out["covered"]))
check("b3-refused-stays-violator", out["violators_after"] == [CARD],
      str(out["violators_after"]))
check("b3-refused-single-wake-attempt", len(calls) == 1, str(calls))

# (b4) failed create: escalates with reason wakeup-create-failed + error text.
out, calls, clears = run_sweep({"armed": False, "error": "gh: HTTP 500"})
esc = out["escalations"]
check("b4-failed-escalation",
      len(esc) == 1 and esc[0].get("reason") == "wakeup-create-failed"
      and "500" in str(esc[0].get("error")), str(esc))
check("b4-failed-not-covered",
      CARD not in out["covered"] and out["violators_after"] == [CARD]
      and len(calls) == 1, str(out))

# (b5) apply=True: refusal never clears the wait metadata; armed still does.
out, calls, clears = run_sweep(
    {"armed": False, "refused": "permission-blocked"}, apply=True)
check("b5-refused-apply-keeps-wait",
      clears == [] and out["wait_actions"][0].get("wait_cleared") is False,
      f"clears={clears} wa={out['wait_actions']}")


# (c) cooldown branch of the wait-met loop.
CU = T + timedelta(minutes=30)  # reset_min = 30 + 1 + 2 = 33 <= 1440 -> wake
out, calls, clears = run_sweep(
    {"armed": False, "refused": "permission-blocked", "cause": "cooldown"},
    cooling_until=CU)
check("c1-cooldown-refused-wake-cause",
      len(calls) == 1 and calls[0]["cause"] == "cooldown"
      and "--after" in calls[0]["flags"], str(calls))
check("c1-cooldown-refused-escalates",
      len(out["escalations"]) == 1
      and out["escalations"][0].get("reason") == "permission-blocked",
      str(out["escalations"]))
check("c1-cooldown-refused-uncovered",
      CARD not in out["covered"] and out["violators_after"] == [CARD],
      str(out))

out, calls, clears = run_sweep({"armed": True, "wakeup_kind": "condition"},
                               cooling_until=CU)
check("c2-cooldown-armed-covers",
      out["covered"].get(CARD) == "wakeup:wait-met" and out["escalations"] == []
      and len(calls) == 1, str(out))

# Cooldown far past the wake cap routes to reassign instead of waking; the
# card is driven by the route itself, so it must still count as covered and
# must not escalate.
out, calls, clears = run_sweep({"armed": True},
                               cooling_until=T + timedelta(minutes=3000))
check("c3-cooldown-reassign-no-wake",
      len(calls) == 0
      and out["wait_actions"] and out["wait_actions"][0].get("action") == "reassign-cooling",
      str(out["wait_actions"]))
check("c3-cooldown-reassign-covers",
      out["covered"].get(CARD) == "wakeup:wait-met" and out["escalations"] == [],
      str(out))


# (d) control-plane surfacing.
v2 = {"actions": [], "escalations": [
    {"card": "M-1", "cause": "wait-met", "reason": "permission-blocked",
     "escalate": True, "logged": True, "budget_before": 0},
    {"card": "M-2", "cause": "wait-met", "reason": "wakeup-create-failed",
     "error": "boom"}],
    "violators": [], "covered": {}, "leader_ping": {}, "wait_actions": [],
    "overdue_waits": [], "model_errors": []}
errs = s.build_control_plane_errors([], v2, {}, {}, agent_row={}, t=T,
                                    autopilots=[])
kinds = {e.get("kind") for e in errs}
check("d1-permission-blocked-surfaced", "permission-blocked" in kinds, str(errs))
check("d1-create-failed-surfaced", "wakeup-create-failed" in kinds, str(errs))

healthy = {"actions": [{"card": "M-3", "armed": True}], "escalations": [],
           "violators": [], "covered": {}, "leader_ping": {}, "wait_actions": [],
           "overdue_waits": [], "model_errors": []}
errs2 = s.build_control_plane_errors([], healthy, {}, {}, agent_row={}, t=T,
                                     autopilots=[])
kinds2 = {e.get("kind") for e in errs2}
check("d2-healthy-no-wake-errors",
      "permission-blocked" not in kinds2 and "wakeup-create-failed" not in kinds2,
      str(errs2))

print(f"# passed={npass} failed={nfail}")
raise SystemExit(1 if nfail else 0)
