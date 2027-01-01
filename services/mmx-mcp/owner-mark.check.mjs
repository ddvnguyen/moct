// M-1195: who gets X-MMX-Owner-Request, and what write results say about runs.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { generateKeyPair, exportJWK, SignJWT } from "jose";

const { publicKey, privateKey } = await generateKeyPair("RS256");
const jwk = { ...(await exportJWK(publicKey)), kid: "k", alg: "RS256" };
const marks = [];
let reply = {};
const fake = http.createServer(async (req, res) => {
  for await (const _ of req);
  let body = reply;
  if (req.url.startsWith("/cdn-cgi")) body = { keys: [jwk] };
  else if (req.url.startsWith("/api/workspaces")) body = [{ id: "ws-1", slug: "x" }];
  else if (req.url.startsWith("/api/issues")) marks.push(req.headers["x-mmx-owner-request"] || "");
  res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
});
await new Promise((r) => fake.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${fake.address().port}`;
const BEARER = "d".repeat(40);
const servers = [];
after(() => {
  for (const p of servers) p.kill();
  fake.close();
});

async function start(emails) {
  const probe = http.createServer();
  await new Promise((r) => probe.listen(0, "127.0.0.1", r));
  const { port } = probe.address();
  await new Promise((r) => probe.close(r));
  servers.push(
    spawn(process.execPath, ["server.mjs"], {
      cwd: import.meta.dirname,
      stdio: "ignore",
      env: {
        PATH: process.env.PATH,
        PORT: String(port),
        MULTICA_URL: base,
        MULTICA_TOKEN: "mul_pat",
        MULTICA_WORKSPACE_ID: "ws-1",
        MULTICA_AGENT_TOKEN: "mag_t",
        ACCESS_TEAM_DOMAIN: base,
        ACCESS_AUD: "aud",
        MMX_OWNER_EMAILS: emails,
        MMX_CLIENT_TOKENS: JSON.stringify({ dsh: BEARER }),
      },
    }),
  );
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(url);
      return url;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  throw new Error("server did not start");
}

async function call(url, who, name, args) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (who === "bearer") headers.authorization = `Bearer ${BEARER}`;
  else
    headers["cf-access-jwt-assertion"] = await new SignJWT(who ? { email: who } : {})
      .setProtectedHeader({ alg: "RS256", kid: "k" })
      .setIssuer(base)
      .setAudience("aud")
      .setExpirationTime("5m")
      .sign(privateKey);
  marks.length = 0;
  const res = await fetch(`${url}/mcp`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  assert.equal(res.status, 200);
  const out = (await res.json()).result;
  assert.ok(!out.isError, out.content[0].text);
  return JSON.parse(out.content[0].text);
}

const comment = { issue: "M-1", content: "hi" };

test("only a listed Access email is marked", async () => {
  const listed = await start("o@x.test");
  const none = await start("");
  for (const [url, who, mark] of [
    [listed, "O@x.test", "1"],
    [listed, "e@x.test", ""],
    [listed, null, ""],
    [listed, "bearer", ""],
    [none, "o@x.test", ""],
  ]) {
    await call(url, who, "add_comment", comment);
    assert.deepEqual(marks, [mark], String(who));
  }
});

test("write results say whether a run started", async () => {
  const url = await start("");
  const run = (name, args, body) => {
    reply = body;
    return call(url, "bearer", name, args);
  };
  for (const status of ["queued", "coalesced", "steered"])
    assert.equal(
      (await run("add_comment", comment, { trigger_outcomes: [{ status }] })).run_started,
      true,
      status,
    );
  const refused = await run("add_comment", comment, {
    trigger_outcomes: [{ status: "blocked", reason_code: "invocation_not_allowed" }],
  });
  assert.equal(refused.run_started, false);
  assert.equal(refused.run_reason, "invocation_not_allowed");
  const assigned = await run(
    "update_issue",
    { issue: "M-1", status: "todo" },
    { run_outcome: { status: "blocked", reason_code: "invocation_not_allowed" } },
  );
  assert.equal(assigned.run_reason, "invocation_not_allowed");
  assert.ok(!("run_started" in (await run("update_issue", { issue: "M-1", title: "t" }, {}))));
});
