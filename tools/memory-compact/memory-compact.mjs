#!/usr/bin/env node
/**
 * MOCT team memory compaction helper (M-1333).
 *
 * Dry-run by default: scans active MOCT memory records (either from the live
 * /team/v1/memory API or an offline JSON snapshot via --input) and identifies
 * duplicates, superseded records, dated run diaries/probes, and stale
 * task/team records while strictly preserving pinned records, human-authored
 * records, rules, and Owner directives.
 *
 * Usage:
 *   node tools/memory-compact/memory-compact.mjs [options]
 *
 * Options:
 *   --base-url <url>        MOCT backend base URL (env: MOCT_BASE_URL)
 *   --workspace <id>        Workspace ID (env: MOCT_WORKSPACE_ID)
 *   --expert <id>           Reader expert ID (env: MOCT_EXPERT_ID, default: "-")
 *   --token <tok>           MOCT bearer token for --apply (env: MOCT_TEAM_TOKEN)
 *   --input <file>          Offline JSON file (array, {results:[]}, or {records:[]})
 *   --stale-days <n>        Idle days for stale candidates (default: 30)
 *   --max-stale-uses <n>    Max useCount for stale candidates (default: 0)
 *   --near-threshold <f>    Title Jaccard similarity for near duplicates (default: 0.7)
 *   --include-decisions     Allow stale detection on unpinned non-owner decisions
 *   --include-rules         Allow duplicate/superseded detection on unpinned non-owner rules
 *   --include-diary         Allow --apply to retract title-matched run_diary records (report-only by default)
 *   --include-near          Allow --apply to retract title-only near_duplicate matches (report-only by default)
 *   --max-actions <n>       Cap records retracted when --apply is set
 *   --apply                 Retract candidate records via POST /team/v1/memory/:id/retract
 *   --json                  Emit structured JSON report instead of Markdown
 *   --now <iso>             Override current timestamp (for deterministic runs/tests)
 *   -h, --help              Show this help
 */
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const PAGE_LIMIT = 20; // TeamMemoryStore.search enforces 1..20
const DEFAULT_STALE_DAYS = 30;
const DEFAULT_NEAR_THRESHOLD = 0.7;
const DAY_MS = 24 * 60 * 60 * 1000;

const RUN_DIARY_PATTERNS = [
  /\bturn-end router\b/i,
  /\blead(?:er)? checkup\b/i,
  /\bprobe sentinel\b/i,
  /\blive check from\b/i,
  /\bendpoint check from\b/i,
];

const OWNER_DIRECTIVE_PATTERNS = [
  /\bowner\s+(?:directive|decision|approved|binding)\b/i,
  /\bbinding,\s*owner\b/i,
];

export function estimateTokens(text) {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 3);
}

export function recordTokens(record) {
  if (typeof record.tokens === "number" && Number.isFinite(record.tokens) && record.tokens >= 0) {
    return Math.round(record.tokens);
  }
  return estimateTokens(`${record.title ?? ""}\n${record.body ?? ""}`);
}

/** Same normalization as TeamMemoryStore dedupeKey (src/team-room/memory.ts). */
export function dedupeKey(title, body) {
  return `${title ?? ""}\n${body ?? ""}`.toLowerCase().replace(/\s+/g, " ").trim();
}

export function titleWords(title) {
  return new Set(
    String(title ?? "")
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length >= 3),
  );
}

export function titleJaccard(a, b) {
  const wa = titleWords(a);
  const wb = titleWords(b);
  if (wa.size === 0 || wb.size === 0) return 0;
  let shared = 0;
  for (const w of wa) if (wb.has(w)) shared += 1;
  return shared / (wa.size + wb.size - shared);
}

/**
 * Returns the protection reason string if a record must never be retired by
 * automated compaction, or null if it is eligible for inspection.
 */
export function protectionReason(record, opts = {}) {
  if (record.pinned === true || Number(record.pinned) === 1) return "pinned";
  if (record.authorKind === "human") return "human_authored";
  const decidedBy = String(record.attrs?.decidedBy ?? "").toLowerCase();
  if (decidedBy.includes("owner")) return "owner_decision";
  const text = `${record.title ?? ""}\n${record.body ?? ""}`;
  if (OWNER_DIRECTIVE_PATTERNS.some((re) => re.test(text))) return "owner_directive";
  if (record.type === "rule" && !opts.includeRules) return "rule_protected";
  return null;
}

/** Compare two records so the higher-value canonical record sorts first. */
function compareCanonical(a, b) {
  const pinDiff = Number(Boolean(b.pinned)) - Number(Boolean(a.pinned));
  if (pinDiff !== 0) return pinDiff;
  const humanDiff = Number(b.authorKind === "human") - Number(a.authorKind === "human");
  if (humanDiff !== 0) return humanDiff;
  const prioDiff = (Number(b.priority) || 0) - (Number(a.priority) || 0);
  if (prioDiff !== 0) return prioDiff;
  const useDiff = (Number(b.useCount) || 0) - (Number(a.useCount) || 0);
  if (useDiff !== 0) return useDiff;
  const updatedDiff = String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? ""));
  if (updatedDiff !== 0) return updatedDiff;
  return String(a.id ?? "").localeCompare(String(b.id ?? ""));
}

function lastActivityMs(record) {
  const u = Date.parse(record.updatedAt ?? record.createdAt ?? "");
  const l = Date.parse(record.lastUsedAt ?? "");
  const vals = [u, l].filter((n) => Number.isFinite(n));
  return vals.length > 0 ? Math.max(...vals) : NaN;
}

/**
 * Pure planner: analyze active records and return a compaction plan without
 * performing any network or storage writes.
 */
export function planCompaction(records, opts = {}) {
  const staleDays = Number.isFinite(opts.staleDays) ? opts.staleDays : DEFAULT_STALE_DAYS;
  const maxStaleUses = Number.isFinite(opts.maxStaleUses) ? opts.maxStaleUses : 0;
  const nearThreshold = Number.isFinite(opts.nearThreshold)
    ? opts.nearThreshold
    : DEFAULT_NEAR_THRESHOLD;
  const includeDecisions = Boolean(opts.includeDecisions);
  const includeRules = Boolean(opts.includeRules);
  const nowMs = opts.now ? Date.parse(opts.now) : Date.now();
  const staleCutoffMs = nowMs - staleDays * DAY_MS;

  const active = records.filter((r) => (r.status ?? "active") === "active");
  const totalTokens = active.reduce((sum, r) => sum + recordTokens(r), 0);

  // Build set of IDs explicitly superseded by another active record.
  const supersededByMap = new Map();
  for (const r of active) {
    if (r.supersedes) supersededByMap.set(r.supersedes, r.id);
    if (r.supersededBy) supersededByMap.set(r.id, r.supersededBy);
  }

  const protectedRecords = [];
  const keptIds = new Set();
  const candidatesById = new Map();
  const addCandidate = (record, category, reason, keepId = null) => {
    if (candidatesById.has(record.id) || keptIds.has(record.id)) return;
    const prot = protectionReason(record, { includeRules });
    if (prot !== null) return;
    candidatesById.set(record.id, {
      id: record.id,
      version: record.version ?? 1,
      type: record.type,
      home: record.home ? `${record.home.kind}:${record.home.ref}` : "unknown",
      title: record.title ?? "",
      tokens: recordTokens(record),
      category,
      reason,
      keepId,
    });
  };

  for (const r of active) {
    const prot = protectionReason(r, { includeRules });
    if (prot !== null) {
      protectedRecords.push({
        id: r.id,
        type: r.type,
        reason: prot,
        tokens: recordTokens(r),
        title: r.title ?? "",
      });
    }
  }

  // 1. Superseded records still marked active.
  for (const r of active) {
    const replacement = supersededByMap.get(r.id);
    if (replacement) {
      keptIds.add(replacement);
      addCandidate(r, "superseded_ref", `superseded by ${replacement}`, replacement);
    }
  }

  // 2. Exact duplicates (same type + home.kind + home.ref + folded title/body).
  const byDedupeKey = new Map();
  for (const r of active) {
    if (candidatesById.has(r.id)) continue;
    const textKey = dedupeKey(r.title, r.body);
    if (!textKey) continue;
    const key = `${r.type ?? ""}\0${r.home?.kind ?? ""}\0${r.home?.ref ?? ""}\0${textKey}`;
    if (!byDedupeKey.has(key)) byDedupeKey.set(key, []);
    byDedupeKey.get(key).push(r);
  }
  for (const group of byDedupeKey.values()) {
    if (group.length < 2) continue;
    group.sort(compareCanonical);
    const keep = group[0];
    keptIds.add(keep.id);
    for (const dup of group.slice(1)) {
      addCandidate(dup, "exact_duplicate", `exact duplicate of ${keep.id}`, keep.id);
    }
  }

  // 3. Near duplicates within the same (type, home.kind, home.ref) bucket.
  // Title-only near matches are report-only in --apply unless --include-near is set.
  const byBucket = new Map();
  for (const r of active) {
    if (candidatesById.has(r.id)) continue;
    const bucket = `${r.type ?? ""}\0${r.home?.kind ?? ""}\0${r.home?.ref ?? ""}`;
    if (!byBucket.has(bucket)) byBucket.set(bucket, []);
    byBucket.get(bucket).push(r);
  }
  for (const group of byBucket.values()) {
    if (group.length < 2) continue;
    group.sort(compareCanonical);
    const kept = [];
    for (const r of group) {
      const words = titleWords(r.title);
      if (words.size < 3) {
        kept.push(r);
        continue;
      }
      const match = kept.find((k) => titleJaccard(k.title, r.title) >= nearThreshold);
      if (match) {
        const score = titleJaccard(match.title, r.title).toFixed(2);
        keptIds.add(match.id);
        addCandidate(
          r,
          "near_duplicate",
          `near-duplicate title (${score}) of ${match.id}`,
          match.id,
        );
      } else {
        kept.push(r);
      }
    }
  }

  // 4. Dated run diaries and test probes (M-1148 patterns).
  // Never retire a record already chosen as keepId by an earlier pass.
  for (const r of active) {
    if (candidatesById.has(r.id) || keptIds.has(r.id)) continue;
    const title = String(r.title ?? "");
    if (RUN_DIARY_PATTERNS.some((re) => re.test(title))) {
      addCandidate(r, "run_diary", "dated run diary or probe sentinel", null);
    }
  }

  // 5. Stale task / team / channel records.
  // Never retire a record already chosen as keepId by an earlier pass.
  const staleTypes = new Set(["task", "convention", "branch"]);
  if (includeDecisions) staleTypes.add("decision");
  const staleHomes = new Set(["task", "team", "channel"]);
  for (const r of active) {
    if (candidatesById.has(r.id) || keptIds.has(r.id)) continue;
    if (!staleTypes.has(r.type) || !staleHomes.has(r.home?.kind)) continue;
    const uses = Number(r.useCount) || 0;
    if (uses > maxStaleUses) continue;
    const lastMs = lastActivityMs(r);
    if (Number.isFinite(lastMs) && lastMs < staleCutoffMs) {
      const ageDays = Math.floor((nowMs - lastMs) / DAY_MS);
      addCandidate(r, "stale", `idle ${ageDays}d with ${uses} uses`, null);
    }
  }

  const candidates = [...candidatesById.values()].sort(
    (a, b) => b.tokens - a.tokens || a.id.localeCompare(b.id),
  );
  const reclaimableTokens = candidates.reduce((sum, c) => sum + c.tokens, 0);
  const protectedTokens = protectedRecords.reduce((sum, p) => sum + p.tokens, 0);

  const byCategory = {};
  for (const c of candidates) {
    if (!byCategory[c.category]) byCategory[c.category] = { count: 0, tokens: 0 };
    byCategory[c.category].count += 1;
    byCategory[c.category].tokens += c.tokens;
  }

  return {
    generatedAt: new Date(nowMs).toISOString(),
    config: { staleDays, maxStaleUses, nearThreshold, includeDecisions, includeRules },
    totals: {
      activeRecords: active.length,
      activeTokens: totalTokens,
      protectedRecords: protectedRecords.length,
      protectedTokens,
      candidateRecords: candidates.length,
      reclaimableTokens,
      reclaimablePct:
        totalTokens > 0 ? Number(((reclaimableTokens / totalTokens) * 100).toFixed(1)) : 0,
      retainedRecords: active.length - candidates.length,
      retainedTokens: totalTokens - reclaimableTokens,
    },
    byCategory,
    protectedSample: protectedRecords.slice(0, 20),
    candidates,
  };
}

export function formatReportMarkdown(plan, applyResult = null) {
  const t = plan.totals;
  const lines = [
    `## MOCT Memory Compaction Report (${applyResult ? "APPLIED" : "DRY-RUN"})`,
    `- Active: **${t.activeRecords}** records / **${t.activeTokens.toLocaleString("en-US")}** tokens`,
    `- Protected (pinned/human/rule/owner): **${t.protectedRecords}** records / **${t.protectedTokens.toLocaleString("en-US")}** tokens`,
    `- Reclaimable candidates: **${t.candidateRecords}** records / **${t.reclaimableTokens.toLocaleString("en-US")}** tokens (**${t.reclaimablePct}%**)`,
    `- Projected after compaction: **${t.retainedRecords}** records / **${t.retainedTokens.toLocaleString("en-US")}** tokens`,
    "",
    "| Category | Records | Tokens |",
    "| --- | ---: | ---: |",
  ];
  for (const [cat, stats] of Object.entries(plan.byCategory)) {
    lines.push(`| \`${cat}\` | ${stats.count} | ${stats.tokens.toLocaleString("en-US")} |`);
  }
  if (plan.candidates.length > 0) {
    lines.push(
      "",
      "### Top Candidates (up to 20)",
      "| ID | Type | Home | Tokens | Category | Reason | Title |",
      "| --- | --- | --- | ---: | --- | --- | --- |",
    );
    for (const c of plan.candidates.slice(0, 20)) {
      const title = c.title.replace(/\|/g, "\\|").slice(0, 60);
      lines.push(
        `| \`${c.id}\` | ${c.type} | ${c.home} | ${c.tokens} | \`${c.category}\` | ${c.reason} | ${title} |`,
      );
    }
  }
  if (applyResult) {
    lines.push(
      "",
      "### Apply Result",
      `- Retracted: **${applyResult.retracted.length}** (${applyResult.retractedTokens.toLocaleString("en-US")} tokens)`,
      `- Failed: **${applyResult.failed.length}**`,
      `- Skipped (cap): **${applyResult.skipped}**`,
      `- Skipped (near_duplicate, report-only): **${applyResult.skippedNear ?? 0}**`,
      `- Skipped (run_diary, report-only): **${applyResult.skippedDiary ?? 0}**`,
    );
  }
  return lines.join("\n");
}

export async function fetchActiveRecords({
  baseUrl,
  workspaceId,
  expertId = "-",
  fetchImpl = fetch,
}) {
  const base = baseUrl.replace(/\/+$/, "");
  const all = [];
  let cursor = null;
  for (let page = 0; page < 500; page += 1) {
    const qs = new URLSearchParams({
      workspaceId,
      expertId,
      all: "1",
      status: "active",
      limit: String(PAGE_LIMIT),
    });
    if (cursor) qs.set("cursor", cursor);
    const res = await fetchImpl(`${base}/team/v1/memory?${qs.toString()}`, {
      headers: { Accept: "application/json" },
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`GET /team/v1/memory failed (${res.status}): ${body.slice(0, 200)}`);
    }
    const data = await res.json();
    const batch = Array.isArray(data.results) ? data.results : [];
    all.push(...batch);
    if (!data.nextCursor || batch.length === 0) break;
    cursor = String(data.nextCursor);
  }
  return all;
}

export async function applyCompaction(
  plan,
  {
    baseUrl,
    workspaceId,
    token,
    maxActions = Infinity,
    includeNear = false,
    includeDiary = false,
    fetchImpl = fetch,
  },
) {
  if (!token || !token.trim()) {
    throw new Error("MOCT_TEAM_TOKEN (or --token) is required for --apply");
  }
  const base = baseUrl.replace(/\/+$/, "");
  const retracted = [];
  const failed = [];
  let retractedTokens = 0;
  let skipped = 0;
  let skippedNear = 0;
  let skippedDiary = 0;

  for (const c of plan.candidates) {
    // Title patterns also match durable lessons about router/checkup runs: report-only.
    if (c.category === "run_diary" && !includeDiary) {
      skippedDiary += 1;
      continue;
    }
    if (c.category === "near_duplicate" && !includeNear) {
      skippedNear += 1;
      continue;
    }
    if (retracted.length + failed.length >= maxActions) {
      skipped += 1;
      continue;
    }
    const qs = new URLSearchParams({ workspaceId, all: "1" });
    const res = await fetchImpl(
      `${base}/team/v1/memory/${encodeURIComponent(c.id)}/retract?${qs.toString()}`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token.trim()}`,
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({
          baseVersion: c.version,
          reason: `M-1333 compaction (${c.category}): ${c.reason}`,
        }),
      },
    );
    if (!res.ok) {
      const body = await res.text();
      failed.push({ id: c.id, status: res.status, error: body.slice(0, 200) });
      continue;
    }
    retracted.push(c.id);
    retractedTokens += c.tokens;
  }
  return { retracted, retractedTokens, failed, skipped, skippedNear, skippedDiary };
}

function parseArgs(argv) {
  const out = {
    baseUrl: process.env.MOCT_BASE_URL || "",
    workspaceId: process.env.MOCT_WORKSPACE_ID || "",
    expertId: process.env.MOCT_EXPERT_ID || "-",
    token: process.env.MOCT_TEAM_TOKEN || "",
    input: "",
    staleDays: DEFAULT_STALE_DAYS,
    maxStaleUses: 0,
    nearThreshold: DEFAULT_NEAR_THRESHOLD,
    includeDecisions: false,
    includeRules: false,
    includeNear: false,
    includeDiary: false,
    maxActions: Infinity,
    apply: false,
    json: false,
    now: "",
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`missing value for ${arg}`);
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case "--base-url":
        out.baseUrl = next();
        break;
      case "--workspace":
        out.workspaceId = next();
        break;
      case "--expert":
        out.expertId = next();
        break;
      case "--token":
        out.token = next();
        break;
      case "--input":
        out.input = next();
        break;
      case "--stale-days":
        out.staleDays = Number(next());
        break;
      case "--max-stale-uses":
        out.maxStaleUses = Number(next());
        break;
      case "--near-threshold":
        out.nearThreshold = Number(next());
        break;
      case "--include-decisions":
        out.includeDecisions = true;
        break;
      case "--include-rules":
        out.includeRules = true;
        break;
      case "--include-near":
        out.includeNear = true;
        break;
      case "--include-diary":
        out.includeDiary = true;
        break;
      case "--max-actions":
        out.maxActions = Number(next());
        break;
      case "--apply":
        out.apply = true;
        break;
      case "--json":
        out.json = true;
        break;
      case "--now":
        out.now = next();
        break;
      case "-h":
      case "--help":
        out.help = true;
        break;
      default:
        throw new Error(`unknown option: ${arg}`);
    }
  }
  return out;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(
      "Usage: node tools/memory-compact/memory-compact.mjs [--input file | --base-url url --workspace id] [--apply --token tok] [--json]",
    );
    return;
  }
  let records;
  if (args.input) {
    const raw = JSON.parse(await readFile(args.input, "utf8"));
    records = Array.isArray(raw)
      ? raw
      : Array.isArray(raw.results)
        ? raw.results
        : Array.isArray(raw.records)
          ? raw.records
          : null;
    if (!records)
      throw new Error("--input JSON must be an array or an object with results/records array");
  } else {
    if (!args.baseUrl || !args.workspaceId) {
      throw new Error(
        "provide --input <file> or both --base-url and --workspace (or MOCT_BASE_URL / MOCT_WORKSPACE_ID)",
      );
    }
    records = await fetchActiveRecords({
      baseUrl: args.baseUrl,
      workspaceId: args.workspaceId,
      expertId: args.expertId,
    });
  }

  const plan = planCompaction(records, {
    staleDays: args.staleDays,
    maxStaleUses: args.maxStaleUses,
    nearThreshold: args.nearThreshold,
    includeDecisions: args.includeDecisions,
    includeRules: args.includeRules,
    now: args.now || undefined,
  });

  let applyResult = null;
  if (args.apply) {
    if (!args.baseUrl || !args.workspaceId) {
      throw new Error("--apply requires --base-url and --workspace");
    }
    applyResult = await applyCompaction(plan, {
      baseUrl: args.baseUrl,
      workspaceId: args.workspaceId,
      token: args.token,
      maxActions: args.maxActions,
      includeNear: args.includeNear,
      includeDiary: args.includeDiary,
    });
  }

  if (args.json) {
    console.log(JSON.stringify(applyResult ? { ...plan, applyResult } : plan, null, 2));
  } else {
    console.log(formatReportMarkdown(plan, applyResult));
  }
  if (applyResult && applyResult.failed.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`memory-compact error: ${err.message}`);
    process.exit(1);
  });
}
