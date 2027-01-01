import test from "node:test";
import assert from "node:assert/strict";
import {
  truncateOutput,
  truncateValue,
  capCalls,
  capResult,
  OUTPUT_CAP_CHARS,
} from "./codemode.mjs";

test("truncateOutput caps text", () => {
  const items = [{ type: "text", text: "a".repeat(OUTPUT_CAP_CHARS + 1000) }];
  const out = truncateOutput(items);
  const total = out.map((o) => (o.text || "").length).reduce((a, b) => a + b, 0);
  assert.ok(total <= OUTPUT_CAP_CHARS);
});

test("truncateOutput keeps small output", () => {
  const items = [{ type: "text", text: "hello" }];
  const out = truncateOutput(items);
  assert.equal(out.length, 1);
  assert.equal(out[0].text, "hello");
});

test("truncateOutput handles multiple items", () => {
  const items = [
    { type: "text", text: "a".repeat(OUTPUT_CAP_CHARS - 10) },
    { type: "text", text: "b".repeat(100) },
  ];
  const out = truncateOutput(items);
  assert.ok(out.length >= 1);
  assert.ok(out.map((o) => (o.text || "").length).reduce((a, b) => a + b, 0) <= OUTPUT_CAP_CHARS);
});

test("truncateOutput drops oversized image data", () => {
  const items = [{ type: "image", data: "a".repeat(OUTPUT_CAP_CHARS + 10), mimeType: "image/png" }];
  const out = truncateOutput(items);
  assert.equal(
    out.some((o) => o.type === "image"),
    false,
  );
});

test("truncateValue caps returned JSON value", () => {
  const big = { data: "x".repeat(OUTPUT_CAP_CHARS * 2) };
  const v = truncateValue(big, OUTPUT_CAP_CHARS);
  assert.equal(typeof v, "string");
  assert.ok(JSON.stringify(v).length <= OUTPUT_CAP_CHARS);
  assert.match(v, /truncated/);
});

test("capCalls caps call count and serialized size", () => {
  const calls = Array.from({ length: 5000 }, (_, i) => ({
    name: `tool_${i}`,
    status: "ok",
    durationMs: 1,
  }));
  const out = capCalls(calls);
  assert.ok(out.length <= 101);
  assert.match(out.at(-1).name, /truncated/);
  assert.ok(JSON.stringify(out).length <= 4096 + 200);
});

test("capResult caps value, calls and combined serialized size", () => {
  const result = {
    ok: true,
    value: { flood: "v".repeat(OUTPUT_CAP_CHARS * 3) },
    output: [{ type: "text", text: "o".repeat(OUTPUT_CAP_CHARS * 2) }],
    calls: Array.from({ length: 10000 }, (_, i) => ({
      name: `t_${i}`,
      status: "ok",
      durationMs: 0,
    })),
    storeWrites: { set: { k: 1 }, delete: ["old"] },
  };
  const capped = capResult(result);
  assert.ok(JSON.stringify(capped).length <= OUTPUT_CAP_CHARS);
  assert.deepEqual(capped.storeWrites, { set: { k: 1 }, delete: ["old"] });
  assert.ok(capped.calls.length <= 101);
});

test("capResult caps failed error message/stack", () => {
  const result = {
    ok: false,
    error: {
      kind: "script",
      message: "m".repeat(OUTPUT_CAP_CHARS * 2),
      stack: "s".repeat(OUTPUT_CAP_CHARS * 2),
    },
    output: [],
    calls: [],
  };
  const capped = capResult(result);
  assert.ok(JSON.stringify(capped).length <= OUTPUT_CAP_CHARS);
});

test("capResult drops oversized storeWrites", () => {
  const capped = capResult({
    ok: true,
    output: [],
    calls: [],
    storeWrites: { set: { k: "y".repeat(600_000) }, delete: [] },
  });
  assert.ok(JSON.stringify(capped).length <= OUTPUT_CAP_CHARS);
  assert.equal(capped.storeWrites, undefined);
  assert.match(capped.storeWritesDropped, /not returned/);
});
