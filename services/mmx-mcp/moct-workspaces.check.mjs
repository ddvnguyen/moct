// Run: npm test. MOCT multi-workspace routing (M-1145): memory_* tools take the
// `workspace` argument and each workspace gets its own `multica moct-mcp`
// process with MOCT_WORKSPACE_ID=multica:ws:<id> and its expert from
// MOCT_EXPERT_IDS (home falls back to MOCT_EXPERT_ID).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";

const WS = [
  { id: "ws-1", slug: "moct", name: "MOCT", issue_prefix: "M" },
  { id: "ws-2", slug: "hydra", name: "Hydra", issue_prefix: "H" },
  { id: "ws-3", slug: "insights", name: "Insights", issue_prefix: "I" },
];
const HOME_EXPERT = "3e67fb09-e6c5-49c3-9e63-14c3b2f14a32";
const HYDRA_EXPERT = "44444444-4444-4444-4444-444444444444";

// A fake `multica` binary: serves the moct-mcp stdio protocol and echoes the
// identity it was started with plus the arguments of each call.
const dir = mkdtempSync(path.join(os.tmpdir(), "mmx-moct-check-"));
const fakeBin = path.join(dir, "multica");
writeFileSync(
  fakeBin,
  `#!${process.execPath}
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\\n")) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.id === undefined) continue;
    let result;
    if (req.method === "initialize") result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "moct", version: "0" } };
    else if (req.method === "tools/list") result = { tools: [{ name: "memory_search", description: "Search", inputSchema: { type: "object", properties: { q: { type: "string" } } } }] };
    else if (req.method === "tools/call") result = {
      content: [{ type: "text", text: JSON.stringify({
        workspace: process.env.MOCT_WORKSPACE_ID,
        expert: process.env.MOCT_EXPERT_ID,
        teamToken: process.env.MOCT_TEAM_TOKEN || null,
        taskRef: process.env.MOCT_TASK_REF || null,
        args: req.params.arguments,
      }) }],
    };
    else result = {};
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: req.id, result }) + "\\n");
  }
});
`,
);
chmodSync(fakeBin, 0o755);

// Only the workspace list is read here; the gateway URL is left dead on purpose
// so tool discovery skips the Multica upstream instead of needing its protocol.
const fakeMultica = http.createServer((req, res) => {
  if (req.url === "/api/workspaces")
    return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(WS));
  res.writeHead(404).end();
});
await new Promise((r) => fakeMultica.listen(0, "127.0.0.1", r));

const child = spawn(process.execPath, ["server.mjs"], {
  cwd: import.meta.dirname,
  env: {
    PATH: process.env.PATH,
    HOST: "127.0.0.1",
    PORT: "0",
    MULTICA_URL: `http://127.0.0.1:${fakeMultica.address().port}`,
    MULTICA_TOKEN: "mul_owner_pat",
    MULTICA_WORKSPACE_ID: "ws-1",
    MULTICA_MCP_URL: "http://127.0.0.1:9/mcp",
    MULTICA_BIN: fakeBin,
    MOCT_BASE_URL: "http://127.0.0.1:9",
    MOCT_EXPERT_ID: `multica:agent:${HOME_EXPERT}`,
    MOCT_EXPERT_IDS: JSON.stringify({ hydra: HYDRA_EXPERT }),
    MOCT_TEAM_TOKEN: "home-team-token-0123456789abcdef",
    MOCT_TEAM_TOKENS: JSON.stringify({ hydra: "hydra-team-token-0123456789abcdef" }),
  },
  stdio: ["ignore", "pipe", "pipe"],
});

const port = await new Promise((resolve, reject) => {
  let out = "";
  let err = "";
  const timer = setTimeout(() => reject(new Error(`server did not start: ${err}`)), 8000);
  child.stdout.on("data", (d) => {
    out += d;
    const m = /http:\/\/127\.0\.0\.1:(\d+)\/mcp/.exec(out);
    if (m) {
      clearTimeout(timer);
      resolve(Number(m[1]));
    }
  });
  child.stderr.on("data", (d) => (err += d));
  child.on("exit", (code) => reject(new Error(`server exited ${code}: ${err}`)));
});
const base = `http://127.0.0.1:${port}/mcp`;

async function rpc(method, params) {
  const res = await fetch(base, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await res.json();
  if (body.error) throw new Error(body.error.message);
  return body.result;
}
const callMoct = async (args) => {
  const r = await rpc("tools/call", { name: "memory_search", arguments: args });
  assert.equal(r.isError, undefined, JSON.stringify(r));
  return JSON.parse(r.content[0].text);
};

test("MOCT tools advertise the workspace argument", async () => {
  const { tools } = await rpc("tools/list", {});
  const mem = tools.find((t) => t.name === "memory_search");
  assert.ok(mem, "memory_search is exposed");
  assert.equal(mem.inputSchema.properties.workspace.type, "string");
  assert.ok(mem.inputSchema.properties.q, "original MOCT properties stay");
});

test("MOCT calls route to each workspace's own process and never forward workspace", async () => {
  const home = await callMoct({ q: "a" });
  assert.equal(home.workspace, "multica:ws:ws-1");
  assert.equal(home.expert, `multica:agent:${HOME_EXPERT}`);
  assert.equal(home.teamToken, "home-team-token-0123456789abcdef");
  assert.deepEqual(home.args, { q: "a" });

  const hydra = await callMoct({ q: "b", workspace: "hydra" });
  assert.equal(hydra.workspace, "multica:ws:ws-2");
  assert.equal(hydra.expert, `multica:agent:${HYDRA_EXPERT}`);
  assert.equal(hydra.teamToken, "hydra-team-token-0123456789abcdef");
  assert.deepEqual(hydra.args, { q: "b" });

  // a workspace without a MOCT_EXPERT_IDS entry falls back to MOCT_EXPERT_ID
  // and, with no MOCT_TEAM_TOKENS entry, gets no team token (reads work, writes 401)
  const insights = await callMoct({ workspace: "Insights" });
  assert.equal(insights.workspace, "multica:ws:ws-3");
  assert.equal(insights.expert, `multica:agent:${HOME_EXPERT}`);
  assert.equal(insights.teamToken, null);
});

test("an unknown workspace is a tool error, not an upstream call", async () => {
  const r = await rpc("tools/call", { name: "memory_search", arguments: { workspace: "nope" } });
  assert.equal(r.isError, true);
  assert.match(r.content[0].text, /unknown workspace "nope".*moct, hydra, insights/);
});

test.after(() => {
  child.kill("SIGTERM");
  fakeMultica.close();
});
