// all-mcp-gateway: build a CodemodeSandbox over upstream tools with guardrails.
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { beforeToolCallWithOverrides } from "./policy.mjs";

export const OUTPUT_CAP_CHARS = 40 * 1024; // ~10K tokens
export const MAX_WORKERS = 8;
export const DEFAULT_TIMEOUT_MS = 60_000;

// Simple worker semaphore shared across sandbox instances.
let activeWorkers = 0;
const waiters = [];
function acquireSlot() {
  return new Promise((resolve) => {
    if (activeWorkers < MAX_WORKERS) {
      activeWorkers++;
      resolve(() => { activeWorkers--; drainWaiters(); });
      return;
    }
    waiters.push(resolve);
  });
}
function drainWaiters() {
  while (waiters.length > 0 && activeWorkers < MAX_WORKERS) {
    activeWorkers++;
    const resolve = waiters.shift();
    resolve(() => { activeWorkers--; drainWaiters(); });
  }
}

export function makeAcquireWorker() {
  let release = null;
  return () => {
    // synchronous reservation: throw if at cap (acquireWorker is sync in pi-codemode)
    if (activeWorkers >= MAX_WORKERS) {
      throw new Error("worker cap reached (max 8)");
    }
    activeWorkers++;
    const rel = () => { activeWorkers--; };
    // schedule drain on next microtask not needed; release on worker exit handled by sandbox
    return rel;
  };
}

export function truncateOutput(items) {
  const out = [];
  let total = 0;
  for (const item of items) {
    if (item.type === "text") {
      const remaining = OUTPUT_CAP_CHARS - total;
      if (remaining <= 0) {
        out.push({ type: "text", text: "\n...[output truncated to ~10K tokens]..." });
        break;
      }
      if (item.text.length > remaining) {
        out.push({ type: "text", text: item.text.slice(0, remaining) + "\n...[output truncated to ~10K tokens]..." });
        total = OUTPUT_CAP_CHARS;
        break;
      }
      out.push(item);
      total += item.text.length;
    } else {
      out.push(item);
    }
  }
  return out;
}

export function buildCodemodeTools(upstreamTools, callToolFn) {
  return upstreamTools.map((t) => {
    const ns = t.namespace;
    const toolName = t.name;
    const codename = `${ns}_${toolName}`.replace(/[^A-Za-z0-9_]/g, "_");
    return {
      name: codename,
      description: t.description || `${ns}.${toolName}`,
      inputSchema: t.inputSchema || { type: "object" },
      outputSchema: t.outputSchema,
      async execute(args, context) {
        const decision = beforeToolCallWithOverrides({ namespace: ns, tool: toolName, args });
        if (!decision.allow) {
          throw new Error(decision.reason || "denied by policy");
        }
        const result = await callToolFn(ns, toolName, args);
        return result;
      },
    };
  });
}

export function createSandbox(upstreamTools, callToolFn) {
  const tools = buildCodemodeTools(upstreamTools, callToolFn);
  const sandbox = new CodemodeSandbox({
    tools,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    acquireWorker: makeAcquireWorker(),
  });
  return sandbox;
}

export async function runCodemode(sandbox, code, { store, signal, timeoutMs } = {}) {
  const result = await sandbox.execute(code, { store, signal, timeoutMs });
  if (result && result.ok && Array.isArray(result.output)) {
    result.output = truncateOutput(result.output);
  }
  if (result && !result.ok && Array.isArray(result.output)) {
    result.output = truncateOutput(result.output);
  }
  return result;
}
