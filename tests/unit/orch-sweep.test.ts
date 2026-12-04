/**
 * M-588 B1b/B1d + M-650/M-652/M-657 + M-670 + M-676 + M-704 + M-705 + M-717 + M-720: the sweep ships a seeded, offline bash test (TAP-style, 123 cases).
 * CI's only test door is `pnpm test` (vitest), so this wrapper keeps that test
 * inside the existing gate without touching `.github/workflows/ci.yml`.
 */
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const TEST = fileURLToPath(
  new URL("../../tools/orch-sweep/orch-sweep.test.sh", import.meta.url),
);

describe("orch-sweep", () => {
  it("passes its seeded, offline checks", () => {
    const out = execFileSync("bash", [TEST], {
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(out).toContain("# passed=123 failed=0");
  }, 30_000);
});
