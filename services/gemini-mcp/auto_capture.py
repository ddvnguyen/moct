#!/usr/bin/env python3
"""auto_capture.py - automatic gemini-mcp cookie capture after a browser login.

Freebuff-engine style flow:
  1. Service prints a login URL (the existing portal at :9229 mirrors a headed
     Edge browser owned by the agent).
  2. Owner opens the URL, signs in to the target Google account.
  3. This watcher polls that browser over CDP; the moment Google's auth cookies
     land, it exports them to the account's cookies.json (chmod 600), validates
     with the liveness probe, optionally updates /etc/gemini-mcp/accounts.json
     atomically, and exits 0 on AVAILABLE (1000).

Usage:
  python3 auto_capture.py [--account <slug>] [--label <email>] [--tier <tier>]
                          [--set-default] [--cdp-port 9224] [--timeout 600]
                          [--interval 5]

Exit codes:
  0  captured and validated (account AVAILABLE)
  1  capture attempted but validation failed (cookies left untouched)
  2  precondition failure (no CDP target / missing deps / invalid slug)
  3  timed out waiting for login
"""
import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request
from pathlib import Path

from accounts import (
    DEFAULT_ACCOUNTS_FILE,
    AccountError,
    AccountRegistry,
    upsert_account,
    validate_slug,
)

BASE = Path(__file__).resolve().parent
PY_VENV = BASE / "venv" / "bin" / "python"
PROBE = BASE / "_liveness_probe.py"
ACCOUNTS_ROOT = Path(os.environ.get("GEMINI_ACCOUNTS_DIR", "/var/lib/gemini-mcp/accounts"))
ACCOUNTS_FILE = Path(os.environ.get("GEMINI_ACCOUNTS_FILE", str(DEFAULT_ACCOUNTS_FILE)))
COOKIE_FILE = Path(os.environ.get("GEMINI_COOKIE_FILE", str(BASE / "cookies.json")))
CRITICAL_AUTH = {"SID", "SSID", "APISID", "SAPISID", "__Secure-1PSID", "OSID", "NID"}
STRONG_AUTH = {"SID", "SSID", "__Secure-1PSID", "OSID", "SAPISID"}
STATUS_AVAILABLE = 1000

try:
    import websocket  # type: ignore
except Exception as e:  # pragma: no cover
    print("[-] websocket-client missing: %s" % e, flush=True)
    sys.exit(2)


def cdp_targets(port):
    try:
        with urllib.request.urlopen("http://127.0.0.1:%d/json/list" % port, timeout=3) as r:
            return json.load(r)
    except Exception:
        return None


def get_page_ws(port):
    targets = cdp_targets(port)
    if not targets:
        return None
    pages = [t for t in targets if t.get("type") == "page"]
    if not pages:
        return None
    return pages[0].get("webSocketDebuggerUrl")


def fetch_cookies(port):
    ws_url = get_page_ws(port)
    if not ws_url:
        return None
    try:
        ws = websocket.create_connection(ws_url, timeout=10)
        ws.send(json.dumps({"id": 1, "method": "Network.enable"}))
        ws.send(json.dumps({"id": 2, "method": "Network.getAllCookies"}))
        deadline = time.time() + 15
        while time.time() < deadline:
            msg = json.loads(ws.recv())
            if msg.get("id") == 2:
                ws.close()
                if "result" in msg:
                    return msg["result"].get("cookies", [])
                return None
        ws.close()
    except Exception:
        try:
            ws.close()
        except Exception:
            pass
    return None


def normalize(cookies):
    out = []
    for c in cookies:
        domain = c.get("domain", "")
        d = domain.lstrip(".")
        if not (d == "google.com" or d.endswith(".google.com")):
            continue
        if domain == "google.com":
            domain = ".google.com"
        try:
            fe = float(c.get("expires", -1))
        except (TypeError, ValueError):
            fe = -1.0
        out.append({
            "name": c["name"],
            "value": c.get("value", ""),
            "domain": domain,
            "path": c.get("path", "/"),
            "secure": bool(c.get("secure", True)),
            "expires": fe,
        })
    return out


def has_auth(cookies):
    names = {c.get("name") for c in cookies}
    return bool(names & STRONG_AUTH)


def write_candidate(jar, target_file):
    target_file.parent.mkdir(parents=True, exist_ok=True)
    try:
        os.chmod(target_file.parent, 0o700)
    except OSError:
        pass
    tmp = target_file.with_name(target_file.name + ".tmp.%d" % os.getpid())
    tmp.write_text(json.dumps(jar, indent=2), encoding="utf-8")
    os.chmod(tmp, 0o600)
    os.replace(tmp, target_file)


def run_probe(cookie_file, cache_dir):
    env = os.environ.copy()
    env["GEMINI_COOKIE_FILE"] = str(cookie_file)
    env["GEMINI_COOKIE_PATH"] = str(cache_dir)
    cache_dir.mkdir(parents=True, exist_ok=True)
    try:
        r = subprocess.run(
            [str(PY_VENV), str(PROBE)],
            cwd=str(BASE),
            env=env,
            capture_output=True,
            text=True,
            timeout=120,
        )
    except Exception as e:
        return None, str(e)
    out = (r.stdout or "") + (("\n" + r.stderr) if r.stderr else "")
    m = re.search(r"ACCOUNT_STATUS\s+(\S+)\s*=\s*(\d+)", out)
    status = int(m.group(2)) if m else None
    return status, out


def discover_portal_url():
    # Find the running login_portal.js command line and reconstruct its URL.
    try:
        for pid_dir in Path("/proc").iterdir():
            if not pid_dir.name.isdigit():
                continue
            try:
                cmd = (pid_dir / "cmdline").read_bytes().replace(b"\x00", b" ").decode("utf-8", "ignore")
            except Exception:
                continue
            if "login_portal.js" not in cmd:
                continue
            m = re.search(r"--port\s+(\d+)", cmd)
            port = m.group(1) if m else "9229"
            m = re.search(r"--token\s+([0-9a-f]+)", cmd)
            token = m.group(1) if m else ""
            if token:
                return "http://100.127.245.31:%s/?t=%s" % (port, token)
    except Exception:
        pass
    return None


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--account", default="", help="Account slug to onboard/update in accounts.json")
    ap.add_argument("--label", default="", help="Account label (e.g. email)")
    ap.add_argument("--tier", default=None, help="Optional tier label (e.g. PRO)")
    ap.add_argument("--set-default", action="store_true", help="Set this account as default in accounts.json")
    ap.add_argument("--accounts-file", default=str(ACCOUNTS_FILE), help="Path to accounts.json")
    ap.add_argument("--cdp-port", type=int, default=9224)
    ap.add_argument("--timeout", type=int, default=600)
    ap.add_argument("--interval", type=int, default=5)
    args = ap.parse_args()

    slug = ""
    if args.account:
        try:
            slug = validate_slug(args.account)
        except AccountError as e:
            print("[-] %s" % e, flush=True)
            sys.exit(2)
        target_dir = ACCOUNTS_ROOT / slug
        target_cookie_file = target_dir / "cookies.json"
        target_cache_dir = target_dir / "cache"
    elif Path(args.accounts_file).is_file():
        # Registry mode: the service ignores the legacy cookie path, so refresh the default account.
        try:
            acct = AccountRegistry(args.accounts_file).resolve("")
        except (ValueError, OSError) as e:
            print("[-] %s" % e, flush=True)
            sys.exit(2)
        target_cookie_file, target_cache_dir = acct.cookie_file, acct.cache_dir
    else:
        target_cookie_file = COOKIE_FILE
        target_cache_dir = Path(os.environ.get("GEMINI_COOKIE_PATH", str(BASE / "cache")))

    if not PY_VENV.exists() or not PROBE.exists():
        print("[-] venv/probe missing", flush=True)
        sys.exit(2)

    portal_url = discover_portal_url()
    print("[+] Auto-capture watching CDP port %d (timeout %ds)..." % (args.cdp_port, args.timeout), flush=True)
    if slug:
        print("[+] Target account slug: %s" % slug, flush=True)
    if portal_url:
        print("[+] Login portal URL: %s" % portal_url, flush=True)
    else:
        print("[+] Open the existing login portal URL and sign in.", flush=True)
    print("[+] Cookies will be captured automatically once Google sets the session.", flush=True)
    print("[+] Cookie file: %s" % target_cookie_file, flush=True)

    start = time.time()
    backup = None
    if target_cookie_file.exists():
        ts = time.strftime("%Y%m%d-%H%M%S")
        backup = target_cookie_file.with_name(target_cookie_file.name + ".bak." + ts)
        shutil.copy2(target_cookie_file, backup)

    while time.time() - start < args.timeout:
        cookies = fetch_cookies(args.cdp_port)
        if cookies and has_auth(cookies):
            print("[+] Auth cookies detected; exporting candidate...", flush=True)
            candidate = normalize(cookies)
            if not candidate:
                print("[-] normalized candidate empty; continuing", flush=True)
                time.sleep(args.interval)
                continue
            names = {c["name"] for c in candidate}
            missing = CRITICAL_AUTH - names
            if missing:
                print("[!] candidate missing: %s" % sorted(missing), flush=True)
            write_candidate(candidate, target_cookie_file)
            print("[+] Wrote candidate; validating with liveness probe...", flush=True)
            status, _out = run_probe(target_cookie_file, target_cache_dir)
            if status == STATUS_AVAILABLE:
                if slug:
                    upsert_account(
                        args.accounts_file,
                        slug,
                        target_cookie_file,
                        target_cache_dir,
                        label=args.label,
                        tier=args.tier,
                        enabled=True,
                        set_default=args.set_default,
                    )
                    print("[+] Updated registry %s for account '%s'." % (args.accounts_file, slug), flush=True)
                print("[+] SUCCESS: account AVAILABLE (1000). Cookie file refreshed.", flush=True)
                sys.exit(0)
            name = {1000: "AVAILABLE", 1014: "TEMP_UNAVAIL", 1016: "UNAUTHENTICATED"}.get(status, "UNKNOWN(%s)" % status)
            print("[-] Validation failed: %s; waiting for a completed sign-in..." % name, flush=True)
            if backup and backup.exists():
                shutil.copy2(backup, target_cookie_file)
        time.sleep(args.interval)

    print("[-] Timed out after %ds without a validated session." % args.timeout, flush=True)
    sys.exit(3)


if __name__ == "__main__":
    main()
