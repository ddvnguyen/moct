#!/usr/bin/env python3
"""Seeded checks for mmx-scan detection rules (M-606). No network.

Run: python3 -I tools/mmx-scan/mmx-scan.test.py
"""
import importlib.machinery
import importlib.util
import json
import os
import shutil
import sqlite3
import tempfile
import sys

sys.dont_write_bytecode = True  # keep __pycache__ out of the repo

HERE = os.path.dirname(os.path.abspath(__file__))
loader = importlib.machinery.SourceFileLoader("mmx_scan", os.path.join(HERE, "mmx-scan"))
spec = importlib.util.spec_from_loader("mmx_scan", loader)
mod = importlib.util.module_from_spec(spec)
loader.exec_module(mod)


def scan(msgs):
    mod.cli = lambda args, allow_fail=False: (msgs, "")
    return mod.scan_messages("run")


def use(tool, inp):
    return {"type": "tool_use", "tool": tool, "input": inp}


CASES = [
    # (name, messages, field, expected)
    ("Skill tool loads mmx", [use("Skill", {"skill": "mmx"})], "mmx", 1),
    ("Skill tool other skill", [use("Skill", {"skill": "mmx-other"})], "mmx", 0),
    ("Read tool on SKILL.md", [use("Read", {"file_path": "/w/.claude/skills/mmx/SKILL.md"})], "mmx", 1),
    ("shell cat of SKILL.md", [use("Bash", {"command": "cat .claude/skills/mmx/SKILL.md"})], "mmx", 1),
    ("codex exec sed", [use("exec_command", {"cmd": "sed -n 1,80p .codex/skills/mmx/SKILL.md"})], "mmx", 1),
    ("grep naming path is not a load", [use("Bash", {"command": "grep -c 'skills/mmx' runs/*.json"})], "mmx", 0),
    ("memory tools counted", [use("mcp__moct__memory_search", {"q": "x"}),
                              use("mcp__moct__memory_note", {"title": "t", "type": "rule", "body": "b"})],
     "memory_search", 1),
    ("memory_note counted", [use("mcp__moct__memory_note", {"title": "t"})], "memory_note", 1),
    ("proposal in comment file", [use("Write", {"file_path": "c.md",
                                                "content": "Result\n\nHarness edit: L4 / mmx\nHypothesis: x"})],
     "harness_edit", 1),
    ("proposal in text", [{"type": "text", "content": "**Harness edit:** L1 / Workspace Context"}],
     "harness_edit", 1),
    ("skill template is not a proposal", [{"type": "text", "content": "Harness edit: <layer> / <component name>"}],
     "harness_edit", 0),
    ("grep for proposals is not one", [use("Bash", {"command": "grep 'Harness edit:' x"})], "harness_edit", 0),
    ("prose mention is not one", [{"type": "text", "content": "0 \"Harness edit:\" proposals"}],
     "harness_edit", 0),
]

fail = 0
for name, msgs, field, want in CASES:
    got = scan(msgs)[field]
    ok = got == want
    fail += not ok
    print(("ok  " if ok else "FAIL"), name, f"{field}={got} want {want}")

R = mod.REJECT_RE
for text, want in [("**Review of PR #53: REQUEST_CHANGES.**", True), ("Verdict: reject", True),
                   ("plan rejected: scope too wide", True), ("Alternatives: B rejected, C deferred", False),
                   ("Needs changes: add tests", True)]:
    ok = bool(R.search(text)) == want
    fail += not ok
    print(("ok  " if ok else "FAIL"), "reject_re", repr(text))

# --- M-608: snapshot attribution, verdict regexes, compare, redaction --------
from datetime import datetime, timedelta, timezone

D = datetime(2026, 11, 26, tzinfo=timezone.utc)


def st(h, f, t, actor="A", kind="agent"):
    return {"type": "activity", "action": "status_changed", "actor_type": kind, "actor_id": actor,
            "created_at": (D + timedelta(hours=h)).isoformat(), "details": {"from": f, "to": t}}


def cm(h, body, kind="member"):
    return {"type": "comment", "actor_type": kind, "content": body,
            "created_at": (D + timedelta(hours=h)).isoformat()}


tl = [st(-30, "todo", "in_progress", "BUILDER"), st(-29, "in_progress", "agent_review_deploy", "BUILDER"),
      st(-28, "agent_review_deploy", "in_review", "LEAD"),
      cm(2, "It not run yet and the team move to In review? How?"),
      cm(3, "**Verdict: PR #58 REQUEST_CHANGES (one blocker)**", "agent"),
      cm(3.5, "Signals: reopens, Needs changes, REQUEST_CHANGES, resumes", "agent"),
      st(4, "in_review", "in_progress", "LEAD"),
      st(5, "in_progress", "in_review", "BUILDER"), st(6, "in_review", "done", "OWNER", "member")]
ev = [(k, b) for k, _a, b, _x in mod.card_events(tl, D, D + timedelta(days=1), "ASSIGNEE")]
for name, want in [("owner correction -> builder", ("owner_correction", "BUILDER")),
                   ("REQUEST_CHANGES verdict -> builder", ("request_changes", "BUILDER")),
                   ("reopen from in_review -> builder", ("reopen", "BUILDER")),
                   ("in_review entry counted", ("in_review", "BUILDER")),
                   ("done counted", ("done", "BUILDER"))]:
    ok = want in ev
    fail += not ok
    print(("ok  " if ok else "FAIL"), name, ev if not ok else "")
ev2 = [k for k, _a, _b, _x in mod.card_events(
    tl[:3] + [dict(cm(1, "Addressed the review: REQUEST_CHANGES fixed", "agent"), actor_id="BUILDER")],
    D, D + timedelta(days=1), None)]
ok = "request_changes" not in ev2
fail += not ok
print(("ok  " if ok else "FAIL"), "builder quoting REQUEST_CHANGES is not a verdict")
ok = sum(1 for k, _ in ev if k == "request_changes") == 1
fail += not ok
print(("ok  " if ok else "FAIL"), "REQUEST_CHANGES listed as a signal is not a verdict")
ok = not any(k == "owner_correction" for k, _a, _b, _x in mod.card_events(
    [st(-1, "todo", "in_progress"), cm(1, "no, do X")], D, D + timedelta(days=1), None))
fail += not ok
print(("ok  " if ok else "FAIL"), "owner comment on a working card is not a delivery correction")
for text, want in [("I add more research. This skill should have the loop.", False),
                   ("move back to implement: remove all legacy tier config", False),
                   ("still broken @Claude Architect", True), ("No, do it in the skill instead", True)]:
    ok = bool(mod.OWNER_CORRECTION_RE.search(text)) == want
    fail += not ok
    print(("ok  " if ok else "FAIL"), "owner_correction_re", repr(text))

red = mod.redact("token: ghp_" + "a" * 36 + " and Redact every secret")
ok = "ghp_" not in red and "[REDACTED]" in red and red.endswith("Redact every secret")
fail += not ok
print(("ok  " if ok else "FAIL"), "redact secret-shaped strings only")


def row(day, agent, cards, corrected):
    r = {k: 0 for k in mod.COUNT_KEYS}
    r.update(date=day, agent=agent, agent_id=agent, cards_in_review=cards, corrected_cards=corrected)
    return r


def days(n, start):
    s = datetime.fromisoformat(start)
    return [(s + timedelta(days=i)).date().isoformat() for i in range(n)]


import random
rnd = random.Random(1)
rows = []
for d in days(14, "2026-11-01"):
    rows += [row(d, "C", 3, rnd.choice([1, 2])), row(d, "K", 3, rnd.choice([1, 2]))]
for d in days(7, "2026-11-15"):
    rows += [row(d, "C", 3, 0), row(d, "K", 3, rnd.choice([1, 2]))]
e = mod.evaluate(rows, "correction_rate", ["C"], "2026-11-15")
ok = e["effect"] < -e["delta"] < 0
fail += not ok
print(("ok  " if ok else "FAIL"), "compare: clear canary gain beats δ", round(e["effect"], 3), round(e["delta"], 3))
rows2 = [r if r["date"] < "2026-11-15" or r["agent"] == "K" else row(r["date"], "C", 3, rnd.choice([1, 2]))
         for r in rows]
e2 = mod.evaluate(rows2, "correction_rate", ["C"], "2026-11-15")
ok = abs(e2["effect"]) <= e2["delta"]
fail += not ok
print(("ok  " if ok else "FAIL"), "compare: noise stays inside δ", round(e2["effect"], 3), round(e2["delta"], 3))

import subprocess as sp
import tempfile
for branch, push, want in [("integration", None, "checkout branch"), ("mmx-harness", "master", "--push target")]:
    with tempfile.TemporaryDirectory(dir=HERE) as d:
        sp.run(["git", "init", "-q", "-b", branch, d], check=True)
        try:
            mod.guard_destination(d, push)
            got = ""
        except SystemExit as ex:
            got = str(ex)
    ok = want in got
    fail += not ok
    print(("ok  " if ok else "FAIL"), "nightly guard refuses", branch, push)
# --- M-612: composite gate, rounds scheduler, SIM index rebuild ---------------
import shutil
import tempfile


def grow(day, agent, cards, corrected, tok, done, din):
    r = {k: 0 for k in mod.COUNT_KEYS}
    r.update(date=day, agent=agent, agent_id=agent, cards_in_review=cards, corrected_cards=corrected,
             tokens_input=tok, tokens_cache_write=tok // 4, done_cards=done,
             days_in_review_sum=round(din, 3), runs=20, completed=18, failed=1)
    return r


def add_workspace_rows(rows, stalled=0.0, stalled_from=""):
    """Append the `_workspace` total rows exactly as `snapshot_day` writes them.

    Board-level Flow-Liveness counts (`stalled_card_hours`) live on this row
    only, so a gate/compare fixture without it can never score flow_liveness.
    """
    per_day = {}
    for r in rows:
        per_day.setdefault(r["date"], []).append(r)
    out = list(rows)
    for d, rs in sorted(per_day.items()):
        ws = {k: sum(r.get(k, 0) or 0 for r in rs) for k in mod.COUNT_KEYS}
        ws.update(date=d, agent=mod.WORKSPACE_ROW, agent_id=None)
        ws["stalled_card_hours"] = stalled if d >= stalled_from else 0.0
        out.append(ws)
    return out


def gate_rows(after_tok, after_days=14, stalled=0.0):
    r2 = random.Random(3)
    out = []
    for d in days(14, "2026-11-01"):
        out += [grow(d, "C", 3, r2.choice([1, 2]), 30000 + r2.randint(0, 4000), 2, 4.0 + r2.random() * 3),
                grow(d, "K", 3, r2.choice([1, 2]), 30000 + r2.randint(0, 4000), 2, 4.0 + r2.random() * 3)]
    for d in days(after_days, "2026-11-15"):
        out += [grow(d, "C", 3, 0, after_tok, 3, 6.0), grow(d, "K", 3, 0, after_tok, 3, 6.0)]
    return add_workspace_rows(out, stalled, "2026-11-15")


# Clear win on all three components -> kept, with per-agent gains reported.
j = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28")
ok = j["verdict"] == "kept" and all(v is not None for v in j["per_agent_gain"].values())
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: clear win kept",
      round(j["composite_gain"], 2), round(j["composite_band"], 2), j["verdict"])

# Composite improves but tokens regress beyond their band -> rejected (non-compensatory).
j = mod.gate_judge(gate_rows(90000), "2026-11-15", "2026-11-28")
ok = j["verdict"] == "rejected" and any("tokens_per_card" in r for r in j["reasons"])
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: one component regresses -> rejected",
      j["verdict"], j["reasons"] if not ok else "")

# P-10: a regression is still final on a short after window (>= 10 cards, 14-day before).
j = mod.gate_judge(gate_rows(90000, 4), "2026-11-15", "2026-11-18")
ok = j["verdict"] == "rejected" and j["after_days"] == 4
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: rejected stays final at 4 after-days", j["verdict"],
      j["reasons"] if not ok else "")

# P-10: too few cards is not a verdict -> pending, never kept/rejected/inconclusive.
j = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28", min_cards=1000)
ok = j["verdict"] == "pending" and any("cards" in r for r in j["reasons"])
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: too few cards -> pending", j["verdict"],
      j["reasons"] if not ok else "")

# P-10: an after window under 14 days is not a verdict -> pending.
j = mod.gate_judge(gate_rows(22000, 4), "2026-11-15", "2026-11-18")
ok = j["verdict"] == "pending" and any("after window has 4 days" in r for r in j["reasons"])
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: after window under 14 days -> pending", j["verdict"],
      j["reasons"] if not ok else "")

# P-10: a before window under 14 days is not a verdict -> pending.
j = mod.gate_judge(gate_rows(22000), "2026-11-10", "2026-11-23")
ok = j["verdict"] == "pending" and any("before window has 9 days" in r for r in j["reasons"])
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: before window under 14 days -> pending", j["verdict"],
      j["reasons"] if not ok else "")


# Identical before/after pattern -> inside the noise at the cap -> inconclusive.
def noise_rows():
    pat = [30000, 34000, 31000, 33000, 29500, 30500, 32500, 31500]
    out = []
    for start in ("2026-11-01", "2026-11-15"):
        for i, d in enumerate(days(14, start)):
            out += [grow(d, "C", 3, i % 2, pat[i % 8], 2, 4.0 + (i % 3)),
                    grow(d, "K", 3, i % 2, pat[(i + 3) % 8], 2, 4.0 + ((i + 1) % 3))]
    return add_workspace_rows(out)


j = mod.gate_judge(noise_rows(), "2026-11-15", "2026-11-28")
ok = j["verdict"] == "inconclusive" and j["after_days"] == 14
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: noise at the cap stays inconclusive", j["verdict"],
      j["reasons"] if not ok else "")

# P-10: `--write` on insufficient data prints pending and stores nothing.
import io
from contextlib import redirect_stderr, redirect_stdout

with tempfile.TemporaryDirectory(dir=HERE) as d:
    simd = os.path.join(d, "sim")
    os.makedirs(os.path.join(simd, "attempts"))
    with open(os.path.join(simd, "attempts", "A-1-1.json"), "w") as fh:
        json.dump({"adopted_at": "2026-11-15T00:00:00Z", "component": "mmx"}, fh)
    md = os.path.join(d, "metrics")
    os.makedirs(md)
    by_day = {}
    for r in gate_rows(22000, 4):
        by_day.setdefault(r["date"], []).append(r)
    for day, rs in by_day.items():
        with open(os.path.join(md, f"{day}.jsonl"), "w") as fh:
            fh.write("".join(json.dumps(r) + "\n" for r in rs))
    class _G:
        pass

    a = _G()
    a.sim, a.metrics, a.attempt, a.write = simd, md, "A-1-1", True
    a.start, a.end, a.decided_by = None, "2026-11-18", "test"
    buf, errbuf = io.StringIO(), io.StringIO()
    with redirect_stdout(buf), redirect_stderr(errbuf):
        mod.gate(a)
    wrote = os.path.exists(os.path.join(simd, "attempts", "A-1-1.verdict.json"))
    ok = (not wrote and json.loads(buf.getvalue())["verdict"] == "pending"
          and "not written" in errbuf.getvalue())
    fail += not ok
    print(("ok  " if ok else "FAIL"), "gate: --write on pending stores nothing", wrote,
          errbuf.getvalue().strip())

# Scheduler: 10 runs unlock round 1; then +1 day, +1 day, then every 3 days.
class _A:
    pass


ok = mod.rounds_schedule(9) == [] and len(mod.rounds_schedule(10, "2026-11-28")) == 1
fail += not ok
print(("ok  " if ok else "FAIL"), "rounds: round 1 gates on 10 runs")
ok = (mod.rounds_next("2026-11-28", 1) == "2026-11-29"
      and mod.rounds_next("2026-11-29", 2) == "2026-11-30"
      and mod.rounds_next("2026-11-30", 3) == "2026-12-03"
      and mod.rounds_next("2026-12-03", 5) == "2026-12-06"
      and mod.rounds_next("2026-12-03", 5, reset=True) == "2026-12-04")
fail += not ok
print(("ok  " if ok else "FAIL"), "rounds: +1d, +1d, then every 3d; reset restarts")

# rounds arm: the printed wakeup command must re-parse to one --instruction argv
# (regression: `cmd.split()` used to split the quoted instruction into pieces).
import io
from contextlib import redirect_stdout
import shlex as _shlex


class _A:
    pass


a = _A()
a.last_round_date = "2026-11-28"
a.round_no = 1
a.reset = False
a.issue = None
buf = io.StringIO()
with redirect_stdout(buf):
    mod.rounds_arm(a)
toks = _shlex.split(buf.getvalue().strip().splitlines()[0])
ok = (toks[toks.index("--instruction") + 1].startswith("MMX round 2:")
      and toks[toks.index("--at") + 1] == "2026-11-29T01:00:00Z"
      and toks[toks.index("--agent-id") + 1] == mod.ROUND_AGENT
      and "--expires-in" not in toks and "--on-timeout" not in toks
      and "--expires-at" not in toks)  # an `at` wakeup ends when it fires: no deadline flags
fail += not ok
print(("ok  " if ok else "FAIL"), "rounds arm: instruction survives argv round-trip, no deadline flags")
# Index rebuild: derived linkage survives a fresh regeneration; live edit guard fires.
# Scratch dir inside the repo, never system /tmp (workspace RULE #1); removed at the end.
tmp = tempfile.mkdtemp(prefix="mmx-sim-test-", dir=HERE)
simd = os.path.join(tmp, "sim")
os.makedirs(os.path.join(simd, "problems"))


def _mk_problem(name):
    a = _A()
    a.sim = simd
    a.repo = None
    a.sim_dir = "sim"
    a.name = name
    a.root_cause = "test"
    a.round = 1
    mod.sim_problem(a)


_mk_problem("P one")
_mk_problem("P two")
os.remove(os.path.join(simd, "INDEX.json")) if os.path.exists(os.path.join(simd, "INDEX.json")) else None


def _mk_attempt(prob, comp, rnd_no=1):
    a = _A()
    a.sim = simd
    a.repo = None
    a.problem = prob
    a.round = rnd_no
    a.layer = "L4"
    a.component = comp
    a.what = "w"
    a.rationale = "r"
    a.predicted_metric = "owner_corrections_per_card"
    a.predicted_delta = -0.1
    a.harness_commit = None
    a.agent = a.executor = a.model = a.tier = None
    a.card = "M-612"
    mod.sim_attempt(a)


_mk_attempt("P-1", "mmx")
idx = mod.sim_index_data(simd)
ok = (len(idx["problems"]) == 2 and len(idx["attempts"]) == 1
      and idx["problems"][0]["attempt_ids"] == ["A-1-1"]
      and idx["live_components"] == ["mmx"] and idx["open_problems"] == 2)
fail += not ok
print(("ok  " if ok else "FAIL"), "sim: index rebuild derives linkage, tracks live edits")
try:
    _mk_attempt("P-2", "mmx")  # second live edit on mmx must be refused
    ok = False
except SystemExit:
    ok = True
fail += not ok
print(("ok  " if ok else "FAIL"), "sim: at most one live edit per component")
shutil.rmtree(tmp, ignore_errors=True)

with tempfile.TemporaryDirectory(dir=HERE) as d:
    os.makedirs(os.path.join(d, "attempts"))
    for n, v in (("A-1-1", "kept"), ("A-1-2", "rejected"), ("A-1-3", "inconclusive")):
        with open(os.path.join(d, "attempts", f"{n}.verdict.json"), "w") as fh:
            json.dump({"verdict": v, "decided_at": "2026-11-30T01:00:00+00:00"}, fh)
    with open(os.path.join(d, "attempts", "A-1-4.json"), "w") as fh:
        json.dump({"component": "x"}, fh)
    got = sorted(v for _at, v in mod.sim_verdicts(d))
ok = got == ["inconclusive", "kept", "rejected"]
fail += not ok
print(("ok  " if ok else "FAIL"), "chart reads SIM verdict files only", got)


# --- M-867: critic, history, experience, sim close-problem, retro-bundle, sparse gate ---
import io as _io


def sparse_rows(non_null):
    out = []
    for i, d in enumerate(days(14, "2026-11-01")):
        done = 2 if i < non_null else 0
        out += [grow(d, "C", 3, 1, 30000, done, 4.0 if done else 0.0),
                grow(d, "K", 3, 1, 30000, done, 4.0 if done else 0.0)]
    for d in days(14, "2026-11-15"):
        out += [grow(d, "C", 3, 0, 22000, 3, 6.0),
                grow(d, "K", 3, 0, 22000, 3, 6.0)]
    return add_workspace_rows(out)


j = mod.gate_judge(sparse_rows(4), "2026-11-15", "2026-11-28")
ok = (j["verdict"] == "pending"
      and any("days_in_review" in r and "non-null days (< 5)" in r for r in j["reasons"]))
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: 4 non-null before-days stays pending", j["verdict"],
      j["reasons"] if not ok else "")

j = mod.gate_judge(sparse_rows(5), "2026-11-15", "2026-11-28")
ok = not any("non-null days (< 5)" in r for r in j["reasons"])
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: 5 non-null before-days clears sparse check", j["verdict"])


good_diff = ("diff --git a/packages/guard/x.yml b/packages/guard/x.yml\n"
             "--- a/packages/guard/x.yml\n+++ b/packages/guard/x.yml\n@@ -1 +1 @@\n-x\n+y\n")
out = mod.critic_check("dsh", "dsh_guard", good_diff)
ok = out["verdict"] == "pass"
fail += not ok
print(("ok  " if ok else "FAIL"), "critic: clean diff passes", out["verdict"])

leak_diff = ("diff --git a/packages/guard/x.yml b/packages/guard/x.yml\n"
             "--- a/packages/guard/x.yml\n+++ b/packages/guard/x.yml\n@@ -1 +1 @@\n-x\n+fix M-123\n")
out = mod.critic_check("dsh", "dsh_guard", leak_diff)
ok = out["verdict"] == "reject:rule1"
fail += not ok
print(("ok  " if ok else "FAIL"), "critic: rule1 card leak", out["verdict"])

out = mod.critic_check("dsh", "dsh_guard", "")
ok = out["verdict"] == "reject:rule2"
fail += not ok
print(("ok  " if ok else "FAIL"), "critic: rule2 empty diff", out["verdict"])

with tempfile.TemporaryDirectory(dir=HERE) as _d:
    _b = os.path.join(_d, "before.txt"); _a = os.path.join(_d, "after.txt")
    with open(_b, "w") as fh:
        fh.write("same\n")
    with open(_a, "w") as fh:
        fh.write("same\n")
    out = mod.critic_check("dsh", "dsh_guard", good_diff, resolved_before=_b, resolved_after=_a)
    ok = out["verdict"] == "reject:rule2"
    fail += not ok
    print(("ok  " if ok else "FAIL"), "critic: rule2 identical resolved config", out["verdict"])

mismatch_diff = ("diff --git a/packages/compaction/x.yml b/packages/compaction/x.yml\n"
                 "--- a/packages/compaction/x.yml\n+++ b/packages/compaction/x.yml\n@@ -1 +1 @@\n-x\n+y\n")
out = mod.critic_check("dsh", "dsh_guard", mismatch_diff)
ok = out["verdict"] == "reject:rule4"
fail += not ok
print(("ok  " if ok else "FAIL"), "critic: rule4 mismatched surface", out["verdict"])

priv_diff = ("diff --git a/packages/guard/x.yml b/packages/guard/x.yml\n"
             "--- a/packages/guard/x.yml\n+++ b/packages/guard/x.yml\n@@ -1 +1 @@\n-x\n+Knowledge_Documents/secret\n")
out = mod.critic_check("dsh", "dsh_guard", priv_diff)
ok = out["verdict"] == "reject:rule5"
fail += not ok
print(("ok  " if ok else "FAIL"), "critic: rule5 private leak", out["verdict"])

poll_diff = ("diff --git a/packages/guard/x.yml b/packages/guard/x.yml\n"
             "--- a/packages/guard/x.yml\n+++ b/packages/guard/x.yml\n@@ -1 +1 @@\n-x\n+run --after 30m\n")
out = mod.critic_check("dsh", "dsh_guard", poll_diff)
ok = out["verdict"] == "reject:rule6"
fail += not ok
print(("ok  " if ok else "FAIL"), "critic: rule6 short poll", out["verdict"])

out = mod.critic_check("dsh", "dsh_guard", good_diff, delta_c=3000, max_delta_c=2000)
ok = out["verdict"] == "reject:rule6"
fail += not ok
print(("ok  " if ok else "FAIL"), "critic: rule6 delta_c breach", out["verdict"])


hrows = [
    {"type": "edit", "plane": "dsh", "component": "dsh_guard", "round": 1, "accepted": False,
     "outcome": "rejected"},
    {"type": "edit", "plane": "dsh", "component": "dsh_compaction", "round": 2, "accepted": False,
     "outcome": "rejected"},
]
out = mod.history_stall(hrows, "dsh")
ok = out["stall_flag"] is True and out["consecutive_non_accepting"] == 2
fail += not ok
print(("ok  " if ok else "FAIL"), "history: stall after 2 non-accepting rounds", out)
ok = "dsh_instructions" in out["untried"]
fail += not ok
print(("ok  " if ok else "FAIL"), "history: untried lists remaining K components", out["untried"])
hrows2 = [dict(hrows[0], accepted=True, outcome="kept")] + hrows[1:]
out2 = mod.history_stall(hrows2, "dsh")
ok = out2["stall_flag"] is False
fail += not ok
print(("ok  " if ok else "FAIL"), "history: accepted round clears stall", out2["stall_flag"])


with tempfile.TemporaryDirectory(dir=HERE) as _d:
    _repo = _d

    class _A:
        pass

    a = _A()
    a.repo = _repo
    a.dir = "experiences"
    a.domain = "dsh-body"
    a.type = "win"
    a.cue = "c"
    a.lesson = "l"
    a.evidence = "e"
    a.source_ref = "M-867"
    a.outcome_metrics = None
    a.harness_dir = None
    a.id = None
    mod.experience_add(a)
    _exp = os.path.join(_repo, "experiences", "dsh-body", "entries", "E-1", "EXPERIENCE.md")
    _idx = os.path.join(_repo, "experiences", "dsh-body", "INDEX.md")
    ok = os.path.isfile(_exp) and os.path.isfile(_idx)
    fail += not ok
    print(("ok  " if ok else "FAIL"), "experience: add writes entry + index")
    a.id = "E-1"
    mod.experience_forget(a)
    ok = not os.path.exists(os.path.join(_repo, "experiences", "dsh-body", "entries", "E-1"))
    fail += not ok
    print(("ok  " if ok else "FAIL"), "experience: forget removes entry")
    for _eid in ("E-2", "E-3"):
        a2 = _A()
        a2.repo = _repo
        a2.dir = "experiences"
        a2.domain = "dsh-body"
        a2.type = "failure"
        a2.cue = "c"
        a2.lesson = "l"
        a2.evidence = "e"
        a2.source_ref = None
        a2.outcome_metrics = None
        a2.harness_dir = None
        a2.id = _eid
        mod.experience_add(a2)
    a.keep = "E-2"
    a.domain = "dsh-body"
    mod.experience_retain(a)
    ok = (not os.path.exists(os.path.join(_repo, "experiences", "dsh-body", "entries", "E-3"))
          and os.path.exists(os.path.join(_repo, "experiences", "dsh-body", "entries", "E-2")))
    fail += not ok
    print(("ok  " if ok else "FAIL"), "experience: retain prunes unkept entries")
    a.domain = None
    mod.experience_rebuild(a)
    ok = os.path.isfile(os.path.join(_repo, "experiences", "cross-plane", "INDEX.md"))
    fail += not ok
    print(("ok  " if ok else "FAIL"), "experience: rebuild-index all domains")


with tempfile.TemporaryDirectory(dir=HERE) as _d:
    _sim = os.path.join(_d, "sim")
    os.makedirs(os.path.join(_sim, "problems"))
    os.makedirs(os.path.join(_sim, "attempts"))

    class _A:
        pass

    a = _A()
    a.sim = _sim
    a.repo = None
    a.sim_dir = "sim"
    a.name = "p"
    a.root_cause = "rc"
    a.round = 1
    mod.sim_problem(a)
    a2 = _A()
    a2.sim = _sim
    a2.repo = None
    a2.sim_dir = "sim"
    a2.problem = "P-1"
    a2.reason = "fixed"
    a2.round = 2
    mod.sim_close_problem(a2)
    ok = os.path.isfile(os.path.join(_sim, "problems", "P-1.closed.json"))
    fail += not ok
    print(("ok  " if ok else "FAIL"), "sim: close-problem writes closed marker")


class _A:
    pass


a = _A()
a.issue = a.epic = a.pr = a.days = a.out = None
a.max_issues = 5
a.max_comments = 5
a.max_timeline = 5
a.max_runs = 5
a.max_run_messages = 1
a.max_messages = 5
try:
    mod.retro_bundle(a)
    ok = False
except SystemExit:
    ok = True
fail += not ok
print(("ok  " if ok else "FAIL"), "retro-bundle: requires exactly one mode")

mod.cli = lambda args, allow_fail=False: ([{"id": "i", "identifier": "M-1", "title": "t",
                                           "status": "todo", "assignee_id": "a",
                                           "updated_at": "2026-12-12T00:00:00Z"}], "")
a.days = 1
buf = _io.StringIO()
with redirect_stdout(buf):
    mod.retro_bundle(a)
try:
    parsed = json.loads(buf.getvalue())
    ok = parsed["mode"] == "days" and "issues" in parsed["bundle"]
except Exception:
    ok = False
fail += not ok
print(("ok  " if ok else "FAIL"), "retro-bundle: days mode produces bundle")

# --- M-929: Flow-Liveness telemetry + harness UUID linter + gate guardrail ---
from datetime import timezone as _tz

_T0 = datetime(2026, 12, 10, 12, 0, 0, tzinfo=_tz.utc)


def _tl_status(h, f, t):
    return {"type": "activity", "action": "status_changed",
            "created_at": (_T0 + timedelta(hours=h)).isoformat(),
            "details": {"from": f, "to": t}}


def _run(h, iid="i1", completed_at=None):
    return {"id": f"r{h}", "issue_id": iid,
            "created_at": (_T0 + timedelta(hours=h)).isoformat(),
            "completed_at": None if completed_at is None
            else (_T0 + timedelta(hours=completed_at)).isoformat()}


# untriggered: status change into in_progress with no run in 5m.
tls = {"i1": [_tl_status(0, "todo", "in_progress")]}
runs_map = {"i1": []}
u = mod.find_untriggered_handoffs(tls, runs_map, _T0 - timedelta(hours=1), _T0 + timedelta(hours=1))
ok = len(u) == 1 and u[0]["detail"] == "todo->in_progress"
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: status change with no run is untriggered", u if not ok else "")

runs_map = {"i1": [_run(0.03)]}  # ~2m later: handoff fulfilled.
u = mod.find_untriggered_handoffs(tls, runs_map, _T0 - timedelta(hours=1), _T0 + timedelta(hours=1))
ok = len(u) == 0
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: status change with a run in 5m is triggered")

# non-active target is not a handoff.
tls2 = {"i2": [_tl_status(0, "in_progress", "blocked")]}
u = mod.find_untriggered_handoffs(tls2, {"i2": []}, _T0 - timedelta(hours=1), _T0 + timedelta(hours=1))
ok = len(u) == 0
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: move to blocked is not a handoff")

# active-run filter: a self-start during a covering run is not a handoff.
def _untriggered(events, runs):
    return mod.find_untriggered_handoffs({"i1": events}, {"i1": runs},
                                         _T0 - timedelta(hours=1), _T0 + timedelta(hours=1))


for label, run in (("running", _run(-0.5)), ("later-completed", _run(-0.5, completed_at=0.5))):
    u = _untriggered([_tl_status(0, "todo", "in_progress")], [run])
    ok = len(u) == 0
    fail += not ok
    print(("ok  " if ok else "FAIL"), f"flow: status change during a {label} run is skipped", u if not ok else "")

u = _untriggered([_tl_status(0, "todo", "in_progress")], [_run(-0.5, completed_at=-0.25)])
ok = len(u) == 1
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: status change after the run completed is untriggered", u if not ok else "")

assign = {"type": "activity", "action": "assignee_changed", "created_at": _T0.isoformat()}
u = _untriggered([assign], [_run(-0.5)])
ok = len(u) == 1 and u[0]["detail"] == "assignee_changed"
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: assignee change during a run is still checked", u if not ok else "")

# lint self-scan: the lint's own output is not an input.
_DEAD = "2bd96ccd-0e7a-48cb-96d4-4e90f334b6fe"
_lroot = tempfile.mkdtemp(prefix="mmx-lint-test-", dir=HERE)
try:
    for rel in ("scheduler/lint.json", "agents/x/instructions.md"):
        os.makedirs(os.path.dirname(os.path.join(_lroot, rel)), exist_ok=True)
        with open(os.path.join(_lroot, rel), "w") as fh:
            fh.write(f"hand off to {_DEAD}")
    lt = mod.collect_lint_texts(_lroot)
    d = mod.find_dangling_uuids(lt, [{"id": _DEAD, "archived_at": "2026-12-01T00:00:00Z"}])
    ok = list(lt) == ["agents/x/instructions.md"] and len(d) == 1 \
        and d[0]["sources"] == ["agents/x/instructions.md"]
    fail += not ok
    print(("ok  " if ok else "FAIL"), "lint: own lint.json is not scanned", d if not ok else "")
finally:
    shutil.rmtree(_lroot, ignore_errors=True)

# stalled: active idle >60m with no run/wakeup/ask.
issues = [{"id": "i1", "identifier": "M-1", "title": "t", "status": "in_progress",
           "updated_at": (_T0 - timedelta(hours=2)).isoformat()},
          {"id": "i2", "identifier": "M-2", "title": "t", "status": "todo",
           "updated_at": (_T0 - timedelta(hours=5)).isoformat()}]
s = mod.find_stalled_cards(issues, {}, {}, {}, _T0)
ok = len(s) == 1 and s[0]["card"] == "M-1" and s[0]["idle_hours"] >= 1.9
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: idle in_progress with nothing live is stalled", s if not ok else "")

s = mod.find_stalled_cards(issues, {"i1": 1}, {}, {}, _T0)
ok = len(s) == 0
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: active run excuses the stall")

s = mod.find_stalled_cards(issues, {}, {}, {"i1": 1}, _T0)
ok = len(s) == 0
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: live wakeup excuses the stall")

# metadata.wait: non-overdue wait excuses the stall.
_issues_w = [{"id": "i1", "identifier": "M-1", "title": "t", "status": "in_progress",
             "updated_at": (_T0 - timedelta(hours=2)).isoformat()}]
s = mod.find_stalled_cards(_issues_w, {}, {}, {}, _T0,
                           waits={"i1": {"wait": "x", "wait_timeout_min": 1440}})
ok = len(s) == 0
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: non-overdue metadata.wait excuses stall", s if not ok else "")

# metadata.wait: overdue (timeout exceeded) still reports.
s = mod.find_stalled_cards(_issues_w, {}, {}, {}, _T0,
                           waits={"i1": {"wait": "x", "wait_timeout_min": 60}})
ok = len(s) == 1 and s[0]["card"] == "M-1"
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: overdue metadata.wait still reports", s if not ok else "")

# metadata.wait: escalated wait still reports.
s = mod.find_stalled_cards(_issues_w, {}, {}, {}, _T0,
                           waits={"i1": {"wait": "x", "wait_escalated": "sig123"}})
ok = len(s) == 1 and s[0]["card"] == "M-1"
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: escalated metadata.wait still reports", s if not ok else "")

# _active_metadata_wait helper.
_okh = mod._active_metadata_wait({"metadata": {"wait": "x", "wait_timeout_min": 1440},
                                 "updated_at": (_T0 - timedelta(hours=2)).isoformat()}, _T0)
_okh2 = mod._active_metadata_wait({"metadata": {"wait": "x", "wait_timeout_min": 60},
                                  "updated_at": (_T0 - timedelta(hours=2)).isoformat()}, _T0)
ok = _okh is not None and _okh2 is None
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: _active_metadata_wait filters overdue", _okh, _okh2 if not ok else "")

# scheduler errors: baseline escalations + blocked wakeup writes + archived sweep target.
base = {"escalations": [{"card": "M-913", "reason": "wakeup-create-failed"}],
        "wakeup_write_perm_error": {"blocked_cards": ["M-913", "M-911"], "note": "rc=3"}}
sweep = {"escalation_target": "2bd96ccd-0e7a-48cb-96d4-4e90f334b6fe"}
c = mod.count_scheduler_errors(base, None, sweep)
ok = c["count"] == 4  # 1 escalation + 2 blocked + 1 archived target.
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: scheduler errors count control-plane failures", c if not ok else "")

# paused autopilots.
aps = [{"id": "a1", "title": "Leader hourly deep checkup", "status": "paused", "pause_reason": "agent_runtime_required"},
       {"id": "a2", "title": "other", "status": "active", "pause_reason": None}]
p = mod.find_paused_autopilots(aps)
ok = len(p) == 1 and p[0]["pause_reason"] == "agent_runtime_required" and p[0]["system"] is True
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: paused system autopilots flagged", p if not ok else "")

# dangling UUIDs: archived pool reference vs live agent.
texts = {"autopilots/leader/prompt.md": "hand off to Lead (2bd96ccd-0e7a-48cb-96d4-4e90f334b6fe) now"}
d = mod.find_dangling_uuids(texts, {})
ok = len(d) == 1 and d[0]["status"] == "archived"
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: archived UUID in prompt is dangling", d if not ok else "")

live = {"2bd96ccd-0e7a-48cb-96d4-4e90f334b6fe": {"id": "2bd96ccd-0e7a-48cb-96d4-4e90f334b6fe", "archived_at": None}}
d = mod.find_dangling_uuids(texts, live)
ok = len(d) == 0
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: live UUID is not dangling")

arch = {"2bd96ccd-0e7a-48cb-96d4-4e90f334b6fe": {"id": "2bd96ccd-0e7a-48cb-96d4-4e90f334b6fe",
                                                "archived_at": "2026-12-09T17:07:30Z"}}
d = mod.find_dangling_uuids(texts, arch)
ok = len(d) == 1
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: archived agent UUID is dangling")

# The live agent map must ask for archived agents: `agent list` hides them, so a
# newly archived target would look "unknown" and slip past the linter (M-929
# review fix). Any archived agent, not only the hardcoded dead pool, is flagged.
_seen = {}


def _fake_cli(args, allow_fail=False):
    _seen["args"] = list(args)
    return ([{"id": "abcd1234-1111-2222-3333-444455556666",
              "archived_at": "2026-12-15T00:00:00Z"}], "")


_orig_cli = mod.cli
mod.cli = _fake_cli
amap = mod._live_agents_map()
d = mod.find_dangling_uuids(
    {"autopilots/x/prompt.md": "targets abcd1234-1111-2222-3333-444455556666"}, amap)
ok = "--include-archived" in _seen["args"] and len(d) == 1 and d[0]["status"] == "archived"
mod.cli = _orig_cli
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: live agent map includes archived agents", d if not ok else "")

# markdown rendering must handle a successful scheduler_errors dict
# ({"count","details"}); it used to treat every dict as "unavailable" and crash
# with KeyError on the live path (M-929 review fix).
_o = {"window": {"since": "2026-12-16T00:00:00+00:00", "until": "2026-12-16T01:00:00+00:00"},
      "counts": {}, "items": [], "pending_memory": [],
      "untriggered_handoffs": [], "stalled_cards": [], "stalled_card_hours": 0,
      "scheduler_errors": {"count": 2, "details": ["M-1:wakeup-create-failed"]},
      "paused_system_autopilots": [], "dangling_agent_uuids": []}
txt = mod.render_signals(_o)
ok = "- scheduler_errors: 2" in txt and "M-1:wakeup-create-failed" in txt
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: markdown renders scheduler error counts")

# COUNT_KEYS / METRICS / gate wiring.
ok = all(k in mod.COUNT_KEYS for k in ("untriggered_handoffs", "stalled_card_hours",
                                       "scheduler_errors", "paused_autopilots", "dangling_uuids"))
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: COUNT_KEYS carries daily flow counts")

ok = "stalled_hours_per_card" in mod.METRICS and "flow_liveness" in mod.SIM_COMPONENTS
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: gate has a flow-liveness component")

# Gate guardrail: throughput win with a stall regression must not pass as kept.
# The stall counts sit on the `_workspace` row (as snapshot_day writes them); the
# gate must read that row, not pool agent rows that carry 0.
rows = gate_rows(22000, stalled=30)
j = mod.gate_judge(rows, "2026-11-15", "2026-11-28")
ok = j["verdict"] == "rejected" and any("flow_liveness" in x for x in j["reasons"])
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: stall regression rejects despite throughput win",
      j["verdict"], j["reasons"] if not ok else "")

# Same rows, no stall: the flow component reads 0/0 -> 0 and the win stays kept.
j = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28")
ok = j["verdict"] == "kept" and j["components"]["flow_liveness"]["after_mean"] == 0
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: no stall keeps the throughput win",
      j["verdict"], j["components"]["flow_liveness"] if not ok else "")

# compare reads the same row: a stall rise is a positive effect for the guard.
ev = mod.evaluate(gate_rows(22000, stalled=30), "stalled_hours_per_card", [], "2026-11-15")
ok = ev["effect"] is not None and ev["effect"] > 0 and ev["lower_is_better"] is True
fail += not ok
print(("ok  " if ok else "FAIL"), "compare: workspace stall rows score the guard",
      ev["effect"] if not ok else "")

# dsh-telemetry reads the central sessions.sqlite views over a UTC window.
tmp = tempfile.mkdtemp(prefix="mmx-scan-dsh-", dir=HERE)
try:
    dbpath = os.path.join(tmp, "sessions.sqlite")
    db = sqlite3.connect(dbpath)
    db.executescript("""
        CREATE VIEW session_summary AS SELECT * FROM v_summary;
        CREATE VIEW session_llm_calls AS SELECT * FROM v_llm;
        CREATE VIEW session_tools AS SELECT * FROM v_tools;
        CREATE VIEW session_compactions AS SELECT * FROM v_compactions;
        CREATE TABLE v_summary (session_id TEXT, created_at INTEGER, cwd TEXT,
                                parent_session TEXT, origin TEXT, agent_preset TEXT,
                                inherited_count INTEGER, event_count INTEGER, last_event_time INTEGER);
        CREATE TABLE v_llm (session_id TEXT, seq INTEGER, time INTEGER, provider TEXT, model TEXT,
                            turn INTEGER, step INTEGER, input_tokens INTEGER, output_tokens INTEGER,
                            cache_read_tokens INTEGER, cache_write_tokens INTEGER, reasoning_tokens INTEGER);
        CREATE TABLE v_tools (session_id TEXT, seq INTEGER, time INTEGER, tool TEXT, turn INTEGER,
                              step INTEGER, result_seq INTEGER, is_error INTEGER, error_code TEXT,
                              duration_ms INTEGER);
        CREATE TABLE v_compactions (session_id TEXT, seq INTEGER, time INTEGER, kind TEXT,
                                    shadowed_tokens INTEGER, shadowed_start INTEGER, shadowed_end INTEGER);
        INSERT INTO v_summary VALUES ('s1', 2000, '/w', NULL, NULL, NULL, 0, 10, 9000);
        INSERT INTO v_summary VALUES ('s2', 100, '/w', NULL, NULL, NULL, 0, 2, 500);
        INSERT INTO v_llm VALUES ('s1', 1, 3000, 'p', 'm', 1, 1, 100, 20, 5, 6, 7);
        INSERT INTO v_llm VALUES ('s1', 2, 50, 'p', 'm', 1, 2, 9, 1, 0, 0, 0);
        INSERT INTO v_tools VALUES ('s1', 3, 4000, 'bash', 1, 1, 3, 1, 'E', 12);
        INSERT INTO v_tools VALUES ('s1', 4, 5000, 'read', 1, 2, NULL, 0, NULL, 3);
        INSERT INTO v_compactions VALUES ('s1', 5, 6000, 'prune', 500, 1, 2);
    """)
    db.commit()
    db.close()
    result = mod.dsh_session_telemetry(dbpath, 1000, 10000)
    ok = (result["sessions"] == {"count": 1, "events": 10, "with_cwd": 1}
          and result["llm_calls"]["count"] == 1 and result["llm_calls"]["input_tokens"] == 100
          and result["tools"] == {"count": 2, "errors": 1, "distinct_tools": 2}
          and result["compactions"] == {"count": 1, "shadowed_tokens": 500})
    fail += not ok
    print(("ok  " if ok else "FAIL"), "dsh-telemetry: aggregates views in the UTC window",
          result if not ok else "")
finally:
    shutil.rmtree(tmp, ignore_errors=True)

# --- M-885: AC-evidence validator, Obscura/A2UI telemetry --------------------

_AC_DESC = ("## Acceptance Criteria\n"
            "- [ ] **AC1 (schema):** validator rejects functionCall\n"
            "- [x] **AC2 (tests):** vitest passes\n")

_r = scan([use("mcp__obscura__navigate", {"url": "http://x"}),
           use("a2ui_render", {"messages": []}),
           {"type": "text", "content": "```a2ui\n{\"messages\": []}\n```"}])
ok = _r["obscura"] == 1 and _r["a2ui_render"] == 1 and _r["a2ui_surface"] == 1
fail += not ok
print(("ok  " if ok else "FAIL"), "telemetry: obscura/a2ui_render/a2ui_surface counted",
      _r if not ok else "")

ok = all(k in mod.COUNT_KEYS for k in ("obscura", "a2ui_render", "a2ui_surface",
                                       "ac_evidence_cards", "ac_evidence_complete",
                                       "ac_evidence_gaps"))
fail += not ok
print(("ok  " if ok else "FAIL"), "telemetry: COUNT_KEYS carries Obscura/A2UI/AC keys")

_r = mod.ac_evidence_eval({"identifier": "M-0", "description": "no criteria"}, [])
ok = _r["skipped"] is True and _r["ok"] is True
fail += not ok
print(("ok  " if ok else "FAIL"), "ac-evidence: zero-AC card skipped", _r if not ok else "")

_r = mod.ac_evidence_eval({"identifier": "M-1", "description": _AC_DESC},
                          [{"content": "| AC | Evidence |\n|---|---|\n"
                                       "| AC1 | `python3 -I mmx-scan.test.py` — all ok |\n"
                                       "| AC-2 | `bun test contract.test.ts` — 3 pass |\n"}])
ok = _r["ok"] is True and _r["missing"] == [] and _r["duplicate"] == [] and _r["empty"] == []
fail += not ok
print(("ok  " if ok else "FAIL"), "ac-evidence: markdown table 1:1 accepted", _r if not ok else "")

_r = mod.ac_evidence_eval({"identifier": "M-1", "description": _AC_DESC},
                          [{"content": "| AC | Evidence |\n|---|---|\n| AC1 | ok |\n"}])
ok = _r["ok"] is False and _r["missing"] == ["AC2"]
fail += not ok
print(("ok  " if ok else "FAIL"), "ac-evidence: missing AC fails", _r if not ok else "")

_r = mod.ac_evidence_eval({"identifier": "M-1", "description": _AC_DESC},
                          [{"content": "| AC | Evidence |\n|---|---|\n"
                                       "| AC1 | ok |\n| AC1 | more |\n| AC2 | ok |\n"}])
ok = _r["ok"] is False and _r["duplicate"] == ["AC1"]
fail += not ok
print(("ok  " if ok else "FAIL"), "ac-evidence: duplicate row fails", _r if not ok else "")

_r = mod.ac_evidence_eval({"identifier": "M-1", "description": _AC_DESC},
                          [{"content": "| AC | Evidence |\n|---|---|\n| AC1 | ok |\n| AC2 | - |\n"}])
ok = _r["ok"] is False and _r["empty"] == ["AC2"]
fail += not ok
print(("ok  " if ok else "FAIL"), "ac-evidence: empty evidence cell fails", _r if not ok else "")

_a2ui = ("```a2ui\n" + json.dumps({"version": "1.0", "messages": [
    {"createSurface": {"surfaceId": "report"}},
    {"updateComponents": {"surfaceId": "report", "components": [
        {"id": "table", "component": "AcEvidenceReport", "items": [
            {"id": "AC1", "status": "passed", "command": "pytest", "output": "ok"},
            {"id": "AC-2", "status": "partial", "artifact": "shots/light.png"}]}]}}]}) + "\n```\n")
_r = mod.ac_evidence_eval({"identifier": "M-1", "description": _AC_DESC}, [{"content": _a2ui}])
ok = _r["ok"] is True and {e["kind"] for e in _r["evidence"]} == {"a2ui"}
fail += not ok
print(("ok  " if ok else "FAIL"), "ac-evidence: A2UI AcEvidenceReport accepted", _r if not ok else "")

_a2ui_empty = ("```a2ui\n" + json.dumps({"messages": [{"updateComponents": {
    "surfaceId": "r", "components": [
        {"id": "t", "component": "AcEvidenceReport", "items": [
            {"id": "AC1", "status": "passed"}, {"id": "AC2", "status": "pending"}]}]}}]})
    + "\n```\n")
_r = mod.ac_evidence_eval({"identifier": "M-1", "description": _AC_DESC},
                          [{"content": _a2ui_empty}])
ok = _r["ok"] is False and sorted(_r["empty"]) == ["AC1", "AC2"]
fail += not ok
print(("ok  " if ok else "FAIL"), "ac-evidence: A2UI item without evidence is empty", _r if not ok else "")

_r = mod.ac_evidence_eval({"identifier": "M-1", "description": "- [ ] **AC1**\n"},
                          [{"content": "| AC9 | orphan |\n| AC1 | ok |\n"}])
ok = _r["ok"] is True and _r["unknown"] == ["AC9"]
fail += not ok
print(("ok  " if ok else "FAIL"), "ac-evidence: unknown id reported, not fatal", _r if not ok else "")

# CLI fetch path with a stubbed `multica` CLI: pass, unavailable, reply threads included.
_orig_cli = mod.cli
mod.cli = lambda args, allow_fail=False: (
    {"identifier": "M-1", "description": "- [ ] **AC1**\n"} if args[:2] == ["issue", "get"]
    else [{"content": "| AC1 | ok |", "parent_comment_id": None}], "")
_r = mod.ac_evidence("M-1")
mod.cli = lambda args, allow_fail=False: (None, "boom")
_r2 = mod.ac_evidence("M-1")
mod.cli = _orig_cli
ok = _r["ok"] is True and _r["issue"] == "M-1" and _r2["available"] is False and _r2["ok"] is False
fail += not ok
print(("ok  " if ok else "FAIL"), "ac-evidence: cli path resolves pass/unavailable", _r, _r2)

with tempfile.TemporaryDirectory(dir=HERE) as _d:
    _p = os.path.join(_d, "history.jsonl")
    _row = mod.history_append(_p, {"id": "H-0-1", "signals": {"obscura": 2, "a2ui_surface": 1}})
    _plain_row = mod.history_append(_p, {"id": "H-0-2"})
    ok = (all(k in _row for k in mod.HISTORY_FIELDS)
          and _row["signals"] == {"obscura": 2, "a2ui_surface": 1}
          and "signals" not in _plain_row)
    fail += not ok
    print(("ok  " if ok else "FAIL"), "telemetry: history append additive signals", _row if not ok else "")

with tempfile.TemporaryDirectory(dir=HERE) as _d:
    class _E:
        domain, id, source_ref, cue, lesson, evidence = (
            "mmx-office", "E-1", "M-885", "cue text", "lesson text", "evidence text")
        type = "win"
        outcome_metrics = harness_dir = None
        signals = '{"obscura": 1, "a2ui_surface": 2}'
    _E.repo, _E.dir = _d, "experiences"
    _buf = _io.StringIO()
    _stdout, sys.stdout = sys.stdout, _buf
    try:
        mod.experience_add(_E())
    finally:
        sys.stdout = _stdout
    _root = mod.experience_root(_E)
    _entries = mod._experience_entries(_root, "mmx-office")
    ok = len(_entries) == 1 and _entries[0].get("signals") == _E.signals
    fail += not ok
    print(("ok  " if ok else "FAIL"), "telemetry: experience add carries Signals", _entries if not ok else "")

# --- M-1263: office_brief K_PATTERNS matches workspace/context.md ----------
for path, want in [("workspace/context.md", True),
                   ("agents/engineer/instructions.md", False)]:
    got = "office_brief" in mod.k_classify(path)
    ok = got == want
    fail += not ok
    print(("ok  " if ok else "FAIL"), "k_classify office_brief", path, got)

sys.exit(1 if fail else 0)
