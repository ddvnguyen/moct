#!/usr/bin/env python3
"""Check a target version against a simple specifier range (M-1103).

Supports npm-style prereleases such as 0.3.0-rc.3 and ranges like
'>=0.3.0-rc.3 <0.4.0'.
"""
import argparse
import re
import sys


def _key(v):
    core, pre = (v.split("-", 1) + [""])[:2]
    core_t = tuple(int(x) for x in core.split("."))
    if pre == "":
        pre_t = (1,)
    else:
        pre_t = (0,) + tuple(int(p) if p.isdigit() else 0 for p in pre.split("."))
    return (core_t, pre_t)


def _satisfies(version, spec):
    for cond in spec.split():
        m = re.match(r"(>=|<=|>|<|=)?(.+)", cond)
        if not m:
            raise ValueError(f"bad condition: {cond}")
        op = m.group(1) or "="
        bound = m.group(2)
        lhs = _key(version)
        rhs = _key(bound)
        if op == ">=" and not (lhs >= rhs):
            return False
        if op == "<=" and not (lhs <= rhs):
            return False
        if op == ">" and not (lhs > rhs):
            return False
        if op == "<" and not (lhs < rhs):
            return False
        if op == "=" and not (lhs == rhs):
            return False
    return True


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--required", required=True, help="specifier range")
    ap.add_argument("--target", required=True, help="target version")
    args = ap.parse_args()
    try:
        ok = _satisfies(args.target, args.required)
    except Exception as e:
        print(f"version guard error: {e}", file=sys.stderr)
        return 2
    if ok:
        print(f"version guard OK: {args.target} satisfies {args.required}")
        return 0
    print(f"version guard FAILED: {args.target} does not satisfy {args.required}", file=sys.stderr)
    return 1


if __name__ == "__main__":
    sys.exit(main())
PY