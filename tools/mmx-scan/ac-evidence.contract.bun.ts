// M-885 Bun contract test: `mmx-scan ac-evidence --json` and the additive
// Obscura/A2UI/AC-evidence telemetry (snapshot keys, history signals,
// experience Signals). Offline: a fake `multica` CLI serves fixed fixtures.
//
// Run: bun test ./tools/mmx-scan/ac-evidence.contract.bun.ts
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCAN = resolve(import.meta.dir, "mmx-scan");

let tmp: string;
let fakeCli: string;

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "mmx885-"));
  fakeCli = join(tmp, "multica");
  writeFileSync(
    fakeCli,
    `#!/usr/bin/env python3
import json, os, sys
args = sys.argv[1:]
fx = json.load(open(os.environ["FAKE_FIXTURE"]))
if args[:2] == ["issue", "get"]:
    print(json.dumps(fx["issue"]))
elif args[:2] == ["issue", "comment"] and len(args) > 2 and args[2] == "list":
    print(json.dumps(fx["comments"]))
else:
    sys.exit("fake multica: unexpected " + " ".join(args))
`,
  );
  chmodSync(fakeCli, 0o755);
});

afterAll(() => {
  rmSync(tmp, { recursive: true, force: true });
});

function runScan(args: string[], fixture?: unknown) {
  const fixturePath = join(tmp, "fixture.json");
  if (fixture !== undefined) writeFileSync(fixturePath, JSON.stringify(fixture));
  return spawnSync("python3", ["-I", SCAN, ...args], {
    encoding: "utf8",
    env: {
      ...process.env,
      MULTICA_CLI_PATH: fakeCli,
      ...(fixture !== undefined ? { FAKE_FIXTURE: fixturePath } : {}),
    },
  });
}

const AC_DESCRIPTION =
  "## Acceptance Criteria\n" +
  "- [ ] **AC1 (schema):** validator rejects functionCall\n" +
  "- [x] **AC2 (tests):** vitest passes\n";

describe("mmx-scan ac-evidence", () => {
  test("accepts a 1:1 markdown evidence table", () => {
    const p = runScan(["ac-evidence", "--issue", "M-1", "--json"], {
      issue: { identifier: "M-1", description: AC_DESCRIPTION },
      comments: [
        {
          content:
            "| AC | Evidence |\n|---|---|\n" +
            "| AC1 | `bun test schema.test.ts` — 6 pass |\n" +
            "| AC-2 | `bun test surface.test.ts` — 4 pass |\n",
        },
      ],
    });
    expect(p.status).toBe(0);
    const out = JSON.parse(p.stdout);
    expect(out.ok).toBe(true);
    expect(out.acs).toEqual(["AC1", "AC2"]);
    expect(out.missing).toEqual([]);
    expect(out.evidence).toHaveLength(2);
  });

  test("fails on missing AC evidence", () => {
    const p = runScan(["ac-evidence", "--issue", "M-1", "--json"], {
      issue: { identifier: "M-1", description: AC_DESCRIPTION },
      comments: [{ content: "| AC | Evidence |\n|---|---|\n| AC1 | ok |\n" }],
    });
    expect(p.status).toBe(1);
    const out = JSON.parse(p.stdout);
    expect(out.ok).toBe(false);
    expect(out.missing).toEqual(["AC2"]);
  });

  test("skips a card with zero AC lines (exit 0)", () => {
    const p = runScan(["ac-evidence", "--issue", "M-0", "--json"], {
      issue: { identifier: "M-0", description: "no criteria here" },
      comments: [],
    });
    expect(p.status).toBe(0);
    const out = JSON.parse(p.stdout);
    expect(out.skipped).toBe(true);
    expect(out.ok).toBe(true);
  });

  test("accepts an A2UI AcEvidenceReport surface", () => {
    const payload = {
      version: "1.0",
      messages: [
        { createSurface: { surfaceId: "report" } },
        {
          updateComponents: {
            surfaceId: "report",
            components: [
              {
                id: "table",
                component: "AcEvidenceReport",
                items: [
                  { id: "AC1", status: "passed", command: "pytest", output: "ok" },
                  { id: "AC-2", status: "partial", artifact: "shots/light.png" },
                ],
              },
            ],
          },
        },
      ],
    };
    const p = runScan(["ac-evidence", "--issue", "M-1", "--json"], {
      issue: { identifier: "M-1", description: AC_DESCRIPTION },
      comments: [{ content: "```a2ui\n" + JSON.stringify(payload) + "\n```\n" }],
    });
    expect(p.status).toBe(0);
    const out = JSON.parse(p.stdout);
    expect(out.ok).toBe(true);
    expect(out.evidence.every((e: { kind: string }) => e.kind === "a2ui")).toBe(true);
  });

  test("fails on duplicate or empty evidence cells", () => {
    const dup = runScan(["ac-evidence", "--issue", "M-1", "--json"], {
      issue: { identifier: "M-1", description: AC_DESCRIPTION },
      comments: [
        {
          content: "| AC | Evidence |\n|---|---|\n| AC1 | ok |\n| AC1 | more |\n| AC2 | ok |\n",
        },
      ],
    });
    expect(dup.status).toBe(1);
    expect(JSON.parse(dup.stdout).duplicate).toEqual(["AC1"]);
    const empty = runScan(["ac-evidence", "--issue", "M-1", "--json"], {
      issue: { identifier: "M-1", description: AC_DESCRIPTION },
      comments: [{ content: "| AC | Evidence |\n|---|---|\n| AC1 | ok |\n| AC2 | - |\n" }],
    });
    expect(empty.status).toBe(1);
    expect(JSON.parse(empty.stdout).empty).toEqual(["AC2"]);
  });
});

describe("additive RSI telemetry contract", () => {
  test("snapshot COUNT_KEYS carries Obscura/A2UI/AC-evidence counts and scan counts them", () => {
    const script = `
import importlib.machinery, importlib.util, json
loader = importlib.machinery.SourceFileLoader("mmx_scan", ${JSON.stringify(SCAN)})
spec = importlib.util.spec_from_loader("mmx_scan", loader)
mod = importlib.util.module_from_spec(spec); loader.exec_module(mod)
mod.cli = lambda args, allow_fail=False: ([
  {"type": "tool_use", "tool": "mcp__obscura__navigate", "input": {"url": "http://x"}},
  {"type": "tool_use", "tool": "a2ui_render", "input": {"messages": []}},
  {"type": "text", "content": "\`\`\`a2ui\\n{\\"messages\\": []}\\n\`\`\`"},
], "")
r = mod.scan_messages("run")
keys = ("obscura", "a2ui_render", "a2ui_surface",
        "ac_evidence_cards", "ac_evidence_complete", "ac_evidence_gaps")
print(json.dumps({"run": {k: r[k] for k in keys[:3]},
                  "keys_present": all(k in mod.COUNT_KEYS for k in keys)}))
`;
    const p = spawnSync("python3", ["-I", "-c", script], { encoding: "utf8" });
    expect(p.status).toBe(0);
    const out = JSON.parse(p.stdout);
    expect(out.keys_present).toBe(true);
    expect(out.run).toEqual({ obscura: 1, a2ui_render: 1, a2ui_surface: 1 });
  });

  test("history append --signals keeps the 15 locked fields and adds signals", () => {
    const sim = join(tmp, "sim");
    mkdirSync(sim, { recursive: true });
    const withSignals = runScan([
      "history",
      "append",
      "--sim",
      sim,
      "--plane",
      "dsh",
      "--component",
      "dsh_guard",
      "--round",
      "1",
      "--signals",
      '{"obscura":2,"a2ui_surface":1}',
    ]);
    expect(withSignals.status).toBe(0);
    const without = runScan([
      "history",
      "append",
      "--sim",
      sim,
      "--plane",
      "dsh",
      "--component",
      "dsh_guard",
      "--round",
      "1",
    ]);
    expect(without.status).toBe(0);
    const rows = readFileSync(join(sim, "history.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    const locked = [
      "id",
      "ts",
      "plane",
      "round",
      "component",
      "layer",
      "hypothesis",
      "diff_stat",
      "harness_commit",
      "critic_verdict",
      "delta_S",
      "delta_C",
      "accepted",
      "outcome",
      "stall_flag",
    ];
    expect(locked.every((k) => k in rows[0])).toBe(true);
    expect(rows[0].signals).toEqual({ obscura: 2, a2ui_surface: 1 });
    expect("signals" in rows[1]).toBe(false);
  });

  test("experience add --signals writes a Signals section readable from the index", () => {
    const repo = join(tmp, "kd");
    mkdirSync(repo, { recursive: true });
    const add = runScan([
      "experience",
      "add",
      "--repo",
      repo,
      "--domain",
      "mmx-office",
      "--type",
      "win",
      "--cue",
      "cue",
      "--lesson",
      "lesson",
      "--evidence",
      "evidence",
      "--signals",
      '{"obscura":1,"ac_evidence_complete":1}',
    ]);
    expect(add.status).toBe(0);
    const md = readFileSync(
      join(repo, "experiences", "mmx-office", "entries", "E-1", "EXPERIENCE.md"),
      "utf8",
    );
    expect(md).toContain("## Signals");
    const list = runScan(["experience", "list", "--repo", repo, "--domain", "mmx-office"]);
    expect(list.status).toBe(0);
    const entries = JSON.parse(list.stdout)["mmx-office"];
    expect(entries[0].signals).toBe('{"obscura":1,"ac_evidence_complete":1}');
  });
});
