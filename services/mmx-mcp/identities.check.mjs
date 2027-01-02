// Run: npm test (node --test; named .check so the repo vitest run skips it).
// Covers M-1385: cloud identity registry, AsyncLocalStorage isolation,
// fail-closed unbound writes, legacy claude-arc compatibility, mmx_identity
// list/current/use, no plaintext mag_ token leakage, and mutation helpers.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "mmx-identities-"));
const regFile = path.join(tmpDir, "identities.json");
process.env.MMX_IDENTITIES_FILE = regFile;
process.env.MULTICA_WORKSPACE_ID = "ws-moct";
process.env.MULTICA_AGENT_TOKEN = "mag_legacy_claude_arc_secret_123456";
process.env.MULTICA_AGENT_ID = "agent-arc-000";
process.env.MULTICA_TOKEN = "mul_owner_pat_secret";
process.env.MULTICA_URL = "http://127.0.0.1:1";

const ids = await import("./identities.mjs");
const writes = await import("./writes.mjs");
const idTool = ids.IDENTITY_TOOLS.find((t) => t.def.name === "identity");
const ws = { id: "ws-moct", slug: "moct" };

function resetFile() {
  try {
    fs.unlinkSync(regFile);
  } catch {}
  ids.resetRegistryCache();
}

test("legacy fallback works when registry file is absent and not via gateway", () => {
  resetFile();
  const r = ids.resolveActiveIdentity(ws);
  assert.equal(r.slug, "claude-arc");
  assert.equal(r.source, "legacy");
  assert.equal(writes.writeIdentityProblem(ws), "");
});

test("registerIdentity writes 0600 atomic JSON and redacts plaintext mag_ tokens", () => {
  resetFile();
  const soon = new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString();
  const out = ids.registerIdentity({
    slug: "gemini",
    display_name: "Gemini (Cloud)",
    provider: "google",
    mode: "created",
    workspaces: {
      "ws-moct": {
        agent_id: "11111111-1111-1111-1111-111111111111",
        agent_name: "Gemini (Cloud)",
        subtype: "external",
        token: "mag_gemini_super_secret_token_xyz",
        expires_at: soon,
      },
    },
  });
  const mode = fs.statSync(regFile).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.equal(out.slug, "gemini");
  assert.equal(out.expiring_soon, true);
  assert.equal(JSON.stringify(out).includes("mag_gemini_super_secret_token_xyz"), false);
  assert.match(out.token_prefix, /^mag_gemini/);
});

test("unbound writes fail closed once identities are registered (never fallback to Claude Arc)", () => {
  // gemini is registered from previous test
  const r = ids.resolveActiveIdentity(ws);
  assert.equal(r.slug, null);
  assert.equal(r.source, "none");
  const problem = writes.writeIdentityProblem(ws);
  assert.match(problem, /no cloud identity selected/);
  assert.match(problem, /gemini/);
  assert.match(problem, /mmx_identity/);
  assert.match(problem, /Claude Arc are not used as a fallback/);
});

test("unknown explicit identity fails closed listing registered slugs", () => {
  const problem = ids.runWithIdentity(
    { identitySlug: "nonexistent", resolutionSource: "path" },
    () => writes.writeIdentityProblem(ws),
  );
  assert.match(problem, /unknown cloud identity "nonexistent"/);
  assert.match(problem, /gemini/);
});

test("AsyncLocalStorage isolates concurrent identities safely", async () => {
  ids.registerIdentity({
    slug: "stitch-loop",
    display_name: "Stitch Loop",
    provider: "stitch",
    workspaces: {
      "ws-moct": {
        agent_id: "22222222-2222-2222-2222-222222222222",
        token: "mag_stitch_secret_token_abc",
      },
    },
  });
  const results = await Promise.all([
    ids.runWithIdentity({ identitySlug: "gemini", resolutionSource: "path" }, async () => {
      await new Promise((r) => setTimeout(r, 15));
      return ids.resolveActiveIdentity(ws).wsEntry.agent_id;
    }),
    ids.runWithIdentity({ identitySlug: "stitch-loop", resolutionSource: "path" }, async () => {
      await new Promise((r) => setTimeout(r, 5));
      return ids.resolveActiveIdentity(ws).wsEntry.agent_id;
    }),
  ]);
  assert.deepEqual(results, [
    "11111111-1111-1111-1111-111111111111",
    "22222222-2222-2222-2222-222222222222",
  ]);
});

test("mmx_identity list, current, and use work without leaking tokens", async () => {
  const listed = await idTool.run({ action: "list" }, { workspace: ws });
  assert.ok(listed.identities.some((i) => i.slug === "gemini"));
  assert.ok(listed.identities.some((i) => i.slug === "stitch-loop"));
  const json = JSON.stringify(listed);
  assert.equal(json.includes("mag_gemini_super_secret_token_xyz"), false);
  assert.equal(json.includes("mag_stitch_secret_token_abc"), false);

  const used = await idTool.run({ action: "use", identity: "gemini" }, { workspace: ws });
  assert.equal(used.active_identity, "gemini");
  assert.equal(used.agent_id, "11111111-1111-1111-1111-111111111111");
  assert.equal(used.moct_expert_id, "multica:agent:11111111-1111-1111-1111-111111111111");
  assert.equal(JSON.stringify(used).includes("mag_gemini_super_secret_token_xyz"), false);

  const cur = await ids.runWithIdentity(
    { identitySlug: "stitch-loop", resolutionSource: "path" },
    () => idTool.run({ action: "current" }, { workspace: ws }),
  );
  assert.equal(cur.active_identity, "stitch-loop");
  assert.equal(cur.resolution_source, "path");
  assert.equal(cur.valid_token, true);
});

test("rotateIdentityToken, expired token rejection, and removeIdentity work", () => {
  const past = new Date(Date.now() - 60_000).toISOString();
  ids.rotateIdentityToken("gemini", "ws-moct", {
    token: "mag_gemini_expired_token_999",
    expires_at: past,
  });
  const problem = ids.runWithIdentity({ identitySlug: "gemini", resolutionSource: "path" }, () =>
    writes.writeIdentityProblem(ws),
  );
  assert.match(problem, /expired at/);
  const rem = ids.removeIdentity("stitch-loop");
  assert.deepEqual(rem, { removed: "stitch-loop" });
  assert.equal(ids.getIdentity("stitch-loop"), null);
  assert.throws(() => ids.removeIdentity("claude-arc"), /built-in legacy/);
});

test("setDefaultIdentity resolves when no explicit identity is set", () => {
  ids.setDefaultIdentity("gemini");
  const r = ids.resolveActiveIdentity(ws);
  assert.equal(r.slug, "gemini");
  assert.equal(r.source, "default");
  ids.setDefaultIdentity(null);
});

test.after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});
