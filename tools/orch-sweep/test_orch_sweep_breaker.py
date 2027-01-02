#!/usr/bin/env python3
"""M-1202 circuit breaker + M-1301 mention path regression tests.

Covers the merged flip5-server-03 hotfixes against the M-1264/M-1301 sweep:
  1. breaker mentions go through the shared mention helper (content-file,
     Claude Arc target / Architect Role while cooling), never `wakeup create`.
  2. one comment per stall: a delivered comment marks the item sent; a second
     collect/flush in the same episode posts nothing, and a blocked comment
     never marks it sent.
  3. ping_leader carries the pending breaker batch in its single mention and
     breaker_flush does not post a second comment; a failed/blocked ping
     attempt also suppresses the same-pass breaker comment.
  4. ARM_REFUSALS records real refusals only: architect and member targets
     make no `wakeup create` and add no ARM_REFUSALS entry; budget-exhausted
     and permission-blocked items reach the breaker once.
  5. stalled architect mentions (M-1301 dedup) are not turned into a breaker
     comment for the same card.

Run: python3 test_orch_sweep_breaker.py  (exit 0 = all pass, TAP output)
No network, no board: all I/O is stubbed.
"""
import importlib.machinery
import importlib.util
import json
import os
import re
from datetime import datetime, timezone

PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "orch-sweep")
loader = importlib.machinery.SourceFileLoader("brk", PATH)
spec = importlib.util.spec_from_loader("brk", loader)
s = importlib.util.module_from_spec(spec)
loader.exec_module(s)

T = datetime(2026, 1, 12, 12, 0, 0, tzinfo=timezone.utc)
ARC = s.CLAUDE_ARC_ID
ARCH = s.ARCHITECT_ROLE_ID
ENG = "01edc3a0-7079-460f-a300-6c979564c141"
NAMES = {
    ARC: {"name": "Claude Arc", "subtype": "role", "archived_at": None, "status": "idle"},
    ARCH: {"name": "Architect", "subtype": "role", "archived_at": None, "status": "idle"},
    ENG: {"name": "Engineer", "subtype": "role", "archived_at": None, "status": "idle"},
}
STATE_PATH = os.path.join(os.getcwd(), ".test-breaker-m1202-%d.json" % os.getpid())
s.BREAKER_STATE = STATE_PATH

npass, nfail = 0, 0


def check(name, cond, detail=""):
    global npass, nfail
    if cond:
        npass += 1
        print(f"ok - {name} :: {detail}")
    else:
        nfail += 1
        print(f"not ok - {name} :: {detail}")


def reset_state():
    try:
        os.remove(STATE_PATH)
    except OSError:
        pass
    s.ARM_REFUSALS.clear()


def comment_env(*, outcome="queued", comment_rc=0, comment_err=""):
    """Fake sh/sh_json for mention comment add and arm_wake metadata."""
    st = {"sh_calls": [], "json_calls": [], "comments": [], "writes": {},
          "wakeup_creates": [], "agent_rows": []}

    def fake_sh(args, timeout=90):
        st["sh_calls"].append(list(args))
        if args[0:4] == ["multica", "issue", "comment", "add"]:
            path = args[args.index("--content-file") + 1]
            body = open(path, encoding="utf-8").read()
            exists = os.path.isfile(path)
            target = None
            m = re.search(r"mention://agent/([0-9a-f-]+)", body)
            if m:
                target = m.group(1)
            st["comments"].append({"card": args[4], "body": body, "file_exists": exists,
                                   "path": path, "target": target})
            if comment_rc != 0:
                return comment_rc, "", comment_err or json.dumps({"error": "comment failed"})
            if outcome == "blocked":
                return 0, json.dumps({"trigger_outcomes": [
                    {"target_type": "agent", "target_id": target,
                     "status": "blocked", "reason_code": "invocation_not_allowed",
                     "message": "mention blocked"}]}), ""
            return 0, json.dumps({"trigger_outcomes": [
                {"target_type": "agent", "target_id": target, "status": "queued"}]}), ""
        if args[0:4] == ["multica", "issue", "metadata", "set"]:
            key = args[args.index("--key") + 1]
            st["writes"][key] = json.loads(args[args.index("--value") + 1])
            return 0, "", ""
        if args[0:4] == ["multica", "issue", "wakeup", "create"]:
            st["wakeup_creates"].append(list(args))
            return 0, json.dumps({"id": "w1"}), ""
        if args[0:3] == ["multica", "agent", "tasks"]:
            return 0, "[]", ""
        raise AssertionError("unexpected sh call: %r" % (args,))

    def fake_sh_json(args, timeout=90):
        st["json_calls"].append(list(args))
        if args[0:4] == ["multica", "issue", "metadata", "get"]:
            key = args[args.index("--key") + 1]
            if key == s.MENTION_MARKER_KEY:
                return {"__error__": "rc=1 key not found"}
            return {"__error__": "rc=1 key not found"}
        if args[0:3] == ["multica", "agent", "tasks"]:
            return []
        raise AssertionError("unexpected sh_json call: %r" % (args,))

    s.sh = fake_sh
    s.sh_json = fake_sh_json
    s.read_wake_budget = lambda cid: ({}, "absent")
    st["budget_writes"] = []

    def fake_write_budget(cid, b):
        st["budget_writes"].append(dict(b))
        return True, None

    s.write_wake_budget = fake_write_budget
    return st


def pending_state():
    return {"sent": {}, "pending": {
        "budget-exhausted:M-7:2026-01-12":
            "M-7: wake budget used up today, resume or unblock it"}}


# ------------------------------------------- 1. breaker mention via the new path
reset_state()
st = comment_env()
brk = {"state": pending_state(), "health": {"queued": 0}, "stuck": ["M-7"]}
res = s.breaker_flush(brk, T, True, {}, NAMES, carrier="M-86")
check("breaker-mention-uses-content-file-and-helper",
      res.get("sent") is True and len(st["comments"]) == 1
      and st["comments"][0]["target"] == ARC
      and st["comments"][0]["file_exists"] is True
      and not os.path.exists(st["comments"][0]["path"])
      and st["wakeup_creates"] == []
      and any("--content-file" in c for c in st["sh_calls"])
      and st["comments"][0]["card"] == "M-86",
      json.dumps(res))
check("breaker-mention-body-carries-line",
      "M-7: wake budget used up today" in st["comments"][0]["body"], st["comments"][0]["body"])
check("breaker-mention-marks-sent",
      "budget-exhausted:M-7:2026-01-12" in brk["state"]["sent"]
      and brk["state"]["pending"] == {}, str(brk["state"]))
check("breaker-state-written",
      os.path.isfile(STATE_PATH), STATE_PATH)

# Architect Role while Claude Arc is cooling: still a mention, never wakeup create
reset_state()
st = comment_env()
cooling = {ARC: {"state": "cooling", "cooldown_until": "2026-01-12T18:00:00Z"}}
res = s.notify_leader("M-86", "breaker line", T, cooling, NAMES, card="M-86")
check("breaker-cools-to-architect-mention",
      res.get("ok") is True and res.get("agent") == ARCH
      and len(st["comments"]) == 1 and st["comments"][0]["target"] == ARCH
      and st["wakeup_creates"] == [], str(res))

# Blocked dispatch reports its reason and leaves the item pending
reset_state()
st = comment_env(outcome="blocked")
brk = {"state": pending_state(), "health": {}, "stuck": ["M-7"]}
res = s.breaker_flush(brk, T, True, {}, NAMES, carrier="M-86")
check("breaker-blocked-mention-not-sent",
      res.get("sent") is False and "invocation_not_allowed" in str(res.get("error"))
      and "budget-exhausted:M-7:2026-01-12" in brk["state"]["pending"]
      and brk["state"]["sent"] == {}, str(res))

# ------------------------------------------- 2. no second comment for same stall
reset_state()
st = comment_env()
st["wakeup_creates"] = []
# first stall -> one comment
brk = {"state": {}, "health": {}, "stuck": []}
brk["state"] = {"sent": {}, "pending": {}}
s.write_breaker_state({"sent": {}, "pending": {}})
refusals = [{"card": "M-7", "refused": "budget-exhausted"}]
brk = s.breaker_collect(T, refusals, [], [], [], task_rows=[])
out1 = s.breaker_flush(brk, T, True, {}, NAMES, carrier="M-86")
check("breaker-first-stall-comments-once",
      out1.get("sent") is True and len(st["comments"]) == 1, str(out1) + str(st["comments"]))
# same stall again in the same episode -> no new pending, no second comment
brk2 = s.breaker_collect(T, refusals, [], [], [], task_rows=[])
out2 = s.breaker_flush(brk2, T, True, {}, NAMES, carrier="M-86")
check("breaker-same-stall-no-second-comment",
      len(st["comments"]) == 1 and out2.get("would_send") is False
      and brk2["state"]["pending"] == {}, str(out2) + str(st["comments"]))

# ------------------------------------------- 3. ping_leader + breaker share one mention
def ping_env(breaker_state, issue_status="in_progress"):
    st = comment_env()
    st["arm_state"] = {}
    issues = [{"id": "epic", "identifier": s.LEADER_CARD, "status": issue_status,
               "last_activity_at": "2026-01-12T11:50:00Z"}]
    queue = {"owner_asks": [{"cluster": "PR#1", "cards": ["M-7"]}], "decisions": [],
             "plans": [], "reassign": [], "verdicts": [], "cut_next": [],
             "overdue_waits": [], "model_errors": [], "member_held": [],
             "mention_stalled": [], "items": 1}

    def fake_sh_json(args, timeout=90):
        if args[0:4] == ["multica", "issue", "metadata", "get"]:
            key = args[args.index("--key") + 1]
            if key == s.LEADER_QUEUE_ARM_KEY:
                if not st["arm_state"]:
                    return {"__error__": "rc=1 key not found"}
                return {"value": json.dumps(st["arm_state"])}
        if args[0:3] == ["multica", "agent", "tasks"]:
            return []
        raise AssertionError("unexpected sh_json call: %r" % (args,))

    orig = s.sh_json
    s.sh_json = fake_sh_json
    s.card_wakeups = lambda cid: []
    s.write_leader_arm = lambda card_id, state: (st["arm_state"].update(state) or True, None)
    return st, issues, queue, orig


reset_state()
st, issues, queue, _ = ping_env({})
brk = {"state": pending_state(), "health": {}, "stuck": ["M-7"]}
ping = s.ping_leader(queue, issues, T, True, {}, NAMES, breaker=brk)
flushed = s.breaker_flush(brk, T, True, {}, NAMES, carrier=s.LEADER_CARD)
check("ping-carries-breaker-in-one-comment",
      ping.get("arm") is True and len(st["comments"]) == 1
      and "Circuit breaker:" in st["comments"][0]["body"]
      and "M-7: wake budget used up today" in st["comments"][0]["body"]
      and st["wakeup_creates"] == []
      and brk.get("sent_with_ping") is True
      and brk["state"]["pending"] == {}
      and flushed.get("sent") is True and flushed.get("would_send") is False
      and len(st["comments"]) == 1,
      json.dumps({"ping": ping.get("reason"), "flush": flushed,
                  "comments": len(st["comments"])}))

# blocked ping mention: breaker_flush must not post a second comment in the same pass
reset_state()
st, issues, queue, _ = ping_env({})
st_comment = comment_env(outcome="blocked")
# rewire only comment add to blocked while keeping arm-state stub
st["comments"] = st_comment["comments"]
st["sh_calls"] = st_comment["sh_calls"]
brk = {"state": pending_state(), "health": {}, "stuck": ["M-7"]}
ping = s.ping_leader(queue, issues, T, True, {}, NAMES, breaker=brk)
flushed = s.breaker_flush(brk, T, True, {}, NAMES, carrier=s.LEADER_CARD)
check("ping-blocked-attempt-suppresses-second-comment",
      ping.get("arm") is False and brk.get("ping_attempted") is True
      and len(st["comments"]) == 1
      and flushed.get("reason") == "carried-by-ping"
      and "budget-exhausted:M-7:2026-01-12" in brk["state"]["pending"],
      json.dumps({"ping": ping.get("reason"), "flush": flushed,
                  "comments": len(st["comments"])}))

# ------------------------------------------- 4. ARM_REFUSALS with new mention path
reset_state()
st = comment_env()

# architect target: mention, no wakeup create, no ARM_REFUSALS
act = s.arm_wake("M-8", "i8", "resume", ["--after", "1m"], True, 6, T,
                 agent_id=ARC, assignee_type="agent", status="in_progress", names=NAMES)
check("arm-architect-mention-no-wakeup-no-refusal",
      act.get("armed") is True and act.get("wakeup_kind") == "mention"
      and st["wakeup_creates"] == [] and len(st["comments"]) == 1
      and s.ARM_REFUSALS == [], str(act) + str(s.ARM_REFUSALS))

# member target: no wakeup create, no mention, no ARM_REFUSALS
st2 = comment_env()
act = s.arm_wake("M-9", "i9", "resume", ["--after", "1m"], True, 6, T,
                 agent_id="member-1", assignee_type="member", status="in_progress", names=NAMES)
check("arm-member-no-wakeup-no-refusal",
      act.get("member_held") is True and st2["wakeup_creates"] == []
      and st2["comments"] == [] and s.ARM_REFUSALS == [], str(act))

# budget-exhausted: refusal recorded once, breaker mentions it once
reset_state()
s.ARM_REFUSALS.clear()

# simulate budget used up through arm_wake's refusal path
st3 = comment_env()
s.read_wake_budget = lambda cid: ({"d": s.budget_day(T), "n": 6}, None)
act = s.arm_wake("M-10", "i10", "resume", ["--after", "1m"], True, 6, T,
                 agent_id=ARC, assignee_type="agent", status="in_progress", names=NAMES)
check("arm-budget-refusal-recorded",
      act.get("refused") == "budget-exhausted" and len(s.ARM_REFUSALS) == 1
      and s.ARM_REFUSALS[0].get("card") == "M-10"
      and st3["wakeup_creates"] == [] and st3["comments"] == [], str(act))
brk = s.breaker_collect(T, s.ARM_REFUSALS, [], [], [], task_rows=[])
st4 = comment_env()
out = s.breaker_flush(brk, T, True, {}, NAMES, carrier="M-86")
check("breaker-picks-arm-refusal-once",
      out.get("sent") is True and len(st4["comments"]) == 1
      and "M-10: wake budget used up today" in st4["comments"][0]["body"],
      str(out) + str(st4["comments"]))

# permission-blocked escalation (M-1301 reason) reaches the breaker
reset_state()
st5 = comment_env()
esc = [{"card": "M-11", "cause": "resume", "reason": "permission-blocked",
        "escalate": True, "error": "worker agents cannot call issue_wakeup create"}]
brk = s.breaker_collect(T, [], esc, [], [], task_rows=[])
out = s.breaker_flush(brk, T, True, {}, NAMES, carrier="M-86")
check("breaker-picks-permission-blocked-escalation",
      out.get("sent") is True and len(st5["comments"]) == 1
      and "M-11: wakeup refused by the platform" in st5["comments"][0]["body"],
      str(out) + str(st5["comments"]))

# stalled architect mention (marker > 6h) is not a breaker refusal item
reset_state()
st6 = comment_env()
old_marker = {"status": "in_progress", "assignee_id": ARC,
              "at": "2026-01-12T04:00:00Z"}

def marker_sh_json(args, timeout=90):
    if args[0:4] == ["multica", "issue", "metadata", "get"]:
        if args[args.index("--key") + 1] == s.MENTION_MARKER_KEY:
            return {"value": json.dumps(old_marker)}
    raise AssertionError("unexpected sh_json call: %r" % (args,))

s.sh_json = marker_sh_json
act = s.arm_wake("M-12", "i12", "resume", ["--after", "1m"], True, 6, T,
                 agent_id=ARC, assignee_type="agent", status="in_progress", names=NAMES)
check("arm-stalled-mention-no-second-comment-no-refusal",
      act.get("mention_stalled") is True and act.get("armed") is False
      and st6["comments"] == [] and st6["wakeup_creates"] == []
      and s.ARM_REFUSALS == [], str(act))

try:
    os.remove(STATE_PATH)
except OSError:
    pass

print(f"\n# passed={npass} failed={nfail}")
raise SystemExit(1 if nfail else 0)
