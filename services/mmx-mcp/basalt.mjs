// Basalt (local LLM) read-only inspection for mmx-mcp.
//
// One no-argument tool: basalt_health. It queries the Basalt server's public
// /health endpoint and the OpenAI-compatible /v1/models endpoint over the
// tailnet and reports model, loaded/loading state and max context. Version and
// VRAM reporting are deferred to M-1185 (live /health and /v1/models expose
// no version field).
// No mutations: it never starts, stops or swaps models. The tool-call canary
// (a 1-shot tool-call smoke test) stays an operator script, not a Gemini tool,
// because it spends GPU.
//
// Configuration:
//   BASALT_URL  base URL of the Basalt server (default http://127.0.0.1:8085)
//   BASALT_API_KEY optional bearer token for /v1/models (Basalt may require one)
//   BASALT_TIMEOUT_MS request timeout (default 5000)
const RO = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};
const obj = (properties = {}, required = []) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

function baseUrl() {
  return (process.env.BASALT_URL || process.env.BASALT_BASE_URL || "http://127.0.0.1:8085").replace(
    /\/+$/,
    "",
  );
}
function timeoutMs() {
  const n = Number(process.env.BASALT_TIMEOUT_MS || 5000);
  return Number.isFinite(n) && n > 0 ? n : 5000;
}
function apiKey() {
  return process.env.BASALT_API_KEY || process.env.BASALT_TOKEN || "";
}

async function fetchJson(url, { auth = false } = {}) {
  const headers = { Accept: "application/json" };
  const key = apiKey();
  if (auth && key) headers.Authorization = `Bearer ${key}`;
  const res = await fetch(url, {
    method: "GET",
    headers,
    signal: AbortSignal.timeout(timeoutMs()),
  });
  const text = await res.text();
  let body = null;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    body = text;
  }
  if (!res.ok) {
    const err = new Error(
      `Basalt returned HTTP ${res.status} for ${url}: ${String(text).slice(0, 200)}`,
    );
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

export async function basaltHealth() {
  const base = baseUrl();
  const result = { url: base, health: null, models: null, ok: false };
  // /health is public.
  try {
    result.health = await fetchJson(`${base}/health`);
  } catch (err) {
    result.health_error = err.message;
  }
  // /v1/models may require an API key.
  try {
    result.models = await fetchJson(`${base}/v1/models`, { auth: true });
  } catch (err) {
    result.models_error = err.message;
  }
  result.ok = result.health?.status === "ok";
  // Surface a compact version/model summary when present.
  const health = result.health || {};
  const models = result.models || {};
  const modelList = Array.isArray(models.data)
    ? models.data
    : Array.isArray(models.models)
      ? models.models
      : [];
  result.summary = {
    status: health.status ?? null,
    model: health.model ?? modelList[0]?.id ?? null,
    loaded: health.loaded ?? null,
    loading: health.loading ?? null,
    max_context: health.max_context ?? null,
    percent: health.percent ?? null,
    models: modelList.map((m) => m.id).filter(Boolean),
    version: health.version ?? models.version ?? null,
  };
  return result;
}

const TOOL_DEF = {
  name: "basalt_health",
  title: "Basalt health",
  description:
    "Read-only Basalt (local LLM, basalt/qwen4-35b-a3b) health, loaded/loading state and available models (/v1/models) over the tailnet. No arguments. Never starts, stops or swaps models.",
  inputSchema: obj(),
  annotations: RO,
};

export const BASALT_TOOLS = [{ def: TOOL_DEF, run: () => basaltHealth() }];

// Aliases for compatibility with possible callers/tests.
export const BASALT_HEALTH_TOOLS = BASALT_TOOLS;
export const basaltTools = BASALT_TOOLS;
export const basalt_health = basaltHealth;
