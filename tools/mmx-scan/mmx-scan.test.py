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
_instr = toks[toks.index("--instruction") + 1]
ok = (_instr.startswith("MMX round 2:")
      and "1 live edit" in _instr and "disjoint canary" not in _instr
      and "canary cohort" not in _instr
      and "at most 3" not in _instr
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


def sparse_rows(non_null, after_tok=22000):
    out = []
    for i, d in enumerate(days(14, "2026-11-01")):
        done = 2 if i < non_null else 0
        out += [grow(d, "C", 3, 1, 30000, done, 4.0 if done else 0.0),
                grow(d, "K", 3, 1, 30000, done, 4.0 if done else 0.0)]
    for d in days(14, "2026-11-15"):
        out += [grow(d, "C", 3, 0, after_tok, 3, 6.0),
                grow(d, "K", 3, 0, after_tok, 3, 6.0)]
    return add_workspace_rows(out)


def no_usable_rows():
    """Every gate component has <5 non-null before-days (fixed before window)."""
    rows = gate_rows(22000)
    bdays = sorted({r["date"] for r in rows
                    if r["agent"] != mod.WORKSPACE_ROW and r["date"] < "2026-11-15"})
    sparse_days = set(bdays[4:])
    for r in rows:
        if r["date"] not in sparse_days:
            continue
        if r["agent"] == mod.WORKSPACE_ROW:
            r["stalled_card_hours"] = None
        else:
            r.update(cards_in_review=None, corrected_cards=None, tokens_input=None,
                     tokens_cache_write=None, done_cards=None, days_in_review_sum=None)
    return rows


# M-1372: a sparse component is skipped (like flow_liveness) and the rest judge.
j = mod.gate_judge(sparse_rows(4), "2026-11-15", "2026-11-28")
ok = (j["verdict"] == "kept"
      and "days_in_review" in j["components_skipped"]
      and "days_in_review" not in j["components_used"]
      and j["components"]["days_in_review"].get("skipped") is True
      and j["components"]["days_in_review"].get("skip_reason") == "sparse")
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: 4 non-null before-days sparse component skipped -> kept",
      j["verdict"], j["reasons"] if not ok else "")

j = mod.gate_judge(sparse_rows(4, after_tok=90000), "2026-11-15", "2026-11-28")
ok = (j["verdict"] == "rejected"
      and "days_in_review" in j["components_skipped"]
      and any("tokens_per_card" in r for r in j["reasons"]))
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: sparse component does not mask regression -> rejected",
      j["verdict"], j["reasons"] if not ok else "")

j = mod.gate_judge(sparse_rows(5), "2026-11-15", "2026-11-28")
ok = ("days_in_review" not in j["components_skipped"]
      and "days_in_review" in j["components_used"])
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: 5 non-null before-days clears sparse check", j["verdict"])

# M-1372: no usable component -> final non-pending, non-kept verdict (never pending).
_j_none = mod.gate_judge(no_usable_rows(), "2026-11-15", "2026-11-28")
ok = (_j_none["verdict"] == "inconclusive"
      and _j_none["verdict"] not in ("pending", "kept")
      and _j_none["components_used"] == []
      and set(_j_none["components_skipped"]) == set(mod.SIM_COMPONENTS)
      and all(_j_none["components"][c].get("skipped") is True for c in mod.SIM_COMPONENTS)
      and all(_j_none["components"][c].get("skip_reason") == "sparse"
              for c in mod.SIM_COMPONENTS)
      and any("no usable component" in r for r in _j_none["reasons"]))
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: no usable component -> final inconclusive (not pending)",
      _j_none["verdict"], _j_none["reasons"] if not ok else "")

# M-1372: that final verdict is written and frees the live slot for sim new-attempt.
with tempfile.TemporaryDirectory(dir=HERE) as _d:
    _sim = os.path.join(_d, "sim")
    os.makedirs(os.path.join(_sim, "problems"))
    os.makedirs(os.path.join(_sim, "attempts"))
    for _n in (1, 2):
        with open(os.path.join(_sim, "problems", f"P-{_n}.json"), "w") as _fh:
            json.dump({"id": f"P-{_n}", "name": "p", "status": "open",
                       "opened_round": 1, "attempt_ids": []}, _fh)
    _md = os.path.join(_d, "metrics")
    os.makedirs(_md)
    _by_day = {}
    for _r in no_usable_rows():
        _by_day.setdefault(_r["date"], []).append(_r)
    for _day, _rs in _by_day.items():
        with open(os.path.join(_md, f"{_day}.jsonl"), "w") as _fh:
            _fh.write("".join(json.dumps(_r) + "\n" for _r in _rs))

    class _SA2:
        pass

    def _mk_att(prob, comp):
        _a = _SA2()
        _a.sim, _a.repo, _a.sim_dir = _sim, None, "sim"
        _a.problem, _a.round, _a.layer, _a.component = prob, 1, "L4", comp
        _a.what, _a.rationale = "w", "r"
        _a.predicted_metric, _a.predicted_delta = "owner_corrections_per_card", -0.1
        _a.harness_commit = None
        _a.agent = _a.executor = _a.model = _a.tier = None
        _a.card = "M-1372"
        mod.sim_attempt(_a)

    _mk_att("P-1", "mmx")
    class _G2:
        pass
    _ga = _G2()
    _ga.sim, _ga.metrics, _ga.attempt, _ga.write = _sim, _md, "A-1-1", True
    _ga.start, _ga.end, _ga.decided_by = "2026-11-15", "2026-11-28", "test"
    _ga.rsi, _ga.no_history, _ga.plane = None, False, None
    _buf, _errb = io.StringIO(), io.StringIO()
    with redirect_stdout(_buf), redirect_stderr(_errb):
        mod.gate(_ga)
    _vpath = os.path.join(_sim, "attempts", "A-1-1.verdict.json")
    _verdict = json.load(open(_vpath)) if os.path.exists(_vpath) else {}
    _blocked = False
    try:
        _mk_att("P-2", "skill")
    except SystemExit:
        _blocked = True
    _live = [f for f in os.listdir(os.path.join(_sim, "attempts"))
             if f.startswith("A-1-") and not f.endswith(".verdict.json")]
    ok = (not _blocked and len(_live) == 2
          and _verdict.get("verdict") == "inconclusive"
          and _verdict.get("verdict") not in ("pending", "kept"))
fail += not ok
print(("ok  " if ok else "FAIL"),
      "gate: no-usable-component verdict frees live slot for sim new-attempt",
      _blocked, _verdict.get("verdict"), _live if not ok else "")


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

# M-1340: issues_touched_since requests updated_at without breaking pagination.
_orig_cli = mod.cli
_cli_calls = []


def _fake_touched_cli(args, allow_fail=False):
    _cli_calls.append(list(args))
    if args[:2] == ["issue", "list"]:
        off = args[args.index("--offset") + 1] if "--offset" in args else "0"
        if off == "0":
            return {"issues": [{"id": "i1", "updated_at": "2026-12-01T00:00:00Z"}], "has_more": True}, ""
        return {"issues": [{"id": "i2", "updated_at": "2026-12-01T01:00:00Z"}], "has_more": False}, ""
    return [], ""


try:
    mod.cli = _fake_touched_cli
    _got_touched = mod.issues_touched_since(_T0 - timedelta(days=1), _T0)
    _fields_arg = _cli_calls[0][_cli_calls[0].index("--fields") + 1] if "--fields" in _cli_calls[0] else ""
    ok = (len(_got_touched) == 2 and len(_cli_calls) == 2
          and "updated_at" in _fields_arg.split(","))
    fail += not ok
    print(("ok  " if ok else "FAIL"), "flow: issues_touched_since includes updated_at and paginates",
          (_fields_arg, _got_touched) if not ok else "")
finally:
    mod.cli = _orig_cli

# M-1340: snapshot_day counts single-day and multi-day stalls via _live_stalled_cards
# and find_stalled_cards, without false positives on waiting/asked/woken/active cards.
_snap_day = "2026-12-10"
_snap_since, _snap_until = mod.day_bounds(_snap_day)
_snap_calls = []
_active_by_status = {
    "in_progress": [
        # Single-day stall (3h before day_end)
        {"id": "s-1d", "identifier": "M-1341", "title": "1d stall", "status": "in_progress",
         "updated_at": (_snap_until - timedelta(hours=3)).isoformat()},
        # Multi-day stall (5d before day_end — missed by updated-since=since)
        {"id": "s-5d", "identifier": "M-1342", "title": "5d stall", "status": "in_progress",
         "updated_at": (_snap_until - timedelta(days=5)).isoformat()},
        # Beyond 30-day window (ignored)
        {"id": "s-old", "identifier": "M-1343", "title": "old stall", "status": "in_progress",
         "updated_at": (_snap_since - timedelta(days=35)).isoformat()},
        # Waiting card (non-overdue metadata.wait — not stalled)
        {"id": "s-wait", "identifier": "M-1344", "title": "waiting", "status": "in_progress",
         "updated_at": (_snap_until - timedelta(hours=2)).isoformat(),
         "metadata": {"wait": "gh-ci", "wait_timeout_min": 1440}},
        # Overdue metadata.wait — still stalled
        {"id": "s-wait-od", "identifier": "M-1345", "title": "overdue wait", "status": "in_progress",
         "updated_at": (_snap_until - timedelta(hours=2)).isoformat(),
         "metadata": {"wait": "gh-ci", "wait_timeout_min": 60}},
        # Had a run on snapshot day — not stalled
        {"id": "s-run", "identifier": "M-1346", "title": "ran today", "status": "in_progress",
         "updated_at": (_snap_until - timedelta(hours=4)).isoformat()},
        # Live wakeup — not stalled
        {"id": "s-wake", "identifier": "M-1347", "title": "has wakeup", "status": "in_progress",
         "updated_at": (_snap_until - timedelta(hours=4)).isoformat()},
        # Open ask — not stalled
        {"id": "s-ask", "identifier": "M-1348", "title": "has ask", "status": "in_progress",
         "updated_at": (_snap_until - timedelta(hours=4)).isoformat()},
    ],
    "blocked": [
        # Multi-day blocked stall (2d before day_end)
        {"id": "s-blk", "identifier": "M-1349", "title": "blocked stall", "status": "blocked",
         "updated_at": (_snap_until - timedelta(days=2)).isoformat()},
    ],
}


def _fake_snap_cli(args, allow_fail=False):
    _snap_calls.append(list(args))
    if args[:2] == ["issue", "list"]:
        if "--status" in args:
            st = args[args.index("--status") + 1]
            off = int(args[args.index("--offset") + 1]) if "--offset" in args else 0
            items = _active_by_status.get(st, [])
            # Simulate pagination on in_progress (page size 4)
            if st == "in_progress":
                chunk = items[off:off + 4]
                return {"issues": chunk, "has_more": (off + 4) < len(items)}, ""
            return {"issues": items, "has_more": False}, ""
        return {"issues": [], "has_more": False}, ""
    if args[:3] == ["issue", "wakeup", "list"]:
        if args[3] == "s-wake":
            return [{"id": "w1", "enabled": True, "disabled_at": None, "expires_at": (_snap_until + timedelta(hours=1)).isoformat()}], ""
        if args[3] == "s-1d":  # already-fired one-shot: not live
            return [{"id": "w0", "enabled": False, "disabled_at": None,
                     "expires_at": None, "fire_count": 1}], ""
        return [], ""
    if args[:2] == ["question", "list"]:
        if args[2] == "s-ask":
            return {"questions": [{"id": "q1", "status": "open"}]}, ""
        return {"questions": []}, ""
    return [], ""


_orig_all_runs = mod.all_runs
_orig_prs_opened = mod.prs_opened
_orig_live_sched = mod._live_scheduler_errors
_orig_live_paused = mod._live_paused_autopilots
_orig_live_texts = mod._live_texts_for_lint
_orig_live_agents = mod._live_agents_map
_orig_moct_records = mod.moct_records
try:
    mod.cli = _fake_snap_cli
    mod.all_runs = lambda since, until: ({"a1": "Eng"}, [
        {"id": "r1", "issue_id": "s-run", "agent_id": "a1", "status": "completed", "kind": "issue"}
    ])
    mod.prs_opened = lambda day, slugs: {}
    mod._live_scheduler_errors = lambda: {"count": 0}
    mod._live_paused_autopilots = lambda: []
    mod._live_texts_for_lint = lambda: {}
    mod._live_agents_map = lambda: {}
    mod.moct_records = lambda *a, **kw: []
    _snap_rows = mod.snapshot_day(_snap_day)
    _ws = [r for r in _snap_rows if r.get("agent") == mod.WORKSPACE_ROW][0]
    _status_calls = [c for c in _snap_calls if c[:2] == ["issue", "list"] and "--status" in c]
    _no_since = all("--updated-since" not in c for c in _status_calls)
    _has_metadata = all("metadata" in c[c.index("--fields") + 1].split(",") for c in _status_calls)
    _expected_h = round(3 + 120 + 2 + 48, 2)  # s-1d (3h) + s-5d (120h) + s-wait-od (2h) + s-blk (48h)
    ok = (_no_since and _has_metadata
          and _ws["stalled_cards"] == 4
          and _ws["stalled_card_hours"] == _expected_h)
    fail += not ok
    print(("ok  " if ok else "FAIL"), "flow: snapshot_day detects 1d+multi-day+blocked stalls without wait/run/ask/wake false positives",
          (_ws["stalled_cards"], _ws["stalled_card_hours"], _expected_h, _no_since, _has_metadata) if not ok else "")
finally:
    mod.cli = _orig_cli
    mod.all_runs = _orig_all_runs
    mod.prs_opened = _orig_prs_opened
    mod._live_scheduler_errors = _orig_live_sched
    mod._live_paused_autopilots = _orig_live_paused
    mod._live_texts_for_lint = _orig_live_texts
    mod._live_agents_map = _orig_live_agents
    mod.moct_records = _orig_moct_records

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

# M-1343: rows with measured_at before M-1340 (2027-01-01T18:09Z) recorded blind
# zeros for stalled_cards / stalled_card_hours. Gate skips flow_liveness instead
# of rejecting or pending forever; compare produces no revert guard.
_prefix_rows = gate_rows(22000, stalled=30)
for _r in _prefix_rows:
    _r["measured_at"] = "2027-01-01T18:00:00Z" if _r["date"] < "2026-11-15" else "2027-01-01T18:10:00Z"
_j_pre = mod.gate_judge(_prefix_rows, "2026-11-15", "2026-11-28")
ok = (_j_pre["verdict"] == "kept"
      and "flow_liveness" in _j_pre["components_skipped"]
      and "flow_liveness" not in _j_pre["components_used"]
      and _j_pre["components"]["flow_liveness"]["skipped"] is True)
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: pre-M-1340 zero baseline skips flow_liveness (no reject)",
      _j_pre["verdict"], _j_pre.get("components_skipped"), _j_pre["reasons"] if not ok else "")

_ev_pre = mod.evaluate(_prefix_rows, "stalled_hours_per_card", [], "2026-11-15")
ok = _ev_pre["effect"] is None and _ev_pre["delta"] is None and _ev_pre["baseline_days"] == 0
fail += not ok
print(("ok  " if ok else "FAIL"), "compare: pre-M-1340 zero baseline produces no guard effect",
      _ev_pre if not ok else "")

# Post-fix baseline still rejects a real stall regression.
_postfix_rows = gate_rows(22000, stalled=30)
for _r in _postfix_rows:
    _r["measured_at"] = "2027-01-01T18:09:00Z" if _r["date"] < "2026-11-15" else "2027-01-02T18:09:00Z"
_j_post = mod.gate_judge(_postfix_rows, "2026-11-15", "2026-11-28")
ok = (_j_post["verdict"] == "rejected"
      and "flow_liveness" in _j_post["components_used"]
      and "flow_liveness" not in _j_post["components_skipped"]
      and any("flow_liveness" in x for x in _j_post["reasons"]))
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: post-fix baseline still rejects real stall regression",
      _j_post["verdict"], _j_post["reasons"] if not ok else "")

# M-1343: 3 measured before-days can never reach the 5-day minimum: skip, not pending.
_partial_rows = gate_rows(22000, stalled=30)
for _r in _partial_rows:
    _r["measured_at"] = "2027-01-01T18:00:00Z" if _r["date"] < "2026-11-12" else "2027-01-01T18:10:00Z"
_j_part = mod.gate_judge(_partial_rows, "2026-11-15", "2026-11-28")
ok = (_j_part["verdict"] == "kept" and "flow_liveness" in _j_part["components_skipped"]
      and _j_part["components"]["flow_liveness"]["before_days"] == 3)
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: partial post-fix baseline skips flow_liveness (no pending)",
      _j_part["verdict"], _j_part["reasons"] if not ok else "")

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

# --- M-1281: RSI rollup ingest, stratified gate, prune candidates, scorecard ---


def rsi_cell(day, tier, role, bucket, runs, lift_mean, worktime_mean=1.0,
             cost_mean=1.0, identity_mean=90.0, infra=0, n=None, scoring_version="v1"):
    n = runs - infra if n is None else n
    return {
        "kind": "cell", "date": day, "complexity_tier": tier, "agent_role": role,
        "quality_bucket": bucket, "scoring_version": scoring_version,
        "total_runs": runs, "infra_failures": infra, "agent_runs": max(0, runs - infra),
        "agent_failures": 0, "fast_path_runs": 0,
        "raw_score": {"sum": round(70 * n), "n": n},
        "model_adj_score": {"sum": round(70 * n), "n": n},
        "lift": {"sum": round(lift_mean * n), "n": n},
        "adjusted_score": {"sum": round(70 * n), "n": n},
        "worktime_ratio": {"sum": round(worktime_mean * n), "n": n},
        "cost_per_complexity": {"sum": round(cost_mean * n), "n": n},
        "turns_ratio": {"sum": n, "n": n},
        "identity_score": {"sum": round(identity_mean * n), "n": n},
        "first_pass_clean": {"sum": n, "n": n},
    }


def rsi_gate_rows(before_lift=10.0, after_lift=20.0, before_wt=1.0, after_wt=0.7,
                  before_cost=1.0, after_cost=0.6, before_id=90.0, after_id=96.0,
                  before_mix=None, after_mix=None, before_days=14, after_days=14,
                  after_runs_scale=1.0, before_versions=None, after_version="v1",
                  extra_before_cells=None):
    bmix = before_mix or {("C3", "engineer", "mid"): 50, ("C4", "engineer", "mid"): 50}
    amix = after_mix or bmix
    rows = []
    for i, day in enumerate(days(before_days, "2026-11-01")):
        v = before_versions[i] if before_versions else "v1"
        j = (i % 3) - 1
        for k, runs in bmix.items():
            rows.append(rsi_cell(day, k[0], k[1], k[2], runs, before_lift + j * 0.5,
                                 before_wt + j * 0.05, before_cost + j * 0.05,
                                 before_id + j, scoring_version=v))
        for c in (extra_before_cells or []):
            rows.append(rsi_cell(day, c[0], c[1], c[2], c[3], 999.0 + j, scoring_version=v,
                                 infra=c[4] if len(c) > 4 else 0))
    for i, day in enumerate(days(after_days, "2026-11-15")):
        j = (i % 3) - 1
        for k, runs in amix.items():
            rows.append(rsi_cell(day, k[0], k[1], k[2],
                                 max(1, int(round(runs * after_runs_scale))),
                                 after_lift + j * 0.5, after_wt + j * 0.05,
                                 after_cost + j * 0.05, after_id + j,
                                 scoring_version=after_version))
    return rows


# 1 call per window, 0 per-run loops; unavailable endpoint and no scored runs
# are reported as unavailable (never written as zeros).
_orig_cli = mod.cli
_calls = []


def _rsi_off(args, allow_fail=False):
    _calls.append(list(args))
    if "rsi-rollup" in args:
        return None, "404 mmx_run_scoring disabled"
    return [], ""


mod.cli = _rsi_off
_rows, _err = mod.rsi_fetch_day("2026-12-30")
mod.cli = _orig_cli
ok = (_rows is None and "disabled" in _err and len(_calls) == 1
      and _calls[0][:3] == ["metrics", "rsi-rollup", "--since"]
      and "--view" in _calls[0] and _calls[0][_calls[0].index("--view") + 1] == "cells"
      and not any("run-scores" in c or "run-messages" in c or "get_run" in " ".join(c)
                  for c in _calls))
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi: unavailable endpoint -> unavailable, one CLI call, no get_run loop",
      _rows, _err, _calls if not ok else "")

_calls = []


def _rsi_empty(args, allow_fail=False):
    _calls.append(list(args))
    if "rsi-rollup" in args:
        return {"cells": [], "since": "x", "until": "y"}, ""
    return [], ""


mod.cli = _rsi_empty
_rows, _err = mod.rsi_fetch_day("2026-12-30")
mod.cli = _orig_cli
ok = _rows is None and "no scored runs" in _err and len(_calls) == 1
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi: no scored runs -> unavailable, nothing to write", _rows, _err)

# Cells present but every metric n == 0 (all-unscored / infra-only runs) must
# also report unavailable and write NO file, never zeros.
_calls = []


def _rsi_all_null(args, allow_fail=False):
    _calls.append(list(args))
    if "rsi-rollup" in args:
        return {"cells": [{"complexity_tier": "C3", "agent_role": "engineer",
                           "quality_bucket": "mid", "total_runs": 5, "infra_failures": 5,
                           "agent_runs": 0, "raw_score": {"sum": 0, "n": 0},
                           "lift": {"sum": 0, "n": 0}}],
                "since": "x", "until": "y"}, ""
    return [], ""


mod.cli = _rsi_all_null
_rows, _err = mod.rsi_fetch_day("2026-12-30")
mod.cli = _orig_cli
ok = _rows is None and "no scored runs" in _err and len(_calls) == 1
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi: all-n=0 cells -> unavailable, no file, never zeros",
      _rows, _err)

# cells payload -> daily {sum, n} rows (cells, skills, mcp) for metrics/rsi/.
_payload = {"since": "2026-12-29T00:00:00Z", "until": "2026-12-30T00:00:00Z",
            "scoring_version": "v1",
            "cells": [{"complexity_tier": "C3", "agent_role": "engineer", "quality_bucket": "mid",
                       "total_runs": 10, "infra_failures": 2, "agent_runs": 8, "agent_failures": 1,
                       "fast_path_runs": 0, "raw_score": {"sum": 560, "n": 8},
                       "lift": {"sum": 80, "n": 8}, "worktime_ratio": {"sum": 0, "n": 0}}],
            "skills": [{"role": "engineer", "skills": [
                {"name": "unused", "injected_runs": 8, "loaded_runs": 0}]}],
            "mcp_servers": [{"role": "engineer", "mcp_servers": [
                {"name": "dead-mcp", "attached_runs": 8, "used_runs": 0}]}],
            "context_cells": [{"model_id": "m1", "agent_role": "engineer",
                               "init_context_bucket": "1-100k", "l5_tokens_bucket": "0",
                               "lift": {"sum": 40, "n": 8}}]}
rows = mod.rsi_rows_from_cells(_payload, "2026-12-30")
cell = next(r for r in rows if r["kind"] == "cell")
ctx = next((r for r in rows if r["kind"] == "context"), None)
ok = (cell["raw_score"] == {"sum": 560, "n": 8} and cell["lift"] == {"sum": 80, "n": 8}
      and cell["worktime_ratio"] == {"sum": 0, "n": 0} and cell["agent_runs"] == 8
      and any(r["kind"] == "skill" and r["name"] == "unused" for r in rows)
      and any(r["kind"] == "mcp" and r["name"] == "dead-mcp" for r in rows)
      and ctx is not None and ctx["model_id"] == "m1" and ctx["agent_role"] == "engineer"
      and ctx["init_context_bucket"] == "1-100k" and ctx["l5_tokens_bucket"] == "0"
      and ctx["lift"] == {"sum": 40, "n": 8})
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi: cells payload -> {sum,n} + context day rows",
      rows if not ok else "")

# scoring_versions list from the server marks mixed-version windows.
_sv_rows = mod.rsi_rows_from_cells({
    "scoring_versions": ["v1", "v2"],
    "cells": [{"complexity_tier": "C3", "agent_role": "engineer", "quality_bucket": "mid",
               "total_runs": 2, "agent_runs": 2, "raw_score": {"sum": 140, "n": 2},
               "lift": {"sum": 20, "n": 2}}]}, "2026-12-30")
_sv_cell = next(r for r in _sv_rows if r["kind"] == "cell")
_sv_consts = mod.rsi_gate_constants(_sv_rows, "2026-12-31")
ok = (_sv_cell.get("scoring_versions") == ["v1", "v2"]
      and _sv_consts["scoring_versions"] == ["v1", "v2"])
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi: scoring_versions list read from cells payload",
      _sv_cell.get("scoring_versions"), _sv_consts.get("scoring_versions") if not ok else "")

# NULL metrics are missing, never 0.
ok = (mod.rsi_metric_value({"sum": 0, "n": 0}) is None
      and mod.rsi_metric_value({"sum": 10, "n": 2}) == 5.0
      and mod.rsi_metric_value(None) is None)
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi: NULL metrics (n=0) are missing, not 0")

_null_rows = rsi_gate_rows()
for r in _null_rows:
    if r["kind"] == "cell":
        r["lift"] = {"sum": 0, "n": 0}
j_null = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28", rsi_rows=_null_rows)
ok = (j_null["observed_lift"] is None
      and "harness_lift" in j_null["components_skipped"]
      and j_null["components"]["harness_lift"].get("skipped") is True
      and j_null["components"]["harness_lift"].get("skip_reason") == "unsourced"
      and "harness_lift" not in j_null["components_used"]
      and j_null["verdict"] == "kept")
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi: all-NULL lift skipped, never 0",
      j_null["verdict"], j_null.get("components_skipped") if not ok else "")

# Mix shift: same per-cell lift, different run mix -> standardized gain 0.
_mix_b = {("C3", "engineer", "mid"): 50, ("C4", "engineer", "mid"): 50}
_mix_a = {("C3", "engineer", "mid"): 90, ("C4", "engineer", "mid"): 10}
_lifts = {("C3", "engineer", "mid"): 10.0, ("C4", "engineer", "mid"): 20.0}
_mix_rows = []
for _day in days(14, "2026-11-01"):
    for _k, _runs in _mix_b.items():
        _mix_rows.append(rsi_cell(_day, _k[0], _k[1], _k[2], _runs, _lifts[_k]))
for _day in days(14, "2026-11-15"):
    for _k, _runs in _mix_a.items():
        _mix_rows.append(rsi_cell(_day, _k[0], _k[1], _k[2], _runs, _lifts[_k]))
_s = mod.rsi_standardized_series(_mix_rows, "2026-11-15", "2026-11-28", "lift")
_bmean = sum(_s["before"]) / len(_s["before"])
_amean = sum(_s["after"]) / len(_s["after"])
_naive = (90 * 10.0 + 10 * 20.0) / 100.0
_jmix = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28", rsi_rows=_mix_rows)
ok = (abs(_bmean - 15.0) < 1e-9 and abs(_amean - 15.0) < 1e-9 and abs(_naive - 11.0) < 1e-9
      and _jmix["components"]["harness_lift"]["gain"] == 0.0)
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi: mix shift standardized to before mix -> gain 0",
      _bmean, _amean, _naive, _jmix["components"]["harness_lift"].get("gain") if not ok else "")

# Days missing a cell keep the before baseline: identical per-cell lift with a
# cell absent from the after window must not jump (no renormalizing to present cells).
_ms_rows = []
for _day in days(14, "2026-11-01"):
    _ms_rows.append(rsi_cell(_day, "C3", "engineer", "mid", 50, 1.0))
    _ms_rows.append(rsi_cell(_day, "C4", "engineer", "mid", 50, 3.0))
for _day in days(14, "2026-11-15"):
    _ms_rows.append(rsi_cell(_day, "C4", "engineer", "mid", 50, 3.0))
_ms = mod.rsi_standardized_series(_ms_rows, "2026-11-15", "2026-11-28", "lift")
_ms_b = sum(_ms["before"]) / len(_ms["before"])
_ms_a = sum(_ms["after"]) / len(_ms["after"])
ok = (abs(_ms_b - 2.0) < 1e-9 and abs(_ms_a - 2.0) < 1e-9
      and abs(_ms["before_mean"] - 2.0) < 1e-9 and _ms["coverage"] == 0.5)
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi: missing cell keeps before baseline (no renormalize)",
      _ms_b, _ms_a, _ms.get("before_mean"), _ms["coverage"] if not ok else "")

# Direction: higher-is-better vs lower-is-better.
ok = (mod.RSI_GATE_METRICS["harness_lift"]["direction"] == "higher"
      and mod.RSI_GATE_METRICS["identity_score"]["direction"] == "higher"
      and mod.RSI_GATE_METRICS["worktime_ratio"]["direction"] == "lower"
      and mod.RSI_GATE_METRICS["cost_per_complexity"]["direction"] == "lower"
      and mod.metric_gain("higher", 2.0) == 2.0 and mod.metric_gain("lower", 2.0) == -2.0)
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi: metrics declare their direction")

# 14+ before days of rsi files -> stratified RSI components replace tokens_per_card.
_rsi_win = rsi_gate_rows()
_j = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28", rsi_rows=_rsi_win)
ok = ("harness_lift" in _j["components_used"] and "tokens_per_card" not in _j["components_used"]
      and _j["components"]["harness_lift"]["gain"] > 0
      and _j["observed_lift"] is not None and _j["observed_lift"] > 5
      and _j["rsi"]["before_file_days"] == 14)
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi gate: stratified components replace tokens_per_card",
      _j.get("components_used"), _j.get("observed_lift") if not ok else "")

# Higher-is-better gain is positive; a rising (worse) worktime_ratio rejects.
_jdir = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28",
                       rsi_rows=rsi_gate_rows(after_wt=2.0))
ok = (_jdir["components"]["harness_lift"]["gain"] > 0
      and _jdir["components"]["worktime_ratio"]["gain"] < 0
      and _jdir["verdict"] == "rejected"
      and any("worktime_ratio" in r for r in _jdir["reasons"]))
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi gate: direction flips gain; worse worktime rejects",
      _jdir["verdict"], _jdir["reasons"] if not ok else "")

_jwin = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28",
                       rsi_rows=rsi_gate_rows(after_lift=20.0, after_wt=0.7, after_cost=0.6,
                                              after_id=96.0))
ok = _jwin["verdict"] == "kept" and _jwin["observed_lift"] > 0
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi gate: all improvements kept",
      _jwin["verdict"], _jwin["reasons"] if not ok else "")

# Infra failures are excluded from quality: weights and coverage use agent_runs.
_infra_rows = rsi_gate_rows(extra_before_cells=[("C5", "engineer", "high", 30, 30)])
_consts = mod.rsi_gate_constants(_infra_rows, "2026-11-15", "2026-11-28")
_series = mod.rsi_standardized_series(_infra_rows, "2026-11-15", "2026-11-28", "lift")
_before_files_runs = 14 * (50 + 50)  # the all-infra cell adds 0 agent_runs
ok = (_consts["before_runs"] == _before_files_runs
      and abs(sum(_series["before"]) / len(_series["before"]) - 10.0) < 0.5
      and all(r.get("agent_role") == "engineer" for r in _infra_rows))
_has_infra = any(r.get("complexity_tier") == "C5" and r.get("infra_failures") == 30
                 and r.get("agent_runs") == 0 for r in _infra_rows)
ok = ok and _has_infra and _series["before_weight"] == _before_files_runs
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi gate: infra-failed runs excluded from quality",
      _consts, _series["before_weight"] if not ok else "")

# Never mix scoring_version values in one verdict.
_vers = ["v1"] * 7 + ["v2"] * 7
_jver = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28",
                       rsi_rows=rsi_gate_rows(before_versions=_vers, after_version="v2"))
ok = _jver["verdict"] == "pending" and any("scoring_version" in r for r in _jver["reasons"])
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi gate: mixed scoring_version -> pending",
      _jver["verdict"], _jver["reasons"] if not ok else "")

# Coverage gate is weighted CELL coverage, not run volume.
_bcov_mix = {("C3", "engineer", "mid"): 50, ("C4", "engineer", "mid"): 30,
             ("C5", "engineer", "high"): 20}
_acov_mix = {("C3", "engineer", "mid"): 50}
_jcov = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28",
                       rsi_rows=rsi_gate_rows(before_mix=_bcov_mix, after_mix=_acov_mix))
ok = (_jcov["verdict"] == "pending"
      and any("coverage" in r for r in _jcov["reasons"])
      and abs(_jcov["components"]["harness_lift"]["coverage"] - 0.5) < 1e-9)
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi gate: <70% weighted cell coverage -> pending",
      _jcov["verdict"], _jcov["reasons"] if not ok else "")

# Probe: an after window of ONLY unseen cells covers 0% even with 200% run volume.
_junseen = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28",
                          rsi_rows=rsi_gate_rows(after_mix={("C9", "engineer", "mid"): 100}))
ok = (_junseen["verdict"] == "pending"
      and any("coverage" in r for r in _junseen["reasons"])
      and _junseen["components"]["harness_lift"]["coverage"] == 0.0)
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi gate: unseen cells cover 0% -> pending",
      _junseen["verdict"], _junseen["reasons"] if not ok else "")

# Probe: same mix at lower run volume (7 days) still covers 100% of the cells
# (coverage must not compare run counts).
_jlow = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28",
                       rsi_rows=rsi_gate_rows(after_runs_scale=0.2))
ok = (_jlow["components"]["harness_lift"]["coverage"] == 1.0
      and not any("coverage" in r for r in _jlow["reasons"]))
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi gate: same mix lower volume is 100% cell coverage",
      _jlow["verdict"], _jlow["reasons"] if not ok else "")

# Fewer than 14 before-days of rsi files keeps today's components.
_jfb = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28",
                      rsi_rows=rsi_gate_rows(before_days=10))
ok = (_jfb["components_used"] == list(mod.SIM_COMPONENTS) and _jfb["rsi"] is None
      and "tokens_per_card" in _jfb["components_used"])
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi gate: <14 rsi days keeps legacy components",
      _jfb["components_used"] if not ok else "")

# Required vs optional RSI gate metrics: unsourced optional identity_score is
# skipped and recorded in verdict metadata while sourced components judge.
ok = (mod.RSI_GATE_METRICS["harness_lift"]["required"] is True
      and mod.RSI_GATE_METRICS["worktime_ratio"]["required"] is False
      and mod.RSI_GATE_METRICS["cost_per_complexity"]["required"] is False
      and mod.RSI_GATE_METRICS["identity_score"]["required"] is False)
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi gate: harness_lift required, other RSI metrics optional")

_no_id_rows = rsi_gate_rows(after_lift=20.0, after_wt=0.7, after_cost=0.6)
for r in _no_id_rows:
    if r["kind"] == "cell":
        r["identity_score"] = {"sum": 0, "n": 0}
_j_noid = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28", rsi_rows=_no_id_rows)
ok = (_j_noid["verdict"] == "kept"
      and "identity_score" not in _j_noid["components_used"]
      and _j_noid["components_skipped"] == ["identity_score"]
      and _j_noid["rsi"]["skipped_components"] == ["identity_score"]
      and _j_noid["components"]["identity_score"].get("skipped") is True
      and "harness_lift" in _j_noid["components_used"]
      and "worktime_ratio" in _j_noid["components_used"]
      and "cost_per_complexity" in _j_noid["components_used"])
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi gate: unsourced optional identity_score skipped -> kept",
      _j_noid["verdict"], _j_noid.get("components_skipped"), _j_noid["reasons"] if not ok else "")

# early_regress rejects on a valid sourced component even when another sourced
# component has <70% cell coverage or <5 before-days.
_reg_cov_rows = rsi_gate_rows(after_wt=2.0)
for r in _reg_cov_rows:
    if r["kind"] == "cell" and r["date"] >= "2026-11-15" and r["complexity_tier"] == "C4":
        r["cost_per_complexity"] = {"sum": 0, "n": 0}  # 50% coverage on cost_per_complexity
_j_reg_cov = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28", rsi_rows=_reg_cov_rows)
ok = (_j_reg_cov["verdict"] == "rejected"
      and _j_reg_cov["components"]["cost_per_complexity"]["coverage"] < mod.RSI_COVERAGE_MIN
      and any("worktime_ratio" in r for r in _j_reg_cov["reasons"]))
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi gate: early_regress rejects despite another component low coverage",
      _j_reg_cov["verdict"], _j_reg_cov["reasons"] if not ok else "")

_reg_sparse_rows = rsi_gate_rows(after_wt=2.0)
for r in _reg_sparse_rows:
    if r["kind"] == "cell" and r["date"] < "2026-11-12":
        r["cost_per_complexity"] = {"sum": 0, "n": 0}  # only 3 non-null before-days
_j_reg_sparse = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28", rsi_rows=_reg_sparse_rows)
ok = (_j_reg_sparse["verdict"] == "rejected"
      and _j_reg_sparse["components"]["cost_per_complexity"]["before_days"] < 5
      and _j_reg_sparse["components_skipped"] == ["cost_per_complexity"]
      and any("worktime_ratio" in r for r in _j_reg_sparse["reasons"]))
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi gate: early_regress rejects despite another component sparse before-days",
      _j_reg_sparse["verdict"], _j_reg_sparse["reasons"] if not ok else "")

# Optional metric first sourced mid-window (3 before-days): skipped, not pending forever.
_young_rows = rsi_gate_rows(after_lift=20.0, after_wt=0.7, after_cost=0.6)
for r in _young_rows:
    if r["kind"] == "cell" and r["date"] < "2026-11-12":
        r["worktime_ratio"] = {"sum": 0, "n": 0}
_j_young = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28", rsi_rows=_young_rows)
ok = (_j_young["verdict"] == "kept"
      and _j_young["components_skipped"] == ["worktime_ratio"]
      and _j_young["components"]["worktime_ratio"]["skip_reason"] == "sparse")
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi gate: sparsely sourced optional metric skipped -> kept",
      _j_young["verdict"], _j_young["reasons"] if not ok else "")

# Hard window preconditions still gate early_regress -> pending.
_j_hard_cards = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28",
                               min_cards=1000, rsi_rows=rsi_gate_rows(after_wt=2.0))
_j_hard_ver = mod.gate_judge(gate_rows(22000), "2026-11-15", "2026-11-28",
                             rsi_rows=rsi_gate_rows(before_versions=["v1"] * 7 + ["v2"] * 7,
                                                    after_version="v2", after_wt=2.0))
ok = (_j_hard_cards["verdict"] == "pending" and any("cards" in r for r in _j_hard_cards["reasons"])
      and _j_hard_ver["verdict"] == "pending" and any("scoring_version" in r for r in _j_hard_ver["reasons"]))
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi gate: hard window preconditions still return pending on regression",
      _j_hard_cards["verdict"], _j_hard_ver["verdict"] if not ok else "")

# gate --write records components_used and prediction on the history row.
with tempfile.TemporaryDirectory(dir=HERE) as _d:
    simd = os.path.join(_d, "sim")
    os.makedirs(os.path.join(simd, "attempts"))
    with open(os.path.join(simd, "attempts", "A-1-1.json"), "w") as fh:
        json.dump({"adopted_at": "2026-11-15T00:00:00Z", "component": "skill",
                   "problem_id": "P-1", "layer": "L4", "round": 1, "what": "w",
                   "predicted": {"metric": "harness_lift", "delta": 8.0},
                   "provenance": {"model_quality_bucket": "mid"}}, fh)
    md = os.path.join(_d, "metrics")
    os.makedirs(os.path.join(md, "rsi"))
    by_day = {}
    for r in gate_rows(22000, 14):
        by_day.setdefault(r["date"], []).append(r)
    for day, rs in by_day.items():
        with open(os.path.join(md, f"{day}.jsonl"), "w") as fh:
            fh.write("".join(json.dumps(r) + "\n" for r in rs))
    rsi_by_day = {}
    for r in _rsi_win:
        rsi_by_day.setdefault(r["date"], []).append(r)
    for day, rs in rsi_by_day.items():
        with open(os.path.join(md, "rsi", f"{day}.jsonl"), "w") as fh:
            fh.write("".join(json.dumps(r) + "\n" for r in rs))

    class _G:
        pass

    _ga = _G()
    _ga.sim, _ga.metrics, _ga.attempt, _ga.write = simd, md, "A-1-1", True
    _ga.start, _ga.end, _ga.decided_by = None, "2026-11-28", "test"
    _ga.rsi, _ga.no_history, _ga.plane = None, False, None
    _buf, _errb = io.StringIO(), io.StringIO()
    with redirect_stdout(_buf), redirect_stderr(_errb):
        mod.gate(_ga)
    _verdict = json.load(open(os.path.join(simd, "attempts", "A-1-1.verdict.json")))
    _hist = mod.history_rows(os.path.join(simd, "history.jsonl"))
    ok = ("harness_lift" in _verdict.get("components_used", [])
          and _verdict.get("rsi", {}).get("before_file_days") == 14
          and _hist and _hist[-1].get("prediction", {}).get("predicted_lift") == 8.0
          and _hist[-1].get("prediction", {}).get("model_quality_bucket") == "mid"
          and _hist[-1].get("prediction", {}).get("observed_lift") is not None
          and all(k in _hist[-1] for k in mod.HISTORY_FIELDS))
fail += not ok
print(("ok  " if ok else "FAIL"), "rsi gate: --write records components_used + prediction",
      _verdict.get("components_used"), _hist[-1].get("prediction") if not ok else "")

# Ledger: optional additive prediction object; 15 locked fields stay.
with tempfile.TemporaryDirectory(dir=HERE) as _d:
    _p = os.path.join(_d, "history.jsonl")
    _row = mod.history_append(_p, {"id": "H-1", "prediction": {
        "predicted_lift": 3.0, "predicted_cost_delta": -0.2,
        "model_quality_bucket": "mid", "observed_lift": 2.5, "extra": 1}})
    _plain = mod.history_append(_p, {"id": "H-2"})
    ok = (_row["prediction"] == {"predicted_lift": 3.0, "predicted_cost_delta": -0.2,
                                 "model_quality_bucket": "mid", "observed_lift": 2.5}
          and all(k in _row for k in mod.HISTORY_FIELDS)
          and set(_row) - set(mod.HISTORY_FIELDS) == {"type", "prediction"}
          and "prediction" not in _plain)
fail += not ok
print(("ok  " if ok else "FAIL"), "ledger: history append additive prediction",
      _row if not ok else "")

# prune_set: candidates only at 0 uses, >= 20 attached runs, per role, 7-14 days.
with tempfile.TemporaryDirectory(dir=HERE) as _d:
    _rd = os.path.join(_d, "rsi")
    os.makedirs(_rd)
    for i, day in enumerate(days(14, "2026-12-01")):
        rows = [
            {"kind": "skill", "date": day, "agent_role": "engineer", "name": "unused-skill",
             "injected_runs": 2, "loaded_runs": 0},
            {"kind": "skill", "date": day, "agent_role": "engineer", "name": "used-skill",
             "injected_runs": 2, "loaded_runs": 1 if i == 0 else 0},
            {"kind": "skill", "date": day, "agent_role": "architect", "name": "unused-skill",
             "injected_runs": 1, "loaded_runs": 0},
            {"kind": "mcp", "date": day, "agent_role": "engineer", "name": "unused-mcp",
             "attached_runs": 2, "used_runs": 0},
            {"kind": "mcp", "date": day, "agent_role": "engineer", "name": "used-mcp",
             "attached_runs": 2, "used_runs": 1 if i == 0 else 0},
        ]
        if i == 0:
            rows.append({"kind": "skill", "date": day, "agent_role": "engineer",
                         "name": "rare-skill", "injected_runs": 5, "loaded_runs": 0})
        with open(os.path.join(_rd, f"{day}.jsonl"), "w") as fh:
            fh.write("".join(json.dumps(r) + "\n" for r in rows))
    _ps = mod.prune_set(_rd)
    _names = sorted((c["kind"], c["agent_role"], c["name"]) for c in _ps.get("candidates", []))
    ok = (_ps["status"] == "ok" and _ps["window_days"] == 14
          and _names == [("mcp", "engineer", "unused-mcp"), ("skill", "engineer", "unused-skill")])
    fail += not ok
    print(("ok  " if ok else "FAIL"), "prune_set: 0-use candidates per role over 14 days",
          _ps if not ok else "")
    _rare = os.path.join(_d, "six")
    os.makedirs(_rare)
    for day in days(6, "2026-12-01"):
        with open(os.path.join(_rare, f"{day}.jsonl"), "w") as fh:
            fh.write(json.dumps({"kind": "skill", "date": day, "agent_role": "engineer",
                                 "name": "x", "injected_runs": 10, "loaded_runs": 0}) + "\n")
    ok = mod.prune_set(_rare)["status"] == "insufficient-days" and mod.prune_set(None)["status"] == "unavailable"
    fail += not ok
    print(("ok  " if ok else "FAIL"), "prune_set: <7 days or no dir -> not guessed")

# scorecard: one summary call + sim/ funnel into the Curator digest block.
_SUMMARY = {"since": "2026-12-30T00:00:00Z", "until": "2026-12-31T00:00:00Z",
            "total_runs": 40, "agent_runs": 36, "infra_failures": 4,
            "avg_raw_score": 71.2, "avg_model_adj": 72.1, "avg_adjusted_score": 71.8,
            "l0_infra_fail_rate": 0.1, "l0_agent_fail_rate": 0.08,
            "digest_bypass_rate": 0.2, "active_wip_by_role": {"engineer": 2},
            "violations": {"role_drift": {"count": 1, "checked": 5},
                           "unnecessary_handoff": {"count": 0, "checked": 3}},
            "violations_unsourced": [{"tag": "unverified_claim", "reason": "no server source"}],
            "bottom_runs": [{"task_id": "t1", "issue_id": "i1", "harness_lift": -3},
                            {"task_id": "t2", "issue_id": "i2", "harness_lift": -1},
                            {"task_id": "t3", "issue_id": "i3", "harness_lift": 0}]}


def _mk_sim_dir(root):
    simd = os.path.join(root, "sim")
    os.makedirs(os.path.join(simd, "problems"), exist_ok=True)
    os.makedirs(os.path.join(simd, "attempts"), exist_ok=True)
    with open(os.path.join(simd, "problems", "P-1.json"), "w") as fh:
        json.dump({"id": "P-1", "name": "p", "status": "open", "opened_round": 1,
                   "attempt_ids": []}, fh)
    return simd


with tempfile.TemporaryDirectory(dir=HERE) as _d:
    simd = _mk_sim_dir(_d)
    # git repo for ancestry: c1 -> c2 (current); c3 on a side branch is not in c2.
    sp.run(["git", "init", "-q", _d], check=True)
    sp.run(["git", "-C", _d, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty",
            "-m", "c1"], check=True)
    _c1 = sp.run(["git", "-C", _d, "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
    _br = sp.run(["git", "-C", _d, "symbolic-ref", "--short", "HEAD"], capture_output=True, text=True,
                 check=True).stdout.strip()
    sp.run(["git", "-C", _d, "checkout", "-q", "-b", "side"], check=True)
    sp.run(["git", "-C", _d, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty",
            "-m", "c3"], check=True)
    _c3 = sp.run(["git", "-C", _d, "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
    sp.run(["git", "-C", _d, "checkout", "-q", _br], check=True)
    sp.run(["git", "-C", _d, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty",
            "-m", "c2"], check=True)
    _c2 = sp.run(["git", "-C", _d, "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
    for aid, hc, verdict in (("A-1-1", None, None), ("A-2-1", _c1, "kept"), ("A-3-1", _c3, "kept")):
        with open(os.path.join(simd, "attempts", f"{aid}.json"), "w") as fh:
            json.dump({"id": aid, "round": 1, "problem_id": "P-1", "component": "skill",
                       "layer": "L4", "harness_commit": hc}, fh)
        if verdict:
            with open(os.path.join(simd, "attempts", f"{aid}.verdict.json"), "w") as fh:
                json.dump({"verdict": verdict, "decided_at": "2026-12-30T01:00:00+00:00"}, fh)
    _funnel = mod.sim_funnel(simd, current_harness=_c2, repo=_d)
    ok = (_funnel["status"] == "ok" and _funnel["proposals_open"] == 1
          and _funnel["approved_unapplied_drift"] == 1
          and _funnel["approved_unapplied_drift_ids"] == ["A-3-1"]
          and _funnel["problems_open"] == 1)
    fail += not ok
    print(("ok  " if ok else "FAIL"), "scorecard: sim funnel proposals_open + approved drift",
          _funnel if not ok else "")

    _calls = []

    def _sc_cli(args, allow_fail=False):
        _calls.append(list(args))
        if "rsi-rollup" in args:
            return _SUMMARY, ""
        return [], ""

    _orig_cli = mod.cli
    mod.cli = _sc_cli
    _md_dir = os.path.join(_d, "metrics")
    os.makedirs(_md_dir, exist_ok=True)
    os.makedirs(os.path.join(_md_dir, "rsi"), exist_ok=True)
    for _day in days(14, "2026-12-18"):
        with open(os.path.join(_md_dir, "rsi", f"{_day}.jsonl"), "w") as fh:
            fh.write(json.dumps({"kind": "skill", "date": _day, "agent_role": "engineer",
                                 "name": "dead-skill", "injected_runs": 2,
                                 "loaded_runs": 0}) + "\n")
    with open(os.path.join(_md_dir, "2026-12-31.jsonl"), "w") as fh:
        fh.write(json.dumps({"date": "2026-12-31", "agent": mod.WORKSPACE_ROW,
                             "harness_commit": _c2}) + "\n")

    class _SC:
        pass

    _a = _SC()
    _a.hours, _a.metrics, _a.sim, _a.repo, _a.sim_dir = 24, _md_dir, simd, _d, "sim"
    _a.unverified_claim_sampled, _a.markdown = None, False
    _buf = io.StringIO()
    with redirect_stdout(_buf):
        mod.scorecard(_a)
    _block = json.loads(_buf.getvalue())
    _rsi_calls = [c for c in _calls if "rsi-rollup" in c]
    ok = (len(_rsi_calls) == 1 and _rsi_calls[0][_rsi_calls[0].index("--view") + 1] == "summary"
          and _block["status"] == "ok" and _block["digest"]["mean_raw_score"] == 71.2
          and _block["digest"]["mean_model_adj"] == 72.1
          and _block["funnel"]["proposals_open"] == 1
          and _block["funnel"]["approved_unapplied_drift"] == 1
          and _block["funnel"]["digest_bypass_rate"] == 0.2
          and len(_block["digest"]["bottom_runs"]) == 3
          and _block["prune_set"]["status"] == "ok"
          and [c["name"] for c in _block["prune_set"]["candidates"]] == ["dead-skill"]
          and _block["digest"]["prune_set"] == _block["prune_set"]
          and _block["unverified_claim"]["sampled"] == "sampled n/3"
          and "count" not in _block["unverified_claim"]
          and "rate" not in _block["unverified_claim"])
    fail += not ok
    print(("ok  " if ok else "FAIL"), "scorecard: summary + sim funnel in one call",
          _block if not ok else "")

    _a.markdown = True
    _buf = io.StringIO()
    with redirect_stdout(_buf):
        mod.scorecard(_a)
    _md = _buf.getvalue()
    ok = ("proposals_open: 1" in _md and "unverified_claim: sampled n/3 (never a rate)" in _md
          and "prune_set candidates:" in _md and "dead-skill" in _md)
    fail += not ok
    print(("ok  " if ok else "FAIL"),
          "scorecard: markdown digest renders funnel + prune_set + sampled claim",
          _md if not ok else "")

    # prune_set comes from the summary when the payload carries it.
    _SUMMARY_PS = dict(_SUMMARY, prune_set=[{
        "kind": "mcp", "agent_role": "engineer", "name": "from-summary",
        "attached_runs": 30, "used_runs": 0}])
    mod.cli = lambda args, allow_fail=False: (_SUMMARY_PS, "") if "rsi-rollup" in args else ([], "")
    _a.markdown = False
    _a.metrics = os.path.join(_d, "no-metrics-dir")
    _buf = io.StringIO()
    with redirect_stdout(_buf):
        mod.scorecard(_a)
    _ps_block = json.loads(_buf.getvalue())
    mod.cli = _orig_cli
    _a.metrics = _md_dir
    ok = (_ps_block["prune_set"]["status"] == "ok"
          and _ps_block["prune_set"].get("source") == "summary"
          and [c["name"] for c in _ps_block["prune_set"]["candidates"]] == ["from-summary"])
    fail += not ok
    print(("ok  " if ok else "FAIL"), "scorecard: prune_set taken from summary when present",
          _ps_block.get("prune_set") if not ok else "")

    # unavailable endpoint: status unavailable, funnel still from sim, no zeros.
    mod.cli = lambda args, allow_fail=False: (None, "mmx_run_scoring off")
    _a.markdown = False
    _buf = io.StringIO()
    with redirect_stdout(_buf):
        mod.scorecard(_a)
    _ub = json.loads(_buf.getvalue())
    mod.cli = _orig_cli
    ok = (_ub["status"] == "unavailable" and "mmx_run_scoring" in _ub["reason"]
          and _ub["rsi"]["status"] == "unavailable"
          and _ub["funnel"]["proposals_open"] == 1
          and _ub["funnel"]["digest_bypass_rate"] is None
          and _ub["funnel"]["l0_infra_fail_rate"] is None)
    fail += not ok
    print(("ok  " if ok else "FAIL"), "scorecard: unavailable endpoint reports unavailable",
          _ub if not ok else "")

# signals: one view=summary call; adds violation counts, prune_set and bottom-3 runs.
with tempfile.TemporaryDirectory(dir=HERE) as _d:
    _mdir = os.path.join(_d, "metrics")
    _rd = os.path.join(_mdir, "rsi")
    os.makedirs(_rd)
    for day in days(14, "2026-12-01"):
        with open(os.path.join(_rd, f"{day}.jsonl"), "w") as fh:
            fh.write(json.dumps({"kind": "skill", "date": day, "agent_role": "engineer",
                                 "name": "dead-skill", "injected_runs": 2, "loaded_runs": 0}) + "\n")
    _calls = []

    def _sig_cli(args, allow_fail=False):
        _calls.append(list(args))
        if "rsi-rollup" in args:
            return _SUMMARY, ""
        if args[:2] == ["issue", "list"]:
            return {"issues": [], "has_more": False}, ""
        if args[:2] == ["agent", "list"]:
            return [], ""
        if args[:2] == ["workspace", "get"]:
            return {}, ""
        if args[:2] == ["autopilot", "list"]:
            return [], ""
        return [], ""

    _orig_cli = mod.cli
    _orig_moct = mod.moct_records
    mod.cli = _sig_cli
    mod.moct_records = lambda *a, **k: []

    class _SIG:
        pass

    _sa = _SIG()
    _sa.hours, _sa.exclude_title, _sa.markdown, _sa.metrics = 24, "MMX curator", False, _mdir
    _buf = io.StringIO()
    with redirect_stdout(_buf):
        mod.signals(_sa)
    mod.cli = _orig_cli
    mod.moct_records = _orig_moct
    _out = json.loads(_buf.getvalue())
    _rsi_calls = [c for c in _calls if "rsi-rollup" in c]
    ok = (len(_rsi_calls) == 1 and _rsi_calls[0][_rsi_calls[0].index("--view") + 1] == "summary"
          and _out["rsi"]["status"] == "ok"
          and _out["violations"]["role_drift"] == {"count": 1, "checked": 5}
          and [b["task_id"] for b in _out["bottom_runs"]] == ["t1", "t2", "t3"]
          and _out["prune_set"]["status"] == "ok"
          and [c["name"] for c in _out["prune_set"]["candidates"]] == ["dead-skill"])
    fail += not ok
    print(("ok  " if ok else "FAIL"), "signals: one summary call adds violations, prune_set, bottom-3",
          _out.get("rsi"), _out.get("prune_set") if not ok else "")

    # signals with the endpoint off reports rsi unavailable, never zeros.
    mod.cli = lambda args, allow_fail=False: (({"issues": [], "has_more": False}, "")
                                              if args[:2] == ["issue", "list"]
                                              else (None, "404 off") if "rsi-rollup" in args
                                              else ([], ""))
    mod.moct_records = lambda *a, **k: []
    _buf = io.StringIO()
    with redirect_stdout(_buf):
        mod.signals(_sa)
    mod.cli = _orig_cli
    mod.moct_records = _orig_moct
    _off = json.loads(_buf.getvalue())
    ok = (_off["rsi"]["status"] == "unavailable" and "off" in _off["rsi"]["reason"]
          and _off["violations"] is None and _off["bottom_runs"] is None)
    fail += not ok
    print(("ok  " if ok else "FAIL"), "signals: rsi unavailable reports the reason",
          _off.get("rsi") if not ok else "")

# --- M-1369: block-mean bands, finite zero-variance z, strict nulls, stratification, isolation ---
import math
import statistics

# gate_z: zero-variance baselines are finite (never ±inf), tiny shifts hit the
# dead zone, real shifts score finitely with a cap; zero variance never blocks the gate.
_z_same = mod.gate_z([5.0, 5.0, 5.0], 5.0)
_z_tiny = mod.gate_z([5.0, 5.0, 5.0], 5.05)
_z_up = mod.gate_z([5.0, 5.0, 5.0], 7.0)
_z_dn = mod.gate_z([5.0, 5.0, 5.0], 3.0)
_z_cap = mod.gate_z([0.0, 0.0, 0.0], 1e12)
ok = (_z_same == 0.0 and _z_tiny == 0.0
      and _z_up is not None and math.isfinite(_z_up) and _z_up > 0
      and _z_dn is not None and math.isfinite(_z_dn) and _z_dn < 0
      and _z_cap is not None and math.isfinite(_z_cap)
      and mod.GATE_Z_CAP == 3.0 and _z_cap == 3.0
      and mod.gate_z([5.0, 5.0, 5.0], float("inf")) is None)
fail += not ok
print(("ok  " if ok else "FAIL"), "gate_z: zero-variance finite dead zone + capped signal",
      _z_same, _z_tiny, _z_up, _z_dn, _z_cap if not ok else "")


def _flat_rows(after_tok):
    out = []
    for d in days(14, "2026-11-01"):
        out += [grow(d, "C", 3, 1, 30000, 2, 4.0), grow(d, "K", 3, 1, 30000, 2, 4.0)]
    for d in days(14, "2026-11-15"):
        out += [grow(d, "C", 3, 1, after_tok, 2, 4.0),
                grow(d, "K", 3, 1, after_tok, 2, 4.0)]
    return add_workspace_rows(out)


_j_flat = mod.gate_judge(_flat_rows(30000), "2026-11-15", "2026-11-28")
_flat_zs = [c.get("z") for c in _j_flat["components"].values()]
ok = (_j_flat["verdict"] in ("inconclusive", "kept")
      and all(z is None or math.isfinite(z) for z in _flat_zs)
      and all(math.isfinite(c["gain"]) for c in _j_flat["components"].values()
              if c.get("gain") is not None))
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: zero-variance baseline never deadlocks pending",
      _j_flat["verdict"], _j_flat.get("reasons") if not ok else "")

_j_flat_win = mod.gate_judge(_flat_rows(10000), "2026-11-15", "2026-11-28")
_flat_z = _j_flat_win["components"]["tokens_per_card"]["z"]
_flat_comp = _j_flat_win["composite_gain"]
ok = (_j_flat_win["verdict"] == "kept"
      and _flat_z is not None and math.isfinite(_flat_z)
      and abs(_flat_z) <= mod.GATE_Z_CAP <= 3.0
      and _flat_comp is not None and math.isfinite(_flat_comp)
      and abs(_flat_comp) <= mod.GATE_Z_CAP)
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: real shift on zero-variance baseline is kept",
      _j_flat_win["verdict"], _j_flat_win.get("reasons") if not ok else "")

# gate_bootstrap_band: contiguous k-day block means give narrower bands as k grows,
# and under a synthetic iid null the two-sided false-positive rate stays near 5%.
_seq = [0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 1, 0, 5]
_bands = [mod.gate_bootstrap_band(_seq, k=k) for k in range(1, 15)]
ok = (all(b is not None and math.isfinite(b) for b in _bands)
      and all(_bands[i] >= _bands[i + 1] - 1e-12 for i in range(13))
      and _bands[0] > _bands[-1]
      and mod.gate_bootstrap_band([2, 2, 2, 2], k=3) == 0.0)
fail += not ok
print(("ok  " if ok else "FAIL"), "gate_bootstrap_band: block bands narrow k=1..14",
      [round(b, 3) for b in _bands] if not ok else "")

_null_rng = random.Random(2027)
_null_trials = 1000
_null_fps = {}
for _k in (1, 7, 14):
    _hit = 0
    for _ in range(_null_trials):
        _before = [_null_rng.gauss(0.0, 1.0) for _ in range(14)]
        _after = [_null_rng.gauss(0.0, 1.0) for _ in range(_k)]
        _b = mod.gate_bootstrap_band(_before, k=_k)
        _z = mod.gate_z(_before, statistics.fmean(_after))
        if _b is not None and _z is not None and abs(_z) > _b:
            _hit += 1
    _null_fps[_k] = _hit / _null_trials
_avg_fp = sum(_null_fps.values()) / len(_null_fps)
ok = (all(0.02 <= v <= 0.09 for v in _null_fps.values())
      and 0.03 <= _avg_fp <= 0.07)
fail += not ok
print(("ok  " if ok else "FAIL"), "gate_bootstrap_band: synthetic null FP near 5%",
      {k: round(v, 3) for k, v in _null_fps.items()}, round(_avg_fp, 3) if not ok else "")

# Paired composite band: perfectly correlated components recover the component
# band; the paired resample keeps their correlation instead of shrinking like independent draws.
_pair_xs = [1.0, 2.0, 1.0, 3.0, 2.0, 4.0, 1.0, 2.0, 3.0, 1.0, 2.0, 4.0, 3.0, 2.0]
_paired_same = mod.gate_paired_band([(_pair_xs, "lower", 2.0), (_pair_xs, "lower", 2.0)],
                                    k=7, iters=600, seed=7)
_pair_y = [1.0, 4.0, 2.0, 3.0, 1.0, 2.0, 4.0, 1.0, 3.0, 2.0, 1.0, 4.0, 2.0, 3.0]
_paired_ind = mod.gate_paired_band([(_pair_xs, "lower", 2.0), (_pair_y, "lower", 2.0)],
                                   k=7, iters=600, seed=7)
_pair_dates = [f"2026-11-{i:02d}" for i in range(1, 15)]
_paired_dated = mod.gate_paired_band(
    [(_pair_dates, _pair_xs, "lower", 2.0), (_pair_dates, _pair_xs, "lower", 2.0)],
    k=7, iters=600, seed=7)
_paired_gap = mod.gate_paired_band(
    [(_pair_dates, _pair_xs, "lower", 2.0),
     (_pair_dates[1:], _pair_xs[1:], "lower", 2.0)],
    k=1, iters=600, seed=7)
ok = (abs(_paired_same - 2.0) < 1e-9 and _paired_ind is not None
      and _paired_ind < _paired_same - 0.1
      and abs(_paired_dated - 2.0) < 1e-9
      and abs(_paired_gap - 2.0) < 1e-9)  # positional pairing gives 1.41 here
fail += not ok
print(("ok  " if ok else "FAIL"), "gate_paired_band: paired resamples preserve correlation, date-aligned across gaps",
      _paired_same, _paired_ind, _paired_dated, _paired_gap if not ok else "")

# Sparse components sharing fewer than 3 dates must still yield a band; None would
# leave the attempt pending forever, since the before window never grows.
_sp_days = [f"2026-12-{i:02d}" for i in range(1, 11)]
_sparse = mod.gate_paired_band(
    [(_sp_days[:6], [1, 3, 2, 5, 4, 6], "lower", 1.0),
     (_sp_days[4:], [2, 1, 4, 3, 6, 5], "lower", 1.0)], k=14)
ok = _sparse is not None and 0 < _sparse <= 1.5
fail += not ok
print(("ok  " if ok else "FAIL"), "gate_paired_band: sparse dates still produce a band", _sparse)

# Strict nulls: usage_tokens returns None on CLI/API failure; snapshot_day stores
# None for token + all flow collectors; pooled excludes explicit None rows and
# still treats absent legacy keys as zero.
_orig_cli = mod.cli
mod.cli = lambda args, allow_fail=False: (None, "cli outage")
_ut = mod.usage_tokens("i1")
_sched_out = mod._live_scheduler_errors()
mod.cli = _orig_cli
ok = (all(_ut.get(k) is None for k in mod.USAGE_TOKEN_KEYS)
      and isinstance(_sched_out, dict) and "count" not in _sched_out
      and "unavailable" in _sched_out)
fail += not ok
print(("ok  " if ok else "FAIL"), "strict nulls: usage_tokens/scheduler CLI failure -> None/unavailable",
      _ut, _sched_out if not ok else "")

# M-86 baseline metadata is free text: an unparseable value means baseline=None,
# not unavailable (only a failed CLI call is unavailable).
_had_mod_open = hasattr(mod, "open")
_orig_mod_open = getattr(mod, "open", None)
try:
    mod.cli = lambda args, allow_fail=False: (
        {"metadata": {"orch_baseline": "free-text scheduler notes, not JSON"}}, "")
    mod.open = lambda path, *a, **k: io.StringIO(
        json.dumps({"escalation_target": "3e67fb09-e6c5-49c3-9e63-14c3b2f14a32"}))
    _sched_text = mod._live_scheduler_errors()
finally:
    mod.cli = _orig_cli
    if _had_mod_open:
        mod.open = _orig_mod_open
    else:
        delattr(mod, "open")
ok = (isinstance(_sched_text, dict) and _sched_text.get("count") == 0
      and "unavailable" not in _sched_text)
fail += not ok
print(("ok  " if ok else "FAIL"), "strict nulls: free-text orch_baseline stays readable (baseline=None)",
      _sched_text if not ok else "")

_pool_rows = [
    {"agent": "C", "date": "d1", "cards_in_review": 10, "corrected_cards": 2},
    {"agent": "C", "date": "d2", "cards_in_review": 10, "corrected_cards": None},
    {"agent": "C", "date": "d3", "cards_in_review": None, "corrected_cards": 5},
    {"agent": "C", "date": "d4", "cards_in_review": 10},  # legacy: missing corrected -> 0
]
_p = mod.pooled(_pool_rows, "correction_rate")
_p_all_none = mod.pooled([{"agent": "C", "cards_in_review": None, "corrected_cards": 2}],
                         "correction_rate")
_p_legacy = mod.pooled([{"agent": "C", "cards_in_review": 10}], "correction_rate")
# d1 2/10 + d4 legacy 0/10 = 2/20; d2/d3 are excluded (if None counted as 0 -> 2/30).
ok = (abs(_p - 2 / 20) < 1e-12 and abs(_p - 2 / 30) > 1e-6
      and _p_all_none is None and _p_legacy == 0.0
      and len(mod.metric_rows(_pool_rows, "correction_rate")) == 4)
fail += not ok
print(("ok  " if ok else "FAIL"), "strict nulls: pooled skips None rows, keeps legacy zeros",
      _p, _p_all_none, _p_legacy if not ok else "")


def _snap_cli_outage(args, allow_fail=False):
    return None, "cli outage"


_orig_all_runs = mod.all_runs
_orig_prs = mod.prs_opened
_orig_moct = mod.moct_records
_orig_sched = mod._live_scheduler_errors
try:
    mod.cli = _snap_cli_outage
    mod.all_runs = lambda since, until: ({}, [])
    mod.prs_opened = lambda day, slugs: {}
    mod.moct_records = lambda *a, **k: []
    mod._live_scheduler_errors = lambda: {"unavailable": "cli outage"}
    _out_rows = mod.snapshot_day("2026-12-10")
    _ws = [r for r in _out_rows if r.get("agent") == mod.WORKSPACE_ROW][0]
    _flow_keys = ("untriggered_handoffs", "stalled_cards", "stalled_card_hours",
                  "scheduler_errors", "paused_autopilots", "dangling_uuids")
    ok = all(_ws.get(k) is None for k in _flow_keys)
finally:
    mod.cli = _orig_cli
    mod.all_runs = _orig_all_runs
    mod.prs_opened = _orig_prs
    mod.moct_records = _orig_moct
    mod._live_scheduler_errors = _orig_sched
fail += not ok
print(("ok  " if ok else "FAIL"), "strict nulls: snapshot_day flow collectors record None on CLI failure",
      {k: _ws.get(k) for k in _flow_keys} if not ok else "")

# snapshot_day token failure on a card in review -> agent + workspace token totals None.
_snap_since, _snap_until = mod.day_bounds("2026-12-10")
_snap_mid = (_snap_since + timedelta(hours=1)).isoformat()


def _snap_cli_usage_fail(args, allow_fail=False):
    if args[:2] == ["issue", "list"]:
        if "--updated-since" in args:
            return {"issues": [{"id": "i1", "identifier": "M-1", "title": "t",
                                "status": "in_review", "updated_at": _snap_mid,
                                "assignee_type": "agent", "assignee_id": "a1"}],
                    "has_more": False}, ""
        return {"issues": [], "has_more": False}, ""
    if args[:3] == ["issue", "timeline", "i1"]:
        return [{"type": "activity", "action": "status_changed", "created_at": _snap_mid,
                 "actor_type": "agent", "actor_id": "a1",
                 "details": {"from": "in_progress", "to": "in_review"}}], ""
    if args[:3] == ["issue", "usage", "i1"]:
        return None, "usage outage"
    if args[:2] == ["question", "list"]:
        return {"questions": []}, ""
    return [], ""


try:
    mod.cli = _snap_cli_usage_fail
    mod.all_runs = lambda since, until: ({"a1": "Engineer"}, [])
    mod.prs_opened = lambda day, slugs: {}
    mod.moct_records = lambda *a, **k: []
    mod._live_scheduler_errors = lambda: {"count": 0}
    mod._live_paused_autopilots = lambda: []
    mod._live_texts_for_lint = lambda: {}
    mod._live_agents_map = lambda: {}
    _u_rows = mod.snapshot_day("2026-12-10")
    _a1 = [r for r in _u_rows if r.get("agent_id") == "a1"][0]
    _ws_u = [r for r in _u_rows if r.get("agent") == mod.WORKSPACE_ROW][0]
    ok = (_a1["cards_in_review"] == 1 and _a1["tokens_input"] is None
          and _ws_u["tokens_input"] is None and _a1.get("agent_role") == "engineer")
finally:
    mod.cli = _orig_cli
    mod.all_runs = _orig_all_runs
    mod.prs_opened = _orig_prs
    mod.moct_records = _orig_moct
    mod._live_scheduler_errors = _orig_sched
fail += not ok
print(("ok  " if ok else "FAIL"), "strict nulls: snapshot_day usage failure stores None, adds agent_role",
      _a1 if not ok else "")

# flow_liveness outage guard: before days with all-None collector readings are
# dropped, leaving too few measured days -> skipped as unmeasured instead of rejected.
_out_rows = gate_rows(22000)
for _r in _out_rows:
    if _r.get("agent") == mod.WORKSPACE_ROW:
        _r["stalled_card_hours"] = None
        _r["stalled_cards"] = None
_j_out = mod.gate_judge(_out_rows, "2026-11-15", "2026-11-28")
ok = ("flow_liveness" in _j_out["components_skipped"]
      and _j_out["components"]["flow_liveness"]["skipped"] is True
      and _j_out["components"]["flow_liveness"]["before_days"] == 0)
fail += not ok
print(("ok  " if ok else "FAIL"), "flow: all-None flow readings are ignored, not zero",
      _j_out.get("components_skipped"), _j_out["components"].get("flow_liveness") if not ok else "")

# Legacy components stratify by agent role when RSI data exists: a workload mix
# shift (all engineer after, same per-role rates) must not read as a win.
_rsi_both = rsi_gate_rows()
for _r in list(_rsi_both):
    if _r.get("kind") == "cell" and _r.get("agent_role") == "engineer":
        _arch = dict(_r)
        _arch["agent_role"] = "architect"
        _rsi_both.append(_arch)


def _strat_rows():
    out = []
    for _day in days(14, "2026-11-01"):
        _c = grow(_day, "Eng", 10, 3, 30000, 10, 4.0)
        _c["agent_role"] = "engineer"
        _a = grow(_day, "Arch", 10, 8, 30000, 10, 8.0)
        _a["agent_role"] = "architect"
        out += [_c, _a]
    for _day in days(14, "2026-11-15"):
        _c = grow(_day, "Eng", 10, 3, 30000, 10, 4.0)
        _c["agent_role"] = "engineer"
        out.append(_c)
    return add_workspace_rows(out)


_j_strat = mod.gate_judge(_strat_rows(), "2026-11-15", "2026-11-28", rsi_rows=_rsi_both)
_corr = _j_strat["components"]["owner_corrections_per_card"]
_rev = _j_strat["components"]["days_in_review"]
_naive_corr = (3 / 10 * 0.5 + 8 / 10 * 0.5)  # before pooled; after all engineers = 0.3
ok = (_j_strat["verdict"] == "kept"
      and _corr.get("stratified_by") == "agent_role" and _rev.get("stratified_by") == "agent_role"
      and abs(_corr["gain"]) < 1e-9 and abs(_rev["gain"]) < 1e-9
      and abs(_corr["before_mean"] - 0.55) < 1e-9
      and abs(_corr["after_mean"] - 0.55) < 1e-9
      and abs(_naive_corr - 0.55) < 1e-9)
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: legacy owner_corrections/days_in_review stratify by agent_role",
      _corr, _rev if not ok else "")

# And by complexity tier when rows carry tiers instead of role differences.
_tier_rows = []
for _day in days(14, "2026-11-01"):
    for _ag, _tier, _corr_n, _din in (("A", "C3", 3, 4.0), ("B", "C4", 8, 8.0)):
        _r = grow(_day, _ag, 10, _corr_n, 30000, 10, _din)
        _r["complexity_tier"] = _tier
        _tier_rows.append(_r)
for _day in days(14, "2026-11-15"):
    _r = grow(_day, "A", 10, 3, 30000, 10, 4.0)
    _r["complexity_tier"] = "C3"
    _tier_rows.append(_r)
_j_tier = mod.gate_judge(add_workspace_rows(_tier_rows), "2026-11-15", "2026-11-28",
                         rsi_rows=rsi_gate_rows())
_tc = _j_tier["components"]["owner_corrections_per_card"]
_td = _j_tier["components"]["days_in_review"]
ok = (_tc.get("stratified_by") == "complexity_tier"
      and _td.get("stratified_by") == "complexity_tier"
      and abs(_tc["gain"]) < 1e-9 and abs(_td["gain"]) < 1e-9)
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: legacy components stratify by complexity_tier",
      _tc.get("stratified_by"), _td.get("stratified_by") if not ok else "")

# Backward compatibility: without RSI rollups, legacy rows keep the raw pooled path.
_j_legacy = mod.gate_judge(_strat_rows(), "2026-11-15", "2026-11-28")
ok = (_j_legacy["components"]["owner_corrections_per_card"].get("stratified_by") is None
      and "harness_lift" not in _j_legacy["components_used"])
fail += not ok
print(("ok  " if ok else "FAIL"), "gate: no RSI rollups keeps legacy pooled path",
      _j_legacy["components"]["owner_corrections_per_card"].get("stratified_by") if not ok else "")

# Single-edit isolation: any second live (unjudged) attempt is rejected, even on
# another component or with a legacy canary_cohort attribute; once judged, the
# next round's attempt is accepted. Canary-scoped judging is out of scope.
with tempfile.TemporaryDirectory(dir=HERE) as _d:
    _sim = os.path.join(_d, "sim")
    os.makedirs(os.path.join(_sim, "problems"))
    os.makedirs(os.path.join(_sim, "attempts"))
    for _n in (1, 2, 3):
        with open(os.path.join(_sim, "problems", f"P-{_n}.json"), "w") as _fh:
            json.dump({"id": f"P-{_n}", "name": "p", "status": "open", "opened_round": 1,
                       "attempt_ids": []}, _fh)

    class _SA:
        pass

    def _mk_att(prob, comp):
        _a = _SA()
        _a.sim, _a.repo, _a.sim_dir = _sim, None, "sim"
        _a.problem, _a.round, _a.layer, _a.component = prob, 1, "L4", comp
        _a.what, _a.rationale = "w", "r"
        _a.predicted_metric, _a.predicted_delta = "owner_corrections_per_card", -0.1
        _a.harness_commit = None
        _a.agent = _a.executor = _a.model = _a.tier = None
        _a.card = "M-1369"
        _a.canary_cohort = "a1"  # dropped option: must be ignored, never stored
        mod.sim_attempt(_a)

    _mk_att("P-1", "mmx")
    _stored = json.load(open(os.path.join(_sim, "attempts", "A-1-1.json")))
    try:
        _mk_att("P-2", "skill")  # second live attempt rejected regardless of component/cohort
        _blocked = False
    except SystemExit:
        _blocked = True
    with open(os.path.join(_sim, "attempts", "A-1-1.verdict.json"), "w") as _fh:
        json.dump({"attempt_id": "A-1-1", "verdict": "kept"}, _fh)
    _mk_att("P-2", "skill")  # judged attempt no longer blocks the next round
    _live = [f for f in os.listdir(os.path.join(_sim, "attempts"))
             if f.startswith("A-1-") and not f.endswith(".verdict.json")]
    ok = (_blocked and len(_live) == 2 and "canary_cohort" not in _stored)
fail += not ok
print(("ok  " if ok else "FAIL"), "sim: second live attempt rejected (single edit per round)",
      _blocked, _live if not ok else "")


sys.exit(1 if fail else 0)
