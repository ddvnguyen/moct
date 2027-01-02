#!/usr/bin/env python3
"""Unit tests for multi-account gemini-mcp (accounts, isolation, async jobs)."""

from __future__ import annotations

import asyncio
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

import accounts
import server


class AccountsRegistryTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def _write_registry(self, data: dict) -> Path:
        p = self.root / "accounts.json"
        p.write_text(json.dumps(data), encoding="utf-8")
        return p

    def test_slug_validation(self) -> None:
        self.assertEqual(accounts.validate_slug("hydra-01"), "hydra-01")
        self.assertEqual(accounts.validate_slug("Acct_2"), "acct_2")
        for bad in ["", "-bad", "../etc", "a" * 33, "has space", "a/b"]:
            with self.assertRaises(accounts.AccountError, msg=bad):
                accounts.validate_slug(bad)

    def test_legacy_fallback_when_file_absent(self) -> None:
        with mock.patch.dict(
            os.environ,
            {
                "GEMINI_COOKIE_FILE": str(self.root / "legacy.json"),
                "GEMINI_COOKIE_PATH": str(self.root / "legacy-cache"),
                "GEMINI_ACCOUNT_LABEL": "legacy@example.com",
            },
            clear=False,
        ):
            reg = accounts.AccountRegistry(accounts_file=self.root / "missing.json", base_dir=self.root)
            acct = reg.resolve("")
            self.assertEqual(acct.label, "legacy@example.com")
            self.assertEqual(acct.cookie_file, self.root / "legacy.json")
            self.assertEqual(acct.cache_dir, self.root / "legacy-cache")

    def test_resolve_default_unknown_disabled_fail_closed(self) -> None:
        c1 = self.root / "a1.json"
        c1.write_text("[]", encoding="utf-8")
        p = self._write_registry(
            {
                "default": "hydra-01",
                "accounts": {
                    "hydra-01": {
                        "label": "hydra.app.01@gmail.com",
                        "tier": "PRO",
                        "cookie_file": str(c1),
                        "cache_dir": str(self.root / "c1"),
                        "enabled": True,
                    },
                    "hydra-02": {
                        "label": "hydra.app.02@gmail.com",
                        "tier": "FREE",
                        "cookie_file": str(self.root / "missing.json"),
                        "cache_dir": str(self.root / "c2"),
                        "enabled": False,
                    },
                },
            }
        )
        reg = accounts.AccountRegistry(accounts_file=p, base_dir=self.root)
        self.assertEqual(reg.resolve("").slug, "hydra-01")
        self.assertEqual(reg.resolve("hydra-01").slug, "hydra-01")

        with self.assertRaises(accounts.AccountError) as ctx_unknown:
            reg.resolve("nope")
        self.assertIn("hydra-01", str(ctx_unknown.exception))

        with self.assertRaises(accounts.AccountError) as ctx_disabled:
            reg.resolve("hydra-02")
        self.assertIn("disabled", str(ctx_disabled.exception))
        self.assertIn("hydra-01", str(ctx_disabled.exception))

        pub = reg.list_public()
        self.assertEqual(pub["default"], "hydra-01")
        self.assertEqual(len(pub["accounts"]), 2)
        dumped = json.dumps(pub)
        self.assertNotIn("cookie_file", dumped)
        self.assertNotIn("cache_dir", dumped)
        self.assertNotIn("a1.json", dumped)

    def test_hot_reload_on_mtime_change(self) -> None:
        p = self._write_registry(
            {
                "default": "acc-1",
                "accounts": {
                    "acc-1": {
                        "label": "one@example.com",
                        "cookie_file": str(self.root / "1.json"),
                        "cache_dir": str(self.root / "c1"),
                        "enabled": True,
                    }
                },
            }
        )
        reg = accounts.AccountRegistry(accounts_file=p, base_dir=self.root)
        self.assertEqual(reg.enabled_slugs(), ["acc-1"])

        accounts.upsert_account(
            p,
            "acc-2",
            self.root / "2.json",
            self.root / "c2",
            label="two@example.com",
            tier="PRO",
            set_default=True,
        )
        self.assertEqual(reg.enabled_slugs(), ["acc-1", "acc-2"])
        self.assertEqual(reg.default, "acc-2")


class ServerToolsTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name)
        c1 = self.root / "a1.json"
        c2 = self.root / "a2.json"
        c1.write_text("[]", encoding="utf-8")
        c2.write_text("[]", encoding="utf-8")
        reg_file = self.root / "accounts.json"
        reg_file.write_text(
            json.dumps(
                {
                    "default": "acc-1",
                    "accounts": {
                        "acc-1": {
                            "label": "one@example.com",
                            "tier": "PRO",
                            "cookie_file": str(c1),
                            "cache_dir": str(self.root / "cache-1"),
                            "enabled": True,
                        },
                        "acc-2": {
                            "label": "two@example.com",
                            "tier": "PRO",
                            "cookie_file": str(c2),
                            "cache_dir": str(self.root / "cache-2"),
                            "enabled": True,
                        },
                    },
                }
            ),
            encoding="utf-8",
        )
        self._orig_registry = server.REGISTRY
        server.REGISTRY = accounts.AccountRegistry(accounts_file=reg_file, base_dir=self.root)
        server._JOBS.clear()

    async def asyncTearDown(self) -> None:
        for job in list(server._JOBS.values()):
            if job.task and not job.task.done():
                job.task.cancel()
        server._JOBS.clear()
        server.REGISTRY = self._orig_registry
        self.tmp.cleanup()

    async def test_list_accounts_and_fail_closed_models(self) -> None:
        raw = await server.gemini_list_accounts()
        data = json.loads(raw)
        self.assertEqual(data["default"], "acc-1")
        self.assertNotIn("a1.json", raw)

        err = json.loads(await server.gemini_list_models(account="unknown"))
        self.assertIn("acc-1", err["error"])

    async def test_cookie_cache_dir_isolated_per_task(self) -> None:
        observed = []

        async def fake_with_run(acct):
            async def fn(_client):
                await asyncio.sleep(0.02)
                observed.append(
                    (
                        acct.slug,
                        str(server._rotate_mod._get_cookie_cache_dir()),
                        str(server._get_access_token_mod._get_cookie_cache_dir()),
                    )
                )
                return acct.slug

            return await server._with_client(acct, fn)

        class FakeClient:
            def __init__(self):
                self.cookies = None

            async def init(self, **_kw):
                await asyncio.sleep(0.01)

            async def close(self):
                return None

        with mock.patch.object(server, "GeminiClient", FakeClient):
            a1 = server.REGISTRY.resolve("acc-1")
            a2 = server.REGISTRY.resolve("acc-2")
            res = await asyncio.gather(fake_with_run(a1), fake_with_run(a2))

        self.assertEqual(sorted(res), ["acc-1", "acc-2"])
        by_slug = {slug: (p1, p2) for slug, p1, p2 in observed}
        self.assertEqual(by_slug["acc-1"], (str(self.root / "cache-1"), str(self.root / "cache-1")))
        self.assertEqual(by_slug["acc-2"], (str(self.root / "cache-2"), str(self.root / "cache-2")))

    async def test_deep_research_job_lifecycle_done_error_timeout(self) -> None:
        # 1. done
        async def fake_done(_acct, fn):
            class C:
                def resolve_model(self, name):
                    return SimpleNamespace(model_name=name)

                async def deep_research(self, *_a, **_kw):
                    await asyncio.sleep(0.05)
                    return SimpleNamespace(
                        done=True,
                        document=SimpleNamespace(ready=True, title="T", content="Report body"),
                        text="",
                    )

            return await fn(C())

        with mock.patch.object(server, "_with_client", fake_done):
            start = json.loads(await server.gemini_deep_research_start("hello", account="acc-1"))
            self.assertEqual(start["status"], "running")
            self.assertEqual(start["account"], "acc-1")
            status_now = json.loads(await server.gemini_deep_research_status(start["job_id"]))
            self.assertEqual(status_now["status"], "running")
            await server._JOBS[start["job_id"]].task
            status_done = json.loads(await server.gemini_deep_research_status(start["job_id"]))
            self.assertEqual(status_done["status"], "done")
            self.assertIn("Report body", status_done["report"])

        # 2. error
        async def fake_error(_acct, _fn):
            raise RuntimeError("boom")

        with mock.patch.object(server, "_with_client", fake_error):
            start = json.loads(await server.gemini_deep_research_start("fail"))
            await server._JOBS[start["job_id"]].task
            st = json.loads(await server.gemini_deep_research_status(start["job_id"]))
            self.assertEqual(st["status"], "error")
            self.assertIn("boom", st["error"])

        # 3. timeout
        async def fake_timeout(_acct, _fn):
            raise asyncio.TimeoutError()

        with mock.patch.object(server, "_with_client", fake_timeout):
            start = json.loads(await server.gemini_deep_research_start("slow", timeout_seconds=1))
            await server._JOBS[start["job_id"]].task
            st = json.loads(await server.gemini_deep_research_status(start["job_id"]))
            self.assertEqual(st["status"], "timeout")

        # 4. unknown job_id
        missing = json.loads(await server.gemini_deep_research_status("dr-doesnotexist"))
        self.assertEqual(missing["status"], "not_found")

        # 5. invalid account fails closed without creating a job
        bad = json.loads(await server.gemini_deep_research_start("hi", account="bad"))
        self.assertIn("error", bad)

    async def test_job_store_bounded_max_50(self) -> None:
        async def fake_done(_acct, fn):
            class C:
                def resolve_model(self, name):
                    return SimpleNamespace(model_name=name)

                async def deep_research(self, *_a, **_kw):
                    return SimpleNamespace(done=True, document=None, text="ok")

            return await fn(C())

        with mock.patch.object(server, "_with_client", fake_done):
            for i in range(55):
                start = json.loads(await server.gemini_deep_research_start(f"p{i}"))
                await server._JOBS[start["job_id"]].task
        self.assertLessEqual(len(server._JOBS), server.MAX_JOBS)


if __name__ == "__main__":
    unittest.main()
