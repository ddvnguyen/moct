/**
 * com.moct.memory-insights surface and manifest (M-1229). Runs the real panel
 * bundle against a fake host bridge port over a real MessageChannel.
 */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel, MessagePort } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";

const PLUGIN_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../plugins/moct-memory-insights",
);
const ISSUE = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

interface BridgeRequest {
  id: string;
  kind: string;
  method?: string;
  path?: string;
  body?: unknown;
  height?: number;
}

afterEach(() => {
  delete (globalThis as Record<string, unknown>)["__multicaPluginBridgePortV2"];
  delete (globalThis as Record<string, unknown>)["document"];
  delete (globalThis as Record<string, unknown>)["MessagePort"];
});

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for the panel to settle");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("memory-insights panel", () => {
  it("reads the issue from /context and sends issue_id at the top level of the ui hook call", async () => {
    const { port1, port2 } = new MessageChannel();
    const requests: BridgeRequest[] = [];
    let hookRequest: BridgeRequest | undefined;
    port2.onmessage = (event: MessageEvent<BridgeRequest>) => {
      const request = event.data;
      if (request.kind !== "action") return;
      requests.push(request);
      if (request.method === "GET" && request.path === "/context") {
        port2.postMessage({
          id: request.id,
          ok: true,
          data: {
            workspace: { id: "ws", name: "Workspace", slug: "workspace" },
            user: { id: "user", name: "User" },
            issue: { id: ISSUE, identifier: "M-1229", title: "Memory insights" },
            config: {},
            granted_net_domains: ["moct-plugin.ddvnguyen.com"],
          },
        });
      } else if (request.method === "POST" && request.path === "/hooks/task_insights_ui") {
        hookRequest = request;
        port2.postMessage({
          id: request.id,
          ok: true,
          data: {
            status: "ok",
            output: { memory: [], runs: [], timeline: [] },
            hook_key: "task_insights_ui",
            trigger: "ui",
            latency_ms: 1,
            attempts: 1,
          },
        });
      } else {
        port2.postMessage({
          id: request.id,
          ok: false,
          error: `unexpected ${request.method} ${request.path}`,
        });
      }
    };
    port2.start();

    const root = { innerHTML: "", scrollHeight: 100 };
    const style = { setProperty: () => undefined };
    const fakeDocument = {
      documentElement: { style },
      body: root,
      getElementById: () => root,
    };
    (globalThis as Record<string, unknown>)["document"] = fakeDocument;
    (globalThis as Record<string, unknown>)["MessagePort"] = MessagePort;
    (globalThis as Record<string, unknown>)["__multicaPluginBridgePortV2"] = port1;

    const mainUrl = `${pathToFileURL(path.join(PLUGIN_DIR, "ui/main.js")).href}?test=${Date.now()}`;
    await import(mainUrl);
    await waitFor(() => root.innerHTML.includes("Timeline"));

    expect(requests.map((request) => `${request.method} ${request.path}`)).toEqual([
      "GET /context",
      "POST /hooks/task_insights_ui",
    ]);
    expect(hookRequest?.body).toEqual({ trigger: "ui", issue_id: ISSUE, input: {} });
    expect(root.innerHTML).toContain("No active memory for this issue.");
    port1.close();
    port2.close();
  });
});

describe("memory-insights manifest", () => {
  it("declares the moct-memory skill resource and the skill covers only the two MCP tools", () => {
    const manifest = JSON.parse(
      readFileSync(path.join(PLUGIN_DIR, "multica.plugin.json"), "utf8"),
    ) as {
      contributes: { resources?: { type: string; key: string; entry: string }[] };
    };
    expect(manifest.contributes.resources).toEqual([
      { type: "skill", key: "moct-memory", entry: "skills/moct-memory/SKILL.md" },
    ]);
    const content = readFileSync(path.join(PLUGIN_DIR, "skills/moct-memory/SKILL.md"), "utf8");
    expect(content).toMatch(/^---\nname: moct-memory\ndescription: .+\n---\n/);
    expect([...new Set(content.match(/\bmemory_[a-z_]+\b/g) ?? [])].sort()).toEqual([
      "memory_get",
      "memory_inject",
    ]);
  });
});
