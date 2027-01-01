// Run: npm test. Client bearer tokens: only an exact configured token passes, and
// the server refuses a request without one (Access sign-in off, loopback).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { parseClientTokens, bearerClient } from "./auth.mjs";

const token = "a".repeat(40);

test("only an exact configured token is accepted", () => {
  const clients = parseClientTokens(JSON.stringify({ dsh: token }));
  assert.equal(bearerClient(`Bearer ${token}`, clients), "dsh");
  for (const h of [undefined, "", "Bearer ", `Bearer ${token}x`, `Basic ${token}`, token])
    assert.equal(bearerClient(h, clients), null);
  assert.equal(bearerClient(`Bearer ${token}`, []), null);
});

test("bad config is rejected without echoing the value", () => {
  assert.deepEqual(parseClientTokens(""), []);
  for (const raw of ["secret-not-json", '["x"]', '{"dsh":"short"}']) {
    assert.throws(
      () => parseClientTokens(raw),
      (e) => !e.message.includes("secret") && !e.message.includes("short"),
    );
  }
});

test("the server answers 403 without the token and 200 with it", async () => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const child = spawn(process.execPath, ["server.mjs"], {
    cwd: import.meta.dirname,
    env: {
      PATH: process.env.PATH,
      PORT: String(port),
      MULTICA_URL: "http://127.0.0.1:9",
      MULTICA_TOKEN: "t",
      MULTICA_WORKSPACE_ID: "w",
      MMX_CLIENT_TOKENS: JSON.stringify({ dsh: token }),
    },
    stdio: ["ignore", "pipe", "ignore"],
  });
  try {
    await once(child.stdout, "data");
    const call = (authorization) =>
      fetch(`http://127.0.0.1:${port}/mcp`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(authorization ? { authorization } : {}),
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
      }).then((r) => r.status);
    assert.equal(await call(), 403);
    assert.equal(await call("Bearer wrong"), 403);
    assert.equal(await call(`Bearer ${token}`), 200);
  } finally {
    child.kill();
  }
});
