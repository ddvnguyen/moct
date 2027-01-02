import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  MAX_ACTIVITY_TEXT_CHARS,
  MAX_MESSAGE_BYTES,
  SEND_RATE_MINUTE_MS,
  createStitchActionsServer,
  createStitchClient,
  validateSegment,
} from "./stitch-actions.mjs";

const WS = "ws-test-1";
const KEY = "super-secret-stitch-key-12345";

function jsonResp(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

test("validateSegment accepts safe IDs and rejects traversal or separators", () => {
  assert.equal(validateSegment("abc-123_XYZ.1", "id"), "abc-123_XYZ.1");
  for (const bad of ["", "  ", ".", "..", "../foo", "a/b", "a?x=1", "a#frag", "a%2fb", "a b"]) {
    assert.throws(() => validateSegment(bad, "id"), /invalid id/, JSON.stringify(bad));
  }
});

test("dryRun sends no write request for start_task, send_message, and insight_action", async () => {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, method: init.method || "GET", body: init.body });
    if (url.endsWith(`/workspaces/${WS}/assessments/sol-1`)) {
      return jsonResp(200, { title: "Fix login bug", taskCreated: false });
    }
    if (url.includes(`/workspaces/${WS}/tasks`)) {
      return jsonResp(200, { tasks: [] });
    }
    throw new Error(`unexpected fetch: ${init.method} ${url}`);
  };
  const client = createStitchClient({ apiKey: KEY, defaultWorkspace: WS, fetchImpl });

  const startDry = await client.startTask({ solutionId: "sol-1", dryRun: true });
  assert.equal(startDry.dryRun, true);
  assert.equal(startDry.method, "POST");
  assert.equal(startDry.url, `https://stitch.googleapis.com/v2alpha/workspaces/${WS}/tasks`);
  assert.deepEqual(startDry.body, {
    title: "Fix login bug",
    assessment: "sol-1",
  });

  const msgDry = await client.sendMessage({ taskId: "task-1", content: "hello", dryRun: true });
  assert.equal(msgDry.dryRun, true);
  assert.equal(msgDry.method, "POST");
  assert.equal(
    msgDry.url,
    `https://stitch.googleapis.com/v2alpha/workspaces/${WS}/tasks/task-1/activities`,
  );
  assert.deepEqual(msgDry.body, { userMessaged: { userMessage: "hello" } });

  const undismissDry = await client.insightAction({
    insightId: "ins-1",
    action: "undismiss",
    dryRun: true,
  });
  assert.equal(undismissDry.dryRun, true);
  assert.equal(undismissDry.method, "POST");
  assert.equal(
    undismissDry.url,
    `https://stitch.googleapis.com/v2alpha/workspaces/${WS}/insights/ins-1:undismiss`,
  );
  assert.deepEqual(undismissDry.body, {});

  const markReadDry = await client.insightAction({
    insightId: "ins-1",
    action: "markAsRead",
    dryRun: true,
  });
  assert.equal(markReadDry.dryRun, true);
  assert.equal(
    markReadDry.url,
    `https://stitch.googleapis.com/v2alpha/workspaces/${WS}/insights/ins-1/setReadStatus`,
  );
  assert.deepEqual(markReadDry.body, { read: true });

  assert.ok(
    calls.every((c) => c.method === "GET"),
    `expected only GETs during dryRun, got: ${calls.map((c) => c.method).join(", ")}`,
  );
});

test("start_task refuses when solution has taskCreated", async () => {
  const fetchImpl = async () => jsonResp(200, { title: "Already done", taskCreated: true });
  const client = createStitchClient({ apiKey: KEY, defaultWorkspace: WS, fetchImpl });
  await assert.rejects(() => client.startTask({ solutionId: "sol-1" }), /taskCreated/);
});

test("start_task duplicate guard paginates all tasks and compares last path segment", async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith("/assessments/sol-2")) {
      return jsonResp(200, { title: "Sol 2", taskCreated: false });
    }
    if (url.includes("pageToken=page2")) {
      return jsonResp(200, {
        tasks: [
          // Bare assessment ID returned by raw REST
          { name: `workspaces/${WS}/tasks/t-active`, assessment: "sol-2", state: "RUNNING" },
        ],
      });
    }
    return jsonResp(200, {
      tasks: [
        { name: `workspaces/${WS}/tasks/t-failed`, assessment: "sol-2", state: "FAILED" },
        {
          name: `workspaces/${WS}/tasks/t-arch`,
          assessment: `workspaces/${WS}/assessments/sol-2`,
          archived: true,
          state: "COMPLETED",
        },
      ],
      nextPageToken: "page2",
    });
  };
  const client = createStitchClient({ apiKey: KEY, defaultWorkspace: WS, fetchImpl });
  await assert.rejects(() => client.startTask({ solutionId: "sol-2" }), /duplicate task refused/);
});

test("start_task ignores FAILED and archived tasks and sends bare assessment ID", async () => {
  let sentBody = null;
  const fetchImpl = async (url, init = {}) => {
    if (init.method === "POST") {
      sentBody = JSON.parse(init.body);
      return jsonResp(200, { name: `workspaces/${WS}/tasks/t-new`, state: "PENDING" });
    }
    if (url.endsWith("/assessments/sol-3")) {
      return jsonResp(200, { title: "Sol 3", taskCreated: false });
    }
    return jsonResp(200, {
      tasks: [
        { name: "t-old", assessment: "sol-3", state: "FAILED" },
        { name: "t-arch", assessment: "sol-3", state: "ARCHIVED" },
      ],
    });
  };
  const client = createStitchClient({ apiKey: KEY, defaultWorkspace: WS, fetchImpl });
  const res = await client.startTask({ solutionId: "sol-3" });
  assert.deepEqual(sentBody, { title: "Sol 3", assessment: "sol-3" });
  assert.deepEqual(res, { taskId: "t-new", state: "PENDING" });
});

test("start_task in-flight lock blocks concurrent calls for same solution", async () => {
  let release;
  const gate = new Promise((r) => {
    release = r;
  });
  const fetchImpl = async (url, init = {}) => {
    if (url.endsWith("/assessments/sol-lock")) {
      await gate;
      return jsonResp(200, { title: "Locked" });
    }
    if (init.method === "POST") {
      return jsonResp(200, { name: "t-locked", state: "RUNNING" });
    }
    return jsonResp(200, { tasks: [] });
  };
  const client = createStitchClient({ apiKey: KEY, defaultWorkspace: WS, fetchImpl });
  const first = client.startTask({ solutionId: "sol-lock" });
  await assert.rejects(() => client.startTask({ solutionId: "sol-lock" }), /already in flight/);
  release();
  const res = await first;
  assert.deepEqual(res, { taskId: "t-locked", state: "RUNNING" });
});

test("send_message enforces 8 KB cap, 1/60s, and 10/hr rate limits", async () => {
  let clock = 1_000_000;
  const fetchImpl = async (url) => {
    assert.ok(
      url.endsWith(`/workspaces/${WS}/tasks/t-1/activities`),
      `must use activities route, got ${url}`,
    );
    return jsonResp(200, { name: "act-1" });
  };
  const client = createStitchClient({
    apiKey: KEY,
    defaultWorkspace: WS,
    fetchImpl,
    now: () => clock,
  });

  await assert.rejects(
    () => client.sendMessage({ taskId: "t-1", content: "a".repeat(MAX_MESSAGE_BYTES + 1) }),
    /8 KB/,
  );

  // dryRun does not consume rate limit
  await client.sendMessage({ taskId: "t-1", content: "dry", dryRun: true });

  await client.sendMessage({ taskId: "t-1", content: "msg 1" });
  clock += 10_000;
  await assert.rejects(() => client.sendMessage({ taskId: "t-1", content: "too soon" }), /60 sec/);

  for (let i = 2; i <= 10; i++) {
    clock += SEND_RATE_MINUTE_MS;
    await client.sendMessage({ taskId: "t-1", content: `msg ${i}` });
  }
  clock += SEND_RATE_MINUTE_MS;
  await assert.rejects(
    () => client.sendMessage({ taskId: "t-1", content: "msg 11" }),
    /10 messages per hour/,
  );
});

test("get_task caps and truncates activity text and errors never leak API key", async () => {
  const fetchImpl = async (url) => {
    if (url.includes("/tasks/bad-key")) {
      return jsonResp(403, {
        error: {
          status: "PERMISSION_DENIED",
          message: `bad key ${KEY}`,
          details: [{ "@type": "type.googleapis.com/google.rpc.BadRequest", field: `key=${KEY}` }],
        },
      });
    }
    if (url.includes("/activities")) {
      return jsonResp(200, {
        activities: [
          { agentMessaged: { agentMessage: "x".repeat(MAX_ACTIVITY_TEXT_CHARS + 500) } },
          { userMessaged: { userMessage: "short" } },
        ],
      });
    }
    return jsonResp(200, { name: `workspaces/${WS}/tasks/t-1`, state: "COMPLETED" });
  };
  const client = createStitchClient({ apiKey: KEY, defaultWorkspace: WS, fetchImpl });

  const task = await client.getTask({ taskId: "t-1", includeActivities: true, limit: 1 });
  assert.equal(task.activities.length, 1);
  assert.equal(task.activitiesTruncated, true);
  assert.equal(task.activities[0].agentMessaged.agentMessage.length, MAX_ACTIVITY_TEXT_CHARS);

  await assert.rejects(
    () => client.getTask({ taskId: "bad-key" }),
    (err) => {
      assert.equal(err.httpStatus, 403);
      assert.equal(err.googleStatus, "PERMISSION_DENIED");
      assert.ok(!err.message.includes(KEY), "error must never leak API key");
      assert.ok(err.message.includes("[REDACTED]"));
      assert.ok(Array.isArray(err.details) && err.details.length === 1);
      assert.equal(err.details[0].field, "key=[REDACTED]");
      return true;
    },
  );
});

test("MCP server exposes all 6 tools with readOnlyHint on read tools", async () => {
  const fetchImpl = async () => jsonResp(200, { tasks: [] });
  const server = createStitchActionsServer({ apiKey: KEY, defaultWorkspace: WS, fetchImpl });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(ct);

  const res = await client.listTools();
  const names = res.tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "get_investigation_report",
    "get_task",
    "insight_action",
    "list_tasks",
    "send_message",
    "start_task",
  ]);
  for (const ro of ["list_tasks", "get_task", "get_investigation_report"]) {
    assert.equal(res.tools.find((t) => t.name === ro).annotations?.readOnlyHint, true, ro);
  }
  const callRes = await client.callTool({ name: "list_tasks", arguments: {} });
  assert.deepEqual(JSON.parse(callRes.content[0].text), { tasks: [] });

  await client.close();
  await server.close();
});
