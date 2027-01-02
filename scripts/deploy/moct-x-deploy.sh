#!/usr/bin/env bash
# MOCT-X deploy — Pipeline 1 (ddvnguyen/moct -> /mnt/workspace/clouds/moct-x).
#
# Runs on the self-hosted "clouds" runner as the ddv user. Never uses sudo, never
# touches TEST (3081/8110) or PROD (3080), and never writes ~/.moct/test.
# No token is read, printed or logged anywhere in this script.
#
# Env (all optional, defaults shown):
#   RELEASE_SHA   git sha to deploy          default: HEAD of the checkout
#   REPO_ROOT     repo checkout root         default: $PWD
#   CLOUDS_ROOT   clouds root                default: /mnt/workspace/clouds
#   SERVICE       user unit to restart       default: moct-x
#   PORT          service port               default: 8210
#   KEEP_RELEASES releases to keep           default: 2
#   KEEP_BACKUPS  db backups to keep         default: 3
#   DRY_RUN       set to 1 to stop after the rehearsal and skip the live switch
#
# Order matches the spec's pipeline 1: package to releases/<sha>/ -> migrate
# against a COPY first -> back up the live db -> switch current -> restart ->
# smoke -> roll back on failure -> prune.
set -euo pipefail

# REPO_ROOT is defaulted first: RELEASE_SHA falls back to the checkout's HEAD,
# so under `set -u` it must not read REPO_ROOT before the default exists.
REPO_ROOT="${REPO_ROOT:-$PWD}"
RELEASE_SHA="${RELEASE_SHA:-$(git -C "$REPO_ROOT" rev-parse HEAD)}"
CLOUDS_ROOT="${CLOUDS_ROOT:-/mnt/workspace/clouds}"
SERVICE="${SERVICE:-moct-x}"
PORT="${PORT:-8210}"
KEEP_RELEASES="${KEEP_RELEASES:-2}"
KEEP_BACKUPS="${KEEP_BACKUPS:-3}"

RELDIR="$CLOUDS_ROOT/$SERVICE/releases/$RELEASE_SHA"
CURRENT="$CLOUDS_ROOT/$SERVICE/current"
DB="$CLOUDS_ROOT/$SERVICE/data/moct.db"
BACKUPS="$CLOUDS_ROOT/$SERVICE/data/backups"
SCRATCH="$CLOUDS_ROOT/$SERVICE/.scratch/$RELEASE_SHA"
LOGDIR="$CLOUDS_ROOT/$SERVICE/logs"
BASE_URL="http://127.0.0.1:$PORT"
UNIT_FILE="${UNIT_FILE:-/home/ddv/.config/systemd/user/$SERVICE.service}"

PKG_VERSION="$(node -p "require('$REPO_ROOT/package.json').version")"
# The previous release only counts when `current` is a symlink INTO releases/.
# A pre-created empty placeholder directory resolves to itself under
# `readlink -f`, and rolling back onto it fabricates a release path that never
# existed (proved on the scratch root: `current -> releases/current`, dangling).
PREV_RELEASE=""
if [ -L "$CURRENT" ]; then
  RESOLVED="$(readlink -f "$CURRENT" 2>/dev/null || true)"
  case "$RESOLVED" in "$CLOUDS_ROOT/$SERVICE/releases/"*) PREV_RELEASE="$RESOLVED";; esac
fi
HAD_PLACEHOLDER=0
[ -d "$CURRENT" ] && [ ! -L "$CURRENT" ] && HAD_PLACEHOLDER=1
TOOK_BACKUP=0
SWITCHED=0
PREMIG_PID=""

log() { printf '[deploy %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
die() { printf '[deploy %s] FATAL: %s\n' "$(date -u +%H:%M:%SZ)" "$*" >&2; exit 1; }

rollback() {
  log "ROLLBACK: stopping $SERVICE"
  systemctl --user stop "$SERVICE" 2>/dev/null || true
  if [ -n "$PREV_RELEASE" ] && [ -d "$PREV_RELEASE" ]; then
    ln -sfn "releases/$(basename "$PREV_RELEASE")" "$CURRENT.new"
    mv -T "$CURRENT.new" "$CURRENT"
    log "ROLLBACK: current -> $PREV_RELEASE"
  elif [ "$SWITCHED" = "1" ]; then
    # First deploy: no previous release exists, so undo the switch instead of
    # inventing one. Drop the symlink and put the empty placeholder back.
    rm -f "$CURRENT"
    [ "$HAD_PLACEHOLDER" = "1" ] && mkdir -p "$CURRENT"
    log "ROLLBACK: no previous release; undid the switch and left current empty"
  fi
  if [ "$TOOK_BACKUP" = "1" ]; then
    LATEST="$(ls -1t "$BACKUPS"/moct-*.db 2>/dev/null | head -1 || true)"
    if [ -n "$LATEST" ]; then
      rm -f "$DB" "$DB-wal" "$DB-shm"
      cp -a "$LATEST" "$DB"
      log "ROLLBACK: restored db from $LATEST"
    fi
  fi
  # Bring the unit back ONLY when there is a release to serve. Restarting on a
  # first-deploy rollback starts the unit against an empty `current`, which with
  # Restart=on-failure is a crash loop: run 39010151404 reached restart counter
  # 89 on "Cannot find module .../current/dist/daemon.js" before it was stopped.
  if [ -n "$PREV_RELEASE" ] && [ -d "$PREV_RELEASE" ]; then
    systemctl --user restart "$SERVICE" 2>/dev/null || systemctl --user start "$SERVICE" 2>/dev/null || true
  else
    log "ROLLBACK: no previous release; leaving $SERVICE stopped"
  fi
  log "ROLLBACK: done"
}
cleanup() { [ -n "$PREMIG_PID" ] && kill "$PREMIG_PID" 2>/dev/null; rm -rf "$SCRATCH"; return 0; }

# Rollback runs on EVERY failing exit path, not just the ones an ERR trap can see.
# die() calls `exit 1`, and bash never runs an ERR trap for `exit`, so an ERR-only
# trap misses every post-switch failure: the wait_health timeout after the restart,
# the /health mismatch, /schema and /team/v1/operations/head. The EXIT trap fires
# on all exit paths, so the rollback decision (and nothing else) lives here. A
# clean exit 0 skips the rollback entirely and only runs cleanup.
on_exit() {
  rc=$?
  set +e
  if [ "$rc" -ne 0 ]; then
    if [ "$SWITCHED" = "1" ]; then
      rollback
      log "deploy failed (exit $rc) and was rolled back; run marked failed"
    else
      log "deploy failed (exit $rc) before the switch; nothing live was changed"
    fi
  fi
  cleanup
}
trap on_exit EXIT

free_port() {
  node -e 'const s=require("net").createServer();s.listen(0,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>process.stdout.write(String(p)))})'
}

wait_health() { # $1 = base url, $2 = attempts (0.5s apart)
  local i
  for ((i=0; i<${2:-60}; i++)); do
    curl -fsS "$1/health" >/dev/null 2>&1 && return 0
    sleep 0.5
  done
  return 1
}

check_health() { # $1 = json, $2 = expected version, $3 = expected sha
  node -e '
    const h = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
    const [want, sha] = process.argv.slice(1);
    if (h.ok !== true) throw new Error("health.ok is not true");
    if (h.service !== "orchestration-backend") throw new Error("unexpected service " + h.service);
    if (h.version !== want) throw new Error("version " + h.version + " != " + want);
    if (h.build.git_sha !== sha) throw new Error("build.git_sha " + h.build.git_sha + " != " + sha);
    if (h.state_writable !== true) throw new Error("state_writable is false");
    if (!Array.isArray(h.tools) || h.tools.length === 0) throw new Error("no tools in health");
  ' "$2" "$3" <<<"$1"
}

# --- 0. preflight -----------------------------------------------------------
[ -f "$UNIT_FILE" ] || die "unit file missing: $UNIT_FILE (create it first)"
[ -d "$REPO_ROOT/dist" ] || die "no dist/ in $REPO_ROOT — run the build step first"
case "$PORT" in 3080|3081|8099|8110|18081|18789|4097) die "refusing to use protected port $PORT";; esac
mkdir -p "$CLOUDS_ROOT/$SERVICE/releases" "$CLOUDS_ROOT/$SERVICE/data" "$BACKUPS" "$LOGDIR"
log "deploying sha $RELEASE_SHA (package version $PKG_VERSION)"
[ "${DRY_RUN:-0}" = "1" ] && log "DRY_RUN=1 — will stop after the rehearsal, nothing live changes"

# --- 1. package the release ------------------------------------------------
if [ -f "$RELDIR/.complete" ]; then
  log "release already packaged, reusing $RELDIR"
else
  rm -rf "$RELDIR"; mkdir -p "$RELDIR"
  cp -a "$REPO_ROOT/dist" "$RELDIR/dist"
  cp -a "$REPO_ROOT/package.json" "$RELDIR/package.json"
  # node_modules is hardlinked, never copied: the shared pnpm store already holds
  # every file, so this costs inodes and no disk.
  cp -al "$REPO_ROOT/node_modules" "$RELDIR/node_modules"
  # Build identity: rewrite the compiled BUILD_INFO literals to this sha so the
  # smoke can prove which sha is actually serving.
  sed -i "s/number: \"dev\"/number: \"${RELEASE_SHA:0:7}\"/; s/date: \"unknown\"/date: \"$(date -u +%Y-%m-%dT%H:%M:%SZ)\"/; s/git_sha: \"unknown\"/git_sha: \"$RELEASE_SHA\"/" "$RELDIR/dist/surfaces/http/health.js"
  grep -q "git_sha: \"$RELEASE_SHA\"" "$RELDIR/dist/surfaces/http/health.js" || die "BUILD_INFO rewrite failed"
  printf '{"sha":"%s","version":"%s","packagedAt":"%s"}\n' "$RELEASE_SHA" "$PKG_VERSION" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > "$RELDIR/release.json"
  : > "$RELDIR/.complete"
  log "packaged: $(du -sh "$RELDIR" | cut -f1) total, dist $(du -sh "$RELDIR/dist" | cut -f1), node_modules hardlinked"
fi

# --- 2. migrate against a COPY first ---------------------------------------
# The schema is idempotent DDL applied on open, so the rehearsal is: boot the NEW
# release against a COPY of the live db on an ephemeral port and let it migrate.
SCHEMA_MODULE="$RELDIR/dist/store/schema.js"
[ -f "$SCHEMA_MODULE" ] || die "schema module missing: $SCHEMA_MODULE"
SCHEMA_META="$(node --input-type=module -e '
  import { pathToFileURL } from "node:url";
  const mod = await import(pathToFileURL(process.argv[1]).href);
  const { SCHEMA_VERSION, APPLIED_SCHEMA_VERSIONS } = mod;
  if (!Number.isInteger(SCHEMA_VERSION) || SCHEMA_VERSION <= 0) {
    throw new Error("SCHEMA_VERSION must be a positive integer, got " + JSON.stringify(SCHEMA_VERSION));
  }
  if (!Array.isArray(APPLIED_SCHEMA_VERSIONS) || APPLIED_SCHEMA_VERSIONS.length === 0) {
    throw new Error("APPLIED_SCHEMA_VERSIONS must be a non-empty array, got " + JSON.stringify(APPLIED_SCHEMA_VERSIONS));
  }
  for (const v of APPLIED_SCHEMA_VERSIONS) {
    if (!Number.isInteger(v) || v <= 0) {
      throw new Error("APPLIED_SCHEMA_VERSIONS entries must be positive integers, got " + JSON.stringify(v));
    }
  }
  if (!APPLIED_SCHEMA_VERSIONS.includes(SCHEMA_VERSION)) {
    throw new Error("APPLIED_SCHEMA_VERSIONS (" + JSON.stringify(APPLIED_SCHEMA_VERSIONS) + ") must include SCHEMA_VERSION (" + SCHEMA_VERSION + ")");
  }
  process.stdout.write(SCHEMA_VERSION + "\n" + APPLIED_SCHEMA_VERSIONS.join(",") + "\n");
' "$SCHEMA_MODULE")" || die "invalid schema metadata in $SCHEMA_MODULE"
EXPECTED_SCHEMA_VERSION="$(printf '%s\n' "$SCHEMA_META" | sed -n '1p')"
EXPECTED_APPLIED_VERSIONS="$(printf '%s\n' "$SCHEMA_META" | sed -n '2p')"

log "migration rehearsal against a copy of the live db (expecting schema $EXPECTED_SCHEMA_VERSION, markers [$EXPECTED_APPLIED_VERSIONS])"
rm -rf "$SCRATCH"; mkdir -p "$SCRATCH/state" "$SCRATCH/backups"
if [ -f "$DB" ]; then
  cp -a "$DB" "$SCRATCH/moct.db"
  [ -f "$DB-wal" ] && cp -a "$DB-wal" "$SCRATCH/moct.db-wal" || true
  log "copy of the live db staged in $SCRATCH"
else
  log "no live db yet — rehearsal will create a fresh one"
fi
# Boot the rehearsal the way the unit boots the release: through a `current`
# symlink, with an absolute path. A relative `node dist/daemon.js` resolves to the
# same string for argv[1] and import.meta.url, so it cannot see an entrypoint
# guard that breaks on the unit's symlinked path - which is exactly how the silent
# no-listener failure of run 39010151404 got past this rehearsal.
ln -sfn "$RELDIR" "$SCRATCH/current"
PREMIG_PORT="$(free_port)"
(
  cd "$SCRATCH"
  ORCHESTRATION_BIND=127.0.0.1 ORCHESTRATION_PORT="$PREMIG_PORT" \
    FLEET_DB_PATH="$SCRATCH/moct.db" MCP_ORCH_STATE_DIR="$SCRATCH/state" \
    MOCT_BACKUP_DIR="$SCRATCH/backups" exec node "$SCRATCH/current/dist/daemon.js"
) >"$LOGDIR/premig-$RELEASE_SHA.log" 2>&1 &
PREMIG_PID=$!
if ! wait_health "http://127.0.0.1:$PREMIG_PORT" 60; then
  kill "$PREMIG_PID" 2>/dev/null || true
  # The daemon's own last words are the only evidence for a silent exit: an
  # entrypoint that ran nothing exits 0 and logs nothing at all.
  tail -n 20 "$LOGDIR/premig-$RELEASE_SHA.log" >&2 || true
  die "migration rehearsal failed to boot (see $LOGDIR/premig-$RELEASE_SHA.log)"
fi
check_health "$(curl -fsS "http://127.0.0.1:$PREMIG_PORT/health")" "$PKG_VERSION" "$RELEASE_SHA" \
  || { kill "$PREMIG_PID" 2>/dev/null || true; die "migration rehearsal health mismatch"; }
TEAM_HEALTH="$(curl -fsS "http://127.0.0.1:$PREMIG_PORT/team/v1/health")" \
  || { kill "$PREMIG_PID" 2>/dev/null || true; die "migration rehearsal /team/v1/health request failed"; }
node -e '
  const h = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
  const want = Number(process.argv[1]);
  if (h.ok !== true) throw new Error("team health.ok is not true");
  if (h.schema !== want) throw new Error("team health.schema " + JSON.stringify(h.schema) + " != " + want);
' "$EXPECTED_SCHEMA_VERSION" <<<"$TEAM_HEALTH" \
  || { kill "$PREMIG_PID" 2>/dev/null || true; die "migration rehearsal /team/v1/health mismatch (expected schema $EXPECTED_SCHEMA_VERSION)"; }
# Verify the migrated COPY through a daemon snapshot, never the live file: Turso
# holds an exclusive lock, so sqlite3 can only read a snapshot the daemon wrote.
SNAP="$(curl -fsS -X POST "http://127.0.0.1:$PREMIG_PORT/team/v1/backup" | sed -n 's/.*"path":"\([^"]*\)".*/\1/p')"
[ -n "$SNAP" ] && [ -f "$SNAP" ] || { kill "$PREMIG_PID" 2>/dev/null || true; die "rehearsal daemon wrote no snapshot"; }
grep -qx ok < <(sqlite3 -readonly "$SNAP" 'PRAGMA integrity_check;') \
  || { rm -f "$SNAP" "$SNAP-wal" "$SNAP-shm"; kill "$PREMIG_PID" 2>/dev/null || true; die "rehearsal snapshot integrity_check failed"; }
MISSING_MARKERS=""
IFS=',' read -r -a APPLIED_ARRAY <<< "$EXPECTED_APPLIED_VERSIONS"
for v in "${APPLIED_ARRAY[@]}"; do
  HAVE_V="$(sqlite3 -readonly "$SNAP" "SELECT COUNT(*) FROM meta WHERE key='schema_version:$v'")"
  if [ "$HAVE_V" != "1" ]; then
    if [ -n "$MISSING_MARKERS" ]; then
      MISSING_MARKERS="$MISSING_MARKERS, schema_version:$v (got '$HAVE_V')"
    else
      MISSING_MARKERS="schema_version:$v (got '$HAVE_V')"
    fi
  fi
done
if [ -n "$MISSING_MARKERS" ]; then
  rm -f "$SNAP" "$SNAP-wal" "$SNAP-shm"
  kill "$PREMIG_PID" 2>/dev/null || true; wait "$PREMIG_PID" 2>/dev/null || true; PREMIG_PID=""
  die "rehearsal snapshot schema verification failed (expected SCHEMA_VERSION=$EXPECTED_SCHEMA_VERSION); missing markers: $MISSING_MARKERS"
fi
rm -f "$SNAP" "$SNAP-wal" "$SNAP-shm"
kill "$PREMIG_PID" 2>/dev/null || true; wait "$PREMIG_PID" 2>/dev/null || true; PREMIG_PID=""
log "migration rehearsal green on port $PREMIG_PORT (schema $EXPECTED_SCHEMA_VERSION, markers [$EXPECTED_APPLIED_VERSIONS] present, integrity_check ok, snapshot $SNAP verified and discarded)"

# --- 3. back up the live db before anything can change it ------------------
if systemctl --user is-active --quiet "$SERVICE"; then
  log "service is active: taking a db snapshot first"
  curl -fsS -X POST "$BASE_URL/team/v1/backup" >/dev/null || die "pre-deploy backup failed"
  TOOK_BACKUP=1
  log "snapshot written under $BACKUPS"
else
  log "service not active yet (first deploy): no live db to back up"
fi

# --- 3b. dry run stops here -------------------------------------------------
if [ "${DRY_RUN:-0}" = "1" ]; then
  log "DRY_RUN: rehearsal and packaging green; not switching, not restarting, exiting 0"
  exit 0
fi

# --- 4. switch current + restart -------------------------------------------
log "switching current -> releases/$RELEASE_SHA"
# The layout pre-creates `current` as an empty real directory, and `mv -T` of a
# symlink onto a directory fails (first live run, 2026-10-17: "cannot overwrite
# directory ... with non-directory"). rmdir only removes an EMPTY directory, so a
# `current` holding real content aborts here with a FATAL and is never deleted.
rm -f "$CURRENT.new"
if [ -d "$CURRENT" ] && [ ! -L "$CURRENT" ]; then
  if [ -n "$(ls -A "$CURRENT" 2>/dev/null)" ]; then
    die "current is a non-empty directory; refusing to replace it: $CURRENT"
  fi
  rmdir "$CURRENT" || die "could not rmdir the empty placeholder $CURRENT"
  log "removed the empty placeholder directory at $CURRENT"
fi
ln -sfn "releases/$RELEASE_SHA" "$CURRENT.new"
mv -T "$CURRENT.new" "$CURRENT"
SWITCHED=1
log "restarting $SERVICE"
systemctl --user restart "$SERVICE"
# Fail fast with the unit's own output. A daemon that exits immediately (bad
# entrypoint, missing module, bad env) leaves the unit inactive, and waiting out
# the full wait_health budget only produces "did not answer /health" with no
# evidence: run 39010151404 burned 30s on exactly that, and the cause was only
# visible in the unit's journal - which nothing dumped.
for _ in 1 2 3 4 5 6; do
  systemctl --user is-active --quiet "$SERVICE" && break
  sleep 0.5
done
if ! systemctl --user is-active --quiet "$SERVICE"; then
  journalctl --user -u "$SERVICE" -n 40 --no-pager >&2 || true
  die "unit $SERVICE is not running after the restart (journal above)"
fi
if ! wait_health "$BASE_URL" 60; then
  journalctl --user -u "$SERVICE" -n 40 --no-pager >&2 || true
  die "service did not answer /health after restart (journal above; logs in $LOGDIR)"
fi

# --- 5. smoke ---------------------------------------------------------------
log "smoke on $BASE_URL"
check_health "$(curl -fsS "$BASE_URL/health")" "$PKG_VERSION" "$RELEASE_SHA" || die "smoke: /health mismatch"
curl -fsS "$BASE_URL/schema" | node -e 'const s=JSON.parse(require("node:fs").readFileSync(0,"utf8")); if(!s.ok||!s.tools.length) throw new Error("bad /schema payload"); process.stdout.write("[deploy] /schema tools: "+s.tools.length+"\n")' || die "smoke: /schema failed"
# workspaceId is required by the route (requireString -> 400 without it), and
# TeamRoomStore.head returns 0 for a workspace with no operations, so any id
# works: the smoke only proves the Team Room surface answers.
curl -fsS "$BASE_URL/team/v1/operations/head?workspaceId=smoke" >/dev/null || die "smoke: /team/v1/operations/head failed"
log "smoke green: version $PKG_VERSION, git_sha $RELEASE_SHA"

# --- 6. prune ---------------------------------------------------------------
CUR_NAME="$(basename "$(readlink -f "$CURRENT")")"
ls -1t "$CLOUDS_ROOT/$SERVICE/releases" | tail -n +"$((KEEP_RELEASES + 1))" | while read -r r; do
  [ "$r" = "$CUR_NAME" ] && continue
  rm -rf "$CLOUDS_ROOT/$SERVICE/releases/$r"; log "pruned release $r"
done
# Guard the glob: with no moct-*.db present (a first deploy takes no backup)
# `ls` exits 2, and pipefail would turn this harmless line into a failed run
# AFTER a green smoke, which then rolls back a healthy deploy.
if ls -1t "$BACKUPS"/moct-*.db >/dev/null 2>&1; then
  ls -1t "$BACKUPS"/moct-*.db | tail -n +"$((KEEP_BACKUPS + 1))" | xargs -r rm --
fi
log "deploy complete: $RELEASE_SHA live on $BASE_URL"
