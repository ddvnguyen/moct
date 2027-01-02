import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { once } from "node:events";
import { generateKeyPair, SignJWT } from "jose";
import { createProxyServer } from "./server.mjs";
import { parseClientTokens } from "../mmx-mcp/auth.mjs";

const CLIENT = "c".repeat(32);
const listen = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${server.address().port}`;
};

test("auth, header filtering, streaming and disconnect", async (t) => {
  const seen = [];
  let upstreamClosed;
  const upstream = http.createServer((req, res) => {
    if (req.method === "GET") {
      upstreamClosed = once(res, "close");
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: one\n\n");
      return;
    }
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ url: req.url, headers: req.headers, body });
      res.writeHead(200, { "mcp-session-id": "s1", "set-cookie": "a=b" }).end("ok");
    });
  });
  const upstreamUrl = `${await listen(upstream)}/mcp`;
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const sign = (aud) =>
    new SignJWT({})
      .setProtectedHeader({ alg: "RS256" })
      .setIssuer("iss")
      .setAudience(aud)
      .setExpirationTime("1m")
      .sign(privateKey);
  const proxy = createProxyServer({
    upstreamUrl,
    upstreamToken: "plugin-token",
    clients: parseClientTokens(JSON.stringify({ t: CLIENT })),
    jwks: publicKey,
    issuer: "iss",
    audiences: ["dsh"],
  });
  const base = await listen(proxy);
  t.after(() => {
    for (const s of [proxy, upstream]) {
      s.closeAllConnections();
      s.close();
    }
  });

  for (const headers of [
    {},
    { authorization: "Bearer wrong" },
    { "cf-access-jwt-assertion": await sign("mmx") },
  ]) {
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers, body: "{}" })).status, 403);
  }
  assert.equal(seen.length, 0);

  const res = await fetch(`${base}/mcp?token=leak`, {
    method: "POST",
    headers: {
      "cf-access-jwt-assertion": await sign("dsh"),
      cookie: "c=1",
      "cf-access-authenticated-user-email": "a@b",
      authorization: "Bearer other",
      "content-type": "application/json",
      "mcp-session-id": "s1",
    },
    body: '{"id":1}',
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("mcp-session-id"), "s1");
  assert.equal(res.headers.get("set-cookie"), null);
  const [{ url, headers, body }] = seen;
  assert.equal(url, "/mcp");
  assert.equal(body, '{"id":1}');
  assert.equal(headers.authorization, "Bearer plugin-token");
  assert.equal(headers.cookie, undefined);
  assert.deepEqual(
    Object.keys(headers).filter((h) => h.startsWith("cf-")),
    [],
  );

  const abort = new AbortController();
  const sse = await fetch(`${base}/mcp`, {
    headers: { authorization: `Bearer ${CLIENT}` },
    signal: abort.signal,
  });
  const { value } = await sse.body.getReader().read();
  assert.match(Buffer.from(value).toString(), /data: one/); // arrives while the upstream is still open
  abort.abort();
  await upstreamClosed; // client disconnect closes the upstream leg
});
