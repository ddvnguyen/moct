// all-mcp-gateway: connect to upstream MCP servers via @earendil-works/pi-mcp.
import { McpClient, StreamableHttpTransport, StdioTransport } from "@earendil-works/pi-mcp";

export class UpstreamManager {
  constructor() {
    this.clients = new Map(); // namespace -> { client, tools: [] }
  }

  async connectOne(namespace, entry) {
    const transport = buildTransport(entry);
    const client = new McpClient({ name: "all-mcp-gateway", version: "0.1.0" });
    await client.connect(transport);
    const tools = await client.listTools();
    const normalized = (tools || []).map((t) => ({
      name: t.name,
      namespace,
      description: t.description || "",
      inputSchema: t.inputSchema,
      outputSchema: t.outputSchema,
      annotations: t.annotations,
      _client: client,
    }));
    this.clients.set(namespace, { client, transport, tools: normalized, entry });
    return normalized;
  }

  async connectAll(config) {
    const servers = (config && config.mcpServers) || {};
    const results = [];
    for (const [ns, entry] of Object.entries(servers)) {
      try {
        const tools = await this.connectOne(ns, entry);
        results.push({ namespace: ns, ok: true, count: tools.length });
      } catch (err) {
        console.error(`upstream ${ns} connect failed:`, err?.message || err);
        results.push({ namespace: ns, ok: false, error: err?.message || String(err) });
      }
    }
    return results;
  }

  async reconnectAll(config) {
    // close existing
    for (const [ns, { client }] of this.clients) {
      try { await client.close(); } catch {}
    }
    this.clients.clear();
    return this.connectAll(config);
  }

  allTools() {
    const out = [];
    for (const [ns, { tools }] of this.clients) {
      for (const t of tools) out.push(t);
    }
    return out;
  }

  getClient(namespace) {
    const c = this.clients.get(namespace);
    return c ? c.client : null;
  }

  async callTool(namespace, toolName, args) {
    const c = this.clients.get(namespace);
    if (!c) throw new Error(`unknown upstream namespace: ${namespace}`);
    return c.client.callTool(toolName, args || {});
  }

  async close() {
    for (const [ns, { client }] of this.clients) {
      try { await client.close(); } catch {}
    }
    this.clients.clear();
  }
}

function buildTransport(entry) {
  if (!entry || typeof entry !== "object") throw new Error("invalid upstream entry");
  const transportType = entry.transport || (entry.url ? "streamable-http" : "stdio");
  if (transportType === "streamable-http" || transportType === "http") {
    if (!entry.url) throw new Error("upstream url required");
    const headers = { ...(entry.headers || {}) };
    return new StreamableHttpTransport({ url: entry.url, headers });
  }
  if (transportType === "stdio") {
    if (!entry.command) throw new Error("upstream command required");
    return new StdioTransport({ command: entry.command, args: entry.args || [], env: entry.env });
  }
  throw new Error(`unknown transport: ${transportType}`);
}
