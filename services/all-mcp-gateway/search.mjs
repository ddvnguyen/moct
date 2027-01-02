// all-mcp-gateway: keyword/fuzzy search over connected upstream tools.
export function normalizeTool(t) {
  return {
    name: t.name,
    namespace: t.namespace,
    description: t.description || "",
  };
}

export function searchTools(tools, { query = "", namespace } = {}) {
  const q = String(query || "")
    .trim()
    .toLowerCase();
  const ns = namespace ? String(namespace).toLowerCase() : null;
  const out = [];
  for (const t of tools) {
    if (ns && String(t.namespace).toLowerCase() !== ns) continue;
    if (!q) {
      out.push(normalizeTool(t));
      continue;
    }
    const haystack = `${t.name} ${t.namespace} ${t.description || ""}`.toLowerCase();
    // simple scoring: exact name match > prefix > substring > token
    let score = 0;
    const nameLc = String(t.name).toLowerCase();
    if (nameLc === q) score += 100;
    else if (nameLc.startsWith(q)) score += 50;
    else if (nameLc.includes(q)) score += 25;
    if (haystack.includes(q)) score += 10;
    // token-level
    for (const tok of q.split(/\s+/)) {
      if (tok && haystack.includes(tok)) score += 5;
    }
    if (score > 0) out.push({ ...normalizeTool(t), _score: score });
  }
  out.sort((a, b) => (b._score || 0) - (a._score || 0));
  return out.map(({ _score, ...rest }) => rest);
}

export function describeTools(tools, names) {
  const wanted = new Set((names || []).map((n) => String(n)));
  const out = [];
  for (const t of tools) {
    const key = `${t.namespace}.${t.name}`; // namespace.tool
    // accept either "namespace_tool" or "namespace.tool" or raw name
    if (wanted.has(t.name) || wanted.has(key) || wanted.has(`${t.namespace}_${t.name}`)) {
      out.push({
        name: t.name,
        namespace: t.namespace,
        description: t.description || "",
        inputSchema: t.inputSchema || { type: "object" },
        outputSchema: t.outputSchema,
        annotations: t.annotations,
      });
    }
  }
  return out;
}
