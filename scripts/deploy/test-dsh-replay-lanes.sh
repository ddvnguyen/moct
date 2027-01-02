#!/usr/bin/env bash
# Tests for dsh-replay-lanes.sh against throwaway local repositories.
set -euo pipefail
SCRIPT="$(cd "$(dirname "$0")" && pwd)/dsh-replay-lanes.sh"
WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@localhost GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@localhost
fail=0
check() { if [ "$2" = "$3" ]; then echo "ok: $1"; else echo "FAIL: $1 (expected '$3', got '$2')"; fail=1; fi; }

release() { # $1 = version, $2 = content of app.txt
  printf '{"version": "%s"}\n' "$1" > package.json
  printf '%s\n' "$2" > app.txt
  git add -A && git commit -qm "release $1" && git tag "dsh-v$1"
}
git init -q -b main "$WORK/upstream" && cd "$WORK/upstream"
release 1.0.0 one
release 1.1.0-rc.1 two
git checkout -q -b clash dsh-v1.0.0
echo upstream-wrote-this > lane.txt
release 1.2.0 one

git clone -q "$WORK/upstream" "$WORK/fork" && cd "$WORK/fork"
git checkout -q -b deploy-lanes dsh-v1.0.0
echo lane > lane.txt && git add -A && git commit -qm "lane change"
git checkout -q -b side && echo more > more.txt && git add -A && git commit -qm "more"
git checkout -q deploy-lanes && git merge -q --no-ff side -m "merge side"
git tag -d dsh-v1.0.0 dsh-v1.1.0-rc.1 dsh-v1.2.0 >/dev/null
tip="$(git rev-parse HEAD)"

run() { git -C "$WORK/fork" checkout -q deploy-lanes; UPSTREAM_URL="$WORK/upstream" bash "$SCRIPT" "$WORK/fork" "$1" 2>"$WORK/log"; }
status() { local rc=0; run "$1" >/dev/null || rc=$?; echo "$rc"; }

check "same version returns the tip" "$(run 1.0.0)" "$tip"
first="$(run 1.1.0-rc.1)"
check "other version takes the release" "$(git show "$first:app.txt")" two
check "other version keeps the lane change" "$(git show "$first:lane.txt")" lane
check "changes from a merged branch are kept" "$(git show "$first:more.txt")" more
check "product sits on the release" "$(git rev-parse "$first^")" "$(git rev-parse 'dsh-v1.1.0-rc.1^{commit}')"
sleep 1
check "same inputs give the same sha" "$(run 1.1.0-rc.1)" "$first"
check "conflict fails" "$(status 1.2.0)" 4
check "conflict names the file" "$(grep -c '^lane.txt$' "$WORK/log")" 1
check "unknown release fails" "$(status 9.9.9)" 3
check "not a version fails" "$(status '1.0.0; true')" 2
exit "$fail"
