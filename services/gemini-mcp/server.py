#!/usr/bin/env python3
"""Gemini web MCP server (multi-account).

Exposes gemini.google.com sessions as MCP tools so agents can research and plan
with Google's Gemini models across one or more configured accounts:
  - Neon      (gemini-neon, "Deeper analysis")  — planning, hard reasoning
  - Helium    (gemini-helium, "Everyday help")  — guiding, troubleshooting
  - Auto      (gemini-auto)                      — research, routing default
Legacy "hydrogen" aliases resolve to Helium.

The gemini-webapi==2.1.1 `extended_thinking` parameter is boolean-only: True
enables extended thinking, False leaves standard mode. There are no effort
levels (no low/medium/high).

Accounts are loaded from `$GEMINI_ACCOUNTS_FILE` (default
`/etc/gemini-mcp/accounts.json`, hot-reloaded on mtime change). When absent,
falls back to legacy `$GEMINI_COOKIE_FILE` + `$GEMINI_COOKIE_PATH` +
`$GEMINI_ACCOUNT_LABEL`.
"""

from __future__ import annotations

import asyncio
import contextvars
import importlib
import json
import os
import time
import uuid
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

BASE = Path(__file__).resolve().parent
os.environ.setdefault("GEMINI_COOKIE_PATH", str(BASE / "cache"))

from accounts import AccountConfig, AccountError, AccountRegistry  # noqa: E402
from curl_cffi.requests import Cookies  # noqa: E402
from gemini_webapi import GeminiClient  # noqa: E402
from gemini_webapi.utils import set_log_level  # noqa: E402
from mcp.server.mcpserver import MCPServer  # noqa: E402
from mcp.types import ToolAnnotations  # noqa: E402

_rotate_mod = importlib.import_module("gemini_webapi.utils.rotate_1psidts")
_get_access_token_mod = importlib.import_module("gemini_webapi.utils.get_access_token")

# Task-local cookie cache directory override so concurrent accounts never race
# on process-global os.environ["GEMINI_COOKIE_PATH"] inside gemini-webapi==2.1.1.
_CURRENT_COOKIE_CACHE_DIR: contextvars.ContextVar[str | None] = contextvars.ContextVar(
    "gemini_cookie_cache_dir", default=None
)
_ORIG_GET_COOKIE_CACHE_DIR = _rotate_mod._get_cookie_cache_dir
_CACHE_PATCH_INSTALLED = False


def _isolated_get_cookie_cache_dir() -> Path:
    override = _CURRENT_COOKIE_CACHE_DIR.get()
    if override:
        return Path(override)
    return _ORIG_GET_COOKIE_CACHE_DIR()


def _install_cookie_cache_isolation() -> None:
    """Patch both gemini_webapi modules that call _get_cookie_cache_dir."""
    global _CACHE_PATCH_INSTALLED
    if _CACHE_PATCH_INSTALLED:
        return
    _rotate_mod._get_cookie_cache_dir = _isolated_get_cookie_cache_dir
    _get_access_token_mod._get_cookie_cache_dir = _isolated_get_cookie_cache_dir
    _CACHE_PATCH_INSTALLED = True


_install_cookie_cache_isolation()

REGISTRY = AccountRegistry(base_dir=BASE)
_LOCKS: dict[str, asyncio.Lock] = {}

MAX_JOBS = 50
JOB_TTL_SECONDS = 2 * 3600


@dataclass
class ResearchJob:
    job_id: str
    account: str
    model: str
    status: str = "running"
    created_at: float = field(default_factory=time.time)
    finished_at: float | None = None
    report: str | None = None
    error: str | None = None
    task: asyncio.Task[Any] | None = None

    def elapsed_seconds(self) -> float:
        end = self.finished_at if self.finished_at is not None else time.time()
        return round(max(0.0, end - self.created_at), 2)

    def to_public(self) -> dict[str, Any]:
        out: dict[str, Any] = {
            "job_id": self.job_id,
            "account": self.account,
            "model": self.model,
            "status": self.status,
            "elapsed_seconds": self.elapsed_seconds(),
        }
        if self.report is not None:
            out["report"] = self.report
        if self.error is not None:
            out["error"] = self.error
        return out


_JOBS: dict[str, ResearchJob] = {}

MODEL_ALIASES = {
    "neon": "gemini-neon",
    "4-neon": "gemini-neon",
    "gemini-neon": "gemini-neon",
    "gemini-4-neon": "gemini-neon",
    "deeper-analysis": "gemini-neon",
    "helium": "gemini-helium",
    "gemini-helium": "gemini-helium",
    "everyday-help": "gemini-helium",
    # Legacy Hydrogen name: kept as clean aliases for Helium.
    "hydrogen": "gemini-helium",
    "4-hydrogen": "gemini-helium",
    "gemini-4-hydrogen": "gemini-helium",
    "auto": "gemini-auto",
    "gemini-auto": "gemini-auto",
    "": "gemini-neon",
}

mcp = MCPServer(
    "gemini-web",
    instructions=(
        "Research and planning via configured gemini.google.com sessions (multi-account). "
        "Call gemini_list_accounts to inspect available account slugs; omit `account` to use the default. "
        "Routing: Research -> model='gemini-auto' with extended_thinking=False (or gemini_deep_research_start); "
        "Guiding -> model='gemini-helium' with extended_thinking=False; "
        "Troubleshooting help -> model='gemini-helium' with extended_thinking=True; "
        "Planning -> model='gemini-neon' with extended_thinking=False. "
        "extended_thinking is boolean-only (gemini-webapi==2.1.1 has no effort levels). "
        "Prefer gemini_deep_research_start + gemini_deep_research_status over synchronous gemini_deep_research "
        "when calling through gateways with HTTP timeouts."
    ),
)


def _get_lock(slug: str) -> asyncio.Lock:
    lock = _LOCKS.get(slug)
    if lock is None:
        lock = asyncio.Lock()
        _LOCKS[slug] = lock
    return lock


def _prune_jobs(now: float | None = None) -> None:
    ts = now if now is not None else time.time()
    expired = [jid for jid, job in _JOBS.items() if ts - job.created_at > JOB_TTL_SECONDS]
    for jid in expired:
        _JOBS.pop(jid, None)
    while len(_JOBS) >= MAX_JOBS:
        # Prefer evicting the oldest finished job before touching running jobs.
        finished = [j for j in _JOBS.values() if j.status != "running"]
        candidates = finished if finished else list(_JOBS.values())
        oldest = min(candidates, key=lambda j: j.created_at)
        _JOBS.pop(oldest.job_id, None)


def _load_jar(cookie_file: Path) -> Cookies:
    if not cookie_file.is_file():
        raise FileNotFoundError(f"Cookie file not found for account: {cookie_file.name}")
    raw = json.loads(cookie_file.read_text(encoding="utf-8"))
    jar = Cookies()
    for c in raw:
        jar.set(
            c["name"],
            c["value"],
            domain=c.get("domain", ".google.com"),
            path=c.get("path", "/"),
            secure=bool(c.get("secure", True)),
        )
    return jar


def _resolve_model(model: str) -> str:
    key = (model or "").strip().lower()
    return MODEL_ALIASES.get(key, key)


def _select_model(client: GeminiClient, requested: str) -> tuple[str, str | None]:
    """Resolve a requested model against the models this account offers.

    Falls back to gemini-auto (or the first available model) when the account
    does not expose the requested model (for example a non-PRO account that
    does not offer Neon/Helium).
    """
    try:
        return client.resolve_model(requested).model_name, None
    except ValueError:
        models = client.list_models() or []
        available = [m for m in models if m.is_available] or models
        if not available:
            return requested, None
        fallback = next((m for m in available if m.model_name == "gemini-auto"), available[0])
        return fallback.model_name, (
            f"requested model '{requested}' is not available on this account; used '{fallback.model_name}'"
        )


async def _with_client(acct: AccountConfig, fn):
    """Run `fn(client)` serialized per account with isolated cookie cache dir."""
    async with _get_lock(acct.slug):
        acct.cache_dir.mkdir(parents=True, exist_ok=True)
        try:
            os.chmod(acct.cache_dir, 0o700)
        except OSError:
            pass
        token = _CURRENT_COOKIE_CACHE_DIR.set(str(acct.cache_dir))
        try:
            set_log_level("WARNING")
            client = GeminiClient()
            client.cookies = _load_jar(acct.cookie_file)
            await client.init(timeout=120, auto_refresh=False, auto_close=False)
            try:
                return await fn(client)
            finally:
                try:
                    await client.close()
                except Exception:
                    pass
        finally:
            _CURRENT_COOKIE_CACHE_DIR.reset(token)


def _format_output(output: Any) -> str:
    parts: list[str] = []
    text = (output.text or "").strip()
    if text:
        parts.append(text)
    citations = getattr(output, "citations", None) or []
    if citations:
        lines = []
        for c in citations:
            url = getattr(c, "url", None)
            title = getattr(c, "title", None) or url
            if url:
                lines.append(f"- {title}: {url}")
        if lines:
            parts.append("\n## Sources\n" + "\n".join(lines))
    return "\n".join(parts) if parts else "(empty response)"


def _format_deep_research_result(result: Any) -> str:
    doc = getattr(result, "document", None)
    if doc and getattr(doc, "ready", False):
        header = f"# {doc.title}\n\n" if getattr(doc, "title", None) else ""
        return f"{header}{doc.content}"
    if getattr(result, "text", None):
        return str(result.text)
    return "Deep research did not return a report before timeout."


def _error_json(message: str) -> str:
    return json.dumps({"error": message}, indent=2)


@mcp.tool(annotations=ToolAnnotations(read_only_hint=True))
async def gemini_list_accounts() -> str:
    """List configured Gemini accounts without leaking cookies or secret file paths."""
    return json.dumps(REGISTRY.list_public(), indent=2)


@mcp.tool(annotations=ToolAnnotations(read_only_hint=True))
async def gemini_list_models(account: str = "") -> str:
    """List the Gemini web models available to the selected account plus quota usage."""
    try:
        acct = REGISTRY.resolve(account)
    except AccountError as e:
        return _error_json(str(e))

    async def run(client: GeminiClient):
        models = client.list_models() or []
        data = {
            "account": acct.slug,
            "label": acct.label,
            "account_status": str(client.account_status),
            "tier": (client.usage_info or {}).get("tier") or acct.tier,
            "models": [
                {
                    "name": m.model_name,
                    "display_name": m.display_name,
                    "description": m.description,
                    "aliases": m.aliases,
                    "available": m.is_available,
                }
                for m in models
            ],
            "usage": client.usage_info,
        }
        return json.dumps(data, indent=2)

    return await _with_client(acct, run)


@mcp.tool(annotations=ToolAnnotations(read_only_hint=False))
async def gemini_chat(
    prompt: str,
    model: str = "gemini-neon",
    extended_thinking: bool = False,
    temporary: bool = True,
    timeout_seconds: int = 90,
    account: str = "",
) -> str:
    """One-shot chat: ask Gemini web a prompt and return its answer.

    Args:
        prompt: The question or task. Be specific and self-contained.
        model: 'gemini-neon' (Deeper analysis; default, planning), 'gemini-helium' (Everyday help; guiding/troubleshooting; can take ~1 min), or 'gemini-auto' (research).
        extended_thinking: Boolean only (gemini-webapi==2.1.1 has no effort levels). Enable Gemini's extended thinking mode (slower, deeper).
        temporary: If true (default), the chat is not saved to Gemini history.
        timeout_seconds: Max seconds to wait for the answer (default 90).
        account: Optional account slug from gemini_list_accounts (omit for default).
    """
    try:
        acct = REGISTRY.resolve(account)
    except AccountError as e:
        return _error_json(str(e))

    async def run(client: GeminiClient):
        resolved, note = _select_model(client, _resolve_model(model))
        label = f"[account: {acct.slug} | model: {resolved}]" + (f" ({note})" if note else "")
        try:
            output = await asyncio.wait_for(
                client.generate_content(
                    prompt,
                    model=resolved,
                    extended_thinking=extended_thinking,
                    temporary=temporary,
                ),
                timeout=max(1, timeout_seconds),
            )
        except asyncio.TimeoutError:
            return f"{label} Timed out after {timeout_seconds}s waiting for Gemini."
        return f"{label}\n\n{_format_output(output)}"

    return await _with_client(acct, run)


@mcp.tool(annotations=ToolAnnotations(read_only_hint=False))
async def gemini_deep_research(
    prompt: str,
    model: str = "gemini-neon",
    timeout_seconds: int = 900,
    poll_interval_seconds: int = 10,
    account: str = "",
) -> str:
    """Run Gemini Deep Research end-to-end (plan -> confirm -> wait -> report).

    Retained for direct loopback/tailnet CLI callers. Gateway callers should use
    gemini_deep_research_start + gemini_deep_research_status to avoid HTTP timeouts.
    """
    try:
        acct = REGISTRY.resolve(account)
    except AccountError as e:
        return _error_json(str(e))

    async def run(client: GeminiClient):
        resolved, note = _select_model(client, _resolve_model(model))
        label = f"[account: {acct.slug} | model: {resolved}]" + (f" ({note})" if note else "")
        try:
            result = await asyncio.wait_for(
                client.deep_research(
                    prompt,
                    poll_interval=float(poll_interval_seconds),
                    timeout=float(timeout_seconds),
                    model=resolved,
                ),
                timeout=float(timeout_seconds) + 60,
            )
        except asyncio.TimeoutError:
            return f"{label} Deep research timed out after {timeout_seconds}s."
        except Exception as e:
            return f"{label} Deep research failed: {type(e).__name__}: {e}"
        report = _format_deep_research_result(result)
        return f"{label}; done: {result.done}\n\n{report}"

    return await _with_client(acct, run)


async def _run_research_job(
    job: ResearchJob,
    acct: AccountConfig,
    prompt: str,
    requested_model: str,
    timeout_seconds: int,
    poll_interval_seconds: int,
) -> None:
    try:
        async def run(client: GeminiClient):
            resolved, _note = _select_model(client, requested_model)
            job.model = resolved
            return await asyncio.wait_for(
                client.deep_research(
                    prompt,
                    poll_interval=float(poll_interval_seconds),
                    timeout=float(timeout_seconds),
                    model=resolved,
                ),
                timeout=max(1.0, float(timeout_seconds)),
            )

        result = await _with_client(acct, run)
        job.report = _format_deep_research_result(result)
        job.status = "done"
    except asyncio.TimeoutError:
        job.status = "timeout"
        job.error = f"Deep research timed out after {timeout_seconds}s."
    except Exception as e:
        job.status = "error"
        job.error = f"{type(e).__name__}: {e}"
    finally:
        job.finished_at = time.time()


@mcp.tool(annotations=ToolAnnotations(read_only_hint=False))
async def gemini_deep_research_start(
    prompt: str,
    model: str = "gemini-neon",
    timeout_seconds: int = 900,
    poll_interval_seconds: int = 10,
    account: str = "",
) -> str:
    """Start an async Gemini Deep Research job and return its job_id immediately (<5s).

    Poll progress with gemini_deep_research_status(job_id).
    """
    try:
        acct = REGISTRY.resolve(account)
    except AccountError as e:
        return _error_json(str(e))

    _prune_jobs()
    requested_model = _resolve_model(model)
    job_id = f"dr-{uuid.uuid4().hex[:12]}"
    job = ResearchJob(job_id=job_id, account=acct.slug, model=requested_model, status="running")
    _JOBS[job_id] = job
    job.task = asyncio.create_task(
        _run_research_job(
            job,
            acct,
            prompt,
            requested_model,
            timeout_seconds=max(1, timeout_seconds),
            poll_interval_seconds=max(1, poll_interval_seconds),
        )
    )
    return json.dumps(
        {
            "job_id": job.job_id,
            "account": job.account,
            "model": job.model,
            "status": job.status,
        },
        indent=2,
    )


@mcp.tool(annotations=ToolAnnotations(read_only_hint=True))
async def gemini_deep_research_status(job_id: str) -> str:
    """Return status (and report when done) for a job started by gemini_deep_research_start."""
    _prune_jobs()
    job = _JOBS.get((job_id or "").strip())
    if job is None:
        return json.dumps(
            {
                "job_id": job_id,
                "status": "not_found",
                "error": f"Unknown or expired job_id '{job_id}'.",
            },
            indent=2,
        )
    return json.dumps(job.to_public(), indent=2)


@mcp.tool(annotations=ToolAnnotations(read_only_hint=True))
async def gemini_deep_research_plan(
    prompt: str,
    model: str = "gemini-neon",
    timeout_seconds: int = 90,
    account: str = "",
) -> str:
    """Propose a Gemini Deep Research plan (plan -> review) without starting the research run."""
    try:
        acct = REGISTRY.resolve(account)
    except AccountError as e:
        return _error_json(str(e))

    async def run(client: GeminiClient):
        resolved, note = _select_model(client, _resolve_model(model))
        label = f"[account: {acct.slug} | model: {resolved}]" + (f" ({note})" if note else "")
        try:
            plan = await asyncio.wait_for(
                client.create_deep_research_plan(prompt, model=resolved),
                timeout=max(1, timeout_seconds),
            )
        except asyncio.TimeoutError:
            return f"{label} Deep research plan timed out after {timeout_seconds}s (Gemini may not have Deep Research enabled for this account/model)."
        except Exception as e:
            return f"{label} Deep research plan failed: {type(e).__name__}: {e}"
        return json.dumps(
            {
                "account": acct.slug,
                "model": resolved,
                "title": plan.title,
                "query": plan.query,
                "steps": plan.steps,
                "eta": plan.eta_text,
                "confirm_prompt": plan.confirm_prompt,
            },
            indent=2,
        )

    return await _with_client(acct, run)


if __name__ == "__main__":
    mcp.run(transport="stdio")
