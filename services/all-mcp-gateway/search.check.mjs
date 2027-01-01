import test from "node:test";
import assert from "node:assert/strict";
import { searchTools, describeTools } from "./search.mjs";

const tools = [
  { name: "createScreen", namespace: "stitch", description: "Create a new screen" },
  { name: "listScreens", namespace: "stitch", description: "List screens" },
  { name: "memory_search", namespace: "mmx", description: "Search memory" },
];

test("search empty query returns all (filtered)", () => {
  const r = searchTools(tools, { query: "", namespace: "stitch" });
  assert.equal(r.length, 2);
});

test("search filters by query", () => {
  const r = searchTools(tools, { query: "screen" });
  assert.ok(r.length >= 2);
  assert.ok(r.some((t) => t.name === "createScreen"));
});

test("search namespace filter", () => {
  const r = searchTools(tools, { query: "search", namespace: "mmx" });
  assert.equal(r.length, 1);
  assert.equal(r[0].namespace, "mmx");
});

test("describeTools returns schemas", () => {
  const t = [
    {
      name: "createScreen",
      namespace: "stitch",
      description: "d",
      inputSchema: { type: "object" },
    },
  ];
  const r = describeTools(t, ["createScreen"]);
  assert.equal(r.length, 1);
  assert.equal(r[0].inputSchema.type, "object");
});
