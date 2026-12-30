import test from "node:test";
import assert from "node:assert/strict";
import { beforeToolCall, classifyTool, setPolicyOverride, clearPolicyOverrides, beforeToolCallWithOverrides } from "./policy.mjs";

test("explicit read-only namespace allowed", () => {
  for (const tool of ["search", "list_things"]) {
    const r = beforeToolCall({ namespace: "searxng", tool, args: {} });
    assert.equal(r.allow, true, tool);
  }
});

test("mmx/grafana are not implicitly read-only", () => {
  for (const [ns, tool] of [["mmx", "memory_search"], ["grafana", "query"]]) {
    const r = beforeToolCall({ namespace: ns, tool, args: {} });
    assert.equal(r.allow, false, `${ns}.${tool}`);
  }
});

test("unknown namespaces fail closed without readOnlyHint", () => {
  for (const ns of ["newupstream", "dsh2", ""]) {
    const r = beforeToolCall({ namespace: ns, tool: "get_status", args: {} });
    assert.equal(r.allow, false, ns || "(empty)");
  }
});

test("readOnlyHint allows reads in any namespace", () => {
  for (const ns of ["mmx", "grafana", "github", "termix", "newupstream"]) {
    const viaAnnotations = beforeToolCall({ namespace: ns, tool: "anything", args: {}, annotations: { readOnlyHint: true } });
    assert.equal(viaAnnotations.allow, true, `${ns} annotations`);
    const viaFlag = beforeToolCall({ namespace: ns, tool: "anything", args: {}, readOnlyHint: true });
    assert.equal(viaFlag.allow, true, `${ns} flag`);
  }
});

test("readOnlyHint: false or missing denies writes", () => {
  const r = beforeToolCall({ namespace: "mmx", tool: "create_issue", args: {}, annotations: { readOnlyHint: false } });
  assert.equal(r.allow, false);
  assert.match(r.reason, /default deny/);
});

test("termix writes denied", () => {
  const r = beforeToolCall({ namespace: "termix", tool: "run_command", args: {} });
  assert.equal(r.allow, false);
  assert.match(r.reason, /read-only/);
});

test("termix reads allowed with readOnlyHint", () => {
  const r = beforeToolCall({ namespace: "termix", tool: "list_runs", args: {}, annotations: { readOnlyHint: true } });
  assert.equal(r.allow, true);
});

test("github writes denied by default", () => {
  const r = beforeToolCall({ namespace: "github", tool: "create_issue", args: {} });
  assert.equal(r.allow, false);
});

test("github reads allowed with readOnlyHint", () => {
  const r = beforeToolCall({ namespace: "github", tool: "list_pull_requests", args: {}, annotations: { readOnlyHint: true } });
  assert.equal(r.allow, true);
});

test("policy override works", () => {
  clearPolicyOverrides();
  setPolicyOverride("github", "create_issue", true);
  const r = beforeToolCallWithOverrides({ namespace: "github", tool: "create_issue", args: {} });
  assert.equal(r.allow, true);
  clearPolicyOverrides();
  const r2 = beforeToolCallWithOverrides({ namespace: "github", tool: "create_issue", args: {} });
  assert.equal(r2.allow, false);
});

test("beforeToolCallWithOverrides forwards readOnlyHint", () => {
  const r = beforeToolCallWithOverrides({ namespace: "mmx", tool: "memory_search", annotations: { readOnlyHint: true } });
  assert.equal(r.allow, true);
});

test("classifyTool kinds", () => {
  assert.equal(classifyTool("searxng", "search"), "read");
  assert.equal(classifyTool("mmx", "memory_search", { annotations: { readOnlyHint: true } }), "read");
  assert.equal(classifyTool("mmx", "memory_search"), "unknown");
  assert.equal(classifyTool("termix", "run_command"), "write");
  assert.equal(classifyTool("github", "get_repo"), "unknown");
});

test("stitch writes are allowed; other writes stay gated", () => {
  assert.equal(beforeToolCall({ namespace: "stitch", tool: "create_project" }).allow, true);
  assert.equal(beforeToolCall({ namespace: "github", tool: "create_issue" }).allow, false);
});
