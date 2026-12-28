#!/usr/bin/env bash
# Checks how the lane profile's override sync treats a package that the DSH
# release being deployed no longer has. Runs the real functions from
# dsh-customizations-deploy.sh against a fake runtime checkout and a fake npm.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

log() { :; }
warn() { printf 'WARN: %s\n' "$*" >&2; }
die() { printf 'FATAL: %s\n' "$*" >&2; exit 1; }
# shellcheck disable=SC1090
source <(awk '/^(retired_from_runtime|sync_overrides)\(\)/,/^}/' "$HERE/dsh-customizations-deploy.sh")

VERSION=0.3.0-rc.5
DSH_RUNTIME_ROOT="$TMP/runtime"
PLUGINS_ROOT="$TMP/plugins"
BACKUP_DIR="$TMP/backup"
mkdir -p "$DSH_RUNTIME_ROOT/packages/kept" "$DSH_RUNTIME_ROOT/packages/unpublished" "$BACKUP_DIR"
printf '{"name":"root","version":"%s"}\n' "$VERSION" >"$DSH_RUNTIME_ROOT/package.json"
printf '{"name":"@deepseek-ai/dsh-kept"}\n' >"$DSH_RUNTIME_ROOT/packages/kept/package.json"
printf '{"name":"@deepseek-ai/dsh-unpublished"}\n' >"$DSH_RUNTIME_ROOT/packages/unpublished/package.json"
git -C "$DSH_RUNTIME_ROOT" init -q
git -C "$DSH_RUNTIME_ROOT" add -A

# The fake registry publishes only dsh-kept.
npm() { [ "$2" = "@deepseek-ai/dsh-kept@$VERSION" ] && echo "$VERSION"; }

yaml="$TMP/pnpm-workspace.yaml"
write_yaml() { # $1 = the second pinned package
  printf 'overrides:\n  "@deepseek-ai/dsh-kept": "0.2.2-rc.5"\n  "%s": "0.2.2-rc.5"\n  "cordis": "4.0.0"\n' "$1" >"$yaml"
}
fail() { echo "FAIL: $1" >&2; exit 1; }

write_yaml @deepseek-ai/dsh-cua-bundle
( sync_overrides "$yaml" "$VERSION" ) || fail "a retired package must not stop the sync"
printf 'overrides:\n  "@deepseek-ai/dsh-kept": "%s"\n  "cordis": "4.0.0"\n' "$VERSION" | diff - "$yaml" \
  || fail "the retired pin must go and the rest must be synced"

write_yaml @deepseek-ai/dsh-unpublished
cp "$yaml" "$TMP/before"
( sync_overrides "$yaml" "$VERSION" ) 2>/dev/null && fail "an unpublished package the runtime still has must fail"
diff "$TMP/before" "$yaml" || fail "a failed sync must leave the file alone"

write_yaml @deepseek-ai/dsh-cua-bundle
cp "$yaml" "$TMP/before"
printf '{"name":"root","version":"0.2.2-rc.5"}\n' >"$DSH_RUNTIME_ROOT/package.json"
( sync_overrides "$yaml" "$VERSION" ) 2>/dev/null && fail "a checkout of another version must not decide"
diff "$TMP/before" "$yaml" || fail "a failed sync must leave the file alone"

echo "ok: retired override handling"
