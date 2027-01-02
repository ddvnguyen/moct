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
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
    const res = run([
      "--lane",
      "z",
      "--ref",
      "integration",
      "--dsh-version",
      "0.3.0-rc.5",
      "--dry-run",
      "1",
    ]);
    expect(res.status).toBe(0);
    expect(res.stdout).toContain("lane target: lane=z host=server-01 container=dsh-z");
    expect(res.stdout).toContain("version guard OK: 0.3.0-rc.5 satisfies >=0.3.0-rc.5 <0.4.0");
  });

  it("refuses lane z on the old 0.2.2-rc.5 product", () => {
    const res = run([
      "--lane",
      "z",
      "--ref",
      "integration",
      "--dsh-version",
      "0.2.2-rc.5",
      "--dry-run",
      "1",
    ]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("0.2.2-rc.5 does not satisfy >=0.3.0-rc.5 <0.4.0");
  });

  it("refuses lane z below the rc.5 floor even inside 0.3.x", () => {
    const res = run([
      "--lane",
      "z",
      "--ref",
      "integration",
      "--dsh-version",
      "0.3.0-rc.4",
      "--dry-run",
      "1",
    ]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("0.3.0-rc.4 does not satisfy >=0.3.0-rc.5 <0.4.0");
  });

  it("refuses a live lane z deploy outside the dsh-z container", () => {
    const res = run([
      "--lane",
      "z",
      "--ref",
      "integration",
      "--dsh-version",
      "0.3.0-rc.5",
      "--dry-run",
      "0",
    ]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("lane z lives in the dsh-z Incus container on server-01");
  });

  it("refuses a live lane x deploy (manual/Owner-approved only)", () => {
    const res = run(["--lane", "x", "--ref", "integration", "--dry-run", "0"]);
    expect(res.status).toBe(1);
    expect(res.stderr).toContain("lane x (dsh-x on server-02) is manual/Owner-approved only");
  });

  it("still finds the version guard after the clone when started by a relative path", () => {
    const fixture = mkdtempSync(path.join(tmpdir(), "m1231-rel-"));
    dirs.push(fixture);
    const write = (rel: string, body: string) => {
      const file = path.join(fixture, rel);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, body);
      chmodSync(file, 0o755);
    };
    write(
      "deploy/train-repos.json",
      JSON.stringify({ repos: { dsh: { lanes: "l" }, plugins: { integration: "p" } } }),
    );
    write("scripts/deploy/dsh-replay-lanes.sh", "echo abc\n");
    mkdirSync(path.join(fixture, "work"));
    write("bin/hostname", "#!/bin/sh\necho dsh-z\n");
    write("bin/pnpm", "#!/bin/sh\necho reached-build\nexit 9\n");
    write(
      "bin/git",
      [
        "#!/bin/sh",
        'case "$1" in',
        '  ls-remote) echo "abc ref" ;;',
        '  clone) for d; do :; done; mkdir -p "$d"; echo \'{"version":"0.3.0-rc.5"}\' > "$d/package.json" ;;',
        "esac",
        "",
      ].join("\n"),
    );
    const res = spawnSync(
      "bash",
      [
        "scripts/deploy/dsh-lane-deploy.sh",
        "--lane",
        "z",
        "--ref",
        "integration",
        "--dsh-version",
        "0.3.0-rc.5",
        "--dry-run",
        "0",
      ],
      {
        cwd: REPO,
        encoding: "utf8",
        env: {
          ...process.env,
          WORK_ROOT: path.join(fixture, "work"),
          MOCT_ROOT: fixture,
          PATH: [path.join(fixture, "bin"), process.env.PATH].join(path.delimiter),
        },
      },
    );
    expect(res.stderr).not.toContain("dsh-version-guard.py");
    expect(res.stdout).toContain("reached-build");
  });

  it("exports LANE so the customizations deploy receives the parsed lane (M-1307)", () => {
    const fixture = mkdtempSync(path.join(tmpdir(), "m1307-lane-"));
    dirs.push(fixture);
    const write = (rel: string, body: string) => {
      const file = path.join(fixture, rel);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, body);
      chmodSync(file, 0o755);
    };
    write(
      "deploy/train-repos.json",
      JSON.stringify({ repos: { dsh: { lanes: "l" }, plugins: { integration: "p" } } }),
    );
    write("deploy/dsh-customizations.json", JSON.stringify({ repos: [{ packages: [] }] }));
    write("scripts/deploy/dsh-replay-lanes.sh", "echo abc\n");
    // Mirrors the downstream guard in dsh-customizations-deploy.sh: LANE comes
    // from the environment, not from a flag.
    write(
      "scripts/deploy/dsh-customizations-deploy.sh",
      [
        "#!/bin/sh",
        'LANE="${LANE:-}"',
        'case "$LANE" in x|z) ;; *) echo "LANE must be x or z (got \'${LANE:-unset}\')" >&2; exit 1 ;; esac',
        'echo "reached-customizations LANE=$LANE"',
        "",
      ].join("\n"),
    );
    const work = path.join(fixture, "work");
    mkdirSync(work);
    write(
      "work/clouds/dsh-z/data/home/profiles/web/package.json",
      JSON.stringify({ dependencies: {} }),
    );
    write("bin/hostname", "#!/bin/sh\necho dsh-z\n");
    write("bin/pnpm", "#!/bin/sh\nexit 0\n");
    write("bin/curl", "#!/bin/sh\nprintf 200\n");
    write("bin/journalctl", "#!/bin/sh\nexit 0\n");
    write(
      "bin/git",
      [
        "#!/bin/sh",
        'case "$1" in',
        '  ls-remote) echo "abc ref" ;;',
        "  clone)",
        "    for d; do :; done",
        '    mkdir -p "$d"',
        '    echo \'{"version":"0.3.0-rc.5"}\' > "$d/package.json"',
        '    if [ "$(basename "$d")" = deploy-scripts ]; then',
        '      mkdir -p "$d/scripts/deploy"',
        '      printf "#!/bin/sh\\necho reached-release-deploy\\n" > "$d/scripts/deploy/dsh-deploy.sh"',
        "    fi ;;",
        "esac",
        "",
      ].join("\n"),
    );
    const res = spawnSync(
      "bash",
      [
        "scripts/deploy/dsh-lane-deploy.sh",
        "--lane",
        "z",
        "--ref",
        "integration",
        "--dsh-version",
        "0.3.0-rc.5",
        "--dry-run",
        "0",
      ],
      {
        cwd: REPO,
        encoding: "utf8",
        env: {
          ...process.env,
          WORK_ROOT: work,
          MOCT_ROOT: fixture,
          PATH: [path.join(fixture, "bin"), process.env.PATH].join(path.delimiter),
        },
      },
    );
    expect(res.stderr).not.toContain("LANE must be x or z");
    expect(res.stdout).toContain("reached-customizations LANE=z");
    expect(res.stdout).toContain("reached-release-deploy");
    expect(res.status).toBe(0);
  });
});
