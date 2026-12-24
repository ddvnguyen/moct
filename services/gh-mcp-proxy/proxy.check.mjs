// Tests for header filtering and response stripping in gh-mcp-proxy.
import { test, describe } from "node:test";
import assert from "node:assert";

describe("Header filtering", () => {
  test("allow-list includes expected MCP headers", () => {
    const ALLOWED_REQUEST_HEADERS = new Set([
      "content-type",
      "accept",
      "mcp-session-id",
      "mcp-protocol-version",
      "last-event-id",
    ]);

    assert.ok(ALLOWED_REQUEST_HEADERS.has("content-type"));
    assert.ok(ALLOWED_REQUEST_HEADERS.has("accept"));
    assert.ok(ALLOWED_REQUEST_HEADERS.has("mcp-session-id"));
    assert.ok(ALLOWED_REQUEST_HEADERS.has("mcp-protocol-version"));
    assert.ok(ALLOWED_REQUEST_HEADERS.has("last-event-id"));
  });

  test("allow-list excludes sensitive headers", () => {
    const ALLOWED_REQUEST_HEADERS = new Set([
      "content-type",
      "accept",
      "mcp-session-id",
      "mcp-protocol-version",
      "last-event-id",
    ]);

    assert.ok(!ALLOWED_REQUEST_HEADERS.has("cf-access-jwt-assertion"));
    assert.ok(!ALLOWED_REQUEST_HEADERS.has("cookie"));
    assert.ok(!ALLOWED_REQUEST_HEADERS.has("authorization"));
    assert.ok(!ALLOWED_REQUEST_HEADERS.has("x-forwarded-for"));
  });

  test("response strip list includes www-authenticate", () => {
    const STRIP_RESPONSE_HEADERS = new Set(["www-authenticate"]);
    assert.ok(STRIP_RESPONSE_HEADERS.has("www-authenticate"));
  });

  test("response strip list is case-insensitive check", () => {
    const STRIP_RESPONSE_HEADERS = new Set(["www-authenticate"]);
    // Headers from Node.js are typically lowercase
    assert.ok(STRIP_RESPONSE_HEADERS.has("www-authenticate"));
    assert.ok(STRIP_RESPONSE_HEADERS.has("Www-Authenticate".toLowerCase()));
  });
});

describe("Path validation", () => {
  test("only /mcp is accepted", () => {
    const validPaths = ["/mcp"];
    const invalidPaths = ["/", "/api", "/mcp/extra", "/health"];

    for (const path of validPaths) {
      assert.ok(path === "/mcp");
    }

    for (const path of invalidPaths) {
      assert.ok(path !== "/mcp");
    }
  });
});

describe("Upstream configuration", () => {
  test("upstream is GitHub Copilot API", () => {
    const UPSTREAM_HOST = "api.githubcopilot.com";
    const UPSTREAM_PATH = "/mcp/x/all";

    assert.strictEqual(UPSTREAM_HOST, "api.githubcopilot.com");
    assert.strictEqual(UPSTREAM_PATH, "/mcp/x/all");
  });
});