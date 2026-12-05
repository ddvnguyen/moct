#!/usr/bin/env bash
# orch-sweep-gate.test.sh — M-705 black-box verification for the gate wrapper.
# No network, no board: stubs ORCH_SWEEP_BIN (canned --gate JSON),
# ORCH_MULTICA_BIN=true (autopilot guard fails open) and ORCH_CURL_BIN
# (records posts). Asserts the two behaviors proven live on 2026-12-05:
# (1) the 60-min floor suppresses a second post on churned reasons
# (00:02Z post, then 5x min_interval skips), and (2) a clean idle tick
# clears the hash dedupe but preserves last_posted_ts (01:02Z tick).
set -euo pipefail
cd "$(dirname "$0")"
npass=0; nfail=0

# mkstub <dir>: installs fake sweep (reads payload file) + recording curl.
mkstub() {
  local dir="$1"
  printf '#!/usr/bin/env bash\ncat "%s/sweep-payload.json"\n' "$dir" > "$dir/sweep"
  chmod +x "$dir/sweep"
  printf '#!/usr/bin/env bash\necho post >> "%s/curl.log"\nexit 0\n' "$dir" > "$dir/curl"
  chmod +x "$dir/curl"
}
setpayload() { printf '%s' "$2" > "$1/sweep-payload.json"; }

# Case 1: floor — first active post fires, immediate second (churned reasons) is skipped.
d1="$(mktemp -d)"
mkstub "$d1"
setpayload "$d1" '{"at":"t1","should_wake":true,"reasons":["v2_wake:M-1"],"counts":{}}'
printf 'http://localhost/hook\n' > "$d1/webhook.url"
printf 'ORCH_GATE_MODE=active\nORCH_GATE_MIN_INTERVAL_MIN=60\nORCH_GATE_DEDUPE_MIN=30\n' > "$d1/mode.env"
if ORCH_GATE_DIR="$d1" ORCH_SWEEP_BIN="$d1/sweep" ORCH_MULTICA_BIN=true ORCH_CURL_BIN="$d1/curl" ./orch-sweep-gate \
  && setpayload "$d1" '{"at":"t2","should_wake":true,"reasons":["v2_wake:M-2","leader_ping:1"],"counts":{}}' \
  && ORCH_GATE_DIR="$d1" ORCH_SWEEP_BIN="$d1/sweep" ORCH_MULTICA_BIN=true ORCH_CURL_BIN="$d1/curl" ./orch-sweep-gate; then
  posts=0; [ -f "$d1/curl.log" ] && posts="$(wc -l < "$d1/curl.log")"
  skip="$(python3 -c "import json;print([json.loads(l).get('skip_reason') for l in open('$d1/gate.jsonl')][-1])")"
  if [ "$posts" -eq 1 ] && [ "$skip" = "min_interval" ]; then
    npass=$((npass+1)); echo "ok - floor-suppresses-churned-second-post"
  else
    nfail=$((nfail+1)); echo "not ok - floor-suppresses-churned-second-post (posts=$posts skip=$skip)"
  fi
else
  nfail=$((nfail+1)); echo "not ok - floor-suppresses-churned-second-post (wrapper failed)"
fi
rm -rf "$d1"

# Case 2: idle tick preserves last_posted_ts so the floor keeps working.
d2="$(mktemp -d)"
mkstub "$d2"
setpayload "$d2" '{"at":"t1","should_wake":true,"reasons":["v2_wake:M-1"],"counts":{}}'
printf 'http://localhost/hook\n' > "$d2/webhook.url"
printf 'ORCH_GATE_MODE=active\nORCH_GATE_MIN_INTERVAL_MIN=60\n' > "$d2/mode.env"
if ORCH_GATE_DIR="$d2" ORCH_SWEEP_BIN="$d2/sweep" ORCH_MULTICA_BIN=true ORCH_CURL_BIN="$d2/curl" ./orch-sweep-gate \
  && ts1="$(python3 -c "import json;print(json.load(open('$d2/state.json'))['last_posted_ts'])")" \
  && setpayload "$d2" '{"at":"t2","should_wake":false,"reasons":[],"counts":{}}' \
  && ORCH_GATE_DIR="$d2" ORCH_SWEEP_BIN="$d2/sweep" ORCH_MULTICA_BIN=true ORCH_CURL_BIN="$d2/curl" ./orch-sweep-gate; then
  ts2="$(python3 -c "import json;print(json.load(open('$d2/state.json'))['last_posted_ts'])")"
  cleared="$(python3 -c "import json;print(json.load(open('$d2/state.json')).get('last_posted_hash','MISSING'))")"
  if [ "$ts1" = "$ts2" ] && [ -z "$cleared" ]; then
    npass=$((npass+1)); echo "ok - idle-clears-hash-preserves-floor-ts"
  else
    nfail=$((nfail+1)); echo "not ok - idle-clears-hash-preserves-floor-ts (ts $ts1 vs $ts2 hash=$cleared)"
  fi
else
  nfail=$((nfail+1)); echo "not ok - idle-clears-hash-preserves-floor-ts (wrapper failed)"
fi
rm -rf "$d2"

echo "# passed=$npass failed=$nfail"
[ "$nfail" -eq 0 ]
