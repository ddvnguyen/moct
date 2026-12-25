#!/usr/bin/env bash
# DSH lane deploy wrapper (M-1103 slice 1).
#
# Single entry point for GHA, Komodo Actions and break-glass. It holds one
# flock for the whole run (build -> customizations -> release deploy -> verify)
# so the three callers cannot race. Callers must NOT wrap this in an outer
# flock on the same file: flock -n on a held lock exits 75.
#
# Usage:
#   dsh-lane-deploy.sh <lane> <ref> [date] [dry_run] [--dsh-version <version>]
# Env overrides: LANE, REF, DATE, DRY_RUN, DSH_VERSION, WORK_ROOT, MOCT_ROOT, ...
set -euo pipefail
ORIGINAL_ARGS=("$@")

usage() {
  cat <<'EOF'
Usage: dsh-lane-deploy.sh <lane> <ref> [date] [dry_run] [--dsh-version <version>]

  lane     x or z
  ref      integration | stable | snapshot
  date     ddMMyy snapshot token (required when ref=snapshot)
  dry_run  0/1 or false/true (default 0)
  --dsh-version  upstream DSH release for the product: deploys deploy-lanes on
                 that release, and ref then only picks the plugins branch

Environment overrides: LANE REF DATE DRY_RUN DSH_VERSION WORK_ROOT (default /mnt/workspace)
EOF
}

# Support both positional and --flag forms.
LANE="${LANE:-}"; REF="${REF:-integration}"; DATE="${DATE:-}"; DRY_RUN_IN="${DRY_RUN:-0}"; DSH_VERSION="${DSH_VERSION:-}"
POSITIONAL=()
while [ $# -gt 0 ]; do
  case "$1" in
    --lane) LANE="$2"; shift 2 ;;
    --ref) REF="$2"; shift 2 ;;
    --date) DATE="$2"; shift 2 ;;
    --dry-run) DRY_RUN_IN="$2"; shift 2 ;;
    --dsh-version) DSH_VERSION="$2"; shift 2 ;;
    --) shift; break ;;
    -*) echo "unknown flag $1" >&2; exit 2 ;;
    *) POSITIONAL+=("$1"); shift ;;
  esac
done
if [ "${#POSITIONAL[@]}" -gt 0 ]; then LANE="${POSITIONAL[0]}"; fi
if [ "${#POSITIONAL[@]}" -gt 1 ]; then REF="${POSITIONAL[1]}"; fi
if [ "${#POSITIONAL[@]}" -gt 2 ]; then DATE="${POSITIONAL[2]}"; fi
if [ "${#POSITIONAL[@]}" -gt 3 ]; then DRY_RUN_IN="${POSITIONAL[3]}"; fi
LANE="${LANE:-}"
REF="${REF:-integration}"
DRY_RUN_IN="${DRY_RUN_IN:-0}"
case "$DRY_RUN_IN" in 1|true|TRUE|yes|YES) DRY_RUN=1 ;; *) DRY_RUN=0 ;; esac

if [ -z "$LANE" ]; then usage >&2; exit 2; fi
case "$LANE" in x|z) ;; *) echo "unknown lane '$LANE' (x|z)" >&2; exit 2 ;; esac
case "$REF" in integration|stable|snapshot) ;; *) echo "unknown ref '$REF'" >&2; exit 2 ;; esac
if [ "$DATE" = "-" ]; then DATE=""; fi
if [ "$REF" = "snapshot" ]; then
  if ! printf '%s' "$DATE" | grep -Eq '^[0-9]{2}[A-Z][a-z]{2}[0-9]{2}$'; then
    echo "ref=snapshot needs date in ddMMyy (e.g. 20Oct26), got '${DATE:-unset}'" >&2
    exit 2
  fi
fi

if [ -n "$DSH_VERSION" ] && [ "$REF" = "snapshot" ]; then
  echo "--dsh-version cannot be combined with ref=snapshot" >&2
  exit 2
fi

# Port deny list (refuse protected ports) + lane allow list.
case "$LANE" in
  x) PORT=3181 ;;
  z) PORT=3180 ;;
esac
for p in 3080 3081 8110 8210; do
  if [ "$PORT" = "$p" ]; then echo "refusing protected port $p" >&2; exit 3; fi
done

WORK_ROOT="${WORK_ROOT:-/mnt/workspace}"
LOCK_FILE="${WORK_ROOT}/dsh-lane-deploy-${LANE}.lock"
RUN_ROOT="${WORK_ROOT}/dsh-lane-deploy-${LANE}"
HARNESS_SHA="${HARNESS_SHA:-19caaf271abf0d380f48d125b1d9548a53be8793}"
CLOUDS_ROOT="${CLOUDS_ROOT:-${WORK_ROOT}/clouds}"
SERVICE="dsh-${LANE}"
TRUSTED_HOST="dsh-${LANE}.ddvnguyen.com"

# Version guard: target package.json version must satisfy engines.dsh of the
# lane's installed @multica-ai/dsh-runtime. No live run until M-1153 lands,
# so this is exercised via dry runs and negative tests only.
guard_version() {
  # dsh-x has no profiles/multica runtime package: document and skip.
  if [ "$LANE" = "x" ]; then
    echo "version guard: dsh-x has no profiles/multica runtime; skipping"
    return 0
  fi
  local runtime_pkg="${CLOUDS_ROOT}/dsh-${LANE}/data/home/profiles/multica/node_modules/@multica-ai/dsh-runtime/package.json"
  local target_pkg="${RUN_ROOT}/deepseek-harness/package.json"
  if [ ! -f "$runtime_pkg" ]; then
    echo "version guard: missing runtime package on dsh-z; failing closed" >&2
    return 1
  fi
  local required target_version
  required=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("engines",{}).get("dsh",""))' "$runtime_pkg")
  if [ -z "$required" ]; then echo "version guard: no engines.dsh; skipping"; return 0; fi
  if [ ! -f "$target_pkg" ]; then
    echo "version guard: target package.json not found; skipping"; return 0
  fi
  target_version=$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("version",""))' "$target_pkg")
  local guard_script
  guard_script="$(cd "$(dirname "$0")" && pwd)/dsh-version-guard.py"
  python3 "$guard_script" --required "$required" --target "$target_version"
}

# Lock + re-exec (same pattern as deploy-main.sh).
if [ -z "${DSH_LANE_LOCKED:-}" ]; then
  export DSH_LANE_LOCKED=1
  set +e
  flock -n -o -E 75 "$LOCK_FILE" bash "$0" "${ORIGINAL_ARGS[@]}"
  rc=$?
  set -e
  [ "$rc" -eq 75 ] && { echo "another deploy holds the lock ($LOCK_FILE); refusing" >&2; exit 75; }
  exit "$rc"
fi

echo "=== dsh-lane-deploy lane=$LANE ref=$REF date=${DATE:-} dsh_version=${DSH_VERSION:-} dry_run=$DRY_RUN ==="

if [ "$DRY_RUN" = "1" ]; then
  guard_version || true
  echo "DRY RUN: would resolve shas, build, install customizations, deploy, verify"
  echo "lock: $LOCK_FILE"
  exit 0
fi

# Live runs are gated by M-1153; refuse here so a stray invocation cannot
# deploy an incompatible integration build onto a 0.3.0-rc.x lane.
# M-1153 gate: integration builds are below lane z runtime; block live runs.
if [ "$LANE" = "z" ] && [ "$REF" = "integration" ] && [ -z "$DSH_VERSION" ]; then
  echo "M-1153: integration (0.2.2-rc.5) is below lane z runtime (0.3.0-rc.3); blocked until M-1153" >&2
  exit 1
fi

# Resolve shas from train-repos.json (moct checkout).
MOCT_ROOT="${MOCT_ROOT:-$(cd "$(dirname "$0")/../.." && pwd)}"
cd "$MOCT_ROOT"
export DSH_VERSION
BRANCHES="$(node -e '
  const fs=require("node:fs");
  const m=JSON.parse(fs.readFileSync("deploy/train-repos.json","utf8"));
  const logical=process.argv[1];
  const branch=(e)=> logical==="stable" ? e.stable : e.integration;
  const fork=process.env.DSH_VERSION ? m.repos.dsh.lanes : branch(m.repos.dsh);
  process.stdout.write([fork, branch(m.repos.plugins)].join(" "));
' "$REF")"
FORK_BRANCH="${BRANCHES%% *}"
PLUGINS_BRANCH="${BRANCHES##* }"

resolve_sha() {
  local repo="$1" branch="$2" tag="$3" out=""
  if [ -n "$tag" ]; then
    out=$(git ls-remote "https://github.com/$repo" "refs/tags/$tag^{}" 2>/dev/null | head -n1 | cut -f1 || true)
  else
    out=$(git ls-remote "https://github.com/$repo" "refs/heads/$branch" 2>/dev/null | head -n1 | cut -f1 || true)
  fi
  if [ -z "$out" ]; then echo "ref not found in $repo" >&2; exit 3; fi
  printf '%s' "$out"
}

TOKEN=""
if [ "$REF" = "snapshot" ]; then TOKEN="$DATE"; fi
FORK_SHA=$(resolve_sha ddvnguyen/deepseek-harness "$FORK_BRANCH" "$TOKEN")
PLUGINS_SHA=$(resolve_sha ddvnguyen/dsh-orchestration "$PLUGINS_BRANCH" "$TOKEN")
echo "fork_sha=$FORK_SHA"
echo "plugins_sha=$PLUGINS_SHA"

case "$RUN_ROOT" in
  "$WORK_ROOT"/*) ;;
  *) echo "unsafe RUN_ROOT: $RUN_ROOT" >&2; exit 1 ;;
esac
[ -n "$RUN_ROOT" ] || { echo "empty RUN_ROOT" >&2; exit 1; }
rm -rf "$RUN_ROOT"
mkdir -p "$RUN_ROOT"
cd "$RUN_ROOT"

if [ -n "$DSH_VERSION" ]; then
  # Replaying the lane changes needs history back to the release tag.
  git clone --filter=blob:none --branch "$FORK_BRANCH" https://github.com/ddvnguyen/deepseek-harness.git deepseek-harness
  git -C deepseek-harness checkout "$FORK_SHA"
  FORK_SHA="$(bash "$MOCT_ROOT/scripts/deploy/dsh-replay-lanes.sh" deepseek-harness "$DSH_VERSION")"
  echo "product_sha=$FORK_SHA"
else
  git clone --depth 1 --branch "$FORK_BRANCH" https://github.com/ddvnguyen/deepseek-harness.git deepseek-harness
  ( cd deepseek-harness && git fetch --depth 1 origin "$FORK_SHA" && git checkout "$FORK_SHA" )
fi

git clone --depth 1 --branch integration https://github.com/ddvnguyen/deepseek-harness.git deploy-scripts

git clone --depth 1 https://github.com/ddvnguyen/deepseek-harness.git harness-pin
( cd harness-pin && git fetch --depth 1 origin "$HARNESS_SHA" && git checkout "$HARNESS_SHA" )

git clone --depth 1 --branch "$PLUGINS_BRANCH" https://github.com/ddvnguyen/dsh-orchestration.git plugins
( cd plugins && git fetch --depth 1 origin "$PLUGINS_SHA" && git checkout "$PLUGINS_SHA" )

guard_version

cd deepseek-harness
pnpm install --frozen-lockfile
pnpm run build
cd "$RUN_ROOT"

DSH_ROOT="${CLOUDS_ROOT}/dsh-${LANE}"
PROFILE_DIR="${DSH_ROOT}/data/home/profiles/web"
export PLUGINS_ROOT="${RUN_ROOT}/plugins"
export DSH_ROOT
export PROFILE_DIR
export DRY_RUN=0
export PLUGINS_SHA
export PLUGINS_BRANCH="${PLUGINS_BRANCH}"
export DSH_HARNESS_DIR="deepseek-harness"
bash "${MOCT_ROOT}/scripts/deploy/dsh-customizations-deploy.sh"

cd "$RUN_ROOT"
export TARGET="$LANE"
export REPO_ROOT="${RUN_ROOT}/deepseek-harness"
export HARNESS_ROOT="${RUN_ROOT}/harness-pin"
export HARNESS_SHA_EXPECT="$HARNESS_SHA"
export TRUSTED_HOST="$TRUSTED_HOST"
export GITHUB_REPOSITORY="ddvnguyen/deepseek-harness"
export CLOUDS_ROOT
export SERVICE
export PORT
bash deploy-scripts/scripts/deploy/dsh-deploy.sh

# Verify (read host from journal/unit, not hardcoded 127.0.0.1)
URL="$(journalctl --user -u "dsh-${LANE}.service" -n 300 --no-pager 2>/dev/null \
  | grep -o 'http://[0-9A-Za-z._:/?=&-]*' | tail -n 1 || true)"
if [ -z "$URL" ]; then
  UNIT="/home/ddv/.config/systemd/user/dsh-${LANE}.service"
  HOST="$(sed -n 's/.*--host \([^ ]*\) .*/\1/p' "$UNIT" 2>/dev/null | head -1 || true)"
  [ -n "$HOST" ] || HOST=127.0.0.1
  URL="http://${HOST}:${PORT}/"
fi
echo "lane url: $URL"
CODE=$(curl -sS -o /dev/null -w '%{http_code}' "$URL" || true)
echo "GET / -> $CODE"
case "$CODE" in 200|303) : ;; *) echo "the lane did not answer $URL (got $CODE)" >&2; exit 1 ;; esac

echo "--- installed packages"
node -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const profile = process.argv[1];
  const sha = process.argv[2];
  const manifest = JSON.parse(fs.readFileSync("'"${MOCT_ROOT}"'/deploy/dsh-customizations.json", "utf8"));
  const pkg = JSON.parse(fs.readFileSync(path.join(profile, "package.json"), "utf8"));
  const deps = Object.assign({}, pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies);
  const packages = manifest.repos[0].packages;
  let bad = 0;
  for (const p of packages) {
    const installedPath = path.join(profile, "node_modules", p.name, "package.json");
    const version = fs.existsSync(installedPath)
      ? JSON.parse(fs.readFileSync(installedPath, "utf8")).version
      : "MISSING";
    const spec = deps[p.name] || "MISSING";
    if (version === "MISSING") bad++;
    const markerPath = path.join(profile, "node_modules", p.name, "build-info.json");
    let built = "MISSING";
    if (fs.existsSync(markerPath)) {
      try { built = JSON.parse(fs.readFileSync(markerPath, "utf8")).pluginsSha || "MISSING"; } catch { built = "UNREADABLE"; }
    }
    if (built !== sha) { console.error(`STALE ${p.name} was built from ${built}, this run ships ${sha}`); bad++; }
    console.log(`${p.name}  installed=${version}  build=${built}  spec=${spec}`);
  }
  const wanted = new Set(packages.map(p => p.name));
  for (const name of Object.keys(deps)) {
    if (!name.startsWith("@ddvnguyen/")) continue;
    if (wanted.has(name)) continue;
    console.error(`OBSOLETE ${name} is still in the profile`);
    bad++;
  }
  if (bad) { console.error(`${bad} problem(s) with the installed package set`); process.exit(1); }
  console.log(`the lane runs the plugins commit ${sha}`);
' "$PROFILE_DIR" "$PLUGINS_SHA"

echo "=== deploy complete: lane=$LANE fork_sha=$FORK_SHA plugins_sha=$PLUGINS_SHA ==="