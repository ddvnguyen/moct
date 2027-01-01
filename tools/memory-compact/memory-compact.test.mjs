import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  planCompaction,
  protectionReason,
  fetchActiveRecords,
  applyCompaction,
  formatReportMarkdown,
} from "./memory-compact.mjs";

const NOW = "2027-01-01T18:00:00Z";
const OLD = "2026-11-15T00:00:00Z";
const RECENT = "2026-12-30T00:00:00Z";

function rec(overrides) {
  return {
    id: overrides.id,
    type: overrides.type ?? "convention",
    title: overrides.title ?? "Sample record",
    body: overrides.body ?? "Sample body text",
    attrs: overrides.attrs ?? null,
    home: overrides.home ?? { kind: "team", ref: "ws-1" },
    priority: overrides.priority ?? 60,
    pinned: overrides.pinned ?? false,
    status: overrides.status ?? "active",
    supersedes: overrides.supersedes ?? null,
    supersededBy: overrides.supersededBy ?? null,
    authorKind: overrides.authorKind ?? "member",
    createdAt: overrides.createdAt ?? RECENT,
    updatedAt: overrides.updatedAt ?? RECENT,
    lastUsedAt: overrides.lastUsedAt ?? null,
    useCount: overrides.useCount ?? 0,
    version: overrides.version ?? 1,
    tokens: overrides.tokens ?? 100,
  };
}

test("protects pinned, human, rule, and owner directive records", () => {
  assert.equal(protectionReason(rec({ id: "1", pinned: true })), "pinned");
  assert.equal(protectionReason(rec({ id: "2", authorKind: "human" })), "human_authored");
  assert.equal(protectionReason(rec({ id: "3", type: "rule" })), "rule_protected");
  assert.equal(
    protectionReason(rec({ id: "4", type: "decision", attrs: { decidedBy: "Owner" } })),
    "owner_decision",
  );
  assert.equal(
    protectionReason(rec({ id: "5", type: "convention", body: "Binding, Owner 2026-12-01: keep CI green." })),
    "owner_directive",
  );
  assert.equal(protectionReason(rec({ id: "6", type: "convention" })), null);
});

test("plans compaction across superseded, exact dup, near dup, run diary, and stale records", () => {
  const records = [
    // Protected: pinned duplicate must never be retired.
    rec({ id: "pin-1", title: "Deploy check", body: "Check healthz", pinned: true, tokens: 50 }),
    rec({ id: "dup-of-pin", title: "Deploy check", body: "Check healthz", updatedAt: RECENT, tokens: 50 }),
    // Superseded still marked active.
    rec({ id: "old-sup", title: "Old policy", body: "v1", supersededBy: "new-sup", tokens: 120 }),
    rec({ id: "new-sup", title: "New policy", body: "v2", supersedes: "old-sup", tokens: 120 }),
    // Near-duplicate titles in same bucket.
    rec({ id: "near-keep", title: "Wakeup create agent id returns 403 error", body: "canonical", useCount: 3, tokens: 80 }),
    rec({ id: "near-drop", title: "Wakeup create agent id returns 403", body: "dup note", useCount: 0, tokens: 70 }),
    // Dated run diary.
    rec({ id: "diary-1", title: "M-1025 turn-end router 2026-12-24: no change", body: "log", tokens: 90 }),
    // Stale task record.
    rec({ id: "stale-task", type: "task", home: { kind: "task", ref: "M-100" }, title: "Old task", updatedAt: OLD, useCount: 0, tokens: 110 }),
    // Fresh active task record kept.
    rec({ id: "fresh-task", type: "task", home: { kind: "task", ref: "M-999" }, title: "Fresh task", updatedAt: RECENT, useCount: 0, tokens: 60 }),
    // Protected owner directive even if old.
    rec({ id: "owner-dir", type: "decision", title: "Owner directive on CI", body: "Must stay green", attrs: { decidedBy: "owner" }, updatedAt: OLD, tokens: 200 }),
  ];

  const plan = planCompaction(records, { now: NOW, staleDays: 30 });
  const byId = new Map(plan.candidates.map((c) => [c.id, c]));

  assert.equal(plan.totals.activeRecords, 10);
  assert.equal(byId.has("pin-1"), false);
  assert.equal(byId.has("owner-dir"), false);
  assert.equal(byId.has("fresh-task"), false);
  assert.equal(byId.get("dup-of-pin")?.category, "exact_duplicate");
  assert.equal(byId.get("dup-of-pin")?.keepId, "pin-1");
  assert.equal(byId.get("old-sup")?.category, "superseded_ref");
  assert.equal(byId.get("old-sup")?.keepId, "new-sup");
  assert.equal(byId.get("near-drop")?.category, "near_duplicate");
  assert.equal(byId.get("near-drop")?.keepId, "near-keep");
  assert.equal(byId.get("diary-1")?.category, "run_diary");
  assert.equal(byId.get("stale-task")?.category, "stale");
  assert.equal(plan.totals.reclaimableTokens, 50 + 120 + 70 + 90 + 110);

  const md = formatReportMarkdown(plan);
  assert.match(md, /DRY-RUN/);
  assert.match(md, /440/);
});

test("fetchActiveRecords paginates and applyCompaction retracts with bearer token", async () => {
  const seen = [];
  const server = http.createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: body ? JSON.parse(body) : null });
    if (req.method === "GET") {
      const url = new URL(req.url, "http://127.0.0.1");
      if (!url.searchParams.get("cursor")) {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            results: [rec({ id: "r1", version: 2, title: "M-1 turn-end router 2026-12-24" })],
            total: 2,
            nextCursor: "1",
          }),
        );
      } else {
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            results: [rec({ id: "r2", version: 3, title: "M-2 turn-end router 2026-12-25" })],
            total: 2,
            nextCursor: null,
          }),
        );
      }
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;
  try {
    const records = await fetchActiveRecords({ baseUrl, workspaceId: "ws-1" });
    assert.equal(records.length, 2);
    const plan = planCompaction(records, { now: NOW });
    assert.equal(plan.candidates.length, 2);

    await assert.rejects(() => applyCompaction(plan, { baseUrl, workspaceId: "ws-1", token: "" }));
    const res = await applyCompaction(plan, { baseUrl, workspaceId: "ws-1", token: "tok_orch", maxActions: 1 });
    assert.equal(res.retracted.length, 1);
    assert.equal(res.skipped, 1);
    assert.equal(res.failed.length, 0);
    const post = seen.find((s) => s.method === "POST");
    assert.equal(post.auth, "Bearer tok_orch");
    assert.equal(post.body.baseVersion, 2);
  } finally {
    server.close();
  }
});
