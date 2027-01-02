// all-mcp-gateway: build a CodemodeSandbox over upstream tools with guardrails.
import { CodemodeSandbox } from "@earendil-works/pi-codemode";
import { beforeToolCallWithOverrides } from "./policy.mjs";

export const OUTPUT_CAP_CHARS = 40 * 1024; // ~10K tokens
export const MAX_WORKERS = 8;
export const DEFAULT_TIMEOUT_MS = 60_000;
export const GATE_MAX_TIMEOUT_MS = 95_000;
export const LOOPBACK_MAX_TIMEOUT_MS = 300_000;
export const MAX_CALLS = 100;

export function clampTimeoutMs(requested, { gate = false } = {}) {
  const maxMs = gate ? GATE_MAX_TIMEOUT_MS : LOOPBACK_MAX_TIMEOUT_MS;
  if (requested === undefined || requested === null || requested === "") {
    return DEFAULT_TIMEOUT_MS;
  }
  const n = Number(requested);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_TIMEOUT_MS;
  return Math.min(Math.floor(n), maxMs);
}
const MAX_CALL_LOG_CHARS = 4 * 1024;
const TRUNCATION_NOTE = "\n...[output truncated to ~10K tokens]...";
const VALUE_TRUNCATION_NOTE = "...[value truncated to ~10K tokens]...";

// Simple worker semaphore shared across sandbox instances.
let activeWorkers = 0;
const waiters = [];
function acquireSlot() {
  return new Promise((resolve) => {
    if (activeWorkers < MAX_WORKERS) {
      activeWorkers++;
      resolve(() => {
        activeWorkers--;
        drainWaiters();
      });
      return;
    }
    waiters.push(resolve);
  });
}
function drainWaiters() {
  while (waiters.length > 0 && activeWorkers < MAX_WORKERS) {
    activeWorkers++;
    const resolve = waiters.shift();
    resolve(() => {
      activeWorkers--;
      drainWaiters();
    });
  }
}

export function makeAcquireWorker() {
  return () => {
    // synchronous reservation: throw if at cap (acquireWorker is sync in pi-codemode)
    if (activeWorkers >= MAX_WORKERS) {
      throw new Error("worker cap reached (max 8)");
    }
    activeWorkers++;
    return () => {
      activeWorkers--;
    };
  };
}

function jsonLength(value) {
  try {
    const s = JSON.stringify(value);
    return typeof s === "string" ? s.length : 0;
  } catch {
    return Infinity;
  }
}

function hardCapString(s, maxChars) {
  if (typeof s !== "string" || s.length <= maxChars) return s;
  if (maxChars <= 0) return "";
  const note = "...[truncated]...";
  if (maxChars <= note.length) return s.slice(0, maxChars);
  return s.slice(0, maxChars - note.length) + note;
}

export function truncateOutput(items, capChars = OUTPUT_CAP_CHARS) {
  if (!Array.isArray(items)) return [];
  const out = [];
  let total = 0;
  let truncated = false;
  const pushNote = () => {
    const room = capChars - total;
    if (room > 0) out.push({ type: "text", text: TRUNCATION_NOTE.slice(0, room) });
    total = capChars;
    truncated = true;
  };
  for (const item of items) {
    if (truncated) break;
    if (!item || typeof item !== "object") continue;
    const remaining = capChars - total;
    if (remaining <= 0) {
      pushNote();
      break;
    }
    if (item.type === "text") {
      const text = String(item.text ?? "");
      if (text.length > remaining) {
        const budget = Math.max(0, remaining - TRUNCATION_NOTE.length);
        const tail = TRUNCATION_NOTE.slice(0, Math.min(TRUNCATION_NOTE.length, remaining - budget));
        out.push({ ...item, type: "text", text: text.slice(0, budget) + tail });
        total = capChars;
        truncated = true;
        break;
      }
      out.push({ ...item, type: "text", text });
      total += text.length;
    } else if (item.type === "image") {
      const dataLen = typeof item.data === "string" ? item.data.length : 0;
      if (dataLen > remaining) {
        out.push({ type: "text", text: "[image omitted: exceeds output cap]" });
        total = capChars;
        truncated = true;
        break;
      }
      out.push(item);
      total += dataLen;
    } else {
      out.push(item);
    }
  }
  return out;
}

// Bound a returned JSON value (`result.value`) so `return await tools.x()`
// cannot bypass the ~40KB combined cap.
export function truncateValue(value, capChars = OUTPUT_CAP_CHARS) {
  if (value === undefined) return undefined;
  let json;
  try {
    json = JSON.stringify(value);
  } catch {
    json = String(value);
  }
  if (typeof json !== "string") return value;
  if (json.length <= capChars) return value;
  if (capChars <= 0) return "";
  let text =
    json.slice(0, Math.max(0, capChars - VALUE_TRUNCATION_NOTE.length)) + VALUE_TRUNCATION_NOTE;
  // Account for JSON escaping of the returned string so its encoding fits.
  while (text.length > 0 && JSON.stringify(text).length > capChars) {
    const over = JSON.stringify(text).length - capChars;
    text = text.slice(0, Math.max(0, text.length - Math.max(over, 16)));
  }
  return text;
}

export function capCalls(calls, maxCalls = MAX_CALLS, maxChars = MAX_CALL_LOG_CHARS) {
  if (!Array.isArray(calls)) return [];
  const kept = [];
  let chars = 0;
  for (const call of calls) {
    if (kept.length >= maxCalls) break;
    const size = jsonLength(call) + 1;
    if (chars + size > maxChars) break;
    kept.push(call);
    chars += size;
  }
  const dropped = calls.length - kept.length;
  if (dropped > 0) {
    kept.push({ name: `...[${dropped} more call(s) truncated]...`, status: "ok", durationMs: 0 });
  }
  return kept;
}

export function capResult(result, capChars = OUTPUT_CAP_CHARS) {
  if (!result || typeof result !== "object") return result;
  const capped = { ...result };

  if (Array.isArray(capped.calls)) {
    capped.calls = capCalls(
      capped.calls,
      MAX_CALLS,
      Math.max(256, Math.min(MAX_CALL_LOG_CHARS, Math.floor(capChars / 4))),
    );
  }
  if (capped.error && typeof capped.error === "object") {
    capped.error = { ...capped.error };
    if (typeof capped.error.message === "string")
      capped.error.message = hardCapString(capped.error.message, 2048);
    if (typeof capped.error.stack === "string")
      capped.error.stack = hardCapString(capped.error.stack, 4096);
  }

  // storeWrites must round-trip intact, so an oversized set is dropped, not cut.
  const storeCap = Math.floor(capChars / 4);
  if (capped.storeWrites && jsonLength(capped.storeWrites) > storeCap) {
    delete capped.storeWrites;
    capped.storeWritesDropped = `store writes exceeded ${storeCap} chars and were not returned; store only small state`;
  }

  const hasValue =
    Object.prototype.hasOwnProperty.call(result, "value") && result.value !== undefined;
  if (hasValue) {
    capped.value = truncateValue(result.value, Math.max(0, Math.floor(capChars * 0.35)));
  }
  const overhead = jsonLength({ ...capped, output: [] });
  const outputBudget = Math.max(0, capChars - overhead);
  capped.output = truncateOutput(result.output || [], outputBudget);

  // Last-resort guarantee: the serialized result itself never exceeds capChars.
  while (jsonLength(capped) > capChars) {
    const excess = jsonLength(capped) - capChars;
    let trimmed = false;
    for (let i = capped.output.length - 1; i >= 0; i--) {
      const item = capped.output[i];
      if (item && item.type === "text" && item.text.length > 0) {
        const cut = Math.max(excess, 32);
        if (item.text.length <= cut) capped.output.splice(i, 1);
        else capped.output[i] = { ...item, text: item.text.slice(0, item.text.length - cut) };
        trimmed = true;
        break;
      }
      if (item && item.type === "image") {
        capped.output.splice(i, 1);
        trimmed = true;
        break;
      }
    }
    if (trimmed) continue;
    if (typeof capped.value === "string" && capped.value.length > 0) {
      const cut = Math.max(excess, 32);
      capped.value = capped.value.slice(0, Math.max(0, capped.value.length - cut));
      continue;
    }
    if (Array.isArray(capped.calls) && capped.calls.length > 1) {
      capped.calls.pop();
      continue;
    }
    break;
  }
  return capped;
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
        const decision = beforeToolCallWithOverrides({
          namespace: ns,
          tool: toolName,
          args,
          annotations: t.annotations,
          readOnlyHint: t.annotations?.readOnlyHint === true,
        });
        if (!decision.allow) {
          throw new Error(decision.reason || "denied by policy");
        }
        const result = await callToolFn(ns, toolName, args);
        return result;
      },
    };
  });
}

export function createSandbox(upstreamTools, callToolFn, { timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const tools = buildCodemodeTools(upstreamTools, callToolFn);
  const sandbox = new CodemodeSandbox({
    tools,
    timeoutMs,
    acquireWorker: makeAcquireWorker(),
  });
  return sandbox;
}

export async function runCodemode(sandbox, code, { store, signal, timeoutMs } = {}) {
  const result = await sandbox.execute(code, { store, signal, timeoutMs });
  return capResult(result);
}
