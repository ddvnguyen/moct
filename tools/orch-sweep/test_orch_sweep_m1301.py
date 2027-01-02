#!/usr/bin/env python3
"""M-1301 regression tests for orch-sweep refused-wakeup avoidance.

Covers:
  1. Mention helper + arm_wake: architect-tier targets (Claude Arc / Architect
     Role) get one @mention comment instead of wakeup create; delivered mention
     returns armed=True wakeup_kind=mention; blocked dispatch returns armed=False
     with its reason; per-(card,status,assignee) dedup; stalled-after-6h goes to
     the Leader queue with no second comment; member-held cards never wake.
  2. ping_leader: architect-tier lead is mentioned on the same carrier card via
     the shared helper, keeping the queue-signature 6 h gate and the
     LEADER_PING_MIN spacing from leader_queue_arm; blocked mention fails.
  3. member_held queue kind (leader_queue_for / QUEUE_KINDS / identity), plus
     mention_stalled queueing; never a refusal escalation.
  4. Error text + classification: server message extracted before truncating,
     creator refusal classified permission-blocked, carried through escalations
     and surfaced in build_control_plane_errors.

Run: python3 test_orch_sweep_m1301.py  (exit 0 = all pass, TAP output)
No network, no board: all I/O fns are stubbed.
"""
import importlib.machinery
import importlib.util
import json
import os
import re
from datetime import datetime, timedelta, timezone

PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), "orch-sweep")
loader = importlib.machinery.SourceFileLoader("m1301", PATH)
spec = importlib.util.spec_from_loader("m1301", loader)
s = importlib.util.module_from_spec(spec)
loader.exec_module(s)
REAL_ARM_WAKE = s.arm_wake  # later cases stub s.arm_wake

T = datetime(2026, 1, 12, 12, 0, 0, tzinfo=timezone.utc)
ARC = s.CLAUDE_ARC_ID
ARCH = s.ARCHITECT_ROLE_ID
ENG = "01edc3a0-7079-460f-a300-6c979564c141"
NAMES = {
    ARC: {"name": "Claude Arc", "subtype": "role", "archived_at": None, "status": "idle"},
    ARCH: {"name": "Architect", "subtype": "role", "archived_at": None, "status": "idle"},
    ENG: {"name": "Engineer", "subtype": "role", "archived_at": None, "status": "idle"},
}

npass, nfail = 0, 0


def check(name, cond, detail=""):
    global npass, nfail
    if cond:
        npass += 1
        print(f"ok - {name} :: {detail}")
    else:
        nfail += 1
        print(f"not ok - {name} :: {detail}")


# ------------------------------------------------------------ shared harnesses
def arm_env(*, marker=None, comment_behavior="queued", wakeup_result=None):
    """Stub every I/O function arm_wake/post_mention touches."""
    st = {"json_calls": [], "sh_calls": [], "comments": [], "files": [], "writes": {},
          "budget_writes": [], "wakeup_creates": []}

    def fake_sh_json(args, timeout=90):
        st["json_calls"].append(list(args))
        if args[0:4] == ["multica", "issue", "metadata", "get"]:
            key = args[args.index("--key") + 1]
            if key == s.MENTION_MARKER_KEY:
                if marker is None:
                    return {"__error__": "rc=1 key not found"}
                return {"value": json.dumps(marker)}
        raise AssertionError("unexpected sh_json call: %r" % (args,))

    def fake_sh(args, timeout=90):
        st["sh_calls"].append(list(args))
        if args[0:4] == ["multica", "issue", "comment", "add"]:
            path = args[args.index("--content-file") + 1]
            ok_file = os.path.isfile(path)
            body = open(path, encoding="utf-8").read() if ok_file else ""
            st["comments"].append({"card": args[4], "body": body, "path": path, "exists": ok_file})
            st["files"].append(path)
            target = None
            m = re.search(r"mention://agent/([0-9a-f-]+)", body)
            if m:
                target = m.group(1)
            if comment_behavior == "blocked":
                return 0, json.dumps({"trigger_outcomes": [
                    {"target_type": "agent", "target_id": target,
                     "status": "blocked", "reason_code": "invocation_not_allowed",
                     "message": "worker agents cannot call issue_wakeup create"}]}), ""
            if comment_behavior == "blocked-no-target":
                return 0, json.dumps({"trigger_outcomes": [
                    {"status": "blocked", "reason_code": "invocation_not_allowed"}]}), ""
            if comment_behavior == "rc_error":
                return 3, "", json.dumps({"error": "permission denied: cannot mention"})
            return 0, json.dumps({"trigger_outcomes": [
                {"target_type": "agent", "target_id": target, "status": "queued"}]}), ""
        if args[0:4] == ["multica", "issue", "metadata", "set"]:
            key = args[args.index("--key") + 1]
            val = args[args.index("--value") + 1]
            st["writes"][key] = json.loads(val)
            return 0, "", ""
        if args[0:4] == ["multica", "issue", "wakeup", "create"]:
            st["wakeup_creates"].append(list(args))
            if wakeup_result is not None:
                return wakeup_result
            return 0, json.dumps({"id": "w1"}), ""
        raise AssertionError("unexpected sh call: %r" % (args,))

    s.sh_json = fake_sh_json
    s.sh = fake_sh
    s.read_wake_budget = lambda cid: ({}, "absent")

    def fake_write_budget(cid, b):
        st["budget_writes"].append(dict(b))
        return True, None
    s.write_wake_budget = fake_write_budget
    return st


def ping_env(*, issues, wakeups=None, comment_behavior="queued"):
    st = {"json_calls": [], "sh_calls": [], "comments": [], "files": [],
          "arm_state": {}, "writes": {}, "wakeup_creates": []}

    def fake_sh_json(args, timeout=90):
        st["json_calls"].append(list(args))
        if args[0:4] == ["multica", "issue", "metadata", "get"]:
            key = args[args.index("--key") + 1]
            card = args[4]
            if key == s.LEADER_QUEUE_ARM_KEY:
                val = st["arm_state"].get(card)
                if val is None:
                    return {"__error__": "rc=1 key not found"}
                return {"value": json.dumps(val)}
        if args[0:4] == ["multica", "issue", "get"]:
            return {"__error__": "rc=1 no such issue"}
        raise AssertionError("unexpected sh_json call: %r" % (args,))

    def fake_sh(args, timeout=90):
        st["sh_calls"].append(list(args))
        if args[0:4] == ["multica", "issue", "comment", "add"]:
            path = args[args.index("--content-file") + 1]
            body = open(path, encoding="utf-8").read() if os.path.isfile(path) else ""
            st["comments"].append({"card": args[4], "body": body, "path": path})
            st["files"].append(path)
            target = None
            m = re.search(r"mention://agent/([0-9a-f-]+)", body)
            if m:
                target = m.group(1)
            if comment_behavior == "blocked":
                return 0, json.dumps({"trigger_outcomes": [
                    {"target_type": "agent", "target_id": target,
                     "status": "blocked", "reason_code": "invocation_not_allowed",
                     "message": "worker agents cannot call issue_wakeup create"}]}), ""
            return 0, json.dumps({"trigger_outcomes": [
                {"target_type": "agent", "target_id": target, "status": "queued"}]}), ""
        if args[0:4] == ["multica", "issue", "metadata", "set"]:
            key = args[args.index("--key") + 1]
            card = args[4]
            val = args[args.index("--value") + 1]
            st["writes"][key] = json.loads(val)
            if key == s.LEADER_QUEUE_ARM_KEY:
                st["arm_state"][card] = json.loads(val)
            return 0, "", ""
        if args[0:4] == ["multica", "issue", "wakeup", "create"]:
            st["wakeup_creates"].append(list(args))
            return 0, json.dumps({"id": "lw1"}), ""
        raise AssertionError("unexpected sh call: %r" % (args,))

    s.sh_json = fake_sh_json
    s.sh = fake_sh
    s.card_wakeups = lambda cid: list(wakeups or [])
    s.ACTIVITY = None
    return st


def mkq(card, **overrides):
    q = {k: [] for k in s.QUEUE_KINDS}
    q["decisions"] = [{"card": card, "idle_min": 120}]
    q["items"] = 1
    q.update(overrides)
    return q


# ----------------------------------------------------------- 1. mention helper
check("mention-markup-arc",
      s.mention_markup(ARC, NAMES) == f"[@Claude Arc](mention://agent/{ARC})",
      s.mention_markup(ARC, NAMES))
check("mention-markup-role-fallback",
      "Architect" in s.mention_markup(ARCH, {}) and f"mention://agent/{ARCH}" in s.mention_markup(ARCH, {}),
      s.mention_markup(ARCH, {}))

st = arm_env()
rec = s.post_mention("M-1", "i1", "resume", ARC, False, t=T, names=NAMES)
check("post-mention-dry-run",
      rec.get("armed") is False and rec.get("dry_run") is True
      and rec.get("wakeup_kind") == "mention"
      and f"mention://agent/{ARC}" in rec.get("mention", "")
      and st["sh_calls"] == [], str(rec))

st = arm_env()
rec = s.post_mention("M-1", "i1", "resume", ARC, True, t=T, names=NAMES)
check("post-mention-delivered",
      rec.get("armed") is True and rec.get("wakeup_kind") == "mention"
      and rec.get("mention_target") == ARC
      and rec.get("dispatch_status") == "queued", str(rec))
check("post-mention-content-file",
      len(st["comments"]) == 1 and st["comments"][0]["exists"]
      and f"mention://agent/{ARC}" in st["comments"][0]["body"]
      and "M-1: no live run" in st["comments"][0]["body"], str(st["comments"]))
check("post-mention-file-removed",
      all(not os.path.exists(p) for p in st["files"]),
      str(st["files"]))
check("post-mention-file-not-tmp",
      all(not p.startswith("/tmp") for p in st["files"]), str(st["files"]))

st = arm_env(comment_behavior="blocked")
rec = s.post_mention("M-1", "i1", "resume", ARC, True, t=T, names=NAMES)
check("post-mention-blocked",
      rec.get("armed") is False and rec.get("reason_code") == "invocation_not_allowed"
      and "mention blocked" in str(rec.get("error", ""))
      and "worker agents cannot call issue_wakeup create" in str(rec.get("error", "")),
      str(rec))
check("post-mention-blocked-cleanup",
      all(not os.path.exists(p) for p in st["files"]), str(st["files"]))

st = arm_env(comment_behavior="blocked-no-target")
rec = s.post_mention("M-1", "i1", "resume", ARC, True, t=T, names=NAMES)
check("post-mention-blocked-no-target-field",
      rec.get("armed") is False and rec.get("reason_code") == "invocation_not_allowed",
      str(rec))

st = arm_env(comment_behavior="rc_error")
rec = s.post_mention("M-1", "i1", "resume", ARC, True, t=T, names=NAMES)
check("post-mention-cli-error-extracted",
      rec.get("armed") is False and "permission denied" in str(rec.get("error", "")),
      str(rec))

# ----------------------------------------------------------------- 1b. arm_wake
st = arm_env()
act = s.arm_wake("M-1", "i1", "resume", ["--after", "1m"], True, 6, T,
                 agent_id=ARCH, assignee_type="agent", status="in_progress",
                 names=NAMES)
check("arm-architect-role-redirects-to-arc-mention",
      act.get("armed") is True and act.get("wakeup_kind") == "mention"
      and act.get("mention_target") == ARC
      and act.get("redirected_from_architect") is True
      and st["wakeup_creates"] == [] and len(st["comments"]) == 1
      and f"mention://agent/{ARC}" in st["comments"][0]["body"], str(act))
check("arm-mention-marker-and-budget",
      st["writes"].get(s.MENTION_MARKER_KEY, {}).get("status") == "in_progress"
      and st["writes"].get(s.MENTION_MARKER_KEY, {}).get("assignee_id") == ARCH
      and len(st["budget_writes"]) == 1 and st["budget_writes"][0].get("n") == 1,
      str(st["writes"]) + " " + str(st["budget_writes"]))

st = arm_env()
act = s.arm_wake("M-1", "i1", "resume", ["--after", "1m"], True, 6, T,
                 agent_id=ARC, assignee_type="agent", status="in_progress",
                 names=NAMES)
check("arm-claude-arc-direct-mention",
      act.get("armed") is True and act.get("wakeup_kind") == "mention"
      and act.get("mention_target") == ARC
      and st["wakeup_creates"] == [] and len(st["comments"]) == 1, str(act))

marker_recent = {"status": "in_progress", "assignee_id": ARC,
                 "at": (T - timedelta(hours=2)).strftime("%Y-%m-%dT%H:%M:%SZ")}
st = arm_env(marker=marker_recent)
act = s.arm_wake("M-1", "i1", "resume", ["--after", "1m"], True, 6, T,
                 agent_id=ARC, assignee_type="agent", status="in_progress",
                 names=NAMES)
check("arm-mention-dedup-same-episode",
      act.get("armed") is False and act.get("mention_dedup") is True
      and st["comments"] == [] and st["writes"] == {} and st["budget_writes"] == [],
      str(act))

st = arm_env(marker=marker_recent)
act = s.arm_wake("M-1", "i1", "resume", ["--after", "1m"], True, 6, T,
                 agent_id=ARC, assignee_type="agent", status="agent_review_deploy",
                 names=NAMES)
check("arm-mention-new-status-posts-again",
      act.get("armed") is True and len(st["comments"]) == 1
      and st["writes"].get(s.MENTION_MARKER_KEY, {}).get("status") == "agent_review_deploy",
      str(act))

marker_other_assignee = {"status": "in_progress", "assignee_id": ARCH,
                         "at": (T - timedelta(minutes=30)).strftime("%Y-%m-%dT%H:%M:%SZ")}
st = arm_env(marker=marker_other_assignee)
act = s.arm_wake("M-1", "i1", "resume", ["--after", "1m"], True, 6, T,
                 agent_id=ARC, assignee_type="agent", status="in_progress",
                 names=NAMES)
check("arm-mention-new-assignee-posts-again",
      act.get("armed") is True and len(st["comments"]) == 1, str(act))

marker_stalled = {"status": "in_progress", "assignee_id": ARC,
                  "at": (T - timedelta(hours=7)).strftime("%Y-%m-%dT%H:%M:%SZ")}
st = arm_env(marker=marker_stalled)
act = s.arm_wake("M-1", "i1", "resume", ["--after", "1m"], True, 6, T,
                 agent_id=ARC, assignee_type="agent", status="in_progress",
                 names=NAMES)
check("arm-mention-stalled-6h-no-second-comment",
      act.get("armed") is False and act.get("mention_stalled") is True
      and st["comments"] == [] and st["writes"] == {} and st["budget_writes"] == []
      and act.get("dedup_age_min", 0) >= 360, str(act))

st = arm_env(comment_behavior="blocked")
act = s.arm_wake("M-1", "i1", "resume", ["--after", "1m"], True, 6, T,
                 agent_id=ARC, assignee_type="agent", status="in_progress",
                 names=NAMES)
check("arm-mention-blocked-dispatch",
      act.get("armed") is False and act.get("reason_code") == "invocation_not_allowed"
      and "mention blocked" in str(act.get("error", ""))
      and s.MENTION_MARKER_KEY not in st["writes"] and st["budget_writes"] == [],
      str(act))

st = arm_env()
act = s.arm_wake("M-9", "i9", "resume", ["--after", "1m"], True, 6, T,
                 agent_id="member-1", assignee_type="member", status="in_progress",
                 names=NAMES)
check("arm-member-held-no-wake-no-mention",
      act.get("armed") is False and act.get("member_held") is True
      and st["sh_calls"] == [] and st["json_calls"] == []
      and st["wakeup_creates"] == [] and st["comments"] == [], str(act))

guard_msg = "worker agents cannot call issue_wakeup create: no human originator"
st = arm_env(wakeup_result=(3, "", json.dumps({"error": guard_msg})))
act = s.arm_wake("M-2", "i2", "resume", ["--after", "1m"], True, 6, T,
                 agent_id=ENG, assignee_type="agent", status="in_progress",
                 names=NAMES)
check("arm-creator-refusal-classified-permission-blocked",
      act.get("armed") is False and act.get("refused") == "permission-blocked"
      and act.get("escalate") is True and act.get("error") == guard_msg,
      str(act))

long_msg = "worker agents cannot call issue_wakeup create: " + ("x" * 250)
st = arm_env(wakeup_result=(3, "", json.dumps({"error": long_msg})))
act = s.arm_wake("M-2", "i2", "resume", ["--after", "1m"], True, 6, T,
                 agent_id=ENG, assignee_type="agent", status="in_progress",
                 names=NAMES)
check("arm-refusal-extracts-before-truncate",
      act.get("refused") == "permission-blocked"
      and act.get("error", "").startswith("worker agents cannot call issue_wakeup create")
      and len(act.get("error", "")) == 200, str(act))

st = arm_env(wakeup_result=(3, json.dumps({"error": "permission denied: target refused"}), ""))
act = s.arm_wake("M-2", "i2", "resume", ["--after", "1m"], True, 6, T,
                 agent_id=ENG, assignee_type="agent", status="in_progress",
                 names=NAMES)
check("arm-refusal-err-from-stdout-json",
      act.get("refused") == "permission-blocked"
      and act.get("error") == "permission denied: target refused", str(act))

check("extract-server-error-json-line",
      s.extract_server_error("log line {not-json}\n" + json.dumps({"error": long_msg}))
      == long_msg, "json line")
check("extract-server-error-plain",
      s.extract_server_error("Error: permission denied") == "permission denied",
      "plain error")

# ------------------------------------------------- 2. ping_leader mention transport
issues_epic = [{"id": "epic", "identifier": s.LEADER_CARD, "status": "in_progress",
                "last_activity_at": "2026-01-12T11:50:00Z"}]
q1 = mkq("M-1")
st = ping_env(issues=issues_epic)
ping = s.ping_leader(q1, issues_epic, T, True, {}, NAMES)
check("ping-architect-lead-uses-mention",
      ping.get("arm") is True and ping.get("reason") == "armed"
      and ping.get("wakeup_kind") == "mention" and ping.get("transport") == "mention"
      and ping.get("mention_target") == ARC
      and st["wakeup_creates"] == [] and len(st["comments"]) == 1
      and st["comments"][0]["card"] == "epic"
      and f"mention://agent/{ARC}" in st["comments"][0]["body"]
      and "Leader queue from orch-sweep" in st["comments"][0]["body"], str(ping))
saved = st["arm_state"].get("epic", {})
check("ping-mention-writes-arm-state",
      saved.get("sig") == s.leader_queue_identity(q1)
      and saved.get("at") == "2026-01-12T12:00:00Z"
      and saved.get("wakeup_kind") == "mention", str(saved))
check("ping-mention-file-removed",
      all(not os.path.exists(p) for p in st["files"]), str(st["files"]))

q2 = mkq("M-2")
ping = s.ping_leader(q2, issues_epic, T + timedelta(minutes=30), True, {}, NAMES)
check("ping-mention-spaced-60min-from-arm-state",
      ping.get("arm") is False and ping.get("reason") == "spaced"
      and len(st["comments"]) == 1 and len(st["wakeup_creates"]) == 0, str(ping))
ping = s.ping_leader(q2, issues_epic, T + timedelta(hours=2), True, {}, NAMES)
check("ping-mention-changed-queue-arms-after-spacing",
      ping.get("arm") is True and len(st["comments"]) == 2, str(ping))
ping = s.ping_leader(q2, issues_epic, T + timedelta(hours=5), True, {}, NAMES)
check("ping-mention-unchanged-queue-6h-gate",
      ping.get("arm") is False and ping.get("reason") == "unchanged-queue"
      and len(st["comments"]) == 2, str(ping))
ping = s.ping_leader(q2, issues_epic, T + timedelta(hours=9), True, {}, NAMES)
check("ping-mention-unchanged-queue-rearms-after-6h",
      ping.get("arm") is True and ping.get("reason") == "armed"
      and len(st["comments"]) == 3, str(ping))

# carrier fallback when the standing Leader card is closed
issues_fb = [
    {"id": "epic", "identifier": s.LEADER_CARD, "status": "cancelled",
     "last_activity_at": "2025-12-19T07:27:00Z"},
    {"id": "card-42", "identifier": "M-42", "status": "in_progress",
     "last_activity_at": "2026-01-12T11:50:00Z"},
]
qfb = mkq("M-42")
st = ping_env(issues=issues_fb)
ping = s.ping_leader(qfb, issues_fb, T, True, {}, NAMES)
check("ping-mention-fallback-carrier-card",
      ping.get("arm") is True and ping.get("fallback") is True
      and ping.get("card") == "M-42"
      and len(st["comments"]) == 1 and st["comments"][0]["card"] == "card-42"
      and f"mention://agent/{ARC}" in st["comments"][0]["body"], str(ping))
check("ping-mention-fallback-writes-state-on-carrier",
      "card-42" in st["arm_state"] and st["arm_state"]["card-42"].get("sig") ==
      s.leader_queue_identity(qfb), str(st["arm_state"]))

st = ping_env(issues=issues_epic, comment_behavior="blocked")
ping = s.ping_leader(q1, issues_epic, T, True, {}, NAMES)
check("ping-mention-blocked-dispatch-fails",
      ping.get("arm") is False and ping.get("reason") == "arm-failed"
      and "invocation_not_allowed" in str(ping.get("error", ""))
      and "invocation_not_allowed" in str(ping.get("reason_code", ""))
      and st["arm_state"] == {} and st["wakeup_creates"] == [], str(ping))

st = ping_env(issues=issues_epic)
ping = s.ping_leader(q1, issues_epic, T, False, {}, NAMES)
check("ping-mention-dry-run",
      ping.get("arm") is False and ping.get("reason") == "would-arm"
      and ping.get("wakeup_kind") == "mention"
      and st["comments"] == [] and st["writes"] == {}, str(ping))

# ---------------------------------------------------------------- 3. queue kinds
member_fact = {"card": "M-50", "status": "in_progress", "assignee_id": "human-1",
               "assignee_type": "member", "idle_min": 10, "stale": False,
               "standing_cards": set()}
agent_fact = {"card": "M-51", "status": "in_progress", "assignee_id": ENG,
              "assignee_type": "agent", "idle_min": 10, "stale": False,
              "standing_cards": set()}
q = s.leader_queue_for([member_fact, agent_fact], [], {"violators": []}, [], 1, {}, NAMES)
check("queue-member-held-kind",
      q.get("member_held") == [{"card": "M-50", "status": "in_progress",
                                "assignee_id": "human-1", "reason": "member_assigned"}],
      str(q.get("member_held")))
check("queue-member-held-registered",
      "member_held" in s.QUEUE_KINDS
      and s.leader_queue_identity(q) == "member_held[M-50]",
      s.leader_queue_identity(q))
for name, owner_wait in (("status", dict(member_fact, status="wait_for_decision")),
                         ("ask", dict(member_fact, open_asks=1))):
    oq = s.leader_queue_for([owner_wait], [], {"violators": []}, [], 1, {}, NAMES)
    check("queue-member-held-skips-owner-wait-" + name,
          oq.get("member_held") == [] and oq.get("items") == 0, str(oq))
_read = s.read_mention_marker
s.read_mention_marker = lambda card_id: ({}, "rc=1 timeout")
try:
    act = s.arm_wake("M-9", "id-9", "resume", ["--after", "1m"], True, 6, s.now(),
                     agent_id=s.CLAUDE_ARC_ID, assignee_type="agent", status="in_progress")
finally:
    s.read_mention_marker = _read
check("arm-mention-marker-unreadable-no-comment",
      act.get("armed") is False and act.get("refused") == "mention-marker-unreadable"
      and not act.get("escalate"), str(act))
standing_fact = dict(member_fact, standing_cards={"M-50"})
stale_fact = dict(member_fact, stale=True)
leader_fact = dict(member_fact, card=s.LEADER_CARD)
q = s.leader_queue_for([standing_fact, stale_fact, leader_fact], [],
                       {"violators": []}, [], 1, {}, NAMES)
check("queue-member-held-exemptions",
      q.get("member_held") == [] and q.get("items") == 0, str(q))
q = s.leader_queue_for([], [], {"violators": []}, [], 1, {}, NAMES,
                       stalled_mentions=[{"card": "M-60", "status": "in_progress",
                                          "assignee_id": ARC, "agent_id": ARC,
                                          "age_min": 400}])
check("queue-mention-stalled-kind",
      q.get("mention_stalled", [{}])[0].get("card") == "M-60"
      and s.leader_queue_identity(q) == "mention_stalled[M-60]",
      str(q.get("mention_stalled")))


# ------------------------------------------------- 4/3b. sweep_v2 integration
ORIG_ARM_WAKE = s.arm_wake


def run_sweep_v2(fact, viol_rows, *, arm_stub=None, apply=True, issue_status=None):
    """Minimal sweep_v2 harness with only collect/invariant/arm/ping stubbed."""
    card = fact["card"]
    issue = {"id": "issue-" + card, "identifier": card,
             "status": issue_status or fact.get("status", "in_progress"),
             "assignee_id": fact.get("assignee_id"),
             "assignee_type": fact.get("assignee_type"),
             "last_activity_at": "2026-01-12T11:58:00Z", "metadata": {}}
    calls = {"clear": [], "queues": [], "arm": []}

    def fake_collect(i, *a, **kw):
        return dict(fact)

    def fake_inv(f, scope_total=None):
        return {"checked": len(f), "scope": scope_total or len(f),
                "satisfied_by": {}, "violators": [dict(v) for v in viol_rows]}

    def fake_arm(card_, wid, cause, flags, ap, lim, t, **kw):
        calls["arm"].append({"card": card_, "cause": cause, "flags": list(flags or []),
                             "apply": ap, "agent_id": kw.get("agent_id"),
                             "assignee_type": kw.get("assignee_type"),
                             "status": kw.get("status"), "names": kw.get("names")})
        if arm_stub is not None:
            return arm_stub(card_, wid, cause, flags, ap, lim, t, **kw)
        return ORIG_ARM_WAKE(card_, wid, cause, flags, ap, lim, t, **kw)

    def fake_clear(cid):
        calls["clear"].append(cid)
        return True, {}

    def fake_ping(queue, issues, t, ap, agent_row, names, **kw):
        calls["queues"].append(queue)
        return {"arm": True, "reason": "armed", "items": queue.get("items") or 0}

    s.collect_v2_facts = fake_collect
    s.build_invariant = fake_inv
    s.arm_wake = fake_arm
    s.ping_leader = fake_ping
    s.resolve_standing_cards = lambda scfg=None: {"M-86"}
    s.load_sweep_config = lambda path=None: {}
    s.clear_wait_metadata = fake_clear
    s.sh = lambda *a, **k: (_ for _ in ()).throw(AssertionError("unexpected sh %r" % (a,)))

    def fake_sh_json(args, timeout=90):
        if args[0:3] == ["multica", "agent", "tasks"]:
            return []
        raise AssertionError("unexpected sh_json %r" % (args,))

    s.sh_json = fake_sh_json
    s.read_breaker_state = lambda: {"sent": {}, "pending": {}}
    s.write_breaker_state = lambda st: None
    s.notify_leader = lambda *a, **k: {"ok": True, "agent": s.CLAUDE_ARC_ID, "armed": True}
    s.ACTIVITY = None
    out = s.sweep_v2([issue], T, NAMES, [], apply, 6, 40, {}, [], {})
    return out, calls


# member-held card: no wake, no refusal escalation, Leader queue gets it
member_wait = {
    "card": "M-50", "id": "issue-M-50", "status": "in_progress",
    "assignee_id": "human-1", "assignee_type": "member", "idle_min": 10,
    "stale": False, "active_run": None, "open_asks": 0, "prs": [],
    "owner_wait_kinds": [], "no_tick": False, "wait_eval": None,
}
out, calls = run_sweep_v2(member_wait, [{
    "card": "M-50", "status": "in_progress", "assignee_id": "human-1",
    "idle_min": 10, "proposed": {"action": "wake", "cause": "resume",
                                 "flags": ["--after", "1m"]}}])
check("sweep-member-held-not-escalated",
      out["escalations"] == [] and out["actions"][0].get("member_held") is True
      and out["actions"][0].get("refused") is None
      and out["covered"].get("M-50") == "leader-queue"
      and out["violators_after"] == [], str(out["escalations"]) + str(out["covered"]))
check("sweep-member-held-in-leader-queue",
      any(x.get("card") == "M-50" for x in out["leader_queue"].get("member_held", []))
      and any(x.get("card") == "M-50" for x in calls["queues"][0].get("member_held", [])),
      str(out["leader_queue"].get("member_held")))

# member-held wait-met: no escalation, wait not cleared, Leader queue
member_met = dict(member_wait, wait_eval={"state": "met", "spec": "--until-status done",
                                          "detail": "owner replied"})
out, calls = run_sweep_v2(member_met, [{
    "card": "M-50", "status": "in_progress", "assignee_id": "human-1",
    "idle_min": 10, "proposed": {"action": "wake", "cause": "resume",
                                 "flags": ["--after", "1m"]}}])
check("sweep-member-held-wait-met-no-escalation",
      out["escalations"] == [] and calls["clear"] == []
      and out["wait_actions"][0]["wake"].get("member_held") is True
      and out["wait_actions"][0].get("wait_cleared") is False
      and out["covered"].get("M-50") == "leader-queue"
      and out["violators_after"] == [], str(out["wait_actions"]))

# stalled mention result after 6h -> leader queue, no escalation, no second comment
stalled_fact = {
    "card": "M-70", "id": "issue-M-70", "status": "in_progress",
    "assignee_id": ARC, "assignee_type": "agent", "idle_min": 400,
    "stale": False, "active_run": None, "open_asks": 0, "prs": [],
    "owner_wait_kinds": [], "no_tick": False, "wait_eval": None,
}


def stalled_arm(*a, **kw):
    return {"card": "M-70", "cause": "resume", "wakeup_kind": "mention",
            "armed": False, "mention_stalled": True, "dedup_age_min": 420,
            "mention_target": ARC, "agent_id": ARC}


out, calls = run_sweep_v2(stalled_fact, [{
    "card": "M-70", "status": "in_progress", "assignee_id": ARC, "idle_min": 400,
    "proposed": {"action": "wake", "cause": "resume", "flags": ["--after", "1m"]}}],
    arm_stub=stalled_arm)
check("sweep-mention-stalled-leader-queue",
      out["escalations"] == [] and out["covered"].get("M-70") == "leader-queue"
      and out["leader_queue"].get("mention_stalled", [{}])[0].get("card") == "M-70"
      and out["violators_after"] == [],
      str(out["escalations"]) + str(out["leader_queue"].get("mention_stalled")))


def dedup_arm(*a, **kw):
    return {"card": "M-70", "cause": "resume", "wakeup_kind": "mention",
            "armed": False, "mention_dedup": True, "dedup_age_min": 30,
            "mention_target": ARC, "agent_id": ARC}


out, calls = run_sweep_v2(stalled_fact, [{
    "card": "M-70", "status": "in_progress", "assignee_id": ARC, "idle_min": 400,
    "proposed": {"action": "wake", "cause": "resume", "flags": ["--after", "1m"]}}],
    arm_stub=dedup_arm)
check("sweep-mention-dedup-covered-no-escalation",
      out["escalations"] == [] and out["covered"].get("M-70") == "wakeup:mention-dedup"
      and out["leader_queue"].get("mention_stalled") == []
      and out["violators_after"] == [], str(out["covered"]))

# refusal escalation passes server error text through (violator loop)
refusal_arm = lambda card_, wid, cause, flags, ap, lim, t, **kw: {
    "card": card_, "cause": cause, "wakeup_kind": "after", "armed": False,
    "refused": "permission-blocked", "escalate": True, "escalation_logged": False,
    "budget_before": 0, "error": guard_msg}


out, calls = run_sweep_v2(stalled_fact, [{
    "card": "M-70", "status": "in_progress", "assignee_id": ENG, "idle_min": 400,
    "proposed": {"action": "wake", "cause": "resume", "flags": ["--after", "1m"]}}],
    arm_stub=refusal_arm)
esc = out["escalations"]
check("sweep-refusal-carries-error-text",
      len(esc) == 1 and esc[0].get("reason") == "permission-blocked"
      and esc[0].get("error") == guard_msg, str(esc))
errs = s.build_control_plane_errors([], out, NAMES, {}, {}, T, autopilots=[])
pb = [e for e in errs if e.get("kind") == "permission-blocked"]
check("control-plane-permission-blocked-includes-server-message",
      len(pb) == 1 and "worker agents cannot call issue_wakeup create" in pb[0]["detail"],
      str(errs))

# error text is extracted before truncation and carried by wake_result_accounting
entry = s.wake_result_accounting("M-1", {
    "armed": False, "refused": "permission-blocked", "cause": "wait-met",
    "escalate": True, "escalation_logged": False, "budget_before": 2,
    "error": guard_msg})
check("wake-result-accounting-refusal-carries-error",
      bool(entry) and entry.get("reason") == "permission-blocked"
      and entry.get("error") == guard_msg, str(entry))
check("wake-result-accounting-mention-queued-not-escalation",
      s.wake_result_accounting("M-1", {"armed": False, "member_held": True}) is None
      and s.wake_result_accounting("M-1", {"armed": False, "mention_stalled": True}) is None
      and s.wake_result_accounting("M-1", {"armed": False, "mention_dedup": True}) is None,
      "non-refusal states")
long_err = "worker agents cannot call issue_wakeup create: " + ("y" * 250)
v2long = {"actions": [], "escalations": [{
    "card": "M-9", "cause": "wait-met", "reason": "permission-blocked",
    "error": long_err[:200]}], "violators": [], "covered": {},
    "leader_ping": {"reason": "queue-empty"}, "wait_actions": [],
    "overdue_waits": [], "model_errors": []}
errs = s.build_control_plane_errors([], v2long, NAMES, {}, {}, T, autopilots=[])
pb = [e for e in errs if e.get("kind") == "permission-blocked"]
check("control-plane-permission-blocked-truncates-message-120",
      len(pb) == 1 and long_err[:120] in pb[0]["detail"]
      and long_err[:121] not in pb[0]["detail"], str(pb))

# ------------------------------ delayed wakes never become immediate mentions
for who, label in ((ARC, "cooldown"), (ARCH, "reviewer-quota-guard")):
    st = arm_env()
    a = REAL_ARM_WAKE("M-5", "iid-5", label, ["--after", "45m"], True, 3, T, agent_id=who,
                   status="in_progress", names=NAMES)
    check(label + "-delayed-architect-wake-posts-nothing",
          a.get("mention_deferred") and not st["comments"] and not st["writes"]
          and not st["wakeup_creates"] and s.wake_result_accounting("M-5", a) is None,
          str(a))
for flag in ("member_held", "mention_dedup", "mention_stalled", "mention_deferred"):
    errs = s.build_control_plane_errors(
        [], {"actions": [{"card": "M-6", "cause": "resume", "armed": False, flag: True}]},
        NAMES, {}, {}, T, autopilots=[])
    check("control-plane-quiet-" + flag,
          not [e for e in errs if e.get("kind") == "wakeup-create-failed"], str(errs))

_runs = s.card_runs
for ago, want_due in ((10, False), (120, True)):
    s.card_runs = lambda _i, ago=ago: [{
        "status": "failed", "agent_id": ARCH, "error": "usage limit reached",
        "completed_at": (T - timedelta(minutes=ago)).strftime("%Y-%m-%dT%H:%M:%SZ")}]
    g = s.reviewer_quota_guard(
        {"card": "M-7", "id": "iid-7", "assignee_id": ENG,
         "prs": [{"state": "OPEN", "repo": "r", "n": 1, "head": "abc"}]}, names=NAMES, t=T)
    check("quota-guard-due-from-failure-time-%dm" % ago,
          g is not None and (g["wake_min"] == 1) is want_due, str(g and g["wake_min"]))
s.card_runs = _runs

print(f"\n# passed={npass} failed={nfail}")
raise SystemExit(1 if nfail else 0)
