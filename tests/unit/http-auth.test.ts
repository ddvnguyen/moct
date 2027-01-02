/**
 * Auth tests for the HTTP surface (default-deny except health probes).
 *
 * Covers the default-deny predicate, constant-time token comparison,
 * MCP_ORCH_AUTH_TOKEN enforcement across /schema, /tools*, /resources*, /mcp,
 * /config*, and /team/v1/*, plus MOCT_TEAM_TOKENS interoperability on /team/v1/*.
 */
import { existsSync } from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createMcpHandler } from "../../src/daemon.js";
import {
  UNAUTHORIZED_ERROR,
  UNAUTHORIZED_HINT,
  authorize,
  authToken,
  constantTimeEquals,
  isProtectedPath,
} from "../../src/surfaces/http/auth.js";
import { parseTeamTokens } from "../../src/surfaces/http/team-auth.js";
import { cleanupHarnesses, postJson, putJson, startHarness } from "./http-harness.js";

afterEach(cleanupHarnesses);

const TOKEN = "s3cret-token";
const HUMAN_TOKEN = "human-token-0123456789abcdef0123456789";
const MEMBER_TOKEN = "member-token-0123456789abcdef012345678";
const TEAM_TOKENS = parseTeamTokens(
  JSON.stringify({
    [HUMAN_TOKEN]: { kind: "human", id: "multica:user:11111111-1111-4111-8111-111111111111", isOwner: true },
    [MEMBER_TOKEN]: { kind: "member", id: "multica:agent:22222222-2222-4222-8222-222222222222" },
  }),
);

describe("protected-path predicate (default-deny except health)", () => {
  it("leaves only /health, /health/*, and exact /team/v1/health open", () => {
    expect(isProtectedPath("/health")).toBe(false);
    expect(isProtectedPath("/health/deep")).toBe(false);
    expect(isProtectedPath("/team/v1/health")).toBe(false);
  });

  it("protects paths that merely share a prefix with health endpoints", () => {
    expect(isProtectedPath("/healthx")).toBe(true);
    expect(isProtectedPath("/team/v1/health/extra")).toBe(true);
    expect(isProtectedPath("/team/v1/healthx")).toBe(true);
  });

  it("protects /schema, /tools*, /resources*, /config*, /mcp, /team/v1/*, and unknown paths", () => {
    for (const p of [
      "/schema",
      "/schema/anything",
      "/tools",
      "/tools/track_status",
      "/resources",
      "/resources/list",
      "/resources/read",
      "/config",
      "/config/positions",
      "/config/positions/leader",
      "/config/timings",
      "/mcp",
      "/mcp/nope",
      "/team/v1",
      "/team/v1/operations",
      "/team/v1/backup",
      "/team/v1/session-runs",
      "/team/v1/thread-summaries/t-1",
      "/team/v1/memory",
      "/team/v1/presence",
      "/team/v1/presence/heartbeat",
      "/schemax",
      "/toolsy",
      "/resourcesy",
      "/definitely-not-a-route",
    ]) {
      expect(isProtectedPath(p), p).toBe(true);
    }
  });
});

describe("auth_token()", () => {
  it("treats an absent or blank token as auth disabled", () => {
    expect(authToken({})).toBe("");
    expect(authToken({ MCP_ORCH_AUTH_TOKEN: "" })).toBe("");
    expect(authToken({ MCP_ORCH_AUTH_TOKEN: "   " })).toBe("");
  });

  it("trims the token, as the Python helper does", () => {
    expect(authToken({ MCP_ORCH_AUTH_TOKEN: `  ${TOKEN} ` })).toBe(TOKEN);
  });
});

describe("constantTimeEquals", () => {
  it("accepts an exact match and rejects a mismatch", () => {
    expect(constantTimeEquals(TOKEN, TOKEN)).toBe(true);
    expect(constantTimeEquals("wrong", TOKEN)).toBe(false);
  });

  it("rejects a length mismatch without throwing (timingSafeEqual requires equal lengths)", () => {
    // The naive implementation throws RangeError here, which would surface as a
    // 500 on every wrong-length token — and leak the expected length besides.
    expect(constantTimeEquals("a", "a-much-longer-token")).toBe(false);
    expect(constantTimeEquals("a-much-longer-token", "a")).toBe(false);
    expect(constantTimeEquals("", TOKEN)).toBe(false);
  });
});

describe("authorize()", () => {
  it("passes everything through when no token is configured", () => {
    expect(authorize("/schema", undefined, "").ok).toBe(true);
    expect(authorize("/mcp", undefined, "").ok).toBe(true);
    expect(authorize("/config", undefined, "").ok).toBe(true);
    expect(authorize("/team/v1/operations", undefined, "").ok).toBe(true);
  });

  it("requires the exact Bearer header on protected paths", () => {
    for (const p of ["/schema", "/mcp", "/config/positions", "/team/v1/operations"]) {
      expect(authorize(p, `Bearer ${TOKEN}`, TOKEN).ok, `${p} valid`).toBe(true);
      expect(authorize(p, `Bearer wrong`, TOKEN).ok, `${p} wrong`).toBe(false);
      expect(authorize(p, TOKEN, TOKEN).ok, `${p} missing Bearer`).toBe(false);
      expect(authorize(p, undefined, TOKEN).ok, `${p} missing header`).toBe(false);
    }
  });

  it("does not require a header on health probe paths", () => {
    expect(authorize("/health", undefined, TOKEN).ok).toBe(true);
    expect(authorize("/health/ready", undefined, TOKEN).ok).toBe(true);
    expect(authorize("/team/v1/health", undefined, TOKEN).ok).toBe(true);
  });
});

describe("401 over the wire", () => {
  it("returns 401 on every non-health route when MCP_ORCH_AUTH_TOKEN is configured", async () => {
    const harness = await startHarness({ token: TOKEN, teamTokens: TEAM_TOKENS });
    // Also mount a real /mcp handler on a second harness to verify POST /mcp is gated before transport.
    const mcpHarness = await startHarness({
      token: TOKEN,
      teamTokens: TEAM_TOKENS,
      mcp: createMcpHandler(harness.store),
    });

    const mcpBody = {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/list",
      params: {},
    };
    const mcpRes = await mcpHarness.request("/mcp", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify(mcpBody),
    });
    expect(mcpRes.status, "POST /mcp without a token").toBe(401);
    expect(await mcpRes.json()).toEqual({
      ok: false,
      error: UNAUTHORIZED_ERROR,
      hint: UNAUTHORIZED_HINT,
    });

    const cases: Array<[string, RequestInit]> = [
      ["/schema", { method: "GET" }],
      ["/tools/track_status", postJson({ track_id: "t-missing" })],
      ["/resources/list", { method: "GET" }],
      ["/resources/read", postJson({ uri: "orchestration://track/t-missing" })],
      ["/config", { method: "GET" }],
      [
        "/config/positions",
        postJson({ role: "verify_probe", position: { models: ["gpt-4o-mini"], init_prompt: "inert" } }),
      ],
      ["/config/positions/leader", putJson({ models: ["gpt-4o-mini"] })],
      ["/config/timings", putJson({ checkup_cron: "*/15 * * * *" })],
      [
        "/team/v1/operations",
        postJson({ workspaceId: "ws-1", record: { sequence: 1, operationId: "op-1", kind: "verify" } }),
      ],
      ["/team/v1/backup", { method: "POST" }],
      [
        "/team/v1/session-runs",
        postJson({
          sessionId: "s-1",
          memberId: "m-1",
          startedAt: "2026-10-11T00:00:00.000Z",
          model: { provider: "claude", model: "claude-haiku-5-5" },
        }),
      ],
      [
        "/team/v1/thread-summaries/t-1",
        putJson({
          generation: 1,
          trigger: "rolling",
          text: "summary",
          coversThroughSequence: 1,
          tokens: 10,
          at: "2026-10-11T00:00:00.000Z",
        }),
      ],
      ["/team/v1/memory?workspaceId=ws-1&expertId=e-1", { method: "GET" }],
      ["/team/v1/presence?workspaceId=ws-1", { method: "GET" }],
      [
        "/team/v1/presence/heartbeat",
        postJson({ workspaceId: "ws-1", clientId: "c1", surface: "web" }),
      ],
    ];
    for (const [target, init] of cases) {
      const res = await harness.request(target, init);
      expect(res.status, `${target} without a token`).toBe(401);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body).toEqual({
        ok: false,
        error: UNAUTHORIZED_ERROR,
        hint: UNAUTHORIZED_HINT,
      });
    }
    // Unauthenticated POST /config/positions must not persist fleet.json.
    expect(existsSync(path.join(harness.stateDir, "fleet.json"))).toBe(false);
  });

  it("rejects a wrong token with the same body", async () => {
    const harness = await startHarness({ token: TOKEN });
    const res = await harness.get("/schema", { headers: { Authorization: "Bearer WRONG_TOKEN" } });
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual({
      ok: false,
      error: UNAUTHORIZED_ERROR,
      hint: UNAUTHORIZED_HINT,
    });
  });

  it("serves /health and /team/v1/health unauthenticated even with a token configured", async () => {
    const harness = await startHarness({ token: TOKEN });
    for (const target of ["/health", "/team/v1/health"]) {
      for (const headers of [{}, { Authorization: "Bearer WRONG_TOKEN" }]) {
        const res = await harness.get(target, { headers });
        expect(res.status, target).toBe(200);
        expect(((await res.json()) as Record<string, unknown>)["ok"]).toBe(true);
      }
    }
  });

  it("allows valid MCP_ORCH_AUTH_TOKEN on /schema, /mcp, /config*, and non-actor-bound /team/v1/* routes", async () => {
    const harness = await startHarness({ token: TOKEN, teamTokens: TEAM_TOKENS });
    const mcpHarness = await startHarness({
      token: TOKEN,
      teamTokens: TEAM_TOKENS,
      mcp: createMcpHandler(harness.store),
    });
    const orchAuth = { Authorization: `Bearer ${TOKEN}` };

    const schema = await harness.get("/schema", { headers: orchAuth });
    expect(schema.status).toBe(200);
    expect(((await schema.json()) as Record<string, unknown>)["ok"]).toBe(true);

    const mcp = await mcpHarness.request("/mcp", {
      method: "POST",
      headers: {
        ...orchAuth,
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
    });
    expect(mcp.status).toBe(200);

    const cfg = await harness.get("/config", { headers: orchAuth });
    expect(cfg.status).toBe(200);

    const createPos = await harness.request(
      "/config/positions",
      postJson(
        { role: "qa_auth_test", position: { models: ["gpt-4o-mini"], init_prompt: "prompt" } },
        orchAuth,
      ),
    );
    expect(createPos.status).toBe(200);

    const op = await harness.request(
      "/team/v1/operations",
      postJson(
        { workspaceId: "ws-1", record: { sequence: 1, operationId: "op-1", kind: "message.post" } },
        orchAuth,
      ),
    );
    expect(op.status).toBe(201);

    const memRead = await harness.get("/team/v1/memory?workspaceId=ws-1&expertId=e-1", {
      headers: orchAuth,
    });
    expect(memRead.status).toBe(200);

    // MCP_ORCH_AUTH_TOKEN does NOT bind a Team Room actor, so actor-bound routes still fail closed with 401.
    const hbWithOrch = await harness.request(
      "/team/v1/presence/heartbeat",
      postJson({ workspaceId: "ws-1", clientId: "c1", surface: "web" }, orchAuth),
    );
    expect(hbWithOrch.status).toBe(401);
    expect(await hbWithOrch.json()).toMatchObject({ ok: false, code: "UNAUTHORIZED" });

    const memWriteWithOrch = await harness.request(
      "/team/v1/memory",
      postJson(
        {
          workspaceId: "ws-1",
          type: "rule",
          title: "no orch actor",
          body: "body",
          home: { kind: "team", ref: "ws-1" },
        },
        orchAuth,
      ),
    );
    expect(memWriteWithOrch.status).toBe(401);
    expect(await memWriteWithOrch.json()).toMatchObject({ ok: false, code: "UNAUTHORIZED" });
  });

  it("allows valid MOCT_TEAM_TOKENS on /team/v1/* even when MCP_ORCH_AUTH_TOKEN is set, but rejects them on non-team routes", async () => {
    const harness = await startHarness({ token: TOKEN, teamTokens: TEAM_TOKENS });
    const teamAuth = { Authorization: `Bearer ${HUMAN_TOKEN}` };

    const hb = await harness.request(
      "/team/v1/presence/heartbeat",
      postJson({ workspaceId: "ws-1", clientId: "c1", surface: "web" }, teamAuth),
    );
    expect(hb.status).toBe(200);
    expect(await hb.json()).toMatchObject({ ok: true, state: "online" });

    const memWrite = await harness.request(
      "/team/v1/memory",
      postJson(
        {
          workspaceId: "ws-1",
          type: "rule",
          title: "team token write",
          body: "body",
          attrs: { level: "must" },
          home: { kind: "team", ref: "ws-1" },
        },
        teamAuth,
      ),
    );
    expect(memWrite.status).toBe(201);

    const memRead = await harness.get("/team/v1/memory?workspaceId=ws-1&expertId=e-1", {
      headers: teamAuth,
    });
    expect(memRead.status).toBe(200);

    const op = await harness.request(
      "/team/v1/operations",
      postJson(
        { workspaceId: "ws-1", record: { sequence: 1, operationId: "op-team-1", kind: "message.post" } },
        teamAuth,
      ),
    );
    expect(op.status).toBe(201);

    // Team Room credentials must NOT grant access to non-team routes.
    for (const target of ["/schema", "/config", "/resources/list"]) {
      const res = await harness.get(target, { headers: teamAuth });
      expect(res.status, `${target} with team token`).toBe(401);
    }
  });

  it("serves everything unauthenticated when the token is empty", async () => {
    const harness = await startHarness({ token: "" });
    for (const target of [
      "/health",
      "/team/v1/health",
      "/schema",
      "/resources/list",
      "/config",
      "/team/v1/operations/head?workspaceId=ws-1",
    ]) {
      const res = await harness.get(target);
      expect(res.status, `${target} with auth disabled`).toBe(200);
    }
  });

  it("checks auth before routing, so a wrong method on a protected path is still 401", async () => {
    const harness = await startHarness({ token: TOKEN });
    // POST /schema is a 405 once auth passes. Getting 401 instead proves the
    // gate runs ahead of the route table, as AuthMiddleware wraps the app.
    const res = await harness.request("/schema", { method: "POST" });
    expect(res.status).toBe(401);
  });

  it("404s an unknown path with auth disabled, like the Python router", async () => {
    const harness = await startHarness({ token: "" });
    const res = await harness.get("/definitely-not-a-route");
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ detail: "Not Found" });
  });
});
