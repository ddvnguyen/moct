// termix-mcp-proxy: read-only MCP proxy for Termix's Operations Center
// (M-1188, Phase 1).
//
// It reuses the gh-mcp-proxy factory (createProxyServer) from
// ../gh-mcp-proxy/server.mjs — Cloudflare Access JWT validation and upstream
// token injection — and adds the read-only gate the factory does not own.
//
// Why the proxy enforces read-only itself: Termix write-blocking for
// `operations:read` has never been verified (M-1101: both action calls
// failed on argument shape), so the upstream cannot be trusted to refuse
// writes. Default deny at the proxy.
//
// The gate runs per request before the factory sees it, so a denied
// method/tool never reaches the upstream. Only /mcp is forwarded; only
// allow-listed MCP headers reach Termix. The Access JWT and cookies never
// leave this process. No key, JWT, token, or request/response body is ever
// logged.

import http from "node:http";
import { Readable } from "node:stream";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createRemoteJWKSet } from "jose";
import { createProxyServer, validateAccessJwt } from "../gh-mcp-proxy/server.mjs";
import { loadPolicy, inspectBody, DeniedError } from "./termix-read-policy.mjs";

export const DEFAULT_POLICY_MANIFEST = "/etc/termix-mcp-proxy/read-policy.json";
export const DEFAULT_KEY_FILE = "/etc/termix-mcp-proxy/api-key";
export const DEFAULT_UPSTREAM = "http://100.108.233.103:8095/plugin-api/operations-center/mcp";
const MAX_BODY_BYTES = 32 * 1024 * 1024;

function readUpstreamToken(keyFile) {
  let raw;
  try {
    raw = readFileSync(keyFile, "utf8");
  } catch {
    throw new Error(`TERMIX_MCP_API_KEY_FILE is not readable: ${keyFile}`);
  }
  const trimmed = raw.trim();
  if (!trimmed) throw new Error("TERMIX_MCP_API_KEY_FILE is empty");
  // A Termix API key is not a PEM. Require one line, no whitespace, and a
  // plausible key length without echoing the value.
  if (trimmed.includes("\n") || !/^[A-Za-z0-9._~+\/=-]{16,}$/.test(trimmed)) {
    throw new Error("TERMIX_MCP_API_KEY_FILE must contain exactly one API key");
  }
  return trimmed;
}

function readBody(req, limit = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on("data", (chunk) => {
      if (done) return;
      size += chunk.length;
      if (size > limit) {
        done = true;
        chunks.length = 0;
        reject(Object.assign(new Error("request body too large"), { code: "BODY_TOO_LARGE" }));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (done) return;
      done = true;
      resolve(Buffer.concat(chunks));
    });
    req.on("error", reject);
  });
}

export const RUN_RESULT_TOOL = {
  name: "run_result",
  title: "Run result",
  description:
    "Read the result of a Termix operation run held for approval. Returns status, input, output and error for the run id returned by a gated tool call.",
  inputSchema: {
    type: "object",
    properties: {
      runId: { type: "string", description: "Termix operation run id" },
    },
    required: ["runId"],
    additionalProperties: false,
  },
};

export function validateRunId(runId) {
  return typeof runId === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(runId);
}

function normalizeRunId(args) {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const value = args.runId ?? args.run_id ?? args.id ?? args.runID;
  return typeof value === "string" ? value : null;
}

function sendJson(res, status, payload) {
  if (res.writableEnded || res.destroyed) return;
  res.writeHead(status, { "Content-Type": "application/json" });
  res.end(JSON.stringify(payload));
}

function restBaseUrlFromUpstream(upstreamUrl) {
  try {
    const u = new URL(upstreamUrl);
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/**
 * Build a gated factory handler: every POST /mcp body is inspected against
 * the read policy before the factory (and the upstream) sees it. Everything
 * else goes straight to the factory. Proxy-provided tools (run_result) are
 * handled here without reaching the upstream; tools/list is augmented with
 * run_result.
 *
 * @param {{ policy: object, factory: Function, jwks, accessIssuer, accessAudiences, getUpstreamToken, upstreamUrl, restBaseUrl }} options
 */
export function createGatedHandler({
  policy,
  factory,
  jwks,
  accessIssuer,
  accessAudiences,
  getUpstreamToken,
  upstreamUrl,
  restBaseUrl,
}) {
  if (!policy || typeof policy.inspect !== "function") {
    throw new Error("createGatedHandler requires a read policy");
  }
  if (typeof factory !== "function") {
    throw new Error("createGatedHandler requires a factory handler");
  }

  return async function gatedHandler(req, res) {
    let isMcpPost;
    try {
      isMcpPost =
        req.method === "POST" && new URL(req.url, "http://proxy.invalid").pathname === "/mcp";
    } catch {
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Bad request\n");
      return;
    }
    // Authenticate first: the read policy and body buffering must never run
    // for an unauthenticated caller. Non-/mcp and non-POST requests are
    // authenticated by the factory (which also owns their 404/405 handling).
    if (isMcpPost) {
      const remote = (req.socket && req.socket.remoteAddress) || "";
      const isLoopback =
        process.env.TRUST_LOOPBACK === "1" &&
        (remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1");
      if (!isLoopback) {
        const ok = await validateAccessJwt(req, {
          jwks,
          issuer: accessIssuer,
          audiences: accessAudiences,
        });
        if (!ok) {
          res.writeHead(403, { "Content-Type": "text/plain" });
          res.end("Cloudflare Access sign-in required\n");
          return;
        }
      }
    }

    if (!isMcpPost) {
      // GET (SSE), DELETE, non-/mcp paths: the factory's behaviour, unchanged.
      factory(req, res);
      return;
    }

    let body;
    try {
      body = await readBody(req);
    } catch (err) {
      if (err?.code === "BODY_TOO_LARGE") {
        res.writeHead(413, { "Content-Type": "text/plain" });
        res.end("Request body too large\n");
        return;
      }
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Bad request\n");
      return;
    }
    if (res.writableEnded || res.destroyed) return;

    let parsed;
    try {
      parsed = JSON.parse(body.toString("utf8"));
    } catch {
      res.writeHead(403, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: DeniedError.CODE, message: "body is not valid JSON" },
        }),
      );
      return;
    }

    // Proxy-provided tool: read the result of a held Termix run. Handled
    // locally so it never reaches the upstream MCP; only GET /operations/runs/{id}.
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      parsed.method === "tools/call" &&
      parsed.params &&
      parsed.params.name === "run_result"
    ) {
      const runId = normalizeRunId(parsed.params.arguments);
      if (!validateRunId(runId)) {
        sendJson(res, 400, {
          jsonrpc: "2.0",
          id: parsed.id ?? null,
          error: { code: -32602, message: "run_result requires a valid runId" },
        });
        return;
      }
      let token;
      try {
        token = await (typeof getUpstreamToken === "function"
          ? getUpstreamToken()
          : getUpstreamToken);
      } catch {
        sendJson(res, 502, {
          jsonrpc: "2.0",
          id: parsed.id ?? null,
          error: { code: -32000, message: "Upstream authentication failed" },
        });
        return;
      }
      const base = restBaseUrl || restBaseUrlFromUpstream(upstreamUrl);
      if (!base) {
        sendJson(res, 502, {
          jsonrpc: "2.0",
          id: parsed.id ?? null,
          error: { code: -32000, message: "REST base URL unavailable" },
        });
        return;
      }
      const url = `${base}/operations/runs/${encodeURIComponent(runId)}`;
      let restRes;
      let text = "";
      try {
        restRes = await fetch(url, {
          method: "GET",
          headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
        });
        text = await restRes.text();
      } catch {
        sendJson(res, 502, {
          jsonrpc: "2.0",
          id: parsed.id ?? null,
          error: { code: -32000, message: "Upstream error" },
        });
        return;
      }
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = text;
      }
      if (!restRes.ok) {
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: parsed.id ?? null,
          result: {
            content: [{ type: "text", text: text || JSON.stringify({ status: restRes.status }) }],
            isError: true,
            status: restRes.status,
            error: (data && data.error) || text,
          },
        });
        return;
      }
      const result = {
        content: [{ type: "text", text: text || "{}" }],
        ...(data && typeof data === "object" && !Array.isArray(data) ? data : { value: data }),
      };
      sendJson(res, 200, { jsonrpc: "2.0", id: parsed.id ?? null, result });
      return;
    }

    // Augment tools/list with the proxy-provided run_result tool.
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      parsed.method === "tools/list"
    ) {
      try {
        inspectBody(policy, body);
      } catch (err) {
        if (err instanceof DeniedError) {
          res.writeHead(403, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              jsonrpc: "2.0",
              id: parsed.id ?? null,
              error: { code: DeniedError.CODE, message: err.message },
            }),
          );
          return;
        }
        res.writeHead(400, { "Content-Type": "text/plain" });
        res.end("Bad request\n");
        return;
      }
      let token;
      try {
        token = await (typeof getUpstreamToken === "function"
          ? getUpstreamToken()
          : getUpstreamToken);
      } catch {
        sendJson(res, 502, {
          jsonrpc: "2.0",
          id: parsed.id ?? null,
          error: { code: -32000, message: "Upstream authentication failed" },
        });
        return;
      }
      let upstreamRes;
      try {
        upstreamRes = await fetch(upstreamUrl, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            accept: "application/json, text/event-stream",
            authorization: `Bearer ${token}`,
          },
          body,
        });
      } catch {
        sendJson(res, 502, {
          jsonrpc: "2.0",
          id: parsed.id ?? null,
          error: { code: -32000, message: "Upstream error" },
        });
        return;
      }
      const text = await upstreamRes.text();
      let data = null;
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
      if (
        data &&
        data.result &&
        Array.isArray(data.result.tools) &&
        !data.result.tools.some((t) => t && t.name === "run_result")
      ) {
        data.result.tools = [...data.result.tools, RUN_RESULT_TOOL];
      }
      const contentType = upstreamRes.headers.get("content-type") || "application/json";
      res.writeHead(upstreamRes.status, { "Content-Type": contentType });
      res.end(data ? JSON.stringify(data) : text);
      return;
    }

    try {
      inspectBody(policy, body);
    } catch (err) {
      if (err instanceof DeniedError) {
        res.writeHead(403, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: null,
            error: { code: DeniedError.CODE, message: err.message },
          }),
        );
        return;
      }
      res.writeHead(400, { "Content-Type": "text/plain" });
      res.end("Bad request\n");
      return;
    }

    // Replay the byte-identical body into the factory via a real Readable
    // stream: the factory reads the body itself and may retry once on an
    // upstream 401 using the already-buffered bytes.
    const synthetic = new Readable({
      read() {
        this.push(body);
        this.push(null);
      },
    });
    synthetic.method = "POST";
    synthetic.url = req.url;
    synthetic.httpVersion = req.httpVersion;
    synthetic.headers = { ...req.headers };
    synthetic.socket = req.socket;
    factory(synthetic, res);
  };
}

/**
 * Build the Termix proxy server.
 *
 * @param {{ policy: object, jwks: unknown, accessIssuer: string, accessAudiences: string[], getUpstreamToken: () => Promise<string>|string, upstreamUrl: string }} options
 */
export function createTermixProxyServer(options) {
  const {
    policy,
    jwks,
    accessIssuer,
    accessAudiences,
    getUpstreamToken,
    upstreamUrl,
    restBaseUrl,
  } = options;
  const resolvedUpstream = upstreamUrl || DEFAULT_UPSTREAM;
  const factory = createProxyServer({
    jwks,
    accessIssuer,
    accessAudiences,
    getUpstreamToken,
    upstreamUrl: resolvedUpstream,
  });
  // The factory returns an http.Server whose listener is its handler.
  const factoryHandler = factory.listeners("request")[0];
  return http.createServer(
    createGatedHandler({
      policy,
      factory: factoryHandler,
      jwks,
      accessIssuer,
      accessAudiences,
      getUpstreamToken,
      upstreamUrl: resolvedUpstream,
      restBaseUrl: restBaseUrl || restBaseUrlFromUpstream(resolvedUpstream),
    }),
  );
}

export async function readPolicyFromEnv() {
  return loadPolicy(process.env.TERMIX_READ_POLICY || DEFAULT_POLICY_MANIFEST);
}

export async function readKeyFromEnv() {
  return readUpstreamToken(process.env.TERMIX_MCP_API_KEY_FILE || DEFAULT_KEY_FILE);
}

export function readUpstreamUrl() {
  return process.env.TERMIX_MCP_UPSTREAM || DEFAULT_UPSTREAM;
}

export function readAccessConfig(env = process.env) {
  const issuer = (env.ACCESS_TEAM_DOMAIN || "").replace(/\/+$/, "");
  const audiences = (env.ACCESS_AUD || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!issuer || audiences.length === 0) {
    throw new Error("ACCESS_TEAM_DOMAIN and ACCESS_AUD must both be set");
  }
  return { issuer, audiences };
}

export function resolvePort(env = process.env) {
  const port = Number(env.PORT || 8796);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error("PORT must be a valid port number");
  }
  return port;
}

export function resolveHost(env = process.env) {
  return env.HOST || "127.0.0.1";
}

async function main() {
  let config;
  try {
    config = readAccessConfig();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const loaded = await readPolicyFromEnv();
  if (loaded.failed) {
    console.error(loaded.error);
    process.exit(1);
  }

  let upstreamToken;
  try {
    upstreamToken = await readKeyFromEnv();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  let port;
  try {
    port = resolvePort();
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }

  const upstreamUrl = readUpstreamUrl();
  const policy = loaded.policy;
  const server = createTermixProxyServer({
    policy,
    jwks: createRemoteJWKSet(new URL(`${config.issuer}/cdn-cgi/access/certs`)),
    accessIssuer: config.issuer,
    accessAudiences: config.audiences,
    getUpstreamToken: async () => upstreamToken,
    upstreamUrl,
  });

  server.listen(port, resolveHost(), () => {
    console.log(`termix-mcp-proxy listening on ${resolveHost()}:${port}`);
    console.log(`Upstream: ${upstreamUrl}`);
    console.log(`Access issuer: ${config.issuer}`);
    console.log(
      `Read policy: ${process.env.TERMIX_READ_POLICY || DEFAULT_POLICY_MANIFEST} (${policy.tools.size} read tool(s), ${policy.snippets.size} fixed snippet(s))`,
    );
  });

  const shutdown = () => {
    console.log("closing server...");
    server.close(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((err) => {
    console.error(err?.message || "startup failed");
    process.exit(1);
  });
}
