# claude-cost

M-658 P0a: a **read-only** measurement of Claude Code session cost per Multica
run, by agent and by trigger. It exists so the P0b TTL change has a reproducible
before/after baseline; it contains no product code and changes no issue, board
state, memory, or transcript.

## Run

```sh
python3 -I tools/claude-cost/claude-cost                 # M-664 baseline window, markdown to stdout
python3 -I tools/claude-cost/claude-cost --until now     # measure through now (post-P0b)
python3 -I tools/claude-cost/claude-cost --json          # machine-readable report
python3 -I tools/claude-cost/claude-cost --out-dir ./report   # writes claude-cost.{md,json}
python3 -I tools/claude-cost/claude-cost.test.py         # seeded checks (no host data)
```

`python3 -I` mirrors the other tools in this repo and keeps PYTHONPATH out of
the run. Nothing is written unless `--out-dir` is given; even then only inside
the directory you name.

## Flags

| Flag | Default | Meaning |
| --- | --- | --- |
| `--since RFC3339` | `2026-11-15T00:00:00Z` | cohort start; a session enters only if its first request is at/after this |
| `--until RFC3339` / `now` | `2026-11-29T15:00:00Z` | requests at/after this are dropped |
| `--projects GLOB` | `~/.claude/projects/*multica-workspaces-moct*/*.jsonl` | transcript files to read |
| `--exclude SUBSTR` | none | drop paths containing this substring (repeatable, e.g. this run's workdir) |
| `--out-dir DIR` | none | write `claude-cost.md` and `claude-cost.json` there |
| `--json` / `--markdown` | markdown | stdout format |
| `--no-baseline-check` | off | omit the PASS/FAIL block (useful for other windows) |

Exit code 0 means a report was produced; the baseline check can still say FAIL.
Exit code 2 means bad arguments.

## What one row means

A **run** is one Multica task turn inside a session transcript: it begins at a
user prompt of the form `You are running as a ... Multica workspace.` and owns
every API request until the next such prompt. A resumed session can hold many
runs, so splitting on the trigger avoids charging a whole long-lived card to a
single row. `requests/run` is the mean API-request count of that row.

A **trigger** is read from the prompt text, first match wins: `comment`
(`[NEW COMMENT]`), `wakeup` (`[WAKEUP]`), `assignment` (per-turn issue brief),
`autopilot` (run-only autopilot), `chat`, `quick-create`, `coding-agent` (other
coding turns), `unknown` (requests before any recognised prompt).

An **agent** is the `**You are: <Name>** (ID: \`<uuid>\`)` line of the workspace
brief captured in `api-request-blob` records — not a guess from the workdir
path. Missing identity is reported as `<unknown>`.

`ctx peak` is the largest prompt context of the row:
`input + 5m write + 1h write + cache read` of one request (output tokens are
not part of the prompt). The five token counters are costed at API list price
(`$2 / $2.5 / $4 / $0.10 / $10` per MTok for Sonnet; Opus ×2, Haiku ×0.05), so
a read-heavy request is cheap even though reads dominate token count.

The **cohort rule** (session first request inside `--since`) is inherited from
the approved `replay.py`: it keeps the baseline cohort stable when the same
window is measured again after the TTL change. Sessions that began before the
window are excluded even if they have requests inside it. Synthetic requests
and unknown models are excluded and reported in `unknown_models`.

## M-664 baseline

Window `2026-11-15T00:00:00Z .. 2026-11-29T15:00:00Z`, transcripts on
ddv-server:

| Metric | Measured | Target (issue) | Tolerance |
| --- | ---: | ---: | ---: |
| Cost | $336.52 | $337.6 | ±3% |
| 1h cache write share | 71.8% | 71.9% | ±1 point |
| Cache read share | 16.7% | 16.7% | ±1 point |
| Output share | 11.3% | 11.3% | ±1 point |

336 sessions, 1,009 runs, 6,352 requests (run count rose after fixing run splitting; cost unchanged). `1h writes` are 71.8% of cost but
only ~10% of tokens; reads are 16.7% of cost and ~89% of tokens. This is why
P0b (5-minute TTL) targets writes, not reads.

## Known limits

- API list prices, not subscription weighting. Subscription/quota treatment of
  5m vs 1h writes is still unverified (M-658 plan, "Risks and unverified").
- The unit-price column in the cost table is the Sonnet price; Opus and Haiku
  requests in the same row are costed at their own rates. Per-field shares use
  actual mixed-model costs, not the listed unit price.
- Trigger and agent labels are prompt heuristics. If the daemon changes the
  brief format, `classify_trigger` / `AGENT_RE` need updating; the seeded test
  pins the current format.
- Requests are deduplicated by `requestId` per transcript, last assistant
  record wins (same rule as `replay.py`). A request split across two transcript
  files would be counted twice, which this cohort does not exhibit.
- Subagent transcripts (nested `*/subagents/*.jsonl`) and sidechain records
  (`isSidechain: true`) are excluded; in this window they account for 10
  requests and about $0.02. Only top-level session transcripts are measured.
