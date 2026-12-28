#!/usr/bin/env bash
# DSH customizations deploy — installs the DSH plugin packages into ONE lane's
# web profile and applies the manifest's patches.
#
# One lane per invocation: the lane owns its profile, its artifacts and its
# backups. The script never touches another lane, never touches the PROD unit
# (dsh-prod.service on :3080) and never writes outside $DSH_ROOT.
#
# Env (all optional except LANE / PLUGINS_ROOT):
#   LANE          x | z                      required: which lane to install into
#   PLUGINS_ROOT  checkout of the plugins repo   required: where the packages are built from
#   DSH_ROOT      lane root                  default: /mnt/workspace/clouds/dsh-$LANE
#   PROFILE_DIR   lane profile dir           default: $DSH_ROOT/data/home/profiles/web
#   ARTIFACTS_DIR tarball dir                default: $DSH_ROOT/artifacts
#   DRY_RUN       1 = print the plan, change nothing   default: 0
#
#   DSH_HARNESS_DIR name of the plugins repo's harness sibling checkout
#                 default: deepseek-harness, next to the plugins checkout
#
#   PLUGINS_SHA   the plugins commit this deploy ships     default: the HEAD of
#                 the plugins checkout
#   PLUGINS_BRANCH the branch that commit came from         default: (unset)
#
# The commit names the artifact and is written into the installed package
# (build-info.json), so the lane can answer "which plugins commit am I
# running?" from a file.
#
# The plugins repo resolves its sibling harness checkout through that name (the
# type facades point at the sibling's sources). The sibling must be a real
# directory — see harness_sibling() below.
#
# The manifest (deploy/dsh-customizations.json) is the single source of truth:
# it lists the packages and the patches. Each patch names the package it
# patches and the applier that patches it; the appliers are owned by the
# PLUGINS repo (scripts/codex-ui-sidebar-patch/apply.mjs,
# scripts/dsh-market-trusted-host-patch/apply.mjs) and their paths are
# resolved against $PLUGINS_ROOT.
#
# Every patch is applied and then VERIFIED with the applier's --verify mode:
# a package left half-patched fails the deploy here, instead of reaching the
# lane.
#
# The installed version of each package is the version of the tarball that was
# just built, and the profile is restored from the snapshot whenever anything
# fails after the install step.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
MANIFEST="${MANIFEST:-$REPO_ROOT/deploy/dsh-customizations.json}"

# The log goes to stderr: stdout is this script's DATA channel (the manifest
# and the packed packages are read back from it), and a log line that lands
# in that data is parsed as a package name. The deploy's output still shows
# up in the CI log - both streams are captured there.
log() { printf '[dsh-customizations %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*" >&2; }
die() { printf '[dsh-customizations %s] FATAL: %s\n' "$(date -u +%H:%M:%SZ)" "$*" >&2; exit 1; }
warn() { printf '[dsh-customizations %s] WARN: %s\n' "$(date -u +%H:%M:%SZ)" "$*" >&2; }

DRY_RUN="${DRY_RUN:-0}"

# --- 1. lane resolution and refusals ---------------------------------------
LANE="${LANE:-}"
case "$LANE" in
  x|z) : ;;
  *) die "LANE must be x or z (got '${LANE:-unset}')" ;;
esac
SERVICE="dsh-$LANE"
case "$LANE" in
  x) PORT=3181 ;;
  z) PORT=3180 ;;
esac

PLUGINS_ROOT="${PLUGINS_ROOT:-}"
[ -n "$PLUGINS_ROOT" ] || die "PLUGINS_ROOT is required (checkout of the plugins repo)"

# The plugins commit this deploy ships. The workflow resolves it before it
# checks the plugins repo out, so the checkout IS that commit; the git
# fallback covers a deploy that runs from a checkout without the env. The
# commit is not decoration: it names the artifact and it is written into the
# installed package, so the lane can answer "which plugins commit am I
# running?" from a file.
PLUGINS_SHA="${PLUGINS_SHA:-}"
PLUGINS_BRANCH="${PLUGINS_BRANCH:-}"
if [ -z "$PLUGINS_SHA" ]; then
  PLUGINS_SHA="$(git -C "$PLUGINS_ROOT" rev-parse HEAD 2>/dev/null || true)"
fi
[ -n "$PLUGINS_SHA" ] || die "the plugins commit is unknown: set PLUGINS_SHA or check the plugins repo out from git"
printf '%s' "$PLUGINS_SHA" | grep -Eq '^[0-9a-f]{7,40}$' \
  || die "PLUGINS_SHA is not a commit sha: '$PLUGINS_SHA'"
PLUGINS_SHORT_SHA="$(printf '%s' "$PLUGINS_SHA" | cut -c1-7)"

# The runtime version the profile's @deepseek-ai/dsh-* overrides must match:
# the profile pins the core packages in its pnpm-workspace.yaml overrides,
# and a stale pin (e.g. rc.3 against an rc.5 runtime) shadows the runtime
# with incompatible copies that disable every plugin row at boot. Read it
# from the runtime being deployed, never hard-coded.
#
# DSH_RUNTIME_VERSION  the exact version the deploy ships (default: read
#                   from the runtime checkout's root package.json).
# DSH_RUNTIME_ROOT     the runtime checkout the deploy ships (default: the
#                   harness sibling under DSH_HARNESS_DIR, which in the lane
#                   workflow IS the product checkout at the deployed sha).
resolve_runtime_version() { # $1 = explicit version or empty
  if [ -n "${1:-}" ]; then
    printf '%s' "$1"
    return 0
  fi
  local root="" v=""
  # NOTE: the script's own REPO_ROOT is the TRAIN owner (this repo), whose
  # package.json version is unrelated to the DSH runtime - it must never be
  # a candidate here. The runtime is the harness checkout the deploy ships:
  # DSH_RUNTIME_ROOT when the workflow names it, else the harness sibling
  # the plugins repo compiles against (which in the lane workflow IS the
  # product checkout at the deployed sha).
  for root in "${DSH_RUNTIME_ROOT:-}" "$PLUGINS_ROOT/../${DSH_HARNESS_DIR:-deepseek-harness}"; do
    [ -n "$root" ] && [ -f "$root/package.json" ] || continue
    v="$(node -p "require('$root/package.json').version" 2>/dev/null || true)"
    if [ -n "$v" ]; then
      printf '%s' "$v"
      return 0
    fi
  done
  return 1
}

DSH_ROOT="${DSH_ROOT:-/mnt/workspace/clouds/dsh-$LANE}"
PROFILE_DIR="${PROFILE_DIR:-$DSH_ROOT/data/home/profiles/web}"
ARTIFACTS_DIR="${ARTIFACTS_DIR:-$DSH_ROOT/artifacts}"

# The PROD lane is out of scope for this script under every spelling.
case "$DSH_ROOT" in *dsh-prod*) die "refusing to touch the PROD lane root: $DSH_ROOT" ;; esac
case "$PROFILE_DIR" in *dsh-prod*) die "refusing to touch the PROD profile: $PROFILE_DIR" ;; esac
case "$PORT" in 3080) die "refusing to use the PROD port $PORT" ;; esac

# In a rehearsal the inputs are reported, not enforced: the plan must be
# printable on a machine that has neither the plugins checkout nor the lane.
require_path() { # $1 = path, $2 = what it is
  if [ ! -e "$1" ]; then
    if [ "$DRY_RUN" = "1" ]; then
      warn "$2 is missing: $1 (rehearsal only)"
      return 0
    fi
    die "$2 is missing: $1"
  fi
}
require_path "$PLUGINS_ROOT" "PLUGINS_ROOT"
require_path "$MANIFEST" "manifest"

# A manifest written before patches[] carries the legacy single 'patch' object.
# Do not translate it silently: a manifest the script only half-understands is
# exactly the failure mode this card exists to end. The check runs before
# read_manifest, so the migration line is the only thing this run prints.
LEGACY_PATCH="$(node -e '
  const m = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  process.stdout.write(m.patch && !m.patches ? "1" : "");
' "$MANIFEST")" || die "manifest is unreadable: $MANIFEST"
[ -z "$LEGACY_PATCH" ] || die "manifest uses the legacy single 'patch' key — migrate it to 'patches[]'"

require_path "$PROFILE_DIR/package.json" "lane profile package.json"

# The profile carries its own pnpm settings in `pnpm-workspace.yaml`
# (nodeLinker, storeDir, autoInstallPeers, allowBuilds, minimumReleaseAge-
# Exclude). pnpm reads them from there, so a profile without that file
# resolves with different settings than the lockfile was written with and the
# install dies with ERR_PNPM_LOCKFILE_CONFIG_MISMATCH or
# ERR_PNPM_IGNORED_BUILDS. A lane profile that was not bootstrapped is a
# setup error, not a deploy error: fail before anything is written.
require_path "$PROFILE_DIR/pnpm-workspace.yaml" "the lane profile's pnpm settings (pnpm-workspace.yaml)"

# --- read the manifest ------------------------------------------------------
# The manifest is the single source of truth for what gets installed. It is
# read with node (no jq dependency on the deploy host).
read_manifest() {
  node -e '
    const fs = require("node:fs");
    const m = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
    const repo = (m.repos || [])[0];
    if (!repo) { console.error("manifest has no repos[] entry"); process.exit(2); }
    for (const p of repo.packages || []) console.log(`${p.name}\t${p.dir}`);
    for (const patch of m.patches || []) console.log(`#PATCH\t${patch.target}\t${patch.script}\t${patch.maxVersionExclusive || "-"}`);
  ' "$MANIFEST"
}

MANIFEST_LINES="$(read_manifest)" || die "manifest is unreadable: $MANIFEST"
PATCH_LINES="$(printf '%s\n' "$MANIFEST_LINES" | awk -F'\t' '$1=="#PATCH" && NF==4 { print $2 "\t" $3 "\t" $4 }')"
PKG_LINES="$(printf '%s\n' "$MANIFEST_LINES" | awk -F'\t' '$1!="#PATCH" && NF==2')"
[ -n "$PKG_LINES" ] || die "manifest lists no packages"
[ -n "$PATCH_LINES" ] || die "the manifest names no patches"
# The package names are used as paths under the profile's node_modules (the
# install removes the installed copy before it re-links it), so a name that is
# not a plain package name must never reach a removal. A scoped name
# (@scope/name) is one path segment deeper and is fine.
while IFS=$'\t' read -r name _dir; do
  [ -n "$name" ] || continue
  base="${name#@*/}"
  case "$base" in
    */*|*..*) die "the manifest names an unsafe package: '$name'" ;;
  esac
done <<< "$PKG_LINES"
# The appliers are owned by the plugins repo; their paths are relative to
# that checkout.
PATCH_APPLIERS=""
while IFS=$'\t' read -r target script below; do
  [ -n "${target:-}" ] || continue
  PATCH_APPLIERS="${PATCH_APPLIERS}${target}	${PLUGINS_ROOT}/${script}	${below}
"
done <<< "$PATCH_LINES"

log "lane $LANE (service $SERVICE, port $PORT)"
log "plugins root: $PLUGINS_ROOT"
log "profile: $PROFILE_DIR"
log "artifacts: $ARTIFACTS_DIR"
log "packages: $(printf '%s\n' "$PKG_LINES" | cut -f1 | tr '\n' ' ')"
log "patches:"
while IFS=$'\t' read -r target applier below; do
  [ -n "${target:-}" ] || continue
  log "  $target <- $applier (only below ${below:--})"
done <<< "$PATCH_APPLIERS"
# The runtime version the profile's overrides must match (exact, never a
# range): the DSH_RUNTIME_VERSION env wins, otherwise the version of the
# runtime checkout being deployed (DSH_RUNTIME_ROOT first, the harness
# sibling second). DRY_RUN resolves it too, but only to PRINT the plan:
# require_path is soft in a rehearsal and the checkout may be absent, so an
# unresolvable version is reported instead of dying.
if [ -n "${DSH_RUNTIME_VERSION:-}" ]; then
  RUNTIME_VERSION="$DSH_RUNTIME_VERSION"
elif ! RUNTIME_VERSION="$(resolve_runtime_version "")"; then
  # No explicit version and no checkout to read it from (a test fixture or a
  # rehearsal without the product checkout): leave it empty. sync_overrides
  # treats an empty version as "no runtime pins to sync" when the profile
  # carries no @deepseek-ai/dsh-* overrides, and dies loudly otherwise - an
  # unknown runtime must never silently skip the sync of real pins.
  RUNTIME_VERSION=""
  warn "the runtime version is unknown (no DSH_RUNTIME_VERSION and no checkout to read it from) - the overrides sync runs only if the profile pins @deepseek-ai/dsh-* packages"
fi
[ -z "${RUNTIME_VERSION:-}" ] || log "runtime version: $RUNTIME_VERSION"

# --- build and pack (definitions) -------------------------------------------
# The plugins repo is a pnpm workspace whose root build script compiles the
# workspace packages; the standalone package under packages/ has its own build
# script. Each package is built with its own build script and packed with
# npm pack, so the tarball is exactly what the lane installs.
install_deps() {
  log "installing the plugins repo dependencies (pnpm install --frozen-lockfile)"
  ( cd "$PLUGINS_ROOT" && pnpm install --frozen-lockfile ${DSH_PNPM_STORE_DIR:+--store-dir "$DSH_PNPM_STORE_DIR"} ) || die "pnpm install failed in $PLUGINS_ROOT"
}

# The profile's lockfile pins the integrity of every installed tarball. A
# tarball is rebuilt on every deploy, so its content — and therefore its
# checksum — changes, and the stale entry makes pnpm refuse the install with
# ERR_PNPM_TARBALL_INTEGRITY ("the downloaded tarball does not match the
# integrity recorded in the lockfile"). The entries of the manifest's
# packages are therefore removed from the lockfile before the install, so pnpm
# resolves them again and records the checksum of the tarball it just built.
# The rest of the lockfile is untouched: every other dependency stays pinned.
#
# Only the `packages:` and `snapshots:` entries are removed, together with
# their body. The `importers:` section keeps the manifest's packages: that
# section says which SPEC the profile asked for, and pnpm compares it with
# package.json — a changed spec is what makes pnpm resolve the dependency
# again. Dropping the importer's entry instead leaves its `specifier:` and
# `version:` lines orphaned under `dependencies:`, which is a lockfile pnpm
# cannot read (pnpm 11 fails on it with "Cannot read properties of undefined").
strip_lock_entries() { # $1 = lockfile path; $2 = optional extra package names (JSON array) to strip as well
  node -e '
    const fs = require("node:fs");
    const [lockPath, namesJson] = process.argv.slice(1);
    const names = new Set(JSON.parse(namesJson));
    const lines = fs.readFileSync(lockPath, "utf8").split("\n");
    const out = [];
    let section = null;
    let dropIndent = null;
    let removed = 0;
    for (const line of lines) {
      if (dropIndent !== null) {
        const indent = line.length - line.trimStart().length;
        if (line.trim() === "") { dropIndent = null; out.push(line); continue; }
        if (indent > dropIndent) continue; // the body of the dropped entry
        dropIndent = null;
      }
      const trimmed = line.trim();
      // A top-level section header: "packages:", "snapshots:", "importers:".
      // Top-level means flush left: a nested "peerDependencies:" value line
      // inside an entry must not flip the section, or every entry after it is
      // silently skipped (that is what happened to the dshmarket entries).
      if (/^[A-Za-z][A-Za-z0-9_-]*:\s*$/.test(line)) {
        section = trimmed.slice(0, -1);
        out.push(line);
        continue;
      }
      if (section === "importers") {
        let impKey = null;
        const impTrimmed = trimmed;
        if (impTrimmed.startsWith("'"'"'")) {
          const first = impTrimmed.indexOf("'"'"'");
          const last = impTrimmed.lastIndexOf("'"'"'");
          if (last > first && impTrimmed.slice(last + 1).trim() === ":") impKey = impTrimmed.slice(first + 1, last);
        } else {
          const colon = impTrimmed.indexOf(":");
          if (colon > 0 && impTrimmed.slice(colon + 1).trim() === "") impKey = impTrimmed.slice(0, colon).trim();
        }
        if (impKey !== null && names.has(impKey)) {
          const indent = line.length - line.trimStart().length;
          dropIndent = indent;
          removed++;
          console.log("removed the stale lockfile entry " + impKey);
          continue;
        }
        out.push(line);
        continue;
      }
      if (section !== "packages" && section !== "snapshots") {
        out.push(line);
        continue;
      }
      let key = null;
      if (trimmed.startsWith("'"'"'")) {
        const first = trimmed.indexOf("'"'"'");
        const last = trimmed.lastIndexOf("'"'"'");
        if (last > first) key = trimmed.slice(first + 1, last);
      } else if (trimmed.startsWith("@ddvnguyen/") || /^[A-Za-z@][^:@\s]*@\d/.test(trimmed)) {
        key = trimmed.replace(/:$/, "");
      }
      if (key !== null) {
        let base = key.split("@file:")[0];
        // npm entries key as name@version, optionally followed by a peer
        // group (name@version(peer@1.0)) - drop that suffix to get the name
        // the caller asked for. The names-set check below is the real guard
        // against matching anything else in these sections.
        const paren = base.indexOf("(");
        if (paren !== -1) base = base.slice(0, paren);
        if (!base.includes("@file:")) base = base.replace(/@\d[^:]*$/, "");
        if (names.has(base)) {
          const indent = line.length - line.trimStart().length;
          dropIndent = indent;
          removed++;
          console.log("removed the stale lockfile entry " + key);
          continue;
        }
      }
      out.push(line);
    }
    fs.writeFileSync(lockPath, out.join("\n"));
    console.log("removed " + removed + " stale lockfile entries");
  ' "$1" "$(printf '%s\n' "$PACKED" | node -e '
    const extra = process.argv[1] ? JSON.parse(process.argv[1]) : [];
    const out = new Set(extra);
    let s = "";
    process.stdin.on("data", d => s += d).on("end", () => {
      for (const line of s.trim().split("\n")) {
        const [name] = line.split("\t");
        if (name) out.add(name);
      }
      process.stdout.write(JSON.stringify([...out]));
    });' "${2:-}")"
}

# The plugins repo compiles against a sibling `deepseek-harness` checkout: its
# tsconfig facades point at that sibling's sources, and the sibling must be a
# REAL directory. A symlink to the product checkout resolves to its real path
# and the TypeScript rootDir check then fails with TS6059 ("file is not under
# rootDir"), because the facades and the program disagree about the root.
# The lane deploy therefore checks the product out as a real directory named
# `deepseek-harness`, next to the plugins checkout.
harness_sibling() {
  local name="${DSH_HARNESS_DIR:-deepseek-harness}"
  local dir
  dir="$(cd "$PLUGINS_ROOT/.." && pwd)/$name"
  [ -d "$dir" ] || die "the plugins repo needs its harness sibling '$name' at $dir (the lane deploy checks the product out there); it is missing"
  printf '%s' "$dir"
}

# The plugins repo's own build recipe, in the order its CI uses it: link the
# harness packages into the repo, regenerate the tsconfig facades against the
# sibling, then build.
prepare_plugins_repo() {
  local repo="$PLUGINS_ROOT"
  # The output goes to stderr: build_and_pack's stdout is its RESULT (the
  # "<name>\t<version>\t<tarball>" record the install loops parse), so a line
  # a child prints on stdout becomes a bogus package record - the first live
  # deploy read "linked 351 sibling packages into node_modules" as a package
  # name and died comparing a tarball that was the empty string.
  if [ -f "$repo/scripts/link-harness-packages.mjs" ]; then
    log "linking the harness packages into the plugins repo"
    ( cd "$repo" && node scripts/link-harness-packages.mjs ) >&2 || die "link-harness-packages.mjs failed"
  fi
  if [ -f "$repo/scripts/sync-paths.mjs" ]; then
    log "regenerating the tsconfig path facades against the harness sibling"
    ( cd "$repo" && node scripts/sync-paths.mjs ) >&2 || die "sync-paths.mjs failed"
  fi
}

build_and_pack() { # $1 = manifest dir, $2 = package name -> "<name>\t<version>\t<tarball>"
  local dir="$1" name="$2" pkg_dir="$PLUGINS_ROOT/$1" version tarball packed
  [ -d "$pkg_dir" ] || die "package directory not found: $pkg_dir (for $name)"
  [ -f "$pkg_dir/package.json" ] || die "no package.json in $pkg_dir (for $name)"
  version="$(node -p "require('$pkg_dir/package.json').version")" || die "cannot read the version of $name"
  # The repo root package builds the workspace (its own build script compiles
  # every workspace package, the Team Room bundle and the sidebar plugin), so
  # it runs the repo's recipe first.
  if [ "$dir" = "." ]; then
    prepare_plugins_repo
  fi
  if node -e 'const p=require(process.argv[1]);process.exit(p.scripts&&p.scripts.build?0:1)' "$pkg_dir/package.json"; then
    log "building $name ($dir)"
    ( cd "$pkg_dir" && npm run build ) >&2 || die "build failed for $name in $pkg_dir"
  else
    log "no build script for $name ($dir) - packing as is"
  fi
  mkdir -p "$ARTIFACTS_DIR"
  # npm pack prints the tarball name it wrote; the scripts are skipped because
  # the build above already produced the artifacts.
  #
  # The pack goes into a private dir INSIDE the artifacts dir, never into the
  # dir itself. `npm pack` writes `<name>-<version>.tgz`, and the profile may
  # still point at an artifact of exactly that name from the previous build of
  # the same version: packing in place overwrote it, and the rename below then
  # removed it. That destroyed the rollback's source - the first live deploy
  # failed, its rollback found no tarball to restore and left the lane's
  # profile missing packages. Only the sha-stamped name lands in the artifacts
  # dir, and an existing file is never touched.
  pack_dir="$(mktemp -d "$ARTIFACTS_DIR/.pkg-pack-XXXXXX")" || die "cannot create a pack dir in $ARTIFACTS_DIR"
  packed="$( cd "$pkg_dir" && npm pack --ignore-scripts --pack-destination "$pack_dir" | tail -n 1 )" \
    || { rm -rf "$pack_dir"; die "npm pack failed for $name in $pkg_dir"; }
  case "$packed" in
    *.tgz) : ;;
    *) rm -rf "$pack_dir"; die "npm pack did not report a tarball for $name (got '$packed')" ;;
  esac
  tarball="$pack_dir/$(basename "$packed")"
  [ -f "$tarball" ] || die "the packed tarball is missing: $tarball"
  # The artifact is named by the plugins COMMIT, not by the version alone.
  # The version of a plugin only moves on a release commit, so two different
  # builds would write the same path with different content - and the
  # profile's lockfile pins that path by integrity, so the lane would keep
  # serving the bytes of the previous build. The commit moves the path with
  # the content, so the lockfile can never pin a stale copy of a path whose
  # content changed.
  stamped="$ARTIFACTS_DIR/$(basename "$packed" .tgz)-$PLUGINS_SHORT_SHA.tgz"
  mv "$tarball" "$stamped" || die "cannot rename the tarball to $stamped"
  rm -rf "$pack_dir"
  tarball="$stamped"
  # The artifact carries the build it was made from: the marker is written
  # INTO the tarball, so the installed package carries it too and the lane
  # can answer "which plugins commit am I running?" from a file.
  build_info="$(mktemp)"
  node -e '
    const fs = require("node:fs");
    const [out, name, version, sha, branch, artifact] = process.argv.slice(1);
    fs.writeFileSync(out, JSON.stringify({
      package: name,
      version,
      pluginsSha: sha,
      pluginsShortSha: sha.slice(0, 7),
      pluginsBranch: branch || null,
      builtAt: new Date().toISOString(),
      artifact,
    }, null, 2) + "\n");
  ' "$build_info" "$name" "$version" "$PLUGINS_SHA" "$PLUGINS_BRANCH" "$(basename "$tarball")" \
    || die "cannot write the build info of $name"
  node "$SCRIPT_DIR/package-artifact.mjs" inject "$tarball" "$build_info" \
    || die "cannot write the build info into $tarball"
  rm -f "$build_info"
  log "packed $name $version (plugins $PLUGINS_SHORT_SHA) -> $tarball"
  printf '%s\t%s\t%s\n' "$name" "$version" "$tarball"
}

if [ "$DRY_RUN" = "1" ]; then
  log "DRY_RUN=1 - plan only, nothing on disk changes"
  log "plugins commit: $PLUGINS_SHA"
  log "would install the plugins repo dependencies in $PLUGINS_ROOT"
  while IFS=$'\t' read -r name dir; do
    [ -n "$name" ] || continue
    log "would build and pack $name from $PLUGINS_ROOT/$dir into $ARTIFACTS_DIR as <name>-<version>-$PLUGINS_SHORT_SHA.tgz"
  done <<< "$PKG_LINES"
  log "would write the build info (plugins $PLUGINS_SHORT_SHA) into every artifact"
  log "would snapshot $PROFILE_DIR/package.json, pnpm-workspace.yaml and pnpm-lock.yaml into $DSH_ROOT/data/backups/customizations-<timestamp>/"
  if [ -n "$RUNTIME_VERSION" ]; then
    log "would sync the @deepseek-ai/dsh-* overrides in $PROFILE_DIR/pnpm-workspace.yaml to $RUNTIME_VERSION"
  fi
  log "would rewrite the file: dependencies of: $(printf '%s\n' "$PKG_LINES" | cut -f1 | tr '\n' ' ')"
  log "would REMOVE the obsolete @ddvnguyen/* profile dependencies that the manifest does not list"
  log "would REMOVE the installed copies of the manifest's packages so pnpm re-links this build"
  log "would run pnpm install in $PROFILE_DIR"
  log "would re-float every exact DSH-plugin specifier the market re-pinned back to a range (M-60), then re-resolve so the lockfile agrees"
  log "would FAIL (FATAL, naming the plugin) if a DSH plugin still carries an exact pin after the re-float"
  log "would compare every installed package with the artifact it was installed from"
  while IFS=$'\t' read -r target applier below; do
    [ -n "${target:-}" ] || continue
    log "would apply $applier (skipped when the installed $target is >= ${below:--}) to $PROFILE_DIR/node_modules/$target"
    log "would verify that $PROFILE_DIR/node_modules/$target carries its patch"
  done <<< "$PATCH_APPLIERS"
  log "would verify every package version and print the package -> version table"
  log "would print the plugins commit the lane runs"
  exit 0
fi

# --- 2. snapshot the profile ------------------------------------------------
# The snapshot is taken BEFORE the build and pack. The artifacts the profile
# points at are replaced by this run's build - a redeploy of the same plugins
# sha rewrites the same path - so the rollback source has to be a COPY, not
# the path. Taking it after the pack (as the first version did) meant the
# tarball had already been overwritten and renamed away, the copy was skipped,
# and the rollback had nothing to restore: the failed deploy left the lane's
# profile without its packages.
TS="$(date -u +%Y%m%dT%H%M%SZ)"
BACKUP_DIR="$DSH_ROOT/data/backups/customizations-$TS"
mkdir -p "$BACKUP_DIR/artifacts" || die "cannot create the backup dir: $BACKUP_DIR"
cp "$PROFILE_DIR/package.json" "$BACKUP_DIR/package.json" || die "cannot snapshot package.json"
cp "$PROFILE_DIR/pnpm-workspace.yaml" "$BACKUP_DIR/pnpm-workspace.yaml" || die "cannot snapshot pnpm-workspace.yaml"
if [ -f "$PROFILE_DIR/pnpm-lock.yaml" ]; then
  cp "$PROFILE_DIR/pnpm-lock.yaml" "$BACKUP_DIR/pnpm-lock.yaml" || die "cannot snapshot pnpm-lock.yaml"
fi
# The tarballs themselves are part of the profile: the manifest points at
# them by path and the lockfile pins their checksum. A tarball the profile
# references but that is not on disk is an already-inconsistent profile (a
# previous run renamed the artifact away and died before rewriting the spec).
# The deploy still proceeds - replacing that dependency is exactly what it is
# for - but the warning is loud, because a rollback has no copy to restore.
: > "$BACKUP_DIR/tarballs.tsv"
node -e '
  const fs = require("node:fs");
  const [pkgPath, listPath] = process.argv.slice(1);
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  const deps = Object.assign({}, pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies);
  const out = [];
  for (const [name, spec] of Object.entries(deps)) {
    if (typeof spec !== "string" || !spec.startsWith("file:")) continue;
    out.push(name + "\t" + spec.slice("file:".length));
  }
  fs.writeFileSync(listPath, out.join("\n") + (out.length ? "\n" : ""));
' "$PROFILE_DIR/package.json" "$BACKUP_DIR/tarballs.tsv" || die "cannot list the profile's tarballs"
while IFS=$'\t' read -r pkg_name tarball_path; do
  [ -n "${tarball_path:-}" ] || continue
  if [ ! -f "$tarball_path" ]; then
    warn "the profile references a tarball that does not exist: $tarball_path - this deploy replaces it, but a rollback cannot restore $pkg_name"
    continue
  fi
  cp "$tarball_path" "$BACKUP_DIR/artifacts/$(basename "$tarball_path")" \
    || die "cannot snapshot the tarball $tarball_path"
done < "$BACKUP_DIR/tarballs.tsv"
log "snapshot of the profile in $BACKUP_DIR"

install_deps

PACKED=""
while IFS=$'\t' read -r name dir; do
  [ -n "$name" ] || continue
  PACKED="$PACKED$(build_and_pack "$dir" "$name")
"
done <<< "$PKG_LINES"
[ -n "$PACKED" ] || die "no package was packed"
# build_and_pack's stdout is its RESULT. Anything else on it is a child that
# wrote to stdout, and parsing it as a package record is how the first live
# deploy compared an empty tarball path. Fail with the offending line instead.
BAD_RECORD="$(printf '%s\n' "$PACKED" | awk -F'\t' 'NF != 3 { print; exit }')"
[ -z "$BAD_RECORD" ] \
  || die "the pack step wrote a line that is not a package record (a child wrote to stdout?): '$BAD_RECORD'"

# The profile pins the runtime's core packages in pnpm-workspace.yaml's
# overrides, so the profile's install resolves them to a single version. A
# stale pin (rc.3 against an rc.5 runtime) installs shadowing copies that the
# boot disables row by row ("Plugin ... is incompatible with dsh ..."), then
# dies with "startup failed: 2 required plugins did not activate". The sync
# rewrites every "@deepseek-ai/dsh-*" override to the runtime version being
# deployed and asserts each overridden package is published at that version,
# so a typoed or dropped package cannot pin the profile at a version that
# does not exist. Non-@deepseek-ai entries (cordis, commander,
# cordis-plugin-*) are third-party pins the runtime bump must not touch.
#
# The sync runs BEFORE the profile install and BEFORE INSTALLED=1 (a failed
# sync leaves the profile untouched, so there is nothing to roll back yet).
# npm view is a network call the deploy host must already make for the
# profile install; the names are checked one npm call per package, one at a
# time, so a missing package fails with its own name in the error.
#
# One case is not an error: a release can retire a package (0.3.0-rc.1
# retired @deepseek-ai/dsh-cua-bundle), and an older profile still pins it.
# When the package has no published version to move to AND the runtime
# checkout being deployed no longer contains it, its pin is dropped.
retired_from_runtime() { # $1 = package name, $2 = runtime version
  local root=""
  for root in "${DSH_RUNTIME_ROOT:-}" "$PLUGINS_ROOT/../${DSH_HARNESS_DIR:-deepseek-harness}"; do
    [ -n "$root" ] && [ -f "$root/package.json" ] || continue
    # Only the checkout of exactly this version can say what it contains.
    # Exit 0: retired. Anything doubtful (other version, no git listing, no
    # DSH packages found) exits non-zero, and the caller fails as before.
    node -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const { execFileSync } = require("node:child_process");
      const [root, name, version] = process.argv.slice(1);
      const read = (file) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
      if (read("package.json").version !== version) process.exit(1);
      const files = execFileSync("git", ["-C", root, "ls-files", "-z", "--", "*package.json"], { encoding: "utf8", maxBuffer: 1 << 26 })
        .split("\0").filter(Boolean);
      const names = new Set();
      for (const file of files) {
        try { names.add(read(file).name); } catch { /* a fixture that is not JSON */ }
      }
      const listed = [...names].some((n) => typeof n === "string" && n.startsWith("@deepseek-ai/dsh-"));
      process.exit(listed && !names.has(name) ? 0 : 1);
    ' "$root" "$1" "$2" 2>/dev/null
    return
  done
  return 1
}

sync_overrides() { # $1 = workspace yaml path, $2 = runtime version (empty = none shipped)
  local yaml="$1" version="$2"
  OVERRIDE_NAMES="$(node -e '
    const fs = require("node:fs");
    const [yamlPath] = process.argv.slice(1);
    const lines = fs.readFileSync(yamlPath, "utf8").split("\n");
    const names = [];
    let inOverrides = false;
    for (const line of lines) {
      if (/^\S/.test(line)) inOverrides = /^overrides:\s*$/.test(line.trim());
      if (!inOverrides) continue;
      const m = line.match(/^\s*"(@deepseek-ai\/dsh-[^"]+)":\s*"[^"]*"\s*$/);
      if (m) names.push(m[1]);
    }
    process.stdout.write(names.join("\n") + (names.length ? "\n" : ""));
  ' "$yaml")" || die "cannot list the @deepseek-ai/dsh-* overrides in $yaml"
  # No runtime pins: nothing to sync, and nothing to verify. A profile that
  # carries no such pins (a minimal test fixture) deploys without a runtime
  # version; a lane profile always pins them, so an empty version with real
  # pins is a loud failure, never a silent skip.
  if [ -z "$OVERRIDE_NAMES" ]; then
    log "no @deepseek-ai/dsh-* overrides in $yaml - nothing to sync"
    return 0
  fi
  if [ -z "$version" ]; then
    die "the profile pins @deepseek-ai/dsh-* overrides but the runtime version is unknown: set DSH_RUNTIME_VERSION or DSH_RUNTIME_ROOT (the runtime checkout being deployed)"
  fi
  log "syncing @deepseek-ai/dsh-* overrides in $yaml to $version"
  local retired=""
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    GOT="$(npm view "$name@$version" version 2>"$BACKUP_DIR/override-check.err")" || GOT=""
    [ "$GOT" = "$version" ] && continue
    retired_from_runtime "$name" "$version" \
      || die "an @deepseek-ai/dsh-* override names a package with no published $version: $name (registry says '$GOT', see $BACKUP_DIR/override-check.err)"
    warn "dropping the override for $name: DSH $version no longer has this package"
    retired="$retired$name"$'\n'
  done <<< "$OVERRIDE_NAMES"
  node -e '
    const fs = require("node:fs");
    const [yamlPath, version, retiredList] = process.argv.slice(1);
    const retired = new Set(retiredList.split("\n").filter(Boolean));
    const lines = fs.readFileSync(yamlPath, "utf8").split("\n");
    let inOverrides = false;
    let changed = 0;
    for (let i = 0; i < lines.length; i++) {
      if (/^\S/.test(lines[i])) inOverrides = /^overrides:\s*$/.test(lines[i].trim());
      if (!inOverrides) continue;
      const m = lines[i].match(/^(\s*)"(@deepseek-ai\/dsh-[^"]+)":\s*"[^"]*"\s*$/);
      if (!m) continue;
      if (retired.has(m[2])) { lines.splice(i--, 1); continue; }
      lines[i] = m[1] + JSON.stringify(m[2]) + ": " + JSON.stringify(version);
      changed++;
    }
    fs.writeFileSync(yamlPath, lines.join("\n"));
    console.log("synced " + changed + " @deepseek-ai/dsh-* overrides to " + version);
  ' "$yaml" "$version" "$retired" >&2 || die "cannot sync the @deepseek-ai/dsh-* overrides in $yaml"
}

# --- rollback (definitions) -------------------------------------------------
# Wired to the EXIT trap, not ERR: `die` calls `exit 1` and bash does not run
# an ERR trap for `exit`, so an ERR-only rollback would miss every failure
# after the install step. The rollback decision lives in on_exit and it runs
# BEFORE the script returns, so the profile is never left half-installed.
INSTALLED=0
ROLLED_BACK=0
rollback() {
  [ "$INSTALLED" = "1" ] || return 0
  [ "$ROLLED_BACK" = "1" ] && return 0
  ROLLED_BACK=1
  log "ROLLING BACK: restoring package.json, pnpm-workspace.yaml and pnpm-lock.yaml from $BACKUP_DIR"
  cp "$BACKUP_DIR/package.json" "$PROFILE_DIR/package.json" || log "FATAL: could not restore package.json"
  cp "$BACKUP_DIR/pnpm-workspace.yaml" "$PROFILE_DIR/pnpm-workspace.yaml" || log "FATAL: could not restore pnpm-workspace.yaml"
  # The tarballs go back first: the restored manifest points at them by path
  # and the restored lockfile pins their checksum, so an install that sees the
  # new tarball under the old name would fail the integrity check.
  if [ -f "$BACKUP_DIR/tarballs.tsv" ]; then
    while IFS=$'\t' read -r pkg_name tarball_path; do
      [ -n "${tarball_path:-}" ] || continue
      saved="$BACKUP_DIR/artifacts/$(basename "$tarball_path")"
      [ -f "$saved" ] || continue
      cp "$saved" "$tarball_path" || log "FATAL: could not restore the tarball $tarball_path"
    done < "$BACKUP_DIR/tarballs.tsv"
  fi
  # A patch target may have been touched by a failed patch run: every one of
  # them is removed here and reinstalled from the restored lockfile, so the
  # profile carries the unpatched packages again.
  while IFS=$'\t' read -r target applier; do
    [ -n "${target:-}" ] || continue
    if [ -d "$PROFILE_DIR/node_modules/$target" ]; then
      rm -rf "$PROFILE_DIR/node_modules/$target" \
        || log "FATAL: could not remove the patched $target"
    fi
  done <<< "$PATCH_APPLIERS"
  # The manifest's packages are removed too: the install of this run removed
  # them before it linked the new build, and pnpm reuses an import whose path
  # did not move. Removing them makes the restoring install link the bytes of
  # the restored lockfile - the build the profile ran before this deploy.
  while IFS=$'\t' read -r name _rest; do
    [ -n "$name" ] || continue
    if [ -d "$PROFILE_DIR/node_modules/$name" ]; then
      rm -rf "$PROFILE_DIR/node_modules/$name" \
        || log "FATAL: could not remove the installed $name"
    fi
  done <<< "$PACKED"
  # pnpm's current-state lock describes the install THIS run made. When the
  # tarball path did not move - a redeploy of the same plugins sha rewrites
  # the same `-<sha7>.tgz` - it still records the new build's integrity for
  # that path, and a frozen install against the restored lockfile dies with
  # ERR_PNPM_TARBALL_INTEGRITY even though the restored tarball is correct.
  # Dropping it makes pnpm resolve the restored lockfile from scratch.
  rm -f "$PROFILE_DIR/node_modules/.pnpm/lock.yaml" \
    || log "FATAL: could not drop the current-state lock"
  if [ -f "$BACKUP_DIR/pnpm-lock.yaml" ]; then
    cp "$BACKUP_DIR/pnpm-lock.yaml" "$PROFILE_DIR/pnpm-lock.yaml" || log "FATAL: could not restore pnpm-lock.yaml"
    ( cd "$PROFILE_DIR" && pnpm install --frozen-lockfile ${DSH_PNPM_STORE_DIR:+--store-dir "$DSH_PNPM_STORE_DIR"} ) \
      || log "FATAL: the rollback install failed - the profile must be repaired by hand"
  else
    # The profile had no lockfile before this run: the one the failed install
    # wrote describes the new tarballs and no longer matches the restored
    # package.json, so it goes away with them.
    rm -f "$PROFILE_DIR/pnpm-lock.yaml"
    ( cd "$PROFILE_DIR" && pnpm install --no-frozen-lockfile ${DSH_PNPM_STORE_DIR:+--store-dir "$DSH_PNPM_STORE_DIR"} ) \
      || log "FATAL: the rollback install failed - the profile must be repaired by hand"
  fi
  # The rollback is only as good as what it left behind, so it asserts the
  # package set it restored instead of assuming the install did it.
  #
  # Every patched target must be back in the profile: the rollback removed it
  # before the restoring install, and a target that was only a transitive
  # dependency is NOT put back by pnpm - that profile cannot run the lane.
  RESTORE_OK=1
  while IFS=$'\t' read -r target applier; do
    [ -n "${target:-}" ] || continue
    if [ ! -d "$PROFILE_DIR/node_modules/$target" ]; then
      log "FATAL: rollback left $target missing from the profile"
      RESTORE_OK=0
    fi
  done <<< "$PATCH_APPLIERS"
  # The manifest's packages must be back when the profile ran them before
  # this deploy: the rollback removed them before the restoring install, so
  # a package that stayed missing means the profile cannot run the lane. A
  # package the profile did not depend on before this deploy is not expected
  # back - the snapshot says what the profile looked like.
  while IFS=$'\t' read -r name _rest; do
    [ -n "$name" ] || continue
    WAS_DEPENDED="$(node -e '
const fs = require("node:fs");
const [pkgPath, name] = process.argv.slice(1);
const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
const deps = Object.assign({}, pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies);
process.stdout.write(deps[name] ? "1" : "");
' "$BACKUP_DIR/package.json" 2>/dev/null || true)"
    [ "$WAS_DEPENDED" = "1" ] || continue
    if [ ! -d "$PROFILE_DIR/node_modules/$name" ]; then
      log "FATAL: rollback left $name missing from the profile"
      RESTORE_OK=0
    fi
  done <<< "$PACKED"
  # dshmarket's version is decided by the RESTORED LOCKFILE, not by the
  # manifest spec: under the unpin (M-60) the manifest carries a range, which
  # a string compare cannot judge an installed version against, and the old
  # check degraded to a warning. The lockfile entry is the witness that
  # resolved the version and stays exact under a floating manifest, so the
  # expected version is read from it and the assertion still fires.
  WANT_DSHMARKET="$(node -e '
const fs = require("node:fs");
const lockPath = process.argv[1];
let want = "";
if (fs.existsSync(lockPath)) {
  // packages:/snapshots: entry "<name>@<version>:" - its first hit records
  // the single resolved version. The importers: section names the spec
  // ("dshmarket:" with a specifier line), never the name@version form.
  const m = /dshmarket@(\d+\.\d+\.\d+[^\s:]*)/.exec(fs.readFileSync(lockPath, "utf8"));
  if (m) want = m[1];
}
process.stdout.write(want);
' "$PROFILE_DIR/pnpm-lock.yaml" 2>/dev/null || true)"
  if [ -n "$WANT_DSHMARKET" ]; then
    GOT_DSHMARKET="$(node -e '
const p = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
process.stdout.write(p.version || "");
' "$PROFILE_DIR/node_modules/dshmarket/package.json" 2>/dev/null || true)"
    if [ "$GOT_DSHMARKET" != "$WANT_DSHMARKET" ]; then
      log "FATAL: rollback restored dshmarket ${GOT_DSHMARKET:-<missing>}, the restored lockfile pins $WANT_DSHMARKET"
      RESTORE_OK=0
    fi
  else
    warn "the restored lockfile carries no dshmarket version - the restored dshmarket version is not compared"
  fi
  if [ "$RESTORE_OK" = "1" ]; then
    log "rollback done: the profile is back at the state of $BACKUP_DIR"
  fi
}
on_exit() {
  local code=$?
  if [ "$code" != "0" ] && [ "$INSTALLED" = "1" ] && [ "$ROLLED_BACK" = "0" ]; then
    rollback
  fi
  return $code
}
trap on_exit EXIT

# --- rewrite the file: dependencies (definition) ----------------------------
# The profile pins the plugins as file: tarballs; the rewrite points them at
# the tarballs that were just built. A @ddvnguyen/* dependency the manifest
# does not list is obsolete (the old @ddvnguyen/dsh-side-menu and
# @ddvnguyen/dsh-hide-im-assistant entries) and is REMOVED: the profile must
# carry exactly the manifest's package set.
rewrite_deps() {
  node -e '
    const fs = require("node:fs");
    const [pkgPath, pairsJson] = process.argv.slice(1);
    const pairs = Object.entries(JSON.parse(pairsJson));
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const wanted = new Set(pairs.map(([name]) => name));
    let changed = 0;
    let removed = 0;
    for (const [name, tarball] of pairs) {
      let hit = false;
      for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
        if (pkg[field] && typeof pkg[field][name] === "string") {
          pkg[field][name] = "file:" + tarball;
          hit = true;
          changed++;
        }
      }
      if (!hit) {
        pkg.dependencies = pkg.dependencies || {};
        pkg.dependencies[name] = "file:" + tarball;
        changed++;
      }
    }
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
      if (!pkg[field]) continue;
      for (const name of Object.keys(pkg[field])) {
        if (!name.startsWith("@ddvnguyen/")) continue;
        if (wanted.has(name)) continue;
        delete pkg[field][name];
        removed++;
        console.log("removed obsolete dependency " + name + " from " + field);
      }
    }
    // The profile also lists its bundles: `dsh.profile.bundles` names the
    // packages the DSH loads at boot. An obsolete entry there is not a
    // warning-free leftover - the boot logs "skipping profile bundle" for it
    // and the plugin never loads. The bundle list is pruned with the
    // dependencies.
    const bundles = pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles;
    if (Array.isArray(bundles)) {
      const kept = bundles.filter((name) => {
        if (!name.startsWith("@ddvnguyen/")) return true;
        if (wanted.has(name)) return true;
        removed++;
        console.log("removed obsolete profile bundle " + name);
        return false;
      });
      // Every package of the manifest must also be listed as a bundle: the
      // DSH loads a plugin row from that list, and a package that is
      // installed but not listed never loads.
      for (const name of wanted) {
        if (!kept.includes(name)) {
          kept.push(name);
          changed++;
          console.log("added profile bundle " + name);
        }
      }
      pkg.dsh.profile.bundles = kept;
    }
    fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
    console.log("rewrote " + changed + " dependency entries, removed " + removed + " obsolete ones");
  ' "$PROFILE_DIR/package.json" "$(printf '%s\n' "$PACKED" | node -e '
    let s = "";
    process.stdin.on("data", d => s += d).on("end", () => {
      const out = {};
      for (const line of s.trim().split("\n")) {
        const [name, , tarball] = line.split("\t");
        if (name) out[name] = tarball;
      }
      process.stdout.write(JSON.stringify(out));
    });')"
}

# --- 3. sync the profile's runtime overrides, then rewrite and install -----
# The overrides sync runs AFTER the snapshot (so the rollback can restore
# pnpm-workspace.yaml) and BEFORE INSTALLED=1 (so a missing package fails the
# deploy while the profile is still untouched).
sync_overrides "$PROFILE_DIR/pnpm-workspace.yaml" "$RUNTIME_VERSION" || die "could not sync the profile overrides to the runtime version $RUNTIME_VERSION"
log "rewriting the file: dependency entries in $PROFILE_DIR/package.json"
rewrite_deps || die "could not rewrite the profile dependencies"
if [ -f "$PROFILE_DIR/pnpm-lock.yaml" ]; then
  log "dropping the stale lockfile entries of the manifest's packages"
  strip_lock_entries "$PROFILE_DIR/pnpm-lock.yaml" || die "could not strip the stale lockfile entries"
fi
INSTALLED=1
# The install must REPLACE the manifest's packages, not reuse what is
# installed. pnpm's import of a `file:` tarball is keyed by its PATH: a
# tarball whose path did not move keeps the previously imported bytes, so the
# lane runs the previous build while the lockfile and the artifact both look
# current. The installed copy is therefore removed before the install - the
# same thing the rollback path does - so pnpm re-links the bytes of the
# tarball that was just built. strip_lock_entries above makes pnpm resolve
# the dependency again; this makes it re-link it.
log "removing the installed copies so pnpm re-links this build"
while IFS=$'\t' read -r name _rest; do
  [ -n "$name" ] || continue
  installed_dir="$PROFILE_DIR/node_modules/$name"
  case "$installed_dir" in
    "$PROFILE_DIR"/node_modules/*) : ;;
    *) die "refusing to remove $installed_dir (outside the profile)" ;;
  esac
  if [ -e "$installed_dir" ]; then
    rm -rf "$installed_dir" || die "cannot remove the installed $name ($installed_dir)"
    log "removed the installed $name"
  fi
done <<< "$PACKED"
log "installing the profile"
( cd "$PROFILE_DIR" && pnpm install --no-frozen-lockfile ${DSH_PNPM_STORE_DIR:+--store-dir "$DSH_PNPM_STORE_DIR"} ) || die "pnpm install failed in $PROFILE_DIR"

# --- 3b. re-float the market's pins (M-60) ------------------------------------
# The market's install/update path always asks pnpm for an exact version
# (pnpm add <name>@<exact>), and pnpm writes that exact specifier into the
# profile manifest: one market click re-pins a plugin on the lane, silently.
# So after the install, every exact DSH-plugin specifier is written back as a
# range - the same rule as the unpin (M-59): ^ on 1.x and above (minor and
# patch float), >= on 0.x (a ^ there would freeze the minor line, which is
# a pin in everything but the name). The train's own packages are exempt:
# they are file: records, rewritten above, and stay exact.
refloat_deps() {
  node -e '
    const fs = require("node:fs");
    const [pkgPath] = process.argv.slice(1);
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const EXACT = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/;
    const rewritten = [];
    for (const field of ["dependencies", "devDependencies", "optionalDependencies"]) {
      const deps = pkg[field];
      if (!deps) continue;
      for (const [name, spec] of Object.entries(deps)) {
        if (typeof spec !== "string") continue;
        if (name.startsWith("@ddvnguyen/")) continue;
        if (spec.startsWith("file:") || spec.startsWith("github:")) continue;
        const m = EXACT.exec(spec);
        if (!m) continue; // already a range
        // A pre-release exact (3.4.0-alpha.1) must keep its tag in the range:
        // semver ranges exclude pre-releases, so ^3.4.0 would NOT match the
        // already-resolved 3.4.0-alpha.1 and the re-install would fail with
        // NO_MATCHING_VERSION. Build metadata (+...) stays dropped: it never
        // participates in precedence.
        const base = m[1] + "." + m[2] + "." + m[3] + (m[4] ? "-" + m[4] : "");
        const range = Number(m[1]) >= 1 ? "^" + base : ">=" + base;
        deps[name] = range;
        rewritten.push(name);
        console.log("re-floated " + name + ": " + spec + " -> " + range);
      }
    }
    if (rewritten.length) fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
    process.stdout.write(JSON.stringify(rewritten));
  ' "$PROFILE_DIR/package.json"
}

# The profile's manifest and lockfile must agree after the rewrite: a changed
# spec makes pnpm re-check the dependency. The already-resolved version stays
# pinned because it still satisfies the new range, so the lockfile entries are
# not dropped here (dropping them would re-resolve to the latest release).
# Unlike the manifest's file: tarballs, the floated packages need no
# node_modules removal: the spec change alone makes pnpm re-link them.
log "re-floating every exact DSH-plugin specifier the market re-pinned"
REFLOATED="$(refloat_deps)" || die "could not re-float the profile dependencies"
if [ "$REFLOATED" != "[]" ] && [ -n "$REFLOATED" ]; then
  # Keep the already-resolved versions: re-resolving the ranges here would
  # silently upgrade every floated plugin (the lockfile already pins a
  # version inside the new range). Only the spec in package.json changes.
  log "re-installing the profile against the ranges"
  ( cd "$PROFILE_DIR" && pnpm install --no-frozen-lockfile ${DSH_PNPM_STORE_DIR:+--store-dir "$DSH_PNPM_STORE_DIR"} ) \
    || die "pnpm install failed in $PROFILE_DIR after the re-float"
fi

# A deploy that leaves an exact pin behind must fail loudly, naming the plugin:
# a pin that survives a deploy silently is the failure this step exists to end.
log "checking that no DSH plugin is still exactly pinned"
STILL_PINNED=""
if ! STILL_PINNED="$(node -e '
    const fs = require("node:fs");
    const [pkgPath] = process.argv.slice(1);
    const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
    const EXACT = /^\d+\.\d+\.\d+(?:[-+].*)?$/;
    const deps = Object.assign({}, pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies);
    const pinned = [];
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec !== "string") continue;
      if (name.startsWith("@ddvnguyen/")) continue;
      if (spec.startsWith("file:") || spec.startsWith("github:")) continue;
      if (EXACT.test(spec)) pinned.push(name + "@" + spec);
    }
    for (const p of pinned) console.log("STILL PINNED  " + p);
    process.exit(pinned.length ? 1 : 0);
  ' "$PROFILE_DIR/package.json")"; then
  die "the profile still carries exact DSH-plugin pins after the re-float: ${STILL_PINNED}"
fi
log "every DSH plugin specifier in the profile is a range"

# The proof that the lane runs the build this deploy produced is the
# CONTENT: the installed package must carry the bytes of the artifact it was
# installed from. A version equality is not evidence of a correct deploy -
# the version of a plugin only moves on a release commit, so a stale install
# and a good one carry the same version. The check runs before the patches,
# which change the installed bytes on purpose and have their own --verify.
log "comparing the installed packages with the artifacts"
while IFS=$'\t' read -r name _version tarball; do
  [ -n "$name" ] || continue
  node "$SCRIPT_DIR/package-artifact.mjs" verify "$tarball" "$PROFILE_DIR/node_modules/$name" \
    || die "the installed $name does not carry the build in $(basename "$tarball") - the profile was restored to its previous state"
  log "$name carries the bytes of $(basename "$tarball")"
done <<< "$PACKED"

# --- 4. apply the patches ----------------------------------------------------
# Every patch in the manifest is applied in turn and then VERIFIED: the
# applier's --verify mode asserts that the installed package carries its
# patch. A package that was left half-patched - an applier that wrote one
# file and stopped, a package that was already patched in a way this applier
# does not recognise - fails the deploy here instead of reaching the lane.
while IFS=$'\t' read -r target applier below; do
  [ -n "${target:-}" ] || continue
  patch_dir="$PROFILE_DIR/node_modules/$target"
  [ -d "$patch_dir" ] || die "patch target not installed: $patch_dir"
  # A patch may declare maxVersionExclusive: the first target version it is
  # NOT written for. An installed target at or above it is skipped loudly
  # (the patch is for an older bundle layout); below it, a missing anchor
  # still fails the deploy.
  if [ "${below:--}" != "-" ]; then
    installed_version="$(node -p 'require(process.argv[1]).version' "$patch_dir/package.json")" \
      || die "cannot read the installed $target version"
    if node -e '
      const parse = (v) => String(v).split("-")[0].split(".").map((n) => parseInt(n, 10) || 0);
      const [a, b] = [parse(process.argv[1]), parse(process.argv[2])];
      for (let i = 0; i < 3; i++) { if ((a[i] || 0) !== (b[i] || 0)) process.exit((a[i] || 0) > (b[i] || 0) ? 0 : 1); }
      process.exit(0);
    ' "$installed_version" "$below"; then
      log "SKIPPING the $target patch: installed $target $installed_version is >= $below, the version this patch is not written for"
      continue
    fi
  fi
  require_path "$applier" "the patch applier for $target"
  log "applying the $target patch: $applier $patch_dir"
  case "$applier" in
    *.mjs|*.js) node "$applier" "$patch_dir" || die "the $target patch failed (moved anchor?) - the profile was restored to its previous state" ;;
    *) "$applier" "$patch_dir" || die "the $target patch failed (moved anchor?) - the profile was restored to its previous state" ;;
  esac
  log "verifying the $target patch"
  case "$applier" in
    *.mjs|*.js) node "$applier" "$patch_dir" --verify || die "the $target patch is not fully applied - the profile was restored to its previous state" ;;
    *) "$applier" "$patch_dir" --verify || die "the $target patch is not fully applied - the profile was restored to its previous state" ;;
  esac
  log "$target patch applied and verified"
done <<< "$PATCH_APPLIERS"

# --- 5. verify --------------------------------------------------------------
# Every package of the manifest must be in the profile package.json AND
# resolvable in the profile's node_modules at the expected version, the
# profile must carry NO @ddvnguyen/* dependency outside the manifest, and
# every installed package must name the plugins commit this deploy shipped.
verify() {
  node -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const [profile, pairsJson, sha] = process.argv.slice(1);
    const pairs = Object.entries(JSON.parse(pairsJson));
    const pkg = JSON.parse(fs.readFileSync(path.join(profile, "package.json"), "utf8"));
    const deps = Object.assign({}, pkg.dependencies, pkg.devDependencies, pkg.optionalDependencies);
    let bad = 0;
    const rows = [];
    for (const [name, version] of pairs) {
      const spec = deps[name];
      const installedPath = path.join(profile, "node_modules", name, "package.json");
      let installed = null;
      if (fs.existsSync(installedPath)) installed = JSON.parse(fs.readFileSync(installedPath, "utf8")).version;
      // The build marker names the commit the installed package was built
      // from. It is the answer to "which plugins commit am I running?", and
      // a marker that names another commit means the profile still runs an
      // older build.
      const markerPath = path.join(profile, "node_modules", name, "build-info.json");
      let built = null;
      if (fs.existsSync(markerPath)) {
        try { built = JSON.parse(fs.readFileSync(markerPath, "utf8")).pluginsSha || null; } catch { built = null; }
      }
      const ok = installed === version && typeof spec === "string";
      const buildOk = built === sha;
      if (!ok) bad++;
      if (!buildOk) {
        bad++;
        console.log("STALE BUILD  " + name + " was built from " + (built || "an unknown commit") + ", this deploy ships " + sha);
      }
      rows.push([name, version, installed || "MISSING", (built || "MISSING").slice(0, 7), spec || "MISSING", ok && buildOk ? "ok" : "FAIL"]);
    }
    const w = [0,1,2,3,4,5].map(i => Math.max(...rows.map(r => r[i].length), 4));
    const fmt = r => r.map((c, i) => String(c).padEnd(w[i])).join("  ");
    console.log(fmt(["package", "expected", "installed", "build", "spec", "state"]));
    console.log(w.map(n => "-".repeat(n)).join("  "));
    for (const r of rows) console.log(fmt(r));
    // The @ddvnguyen scope must match the manifest exactly: an extra entry is
    // an obsolete package left in the profile, and that is a deploy failure.
    const wanted = new Set(pairs.map(([name]) => name));
    const extra = Object.keys(deps).filter(n => n.startsWith("@ddvnguyen/") && !wanted.has(n));
    for (const name of extra) {
      console.log("OBSOLETE  " + name + " is still in the profile and is not in the manifest");
      bad++;
    }
    // The bundle list names the packages the DSH loads at boot: an obsolete
    // entry there boots as "skipping profile bundle" and never loads.
    const bundles = (pkg.dsh && pkg.dsh.profile && pkg.dsh.profile.bundles) || [];
    for (const name of bundles) {
      if (!name.startsWith("@ddvnguyen/")) continue;
      if (wanted.has(name)) continue;
      console.log("OBSOLETE BUNDLE  " + name + " is still in dsh.profile.bundles and is not in the manifest");
      bad++;
    }
    for (const [name] of pairs) {
      if (!bundles.includes(name)) {
        console.log("MISSING BUNDLE  " + name + " is installed but not listed in dsh.profile.bundles");
        bad++;
      }
    }
    process.exit(bad ? 1 : 0);
  ' "$PROFILE_DIR" "$(printf '%s\n' "$PACKED" | node -e '
    let s = "";
    process.stdin.on("data", d => s += d).on("end", () => {
      const out = {};
      for (const line of s.trim().split("\n")) {
        const [name, version] = line.split("\t");
        if (name) out[name] = version;
      }
      process.stdout.write(JSON.stringify(out));
    });')" "$PLUGINS_SHA"
}

verify || die "verification failed: a manifest package is not installed at the expected version, an obsolete @ddvnguyen package is still in the profile, or a package was not built from the plugins commit this deploy ships"
log "every manifest package is installed at the expected version and was built from $PLUGINS_SHORT_SHA"
log "the lane runs the plugins commit $PLUGINS_SHA"
log "customizations deploy complete for lane $LANE"
