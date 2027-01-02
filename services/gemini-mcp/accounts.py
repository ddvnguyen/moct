"""Multi-account registry for gemini-mcp.

Loads account definitions from `$GEMINI_ACCOUNTS_FILE` (default
`/etc/gemini-mcp/accounts.json`), hot-reloading whenever the file's mtime or
size changes. When that file is absent, falls back to legacy single-account
env vars (`GEMINI_COOKIE_FILE`, `GEMINI_COOKIE_PATH`, `GEMINI_ACCOUNT_LABEL`)
so existing single-account hosts keep working unchanged.
"""

from __future__ import annotations

import json
import os
import re
from dataclasses import dataclass
from pathlib import Path
from typing import Any

SLUG_RE = re.compile(r"^[a-z0-9][a-z0-9_-]{0,31}$")
DEFAULT_ACCOUNTS_FILE = Path("/etc/gemini-mcp/accounts.json")


class AccountError(ValueError):
    """Raised when an account slug is invalid, unknown, or disabled."""


@dataclass(frozen=True)
class AccountConfig:
    slug: str
    label: str
    tier: str | None
    cookie_file: Path
    cache_dir: Path
    enabled: bool = True


def validate_slug(slug: str) -> str:
    s = (slug or "").strip().lower()
    if not SLUG_RE.match(s):
        raise AccountError(
            f"Invalid account slug '{slug}'. Must match {SLUG_RE.pattern}."
        )
    return s


def _legacy_account(base_dir: Path) -> tuple[str, dict[str, AccountConfig]]:
    slug = (os.environ.get("GEMINI_ACCOUNT_SLUG") or "default").strip().lower()
    if not SLUG_RE.match(slug):
        slug = "default"
    cookie_file = Path(os.environ.get("GEMINI_COOKIE_FILE") or (base_dir / "cookies.json"))
    cache_dir = Path(os.environ.get("GEMINI_COOKIE_PATH") or (base_dir / "cache"))
    label = os.environ.get("GEMINI_ACCOUNT_LABEL") or "gemini-agent"
    tier = os.environ.get("GEMINI_ACCOUNT_TIER") or None
    acct = AccountConfig(
        slug=slug,
        label=label,
        tier=tier,
        cookie_file=cookie_file,
        cache_dir=cache_dir,
        enabled=True,
    )
    return slug, {slug: acct}


def _parse_registry(data: dict[str, Any]) -> tuple[str, dict[str, AccountConfig]]:
    if not isinstance(data, dict):
        raise AccountError("accounts.json root must be a JSON object")
    raw_accounts = data.get("accounts")
    if not isinstance(raw_accounts, dict) or not raw_accounts:
        raise AccountError("accounts.json must contain a non-empty 'accounts' object")

    accounts: dict[str, AccountConfig] = {}
    for raw_slug, cfg in raw_accounts.items():
        slug = validate_slug(str(raw_slug))
        if not isinstance(cfg, dict):
            raise AccountError(f"Account '{slug}' entry must be a JSON object")
        cookie_file = cfg.get("cookie_file")
        cache_dir = cfg.get("cache_dir")
        if not cookie_file or not isinstance(cookie_file, str):
            raise AccountError(f"Account '{slug}' missing valid 'cookie_file'")
        if not cache_dir or not isinstance(cache_dir, str):
            cache_dir = str(Path(cookie_file).parent / "cache")
        accounts[slug] = AccountConfig(
            slug=slug,
            label=str(cfg.get("label") or slug),
            tier=str(cfg["tier"]) if cfg.get("tier") is not None else None,
            cookie_file=Path(cookie_file),
            cache_dir=Path(cache_dir),
            enabled=bool(cfg.get("enabled", True)),
        )

    default_slug = str(data.get("default") or "").strip().lower()
    if not default_slug:
        default_slug = next(iter(accounts))
    elif default_slug not in accounts:
        raise AccountError(
            f"accounts.json default '{default_slug}' is not in accounts: "
            f"{', '.join(sorted(accounts))}"
        )
    return default_slug, accounts


class AccountRegistry:
    """Hot-reloading multi-account registry backed by accounts.json."""

    def __init__(
        self,
        accounts_file: Path | str | None = None,
        base_dir: Path | str | None = None,
    ) -> None:
        env_file = os.environ.get("GEMINI_ACCOUNTS_FILE")
        self.accounts_file = Path(accounts_file or env_file or DEFAULT_ACCOUNTS_FILE)
        self.base_dir = Path(base_dir or Path(__file__).resolve().parent)
        self._mtime_sig: tuple[int, int] | None = None
        self._default: str = ""
        self._accounts: dict[str, AccountConfig] = {}
        self.reload()

    def reload(self) -> None:
        if self.accounts_file.is_file():
            st = self.accounts_file.stat()
            sig = (st.st_mtime_ns, st.st_size)
            data = json.loads(self.accounts_file.read_text(encoding="utf-8"))
            self._default, self._accounts = _parse_registry(data)
            self._mtime_sig = sig
        else:
            self._default, self._accounts = _legacy_account(self.base_dir)
            self._mtime_sig = None

    def reload_if_changed(self) -> None:
        if self.accounts_file.is_file():
            st = self.accounts_file.stat()
            sig = (st.st_mtime_ns, st.st_size)
            if sig != self._mtime_sig:
                self.reload()
        elif self._mtime_sig is not None:
            self.reload()

    @property
    def default(self) -> str:
        self.reload_if_changed()
        return self._default

    @property
    def accounts(self) -> dict[str, AccountConfig]:
        self.reload_if_changed()
        return dict(self._accounts)

    def enabled_slugs(self) -> list[str]:
        self.reload_if_changed()
        return sorted(slug for slug, acct in self._accounts.items() if acct.enabled)

    def resolve(self, account: str | None = "") -> AccountConfig:
        """Resolve an account slug, failing closed for unknown or disabled slugs."""
        self.reload_if_changed()
        enabled = sorted(slug for slug, acct in self._accounts.items() if acct.enabled)
        enabled_msg = ", ".join(enabled) if enabled else "(none)"

        raw = (account or "").strip()
        if not raw:
            acct = self._accounts.get(self._default)
            if acct is None or not acct.enabled:
                raise AccountError(
                    f"Default account '{self._default}' is missing or disabled. "
                    f"Enabled accounts: {enabled_msg}"
                )
            return acct

        slug = raw.lower()
        if not SLUG_RE.match(slug):
            raise AccountError(
                f"Invalid account slug '{raw}'. Must match {SLUG_RE.pattern}. "
                f"Enabled accounts: {enabled_msg}"
            )
        acct = self._accounts.get(slug)
        if acct is None:
            raise AccountError(
                f"Unknown account '{slug}'. Enabled accounts: {enabled_msg}"
            )
        if not acct.enabled:
            raise AccountError(
                f"Account '{slug}' is disabled. Enabled accounts: {enabled_msg}"
            )
        return acct

    def list_public(self) -> dict[str, Any]:
        """Return public metadata only (never cookies or secret file paths)."""
        self.reload_if_changed()
        items = []
        for slug in sorted(self._accounts):
            acct = self._accounts[slug]
            items.append(
                {
                    "slug": acct.slug,
                    "label": acct.label,
                    "tier": acct.tier,
                    "default": acct.slug == self._default,
                    "enabled": acct.enabled,
                    "cookie_present": acct.cookie_file.is_file(),
                }
            )
        return {"default": self._default, "accounts": items}


def upsert_account(
    accounts_file: Path | str,
    slug: str,
    cookie_file: Path | str,
    cache_dir: Path | str,
    *,
    label: str = "",
    tier: str | None = None,
    enabled: bool = True,
    set_default: bool = False,
) -> dict[str, Any]:
    """Atomically upsert an account entry into accounts.json."""
    clean_slug = validate_slug(slug)
    path = Path(accounts_file)

    data: dict[str, Any] = {"default": clean_slug, "accounts": {}}
    if path.is_file():
        loaded = json.loads(path.read_text(encoding="utf-8"))
        if isinstance(loaded, dict):
            data = loaded
            if not isinstance(data.get("accounts"), dict):
                data["accounts"] = {}

    existing = data["accounts"].get(clean_slug)
    existing = existing if isinstance(existing, dict) else {}

    entry: dict[str, Any] = {
        "label": label or existing.get("label") or clean_slug,
        "cookie_file": str(cookie_file),
        "cache_dir": str(cache_dir),
        "enabled": bool(enabled),
    }
    resolved_tier = tier if tier is not None else existing.get("tier")
    if resolved_tier is not None:
        entry["tier"] = resolved_tier

    data["accounts"][clean_slug] = entry
    if set_default or not data.get("default"):
        data["default"] = clean_slug

    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_name(f".{path.name}.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(data, indent=2) + "\n", encoding="utf-8")
    os.chmod(tmp, 0o644)
    os.replace(tmp, path)
    return data
