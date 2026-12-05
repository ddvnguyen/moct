#!/usr/bin/env python3
"""Seeded checks for claude-cost (M-658 P0a). No network, no host transcripts.

Run: python3 -I tools/claude-cost/claude-cost.test.py
"""
import datetime as dt
import importlib.machinery
import importlib.util
import json
import os
import sys
import tempfile

sys.dont_write_bytecode = True  # keep __pycache__ out of the repo

HERE = os.path.dirname(os.path.abspath(__file__))
loader = importlib.machinery.SourceFileLoader("claude_cost", os.path.join(HERE, "claude-cost"))
spec = importlib.util.spec_from_loader("claude_cost", loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)

fail = 0


def check(name, got, want):
    global fail
    ok = got == want
    fail += not ok
    print(("ok  " if ok else "FAIL"), name, f"got={got!r} want={want!r}")


def approx(name, got, want, tol=1e-6):
    global fail
    ok = abs(got - want) <= tol
    fail += not ok
    print(("ok  " if ok else "FAIL"), name, f"got={got:.6f} want={want:.6f}")


# --- trigger and agent classification -------------------------------------
CODING = "You are running as a local coding agent for a Multica workspace.\n"
for text, want in [
    (CODING + "Your assigned issue ID is: abc\n", "assignment"),
    (CODING + "Your assigned issue ID is: abc\n\n[NEW COMMENT] Another agent...\n", "comment"),
    (CODING + "Your assigned issue ID is: abc\n\n[WAKEUP]\nWakeup id\n", "wakeup"),
    (CODING + "This task was triggered by an Autopilot in run-only mode.\n", "autopilot"),
    (CODING + "Start by running ...\n", "coding-agent"),
    ("You are running as a chat assistant for a Multica workspace.\n", "chat"),
    ("You are running as a quick-create assistant for a Multica workspace.\n", "quick-create"),
    ("Reply with the names of all your tools. No tool calls.\n", "unknown"),
    ("", "unknown"),
]:
    check(f"trigger {want} / {text[:28]!r}", mod.classify_trigger(text), want)

BRIEF = "## Agent Identity\n\n**You are: Test Engineer** (ID: `abc-123`)\n\n# Role\n"
check("agent from brief", mod.extract_agent(BRIEF), "Test Engineer")
check("agent absent", mod.extract_agent("no identity here"), None)

# --- token extraction, cost and shares ------------------------------------
usage = {"input_tokens": 100, "cache_read_input_tokens": 200, "output_tokens": 50,
         "cache_creation": {"ephemeral_5m_input_tokens": 7, "ephemeral_1h_input_tokens": 2000}}
check("tokens", mod.request_tokens(usage),
      {"inp": 100, "w5": 7, "w1": 2000, "rd": 200, "out": 50})
approx("sonnet 1h write cost", mod.cost_of(dict(mod.request_tokens(usage), model="claude-sonnet-5-5")),
       100 * 2e-6 + 7 * 2.5e-6 + 2000 * 4e-6 + 200 * 0.1e-6 + 50 * 10e-6)

mixed = mod.empty_stats()
mod.add_run(mixed, {"requests": [
    dict(mod.request_tokens(usage), model="claude-sonnet-5-5"),
    dict(inp=0, w5=0, w1=1000, rd=0, out=0, model="claude-opus-5-5"),
]})
shares = mod.shares(mixed)
approx("mixed share w1", shares["w1"], (2000 * 4e-6 + 1000 * 8e-6) / mixed["cost"])
approx("mixed share sum", sum(shares.values()), 1.0)
check("context peak", mixed["context_peak"], 200 + 2000 + 100 + 7)  # sonnet request

# --- read_sessions with seeded transcripts --------------------------------
SINCE = dt.datetime(2026, 11, 15, tzinfo=dt.timezone.utc)
UNTIL = dt.datetime(2026, 11, 29, 15, tzinfo=dt.timezone.utc)


def line(rec):
    return json.dumps(rec) + "\n"


def assistant(ts, key, model, usage_obj, sidechain=False):
    return {"type": "assistant", "timestamp": ts, "requestId": key,
            "isSidechain": sidechain,
            "message": {"model": model, "id": key, "usage": usage_obj}}


def user(ts, text):
    return {"type": "user", "timestamp": ts,
            "message": {"content": [{"type": "text", "text": text}]}}


def write(name, records, folder):
    path = os.path.join(folder, name)
    with open(path, "w") as handle:
        handle.writelines(line(r) for r in records)
    return path


with tempfile.TemporaryDirectory(dir=HERE) as folder:
    # In-window session: two runs (assignment + comment), dedupe, exclusions.
    a = [
        {"type": "api-request-blob", "message": {"content": [{"type": "text", "text": BRIEF}]}},
        user("2026-11-16T00:00:00Z", CODING + "Your assigned issue ID is: abc\n"),
        assistant("2026-11-16T00:01:00Z", "req1", "claude-sonnet-5-5",
                  {"input_tokens": 100, "cache_creation": {"ephemeral_1h_input_tokens": 1000}}),
        assistant("2026-11-16T00:01:01Z", "req1", "claude-sonnet-5-5",
                  {"input_tokens": 100, "cache_creation": {"ephemeral_1h_input_tokens": 2000}}),
        user("2026-11-16T00:05:00Z", CODING + "Your assigned issue ID is: abc\n\n[NEW COMMENT] hi\n"),
        assistant("2026-11-16T00:06:00Z", "req2", "claude-opus-5-5",
                  {"input_tokens": 0, "cache_creation": {"ephemeral_1h_input_tokens": 3000},
                   "output_tokens": 10}),
        assistant("2026-11-16T00:07:00Z", "req3", "<synthetic>", {"output_tokens": 5}),
        assistant("2026-11-16T00:08:00Z", "req4", "claude-future-9-9", {"output_tokens": 5}),
        assistant("2026-11-30T00:00:00Z", "req5", "claude-sonnet-5-5", {"input_tokens": 500}),
    ]
    # Out-of-cohort session: first request before the window, excluded entirely.
    b = [
        user("2026-11-14T00:00:00Z", CODING + "Your assigned issue ID is: old\n"),
        assistant("2026-11-14T00:01:00Z", "old1", "claude-sonnet-5-5",
                  {"cache_creation": {"ephemeral_1h_input_tokens": 99999}}),
        assistant("2026-11-16T00:01:00Z", "old2", "claude-sonnet-5-5",
                  {"cache_creation": {"ephemeral_1h_input_tokens": 99999}}),
    ]
    # No trigger: requests fall into an 'unknown' run.
    c = [assistant("2026-11-17T00:00:00Z", "reqc", "claude-sonnet-5-5",
                   {"input_tokens": 10})]
    write("a.jsonl", a, folder)
    write("b.jsonl", b, folder)
    write("c.jsonl", c, folder)

    runs, sessions, unknown = mod.read_sessions(
        sorted(os.path.join(folder, f) for f in ("a.jsonl", "b.jsonl", "c.jsonl")),
        SINCE, UNTIL, [])
    check("cohort sessions", sessions, 2)
    check("unknown models", unknown, {"claude-future-9-9": 1})
    check("run triggers", [r["trigger"] for r in runs], ["assignment", "comment", "unknown"])
    check("run agents", {r["agent"] for r in runs}, {"Test Engineer", "<unknown>"})
    check("requests per run", [len(r["requests"]) for r in runs], [1, 1, 1])
    approx("dedupe final record", runs[0]["requests"][0]["w1"], 2000)
    check("after-until excluded", all(r["first"] < UNTIL for run in runs for r in run["requests"]), True)

    report = mod.summarize(runs, sessions, unknown, SINCE, UNTIL, "fixture", [])
    check("report requests", report["requests"], 3)
    check("report runs", report["runs"], 3)
    approx("report cost", report["totals"]["cost"],
           100 * 2e-6 + 2000 * 4e-6 + 3000 * 8e-6 + 10 * 20e-6 + 10 * 2e-6)
    check("report unknown", report["unknown_models"], {"claude-future-9-9": 1})
    check("report has by-trigger", sorted(report["by_trigger"]), ["assignment", "comment", "unknown"])
    markdown = mod.render_markdown(report, None)
    check("markdown has by agent", "## By agent" in markdown, True)
    check("markdown has by trigger", "## By trigger" in markdown, True)
    check("markdown has cost/run", "cost/run" in markdown, True)
    excluded_runs, excluded_sessions, _ = mod.read_sessions(
        [os.path.join(folder, "a.jsonl")], SINCE, UNTIL, ["a.jsonl"])
    check("exclude path", (len(excluded_runs), excluded_sessions), (0, 0))

# --- inject-header run splitting (M-664 review) -----------------------------
INJECT = "## MOCT memory (pre-run inject)\n\n#### [convention] foo\n\n"
check("inject + comment", mod.classify_trigger(INJECT + CODING +
      "Your assigned issue ID is: abc\n\n[NEW COMMENT] hi\n"), "comment")
# A quoted [NEW COMMENT] in the memory block must not win over the real prompt.
QUOTED = (INJECT.replace("foo", "[NEW COMMENT] quoted") + CODING +
          "Your assigned issue ID is: abc\n")
check("quoted marker ignored", mod.classify_trigger(QUOTED), "assignment")
# Header only quoted mid-text does not start a run.
check("quoted header unknown", mod.classify_trigger("prefix\n" + INJECT + CODING +
      "Your assigned issue ID is: abc\n"), "unknown")

# Transcript whose second prompt carries the inject header splits into two runs.
with tempfile.TemporaryDirectory(dir=HERE) as folder:
    recs = [
        {"type": "api-request-blob", "message": {"content": [{"type": "text", "text": BRIEF}]}},
        user("2026-11-16T00:00:00Z", CODING + "Your assigned issue ID is: abc\n"),
        assistant("2026-11-16T00:01:00Z", "r1", "claude-sonnet-5-5",
                  {"input_tokens": 10, "cache_creation": {"ephemeral_1h_input_tokens": 100}}),
        user("2026-11-16T00:05:00Z", INJECT + CODING +
             "Your assigned issue ID is: abc\n\n[NEW COMMENT] hi\n"),
        assistant("2026-11-16T00:06:00Z", "r2", "claude-sonnet-5-5",
                  {"input_tokens": 20, "cache_creation": {"ephemeral_1h_input_tokens": 200}}),
    ]
    path = write("inject.jsonl", recs, folder)
    runs, sessions, unknown = mod.read_sessions([path], SINCE, UNTIL, [])
    check("inject split runs", [r["trigger"] for r in runs], ["assignment", "comment"])
    check("inject split count", len(runs), 2)
    # per_run sums equal totals
    report = mod.summarize(runs, sessions, unknown, SINCE, UNTIL, "fixture", [])
    pr = report["per_run"]
    check("per_run count", len(pr), 2)
    check("per_run req sum", sum(r["requests"] for r in pr), report["requests"])
    approx("per_run cost sum", sum(r["cost"] for r in pr), report["totals"]["cost"])
    check("no runs_detail", "runs_detail" not in report, True)

# --- baseline check logic --------------------------------------------------
report = {"totals": {"cost": 336.5,
                     "shares": {"w1": 0.718, "rd": 0.167, "out": 0.113}}}
check("baseline pass", mod.baseline_check(report)["pass"], True)
report["totals"]["cost"] = 400.0
check("baseline cost fail", mod.baseline_check(report)["pass"], False)
report["totals"]["cost"] = 336.5
report["totals"]["shares"]["w1"] = 0.75
check("baseline share fail", mod.baseline_check(report)["pass"], False)

print(f"\n{'FAILURES: ' + str(fail) if fail else 'all seeded checks passed'}")
sys.exit(1 if fail else 0)
