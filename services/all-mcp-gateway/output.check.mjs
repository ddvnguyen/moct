import test from "node:test";
import assert from "node:assert/strict";
import { truncateOutput, OUTPUT_CAP_CHARS } from "./codemode.mjs";

test("truncateOutput caps text", () => {
  const items = [{ type: "text", text: "a".repeat(OUTPUT_CAP_CHARS + 1000) }];
  const out = truncateOutput(items);
  const total = out.map((o) => (o.text || "").length).reduce((a, b) => a + b, 0);
  assert.ok(total <= OUTPUT_CAP_CHARS + 100);
});

test("truncateOutput keeps small output", () => {
  const items = [{ type: "text", text: "hello" }];
  const out = truncateOutput(items);
  assert.equal(out.length, 1);
  assert.equal(out[0].text, "hello");
});

test("truncateOutput handles multiple items", () => {
  const items = [{ type: "text", text: "a".repeat(OUTPUT_CAP_CHARS - 10) }, { type: "text", text: "b".repeat(100) }];
  const out = truncateOutput(items);
  assert.ok(out.length >= 1);
});
