import test from "node:test";
import assert from "node:assert/strict";
import { beforeToolCall, classifyTool, setPolicyOverride, clearPolicyOverrides, beforeToolCallWithOverrides } from "./policy.mjs";

test("read-only namespaces allowed", () => {
  for (const ns of ["stitch", "mmx", "grafana", "searxng"]) {
    const r = beforeToolCall({ namespace: ns, tool: "list_things", args: {} });
    assert.equal(r.allow, true, ns);
  }
});

test("termix writes denied", () => {
  const r = beforeToolCall({ namespace: "termix", tool: "run_command", args: {} });
  assert.equal(r.allow, false);
  assert.match(r.reason, /read-only/);
});

test("termix reads allowed", () => {
  const r = beforeToolCall({ namespace: "termix", tool: "list_runs", args: {} });
  assert.equal(r.allow, true);
});

test("github writes denied by default", () => {
  const r = beforeToolCall({ namespace: "github", tool: "create_issue", args: {} });
  assert.equal(r.allow, false);
});

test("github reads allowed", () => {
  const r = beforeToolCall({ namespace: "github", tool: "list_pull_requests", args: {} });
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

test("classifyTool kinds", () => {
  assert.equal(classifyTool("stitch", "createScreen"), "read");
  assert.equal(classifyTool("termix", "run_command"), "write");
  assert.equal(classifyTool("github", "get_repo"), "read");
});
