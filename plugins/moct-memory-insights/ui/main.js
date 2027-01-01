// Context & Memory panel for com.moct.memory-insights (M-1229).
//
// Read-only. It shows MOCT memory for the open issue and the run activity the digest
// hook recorded. The issue id comes from GET /context (the host only attaches the
// issue to that call) and is sent as the top-level issue_id of the hook call, the
// same shape @multica/plugin-sdk hooks.invoke sends; it is never taken from input.
// Single script, no imports: it runs in a sandboxed frame with no credential, and
// every call goes over the host bridge.

const pending = new Map();
const port = globalThis.__multicaPluginBridgePortV2;
let sequence = 0;

if (!(port instanceof MessagePort)) throw new Error("Multica surface bridge is unavailable");
delete globalThis.__multicaPluginBridgePortV2;
port.onmessage = (message) => {
  const payload = message.data;
  if (payload?.kind === "theme") return applyTheme(payload.theme);
  const entry = pending.get(payload?.id);
  if (!entry) return;
  pending.delete(payload.id);
  if (payload.ok) entry.resolve(payload.data);
  else entry.reject(new Error(payload.error));
};
port.start();

const root = document.getElementById("root") ?? document.body;

function applyTheme(theme) {
  for (const [name, value] of Object.entries(theme ?? {})) {
    document.documentElement.style.setProperty(name, value);
  }
}

function call(method, path, body) {
  const id = `r${++sequence}`;
  return new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    port.postMessage({ id, kind: "action", method, path, body });
  });
}

function resize(height) {
  port.postMessage({ id: `resize${Date.now()}`, kind: "ui.resize", height });
}

function escapeHTML(value) {
  return String(value ?? "").replace(
    /[&<>"']/g,
    (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c],
  );
}

function render(html) {
  root.innerHTML = html;
  resize(Math.min(640, Math.max(160, root.scrollHeight + 16)));
}

function memoryRow(record) {
  const title = record.title ? escapeHTML(record.title) : `<code>${escapeHTML(record.id)}</code>`;
  return `<li><strong>${escapeHTML(record.type)}</strong> ${title}</li>`;
}

function runRow(run) {
  return `<li><code>${escapeHTML(run.task_id.slice(0, 8))}</code> ${escapeHTML(run.status)} <span class="muted">${escapeHTML(run.occurred_at)}</span></li>`;
}

function timelineRow(entry) {
  const detail =
    entry.event_type === "comment.created"
      ? `comment, ${escapeHTML(entry.length)} chars`
      : `to ${escapeHTML(entry.ref_id)}`;
  return `<li>${escapeHTML(entry.event_type)} ${detail} <span class="muted">${escapeHTML(entry.occurred_at)}</span></li>`;
}

async function load() {
  render(`<p class="muted">Loading context…</p>`);
  try {
    const context = await call("GET", "/context");
    const issueId = context?.issue?.id;
    if (typeof issueId !== "string" || issueId === "")
      throw new Error("This panel is not mounted on an issue.");
    // The host sets the hook's issue only from this top-level field.
    const result = await call("POST", `/hooks/${encodeURIComponent("task_insights_ui")}`, {
      trigger: "ui",
      issue_id: issueId,
      input: {},
    });
    if (result?.status !== "ok") throw new Error(result?.error ?? "The hook did not answer.");
    const data = result.output;
    render(`
      <h3>Memory</h3>
      ${data.memory.length ? `<ul>${data.memory.map(memoryRow).join("")}</ul>` : `<p class="muted">No active memory for this issue.</p>`}
      <h3>Runs</h3>
      ${data.runs.length ? `<ul>${data.runs.map(runRow).join("")}</ul>` : `<p class="muted">No run activity recorded yet.</p>`}
      <h3>Timeline</h3>
      ${data.timeline.length ? `<ul>${data.timeline.map(timelineRow).join("")}</ul>` : `<p class="muted">No digest entries yet.</p>`}
    `);
  } catch (error) {
    render(
      `<p class="error">Context & Memory could not reach its backend: ${escapeHTML(error.message)}</p>`,
    );
  }
}

load();
