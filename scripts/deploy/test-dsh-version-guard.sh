#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
fail=0
# negative: 0.2.2-rc.5 must fail >=0.3.0-rc.3 <0.4.0
if python3 dsh-version-guard.py --required ">=0.3.0-rc.3 <0.4.0" --target "0.2.2-rc.5" >/tmp/vg_neg.out 2>/tmp/vg_neg.err; then
  echo "NEGATIVE TEST FAILED: expected non-zero"; fail=1
else
  echo "negative (0.2.2-rc.5): $(cat /tmp/vg_neg.err)"
fi
# positive: 0.3.0-rc.5 must pass
if ! python3 dsh-version-guard.py --required ">=0.3.0-rc.3 <0.4.0" --target "0.3.0-rc.5" >/tmp/vg_pos.out 2>/tmp/vg_pos.err; then
  echo "POSITIVE TEST FAILED: expected zero"; cat /tmp/vg_pos.err; fail=1
else
  echo "positive (0.3.0-rc.5): $(cat /tmp/vg_pos.out)"
fi
exit "$fail"
PY