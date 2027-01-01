#!/usr/bin/env bash
# orch-sweep.test.sh — M-268 seeded verification for --stuck-list mode.
# No network, no board: feeds synthetic boards into build_stuck_list and
# asserts the four triggers, the verdict amendment (driven cards excluded),
# and hash stability (same board twice -> same hash; age drift -> same hash).
set -euo pipefail
cd "$(dirname "$0")"
# Hermetic CLI. CI has no `multica` binary, and the harness must never read the
# real board: an un-stubbed call gets an empty JSON object instead of a crash.
shim="$PWD/.test-bin.$$"
mkdir -p "$shim"
# G1: `agent role-route` returns a seeded, fresh route so the CLI read path is
# exercised on PATH; every other un-stubbed call still gets `{}`.
cat > "$shim/multica" <<'SH'
#!/bin/sh
d=$(dirname "$0")
for a in "$@"; do
  if [ "$a" = "role-route" ]; then cat "$d/route.json"; exit 0; fi
done
echo "{}"
SH
chmod +x "$shim/multica"
NOW=$(date -u +%Y-%m-%dT%H:%M:%SZ)
printf '{"flag_on":true,"tiers":[{"name":"seeded","enabled":true,"manual_only":false,"cooldown_until":null,"members":[{"runtime_id":"rt-seed","runtime_status":"online","runtime_last_seen_at":"%s","free_slots":2}]}]}' "$NOW" > "$shim/route.json"
PATH="$shim:$PATH"
export PATH
export ORCH_SWEEP_BREAKER_STATE="$PWD/.test-breaker.$$.json"
trap 'rm -rf "$shim"; rm -f "$ORCH_SWEEP_BREAKER_STATE"' EXIT
# Each embedded check is an independent sweep pass: start it with fresh breaker state.
python3() { rm -f "$ORCH_SWEEP_BREAKER_STATE"; command python3 "$@"; }
check() { # check <name> <payload-json>
  local name="$1" payload="$2"
  if python3 - "$name" "$payload" <<'EOF'; then
import importlib.machinery, importlib.util, json, sys
path = "./orch-sweep"
loader = importlib.machinery.SourceFileLoader("s", path)
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
name, payload = sys.argv[1], json.loads(sys.argv[2])
board, issues, resume = payload["board"], payload.get("issues", []), payload.get("resume", {})
r = s.build_stuck_list(board, issues, s.now(), resume)
trig = sorted(i["trigger"] for i in r["items"])
ok, detail = True, ""
case = name
if case == "a-fires":
    ok = any(i["trigger"] == "no-verdict" and i["card"] == "M-2" for i in r["items"])
    detail = json.dumps(r["items"])
elif case == "a-excludes-live-run":
    ok = r["items"] == []
    detail = json.dumps(r["items"])
elif case == "a-excludes-pending-wakeup":
    ok = r["items"] == []
    detail = json.dumps(r["items"])
elif case == "a-excludes-red-checks":
    ok = r["items"] == []
    detail = json.dumps(r["items"])
elif case == "a-excludes-verdict":
    ok = r["items"] == []
    detail = json.dumps(r["items"])
elif case == "b-fires":
    ok = any(i["trigger"] == "idle-after-resume" and i["card"] == "M-1" for i in r["items"])
    detail = json.dumps(r["items"])
elif case == "b-no-resume-count":
    ok = r["items"] == []
    detail = json.dumps(r["items"])
elif case == "c-fires":
    ok = any(i["trigger"] == "blocked" and i["card"] == "M-9" for i in r["items"])
    detail = json.dumps(r["items"])
elif case == "d-fires":
    ok = any(i["trigger"].startswith("shared:") for i in r["items"]) and len(r["items"]) == 3
    detail = json.dumps(r["items"])
elif case.startswith("d-ignores-"):
    # Healthy/routing reasons never produce a (d) item or a committee arm.
    ok = r["items"] == [] and r["triggers"] == []
    detail = json.dumps({"items": r["items"], "triggers": r["triggers"]})
elif case == "d-fires-problem-reason":
    ok = (len(r["items"]) == 3
          and all(i["trigger"] == "shared:dead-wakeup" for i in r["items"])
          and "shared" in r["triggers"])
    detail = json.dumps(r["items"])
elif case == "d-failure-class-outranks-healthy-reason":
    ok = (len(r["items"]) == 3
          and all(i["trigger"] == "shared:unknown" for i in r["items"])
          and "shared" in r["triggers"])
    detail = json.dumps(r["items"])
elif case == "d-mixed-healthy-majority":
    # 5 healthy live-wakeup + only 2 problem idle cards: no code reaches 3.
    ok = r["items"] == [] and r["triggers"] == []
    detail = json.dumps({"items": r["items"], "triggers": r["triggers"]})
elif case == "hash-stable":
    r2 = s.build_stuck_list(board, issues, s.now(), resume)
    ok = r["hash"] == r2["hash"] and len(r["hash"]) == 12
    detail = r["hash"]
elif case == "hash-ignores-age":
    import copy
    b2 = copy.deepcopy(board)
    for b in b2: b["activity_minutes"] = (b.get("activity_minutes") or 0) + 5.0
    r2 = s.build_stuck_list(b2, issues, s.now(), resume)
    ok = r["hash"] == r2["hash"]
    detail = r["hash"] + " vs " + r2["hash"]
else:
    ok, detail = False, "unknown case " + case
print(("PASS " if ok else "FAIL ") + case + " :: " + detail)
sys.exit(0 if ok else 1)
EOF
    npass=$((npass+1)); echo "ok - $name"
  else
    nfail=$((nfail+1)); echo "not ok - $name"
  fi
}

GREEN_PR='{"repo":"r","n":1,"state":"OPEN","head":"abc","verdict_on_head":null,"checks":{"total":2,"failing":[]},"updated_at":"2020-01-01T00:00:00Z"}'
mkboard() { # mkboard <json-board> <json-issues> <json-resume>
  python3 -c "import json,sys; print(json.dumps({'board':json.loads(sys.argv[1]),'issues':json.loads(sys.argv[2]),'resume':json.loads(sys.argv[3])}))" "$1" "$2" "$3"
}
mkreasons() { # mkreasons <reason:failure_class_json:card,...> -> full payload
  python3 -c '
import json, sys
rows = []
for spec in sys.argv[1].split(","):
    reason, fc, card = spec.split(":")
    rows.append({"card": card, "activity_minutes": 5, "active_run": False,
                 "wakeup_pending": False, "prs": [],
                 "failure_class": json.loads(fc), "reason": reason})
print(json.dumps({"board": rows, "issues": [], "resume": {}}))' "$1"
}

echo "TAP version 13"
echo "1..123"
npass=0; nfail=0
check "a-fires"              "$(mkboard "[{\"card\":\"M-2\",\"activity_minutes\":10,\"active_run\":false,\"wakeup_pending\":false,\"prs\":[$GREEN_PR],\"failure_class\":null,\"reason\":\"fresh\"}]" "[]" "{}")"
check "a-excludes-live-run"  "$(mkboard "[{\"card\":\"M-2\",\"activity_minutes\":10,\"active_run\":true,\"wakeup_pending\":false,\"prs\":[$GREEN_PR],\"failure_class\":null,\"reason\":\"run-live\"}]" "[]" "{}")"
check "a-excludes-pending-wakeup" "$(mkboard "[{\"card\":\"M-2\",\"activity_minutes\":10,\"active_run\":false,\"wakeup_pending\":true,\"prs\":[$GREEN_PR],\"failure_class\":null,\"reason\":\"live-wakeup\"}]" "[]" "{}")"
check "a-excludes-red-checks" "$(mkboard "[{\"card\":\"M-2\",\"activity_minutes\":10,\"active_run\":false,\"wakeup_pending\":false,\"prs\":[{\"repo\":\"r\",\"n\":1,\"state\":\"OPEN\",\"head\":\"abc\",\"verdict_on_head\":null,\"checks\":{\"total\":2,\"failing\":[\"ci\"]},\"updated_at\":\"2020-01-01T00:00:00Z\"}],\"failure_class\":null,\"reason\":\"fresh\"}]" "[]" "{}")"
check "a-excludes-verdict"   "$(mkboard "[{\"card\":\"M-2\",\"activity_minutes\":10,\"active_run\":false,\"wakeup_pending\":false,\"prs\":[{\"repo\":\"r\",\"n\":1,\"state\":\"OPEN\",\"head\":\"abc\",\"verdict_on_head\":\"APPROVED\",\"checks\":{\"total\":2,\"failing\":[]},\"updated_at\":\"2020-01-01T00:00:00Z\"}],\"failure_class\":null,\"reason\":\"fresh\"}]" "[]" "{}")"
check "b-fires"              "$(mkboard "[{\"card\":\"M-1\",\"activity_minutes\":130,\"active_run\":false,\"wakeup_pending\":false,\"prs\":[],\"failure_class\":null,\"reason\":\"idle\"}]" "[]" "{\"M-1\":{\"count\":1}}")"
check "b-no-resume-count"    "$(mkboard "[{\"card\":\"M-1\",\"activity_minutes\":130,\"active_run\":false,\"wakeup_pending\":false,\"prs\":[],\"failure_class\":null,\"reason\":\"idle\"}]" "[]" "{}")"
RECENT=$(date -u -d '5 hours ago' +%Y-%m-%dT%H:%M:%SZ)  # M-704: older than 72h is parked
check "c-fires"              "$(mkboard "[]" "[{\"identifier\":\"M-9\",\"status\":\"blocked\",\"last_activity_at\":\"$RECENT\"}]" "{}")"
check "d-fires"              "$(mkboard "[{\"card\":\"M-1\",\"activity_minutes\":5,\"active_run\":true,\"wakeup_pending\":true,\"prs\":[],\"failure_class\":\"unknown\",\"reason\":\"x\"},{\"card\":\"M-2\",\"activity_minutes\":5,\"active_run\":true,\"wakeup_pending\":true,\"prs\":[],\"failure_class\":\"unknown\",\"reason\":\"x\"},{\"card\":\"M-3\",\"activity_minutes\":5,\"active_run\":true,\"wakeup_pending\":true,\"prs\":[],\"failure_class\":\"unknown\",\"reason\":\"x\"}]" "[]" "{}")"
check "d-ignores-live-wakeup" "$(mkreasons 'live-wakeup:null:M-175,live-wakeup:null:M-574,live-wakeup:null:M-576,live-wakeup:null:M-613,live-wakeup:null:M-639')"
check "d-ignores-run-live"    "$(mkreasons 'run-live:null:M-1,run-live:null:M-2,run-live:null:M-3')"
check "d-ignores-fresh"       "$(mkreasons 'fresh:null:M-1,fresh:null:M-2,fresh:null:M-3')"
check "d-ignores-cooldown-routing" "$(mkreasons 'cooldown-routing:null:M-1,cooldown-routing:null:M-2,cooldown-routing:null:M-3')"
check "d-fires-problem-reason" "$(mkreasons 'dead-wakeup:null:M-1,dead-wakeup:null:M-2,dead-wakeup:null:M-3')"
check "d-failure-class-outranks-healthy-reason" "$(mkreasons 'live-wakeup:"unknown":M-1,live-wakeup:"unknown":M-2,live-wakeup:"unknown":M-3')"
check "d-mixed-healthy-majority" "$(mkreasons 'live-wakeup:null:M-1,live-wakeup:null:M-2,live-wakeup:null:M-3,live-wakeup:null:M-4,live-wakeup:null:M-5,idle:null:M-6,idle:null:M-7')"
check "hash-stable"          "$(mkboard "[{\"card\":\"M-1\",\"activity_minutes\":130,\"active_run\":false,\"wakeup_pending\":false,\"prs\":[],\"failure_class\":null,\"reason\":\"idle\"}]" "[]" "{\"M-1\":{\"count\":1}}")"
check "hash-ignores-age"     "$(mkboard "[{\"card\":\"M-1\",\"activity_minutes\":130,\"active_run\":false,\"wakeup_pending\":false,\"prs\":[],\"failure_class\":null,\"reason\":\"idle-after-resume\"}]" "[]" "{\"M-1\":{\"count\":1}}")"

# M-294: main() must print its result. The bug exited 0 with no output, so
# these cases stub the I/O fns, run main() in-process, and assert the stdout
# parses as JSON with the keys the Orchestrator tick reads. Exit code alone
# is not enough.
check_main() { # check_main <name> <extra-argv...>
  local name="$1"; shift
  if python3 - "$name" "$@" <<'EOF'; then
import contextlib, importlib.machinery, importlib.util, io, json, sys
path = "./orch-sweep"
loader = importlib.machinery.SourceFileLoader("s", path)
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
name, extra = sys.argv[1], sys.argv[2:]
# No network, no board: every I/O fn returns empty; sweep yields {} so the
# test asserts only main()'s contract (print valid JSON with tick keys),
# not sweep()'s content.
s.agent_names = lambda: {}
s.fetch_prs = lambda: []
s.read_ledger = lambda: ({"rows": []}, None)
s.fetch_issues = lambda: {"issues": [], "has_more": False}
s.fetch_queues = lambda t: {}
s.read_seats = lambda: None
s.baseline_resume = lambda: {}
s.load_incomplete_turns_state = lambda: (s.incomplete_turns_default_state(), None)
s.sys.argv = ["orch-sweep"] + extra
buf = io.StringIO()
with contextlib.redirect_stdout(buf):
    rc = s.main()
out = buf.getvalue()
ok, detail = True, ""
try:
    d = json.loads(out)
except json.JSONDecodeError as e:
    ok, detail = False, f"stdout is not JSON: {e}: {out[:120]!r}"
    print(("PASS " if ok else "FAIL ") + name + " :: " + detail)
    sys.exit(1)
if extra == ["--stuck-list"]:
    ok = rc == 0 and isinstance(d.get("hash"), str)
    detail = "keys=" + ",".join(sorted(d.keys()))
elif extra[:1] == ["--illegal-endings"]:
    ok = rc == 0 and d.get("mode") == "illegal-endings" and isinstance(d.get("offenders"), list) and isinstance(d.get("checked"), int)
    detail = "keys=" + ",".join(sorted(d.keys()))
else:
    ok = rc == 0 and all(k in d for k in ("board", "counts", "gate_waiting", "incomplete_turns"))
    detail = "keys=" + ",".join(sorted(d.keys()))
print(("PASS " if ok else "FAIL ") + name + " :: " + detail)
sys.exit(0 if ok else 1)
EOF
    npass=$((npass+1)); echo "ok - $name"
  else
    nfail=$((nfail+1)); echo "not ok - $name"
  fi
}
check_main "main-default-prints-json"
check_main "main-stuck-list-prints-hash" --stuck-list
check_main "main-illegal-endings-prints-mode" --illegal-endings

# M-393: deterministic no-delta classification and consecutive sweeps.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
agent, leader = "agent-1", s.INCOMPLETE_LEADER_ID
issue = {"id": "issue-1", "identifier": "M-1", "status": "in_progress", "assignee_id": agent}
def run(rid, start, end, aid=agent, status="completed"):
    return {"id": rid, "agent_id": aid, "status": status, "started_at": start,
            "completed_at": end, "result": {"output": "standing by"}}
def detect(i=issue, r=None, state=None, acts=None, comms=None, wakes=None,
           t="2026-11-17T01:00:00Z", recovery_armed=False):
    return s.classify_incomplete_turns([i], {i["id"]: [r] if r else []},
        {i["id"]: acts or []}, {i["id"]: comms or []}, {i["id"]: wakes or []},
        state or s.incomplete_turns_default_state(), t=s.parse_ts(t),
        recovery_armed=recovery_armed)
r1 = run("run-1", "2026-11-17T00:01:00Z", "2026-11-17T00:02:00Z")
# M-927: classify surfaces the action but advances nothing until recovery is armed.
a = detect(r=r1, t="2026-11-17T00:02:30Z")
assert a["actions"][0]["action"] == "requeue_same_agent" and a["actions"][0]["occurrence"] == 1
assert a["state"]["processed_run_ids"] == [] and a["state"]["counts"] == {}, a["state"]
a_armed = detect(r=r1, recovery_armed=True, t="2026-11-17T00:02:30Z")
assert a_armed["actions"][0]["action"] == "requeue_same_agent" and a_armed["actions"][0]["occurrence"] == 1
assert a_armed["state"]["processed_run_ids"] == ["run-1"]
assert a_armed["state"]["counts"] == {"M-1:agent-1": 1}, a_armed["state"]
r2 = run("run-2", "2026-11-17T00:03:00Z", "2026-11-17T00:04:00Z")
b = detect(r=r2, state=a_armed["state"], recovery_armed=True, t="2026-11-17T00:04:30Z")
assert b["actions"][0]["action"] == "assign_leader" and b["actions"][0]["occurrence"] == 2
assert "run-2" in b["state"]["processed_run_ids"] and b["state"]["counts"]["M-1:agent-1"] == 2
assert detect(r=r2, state=b["state"], t="2026-11-17T00:05:00Z")["actions"] == []
r3 = run("run-3", "2026-11-17T00:05:00Z", "2026-11-17T00:06:00Z")
assert detect(r=r3, state=b["state"], recovery_armed=True, t="2026-11-17T00:06:30Z")["actions"] == []
progress = detect(r=r2, state=a_armed["state"], recovery_armed=True, comms=[{"author_id": agent,
    "created_at": "2026-11-17T00:03:30Z"}], t="2026-11-17T01:04:00Z")
assert progress["actions"] == [] and "M-1:agent-1" not in progress["state"]["counts"]
assert detect(i=dict(issue, status="in_review"), r=r2, state=a_armed["state"], recovery_armed=True)["actions"] == []
f = s.classify_incomplete_turns([issue], {"issue-1": {"__error__": "unavailable"}},
    {}, {}, {}, a["state"], t=s.parse_ts("2026-11-17T01:05:00Z"))
assert f["actions"] == [] and f["skipped"][0]["reason"] == "runs_unreadable"
assert f["state"]["last_sweep_at"] == a["state"]["last_sweep_at"]
f2 = s.classify_incomplete_turns([issue], {"issue-1": [r2]}, {"issue-1": []},
    {"issue-1": [{"author_id": "agent-1", "created_at": "unknown"}]},
    {"issue-1": []}, a["state"], t=s.parse_ts("2026-11-17T01:05:00Z"))
assert f2["actions"] == [] and f2["skipped"][0]["reason"] == "ambiguous_history_timestamp"
assert f2["state"]["last_sweep_at"] == a["state"]["last_sweep_at"]
g = detect(i=dict(issue, assignee_id=leader), r=run("leader-run",
    "2026-11-17T00:01:00Z", "2026-11-17T00:02:00Z", aid=leader), recovery_armed=True)
assert g["actions"][0]["action"] == "leader_noop"
assert detect(r=run("failed", "2026-11-17T00:01:00Z", "2026-11-17T00:02:00Z", status="failed"))["actions"] == []
print("PASS M-393: retry, Leader route, dedupe, reset, terminal, fail-closed, Leader self-route, failed run, arm-gated state")
EOF
  npass=$((npass+1)); echo "ok - incomplete-turn-cases"
else
  nfail=$((nfail+1)); echo "not ok - incomplete-turn-cases"
fi

# Exercise the actual collector across two synthetic sweep passes. The
# Orchestrator consumes the emitted action: reminder comment, then rerun-task
# or assign. This verifies one detected run produces one handoff action and a
# second no-delta run routes to the Leader without replaying the first action.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util, json, re
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
agent, leader = "agent-1", s.INCOMPLETE_LEADER_ID
issue = {"id": "issue-1", "identifier": "M-1", "status": "in_progress", "assignee_id": agent}
runs = [{"id": "run-1", "agent_id": agent, "status": "completed",
         "started_at": "2026-11-17T00:01:00Z", "completed_at": "2026-11-17T00:02:00Z"}]
state = {"v": 1, "last_sweep_at": "2026-11-17T00:00:00Z",
         "processed_run_ids": [], "counts": {}}
def seeded_cli(args, timeout=90):
    if args[0:3] == ["multica", "issue", "runs"]:
        return runs
    if args[0:3] == ["multica", "issue", "timeline"]:
        return []
    if args[0:4] == ["multica", "issue", "comment", "list"]:
        return []
    if args[0:4] == ["multica", "issue", "wakeup", "list"]:
        return []
    if args[0:4] == ["multica", "issue", "metadata", "get"]:
        return {"__error__": "rc=1 key not found"}
    raise AssertionError("unexpected CLI call: " + repr(args))
s.sh_json = seeded_cli
s.load_incomplete_turns_state = lambda: (state, None)
s.now = lambda: s.parse_ts("2026-11-17T00:03:00Z")
def arm(result, apply=True):
    def fake_sh(args, timeout=90):
        if args[0:4] == ["multica", "issue", "wakeup", "create"]:
            return 0, json.dumps({"id": "w1"}), ""
        if args[0:4] == ["multica", "issue", "comment", "add"]:
            path = args[args.index("--content-file") + 1]
            with open(path, encoding="utf-8") as fh:
                body = fh.read()
            m = re.search(r"mention://agent/([0-9a-f-]+)", body)
            target = m.group(1) if m else None
            return 0, json.dumps({"trigger_outcomes": [
                {"target_type": "agent", "target_id": target, "status": "queued"}]}), ""
        if args[0:4] == ["multica", "issue", "metadata", "set"]:
            return 0, "", ""
        raise AssertionError("unexpected CLI call: " + repr(args))
    s.sh = fake_sh
    s.wake_refusal = lambda cid: None
    s.read_wake_budget = lambda cid: ({}, "absent")
    s.write_wake_budget = lambda cid, b: (True, None)
    return s.arm_incomplete_turns_recovery(result, {"issue-1": issue}, apply, 6,
                                           s.parse_ts("2026-11-17T00:03:00Z"))
first = s.collect_incomplete_turns([issue])
assert len(first["actions"]) == 1
assert first["actions"][0]["action"] == "requeue_same_agent"
assert first["actions"][0]["run_id"] == "run-1"
assert first["actions"][0]["target_agent_id"] == agent
assert first["actions"][0]["reminder"] == s.INCOMPLETE_REMINDER
# M-927: collect alone marks nothing; the state advances only once the
# recovery wake is actually armed with a verified exit 0.
assert first["state"]["processed_run_ids"] == [] and first["state"]["counts"] == {}
first_armed = arm(first)
assert first_armed["actions"][0]["recovery_wake"]["armed"] is True
assert first_armed["state"]["processed_run_ids"] == ["run-1"]
state = first_armed["state"]
runs.append({"id": "run-2", "agent_id": agent, "status": "completed",
              "started_at": "2026-11-17T00:04:00Z", "completed_at": "2026-11-17T00:05:00Z"})
s.now = lambda: s.parse_ts("2026-11-17T00:06:00Z")
second = s.collect_incomplete_turns([issue])
assert len(second["actions"]) == 1
assert second["actions"][0]["action"] == "assign_leader"
assert second["actions"][0]["target_agent_id"] == leader
assert "run-1" in second["state"]["processed_run_ids"]
second_armed = arm(second)
assert second_armed["actions"][0]["recovery_wake"]["armed"] is True
assert "run-2" in second_armed["state"]["processed_run_ids"]
state = second_armed["state"]
third = s.collect_incomplete_turns([issue])
assert third["actions"] == []
print("PASS M-393 collector: one same-agent retry action, second-run Leader action, state advances only after recovery wakes arm")
EOF
  npass=$((npass+1)); echo "ok - incomplete-turn-collector"
else
  nfail=$((nfail+1)); echo "not ok - incomplete-turn-collector"
fi

# M-720: a check-in ends the turn only while a wait still drives the card.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
assert s.INCOMPLETE_LEADER_ID == "3e67fb09-e6c5-49c3-9e63-14c3b2f14a32"
agent = "agent-1"
issue = {"id": "issue-1", "identifier": "M-1", "status": "in_progress",
         "assignee_id": agent, "last_activity_at": "2026-11-17T00:02:00Z"}
run = {"id": "run-1", "agent_id": agent, "status": "completed",
       "started_at": "2026-11-17T00:01:00Z", "completed_at": "2026-11-17T00:02:00Z"}
def checkin(task="run-1"):
    return {"action": "wakeup_checkin", "created_at": "2026-11-17T00:01:50Z",
            "details": {"note": "checked", "task_id": task}}
def fired(at, action="wakeup_triggered", task="run-9"):
    return {"action": action, "created_at": at,
            "details": {"task_id": task} if task else {}}
def wait(**kw):
    return dict({"id": "w-1", "enabled": True, "disabled_at": None, "kind": "event",
                 "created_at": "2026-11-17T00:00:10Z",
                 "expires_at": "2026-11-18T00:00:00Z"}, **kw)
requested = []
def sweep(acts, wakes, target="in_progress"):
    def cli(args, timeout=90):
        if args[0:3] == ["multica", "issue", "runs"]:
            return [run]
        if args[0:3] == ["multica", "issue", "timeline"]:
            requested.append(args[args.index("--action") + 1].split(","))
            return acts
        if args[0:4] == ["multica", "issue", "comment", "list"]:
            return []
        if args[0:4] == ["multica", "issue", "wakeup", "list"]:
            return wakes
        if args[0:3] == ["multica", "issue", "get"]:
            return {"status": target}
        raise AssertionError("unexpected CLI call: " + repr(args))
    s.sh_json = cli
    s.load_incomplete_turns_state = lambda: ({"last_sweep_at": "2026-11-17T00:00:00Z",
        "processed_run_ids": [], "counts": {"M-1:agent-1": 1}}, None)
    s.now = lambda: s.parse_ts("2026-11-17T00:03:00Z")
    return s.collect_incomplete_turns([issue])
quiet = sweep([checkin()], [wait()])
assert quiet["actions"] == [] and quiet["state"]["counts"] == {}, quiet
assert sweep([checkin()], [wait(expires_at=None)])["actions"] == []
assert {"status_changed", "assignee_changed", "wakeup_checkin", "wakeup_triggered",
        "wakeup_timed_out"} <= set(requested[0]), requested
dead_target = wait(condition={"type": "other_issue", "identifier": "M-2", "state": "done"})
assert sweep([checkin()], [dead_target])["actions"] == []
for name, acts, wakes, target in (
        ("no wait", [checkin()], [], "in_progress"),
        ("expired", [checkin()], [wait(expires_at="2026-11-17T00:02:30Z")], "in_progress"),
        ("bad expiry", [checkin()], [wait(expires_at="unknown")], "in_progress"),
        ("disabled", [checkin()], [wait(enabled=False)], "in_progress"),
        ("errored", [checkin()], [wait(last_error="boom")], "in_progress"),
        ("dead target", [checkin()], [dead_target], "cancelled"),
        ("no check-in", [], [wait()], "in_progress"),
        ("other run's check-in", [checkin("run-0")], [wait()], "in_progress"),
        ("fired during run", [checkin(), fired("2026-11-17T00:01:30Z")], [], "in_progress"),
        ("fired without a run", [checkin(), fired("2026-11-17T00:02:30Z", task=None)], [], "in_progress"),
        ("fired, no check-in", [fired("2026-11-17T00:02:30Z")], [], "in_progress")):
    got = sweep(acts, wakes, target)["actions"]
    assert len(got) == 1 and got[0]["action"] == "assign_leader" \
        and got[0]["target_agent_id"] == s.INCOMPLETE_LEADER_ID, (name, got)
for action in ("wakeup_triggered", "wakeup_timed_out"):
    assert sweep([checkin(), fired("2026-11-17T00:02:30Z", action)], [])["actions"] == [], action
pure = s.classify_incomplete_turns([issue], {"issue-1": [run]}, {"issue-1": [checkin()]},
    {"issue-1": []}, {"issue-1": []}, s.incomplete_turns_default_state(),
    t=s.parse_ts("2026-11-17T00:03:00Z"))
assert pure["actions"][0]["action"] == "requeue_same_agent"
print("PASS M-720: check-in plus live or fired wait ends the turn; dead, missing or unrelated does not")
EOF
  npass=$((npass+1)); echo "ok - incomplete-turn-checkin-wait"
else
  nfail=$((nfail+1)); echo "not ok - incomplete-turn-checkin-wait"
fi

# M-650: `multica issue metadata get ... --output json` returns a raw JSON
# string (the ledger state itself), not the old `{"value": ...}` wrapper.
# Seed both shapes through the fake `multica` (s.sh) so the CLI boundary is
# exercised: the strict version returned (None, "bad metadata response") for
# the raw string and lost the whole 40-run incomplete-turn ledger.
check_meta() { # check_meta <name> <stdout-of-fake-multica>
  local name="$1" reply="$2"
  if python3 - "$name" "$reply" <<'EOF'; then
import importlib.machinery, importlib.util, json, sys
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
name, reply = sys.argv[1], sys.argv[2]
calls = []
def fake_sh(args, timeout=90):
    calls.append(args)
    assert args[0:4] == ["multica", "issue", "metadata", "get"], args
    return 0, reply, ""
s.sh = fake_sh
state, error = s.load_incomplete_turns_state()
ok = (error is None and isinstance(state, dict)
      and state.get("last_sweep_at") == "2026-11-17T00:00:00Z"
      and state.get("processed_run_ids") == ["run-1"]
      and state.get("counts") == {"M-1:a": 1}
      and calls and calls[0][-1] == s.INCOMPLETE_TURNS_KEY)
detail = json.dumps({"state": state, "error": error})
print(("PASS " if ok else "FAIL ") + name + " :: " + detail)
sys.exit(0 if ok else 1)
EOF
    npass=$((npass+1)); echo "ok - $name"
  else
    nfail=$((nfail+1)); echo "not ok - $name"
  fi
}
META_STATE='{"last_sweep_at":"2026-11-17T00:00:00Z","processed_run_ids":["run-1"],"counts":{"M-1:a":1}}'
check_meta "meta-raw-string" "$(python3 -c 'import json,sys; print(json.dumps(sys.argv[1]))' "$META_STATE")"
check_meta "meta-dict-value" "$(python3 -c 'import json,sys; print(json.dumps({"value": sys.argv[1]}))' "$META_STATE")"

# M-328: freeq_matches + freeq_has_ask_card, no network. Pure-function cases:
# trailing "?", Owner-decision phrases, and the three exclusions (WAKEUP
# marker, evidence block, fenced-code tail). Ask-card cases: a question_answer
# run within 15 min or sharing the comment's source_task_id exempts.
check_freeq() { # check_freeq <name> <content-json> <want-flagged>
  local name="$1" content="$2" want="$3"
  if python3 - "$name" "$content" "$want" <<'EOF'; then
import importlib.machinery, importlib.util, json, sys
path = "./orch-sweep"
loader = importlib.machinery.SourceFileLoader("s", path)
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
name, content, want = sys.argv[1], json.loads(sys.argv[2]), sys.argv[3] == "1"
got, signal = s.freeq_matches(content)
ok = (bool(got) == want)
detail = repr(signal[:80])
print(("PASS " if ok else "FAIL ") + name + " :: flagged=" + str(bool(got)) + " " + detail)
sys.exit(0 if ok else 1)
EOF
    npass=$((npass+1)); echo "ok - $name"
  else
    nfail=$((nfail+1)); echo "not ok - $name"
  fi
}
check_freeq "fq-trailing-question" '"Status update.\n\nCould we test on dsh-z and multica-main?"' 1
check_freeq "fq-owner-decision" '"Plan v2 ready.\n\nOne decision for the Owner: approve Plan v2 so M-285 can be built."' 1
check_freeq "fq-which-option" '"Two paths forward. Owner, please decide which option to take."' 1
check_freeq "fq-statement" '"Merged, NOT deployed. Evidence block posted on the card."' 0
check_freeq "fq-wakeup" '"[WAKEUP] armed: resume check at 18:30Z"' 0
check_freeq "fq-fenced-code" '"Run this:\n```\nfoo?\n```\nDone."' 0
check_freeq "fq-empty" '""' 0
check_askcard() { # check_askcard <name> <runs-json> <comment-json> <want-exempt>
  local name="$1" runs="$2" comment="$3" want="$4"
  if python3 - "$name" "$runs" "$comment" "$want" <<'EOF'; then
import importlib.machinery, importlib.util, json, sys
path = "./orch-sweep"
loader = importlib.machinery.SourceFileLoader("s", path)
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
name = sys.argv[1]
runs, comment, want = json.loads(sys.argv[2]), json.loads(sys.argv[3]), sys.argv[4] == "1"
got = s.freeq_has_ask_card(runs, comment)
ok = (bool(got) == want)
detail = "exempt=" + str(bool(got))
print(("PASS " if ok else "FAIL ") + name + " :: " + detail)
sys.exit(0 if ok else 1)
EOF
    npass=$((npass+1)); echo "ok - $name"
  else
    nfail=$((nfail+1)); echo "not ok - $name"
  fi
}
ASKRUN='[{"id":"r1","created_at":"2026-11-08T13:36:26Z","trigger_comment_id":null,"attribution":{"evidence":{"kind":"question_answer","ref_id":"card1"}}}]'
check_askcard "fq-ask-nearby-run" "$ASKRUN" '{"id":"c1","created_at":"2026-11-08T13:33:34Z","source_task_id":"r9"}' 1
check_askcard "fq-ask-same-run" "$ASKRUN" '{"id":"c1","created_at":"2026-11-08T10:00:00Z","source_task_id":"r1"}' 1
check_askcard "fq-no-ask" "$ASKRUN" '{"id":"c9","created_at":"2026-11-08T10:00:00Z","source_task_id":"r9"}' 0
check_askcard "fq-empty-runs" "[]" '{"id":"c1","created_at":"2026-11-08T13:33:34Z","source_task_id":"r9"}' 0

# M-391: illegal_endings_matches + illegal_has_same_run_driver, no network.
# Pure-function cases: each illegal signal fires, and the M-328-style
# exclusions (WAKEUP marker, evidence block, fenced-code body) stay silent.
# Driver cases: a same-run wakeup or ask card exempts, a stale wakeup does not.
check_illegal() { # check_illegal <name> <content-json> <want-flagged>
  local name="$1" content="$2" want="$3"
  if python3 - "$name" "$content" "$want" <<'EOF'; then
import importlib.machinery, importlib.util, json, sys
path = "./orch-sweep"
loader = importlib.machinery.SourceFileLoader("s", path)
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
name, content, want = sys.argv[1], json.loads(sys.argv[2]), sys.argv[3] == "1"
got, signal = s.illegal_endings_matches(content)
ok = (bool(got) == want)
detail = repr(signal[:80])
print(("PASS " if ok else "FAIL ") + name + " :: flagged=" + str(bool(got)) + " " + detail)
sys.exit(0 if ok else 1)
EOF
    npass=$((npass+1)); echo "ok - $name"
  else
    nfail=$((nfail+1)); echo "not ok - $name"
  fi
}
check_illegal "ie-standing-by" '"Work done. Standing by for next instructions."' 1
check_illegal "ie-stand-by" '"Stand by for instructions."' 1
check_illegal "ie-waiting-review" '"Done. Waiting for review."' 1
check_illegal "ie-lane-operator-needed" '"Lane operator needed to proceed."' 1
check_illegal "ie-architect-needed" '"Claude Architect needed for the verdict."' 1
check_illegal "ie-next-unnamed" '"Next: verify the deploy on dsh-z."' 1
check_illegal "ie-next-step" '"Next step is to confirm green CI."' 1
check_illegal "ie-someone-should" '"Someone should check the logs."' 1
check_illegal "ie-todo-for" '"To-do for follow-up: check the logs."' 1
check_illegal "ie-clean-statement" '"Merged, NOT deployed. Evidence block posted on the card."' 0
check_illegal "ie-evidence" '"Evidence block: done. Standing by for review."' 0
check_illegal "ie-wakeup" '"[WAKEUP] armed: standing by until 18:30Z"' 0
check_illegal "ie-fenced-code" '"Run this:\n```\nstanding by\n```\nDone."' 0
check_illegal "ie-question-owner" '"Could you approve Plan v2, Owner?"' 0
check_illegal "ie-next-named" '"Next: @owner please approve plan v2."' 0
check_ildriver() { # check_ildriver <name> <runs-json> <wakeups-json> <comment-json> <want-exempt>
  local name="$1" runs="$2" wakes="$3" comment="$4" want="$5"
  if python3 - "$name" "$runs" "$wakes" "$comment" "$want" <<'EOF'; then
import importlib.machinery, importlib.util, json, sys
path = "./orch-sweep"
loader = importlib.machinery.SourceFileLoader("s", path)
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
name = sys.argv[1]
runs, wakes = json.loads(sys.argv[2]), json.loads(sys.argv[3])
comment, want = json.loads(sys.argv[4]), sys.argv[5] == "1"
got = s.illegal_has_same_run_driver(runs, wakes, comment)
ok = (bool(got) == want)
detail = "exempt=" + str(bool(got))
print(("PASS " if ok else "FAIL ") + name + " :: " + detail)
sys.exit(0 if ok else 1)
EOF
    npass=$((npass+1)); echo "ok - $name"
  else
    nfail=$((nfail+1)); echo "not ok - $name"
  fi
}
SAMEWAKE='[{"id":"w1","enabled":true,"created_at":"2026-11-08T13:35:00Z"}]'
STALEWAKE='[{"id":"w1","enabled":true,"created_at":"2026-11-08T10:00:00Z"}]'
check_ildriver "ie-driver-wakeup-same-run" "[]" "$SAMEWAKE" '{"id":"c1","created_at":"2026-11-08T13:33:34Z","source_task_id":"r9"}' 1
check_ildriver "ie-driver-wakeup-stale" "[]" "$STALEWAKE" '{"id":"c1","created_at":"2026-11-08T13:33:34Z","source_task_id":"r9"}' 0
check_ildriver "ie-driver-ask-card" "$ASKRUN" "[]" '{"id":"c1","created_at":"2026-11-08T13:33:34Z","source_task_id":"r9"}' 1
# M-392 v2: the invariant (D2) is a pure function over collected facts, so the
# whole satisfier/driver matrix is testable without a board.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)

def fact(**kw):
    base = {"card": "M-1", "id": "i1", "status": "in_progress", "assignee_id": "a",
            "idle_min": 90, "active_run": False, "live_wakeups": 0, "open_asks": 0,
            "errors": [], "prs": [], "refs": [], "ref_status": {}, "open_pr": None,
            "children_progressible": False, "block_kind": None, "block_on": None,
            "account_state": "ok"}
    base.update(kw); return base

# 1. Each of the three satisfiers satisfies, and is reported as such.
for kw, want in (({"active_run": True}, "run"), ({"live_wakeups": 1}, "wakeup"),
                 ({"open_asks": 1}, "ask")):
    inv = s.build_invariant([fact(**kw)])
    assert inv["violators"] == [] and inv["satisfied_by"][want] == 1, (kw, inv)

# 2. Owner-held terminal statuses are out of scope, not violators.
assert "in_review" not in s.V2_STATUSES and "done" not in s.V2_STATUSES

# 3. Undriven in_progress -> one resume driver.
v = s.build_invariant([fact()])["violators"][0]
assert v["satisfier"] == "none" and v["proposed"]["cause"] == "resume"
assert v["proposed"]["flags"] == ["--after", "1m"], v

# 4. Unreadable runs fail closed to inspect, never silently satisfied.
v = s.build_invariant([fact(errors=["runs"])])["violators"][0]
assert v["proposed"]["action"] == "inspect", v

# 5. Leader-owned idle card is still driven (by waking the Leader), not skipped.
v = s.build_invariant([fact(assignee_id=s.LEAD_POOL[0])])["violators"][0]
assert v["proposed"]["leader_owned"] is True and v["proposed"]["cause"] == "resume"
assert s.build_invariant([fact(assignee_id="engineer")])["violators"][0]["proposed"].get("leader_owned") is None

# 6. Per-status drivers: todo starts, plan gate waits on the approval flip with
#    an expiry, wait_for_decision asks the Leader, deploy resumes the engineer.
v = s.build_invariant([fact(status="planing_2")])["violators"][0]["proposed"]
assert v["flags"][:2] == ["--until-status", "in_progress"] and "--expires-in" in v["flags"], v
assert s.build_invariant([fact(status="wait_for_decision")])["violators"][0]["proposed"]["action"] == "ask"
assert s.build_invariant([fact(status="todo")])["violators"][0]["proposed"]["cause"] == "start"
assert s.build_invariant([fact(status="agent_review_deploy")])["violators"][0]["proposed"]["cause"] == "deploy"

# 7. The pass is bounded and says so: scope total > checked cards, cap reported.
facts = [fact(card=f"M-{n}") for n in range(3)]
inv = s.build_invariant(facts, scope_total=9)
assert inv["checked"] == 3 and inv["scope"] == 9, inv

# M-717: the standing Leader wake target (M-269) is exempt from generic D2
# cause="resume" enforcement; ping_leader drives it instead.
lf = fact(card=s.LEADER_CARD, status="in_progress", assignee_id="ce07ea4f-d46b-4a5c-9c83-f08ab16b84a9",
          active_run=False, live_wakeups=0, open_asks=0, idle_min=90)
li = s.build_invariant([lf])
assert li["violators"] == [], li
nf = fact(card="M-999", status="in_progress", assignee_id="ce07ea4f-d46b-4a5c-9c83-f08ab16b84a9",
          active_run=False, live_wakeups=0, open_asks=0, idle_min=90)
ni = s.build_invariant([nf])
assert len(ni["violators"]) == 1 and ni["violators"][0]["proposed"]["cause"] == "resume", ni
print("PASS v2 invariant: run/wakeup/ask satisfied, in_review exempt, driver per status, leader-owned, read-fail closed, M-717 leader exempt")
EOF
  npass=$((npass+1)); echo "ok - v2-invariant"
else
  nfail=$((nfail+1)); echo "not ok - v2-invariant"
fi

# M-693: a quota-cooling assignee is never woken in a minute. Within 24 h the
# driver is one-shot `wake:cooldown` at the known reset; with no reset or a
# wait longer than a day the card is routed, and that route really reaches the
# Leader queue.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util, json
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
T = s.parse_ts("2026-12-02T03:00:00Z")

def fact(**kw):
    base = {"card": "M-1", "id": "i1", "status": "in_progress", "assignee_id": "a",
            "idle_min": 90, "active_run": False, "live_wakeups": 0, "open_asks": 0,
            "errors": [], "prs": [], "refs": [], "ref_status": {}, "open_pr": None,
            "children_progressible": False, "block_kind": None, "block_on": None,
            "account_state": "ok", "account_until": None, "account_reset_min": None}
    base.update(kw); return base

def drv(**kw):
    return s.build_invariant([fact(**kw)])["violators"][0]["proposed"]

# 1. Reset arithmetic: whole minutes + slack; sub-minute and past waits floor
#    to 1; a missing or unparseable timestamp is None (route, never guess).
assert s.cooldown_reset_min({"cooldown_until": "2026-12-02T03:45:00Z"}, T) == 48
assert s.cooldown_reset_min({"cooldown_until": "2026-12-02T03:00:10Z"}, T) == 3
assert s.cooldown_reset_min({"cooldown_until": "2026-12-02T02:00:00Z"}, T) == 1
assert s.cooldown_reset_min({}, T) is None
assert s.cooldown_reset_min({"cooldown_until": "garbage"}, T) is None
assert s.cooldown_reset_min(None, T) is None

# 2. Cooling in_progress / todo / agent_review_deploy: wake at the reset, never
#    the 1-minute start/resume/deploy wake, and never an expiring rule (an `at`
#    wake takes no --expires-in).
for st in ("in_progress", "todo", "agent_review_deploy"):
    d = drv(status=st, account_state="cooling", account_reset_min=48)
    assert d["action"] == "wake" and d["cause"] == "cooldown", (st, d)
    assert d["flags"] == ["--after", "48m"], (st, d)
    assert "--expires-in" not in d["flags"], (st, d)

# 3. The two waits that run nothing on a timer are untouched: wait_for_decision
#    is still an ask, planing_2 still waits on the approval flip.
assert drv(status="wait_for_decision", account_state="cooling",
           account_reset_min=48)["action"] == "ask"
plan = drv(status="planing_2", account_state="cooling", account_reset_min=48)
assert plan["flags"][:2] == ["--until-status", "in_progress"], plan

# 4. No reset, or a wait longer than a day, routes the card instead of parking
#    it on a dead account.
for kw in ({"account_reset_min": None}, {"account_reset_min": s.COOLDOWN_WAKE_MAX_MIN + 1}):
    d = drv(account_state="cooling", **kw)
    assert d["action"] == "reassign" and d["to"] == "next-eligible", (kw, d)

# 5. A healthy account keeps every existing driver byte-identical.
d = drv(account_state="ok")
assert d["cause"] == "resume" and d["flags"] == ["--after", "1m"], d
assert drv(status="todo", account_state="ok")["cause"] == "start"
assert drv(status="todo", account_state="cooldown-expired")["cause"] == "start"

# 6. The route is delivered: the invariant's reassign lands in the Leader queue
#    (today only blocked cards queue a reassign).
f = fact(card="M-42", status="in_progress", account_state="cooling", account_reset_min=None)
q = s.leader_queue_for([f], [], s.build_invariant([f]), [], 1, {}, {})
assert [x["card"] for x in q["reassign"]] == ["M-42"], q["reassign"]

# 7. End to end through collect_v2_facts + the dry pass: a cooling todo card is
#    armed at the reset through the single arming path, and stays covered.
issue = {"id": "i693", "identifier": "M-693", "status": "todo", "assignee_id": "eng",
         "last_activity_at": "2026-12-02T02:00:00Z", "title": "t", "description": "",
         "metadata": {}}
agent_row = {"eng": {"account": "go-hy4", "state": "cooling", "tier": "go-hy4",
                     "cooldown_until": "2026-12-02T03:45:00Z"}}
s.card_runs = lambda cid: []
s.card_wakeups = lambda cid: []
s.read_open_questions = lambda cid: (0, None)
# M-1275: children all in_review = Owner-acceptance wait, not a dead wakeup
_w = {"condition": {"type": "children_done"}, "enabled": True}
for _sts, _want in ((["in_review", "in_review"], True), (["in_review", "done"], True),
                    (["in_review", "blocked"], False), (["wait_for_decision"], False)):
    _got = s.classify_wakeup(_w, "M-1", None, s.datetime.now(s.timezone.utc), {}, {"M-1": _sts})
    assert _got[0] is _want, (_sts, _got)
print("PASS M-1275: children_done over in_review-only children stays live")
s.children_statuses = lambda key: None
s.target_status = lambda ref: None

def fake_sh(args, timeout=90):
    if args[0:4] == ["multica", "question", "list"]:
        return 0, json.dumps({"questions": []}), ""
    if args[0:3] == ["multica", "issue", "get"]:
        return 0, json.dumps({"id": "epic"}), ""
    if args[0:4] == ["multica", "issue", "metadata", "get"]:
        return 1, "", "key not found"
    if args[0:3] == ["multica", "agent", "tasks"]:
        return 0, "[]", ""
    raise AssertionError("unexpected call " + repr(args))
s.sh = fake_sh
out = s.sweep_v2([issue], T, {}, [], apply=False, limit=6, card_cap=40,
                 agent_row=agent_row, todos=[], wip={})
f = s.collect_v2_facts(issue, T, [], {}, {}, agent_row)
assert f["account_state"] == "cooling" and f["account_reset_min"] == 48, f
assert [a["cause"] for a in out["actions"]] == ["cooldown"], out["actions"]
cmd = out["actions"][0].get("command") or ""
assert "--after 48m" in cmd and "--after 1m" not in cmd, cmd
assert out["violators_after"] == [], out["violators_after"]
print("PASS M-693 cooldown driver: reset-time wake, route fallback, waits untouched, healthy unchanged")
EOF
  npass=$((npass+1)); echo "ok - m693-cooldown-driver"
else
  nfail=$((nfail+1)); echo "not ok - m693-cooldown-driver"
fi

# M-392 D3: blocked kinds - metadata wins, deterministic fallback otherwise,
# unverified fails closed, and Owner cards batch by cluster.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)

def fact(**kw):
    base = {"card": "M-1", "id": "i1", "status": "blocked", "assignee_id": "a",
            "idle_min": 300, "active_run": False, "live_wakeups": 0, "open_asks": 0,
            "errors": [], "prs": [], "refs": [], "ref_status": {}, "open_pr": None,
            "children_progressible": False, "block_kind": None, "block_on": None,
            "account_state": "ok"}
    base.update(kw); return base

b = s.classify_blocked
# metadata is authoritative, in all three kinds
for k in s.BLOCK_KINDS:
    c = b(fact(block_kind=k))
    assert c["kind"] == k and c["kind_source"] == "metadata", c
# an unknown metadata kind never auto-acts
c = b(fact(block_kind="someday"))
assert c["kind"] == "unverified" and c["driver"]["action"] == "inspect", c
# heuristic: open ask -> owner
assert b(fact(open_asks=1))["kind"] == "owner"
# heuristic: blocker still open -> dependency, one-shot wait with expiry
c = b(fact(ref_status={"M-7": "in_progress"}))
assert c["kind"] == "dependency" and c["driver"]["flags"][:2] == ["--until-issue", "M-7"], c
assert "--expires-in" in c["driver"]["flags"] and c["driver"]["flags"][-2:] == ["--on-timeout", "wake"]
# blocker already terminal -> stale parking, so the agent is the driver (no wait that never fires)
c = b(fact(block_on="M-7", ref_status={"M-7": "done"}))
assert c["kind"] == "agent" and c["kind_source"] == "heuristic:block_on-terminal", c
# progressible children -> wait on children_done
c = b(fact(children_progressible=True))
assert c["kind"] == "dependency" and c["driver"]["cause"] == "children", c
assert c["driver"]["flags"][:3] == ["--until-children-done", "--expires-in", s.CHILDREN_WAIT_EXPIRES]
# open PR -> wait for the next CI result, never a silent poll
pr = {"repo": "r", "n": 5, "state": "OPEN", "head": "abc", "verdict_on_head": None,
      "checks": {"total": 1, "failing": []}, "updated_at": "2026-11-16T00:00:00Z"}
c = b(fact(open_pr=pr, prs=[pr]))
assert c["kind"] == "dependency" and c["driver"]["flags"][:2] == ["--until-pr", "checks"], c
# dead account -> reassign; live-but-stuck assignee -> resume that assignee
assert b(fact(account_state="cooling"))["driver"]["action"] == "reassign"
assert b(fact())["kind"] == "agent" and b(fact())["driver"]["cause"] == "resume"

# Owner cards (metadata-declared, no open ask yet) sharing one blocker become
# ONE batched ask per cluster.
facts = [fact(card="M-31", block_kind="owner", block_on="PR#200"),
         fact(card="M-42", block_kind="owner", block_on="PR#200"),
         fact(card="M-85", block_kind="owner", block_on="M-325")]
blocked = [b(f) for f in facts]
q = s.leader_queue_for(facts, blocked, {"violators": []}, [], 1, {}, {})
assert len(q["owner_asks"]) == 2, q["owner_asks"]
assert [x["cards"] for x in q["owner_asks"] if x["cluster"] == "PR#200"] == [["M-31", "M-42"]]
print("PASS v2 blocked kinds: metadata/heuristic/unverified, per-kind driver, owner asks batched by cluster")
EOF
  npass=$((npass+1)); echo "ok - v2-blocked-kinds"
else
  nfail=$((nfail+1)); echo "not ok - v2-blocked-kinds"
fi

# M-392 D4: per-card budget. 6th wake is allowed, 7th is refused and escalated
# once that day; a create failure must not consume budget.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util, json
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
T = s.parse_ts("2026-11-17T03:00:00Z")
day = s.budget_day(T)
# The platform rejects a wakeup with no event and no `at` delay
# ("select at least one supported event"); the stub enforces that so a
# malformed flag set can never pass here again.
def platform_wakeup_ok(args):
    kind = args[args.index("--kind") + 1] if "--kind" in args else "event"
    if any(a.startswith("--until-") for a in args):
        return kind == "event"
    if kind == "at":
        return "--after" in args or "--at" in args
    if kind == "event":
        return "--event" in args
    return False


state = {"budget": {"d": day, "n": 5}}
calls, fail_create = [], [False]
def fake_sh(args, timeout=90):
    calls.append(args)
    if args[0:4] == ["multica", "issue", "metadata", "get"]:
        return 0, json.dumps({"value": json.dumps(state["budget"])}), ""
    if args[0:4] == ["multica", "issue", "metadata", "set"]:
        state["budget"] = json.loads(args[args.index("--value") + 1])
        return 0, "", ""
    if args[0:4] == ["multica", "issue", "wakeup", "create"]:
        assert platform_wakeup_ok(args), "platform: select at least one supported event " + repr(args)
        if fail_create[0]:
            return 1, "", "boom"
        return 0, json.dumps({"id": "w1"}), ""
    if args[0:3] == ["multica", "agent", "tasks"]:
        return 0, "[]", ""
    raise AssertionError("unexpected call " + repr(args))
s.sh = fake_sh

# 6th wake of the day: allowed, budget 5 -> 6, and it targets the assignee.
a = s.arm_wake("M-1", "i1", "resume", ["--after", "1m"], True, 6, T, agent_id="eng")
assert a["armed"] and a["budget_before"] == 5 and a["budget_after"] == 6, a
wake = next(c for c in calls if c[0:4] == ["multica", "issue", "wakeup", "create"])
assert wake[wake.index("--agent-id") + 1] == "eng", wake
assert "M-1: no live run" in wake[wake.index("--instruction") + 1]

# 7th: refused, escalated exactly once, and no wakeup create is attempted.
calls.clear()
a = s.arm_wake("M-1", "i1", "resume", ["--after", "1m"], True, 6, T, agent_id="eng")
assert a["refused"] == "budget-exhausted" and a["escalate"] is True, a
assert a["escalation_logged"] is True, a
assert not [c for c in calls if c[0:4] == ["multica", "issue", "wakeup", "create"]]
assert state["budget"]["esc"] == day and state["budget"]["n"] == 6
# second refusal the same day does not escalate again
calls.clear()
a = s.arm_wake("M-1", "i1", "resume", ["--after", "1m"], True, 6, T, agent_id="eng")
assert a["escalate"] is False and a["escalation_logged"] is False
assert not [c for c in calls if c[0:4] in (["multica", "issue", "wakeup", "create"],
                                          ["multica", "issue", "metadata", "set"])], calls

# A failed create spends no budget and reports the error.
state["budget"] = {"d": day, "n": 1}
fail_create[0] = True
a = s.arm_wake("M-1", "i1", "resume", ["--after", "1m"], True, 6, T, agent_id="eng")
assert not a["armed"] and a["error"] == "boom" and a["budget_after"] == 1 and state["budget"]["n"] == 1, a
# A repeating rule gets a fire cap so it can never run unbounded.
state["budget"] = {"d": day, "n": 0}
calls.clear()
a = s.arm_wake("M-1", "i1", "resume", ["--event", "comment.created", "--expires-in", "24h"],
               True, 6, T, agent_id="eng")
create = next(c for c in calls if c[0:4] == ["multica", "issue", "wakeup", "create"])
assert "--max-fires" in create and create[create.index("--max-fires") + 1] == str(s.WAKE_MAX_FIRES_DEFAULT), create
# Budget resets on a new ICT day.
state["budget"] = {"d": "2026-11-16", "n": 6}
fail_create[0] = False
a = s.arm_wake("M-1", "i1", "resume", ["--after", "1m"], True, 6, T, agent_id="eng")
assert a["armed"] and a["budget_before"] == 0 and a["budget_after"] == 1, a
print("PASS v2 wake budget: 6th allowed, 7th refused+escalated once, failed create free, ICT-day reset")
EOF
  npass=$((npass+1)); echo "ok - v2-wake-budget"
else
  nfail=$((nfail+1)); echo "not ok - v2-wake-budget"
fi

# M-392: the whole pass. Dry run executes zero `wakeup create` / `metadata set`;
# --apply arms one resume per undriven card and covers the violator list.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util, json
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
T = s.parse_ts("2026-11-17T03:00:00Z")
issues = [{"id": "i1", "identifier": "M-1", "status": "in_progress", "assignee_id": "a",
           "last_activity_at": "2026-11-17T00:00:00Z", "title": "M-1 thing",
           "description": "", "metadata": {}}]
s.card_runs = lambda cid: []
s.card_wakeups = lambda cid: []
s.read_open_questions = lambda cid: (0, None)
s.children_statuses = lambda key: None
s.target_status = lambda ref: None
budget_state = {}
calls = []


def platform_wakeup_ok(args):
    kind = args[args.index("--kind") + 1] if "--kind" in args else "event"
    if any(a.startswith("--until-") for a in args):
        return kind == "event"
    if kind == "at":
        return "--after" in args or "--at" in args
    if kind == "event":
        return "--event" in args
    return False


def fake_sh(args, timeout=90):
    calls.append(args)
    if args[0:4] == ["multica", "issue", "metadata", "get"]:
        if not budget_state:
            return 1, "", "key not found on issue"
        return 0, json.dumps({"value": json.dumps(budget_state)}), ""
    if args[0:4] == ["multica", "issue", "metadata", "set"]:
        budget_state.clear(); budget_state.update(json.loads(args[args.index("--value") + 1]))
        return 0, "", ""
    if args[0:4] == ["multica", "issue", "wakeup", "create"]:
        assert platform_wakeup_ok(args), "platform: select at least one supported event " + repr(args)
        return 0, json.dumps({"id": "w1"}), ""
    if args[0:3] == ["multica", "issue", "get"]:
        return 0, "", ""
    if args[0:3] == ["multica", "agent", "tasks"]:
        return 0, "[]", ""
    raise AssertionError("unexpected call " + repr(args))
s.sh = fake_sh
WRITES = lambda: [c for c in calls if c[0:4] in
                  (["multica", "issue", "wakeup", "create"],
                   ["multica", "issue", "metadata", "set"])]

dry = s.sweep_v2(issues, T, {}, [], apply=False, limit=6, card_cap=40,
                 agent_row={}, todos=[], wip={})
assert WRITES() == [], WRITES()
assert dry["checked"] == 1 and len(dry["violators"]) == 1, dry["violators"]
assert dry["actions"][0]["dry_run"] is True
assert dry["violators_after"] == [] and dry["covered"]["M-1"].startswith("wakeup:"), dry["covered"]

calls.clear()
applied = s.sweep_v2(issues, T, {}, [], apply=True, limit=6, card_cap=40,
                     agent_row={}, todos=[], wip={})
w = WRITES()
assert len([c for c in w if c[0:4] == ["multica", "issue", "wakeup", "create"]]) == 1, w
create = next(c for c in w if c[0:4] == ["multica", "issue", "wakeup", "create"])
assert create[create.index("--kind") + 1] == "at" and create[create.index("--after") + 1] == "1m", create
assert len([c for c in w if c[0:4] == ["multica", "issue", "metadata", "set"]]) == 1, w
assert applied["actions"][0]["armed"] and applied["actions"][0]["budget_after"] == 1
assert budget_state.get("n") == 1, budget_state
assert applied["violators_after"] == []

# Coverage must be real. A failed create is an escalation, never coverage.
s.arm_wake = lambda *a, **k: {"card": "M-1", "cause": "resume", "armed": False,
                              "budget_before": 0, "budget_after": 0,
                              "error": "Invalid request: bad wakeup"}
failed = s.sweep_v2(issues, T, {}, [], apply=True, limit=6, card_cap=40,
                    agent_row={}, todos=[], wip={})
assert failed["violators_after"] == ["M-1"], failed["violators_after"]
assert failed["escalations"][0]["reason"] == "wakeup-create-failed", failed["escalations"]

# ...and a Leader queue that never left the box covers nothing either.
s.arm_wake = lambda *a, **k: {"card": "M-2", "cause": "resume", "armed": True,
                              "wakeup_kind": "after", "budget_before": 0,
                              "budget_after": 1}
wfd = [dict(issues[0], identifier="M-2", status="wait_for_decision")]
undelivered = s.sweep_v2(wfd, T, {}, [], apply=True, limit=6, card_cap=40,
                         agent_row={}, todos=[], wip={})
assert undelivered["leader_ping"]["arm"] is False, undelivered["leader_ping"]
assert undelivered["violators_after"] == ["M-2"], undelivered["violators_after"]

# An idle engineer with no todo yields exactly ONE batched cut_next; with a
# todo on the board the Leader is not asked to cut.
assert len(applied["leader_queue"]["cut_next"]) == 1, applied["leader_queue"]
with_todo = s.sweep_v2(issues, T, {}, [], apply=False, limit=6, card_cap=40,
                       agent_row={}, todos=[{"identifier": "M-9"}], wip={})
assert with_todo["leader_queue"]["cut_next"] == [], with_todo["leader_queue"]
print("PASS v2 pass: dry run writes nothing, --apply arms one resume, cut_next batched once")
EOF
  npass=$((npass+1)); echo "ok - v2-pass-dry-run"
else
  nfail=$((nfail+1)); echo "not ok - v2-pass-dry-run"
fi

# M-392: the batched Leader ping replaces the hash gate - arm once when the
# queue is non-empty and nothing is pending or recent, never on an empty queue.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util, json
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
T = s.parse_ts("2026-11-17T03:00:00Z")
lead = s.LEAD_POOL[0]
issues = [{"id": "epic", "identifier": s.LEADER_CARD, "status": "in_progress"}]
q = {"owner_asks": [{"cluster": "PR#200", "cards": ["M-31"]}], "decisions": [],
     "plans": [], "reassign": [], "verdicts": [], "cut_next": [], "items": 1}
calls, wakeups, arm_state = [], [[]], {"v": None}
mentions = {}


def platform_wakeup_ok(args):
    kind = args[args.index("--kind") + 1] if "--kind" in args else "event"
    if any(a.startswith("--until-") for a in args):
        return kind == "event"
    if kind == "at":
        return "--after" in args or "--at" in args
    if kind == "event":
        return "--event" in args
    return False


def fake_sh(args, timeout=90):
    calls.append(args)
    if args[0:4] == ["multica", "issue", "wakeup", "create"]:
        assert platform_wakeup_ok(args), "platform: select at least one supported event " + repr(args)
        return 0, json.dumps({"id": "lw1"}), ""
    if args[0:4] == ["multica", "issue", "comment", "add"]:
        assert "--content-file" in args, "mention must use --content-file: " + repr(args)
        path = args[args.index("--content-file") + 1]
        with open(path, encoding="utf-8") as fh:
            body = fh.read()
        mentions[args[4]] = body
        return 0, json.dumps({"trigger_outcomes": [
            {"target_type": "agent", "target_id": lead, "status": "queued"}]}), ""
    if args[0:4] == ["multica", "issue", "metadata", "get"]:
        if arm_state["v"] is None:
            return 1, "", "key not found"
        return 0, json.dumps({"value": json.dumps(arm_state["v"])}), ""
    if args[0:4] == ["multica", "issue", "metadata", "set"]:
        arm_state["v"] = json.loads(args[args.index("--value") + 1])
        return 0, "", ""
    if args[0:3] == ["multica", "agent", "tasks"]:
        return 0, "[]", ""
    raise AssertionError("unexpected call " + repr(args))
s.sh = fake_sh
s.card_wakeups = lambda cid: wakeups[0]

# empty queue: nothing armed, and no issue read either
ping = s.ping_leader({"items": 0}, [], T, True, {}, {})
assert ping["arm"] is False and ping["reason"] == "queue-empty" and calls == []

# non-empty, nothing pending: one mention on the epic to the Leader (M-1301:
# architect-tier leaders are never wakeup-create targets)
dry = s.ping_leader(q, issues, T, False, {}, {})
assert dry["arm"] is False and dry["reason"] == "would-arm", dry
assert not [c for c in calls if c[0:4] in (["multica", "issue", "wakeup", "create"],
                                           ["multica", "issue", "comment", "add"],
                                           ["multica", "issue", "metadata", "set"])], calls
ping = s.ping_leader(q, issues, T, True, {}, {})
assert ping["arm"] is True and ping["reason"] == "armed", ping
assert ping.get("wakeup_kind") == "mention", ping
assert not [c for c in calls if c[0:4] == ["multica", "issue", "wakeup", "create"]], calls
add = next(c for c in calls if c[0:4] == ["multica", "issue", "comment", "add"])
assert add[4] == "epic", add
body = mentions["epic"]
assert f"mention://agent/{lead}" in body, body
assert "Leader queue from orch-sweep" in body, body

# a pending Leader wakeup means the queue is already delivered
calls.clear()
wakeups[0] = [{"id": "w", "agent_id": lead, "enabled": True, "disabled_at": None,
               "condition": {}, "event_types": [], "created_at": "2026-11-17T02:59:00Z"}]
ping = s.ping_leader(q, issues, T, True, {}, {})
assert ping["arm"] is False and ping["reason"] == "leader-wake-pending" and calls == []

# fired wakeups do not block, but the 60-min spacing does. Clear the recorded
# arm from the call above so this case exercises spacing, not the 6 h gate.
arm_state["v"] = None
wakeups[0] = [{"id": "w", "agent_id": lead, "enabled": False, "disabled_at": None,
               "condition": {}, "event_types": [], "created_at": "2026-11-17T02:30:00Z"}]
ping = s.ping_leader(q, issues, T, True, {}, {})
assert ping["arm"] is False and ping["reason"] == "spaced", ping
wakeups[0] = [{"id": "w", "agent_id": lead, "enabled": False, "disabled_at": None,
               "condition": {}, "event_types": [], "created_at": "2026-11-17T01:00:00Z"}]
calls.clear()
ping = s.ping_leader(q, issues, T, True, {}, {})
assert ping["arm"] is True and ping["reason"] == "armed", ping
assert len([c for c in calls if c[0:4] == ["multica", "issue", "comment", "add"]]) == 1, calls
print("PASS v2 leader ping: batched, once per 60 min, skipped when pending or empty")
EOF
  npass=$((npass+1)); echo "ok - v2-leader-ping"
else
  nfail=$((nfail+1)); echo "not ok - v2-leader-ping"
fi

# M-652: a native ask card has no CLI list-by-issue. Its open state is the
# unfinished run parked on it; an answered or expired ask leaves no parked run.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util, json
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
T = s.parse_ts("2026-11-29T09:00:00Z")
ask_run = {"id": "parked", "status": "blocked", "completed_at": None,
           "trigger_evidence_kind": "question_answer",
           "attribution": {"evidence": {"kind": "question_answer", "ref_id": "ask-1"}}}
assert s.parked_ask_refs([ask_run]) == ["ask-1"]
assert s.parked_ask_refs([dict(ask_run, completed_at="2026-11-29T08:00:00Z")]) == []
assert s.parked_ask_refs([dict(ask_run, status="cancelled")]) == []
assert s.parked_ask_refs([dict(ask_run, trigger_evidence_kind="issue_assignment")]) == []
assert s.parked_ask_refs([{"status": "blocked", "attribution": {}}]) == []


def queue_for(runs):
    s.card_runs = lambda cid: runs
    s.card_wakeups = lambda cid: []
    s.read_open_questions = lambda cid: (0, None)  # legacy questions only
    s.children_statuses = lambda key: None
    s.target_status = lambda ref: None

    def fake_sh(args, timeout=90):
        if args[0:4] == ["multica", "question", "list"]:
            return 0, json.dumps({"questions": []}), ""
        if args[0:3] == ["multica", "issue", "get"]:
            return 0, json.dumps({"id": "epic"}), ""
        if args[0:4] == ["multica", "issue", "metadata", "get"]:
            return 1, "", "key not found"
        if args[0:3] == ["multica", "agent", "tasks"]:
            return 0, "[]", ""
        raise AssertionError("unexpected call " + repr(args))
    s.sh = fake_sh
    issues = [{"id": "i591", "identifier": "M-591", "status": "wait_for_decision",
               "assignee_id": "owner", "last_activity_at": "2026-11-29T04:00:00Z",
               "title": "M-591", "description": "", "metadata": {}}]
    return s.sweep_v2(issues, T, {}, [], apply=False, limit=6, card_cap=40,
                      agent_row={}, todos=[{"identifier": "M-9"}], wip={})


open_q = queue_for([ask_run])
assert open_q["violators"] == [] and open_q["satisfied_by"]["ask"] == 1, open_q
assert open_q["leader_queue"]["decisions"] == [], open_q["leader_queue"]
# Answered: the park is cancelled, so the stale card goes back to the Leader.
answered_q = queue_for([dict(ask_run, status="cancelled", completed_at="2026-11-29T08:00:00Z")])
assert [x["card"] for x in answered_q["leader_queue"]["decisions"]] == ["M-591"], answered_q["leader_queue"]
print("PASS M-652 ask card: open native ask satisfies D2, answered ask returns to decisions")
EOF
  npass=$((npass+1)); echo "ok - m652-open-ask"
else
  nfail=$((nfail+1)); echo "not ok - m652-open-ask"
fi

# M-652: an unchanged Leader queue is re-armed at most once per 6 h. Identity
# is kind + cards/PR heads; idle minutes and the idle-agent list are excluded.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util, json
from datetime import timedelta
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
T = s.parse_ts("2026-11-29T09:00:00Z")
lead = s.LEAD_POOL[0]
issues = [{"id": "epic", "identifier": s.LEADER_CARD, "status": "in_progress"}]
def q(decision, idle=120):
    return {"owner_asks": [], "decisions": [{"card": decision, "idle_min": idle}],
            "plans": [], "reassign": [], "verdicts": [],
            "cut_next": [{"agents": ["a", "b"], "names": ["A", "B"]}], "items": 2}
state, wakeups, calls = {"v": None}, [[]], []
wakeups[0] = [{"id": "w", "agent_id": lead, "enabled": False, "disabled_at": None,
               "condition": None, "event_types": [], "created_at": "2026-11-29T06:00:00Z"}]

def fake_sh(args, timeout=90):
    calls.append(args)
    if args[0:4] == ["multica", "issue", "metadata", "get"]:
        if state["v"] is None:
            return 1, "", "key not found"
        return 0, json.dumps({"value": json.dumps(state["v"])}), ""
    if args[0:4] == ["multica", "issue", "metadata", "set"]:
        state["v"] = json.loads(args[args.index("--value") + 1])
        return 0, "", ""
    if args[0:4] == ["multica", "issue", "comment", "add"]:
        return 0, json.dumps({"trigger_outcomes": [
            {"target_type": "agent", "target_id": lead, "status": "queued"}]}), ""
    if args[0:4] == ["multica", "issue", "wakeup", "create"]:
        return 0, json.dumps({"id": "lw1"}), ""
    if args[0:3] == ["multica", "agent", "tasks"]:
        return 0, "[]", ""
    raise AssertionError("unexpected call " + repr(args))
s.sh = fake_sh
s.card_wakeups = lambda cid: wakeups[0]

# first arm records the queue identity
p = s.ping_leader(q("M-1"), issues, T, True, {}, {})
assert p["arm"] and state["v"]["sig"] == s.leader_queue_identity(q("M-1")), p
assert state["v"]["at"] == "2026-11-29T09:00:00Z", state
# idle minutes and the idle-agent list change, but the queue does not
calls.clear()
p2 = s.ping_leader(q("M-1", idle=999), issues, T + timedelta(hours=2), True, {}, {})
assert not p2["arm"] and p2["reason"] == "unchanged-queue", p2
assert not [c for c in calls if c[0:4] in (["multica", "issue", "wakeup", "create"],
                                           ["multica", "issue", "comment", "add"])]
# a changed card arms under the 60-min spacing and replaces the identity
p3 = s.ping_leader(q("M-2"), issues, T + timedelta(hours=2), True, {}, {})
assert p3["arm"] and p3["reason"] == "armed", p3
assert state["v"]["sig"] == s.leader_queue_identity(q("M-2"))
# unchanged again, but past the 6 h window -> arm once more
calls.clear()
p4 = s.ping_leader(q("M-2"), issues, T + timedelta(hours=9), True, {}, {})
assert p4["arm"] and p4["reason"] == "armed", p4
assert any(c[0:4] == ["multica", "issue", "comment", "add"] for c in calls)
print("PASS M-652 leader re-arm: unchanged 6h gate, changed card arms, idle noise excluded")
EOF
  npass=$((npass+1)); echo "ok - m652-queue-rearm"
else
  nfail=$((nfail+1)); echo "not ok - m652-queue-rearm"
fi

# M-657: a run parked on the Owner's plan verdict is an open Owner wait. A
# planing_2 card with such a run is not a D2 violator, is absent from the Leader
# queue's `plans`, and its gate_waiting row is marked non-routable. Without the
# parked run the card is still reported as before.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util, json
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
T = s.parse_ts("2026-11-29T13:00:00Z")
plan_run = {"id": "parked-plan", "status": "blocked", "completed_at": None,
            "trigger_evidence_kind": "plan_verdict",
            "attribution": {"evidence": {"kind": "plan_verdict",
                                          "ref_id": "01a22665-7701-720a-a365-4f60a0645e6c"}}}
ask_run = {"id": "parked-ask", "status": "blocked", "completed_at": None,
           "trigger_evidence_kind": "question_answer",
           "attribution": {"evidence": {"kind": "question_answer", "ref_id": "ask-1"}}}
# General helper counts the plan verdict; ask-only helper stays back-compatible.
assert s.parked_owner_waits([plan_run]) == [
    {"kind": "plan_verdict", "ref": "01a22665-7701-720a-a365-4f60a0645e6c"}]
assert s.parked_ask_refs([plan_run]) == []
assert s.parked_ask_refs([ask_run]) == ["ask-1"]
assert s.parked_owner_waits([dict(plan_run, completed_at="2026-11-29T12:00:00Z")]) == []
assert s.parked_owner_waits([dict(plan_run, status="cancelled")]) == []
assert s.parked_owner_waits([dict(plan_run, trigger_evidence_kind="issue_assignment")]) == []

issue = {"id": "i629", "identifier": "M-629", "status": "planing_2",
         "assignee_id": "member", "last_activity_at": "2026-11-29T09:00:00Z",
         "title": "M-629 plan", "description": "", "metadata": {}}

# gate_waiting rows: parked -> non-routable; bare -> routable.
parked_row = s.gate_waiting_rows([issue], lambda cid: [plan_run])[0]
assert parked_row["card"] == "M-629" and parked_row["routable"] is False, parked_row
assert parked_row["waiting_on_owner"] == ["plan_verdict"], parked_row
bare_row = s.gate_waiting_rows([issue], lambda cid: [])[0]
assert bare_row.get("routable") is not False and "waiting_on_owner" not in bare_row, bare_row


def sweep_with(runs):
    s.card_runs = lambda cid: runs
    s.card_wakeups = lambda cid: []
    s.read_open_questions = lambda cid: (0, None)
    s.children_statuses = lambda key: None
    s.target_status = lambda ref: None

    def fake_sh(args, timeout=90):
        if args[0:4] == ["multica", "question", "list"]:
            return 0, json.dumps({"questions": []}), ""
        if args[0:3] == ["multica", "issue", "get"]:
            return 0, json.dumps({"id": "epic"}), ""
        if args[0:4] == ["multica", "issue", "metadata", "get"]:
            return 1, "", "key not found"
        if args[0:3] == ["multica", "agent", "tasks"]:
            return 0, "[]", ""
        raise AssertionError("unexpected call " + repr(args))
    s.sh = fake_sh
    return s.sweep_v2([issue], T, {}, [], apply=False, limit=6, card_cap=40,
                      agent_row={}, todos=[{"identifier": "M-9"}], wip={})


parked = sweep_with([plan_run])
assert parked["violators"] == [] and parked["satisfied_by"]["ask"] == 1, parked
assert parked["leader_queue"]["plans"] == [], parked["leader_queue"]
fact = s.collect_v2_facts(issue, T, [], {}, {}, {})
assert "plan_verdict" in fact["owner_wait_kinds"], fact
# Verdict delivered: the park is cancelled, so the card is reported again.
answered = sweep_with([dict(plan_run, status="cancelled", completed_at="2026-11-29T12:00:00Z")])
assert [v["card"] for v in answered["violators"]] == ["M-629"], answered["violators"]
assert [x["card"] for x in answered["leader_queue"]["plans"]] == ["M-629"], answered["leader_queue"]
print("PASS M-657 plan verdict: parked run satisfies D2, clears plans, marks gate non-routable; bare card reported")
EOF
  npass=$((npass+1)); echo "ok - m657-plan-verdict-park"
else
  nfail=$((nfail+1)); echo "not ok - m657-plan-verdict-park"
fi

# M-588 B1b: the deterministic role split. Pure-function cases, no board and
# no writes: bucket stability, the 30% distribution, pct=0, fail-closed when
# the Role is offline or the config is missing, never re-split a recorded card,
# a dry pass writes nothing, a card that already ran is not eligible, a card
# already handed to a named agent is not relabelled, and a failed write keeps
# the arm the pass already decided.
check_rp() { # check_rp <case>
  local name="$1"
  if python3 - "$name" <<'EOF'; then
import importlib.machinery, importlib.util, json, sys
from datetime import timedelta
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
name = sys.argv[1]
ENG, LEAD = "eng-role", "lead-role"
CFG = {"pct": 30, "engineer_role_id": ENG, "lead_role_id": LEAD, "max_wip": 1}
# G1: these fields used to gate readiness; they must no longer matter.
OFFLINE = {ENG: {"name": "Engineer Role", "status": "offline", "runtime_bound": False, "archived_at": None},
           LEAD: {"name": "Management Role", "status": "offline", "runtime_bound": False, "archived_at": None}}
NOW = s.now().strftime("%Y-%m-%dT%H:%M:%SZ")
STALE = (s.now() - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
def route(flag=True, tiers=None):
    if tiers is None:
        tiers = [{"name": "go-hy4", "enabled": True, "manual_only": False, "cooldown_until": None,
                  "members": [{"runtime_id": "rt-1", "runtime_status": "online",
                               "runtime_last_seen_at": NOW, "free_slots": 3}]}]
    return {"flag_on": flag, "tiers": tiers}
ROUTE_OK = route()
def issue(n, status="todo", assignee=None, md=None):
    return {"id": n, "identifier": "M-" + n, "status": status,
            "assignee_id": assignee, "metadata": md or {}}
def role_id():
    for i in range(1000):
        if s.role_pilot_bucket("card-%d" % i) < 30:
            return "card-%d" % i
    raise AssertionError("no role bucket")
def named_id():
    for i in range(1000):
        if s.role_pilot_bucket("card-%d" % i) >= 30:
            return "card-%d" % i
    raise AssertionError("no named bucket")
def build(issues, board=None, names=None, cfg=None, err=None, apply=False, write=None,
          runs=None, routes=None):
    # `runs` and `routes` are stubbed: the harness must never shell out to the
    # real multica CLI (CI has none, and real card uuids are not available here).
    rts = {"eng-role": ROUTE_OK, "lead-role": ROUTE_OK} if routes is None else routes
    return s.build_role_pilot(issues, board or {}, names or OFFLINE, cfg or CFG, err,
                              apply=apply, write_fn=write or (lambda i, p: (0, "")),
                              runs_fn=runs or (lambda i: []),
                              config_path="role-pilot.test.json",
                              route_fn=lambda rid: rts.get(rid, {"__error__": "route_not_seeded"}),
                              route_now=s.now())
ok, detail = True, ""
if name == "rp-arm-stable":
    card = role_id()
    arms = [build([issue(card)])["eligible"][0]["arm"] for _ in range(3)]
    ok = arms == ["role"] * 3 and len(set(arms)) == 1
    detail = ",".join(arms)
elif name == "rp-arm-30pct":
    hits = sum(1 for i in range(10000) if s.role_pilot_bucket("u-%d" % i) < 30)
    share = hits / 100.0
    ok = abs(share - 30.0) <= 1.5
    detail = "share=%.2f%%" % share
elif name == "rp-arm-pct0":
    cfg = dict(CFG, pct=0)
    r = build([issue(role_id())], cfg=cfg)
    ok = r["counts"]["role"] == 0 and r["eligible"][0]["arm"] == "named"
    detail = json.dumps(r["counts"])
elif name == "rp-route-offline-field-ignored":
    # G1: "offline"/"runtime_bound false" on the agent row no longer gate a Role.
    r = build([issue(role_id())], names=OFFLINE)
    e = r["eligible"][0]
    ok = (e["arm"] == "role" and e["reason"] is None and r["counts"]["fallback"] == 0
          and r["engineer_role"]["route"]["readable"] is True)
    detail = json.dumps({"arm": e["arm"], "reason": e["reason"],
                         "engineer_role": r["engineer_role"]})
elif name == "rp-route-cli-read":
    # The fake multica on PATH answers `agent role-route` with a seeded route.
    seeded = s.role_route(ENG)
    ready, reason = s.role_route_ready(seeded)
    ok = (seeded.get("flag_on") is True and ready is True and reason is None)
    detail = json.dumps({"route": seeded, "ready": ready, "reason": reason})
elif name == "rp-route-flag-off":
    r = build([issue(role_id())], routes={ENG: route(flag=False), LEAD: route(flag=False)})
    e = r["eligible"][0]
    ok = (e["arm"] == "named" and e["reason"] == "role_flag_off"
          and any(x["reason"] == "role_flag_off" for x in r["skipped"]))
    detail = json.dumps({"arm": e["arm"], "reason": e["reason"], "skipped": r["skipped"]})
elif name == "rp-route-no-online-runtime":
    tiers = [{"name": "t", "enabled": True, "manual_only": False, "cooldown_until": None,
              "members": [{"runtime_id": "rt-1", "runtime_status": "offline",
                           "runtime_last_seen_at": NOW, "free_slots": 3}]}]
    r = build([issue(role_id())], routes={ENG: route(tiers=tiers), LEAD: route(tiers=tiers)})
    e = r["eligible"][0]
    ok = (e["arm"] == "named" and e["reason"] == "role_route_no_online_runtime"
          and any(x["reason"] == "role_route_no_online_runtime" for x in r["skipped"]))
    detail = json.dumps({"arm": e["arm"], "reason": e["reason"], "skipped": r["skipped"]})
elif name == "rp-route-stale-runtime":
    tiers = [{"name": "t", "enabled": True, "manual_only": False, "cooldown_until": None,
              "members": [{"runtime_id": "rt-1", "runtime_status": "online",
                           "runtime_last_seen_at": STALE, "free_slots": 3}]}]
    r = build([issue(role_id())], routes={ENG: route(tiers=tiers), LEAD: route(tiers=tiers)})
    e = r["eligible"][0]
    ok = (e["arm"] == "named" and e["reason"] == "role_route_no_online_runtime")
    detail = json.dumps({"arm": e["arm"], "reason": e["reason"]})
elif name == "rp-route-no-capacity":
    tiers = [{"name": "t", "enabled": True, "manual_only": False, "cooldown_until": None,
              "members": [{"runtime_id": "rt-1", "runtime_status": "online",
                           "runtime_last_seen_at": NOW, "free_slots": 0}]}]
    r = build([issue(role_id())], routes={ENG: route(tiers=tiers), LEAD: route(tiers=tiers)})
    e = r["eligible"][0]
    ok = (e["arm"] == "named" and e["reason"] == "role_route_no_capacity"
          and any(x["reason"] == "role_route_no_capacity" for x in r["skipped"]))
    detail = json.dumps({"arm": e["arm"], "reason": e["reason"], "skipped": r["skipped"]})
elif name == "rp-route-probe-error":
    r = build([issue(role_id())], routes={ENG: {"__error__": "rc=1 unknown command"},
                                          LEAD: {"__error__": "rc=1 unknown command"}})
    e = r["eligible"][0]
    ok = (e["arm"] == "named" and e["reason"] == "role_route_unreadable"
          and any(x["reason"] == "role_route_unreadable" for x in r["skipped"])
          and r["engineer_role"]["route"] == {"readable": False})
    detail = json.dumps({"arm": e["arm"], "reason": e["reason"], "skipped": r["skipped"]})
elif name == "rp-route-no-eligible-tier":
    tiers = [{"name": "manual", "enabled": True, "manual_only": True, "cooldown_until": None,
              "members": [{"runtime_id": "rt-1", "runtime_status": "online",
                           "runtime_last_seen_at": NOW, "free_slots": 3}]},
             {"name": "cool", "enabled": True, "manual_only": False,
              "cooldown_until": (s.now() + timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ"),
              "members": [{"runtime_id": "rt-2", "runtime_status": "online",
                           "runtime_last_seen_at": NOW, "free_slots": 3}]}]
    r = build([issue(role_id())], routes={ENG: route(tiers=tiers), LEAD: route(tiers=tiers)})
    e = r["eligible"][0]
    ok = (e["arm"] == "named" and e["reason"] == "role_route_no_eligible_tier")
    detail = json.dumps({"arm": e["arm"], "reason": e["reason"]})
elif name == "rp-config-missing":
    r = build([issue(role_id())], cfg={"pct": 0, "engineer_role_id": ENG, "lead_role_id": LEAD, "max_wip": 1},
              err="config_missing")
    ok = (r["status"] == "config_missing" and r["pct"] == 0
          and r["eligible"][0]["arm"] == "named" and r["eligible"][0]["reason"] == "config_missing")
    detail = json.dumps({"status": r["status"], "pct": r["pct"], "arm": r["eligible"][0]["arm"]})
elif name == "rp-never-resplit":
    card = role_id()
    rec = json.dumps({"arm": "named", "pct": 30, "bucket": 99, "reason": None})
    r = build([issue(card, md={"role_pilot": rec})])
    ok = r["eligible"] == [] and r["counts"]["existing"] == 1
    detail = json.dumps(r["counts"])
elif name == "rp-dry-run-no-write":
    calls = []
    r = build([issue(role_id())], apply=False, write=lambda i, p: calls.append(i) or (0, ""))
    ok = calls == [] and r["recorded"] == [] and r["apply"] is False
    detail = "writes=%d" % len(calls)
elif name == "rp-not-yet-run":
    card = named_id()
    r = build([issue(card)], board={"M-" + card: 2})
    ok = r["eligible"] == [] and r["skipped"][0]["reason"] == "already_run"
    detail = json.dumps(r["skipped"])
elif name == "rp-pre-assigned":
    calls = []
    card = role_id()
    r = build([issue(card, assignee="named-agent")], apply=True,
              write=lambda i, p: calls.append(i) or (0, ""))
    ok = (r["eligible"] == [] and r["skipped"][0]["reason"] == "pre_assigned" and calls == [])
    detail = json.dumps({"skipped": r["skipped"], "writes": len(calls)})
elif name == "rp-runs-unreadable":
    card = role_id()
    r = build([issue(card)], runs=lambda i: {"__error__": "no multica on PATH"})
    ok = r["eligible"] == [] and r["skipped"][0]["reason"] == "runs_unreadable"
    detail = json.dumps(r["skipped"])
elif name == "rp-write-failure-keeps-arm":
    card = role_id()
    r = build([issue(card)], apply=True, write=lambda i, p: (1, "boom"))
    ok = (r["eligible"][0]["arm"] == "role" and r["recorded"][0]["written"] is False
          and r["counts"]["role"] == 1)
    detail = json.dumps({"arm": r["eligible"][0]["arm"], "recorded": r["recorded"]})
else:
    ok, detail = False, "unknown case " + name
print(("PASS " if ok else "FAIL ") + name + " :: " + detail)
sys.exit(0 if ok else 1)
EOF
    npass=$((npass+1)); echo "ok - $name"
  else
    nfail=$((nfail+1)); echo "not ok - $name"
  fi
}

check_rp "rp-arm-stable"
check_rp "rp-arm-30pct"
check_rp "rp-arm-pct0"
check_rp "rp-route-offline-field-ignored"
check_rp "rp-route-cli-read"
check_rp "rp-route-flag-off"
check_rp "rp-route-no-online-runtime"
check_rp "rp-route-stale-runtime"
check_rp "rp-route-no-capacity"
check_rp "rp-route-probe-error"
check_rp "rp-route-no-eligible-tier"
check_rp "rp-config-missing"
check_rp "rp-never-resplit"
check_rp "rp-dry-run-no-write"
check_rp "rp-not-yet-run"
check_rp "rp-pre-assigned"
check_rp "rp-runs-unreadable"
check_rp "rp-write-failure-keeps-arm"

# M-670: Jev stall-resume shadow. Fully offline: a stub http_fn replaces the
# network, a temp dir inside this workspace holds the env file, JSONL and
# state, and no key ever reaches stdout, a log or a test assertion message.
check_jev() { # check_jev <name>
  local name="$1"
  if python3 - "$name" <<'EOF'; then
import contextlib, copy, importlib.machinery, importlib.util, io, json, os, shutil, sys, tempfile
from datetime import datetime, timezone
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
name = sys.argv[1]
tmp = tempfile.mkdtemp(prefix=".jev-", dir=".")
KEY = "SECRET-KEY-DO-NOT-LOG-12345"
env_file = os.path.join(tmp, ".env")
with open(env_file, "w") as fh:
    fh.write("MULTICA_JEV_SHADOW=on\nJEV_API_BASE=https://example.invalid/v1\n")
    fh.write("JEV_MODEL=jev-1.13-free\nJEV_API_KEY=" + KEY + "\n")
    fh.write("# JEV_API_KEY=comment-decoy\n")
logdir = os.path.join(tmp, "log")
opts = {"enabled": True, "dir": logdir, "env_file": env_file,
        "cap": 20, "call_timeout": 0.1, "pass_timeout": 5}
fixed = datetime(2026, 11, 30, 12, 0, 0, tzinfo=timezone.utc)
calls = []

def reply(score):
    def fn(payload):
        calls.append(payload)
        body = json.dumps({"model": "jev-1.13-free", "usage": {},
                           "answers": {"needs_resume": {"type": "noul", "noul": score,
                                                        "confidence": 0.9}}}).encode()
        return 200, {}, body, None
    return fn
yes, no = reply(0.9), reply(0.1)

def failing(payload):
    calls.append(payload)
    return 500, {}, ("boom " + KEY).encode(), None

def limited(payload):
    calls.append(payload)
    return 429, {"Retry-After": "3600"}, b"rate", None

def timingout(payload):
    calls.append(payload)
    return None, {}, b"", "timeout"

def card(cid, action, reason, **extra):
    row = {"card": cid, "action": action, "reason": reason, "active_run": False,
           "status": "in_progress", "activity_minutes": 130, "wakeup_pending": False,
           "prs": [], "failure_class": None}
    row.update(extra)
    return row

board = [card("M-1", "resumable", "idle"),
         card("M-2", "wakeup-pending", "live-wakeup", wakeup_pending=True),
         card("M-3", "cooldown-routing", "cooldown-routing",
              failure_class="provider_quota_limit"),
         card("M-4", "run-live", "run-live", active_run=True)]

def rows():
    out = []
    for path in sorted(os.listdir(logdir)) if os.path.isdir(logdir) else []:
        if not path.endswith(".jsonl"):
            continue
        with open(os.path.join(logdir, path)) as fh:
            out += [json.loads(line) for line in fh if line.strip()]
    return out

def files_text():  # only the shadow artifacts, never the env file itself
    text = ""
    for root, _, names in os.walk(logdir):
        for fn in names:
            with open(os.path.join(root, fn), errors="replace") as fh:
                text += fh.read()
    return text

ok, detail = True, ""
try:
    if name == "jev-disabled-no-call":
        s.jev_shadow(board, {}, dict(opts, enabled=False), http_fn=yes, clock=lambda: fixed)
        ok = calls == []
        detail = "calls=%d" % len(calls)
    elif name == "jev-yes-no":
        seq = iter([yes, no, yes])
        s.jev_shadow(board, {}, opts, http_fn=lambda p: next(seq)(p), clock=lambda: fixed)
        answers = sorted(str(r.get("answer")) for r in rows())
        ok = answers == ["not_resume", "resume", "resume"] and len(calls) == 3
        detail = json.dumps(answers)
    elif name == "jev-agreement-expected":
        seq = iter([yes, no, no])
        s.jev_shadow(board, {}, opts, http_fn=lambda p: next(seq)(p), clock=lambda: fixed)
        got = {r["card"]: r["agreed"] for r in rows()}
        ok = got == {"M-1": True, "M-2": True, "M-3": True}
        detail = json.dumps(got)
    elif name == "jev-output-identical":
        def stubbed():
            s.fetch_issues = lambda: {"issues": [{"id": "i1", "identifier": "M-1",
                                                  "status": "in_progress", "assignee_type": "agent",
                                                  "assignee_id": "a1", "last_activity_at": "2026-11-30T09:00:00Z"}],
                                      "has_more": False}
            s.card_runs = lambda i: []
            s.card_wakeups = lambda i: []
            s.fetch_queues = lambda t: {}
            s.read_seats = lambda: None
            s.baseline_resume = lambda: {}
            s.collect_incomplete_turns = lambda issues, issue_errors=None: {"state": None, "actions": []}
            s.role_pilot_config = lambda p: ({"pct": 0, "engineer_role_id": "e", "lead_role_id": "l"}, None)
            s.now = lambda: fixed
        stubbed()
        off = s.sweep({"rows": []}, {}, all_prs=[], apply_cooldown=False, max_cards=0)
        stubbed()
        on = s.sweep({"rows": []}, {}, all_prs=[], apply_cooldown=False, max_cards=0,
                     jev_opts=opts, jev_http_fn=failing)
        ok = off == on and len(calls) == 1
        detail = "off==on=%s calls=%d" % (off == on, len(calls))
    elif name == "jev-cap":
        s.jev_shadow(board, {}, dict(opts, cap=1), http_fn=yes, clock=lambda: fixed)
        st = s.jev_load_state(logdir)
        ok = len(calls) == 1 and st["calls"] == 1 and len(rows()) == 1
        detail = "calls=%d state_calls=%d" % (len(calls), st["calls"])
    elif name == "jev-429-pause":
        s.jev_shadow(board, {}, opts, http_fn=limited, clock=lambda: fixed)
        first = len(calls)
        s.jev_shadow(board, {}, opts, http_fn=yes, clock=lambda: fixed)
        st = s.jev_load_state(logdir)
        ok = first == 1 and len(calls) == 1 and st["pause_until"] > fixed.timestamp()
        detail = "calls=%d pause_until=%.0f" % (len(calls), st["pause_until"])
    elif name == "jev-episode-dedupe":
        s.jev_shadow(board, {}, opts, http_fn=yes, clock=lambda: fixed)
        first = len(calls)
        s.jev_shadow(board, {}, opts, http_fn=yes, clock=lambda: fixed)
        second = len(calls)
        changed = [dict(board[0], action="fresh"), dict(board[2], action="resumable")]
        s.jev_shadow(changed, {}, opts, http_fn=yes, clock=lambda: fixed)
        ok = (first, second, len(calls)) == (3, 3, 4)
        detail = "first=%d second=%d changed=%d" % (first, second, len(calls))
    elif name == "jev-key-not-logged":
        s.jev_shadow(board[:1], {}, opts, http_fn=failing, clock=lambda: fixed)
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            summary = s.jev_shadow(board[:1], {}, opts, http_fn=failing, clock=lambda: fixed)
        ok = KEY not in files_text() and KEY not in buf.getvalue() and KEY not in json.dumps(summary)
        detail = "key_in_artifacts=%s" % (KEY in files_text())
    elif name == "jev-state-sanitized":
        s.jev_shadow(board, {"M-1": "agent", "M-2": "member", "M-3": "agent"}, opts,
                     http_fn=yes, clock=lambda: fixed)
        allowed = {"state", "model", "questions"}
        fields = {"status", "assignee_type", "idle_minutes", "has_live_run",
                  "wakeup_pending", "open_pr", "failure_class", "wakeup_fired",
                  "wakeup_age_hours", "wakeup_dead", "wakeup_stale", "account_cooling"}
        ok = (all(set(p) <= allowed for p in calls) and
              all(set(p["state"]["issue"]) <= fields for p in calls) and
              all({"wakeup_fired", "wakeup_age_hours", "wakeup_dead",
                   "wakeup_stale", "account_cooling"} <= set(p["state"]["issue"])
                  for p in calls) and
              all(p["model"] == "jev-1.13-free" for p in calls) and
              all(p["questions"]["needs_resume"]["type"] == "noul" for p in calls) and
              calls[1]["state"]["issue"]["assignee_type"] == "member" and
              all(r.get("state", {}).get("issue", {}).get("assignee_type")
                  for r in rows() if r.get("card") in ("M-1", "M-2", "M-3")))
        detail = json.dumps(calls[0])
    elif name == "jev-timeout":
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            s.jev_shadow(board[:1], {}, opts, http_fn=timingout, clock=lambda: fixed)
        r = rows()[0]
        ok = r["error_kind"] == "timeout" and buf.getvalue() == ""
        detail = json.dumps(r)
    elif name == "jev-fetch-assignee-type":
        argv = []
        def strict(args, timeout=90):
            argv.append(args)
            if "list" not in args or "--fields" not in args:
                return {}
            fields = args[args.index("--fields") + 1].split(",")
            row = {"identifier": "M-1", "id": "i1", "status": "in_progress",
                   "assignee_id": "a1", "assignee_type": "agent",
                   "updated_at": "2026-11-30T09:00:00Z",
                   "last_activity_at": "2026-11-30T09:00:00Z", "priority": "medium",
                   "title": "x", "description": "y", "metadata": {}}
            return {"issues": [{k: v for k, v in row.items() if k in fields}],
                    "has_more": False}
        s.sh_json = strict
        d = s.fetch_issues()
        ok = (len(argv) == 6 and
              all("assignee_type" in a[a.index("--fields") + 1].split(",") for a in argv) and
              d["issues"][0].get("assignee_type") == "agent")
        detail = json.dumps({"fields": argv[0][argv[0].index("--fields") + 1],
                             "seen": d["issues"][0].get("assignee_type")})
    elif name == "jev-episode-reset":
        stall = [card("M-1", "resumable", "idle")]
        live = [card("M-1", "run-live", "run-live", active_run=True)]
        s.jev_shadow(stall, {}, opts, http_fn=yes, clock=lambda: fixed)
        first = len(calls)
        s.jev_shadow(live, {}, opts, http_fn=yes, clock=lambda: fixed)
        after_live = len(calls)
        s.jev_shadow(stall, {}, opts, http_fn=yes, clock=lambda: fixed)
        ok = (first, after_live, len(calls)) == (1, 1, 2)
        detail = "stall=%d live=%d restall=%d" % (first, after_live, len(calls))
    elif name == "jev-episode-error-row":
        stall = [card("M-1", "resumable", "idle")]
        s.jev_shadow(stall, {}, opts, http_fn=yes, clock=lambda: fixed)
        s.jev_shadow([{"card": "M-1", "error": "runs_unreadable"}], {}, opts,
                     http_fn=yes, clock=lambda: fixed)
        s.jev_shadow(stall, {}, opts, http_fn=yes, clock=lambda: fixed)
        ep = s.jev_load_state(logdir)["episodes"].get("M-1")
        ok = len(calls) == 1 and ep == {"action": "resumable", "at": "2026-11-30T12:00:00Z"}
        detail = json.dumps({"calls": len(calls), "episode": ep})
    elif name == "jev-key-no-redirect":
        captured = []
        real_urlopen = s.urllib.request.urlopen
        class Resp:
            def __enter__(self): return self
            def __exit__(self, *a): return False
            def getcode(self): return 200
            headers = {}
            def read(self, n):
                return json.dumps({"model": "m", "answers": {
                    "needs_resume": {"noul": 0.9}}}).encode()
        def fake(req, timeout=None):
            captured.append(req)
            return Resp()
        s.urllib.request.urlopen = fake
        try:
            out = s.jev_shadow_call({"state": {}}, "m", "https://a.invalid", KEY, 1)
        finally:
            s.urllib.request.urlopen = real_urlopen
        req = captured[0]
        normal = {k.lower() for k in req.headers}
        unredirected = {k.lower() for k in req.unredirected_hdrs}
        redirected = s.urllib.request.HTTPRedirectHandler().redirect_request(
            req, None, 302, "", {}, "https://other.invalid/systemone")
        leaked = bool(redirected and KEY in json.dumps(dict(redirected.headers)))
        ok = (out.get("answer") == "resume" and "authorization" not in normal
              and "authorization" in unredirected and not leaked)
        detail = json.dumps({"normal": sorted(normal), "unredirected": sorted(unredirected),
                             "leaked": leaked})
    elif name == "jev-report":
        os.makedirs(logdir, exist_ok=True)
        with open(os.path.join(logdir, "2026-11-30.jsonl"), "w") as fh:
            for row in [{"time": "t", "card": "M-1", "action": "resumable", "answer": "resume", "agreed": True, "latency_ms": 10, "model": "jev-1.13-free", "question_version": 2},
                        {"time": "t", "card": "M-2", "action": "wakeup-pending", "answer": "resume", "agreed": False, "latency_ms": 20, "model": "jev-1.13-free", "question_version": 2},
                        {"time": "t", "card": "M-3", "action": "resumable", "error_kind": "http", "answer": None, "agreed": None, "latency_ms": 5, "model": None, "question_version": 2}]:
                fh.write(json.dumps(row) + "\n")
        rep = s.jev_report(logdir, days=1, now_fn=lambda: fixed)
        a = rep["versions"]["2"]["actions"]
        ok = (rep["rows"] == 3 and set(rep["versions"]) == {"2"}
              and a["resumable"]["agreement_pct"] == 100.0
              and a["resumable"]["errors"] == 1
              and a["wakeup-pending"]["agreement_pct"] == 0.0)
        detail = json.dumps(rep)
    elif name == "jev-report-versioned":
        os.makedirs(logdir, exist_ok=True)
        v1 = {"card": "old", "action": "resumable", "answer": "not_resume", "agreed": False,
              "latency_ms": 5, "model": "old-model"}
        v2 = dict(v1, card="new", answer="resume", agreed=True, question_version=2)
        with open(os.path.join(logdir, "2026-11-30.jsonl"), "w") as fh:
            for r in (v1, v2):
                fh.write(json.dumps(r) + "\n")
        rep = s.jev_report(logdir, days=1, now_fn=lambda: fixed)
        versions = rep["versions"]
        ok = (set(versions) == {"1", "2"} and rep["rows"] == 2
              and versions["1"]["rows"] == 1 and versions["2"]["rows"] == 1
              and set(versions["1"]["actions"]) == {"resumable"}
              and set(versions["2"]["actions"]) == {"resumable"}
              and versions["1"]["actions"]["resumable"]["agreement_pct"] == 0.0
              and versions["2"]["actions"]["resumable"]["agreement_pct"] == 100.0)
        detail = json.dumps(rep)
    elif name == "jev-payload-neutral":
        q = s.jev_shadow_payload({"state": {}}, "m")["questions"]["needs_resume"]
        text = json.dumps(q, ensure_ascii=False).lower()
        crit = q["criteria"]
        ok = ("stalled" not in text
              and q["instructions"] == "Should the operator start a new run for this card now?"
              and all(word not in text for word in
                      ("resumable", "wakeup-pending", "cooldown-routing", "run-live"))
              and str(s.IDLE_THRESHOLD_MIN) in crit["true"]
              and str(s.IDLE_THRESHOLD_MIN) in crit["false"]
              and str(s.STALE_WAKEUP_HOURS) in crit["true"]
              and "live wakeup" in crit["false"] and "cooling" in crit["true"]
              and "cooldown" in crit["false"] and "dead" in crit["true"]
              and "stale" in crit["true"] and s.JEV_SHADOW_QUESTION_VERSION == 2)
        detail = json.dumps(q, ensure_ascii=False)
    elif name == "jev-request-no-leak":
        s.jev_shadow(board, {}, opts, http_fn=yes, clock=lambda: fixed)
        p = calls[0]
        def keys(o):
            if isinstance(o, dict):
                out = set()
                for k, v in o.items():
                    out.add(k)
                    out |= keys(v)
                return out
            if isinstance(o, list):
                out = set()
                for v in o:
                    out |= keys(v)
                return out
            return set()
        ok = (set(p) == {"state", "model", "questions"}
              and not (keys(p) & {"action", "reason", "expected"})
              and all(r.get("question_version") == s.JEV_SHADOW_QUESTION_VERSION
                      for r in rows()))
        detail = json.dumps({"keys": sorted(keys(p)), "rows": len(rows())})
    elif name == "jev-state-facts":
        facts = {"M-1": {"wakeup_fired": True, "wakeup_age_hours": 30.26,
                         "account_cooling": True}}
        s.jev_shadow(board[:1], {}, opts, http_fn=yes, clock=lambda: fixed, facts=facts)
        issue = rows()[0]["state"]["issue"]
        ok = (issue["wakeup_fired"] is True and issue["wakeup_age_hours"] == 30.3
              and issue["account_cooling"] is True)
        # Board metadata is the fallback when no slim facts map is supplied.
        s.jev_shadow([card("M-9", "resumable", "idle", wakeup_detail=[
            {"id": "abcdef12", "kind": "children_done", "live": False,
             "dead_reason": "condition-stale", "age_hours": 50.0, "fired": False}])],
            {}, opts, http_fn=yes, clock=lambda: fixed)
        i9 = [r for r in rows() if r["card"] == "M-9"][0]["state"]["issue"]
        ok = ok and i9["wakeup_dead"] is True and i9["wakeup_stale"] is True \
            and i9["wakeup_age_hours"] == 50.0 and i9["account_cooling"] is False
        detail = json.dumps({"facts": issue, "board_fallback": i9})
    else:
        ok, detail = False, "unknown case " + name
except Exception as exc:  # a test failure must be visible with its cause
    ok, detail = False, "raised " + repr(exc)[:300]
finally:
    shutil.rmtree(tmp, ignore_errors=True)
print(("PASS " if ok else "FAIL ") + name + " :: " + detail)
sys.exit(0 if ok else 1)
EOF
    npass=$((npass+1)); echo "ok - $name"
  else
    nfail=$((nfail+1)); echo "not ok - $name"
  fi
}

check_jev "jev-disabled-no-call"
check_jev "jev-yes-no"
check_jev "jev-agreement-expected"
check_jev "jev-output-identical"
check_jev "jev-cap"
check_jev "jev-429-pause"
check_jev "jev-episode-dedupe"
check_jev "jev-key-not-logged"
check_jev "jev-state-sanitized"
check_jev "jev-fetch-assignee-type"
check_jev "jev-episode-reset"
check_jev "jev-episode-error-row"
check_jev "jev-key-no-redirect"
check_jev "jev-timeout"
check_jev "jev-report"
check_jev "jev-report-versioned"
check_jev "jev-payload-neutral"
check_jev "jev-request-no-leak"
check_jev "jev-state-facts"

# M-672 fix 2: a PR title must match the WHOLE M-key. The old `key in title`
# let M-61 claim M-619's PR #64; multi-key titles must still match both keys.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
prs = [{"n": 64, "title": "M-619: mmx-scan cleanup"},
       {"n": 71, "title": "M-61: give orch-sweep a timeout"},
       {"n": 72, "title": "M-60/M-61: follow-up fixes"},
       {"n": 73, "title": "M-6: unrelated"}]
assert [p["n"] for p in s.prs_for_card("M-61", prs)] == [71, 72]
assert [p["n"] for p in s.prs_for_card("M-619", prs)] == [64]
assert [p["n"] for p in s.prs_for_card("M-60", prs)] == [72]
print("PASS M-672 pr-match: whole key, no M-61/M-619 bleed, multi-key titles kept")
EOF
  npass=$((npass+1)); echo "ok - m672-pr-whole-key"
else
  nfail=$((nfail+1)); echo "not ok - m672-pr-whole-key"
fi

# M-672 fix 1: an at/every/cron wakeup created >24 h ago but still due in the
# future is a live driver (wakeup-pending), never a stale wait. The stale rule
# stays for condition/event waits and for scheduled fires already in the past.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
t = s.parse_ts("2026-11-30T00:00:00Z")
future_at = {"id": "w1", "kind": "at", "created_at": "2026-11-28T00:00:00Z",
             "next_fire_at": "2026-12-01T02:00:00Z", "fire_count": 0, "enabled": True}
cond = {"id": "w2", "condition": {"type": "other_issue", "identifier": "M-616"},
        "created_at": "2026-11-28T00:00:00Z", "next_fire_at": None,
        "fire_count": 0, "enabled": True}
past_at = dict(future_at, id="w3", next_fire_at="2026-11-29T00:00:00Z")
fresh_at = dict(future_at, id="w4", created_at="2026-11-29T23:00:00Z")
assert s.stale_wakeups([future_at], t) == []
assert s.stale_wakeups([cond], t) == [cond]
assert s.stale_wakeups([past_at], t) == [past_at]
assert s.stale_wakeups([fresh_at], t) == []
print("PASS M-672 stale: future at wakeup pending, old condition and past-at stale, fresh not stale")
EOF
  npass=$((npass+1)); echo "ok - m672-future-wakeup-pending"
else
  nfail=$((nfail+1)); echo "not ok - m672-future-wakeup-pending"
fi

# M-676: difficulty backfill under --apply. Offline: an in-memory Source
# records every property write, a scratch ledger proves rollback by the real
# tier-difficulty tool, and a stubbed sweep proves routing is unaffected.
check_difficulty() {
  local name="$1"
  if python3 - "$name" <<'EOF'; then
import importlib.machinery, importlib.util, json, os, shutil, subprocess, sys, tempfile
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
name = sys.argv[1]
TD = os.path.realpath("../tier-pick-audit/tier-difficulty")
tmp = tempfile.mkdtemp(prefix=".diff-", dir=".")
ledger = os.path.join(tmp, "ledger.json")

class Src:
    def __init__(self, issues, fail=()):
        self._issues = json.loads(json.dumps(issues))
        self.writes = []
        self.fail = set(fail)
    def issues(self): return self._issues
    def runs(self, ref): return []
    def pull_requests(self, ref): return {"pull_requests": []}
    def prop_set(self, i, n, v):
        self.writes.append(("set", i, n, v))
        if (i, n) in self.fail: return 1, "", "boom"
        for issue in self._issues:
            if issue.get("id") == i:
                props = issue.setdefault("properties", [])
                for p in props:
                    if p.get("name") == n: p["value"] = v; break
                else: props.append({"name": n, "value": v})
        return 0, "{}", ""
    def prop_unset(self, i, n):
        self.writes.append(("unset", i, n))
        for issue in self._issues:
            if issue.get("id") == i:
                issue["properties"] = [p for p in issue.get("properties", []) if p.get("name") != n]
        return 0, "{}", ""

def issue(i, st="todo", props=(), prio="high", desc="short", labels=(), parent=None):
    return {"id": i, "identifier": "M-" + i.upper(), "status": st, "priority": prio,
            "description": desc, "labels": list(labels), "parent_issue_id": parent,
            "properties": [{"name": n, "value": v} for n, v in props]}

def base():
    return [issue("a"), issue("b", props=(("important_level", 4), ("complexity", 3))),
            issue("c", props=(("complexity", 2),)), issue("d", st="in_review")]

# A fake `multica` on PATH that honours --fields and --resolve-properties, so
# these cases exercise the real fetch_issues()/difficulty_children() path.
SHIM = r'''
import json, os, sys
args = sys.argv[1:]
with open(os.environ["DIFF_LOG"], "a") as fh:
    fh.write(json.dumps(args) + "\n")
if len(args) >= 3 and args[:2] == ["issue", "property"]:
    print("{}")
    sys.exit(0)
fixture = json.load(open(os.environ["DIFF_FIXTURE"]))
status = args[args.index("--status") + 1] if "--status" in args else ""
resolve = "--resolve-properties" in args
fields = set(args[args.index("--fields") + 1].split(",")) if "--fields" in args else set()
rows = []
for r in fixture.get(status, []):
    item = {k: v for k, v in r.items() if k in fields}
    if "properties" in r:
        p = r["properties"]
        item["properties"] = ([{"name": x["name"], "value": x["value"]} for x in p]
                              if resolve and isinstance(p, list) else p)
    rows.append(item)
print(json.dumps({"issues": rows, "has_more": False}))
'''

def make_shim(fixture):
    bindir = os.path.join(tmp, "bin")
    os.makedirs(bindir, exist_ok=True)
    shim_py = os.path.join(tmp, "shim.py")
    with open(shim_py, "w") as fh:
        fh.write(SHIM)
    shim = os.path.join(bindir, "multica")
    with open(shim, "w") as fh:
        fh.write('#!/bin/sh\nexec python3 "$DIFF_SHIM" "$@"\n')
    os.chmod(shim, 0o755)
    fp = os.path.join(tmp, "fetch.json")
    json.dump(fixture, open(fp, "w"))
    log = os.path.join(tmp, "calls.jsonl")
    os.environ["DIFF_FIXTURE"] = fp
    os.environ["DIFF_LOG"] = log
    os.environ["DIFF_SHIM"] = shim_py
    os.environ["PATH"] = bindir + os.pathsep + os.environ["PATH"]
    return log

def fetch_fixture():
    valued = issue("val", props=(("important_level", 3), ("complexity", 2)), labels=("deploy",))
    label = issue("lbl", prio="low", labels=("deploy",))
    epic = issue("epc")
    bad_missing = issue("bad1")
    del bad_missing["properties"]
    bad_map = issue("bad2")
    bad_map["properties"] = {"important_level": 2}
    blocked = issue("blk", st="blocked", props=(("important_level", 4),))
    review = issue("rev", st="agent_review_deploy")
    kid1 = issue("kid1", props=(("important_level", 1), ("complexity", 1)), parent="epc")
    kid2 = issue("kid2", st="in_progress", props=(("important_level", 1), ("complexity", 1)), parent="epc")
    return {
        "todo": [valued, label, epic, bad_missing, bad_map, kid1],
        "in_progress": [kid2],
        "blocked": [blocked],
        "agent_review_deploy": [review],
        "backlog": [issue("kid3", st="backlog", parent="epc"), issue("kid4", st="in_review", parent="epc")],
    }

ok, detail = True, ""
try:
    if name == "difficulty-dry-run-no-write":
        src = Src(base())
        r = s.difficulty_backfill(base(), apply=False, ledger_path=ledger, source=src)
        ok = (r["status"] == "not-applied" and r["set"] == [] and src.writes == []
              and not os.path.exists(ledger) and r["skipped"] == [] and r["errors"] == [])
        detail = json.dumps({"status": r["status"], "writes": len(src.writes)})
    elif name == "difficulty-only-unset":
        src = Src(base())
        r = s.difficulty_backfill(base(), apply=True, cap=10, ledger_path=ledger, source=src)
        cards = sorted({x["card"] for x in r["set"]})
        reasons = {x["card"]: x["reason"] for x in r["skipped"]}
        data = json.load(open(ledger))
        entries = data["entries"]
        ok = (cards == ["M-A"] and len(r["set"]) == 2
              and reasons == {"M-B": "skip-has-value", "M-C": "skip-has-value", "M-D": "skip-status"}
              and len(entries) == 2 and all(e["previous"] is None for e in entries)
              and data["tool"] == "tier-difficulty" and data["version"] == 1
              and r["status"] == "ok")
        detail = json.dumps({"set": r["set"], "skipped": r["skipped"]})
    elif name == "difficulty-cap":
        issues = [issue("k%d" % n) for n in range(6)]
        src = Src(issues)
        r = s.difficulty_backfill(issues, apply=True, cap=4, ledger_path=ledger, source=src)
        chosen = sorted({x["card"] for x in r["set"]})
        capped = [x for x in r["skipped"] if x["reason"] == "cap"]
        ok = (len(r["set"]) == 4 and len(src.writes) == 4
              and chosen == ["M-K0", "M-K1"] and len(capped) == 4
              and len(r["would_set"]) == 12)
        detail = json.dumps({"chosen": chosen, "cap_skips": len(capped)})
    elif name == "difficulty-write-failure":
        issues = [issue("a"), issue("b")]
        src = Src(issues, fail={("a", "complexity")})
        r = s.difficulty_backfill(issues, apply=True, ledger_path=ledger, source=src)
        ok = (len(r["errors"]) == 1 and r["status"] == "partial"
              and r["errors"][0]["card"] == "M-A" and r["errors"][0]["field"] == "complexity"
              and len(r["set"]) == 3 and os.path.exists(ledger))
        detail = json.dumps({"errors": r["errors"], "set": len(r["set"])})
    elif name == "difficulty-script-missing":
        src = Src(base())
        r = s.difficulty_backfill(base(), apply=True, ledger_path=ledger,
                                  script_path=os.path.join(tmp, "missing"), source=src)
        ok = (r["status"] == "script_missing" and r["set"] == [] and src.writes == []
              and len(r["errors"]) == 1 and not os.path.exists(ledger))
        detail = json.dumps({"status": r["status"], "error": r["errors"]})
    elif name == "difficulty-ledger-rollback":
        issues = [issue("a"), issue("e")]
        src = Src(issues)
        r = s.difficulty_backfill(issues, apply=True, ledger_path=ledger, source=src)
        data = json.load(open(ledger))
        # Replay the sweep writes into a fixture so the real tool can roll back.
        fixture = {"issues": json.loads(json.dumps(issues))}
        for entry in data["entries"]:
            for item in fixture["issues"]:
                if item["id"] == entry["issue_id"]:
                    item["properties"] = [p for p in item["properties"] if p["name"] != entry["field"]]
                    item["properties"].append({"name": entry["field"], "value": entry["set"]})
        fp = os.path.join(tmp, "state.json")
        json.dump(fixture, open(fp, "w"))
        proc = subprocess.run(["python3", TD, "--fixture", fp, "--ledger", ledger, "--unset"],
                              capture_output=True, text=True)
        ok = (proc.returncode == 0 and len(data["entries"]) == 4
              and "restored 4 values" in proc.stdout
              and json.load(open(ledger))["entries"] == []
              and len(r["set"]) == 4)
        detail = proc.stdout.strip().replace("\n", " | ")
    elif name == "difficulty-sweep-integration":
        fixed = s.parse_ts("2026-11-30T12:00:00Z")
        def stub():
            s.fetch_issues = lambda: {"issues": [{"id": "i1", "identifier": "M-1",
                                                  "status": "in_progress", "assignee_type": "agent",
                                                  "assignee_id": "a1", "last_activity_at": "2026-11-30T09:00:00Z",
                                                  "properties": [], "labels": [], "parent_issue_id": None}],
                                      "has_more": False}
            s.card_runs = lambda i: []
            s.card_wakeups = lambda i: []
            s.fetch_queues = lambda t: {}
            s.read_seats = lambda: None
            s.baseline_resume = lambda: {}
            s.collect_incomplete_turns = lambda issues, issue_errors=None: {"state": None, "actions": []}
            s.role_pilot_config = lambda p: ({"pct": 0, "engineer_role_id": "e", "lead_role_id": "l"}, None)
            s.now = lambda: fixed
        stub()
        off = s.sweep({"rows": []}, {}, all_prs=[], apply_cooldown=False, max_cards=0)
        stub()
        on = s.sweep({"rows": []}, {}, all_prs=[], apply_cooldown=False, max_cards=0,
                     difficulty_apply=True, difficulty_cap=10, difficulty_ledger=ledger,
                     difficulty_source=Src([issue("a")]))
        ok = (off["difficulty"]["status"] == "not-applied"
              and on["difficulty"]["status"] == "ok" and len(on["difficulty"]["set"]) == 2
              and off["board"] == on["board"] and off["role_pilot"] == on["role_pilot"]
              and off["counts"] == on["counts"])
        detail = json.dumps({"off": off["difficulty"]["status"], "on": on["difficulty"]["status"],
                             "set": len(on["difficulty"]["set"])})
    elif name == "difficulty-fetch-flags":
        log = make_shim(fetch_fixture())
        issues = s.fetch_issues()["issues"]
        calls = [json.loads(line) for line in open(log)]
        lists = [a for a in calls if a[:2] == ["issue", "list"]]
        wanted = {"properties", "labels", "parent_issue_id"}
        ok = (len(lists) == 6
              and all("--resolve-properties" in a for a in lists)
              and all(wanted <= set(a[a.index("--fields") + 1].split(",")) for a in lists)
              and all(isinstance(i.get("properties"), list) for i in issues
                      if i.get("identifier") not in ("M-BAD1", "M-BAD2"))
              and any(i.get("id") == "bad1" and "properties" not in i for i in issues)
              and any(i.get("id") == "bad2" and isinstance(i.get("properties"), dict) for i in issues)
              and any(i.get("identifier") == "M-LBL" and "deploy" in (i.get("labels") or [])
                      for i in issues))
        detail = json.dumps({"list_calls": len(lists), "rows": len(issues)})
    elif name == "difficulty-fetch-derive-skip":
        make_shim(fetch_fixture())
        issues = s.fetch_issues()["issues"]
        children = s.difficulty_children()
        writes = []
        src = s.DifficultySource(
            issues,
            write_fn=lambda op, iid, fname, val: writes.append((op, iid, fname, val)) or (0, "{}", ""))
        r = s.difficulty_backfill(issues, apply=True, cap=20, ledger_path=ledger,
                                  source=src, children=children)
        cards = sorted({w[1] for w in writes if w[0] == "set"})
        reasons = {x["card"]: x["reason"] for x in r["skipped"]}
        module, _, err = s.load_difficulty_module()
        class Plain:
            def __init__(self, rows): self.rows = rows
            def issues(self): return self.rows
            def runs(self, ref): return []
            def pull_requests(self, ref): return {"pull_requests": []}
            def prop_set(self, i, n, v): return 0, "{}", ""
            def prop_unset(self, i, n): return 0, "{}", ""
        clean = [i for i in issues if i.get("id") not in ("bad1", "bad2")]
        derived = {row["identifier"]: row["derived"]
                   for row in module.build_plan(Plain(clean + children), False, False, {"entries": []})}
        want = {(x["card"], x["field"]): x["to"] for x in r["would_set"]}
        entries = json.load(open(ledger))["entries"]
        ok = (err is None and cards == ["epc", "lbl"] and len(writes) == 4
              and reasons.get("M-VAL") == "skip-has-value"
              and reasons.get("M-BLK") == "skip-status"
              and reasons.get("M-REV") == "skip-status"
              and reasons.get("M-BAD1") == "properties_unreadable"
              and reasons.get("M-BAD2") == "properties_unreadable"
              and want.get(("M-LBL", "important_level")) == derived["M-LBL"]["important_level"] == 2
              and want.get(("M-EPC", "important_level")) == derived["M-EPC"]["important_level"] == 3
              and want.get(("M-EPC", "complexity")) == derived["M-EPC"]["complexity"] == 1
              and len(entries) == 4 and all(e["previous"] is None for e in entries)
              and r["status"] == "ok")
        detail = json.dumps({"cards": cards, "reasons": reasons, "epc": derived["M-EPC"]})
    elif name == "difficulty-ledger-unwritable":
        parent = os.path.join(tmp, "not-a-dir")
        with open(parent, "w") as fh:
            fh.write("x")
        bad_ledger = os.path.join(parent, "ledger.json")
        src = Src([issue("a")])
        r = s.difficulty_backfill([issue("a")], apply=True, ledger_path=bad_ledger, source=src)
        ok = (r["status"] == "ledger_unwritable" and src.writes == []
              and r["set"] == [] and len(r["errors"]) == 1)
        detail = json.dumps({"status": r["status"], "writes": len(src.writes)})
    elif name == "difficulty-mid-apply-durable":
        class Boom(Src):
            def prop_set(self, i, n, v):
                if len([w for w in self.writes if w[0] == "set"]) == 2:
                    raise RuntimeError("mid-apply boom")
                return super().prop_set(i, n, v)
        src = Boom([issue("a"), issue("b")])
        r = s.difficulty_backfill([issue("a"), issue("b")], apply=True,
                                  ledger_path=ledger, source=src)
        entries = json.load(open(ledger))["entries"] if os.path.exists(ledger) else []
        ok = (r["status"] == "apply_failed" and len(entries) == 2
              and len(r["set"]) == 2 and len(src.writes) == 2
              and all(e["previous"] is None for e in entries))
        detail = json.dumps({"status": r["status"], "ledger_entries": len(entries),
                             "reported_set": len(r["set"])})
    else:
        ok, detail = False, "unknown case " + name
except Exception as exc:
    ok, detail = False, "raised " + repr(exc)[:300]
finally:
    shutil.rmtree(tmp, ignore_errors=True)
print(("PASS " if ok else "FAIL ") + name + " :: " + detail)
sys.exit(0 if ok else 1)
EOF
    npass=$((npass+1)); echo "ok - $name"
  else
    nfail=$((nfail+1)); echo "not ok - $name"
  fi
}

check_difficulty "difficulty-dry-run-no-write"
check_difficulty "difficulty-only-unset"
check_difficulty "difficulty-cap"
check_difficulty "difficulty-write-failure"
check_difficulty "difficulty-script-missing"
check_difficulty "difficulty-ledger-rollback"
check_difficulty "difficulty-sweep-integration"
check_difficulty "difficulty-fetch-flags"
check_difficulty "difficulty-fetch-derive-skip"
check_difficulty "difficulty-ledger-unwritable"
check_difficulty "difficulty-mid-apply-durable"

# M-704: nothing auto-wakes a card idle >=72h. A recorded-fixture run of the
# whole sweep against a fake CLI: dry run, then --apply.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util, json
from datetime import timedelta
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
T = s.now()


def ago(hours):
    return (T - timedelta(hours=hours)).strftime("%Y-%m-%dT%H:%M:%SZ")


def card(n, status, active_h, project="p-live", **kw):
    return {"id": "i%d" % n, "identifier": "M-%d" % n, "status": status, "assignee_id": "a",
            "project_id": project, "created_at": ago(900), "last_activity_at": ago(active_h),
            "title": "M-%d card" % n, "description": "", "metadata": {}, **kw}


def wake(wid, kind="at", **kw):
    return {"id": wid, "agent_id": "a", "kind": kind, "enabled": True, "disabled_at": None,
            "event_types": [], "condition": None, "filter_actor_type": None, "on_timeout": None,
            "created_at": ago(1), "next_fire_at": ago(-5), "fire_count": 0, **kw}


def member_wake(wid, **kw):
    return wake(wid, "event", event_types=["comment.created"], filter_actor_type="member", **kw)


def note(body, task="r-other", hours=2):
    return {"type": "comment", "actor_type": "agent", "comment_type": "comment",
            "content": body, "source_task_id": task, "created_at": ago(hours)}


def act(action, actor="agent", hours=2, **details):
    return {"type": "activity", "actor_type": actor, "action": action,
            "details": details, "created_at": ago(hours)}


cards = [
    card(1, "in_progress", 200),                  # stale, timer wake
    card(2, "in_progress", 2),                    # fresh: status change
    card(3, "blocked", 200),                      # stale, member-comment wake kept
    card(4, "planing_2", 2),                      # re-check notes only -> stale
    card(5, "todo", 2),                           # comment of a wake-started run -> stale
    card(6, "in_review", 200),                    # stale in_review
    card(7, "done", 1),                           # terminal
    card(8, "backlog", 1, project="p-dead"),      # cancelled project
    card(9, "wait_for_decision", 2),              # member comment -> fresh
    card(10, "agent_review_deploy", 200),         # old card, PR merged 3 h ago -> fresh
    card(11, "in_progress", 200),                 # old card, run started by a human -> fresh
    card(12, "in_progress", 2),                   # unreadable timeline -> untouched
    card(13, "blocked", 200),                     # stale blocked with live timer
    card(14, "todo", 200),                        # stale todo
    card(269, "in_progress", 200),                # stale Leader card
]
timelines = {
    "i2": [act("status_changed")],
    "i4": [note("Re-check 12:00: no change, still waiting."),
           note("[#orchestrator] 20:00 BLUF: board unchanged"), act("wakeup_created")],
    "i5": [act("wakeup_triggered", "system", 3, task_id="r-wake"),
           note("Looked at the PR again; arming another timer.", task="r-wake"),
           act("task_completed"), act("assignee_changed")],
    "i9": [note("please continue", task=None) | {"actor_type": "member"}],
}
wakes = {"i1": [wake("w1")], "i2": [wake("w2")], "i3": [member_wake("w3"), member_wake("w3b", on_timeout="wake")],
         "i4": [wake("w4", "cron")], "i5": [wake("w5", "every")], "i6": [wake("w6")],
         "i7": [wake("w7"), member_wake("w7m")], "i8": [wake("w8")], "i9": [wake("w9")],
         "i10": [wake("w10")], "i11": [wake("w11")], "i12": [wake("w12")], "i13": [wake("w13")]}
writes = []


def fake_sh(args, timeout=90):
    a = list(args)
    def ok(v):
        return 0, json.dumps(v), ""
    if a[0] == "gh":
        if "merged" in a and "ddvnguyen/moct" in a:
            return ok([{"number": 1, "title": "M-10: fix", "mergedAt": ago(3)}])
        return ok([])
    if a[1:3] == ["issue", "list"]:
        st = a[a.index("--status") + 1] if "--status" in a else None
        return ok({"issues": [c for c in cards if st in (None, c["status"])], "has_more": False})
    if a[1:3] == ["project", "list"]:
        return ok([{"id": "p-live", "status": "in_progress"}, {"id": "p-dead", "status": "cancelled"}])
    if a[1:3] == ["issue", "timeline"]:
        return (1, "", "boom") if a[3] == "i12" else ok(timelines.get(a[3], []))
    if a[1:4] == ["issue", "wakeup", "list"]:
        return ok(wakes.get(a[4], []))
    if a[1:4] == ["issue", "wakeup", "disable"]:
        writes.append(("disable", a[5]))
        for w in wakes[a[4]]:
            if w["id"] == a[5]:
                w["enabled"] = False
        return ok({})
    if a[1:4] == ["issue", "wakeup", "create"]:
        writes.append(("create", a[4]))
        return ok({})
    if a[1:3] == ["issue", "runs"]:
        return ok([{"id": "r-human", "status": "running", "created_at": ago(1)}] if a[3] == "i11" else [])
    if a[1:3] == ["question", "list"]:
        return ok({"questions": []})
    if a[1:4] == ["issue", "metadata", "get"]:
        return 1, "", "key not found"
    if a[1:3] == ["issue", "metadata"]:
        return ok({})
    return ok({})


s.sh = fake_sh
assert s.entry_is_activity(note("Shipped the parser; no schema changes."), set())
for text in ("No change.", "No card/PR status changes.", "Re-checked: still blocked."):
    assert not s.entry_is_activity(note(text), set()), text
STALE = {"M-1", "M-3", "M-4", "M-5", "M-6", "M-8", "M-13", "M-14", "M-269"}


def run(apply):
    return s.sweep({}, {}, [], apply_cooldown=False, max_cards=None, v2_apply=apply)


dry = run(False)
rep = dry["stale_wakeups"]
want = {"w1", "w3b", "w4", "w5", "w6", "w7", "w8", "w13"}
assert {r["wakeup_id"] for r in rep["would_disable"]} == want, rep
assert {r["wakeup_id"] for r in rep["kept_member_event"]} == {"w3", "w7m"}, rep
assert [e["card"] for e in rep["errors"]] == ["M-12"], rep["errors"]
assert not [w for w in writes if w[0] == "disable"], writes

# Item 7: no parked card in any of the five outputs, with the wakeups still live.
v2 = dry["v2"]
queue_cards = {c for k, v in v2["leader_queue"].items() if isinstance(v, list)
               for row in v for c in ([row.get("card")] if "card" in row else row.get("cards", []))}
outputs = {
    "blocked/leader_queue": queue_cards | {b["card"] for b in v2["blocked"]},
    "stuck": {i["card"] for i in dry["stuck"]["items"]},
    "gate_waiting": {r["card"] for r in dry["gate_waiting"]},
    "todo_reroutes": {r["card"] for r in dry["todo_reroutes"]},
    "queues": {c["card"] for q in dry["queues"].values() for c in q.get("cards", [])},
}
for name, got in outputs.items():
    assert not (got & STALE), (name, got & STALE)
# Item 8: a live wakeup exempts nothing.
assert {b["card"]: b["action"] for b in dry["board"]}["M-1"] == "stale-parked", dry["board"]
assert STALE - {"M-6", "M-8"} <= set(v2["stale_parked"]), v2["stale_parked"]
assert not {v["card"] for v in v2["violators"]} & STALE, v2["violators"]

applied = run(True)
assert {r["wakeup_id"] for r in applied["stale_wakeups"]["disabled"]} == want, applied["stale_wakeups"]
assert {w[1] for w in writes if w[0] == "disable"} == want, writes
# Item 3: no wake armed on a parked card, the Leader card included.
armed = {w[1] for w in writes if w[0] == "create"}
assert not armed & {c["id"] for c in cards if c["identifier"] in STALE}, armed
assert run(True)["stale_wakeups"]["disabled"] == []

s.ACTIVITY = s.ActivityIndex(T, cards, cancelled_projects={"p-dead"})
s.ACTIVITY.prefetch()
assert s.arm_wake("M-1", "i1", "resume", ["--kind", "at"], True, 6, T)["refused"] == "stale-card"
assert s.arm_wake("M-12", "i12", "resume", ["--kind", "at"], True, 6, T)["refused"] == "activity-unreadable"
s.ACTIVITY = None
print("PASS M-704 stale wakes: dry run, apply, member rule kept, five outputs clean, no arm on parked cards")
EOF
  npass=$((npass+1)); echo "ok - m704-stale-wakes"
else
  nfail=$((nfail+1)); echo "not ok - m704-stale-wakes"
fi

# --- M-705: delegated wait contract (gh-run, health, free-text, D2 wait) ---
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util, json
from datetime import datetime, timedelta, timezone
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)

T = datetime(2026, 12, 2, 16, 0, tzinfo=timezone.utc)
s.now = lambda: T
iso = lambda dt: dt.strftime("%Y-%m-%dT%H:%M:%SZ")

writes = []
def fake_sh(args, timeout=90):
    if args[:3] == ["multica", "issue", "runs"]:
        return 0, "[]", ""
    if args[:4] == ["multica", "issue", "wakeup", "list"]:
        return 0, "[]", ""
    if args[:4] == ["multica", "issue", "wakeup", "create"]:
        writes.append(("wake", args[4], args))
        return 0, json.dumps({"id": "w-new"}), ""
    if args[:4] == ["multica", "issue", "metadata", "delete"]:
        writes.append(("meta_del", args[4], args[args.index("--key") + 1]))
        return 0, "{}", ""
    if args[:4] == ["multica", "issue", "metadata", "set"]:
        writes.append(("meta_set", args[4], args[args.index("--key") + 1], args[args.index("--value") + 1]))
        return 0, "{}", ""
    if args[:4] == ["multica", "issue", "metadata", "get"]:
        return 1, "", "not found"
    if args[:3] == ["multica", "question", "list"]:
        return 0, "[]", ""
    return 0, "{}", ""

s.sh = fake_sh
s.ACTIVITY = None

def gh_fn(repo, run_id):
    if run_id == "101":
        return {"status": "completed", "conclusion": "success"}
    return {"status": "in_progress", "conclusion": None}

def http_fn(url):
    if "good" in url:
        return 200, '{"sha":"abc1234"}', {}
    return 200, '{"sha":"old0000"}', {}

issues = [
    {"id": "i1", "identifier": "M-1", "status": "in_progress", "assignee_id": "a1",
     "last_activity_at": iso(T - timedelta(minutes=20)),
     "metadata": {"wait": "gh-run:ddvnguyen/moct:101", "wait_since": iso(T - timedelta(minutes=15))}},
    {"id": "i2", "identifier": "M-2", "status": "in_progress", "assignee_id": "a2",
     "last_activity_at": iso(T - timedelta(minutes=20)),
     "metadata": {"wait": "health:https://good.test/health#abc1234", "wait_since": iso(T - timedelta(minutes=10))}},
    {"id": "i3", "identifier": "M-3", "status": "in_progress", "assignee_id": "a3",
     "last_activity_at": iso(T - timedelta(minutes=20)),
     "metadata": {"wait": "health:https://stale.test/health#abc1234", "wait_since": iso(T - timedelta(minutes=25))}},
    {"id": "i4", "identifier": "M-4", "status": "in_progress", "assignee_id": "a4",
     "last_activity_at": iso(T - timedelta(minutes=20)),
     "metadata": {"wait": "waiting on external vendor window", "wait_since": iso(T - timedelta(minutes=30))}},
]
v2 = s.sweep_v2(issues, T, {"a1": {"name": "Eng1"}}, [], True, 6, 60, {}, [], {},
                wait_timeout_min=60, wait_gh_fn=gh_fn, wait_http_fn=http_fn)

# Met waits: M-1 and M-2 armed wakeups and cleared `wait` metadata.
wa = {x["card"]: x for x in v2["wait_actions"]}
assert set(wa.keys()) == {"M-1", "M-2"}, wa
assert wa["M-1"]["wait_cleared"] and wa["M-2"]["wait_cleared"], wa
assert ("meta_del", "i1", "wait") in writes and ("meta_del", "i2", "wait") in writes, writes
# Waiting cards (M-3 sha mismatch, M-4 free-text under 60m) satisfy D2 via "wait" and are NOT violators.
assert v2["satisfied_by"]["wait"] == 2, v2["satisfied_by"]
assert not ({v["card"] for v in v2["violators"]} & {"M-3", "M-4"}), v2["violators"]
assert v2["overdue_waits"] == [], v2["overdue_waits"]
print("PASS M-705 wait gh-run/health/free-text + D2 wait satisfaction")
EOF
  npass=$((npass+1)); echo "ok - m705-wait-gh-run-and-health"
else
  nfail=$((nfail+1)); echo "not ok - m705-wait-gh-run-and-health"
fi

# --- M-705: overdue waits, per-card timeout, Architect Role target, once-per-wait, exemptions ---
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util, json, os
from datetime import datetime, timedelta, timezone
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)

T = datetime(2026, 12, 2, 16, 0, tzinfo=timezone.utc)
s.now = lambda: T
iso = lambda dt: dt.strftime("%Y-%m-%dT%H:%M:%SZ")

# Config file test
cfg_path = "./.test-m705-cfg.json"
with open(cfg_path, "w") as fh:
    json.dump({"default_wait_timeout_min": 45}, fh)
try:
    cfg = s.load_sweep_config(cfg_path)
    assert cfg["default_wait_timeout_min"] == 45, cfg
finally:
    os.remove(cfg_path)

meta_store = {}
leader_wakes = []
def fake_sh(args, timeout=90):
    if args[:3] == ["multica", "issue", "runs"]:
        return 0, "[]", ""
    if args[:4] == ["multica", "issue", "wakeup", "list"]:
        cid = args[4]
        if cid == "i-cond":
            return 0, json.dumps([{
                "id": "w-cond-1", "kind": "event", "enabled": True, "disabled_at": None,
                "fire_count": 0, "created_at": iso(T - timedelta(minutes=75)),
                "condition": {"type": "pr", "event": "checks"},
            }]), ""
        return 0, "[]", ""
    if args[:4] == ["multica", "issue", "wakeup", "create"]:
        leader_wakes.append((args[4], args))
        return 0, json.dumps({"id": "w-esc"}), ""
    if args[:4] == ["multica", "issue", "metadata", "set"]:
        cid, k, v = args[4], args[args.index("--key") + 1], args[args.index("--value") + 1]
        meta_store[(cid, k)] = v
        return 0, "{}", ""
    if args[:4] == ["multica", "issue", "metadata", "get"]:
        cid, k = args[4], args[args.index("--key") + 1]
        if (cid, k) in meta_store:
            return 0, json.dumps({"value": meta_store[(cid, k)]}), ""
        return 1, "", "not found"
    if args[:3] == ["multica", "question", "list"]:
        return 0, "[]", ""
    return 0, "{}", ""

s.sh = fake_sh
s.ACTIVITY = None

ready_route = lambda rid: {
    "flag_on": True,
    "tiers": [{"enabled": True, "manual_only": False, "cooldown_until": None,
               "members": [{"runtime_status": "online", "runtime_last_seen_at": iso(T), "free_slots": 1}]}]
}
unready_route = lambda rid: {"flag_on": False, "tiers": []}

issues = [
    {"id": "i-m269", "identifier": s.LEADER_CARD, "status": "in_progress", "assignee_id": s.CLAUDE_ARCHITECT_ID,
     "last_activity_at": iso(T - timedelta(minutes=5)), "metadata": {}},
    # Overdue via custom wait_timeout_min=15 (elapsed 25m)
    {"id": "i-over", "identifier": "M-10", "status": "in_progress", "assignee_id": "a1",
     "last_activity_at": iso(T - timedelta(minutes=25)),
     "metadata": {"wait": "waiting on external build", "wait_since": iso(T - timedelta(minutes=25)), "wait_timeout_min": "15"}},
    # Overdue native condition wakeup (75m > 60m)
    {"id": "i-cond", "identifier": "M-11", "status": "in_progress", "assignee_id": "a2",
     "last_activity_at": iso(T - timedelta(minutes=75)), "metadata": {}},
    # Exempt: wait_for_decision (Owner wait)
    {"id": "i-wfd", "identifier": "M-12", "status": "wait_for_decision", "assignee_id": "a3",
     "last_activity_at": iso(T - timedelta(minutes=90)),
     "metadata": {"wait": "owner approval", "wait_since": iso(T - timedelta(minutes=90))}},
    # Exempt: stale >= 72h
    {"id": "i-stale", "identifier": "M-13", "status": "in_progress", "assignee_id": "a4",
     "last_activity_at": iso(T - timedelta(hours=80)),
     "metadata": {"wait": "ancient wait", "wait_since": iso(T - timedelta(hours=80))}},
]

v2 = s.sweep_v2(issues, T, {}, [], True, 6, 60, {}, [], {},
                wait_timeout_min=60, escalation_route_fn=ready_route)
ow_cards = {x["card"] for x in v2["overdue_waits"]}
assert ow_cards == {"M-10", "M-11"}, v2["overdue_waits"]
assert v2["leader_ping"]["arm"] is True, v2["leader_ping"]
assert v2["leader_ping"]["agent"] == s.LIVE_LEAD_ROLE_ID, v2["leader_ping"]
assert ("i-over", "wait_escalated") in meta_store and ("i-cond", "wait_escalated") in meta_store, meta_store

# Second pass with wait_escalated persisted on the cards: must NOT re-escalate the same waits!
issues[1]["metadata"]["wait_escalated"] = meta_store[("i-over", "wait_escalated")]
issues[2]["metadata"]["wait_escalated"] = meta_store[("i-cond", "wait_escalated")]
v2_second = s.sweep_v2(issues, T, {}, [], False, 6, 60, {}, [], {},
                       wait_timeout_min=60, escalation_route_fn=ready_route)
assert v2_second["overdue_waits"] == [], v2_second["overdue_waits"]

# Fallback to first live lead in LEAD_POOL when Architect Role route is not ready (M-721: archived Claude Architect removed)
q_fb = {"owner_asks": [], "decisions": [], "plans": [], "reassign": [], "verdicts": [],
        "cut_next": [], "overdue_waits": [{"card": "M-10", "sig": "abc"}], "model_errors": [], "items": 1}
assert s.pick_escalation_agent(q_fb, T, {}, escalation_route_fn=unready_route) == s.LEAD_POOL[0]
print("PASS M-705 overdue waits: timeout override, Architect Role + fallback, once-per-wait, exemptions")
EOF
  npass=$((npass+1)); echo "ok - m705-wait-overdue-escalation"
else
  nfail=$((nfail+1)); echo "not ok - m705-wait-overdue-escalation"
fi

# --- M-705: model_not_found guard (classify, no 1m retry, single escalation) ---
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util, json
from datetime import datetime, timedelta, timezone
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)

T = datetime(2026, 12, 2, 16, 0, tzinfo=timezone.utc)
s.now = lambda: T
iso = lambda dt: dt.strftime("%Y-%m-%dT%H:%M:%SZ")

for msg in ("model_not_found: opencode-go/beam-free", "The model beam-free is deprecated", "Unknown model foo/bar"):
    fc, acct, mins, until = s.classify_failure(msg)
    assert fc == "model_not_found" and acct is None and mins is None and until is None, (msg, fc)

meta_store = {}
wakes_armed = []
def fake_sh(args, timeout=90):
    if args[:3] == ["multica", "issue", "runs"]:
        cid = args[3]
        if cid == "i-merr":
            return 0, json.dumps([{"id": "r1", "status": "failed",
                                   "error": "model_not_found: opencode-go/beam-free",
                                   "model_override": "opencode-go/beam-free",
                                   "created_at": iso(T - timedelta(minutes=5))}]), ""
        return 0, "[]", ""
    if args[:4] == ["multica", "issue", "wakeup", "list"]:
        return 0, "[]", ""
    if args[:4] == ["multica", "issue", "wakeup", "create"]:
        wakes_armed.append((args[4], args))
        return 0, json.dumps({"id": "w1"}), ""
    if args[:4] == ["multica", "issue", "metadata", "set"]:
        cid, k, v = args[4], args[args.index("--key") + 1], args[args.index("--value") + 1]
        meta_store[(cid, k)] = v
        return 0, "{}", ""
    if args[:4] == ["multica", "issue", "metadata", "get"]:
        cid, k = args[4], args[args.index("--key") + 1]
        if (cid, k) in meta_store:
            return 0, json.dumps({"value": meta_store[(cid, k)]}), ""
        return 1, "", "not found"
    if args[:3] == ["multica", "question", "list"]:
        return 0, "[]", ""
    return 0, "{}", ""

s.sh = fake_sh
s.ACTIVITY = None
issues = [
    {"id": "i-m269", "identifier": s.LEADER_CARD, "status": "in_progress", "assignee_id": s.CLAUDE_ARCHITECT_ID,
     "last_activity_at": iso(T - timedelta(minutes=5)), "metadata": {}},
    {"id": "i-merr", "identifier": "M-50", "status": "in_progress", "assignee_id": "a-bad",
     "last_activity_at": iso(T - timedelta(minutes=70)), "metadata": {}},
]
v2 = s.sweep_v2(issues, T, {"a-bad": {"name": "BadAgent", "model": "opencode-go/beam-free"}},
                [], True, 6, 60, {}, [], {}, escalation_route_fn=lambda r: {"flag_on": False, "tiers": []})
# Must NOT arm a retry wakeup on i-merr; only the Leader escalation on M-269.
assert not [w for w in wakes_armed if w[0] == "i-merr"], wakes_armed
assert len(v2["model_errors"]) == 1 and v2["model_errors"][0]["model"] == "opencode-go/beam-free", v2["model_errors"]
assert (s.M86_ID, s.MODEL_ERROR_LEDGER_KEY) in meta_store, meta_store

# Second pass: same (agent, model) already recorded -> no duplicate model_error escalation!
v2_again = s.sweep_v2(issues, T, {"a-bad": {"name": "BadAgent", "model": "opencode-go/beam-free"}},
                      [], False, 6, 60, {}, [], {}, escalation_route_fn=lambda r: {"flag_on": False, "tiers": []})
assert v2_again["model_errors"] == [], v2_again["model_errors"]
print("PASS M-705 model_not_found: classified, no 1m retry, single escalation per (agent, model)")
EOF
  npass=$((npass+1)); echo "ok - m705-model-not-found"
else
  nfail=$((nfail+1)); echo "not ok - m705-model-not-found"
fi

# --- M-705: --gate idle vs actionable + Jev non-prose schema ---
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)

idle_res = {
    "v2": {"wait_actions": [], "overdue_waits": [], "model_errors": [],
           "violators": [], "leader_ping": {"reason": "queue-empty"}, "escalations": [],
           "leader_queue": {"items": 0}},
    "stale_wakeups": {"would_disable": []},
    "incomplete_turns": {"actions": []},
    "todo_reroutes": [],
    "board": [{"card": "M-1", "status": "in_progress", "assignee_id": "a1", "stale": False}],
}
g_idle = s.build_gate_decision(idle_res, baseline={"cards": {"M-1": "in_progress|a1"}})
assert g_idle["should_wake"] is False and g_idle["reasons"] == [] and g_idle["actions"] == [], g_idle

busy_res = {
    "v2": {
        "wait_actions": [{"card": "M-1", "spec": "gh-run:o/r:1"}],
        "overdue_waits": [{"card": "M-2", "source": "metadata-wait", "elapsed_min": 75.0, "timeout_min": 60}],
        "model_errors": [{"card": "M-3", "agent_id": "a3", "model": "beam-free"}],
        "violators": [{"card": "M-4", "status": "in_progress", "idle_min": 90.0,
                       "proposed": {"action": "wake", "cause": "resume"}}],
        "leader_ping": {"reason": "would-arm", "items": 2},
        "escalations": [],
        "leader_queue": {"items": 2},
    },
    "stale_wakeups": {"would_disable": []},
    "incomplete_turns": {"actions": []},
    "todo_reroutes": [],
    "board": [],
}
g_busy = s.build_gate_decision(busy_res, baseline={})
assert g_busy["should_wake"] is True and len(g_busy["actions"]) == 4, g_busy
forbidden = {"title", "description", "error", "comment", "body", "failure_reason"}
for act in g_busy["actions"]:
    assert set(act.keys()) == {"card", "facts", "allowed_actions"}, act
    assert set(act["allowed_actions"]) <= set(s.GATE_ALLOWED_ACTIONS), act
    assert not (set(act["facts"].keys()) & forbidden), act
print("PASS M-705 --gate: idle skips, actionable wakes, Jev closed schema without prose")
EOF
  npass=$((npass+1)); echo "ok - m705-gate-schema-and-idle"
else
  nfail=$((nfail+1)); echo "not ok - m705-gate-schema-and-idle"
fi

# --- M-705: --gate false-positive guards (baseline prefix, budget-exhausted, archived LEAD_POOL) ---
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util
from datetime import datetime, timezone
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)

T = datetime(2026, 12, 3, 16, 0, tzinfo=timezone.utc)
iso = lambda dt: dt.strftime("%Y-%m-%dT%H:%M:%SZ")
ready_route = lambda role_id: {
    "flag_on": True,
    "tiers": [{"enabled": True, "manual_only": False, "cooldown_until": None,
               "members": [{"runtime_status": "online", "runtime_last_seen_at": iso(T), "free_slots": 1}]}]
}
unready_route = lambda role_id: {"flag_on": False, "tiers": []}

# 1) Compact M-86 orch_baseline prefix format matches live board without false baseline_delta
idle_compact = {
    "v2": {
        "wait_actions": [], "overdue_waits": [], "model_errors": [],
        "violators": [
            {"card": "M-699", "status": "agent_review_deploy", "idle_min": 8.0,
             "proposed": {"action": "wake", "cause": "deploy"}},
        ],
        "actions": [
            {"card": "M-699", "refused": "budget-exhausted", "escalate": False},
        ],
        "leader_ping": {"reason": "unchanged-queue"},
        "escalations": [
            {"card": "M-699", "cause": "deploy", "reason": "budget-exhausted", "escalate": False},
        ],
        "leader_queue": {"items": 1},
    },
    "stale_wakeups": {"would_disable": []},
    "incomplete_turns": {"actions": []},
    "todo_reroutes": [],
    "board": [
        {"card": "M-705", "status": "in_progress", "assignee_id": "ce07ea4f-d46b-4a5c-9c83-f08ab16b84a9", "stale": False},
        {"card": "M-668", "status": "in_review", "assignee_id": "2bd96ccd-0e7a-48cb-96d4-4e90f334b6fe", "stale": False},
    ],
}
g0 = s.build_gate_decision(idle_compact, baseline={"cards": {
    "M-705": "in_progress|ce07|wakeup|PR81-ci-fail",
    "M-668": "in_review",
}})
assert g0["should_wake"] is False and g0["reasons"] == [] and g0["actions"] == [], g0

# First budget-exhausted escalation today (escalate=True) DOES wake once, without v2_wake
idle_compact["v2"]["escalations"][0]["escalate"] = True
g1 = s.build_gate_decision(idle_compact, baseline={"cards": {
    "M-705": "in_progress|ce07|wakeup|PR81-ci-fail",
    "M-668": "in_review",
}})
assert g1["should_wake"] is True and g1["reasons"] == ["escalation:M-699:budget-exhausted"], g1

# Real status or assignee change triggers baseline_delta
idle_compact["v2"]["escalations"][0]["escalate"] = False
g2 = s.build_gate_decision(idle_compact, baseline={"cards": {
    "M-705": "blocked|ce07",
    "M-668": "in_review",
}})
assert g2["should_wake"] is True and g2["reasons"] == ["baseline_delta:M-705"], g2

# 2) Archived LEAD_POOL falls through to active Architect Role, then Lead (INCOMPLETE_LEADER_ID)
active_roster = {
    s.ARCHITECT_ROLE_ID: {"name": "Architect Role", "status": "idle"},
    s.INCOMPLETE_LEADER_ID: {"name": "Lead", "status": "idle"},
}
q_owner = {"owner_asks": [{"cluster": "c1", "cards": ["M-694"]}],
           "overdue_waits": [], "model_errors": [], "items": 1}
assert s.pick_escalation_agent(q_owner, T, {}, escalation_route_fn=ready_route, names=active_roster) == s.INCOMPLETE_LEADER_ID
assert s.pick_escalation_agent(q_owner, T, {}, escalation_route_fn=unready_route, names=active_roster) == s.INCOMPLETE_LEADER_ID
print("PASS M-705 --gate guards: baseline prefix, budget-exhausted dedupe, active leader fallback")
EOF
  npass=$((npass+1)); echo "ok - m705-gate-false-positive-guards"
else
  nfail=$((nfail+1)); echo "not ok - m705-gate-false-positive-guards"
fi

# M-726: blocked(owner) cards with an open Owner ask are excluded from the
# Leader queue; those without one are still included.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)

def fact(**kw):
    base = {"card": "M-1", "id": "i1", "status": "blocked", "assignee_id": "a",
            "idle_min": 300, "active_run": False, "live_wakeups": 0, "open_asks": 0,
            "errors": [], "prs": [], "refs": [], "ref_status": {}, "open_pr": None,
            "children_progressible": False, "block_kind": None, "block_on": None,
            "account_state": "ok"}
    base.update(kw); return base

b = s.classify_blocked
# parked native ask (open_asks>0): excluded
f1 = fact(card="M-10", open_asks=1, block_on="PR#9")
# no open ask (metadata owner): included
f2 = fact(card="M-11", block_kind="owner", block_on="PR#9")
blocked = [b(f1), b(f2)]
q = s.leader_queue_for([f1, f2], blocked, {"violators": []}, [], 1, {}, {})
cards = [c for oa in q["owner_asks"] for c in oa["cards"]]
assert "M-10" not in cards, q
assert "M-11" in cards, q
print("PASS M-726 leader_queue skips blocked(owner) with open_asks>0")
EOF
  npass=$((npass+1)); echo "ok - m726-leader-queue-skip"
else
  nfail=$((nfail+1)); echo "not ok - m726-leader-queue-skip"
fi

# M-726: ping_leader instruction names real card IDs for owner_asks.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util, json
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
T = s.parse_ts("2026-11-17T03:00:00Z")
lead = s.LEAD_POOL[0]
issues = [{"id": "epic", "identifier": s.LEADER_CARD, "status": "in_progress"}]
q = {"owner_asks": [{"cluster": "PR#200", "cards": ["M-31", "M-42"]}], "decisions": [],
     "plans": [], "reassign": [], "verdicts": [], "cut_next": [], "items": 1}
calls, wakeups, arm_state, mentions = [], [[]], {"v": None}, []


def fake_sh(args, timeout=90):
    calls.append(args)
    if args[0:4] == ["multica", "issue", "comment", "add"]:
        path = args[args.index("--content-file") + 1]
        with open(path, encoding="utf-8") as fh:
            mentions.append(fh.read())
        return 0, json.dumps({"trigger_outcomes": [
            {"target_type": "agent", "target_id": lead, "status": "queued"}]}), ""
    if args[0:4] == ["multica", "issue", "wakeup", "create"]:
        return 0, json.dumps({"id": "lw1"}), ""
    if args[0:4] == ["multica", "issue", "metadata", "get"]:
        if arm_state["v"] is None:
            return 1, "", "key not found"
        return 0, json.dumps({"value": json.dumps(arm_state["v"])}), ""
    if args[0:4] == ["multica", "issue", "metadata", "set"]:
        arm_state["v"] = json.loads(args[args.index("--value") + 1])
        return 0, "", ""
    if args[0:3] == ["multica", "agent", "tasks"]:
        return 0, "[]", ""
    raise AssertionError("unexpected call " + repr(args))
s.sh = fake_sh
s.card_wakeups = lambda cid: wakeups[0]
ping = s.ping_leader(q, issues, T, True, {}, {})
assert mentions, calls
instr = mentions[0]
assert "idle-engineers" not in instr, instr
assert "M-31" in instr and "M-42" in instr, instr
print("PASS M-726 ping_leader names real card ids")
EOF
  npass=$((npass+1)); echo "ok - m726-ping-leader-format"
else
  nfail=$((nfail+1)); echo "not ok - m726-ping-leader-format"
fi

# M-726: blocked card with a live wakeup + parked question_card run still
# records open_asks and is excluded from leader_queue owner_asks.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util, json
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)
T = s.parse_ts("2026-11-29T09:00:00Z")
parked = {"id": "parked", "status": "blocked", "completed_at": None,
          "trigger_evidence_kind": "question_card",
          "attribution": {"evidence": {"kind": "question_card", "ref_id": "ask-1"}}}

def sweep_with():
    s.card_runs = lambda cid: [parked]
    s.card_wakeups = lambda cid: [{"id": "w", "enabled": True, "disabled_at": None}]
    s.wakeup_liveness = lambda *a, **k: ([{"id": "w"}], [])
    s.read_open_questions = lambda cid: (0, None)
    s.children_statuses = lambda key: None
    s.target_status = lambda ref: None
    def fake_sh(args, timeout=90):
        if args[0:4] == ["multica", "issue", "get"]:
            return 0, json.dumps({"id": "epic"}), ""
        if args[0:4] == ["multica", "issue", "metadata", "get"]:
            return 1, "", "key not found"
        if args[0:3] == ["multica", "agent", "tasks"]:
            return 0, "[]", ""
        raise AssertionError("unexpected call " + repr(args))
    s.sh = fake_sh
    issue = {"id": "i1", "identifier": "M-1", "status": "blocked",
             "assignee_id": "a", "last_activity_at": "2026-11-29T09:00:00Z",
             "title": "M-1", "description": "", "metadata": {"block_kind": None}}
    f = s.collect_v2_facts(issue, T, [], {}, {}, {})
    assert f["open_asks"] == 1, f
    assert f["owner_wait_kinds"] == ["question_card"], f
    b = s.classify_blocked(f)
    assert b["kind"] == "owner", b
    blocked = [b]
    q = s.leader_queue_for([f], blocked, {"violators": []}, [], 1, {}, {})
    cards = [c for oa in q["owner_asks"] for c in oa["cards"]]
    assert "M-1" not in cards, q
    print("PASS M-726 live-wakeup parked ask recorded and excluded")
sweep_with()
EOF
  npass=$((npass+1)); echo "ok - m726-live-wakeup-parked-ask"
else
  nfail=$((nfail+1)); echo "not ok - m726-live-wakeup-parked-ask"
fi

# M-1335: Claude 5-hour limit & (UTC) reset parsing, plus Claude cooldown fallback to Architect.
if python3 - <<'EOF'; then
import importlib.machinery, importlib.util, json
loader = importlib.machinery.SourceFileLoader("s", "./orch-sweep")
spec = importlib.util.spec_from_loader("s", loader)
s = importlib.util.module_from_spec(spec); loader.exec_module(s)

# Pin now() so date rollover is deterministic.
T = s.parse_ts("2027-01-01T05:00:00Z")
s.now = lambda: T

# 1) 5-hour limit with (UTC) reset time -> provider_quota_limit / claude / 06:50Z
r1 = s.classify_failure("You've hit your 5-hour limit · resets 6:50am (UTC)")
assert r1 == ("provider_quota_limit", "claude", None, "2027-01-01T06:50:00Z"), r1

# 2) session limit with 12pm (UTC) reset time -> 12:00Z (not 05:00Z ICT)
r2 = s.classify_failure("You've hit your session limit · resets 12pm (UTC)")
assert r2 == ("provider_quota_limit", "claude", None, "2027-01-01T12:00:00Z"), r2

# 3) session limit without (UTC) stays ICT (12pm ICT == 05:00Z)
T_ict = s.parse_ts("2027-01-01T01:00:00Z")
s.now = lambda: T_ict
r3 = s.classify_failure("You've hit your session limit · resets 12pm")
assert r3 == ("provider_quota_limit", "claude", None, "2027-01-01T05:00:00Z"), r3

# 4) DEFAULT_LEDGER includes CLAUDE_ARC_ID in the claude row
dl_map = s.ledger_row_agents(s.DEFAULT_LEDGER)
assert dl_map.get(s.CLAUDE_ARC_ID, {}).get("account") == "claude", dl_map.get(s.CLAUDE_ARC_ID)

# 5) With Claude cooling in quota_ledger, dry-run ping_leader & notify_leader fall back to Architect
cooling_ledger = {
    "rows": [
        {"account": "claude", "tier": "manager", "agents": [s.CLAUDE_ARC_ID],
         "state": "cooling", "cooldown_until": "2027-01-01T06:50:00Z", "last_signal": "r1"},
    ]
}
agent_row = s.ledger_row_agents(cooling_ledger)
roster = {
    s.CLAUDE_ARC_ID: {"name": "Claude Arc", "status": "idle"},
    s.ARCHITECT_ROLE_ID: {"name": "Architect", "status": "idle", "subtype": "role"},
}
q = {"owner_asks": [{"cluster": "c1", "cards": ["M-1335"]}],
     "decisions": [], "plans": [], "reassign": [], "verdicts": [], "cut_next": [], "items": 1}
assert s.pick_escalation_agent(q, T, agent_row, names=roster) == s.ARCHITECT_ROLE_ID

s.sh = lambda args, timeout=90: (0, "[]", "")
s.card_wakeups = lambda cid: []
issues = [{"id": "epic", "identifier": s.LEADER_CARD, "status": "in_progress"}]
ping = s.ping_leader(q, issues, T, False, agent_row, roster)
assert ping.get("agent") == s.ARCHITECT_ROLE_ID, ping
assert ping.get("agent") != s.CLAUDE_ARC_ID, ping

n = s.notify_leader("epic", "test", T, agent_row, roster, card=s.LEADER_CARD)
assert n.get("agent") == s.ARCHITECT_ROLE_ID, n
# 6) the reset is anchored at the failure: no next-day roll for an old failure
s.now = lambda: s.parse_ts("2027-01-01T17:00:00Z")
old = s.classify_failure("You've hit your session limit · resets 12pm (UTC)",
                         at=s.parse_ts("2027-01-01T11:10:00Z"))
assert old[3] == "2027-01-01T12:00:00Z", old
print("PASS M-1335 Claude 5-hour limit, UTC reset parsing, and cooldown fallback to Architect")
EOF
  npass=$((npass+1)); echo "ok - m1335-claude-5h-utc-and-cooldown-fallback"
else
  nfail=$((nfail+1)); echo "not ok - m1335-claude-5h-utc-and-cooldown-fallback"
fi

echo "# passed=$npass failed=$nfail"
[ "$nfail" -eq 0 ]
