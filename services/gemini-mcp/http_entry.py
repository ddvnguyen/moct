#!/usr/bin/env python3
"""Gemini web MCP server - Streamable HTTP entrypoint.

Exposes the same gemini-web MCP tools over Streamable HTTP bound strictly to
127.0.0.1 so remote agents (dsh-v on server-02) can reach them via
tailnet-expose@8311 on server-00 (100.127.245.31).

Cookies live in /mnt/workspace/gemini-mcp/cookies.json (chmod 600).
This entrypoint MUST NOT be exposed directly; always front with tailnet-expose.
"""

import asyncio
import os
import sys
from pathlib import Path

BASE = Path(__file__).resolve().parent
os.environ.setdefault("GEMINI_COOKIE_PATH", str(BASE / "cache"))

sys.path.insert(0, str(BASE))
from mcp.server.transport_security import TransportSecuritySettings  # noqa: E402
from server import mcp  # noqa: E402


async def _main() -> None:
    """Run the MCP server over Streamable HTTP on loopback."""
    # Allow loopback + tailnet-expose host (socat forwards Host header as-is).
    security = TransportSecuritySettings(
        allowed_hosts=[
            "127.0.0.1:8311",
            "localhost:8311",
            "100.127.245.31:8311",
            "100.108.233.103:8311",
            "10.10.10.60:8311",
        ],
    )
    await mcp.run_streamable_http_async(
        host="127.0.0.1",
        port=8311,
        streamable_http_path="/mcp",
        json_response=False,
        stateless_http=True,
        transport_security=security,
    )


if __name__ == "__main__":
    asyncio.run(_main())
