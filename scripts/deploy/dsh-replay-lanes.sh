#!/usr/bin/env bash
# Put the lane changes of deploy-lanes on a chosen upstream DSH release.
#
# Usage: dsh-replay-lanes.sh <fork-checkout> <dsh-version>
#
# <fork-checkout> is a clone of the fork with full history, checked out at the
# deploy-lanes tip. That tip is upstream release dsh-v<its package.json
# version> plus the lane changes. The script applies the net lane changes onto
# dsh-v<dsh-version> as one commit, leaves the checkout detached there and
# prints that commit's sha. The same inputs always give the same sha. Asking
# for the version deploy-lanes is already on returns its tip unchanged.
#
# Env: UPSTREAM_URL (default: the upstream repository on GitHub)
# Exit: 2 bad input, 3 missing release tag or wrong base, 4 conflicts.
set -euo pipefail

log() { printf '[replay-lanes] %s\n' "$*" >&2; }
die() { log "$2"; exit "$1"; }

[ $# -eq 2 ] || die 2 "usage: dsh-replay-lanes.sh <fork-checkout> <dsh-version>"
DIR="$1"
VERSION="$2"
UPSTREAM_URL="${UPSTREAM_URL:-https://github.com/deepseek-ai/deepseek-harness.git}"
VERSION_RE='^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z]+(\.[0-9A-Za-z]+)*)?$'
[[ "$VERSION" =~ $VERSION_RE ]] || die 2 "not a DSH version: '$VERSION' (expected e.g. 0.3.0-rc.5)"
git -C "$DIR" rev-parse --git-dir >/dev/null 2>&1 || die 2 "not a git checkout: $DIR"

LANES="$(git -C "$DIR" rev-parse HEAD)"
BASE="$(git -C "$DIR" show "$LANES:package.json" | python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])')"
[[ "$BASE" =~ $VERSION_RE ]] || die 3 "deploy-lanes has no usable version in package.json: '$BASE'"

fetch_tag() {
  git -C "$DIR" fetch --quiet --no-tags "$UPSTREAM_URL" "+refs/tags/dsh-v$1:refs/tags/dsh-v$1" >&2 \
    || die 3 "upstream has no release tag dsh-v$1 (or it could not be fetched)"
}
fetch_tag "$BASE"
[ "$VERSION" = "$BASE" ] || fetch_tag "$VERSION"

git -C "$DIR" merge-base --is-ancestor "dsh-v$BASE^{commit}" "$LANES" \
  || die 3 "deploy-lanes says $BASE but does not contain dsh-v$BASE"

if [ "$VERSION" = "$BASE" ]; then
  log "deploy-lanes is already on dsh-v$VERSION; nothing to replay"
  printf '%s\n' "$LANES"
  exit 0
fi

# A fixed identity and date keep the product sha reproducible.
STAMP="$(git -C "$DIR" show -s --format=%cI "$LANES")"
export GIT_AUTHOR_NAME=dsh-lane-deploy GIT_AUTHOR_EMAIL=dsh-lane-deploy@localhost GIT_AUTHOR_DATE="$STAMP"
export GIT_COMMITTER_NAME=dsh-lane-deploy GIT_COMMITTER_EMAIL=dsh-lane-deploy@localhost GIT_COMMITTER_DATE="$STAMP"

# The net lane changes as one commit on their own base, so merges inside
# deploy-lanes need no special handling.
CHANGES="$(git -C "$DIR" commit-tree "$LANES^{tree}" -p "dsh-v$BASE^{commit}" \
  -m "deploy-lanes ${LANES:0:10} on dsh-v$VERSION (from dsh-v$BASE)")"

git -C "$DIR" checkout --quiet --detach "dsh-v$VERSION^{commit}" >&2
if ! git -C "$DIR" -c commit.gpgsign=false cherry-pick --allow-empty "$CHANGES" >&2; then
  log "the lane changes do not apply to dsh-v$VERSION. Conflicting files:"
  git -C "$DIR" diff --name-only --diff-filter=U >&2
  git -C "$DIR" cherry-pick --abort >/dev/null 2>&1 || true
  exit 4
fi
git -C "$DIR" rev-parse HEAD
