/**
 * Dynamic schema version verification in scripts/deploy/moct-x-deploy.sh.
 *
 * The rehearsal step previously hardcoded a `schema_version:8` check against
 * the snapshot `meta` table, so databases already at v8 silently hid v9/v10+
 * migration failures before cutover. These tests run the real deploy script
 * with DRY_RUN=1 against a throwaway fixture root and a lightweight stub
 * daemon that writes real sqlite3 snapshots.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const SCRIPT = path.join(REPO, "scripts", "deploy", "moct-x-deploy.sh");
const SHA = "1234567890abcdef1234567890abcdef12345678";
const PKG_VERSION = "0.11.1";

const dirs: string[] = [];

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

interface FixtureOptions {
  schemaExport?: string;
  healthSchema?: number;
  healthOk?: boolean;
  snapshotVersions?: number[];
}

interface Fixture {
  root: string;
  repoRoot: string;
  cloudsRoot: string;
  unitFile: string;
  scratchDir: string;
}

function makeFixture(options: FixtureOptions = {}): Fixture {
  const root = mkdtempSync(path.join(tmpdir(), "moct-x-rehearsal-"));
  dirs.push(root);

  const repoRoot = path.join(root, "repo");
  const cloudsRoot = path.join(root, "clouds");
  const unitFile = path.join(root, "moct-x.service");
  const scratchDir = path.join(cloudsRoot, "moct-x", ".scratch", SHA);

  mkdirSync(path.join(repoRoot, "dist", "store"), { recursive: true });
  mkdirSync(path.join(repoRoot, "dist", "surfaces", "http"), { recursive: true });
  mkdirSync(path.join(repoRoot, "node_modules"), { recursive: true });
  mkdirSync(cloudsRoot, { recursive: true });
  writeFileSync(unitFile, "[Unit]\nDescription=stub moct-x\n");

  writeFileSync(
    path.join(repoRoot, "package.json"),
    JSON.stringify({ name: "fake-moct", version: PKG_VERSION, type: "module" }),
  );

  const schemaExport =
    options.schemaExport ??
    "export const SCHEMA_VERSION = 10;\nexport const APPLIED_SCHEMA_VERSIONS = [2, 3, 6, 7, 8, 9, 10];\n";
  writeFileSync(path.join(repoRoot, "dist", "store", "schema.js"), schemaExport);

  writeFileSync(
    path.join(repoRoot, "dist", "surfaces", "http", "health.js"),
    'export const BUILD_INFO = { number: "dev", date: "unknown", git_sha: "unknown" };\n',
  );

  const healthSchema = options.healthSchema ?? 10;
  const healthOk = options.healthOk ?? true;
  const snapshotVersions = options.snapshotVersions ?? [2, 3, 6, 7, 8, 9, 10];

  const daemonSource = `
import { execFileSync } from "node:child_process";
import http from "node:http";
import * as path from "node:path";
import { BUILD_INFO } from "./surfaces/http/health.js";

const port = Number(process.env.ORCHESTRATION_PORT);
const bind = process.env.ORCHESTRATION_BIND || "127.0.0.1";
const backupDir = process.env.MOCT_BACKUP_DIR;
const snapshotVersions = ${JSON.stringify(snapshotVersions)};

const server = http.createServer((req, res) => {
  const url = req.url || "/";
  res.setHeader("content-type", "application/json");
  if (req.method === "GET" && url === "/health") {
    res.end(JSON.stringify({
      ok: true,
      service: "orchestration-backend",
      version: ${JSON.stringify(PKG_VERSION)},
      build: BUILD_INFO,
      state_writable: true,
      tools: ["ping"],
    }));
    return;
  }
  if (req.method === "GET" && url === "/team/v1/health") {
    res.end(JSON.stringify({
      ok: ${JSON.stringify(healthOk)},
      schema: ${JSON.stringify(healthSchema)},
      dbPath: process.env.FLEET_DB_PATH,
    }));
    return;
  }
  if (req.method === "POST" && url === "/team/v1/backup") {
    const snap = path.join(backupDir, "moct-rehearsal.db");
    const statements = [
      "CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
      ...snapshotVersions.map((v) => \`INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version:\${v}', '2027-01-01T00:00:00Z');\`),
    ].join("\\n");
    execFileSync("sqlite3", [snap, statements]);
    res.end(JSON.stringify({ ok: true, path: snap }));
    return;
  }
  res.statusCode = 404;
  res.end(JSON.stringify({ ok: false }));
});

server.listen(port, bind);
`;
  writeFileSync(path.join(repoRoot, "dist", "daemon.js"), daemonSource);

  return { root, repoRoot, cloudsRoot, unitFile, scratchDir };
}

function runDeploy(fixture: Fixture): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("bash", [SCRIPT], {
    encoding: "utf8",
    env: {
      ...process.env,
      REPO_ROOT: fixture.repoRoot,
      RELEASE_SHA: SHA,
      CLOUDS_ROOT: fixture.cloudsRoot,
      SERVICE: "moct-x",
      UNIT_FILE: fixture.unitFile,
      DRY_RUN: "1",
    },
    timeout: 30_000,
  });
  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

describe("moct-x-deploy.sh dynamic schema rehearsal", () => {
  it("contains no hardcoded schema_version:8 or HAVE_V8 check", () => {
    const script = readFileSync(SCRIPT, "utf8");
    expect(script).not.toContain("schema_version:8");
    expect(script).not.toContain("HAVE_V8");
  });

  it("passes when /team/v1/health matches SCHEMA_VERSION and all APPLIED_SCHEMA_VERSIONS markers exist", () => {
    const fixture = makeFixture();
    const res = runDeploy(fixture);
    expect(res.status, `stdout:\n${res.stdout}\nstderr:\n${res.stderr}`).toBe(0);
    expect(res.stdout).toContain("migration rehearsal green");
    expect(res.stdout).toContain("schema 10");
    expect(res.stdout).toContain("2,3,6,7,8,9,10");
    expect(existsSync(fixture.scratchDir)).toBe(false);
  });

  it("fails when the latest APPLIED_SCHEMA_VERSIONS marker is missing even if schema_version:8 exists", () => {
    const fixture = makeFixture({
      snapshotVersions: [2, 3, 6, 7, 8, 9],
    });
    const res = runDeploy(fixture);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("SCHEMA_VERSION=10");
    expect(res.stderr).toContain("schema_version:10");
    expect(existsSync(fixture.scratchDir)).toBe(false);
  });

  it("fails when /team/v1/health reports a stale schema version", () => {
    const fixture = makeFixture({
      healthSchema: 8,
    });
    const res = runDeploy(fixture);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("/team/v1/health mismatch");
    expect(res.stderr).toContain("expected schema 10");
    expect(existsSync(fixture.scratchDir)).toBe(false);
  });

  it("fails before booting the rehearsal when APPLIED_SCHEMA_VERSIONS omits SCHEMA_VERSION", () => {
    const fixture = makeFixture({
      schemaExport:
        "export const SCHEMA_VERSION = 10;\nexport const APPLIED_SCHEMA_VERSIONS = [2, 3, 6, 7, 8, 9];\n",
    });
    const res = runDeploy(fixture);
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain("invalid schema metadata");
    expect(existsSync(fixture.scratchDir)).toBe(false);
  });
});
