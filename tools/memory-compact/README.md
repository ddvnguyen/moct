# memory-compact (M-1333)

Dry-run and apply compaction helper for MOCT team memory (`/team/v1/memory`).

## Safety invariants
- **Dry-run by default.** Mutations only happen with `--apply` and a valid `MOCT_TEAM_TOKEN` (no unauthenticated fallback).
- **Protected records are never retired:** `pinned`, `authorKind === "human"`, `type === "rule"` (unless `--include-rules`), and Owner decisions/directives.
- Uses `POST /team/v1/memory/:id/retract` with `baseVersion` and an audit reason so full version history stays intact.

## Usage
```bash
# Dry-run against live MOCT backend
node tools/memory-compact/memory-compact.mjs \
  --base-url "$MOCT_BASE_URL" --workspace "$MOCT_WORKSPACE_ID"

# Dry-run against an offline JSON snapshot
node tools/memory-compact/memory-compact.mjs --input snapshot.json --json

# Apply (retract) up to 25 candidates as an orchestrator/human actor
MOCT_TEAM_TOKEN="..." node tools/memory-compact/memory-compact.mjs \
  --base-url "$MOCT_BASE_URL" --workspace "$MOCT_WORKSPACE_ID" \
  --apply --max-actions 25
```

## Test
```bash
node --test tools/memory-compact/memory-compact.test.mjs
```
