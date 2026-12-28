/**
 * M-1231 guards on the DSH lane deploy wrapper.
 *
 * After the M-1220 lane move, lane z lives in the dsh-z Incus container on
 * server-01 and runs DSH 0.3.0-rc.5, while lane x lives on server-02 and is
 * manual/Owner-approved only. The wrapper must refuse:
 *   - any lane z product older than 0.3.0-rc.5 (integration is 0.2.2-rc.5),
 *   - a live lane z run outside the dsh-z container,
 *   - a live lane x run.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = path.join(REPO, "scripts", "deploy", "dsh-lane-deploy.sh");

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function run(args: string[], env: Record<string, string> = {}) {
  const workRoot = mkdtempSync(path.join(tmpdir(), "m1231-lane-"));
  dirs.push(workRoot);
  return spawnSync("bash", [SCRIPT, ...args], {
    cwd: REPO,
    encoding: "utf8",
    env: { ...process.env, WORK_ROOT: workRoot, ...env },
  });
}

describe("dsh-lane-deploy guards (M-1231)", () => {
  it("accepts lane z on DSH 0.3.0-rc.5 and names the server-01 target", () => {
    const res = run(["--lane", "z", "--ref", "integration", "--dsh-version", "0.3.0-rc.5", "--dry-run", "1"]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("lane target: lane=z host=server-01 container=dsh-z");
    expect(res.stdout).toContain("version guard OK: 0.3.0-rc.5 satisfies >=0.3.0-rc.5 <0.4.0");
  });

  it("refuses lane z on the old 0.2.2-rc.5 product", () => {
    const res = run(["--lane", "z", "--ref", "integration", "--dsh-version", "0.2.2-rc.5", "--dry-run", "1"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("0.2.2-rc.5 does not satisfy >=0.3.0-rc.5 <0.4.0");
  });

  it("refuses lane z below the rc.5 floor even inside 0.3.x", () => {
    const res = run(["--lane", "z", "--ref", "integration", "--dsh-version", "0.3.0-rc.4", "--dry-run", "1"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("0.3.0-rc.4 does not satisfy >=0.3.0-rc.5 <0.4.0");
  });

  it("refuses a live lane z deploy outside the dsh-z container", () => {
    const res = run(["--lane", "z", "--ref", "integration", "--dsh-version", "0.3.0-rc.5", "--dry-run", "0"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("lane z lives in the dsh-z Incus container on server-01");
  });

  it("refuses a live lane x deploy (manual/Owner-approved only)", () => {
    const res = run(["--lane", "x", "--ref", "integration", "--dry-run", "0"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("lane x (dsh-x on server-02) is manual/Owner-approved only");
  });
});
