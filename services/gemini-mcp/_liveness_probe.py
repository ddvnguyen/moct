#!/usr/bin/env python3
import asyncio, json, os, sys, time
from pathlib import Path

BASE = Path(__file__).resolve().parent
COOKIE_FILE = Path(os.environ.get("GEMINI_COOKIE_FILE", str(BASE / "cookies.json")))

def load_jar():
    from curl_cffi.requests import Cookies
    raw = json.loads(COOKIE_FILE.read_text())
    jar = Cookies()
    for c in raw:
        jar.set(c["name"], c["value"], domain=c.get("domain", ".google.com"),
                path=c.get("path", "/"), secure=bool(c.get("secure", True)))
    return jar

async def main():
    from gemini_webapi import GeminiClient, set_log_level
    set_log_level("WARNING")
    client = GeminiClient()
    client.cookies = load_jar()
    t0 = time.time()
    try:
        await client.init(timeout=60, auto_refresh=False, auto_close=False)
    except Exception as e:
        print("INIT_ERROR", type(e).__name__, str(e)[:400]); return 2
    dt = time.time() - t0
    print("INIT_OK seconds=%.1f" % dt)
    print("ACCOUNT_STATUS", client.account_status.name, "=", int(client.account_status))
    try:
        models = client.list_models() or []
        print("MODELS_COUNT", len(models))
        ui = client.usage_info or {}
        print("TIER", ui.get("tier"))
        for m in models[:8]:
            print("  model", m.model_name, "| avail", m.is_available)
    except Exception as e:
        print("LISTMODELS_ERROR", type(e).__name__, str(e)[:300])
    try:
        await client.close()
    except Exception:
        pass
    return 0

sys.exit(asyncio.run(main()))
