/**
 * M-268/M-328/M-391/M-392/M-588/M-650/M-652/M-657/M-670/M-676/M-704/
 * M-705/M-717/M-726 + M-927: the sweep ships a seeded, offline bash test
 * (TAP-style, 120 cases) and an M-927 Python regression suite (24 cases).
 * M-973: the M-393 incomplete-turn detector was removed (server-side
 * turn_end_router now owns unfinished-turn continuation).
 * CI's only test door is `pnpm test` (vitest), so this wrapper keeps both
 * inside the existing gate without touching `.github/workflows/ci.yml`.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const TEST = fileURLToPath(
  new URL("../../tools/orch-sweep/orch-sweep.test.sh", import.meta.url),
);
const TEST_M927 = fileURLToPath(
  new URL("../../tools/orch-sweep/test_orch_sweep_m927.py", import.meta.url),
);

describe("orch-sweep", () => {
  it("passes its seeded, offline checks", () => {
    const out = execFileSync("bash", [TEST], {
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(out).toContain("# passed=120 failed=0");
  }, 30_000);

  it("passes its M-927 regression checks", () => {
    const out = execFileSync("python3", [TEST_M927], {
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(out).toContain("# passed=24 failed=0");
  }, 30_000);
});
