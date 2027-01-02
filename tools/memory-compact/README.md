# memory-compact (M-1333)

Dry-run and apply compaction helper for MOCT team memory (`/team/v1/memory`).

## Safety invariants
- **Dry-run by default.** Mutations only happen with `--apply` and a valid `MOCT_TEAM_TOKEN` (no unauthenticated fallback).
- **Protected records are never retired:** `pinned`, `authorKind === "human"`, `type === "rule"` (unless `--include-rules`), Owner decisions/directives, and any canonical `keepId` chosen by an earlier pass.
- **Scoped deduplication:** exact duplicates match on `(type, home.kind, home.ref, title+body)`; near duplicates bucket on `(type, home.kind, home.ref)` and are **report-only** in `--apply` unless `--include-near` is passed. `run_diary` title matches are also **report-only** unless `--include-diary` is passed, because durable lessons about router runs match the same titles.
- Uses `POST /team/v1/memory/:id/retract` with `baseVersion` and an audit reason so full version history stays intact.

## Usage
`--workspace` (and `MOCT_WORKSPACE_ID`) must use the `multica:ws:<uuid>` prefix; passing a bare UUID silently returns only 1 record.

```bash
# Dry-run against live MOCT backend
node tools/memory-compact/memory-compact.mjs \
  --base-url "$MOCT_BASE_URL" --workspace "multica:ws:$MULTICA_WORKSPACE_ID"

# Dry-run against an offline JSON snapshot
node tools/memory-compact/memory-compact.mjs --input snapshot.json --json

# Apply (retract) up to 25 candidates as an orchestrator/human actor
MOCT_TEAM_TOKEN="..." node tools/memory-compact/memory-compact.mjs \
  --base-url "$MOCT_BASE_URL" --workspace "multica:ws:$MULTICA_WORKSPACE_ID" \
  --apply --max-actions 25
```

## Test
```bash
pnpm exec vitest run tools/memory-compact/memory-compact.test.mjs
```
