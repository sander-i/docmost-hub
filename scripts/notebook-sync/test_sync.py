#!/usr/bin/env python3
"""Unit tests for the Notebook Sync worker (stdlib unittest, mocked HTTP)."""

from __future__ import annotations

import copy
import importlib.util
import io
import json
import os
import stat
import sys
import tempfile
import unittest
import urllib.error
import urllib.parse
from pathlib import Path
from unittest import mock


SCRIPT_DIR = Path(__file__).resolve().parent
WORKER_PATH = SCRIPT_DIR / "sync.py"
SPEC = importlib.util.spec_from_file_location("notebook_sync_worker", WORKER_PATH)
if SPEC is None or SPEC.loader is None:  # pragma: no cover - setup failure
    raise RuntimeError(f"Cannot load worker module from {WORKER_PATH}")
sync = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = sync
SPEC.loader.exec_module(sync)


def make_space(
    space_id: str = "s1",
    name: str = "Engineering",
    slug: str = "engineering",
    description: str = "",
) -> dict:
    return {
        "id": space_id,
        "name": name,
        "slug": slug,
        "description": description,
    }


def make_page(
    page_id: str,
    title: str = "Page",
    space_id: str = "s1",
    space_slug: str = "engineering",
    space_name: str = "Engineering",
    path: list | None = None,
    url: str | None = None,
    updated_at: str = "2026-01-01T00:00:00.000Z",
    parent_page_id: str | None = None,
) -> dict:
    if path is None:
        path = [title]
    if url is None:
        url = f"https://docmost.example.com/s/{space_slug}/p/{page_id}"
    return {
        "id": page_id,
        "slugId": f"slug-{page_id}",
        "title": title,
        "spaceId": space_id,
        "spaceSlug": space_slug,
        "spaceName": space_name,
        "parentPageId": parent_page_id,
        "position": 0,
        "path": list(path),
        "url": url,
        "createdAt": "2026-01-01T00:00:00.000Z",
        "updatedAt": updated_at,
    }


def make_manifest(
    spaces: list,
    pages: list,
    workspace_id: str = "ws-1",
) -> dict:
    return {
        "generatedAt": "2026-01-01T00:00:00.000Z",
        "workspaceId": workspace_id,
        "spaces": list(spaces),
        "pages": list(pages),
    }


class FakeHttp:
    """In-memory fake for SyncWorker's two HTTP methods."""

    def __init__(self, manifest_payload: dict | None = None) -> None:
        self.manifest_payload = manifest_payload or make_manifest([], [])
        self.page_markdowns: dict[str, str] = {}
        self.missing_page_ids: set[str] = set()
        self.omit_page_ids: set[str] = set()
        self.notebooks: list[dict] = []
        self.created_notebooks: list[dict] = []
        self.created_sources: list[dict] = []
        self.deleted_sources: list[str] = []
        self.calls: list[tuple] = []
        self.source_counter = 0
        self.notebook_counter = 0
        self.fail_source_page_ids: set[str] = set()
        self.delete_not_found: set[str] = set()
        self.delete_fail_ids: set[str] = set()
        self.ping_error: Exception | None = None
        self.manifest_error: Exception | None = None
        self.pages_error: Exception | None = None
        self.notebook_list_error: Exception | None = None
        self.notebook_create_error: Exception | None = None
        self.manual_sources = ["source:manual-keep"]

    def docmost_post(self, path: str, payload=None):
        self.calls.append(("docmost", "POST", path, copy.deepcopy(payload)))
        if path == "/api/notebook-sync/ping":
            if self.ping_error is not None:
                raise self.ping_error
            return {"ok": True, "workspaceId": self.manifest_payload["workspaceId"]}
        if path == "/api/notebook-sync/manifest":
            if self.manifest_error is not None:
                raise self.manifest_error
            return copy.deepcopy(self.manifest_payload)
        if path == "/api/notebook-sync/pages":
            if self.pages_error is not None:
                raise self.pages_error
            ids = list(payload.get("pageIds", [])) if isinstance(payload, dict) else []
            by_id = {page["id"]: page for page in self.manifest_payload["pages"]}
            pages = []
            missing = []
            for page_id in ids:
                if page_id in self.missing_page_ids:
                    missing.append(page_id)
                    continue
                if page_id in self.omit_page_ids:
                    continue
                if page_id not in self.page_markdowns:
                    missing.append(page_id)
                    continue
                page = copy.deepcopy(by_id.get(page_id, {"id": page_id}))
                page["markdown"] = self.page_markdowns[page_id]
                pages.append(page)
            return {
                "generatedAt": "2026-01-01T00:00:00.000Z",
                "pages": pages,
                "missingPageIds": missing,
            }
        raise AssertionError(f"Unexpected Docmost request: POST {path}")

    def open_notebook_request(self, method: str, path: str, payload=None):
        self.calls.append(
            ("open_notebook", method, path, copy.deepcopy(payload))
        )
        if method == "GET" and path == "/api/notebooks":
            if self.notebook_list_error is not None:
                raise self.notebook_list_error
            return copy.deepcopy(self.notebooks)
        if method == "POST" and path == "/api/notebooks":
            if self.notebook_create_error is not None:
                raise self.notebook_create_error
            self.notebook_counter += 1
            notebook_id = f"notebook:new-{self.notebook_counter}"
            record = copy.deepcopy(payload)
            self.created_notebooks.append(record)
            self.notebooks.append(
                {"id": notebook_id, "name": record.get("name")}
            )
            return {"id": notebook_id, "name": record.get("name")}
        if method == "POST" and path == "/api/sources/json":
            page_id = None
            for line in str(payload.get("content", "")).splitlines():
                if line.startswith("Page ID: "):
                    page_id = line[len("Page ID: ") :]
                    break
            if page_id in self.fail_source_page_ids:
                raise sync.HttpError("HTTP 500 source create failed", status=500)
            self.source_counter += 1
            source_id = f"source:new-{self.source_counter}"
            self.created_sources.append(
                {"id": source_id, "payload": copy.deepcopy(payload)}
            )
            return {
                "id": source_id,
                "command_id": f"cmd-{self.source_counter}",
                "status": "queued",
            }
        if method == "DELETE" and path.startswith("/api/sources/"):
            source_id = urllib.parse.unquote(path[len("/api/sources/") :])
            if source_id in self.delete_not_found:
                raise sync.HttpError("HTTP 404 source already gone", status=404)
            if source_id in self.delete_fail_ids:
                raise sync.HttpError("HTTP 500 source delete failed", status=500)
            self.deleted_sources.append(source_id)
            return {"ok": True}
        raise AssertionError(
            f"Unexpected Open Notebook request: {method} {path}"
        )

    def open_notebook_writes(self) -> list[tuple]:
        writes = []
        for call in self.calls:
            if call[0] != "open_notebook":
                continue
            _, method, path, _ = call
            if method == "DELETE" or (
                method == "POST"
                and path in ("/api/notebooks", "/api/sources/json")
            ):
                writes.append(call)
        return writes


def make_config(
    tmp: str,
    space_map: dict | None = None,
    default_notebook: str | None = None,
    exclude_spaces: list | None = None,
    dry_run: bool = False,
    force: bool = False,
    state_name: str = "state.json",
):
    return sync.Config(
        docmost_base_url="http://docmost.test",
        docmost_sync_token="doc-secret-token",
        open_notebook_base_url="http://onb.test",
        open_notebook_password="onb-secret-password",
        state_file=Path(tmp) / state_name,
        space_map=dict(space_map if space_map is not None else {}),
        default_notebook=default_notebook,
        exclude_spaces=list(exclude_spaces or []),
        dry_run=dry_run,
        force=force,
        verbose=False,
    )


def state_entry(
    page: dict,
    notebook_id: str,
    source_id: str,
    markdown: str = "",
    manifest_hash: str | None = None,
    fingerprint: str | None = None,
) -> dict:
    if manifest_hash is None:
        manifest_hash = sync.compute_manifest_hash(page)
    if fingerprint is None:
        title = sync.build_source_title(page)
        content = sync.build_source_content(page, markdown)
        fingerprint = sync.compute_fingerprint(title, content, notebook_id)
    return {
        "sourceId": source_id,
        "notebookId": notebook_id,
        "title": sync.build_source_title(page),
        "spaceSlug": page["spaceSlug"],
        "path": list(page["path"]),
        "url": page["url"],
        "manifestHash": manifest_hash,
        "fingerprint": fingerprint,
    }


def run_worker(config, http, state: dict | None = None, verbose: bool = False):
    out = io.StringIO()
    err = io.StringIO()
    logger = sync.RunLogger(verbose=verbose, out=out, err=err)
    if state is None:
        state = sync.load_state(config.state_file)
    worker = sync.SyncWorker(config, http, logger, state)
    code = worker.run()
    return worker, code, out.getvalue(), err.getvalue()


class TestHashingAndTemplates(unittest.TestCase):
    def test_fingerprint_stability_and_sensitivity(self):
        base = sync.compute_fingerprint("title", "content", "notebook:1")
        self.assertEqual(
            base, sync.compute_fingerprint("title", "content", "notebook:1")
        )
        self.assertNotEqual(
            base, sync.compute_fingerprint("title2", "content", "notebook:1")
        )
        self.assertNotEqual(
            base, sync.compute_fingerprint("title", "content2", "notebook:1")
        )
        self.assertNotEqual(
            base, sync.compute_fingerprint("title", "content", "notebook:2")
        )

    def test_manifest_hash_is_canonical_and_stable(self):
        page = make_page("p1", title="Guide", path=["Docs", "Guide"])
        expected = sync.sha256_hex(
            json.dumps(
                {field: page[field] for field in sync.MANIFEST_HASH_FIELDS},
                sort_keys=True,
                ensure_ascii=False,
            )
        )
        self.assertEqual(sync.compute_manifest_hash(page), expected)

        reordered = {key: page[key] for key in reversed(list(page.keys()))}
        self.assertEqual(sync.compute_manifest_hash(reordered), expected)

        changed = dict(page)
        changed["updatedAt"] = "2026-02-02T00:00:00.000Z"
        self.assertNotEqual(sync.compute_manifest_hash(changed), expected)

        changed_path = dict(page)
        changed_path["path"] = ["Docs", "Renamed"]
        self.assertNotEqual(sync.compute_manifest_hash(changed_path), expected)

    def test_source_title_and_content_match_exact_template(self):
        page = make_page(
            "p1",
            title="Getting Started",
            space_id="s-guides",
            space_slug="guides",
            space_name="Engineering",
            path=["Guides", "Getting Started"],
            url="https://docmost.example.com/s/guides/p/getting-started",
            updated_at="2026-12-22T01:02:03.000Z",
        )
        self.assertEqual(
            sync.build_source_title(page),
            "Engineering / Guides / Getting Started",
        )
        expected = (
            "Docmost 页面：https://docmost.example.com/s/guides/p/getting-started\n"
            "Page ID: p1\n"
            "Space: Engineering\n"
            "Path: Engineering / Guides / Getting Started\n"
            "Updated: 2026-12-22T01:02:03.000Z\n"
            "\n"
            "# Getting Started\n"
            "\n"
            "## 正文\nhello"
        )
        self.assertEqual(
            sync.build_source_content(page, "## 正文\nhello"), expected
        )

        empty_expected = (
            "Docmost 页面：https://docmost.example.com/s/guides/p/getting-started\n"
            "Page ID: p1\n"
            "Space: Engineering\n"
            "Path: Engineering / Guides / Getting Started\n"
            "Updated: 2026-12-22T01:02:03.000Z\n"
            "\n"
            "# Getting Started\n"
            "\n"
        )
        self.assertEqual(sync.build_source_content(page, None), empty_expected)
        self.assertEqual(sync.build_source_content(page, ""), empty_expected)

    def test_safe_source_path_quotes_path_segments(self):
        self.assertEqual(
            sync.safe_source_path("source:a/b c"),
            "/api/sources/source:a%2Fb%20c",
        )


class FakeResponse:
    def __init__(self, body: bytes, status: int = 200) -> None:
        self._body = body
        self._status = status

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        return False

    def getcode(self) -> int:
        return self._status

    def read(self) -> bytes:
        return self._body


def http_error(status: int, body: bytes) -> urllib.error.HTTPError:
    return urllib.error.HTTPError(
        "http://example.test", status, "error", {}, io.BytesIO(body)
    )


class TestConfigAndState(unittest.TestCase):
    def test_build_config_defaults_env_and_cli_overrides(self):
        with tempfile.TemporaryDirectory() as tmp:
            config_path = Path(tmp) / "config.json"
            config_path.write_text(
                json.dumps(
                    {
                        "spaceMap": {"engineering": "Engineering Docs"},
                        "defaultNotebook": "Default Docs",
                        "excludeSpaces": ["general"],
                    }
                ),
                encoding="utf-8",
            )
            parser = sync.build_arg_parser()
            config = sync.build_config(
                parser.parse_args([]),
                {
                    "DOCMOST_SYNC_TOKEN": " token-value ",
                    "OPEN_NOTEBOOK_PASSWORD": "password-value",
                    "NOTEBOOK_SYNC_CONFIG": str(config_path),
                },
            )
            self.assertEqual(config.docmost_base_url, "http://127.0.0.1:3010")
            self.assertEqual(
                config.open_notebook_base_url, "http://127.0.0.1:5055"
            )
            self.assertEqual(
                config.state_file, Path("./notebook-sync-state.json")
            )
            self.assertEqual(config.docmost_sync_token, "token-value")
            self.assertEqual(config.open_notebook_password, "password-value")
            self.assertEqual(config.space_map, {"engineering": "Engineering Docs"})
            self.assertEqual(config.default_notebook, "Default Docs")
            self.assertEqual(config.exclude_spaces, ["general"])
            self.assertEqual(config.config_file, config_path)

            args = parser.parse_args(
                [
                    "--config",
                    str(config_path),
                    "--state",
                    str(Path(tmp) / "custom.json"),
                    "--dry-run",
                    "--force",
                    "--verbose",
                ]
            )
            overridden = sync.build_config(
                args,
                {
                    "DOCMOST_SYNC_TOKEN": "token-value",
                    "OPEN_NOTEBOOK_PASSWORD": "password-value",
                    "DOCMOST_BASE_URL": "http://docmost.example:3010/",
                    "OPEN_NOTEBOOK_BASE_URL": "http://onb.example:5055",
                    "NOTEBOOK_SYNC_STATE_FILE": str(Path(tmp) / "ignored.json"),
                },
            )
            self.assertEqual(
                overridden.docmost_base_url, "http://docmost.example:3010/"
            )
            self.assertEqual(
                overridden.open_notebook_base_url, "http://onb.example:5055"
            )
            self.assertEqual(
                overridden.state_file, Path(tmp) / "custom.json"
            )
            self.assertTrue(overridden.dry_run)
            self.assertTrue(overridden.force)
            self.assertTrue(overridden.verbose)

    def test_build_config_requires_credentials_and_valid_notebook_ids(self):
        parser = sync.build_arg_parser()
        with self.assertRaises(sync.FatalSyncError):
            sync.build_config(parser.parse_args([]), {})
        with self.assertRaises(sync.FatalSyncError):
            sync.build_config(
                parser.parse_args([]),
                {
                    "DOCMOST_SYNC_TOKEN": "token",
                    "OPEN_NOTEBOOK_PASSWORD": "   ",
                },
            )
        with tempfile.TemporaryDirectory() as tmp:
            bad_config = Path(tmp) / "bad.json"
            bad_config.write_text(
                json.dumps({"spaceMap": {"engineering": "notebook:"}}),
                encoding="utf-8",
            )
            with self.assertRaises(sync.FatalSyncError):
                sync.load_sync_config_file(bad_config)

    def test_state_roundtrip_validation_and_private_permissions(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "nested" / "state.json"
            self.assertEqual(sync.load_state(state_path), sync.empty_state())

            state = {
                "version": 1,
                "workspaceId": "ws-1",
                "notebooks": {"engineering": "notebook:1"},
                "sources": {
                    "p1": {
                        "sourceId": "source:1",
                        "notebookId": "notebook:1",
                        "title": "Engineering / Page",
                        "spaceSlug": "engineering",
                        "path": ["Page"],
                        "url": "https://docmost.example.com/p1",
                        "manifestHash": "mh",
                        "fingerprint": "fp",
                    }
                },
            }
            sync.save_state(state_path, state)
            self.assertEqual(sync.load_state(state_path), state)
            self.assertEqual(list(state_path.parent.glob(".*.tmp")), [])
            if os.name != "nt":
                self.assertEqual(
                    stat.S_IMODE(state_path.stat().st_mode), 0o600
                )

            corrupt = Path(tmp) / "corrupt.json"
            corrupt.write_text("{not json", encoding="utf-8")
            with self.assertRaises(sync.FatalSyncError):
                sync.load_state(corrupt)

            unsupported = Path(tmp) / "unsupported.json"
            unsupported.write_text(
                json.dumps({"version": 2, "workspaceId": "", "sources": {}}),
                encoding="utf-8",
            )
            with self.assertRaises(sync.FatalSyncError):
                sync.load_state(unsupported)

    def test_dry_run_lock_does_not_create_directories(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "not-created" / "state.json"
            with sync.StateLock(state_path, dry_run=True):
                pass
            self.assertFalse(state_path.parent.exists())


class TestHttpClient(unittest.TestCase):
    def make_client(self, sleeps):
        return sync.HttpClient(
            docmost_base_url="http://docmost.test",
            docmost_token="doc-secret-token",
            open_notebook_base_url="http://onb.test",
            open_notebook_password="onb-secret-password",
            max_retries=3,
            backoff_base=0.5,
            sleep=sleeps.append,
        )

    def test_retries_500_and_429_with_backoff_then_succeeds(self):
        sleeps = []
        responses = [
            http_error(500, b"temporary failure"),
            http_error(429, b"slow down"),
            FakeResponse(b'{"ok": true}', 200),
        ]
        client = self.make_client(sleeps)
        with mock.patch.object(
            sync.urllib.request, "urlopen", side_effect=responses
        ) as urlopen:
            result = client.docmost_post("/api/test", {"x": 1})
        self.assertEqual(result, {"ok": True})
        self.assertEqual(urlopen.call_count, 3)
        self.assertEqual(sleeps, [0.5, 1.0])
        first_request = urlopen.call_args_list[0].args[0]
        self.assertEqual(first_request.full_url, "http://docmost.test/api/test")
        self.assertEqual(first_request.get_method(), "POST")
        self.assertEqual(
            first_request.get_header("Authorization"),
            "Bearer doc-secret-token",
        )

    def test_retries_connection_errors(self):
        sleeps = []
        client = self.make_client(sleeps)
        responses = [
            urllib.error.URLError("connection refused"),
            FakeResponse(b"", 200),
        ]
        with mock.patch.object(
            sync.urllib.request, "urlopen", side_effect=responses
        ) as urlopen:
            result = client.open_notebook_request("DELETE", "/api/sources/x")
        self.assertIsNone(result)
        self.assertEqual(urlopen.call_count, 2)
        self.assertEqual(sleeps, [0.5])

    def test_4xx_not_retried_and_secrets_redacted(self):
        sleeps = []
        client = self.make_client(sleeps)
        body = b"bad request secret: doc-secret-token / Bearer onb-secret-password"
        with mock.patch.object(
            sync.urllib.request,
            "urlopen",
            side_effect=[http_error(400, body)],
        ) as urlopen:
            with self.assertRaises(sync.HttpError) as raised:
                client.docmost_post("/api/test", {})
        self.assertEqual(urlopen.call_count, 1)
        self.assertEqual(sleeps, [])
        error = raised.exception
        self.assertEqual(error.status, 400)
        message = str(error)
        self.assertIn("HTTP 400", message)
        self.assertIn("***", message)
        self.assertNotIn("doc-secret-token", message)
        self.assertNotIn("onb-secret-password", message)
        self.assertNotIn("doc-secret-token", error.body_snippet)
        self.assertNotIn("onb-secret-password", error.body_snippet)


class TestWorkerPlanningAndSafety(unittest.TestCase):
    def test_create_pages_creates_notebook_and_state(self):
        space = make_space()
        p1 = make_page("p1", title="Guide", path=["Guide"])
        p2 = make_page(
            "p2",
            title="Child",
            path=["Guide", "Child"],
            parent_page_id="p1",
        )
        http = FakeHttp(make_manifest([space], [p1, p2]))
        http.page_markdowns = {
            "p1": "# 入门\n\n正文",
            "p2": "child body",
        }
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                tmp, space_map={"engineering": "Engineering Docs"}
            )
            _, code, out, err = run_worker(config, http)

            self.assertEqual(code, 0)
            self.assertEqual(err, "")
            self.assertEqual(
                http.created_notebooks,
                [
                    {
                        "name": "Engineering Docs",
                        "description": "Synced from Docmost space Engineering",
                    }
                ],
            )
            self.assertEqual(len(http.created_sources), 2)
            first = http.created_sources[0]["payload"]
            self.assertEqual(
                first,
                {
                    "type": "text",
                    "title": "Engineering / Guide",
                    "content": (
                        "Docmost 页面：https://docmost.example.com/s/engineering/p/p1\n"
                        "Page ID: p1\n"
                        "Space: Engineering\n"
                        "Path: Engineering / Guide\n"
                        "Updated: 2026-01-01T00:00:00.000Z\n"
                        "\n"
                        "# Guide\n"
                        "\n"
                        "# 入门\n\n正文"
                    ),
                    "notebooks": ["notebook:new-1"],
                    "embed": True,
                    "async_processing": True,
                },
            )
            self.assertEqual(
                http.created_sources[1]["payload"]["title"],
                "Engineering / Guide / Child",
            )
            self.assertEqual(
                http.created_sources[1]["payload"]["notebooks"],
                ["notebook:new-1"],
            )

            state = sync.load_state(config.state_file)
            self.assertEqual(state["workspaceId"], "ws-1")
            self.assertEqual(
                state["notebooks"], {"engineering": "notebook:new-1"}
            )
            self.assertEqual(set(state["sources"]), {"p1", "p2"})
            self.assertEqual(
                state["sources"]["p1"]["sourceId"], "source:new-1"
            )
            self.assertEqual(
                state["sources"]["p2"]["sourceId"], "source:new-2"
            )
            self.assertEqual(
                state["sources"]["p1"]["manifestHash"],
                sync.compute_manifest_hash(p1),
            )
            self.assertEqual(
                state["sources"]["p1"]["fingerprint"],
                sync.compute_fingerprint(
                    "Engineering / Guide", first["content"], "notebook:new-1"
                ),
            )
            self.assertIn("command_id=cmd-1, status=queued", out)
            self.assertIn(
                "Summary: created=2 updated=0 deleted=0 skipped=0 failed=0",
                out,
            )

    def test_existing_notebook_name_reused_without_create(self):
        space = make_space()
        p1 = make_page("p1", title="Guide")
        http = FakeHttp(make_manifest([space], [p1]))
        http.notebooks = [
            {"id": "notebook:existing", "name": "Engineering Docs"}
        ]
        http.page_markdowns = {"p1": "body"}
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                tmp, space_map={"engineering": "Engineering Docs"}
            )
            _, code, _, err = run_worker(config, http)

            self.assertEqual(code, 0)
            self.assertEqual(err, "")
            self.assertEqual(http.created_notebooks, [])
            self.assertEqual(
                http.created_sources[0]["payload"]["notebooks"],
                ["notebook:existing"],
            )
            state = sync.load_state(config.state_file)
            self.assertEqual(
                state["notebooks"], {"engineering": "notebook:existing"}
            )
            notebook_calls = [
                (method, path)
                for _, method, path, _ in http.calls
                if path.startswith("/api/notebooks")
            ]
            self.assertEqual(notebook_calls, [("GET", "/api/notebooks")])

    def test_planning_update_delete_keeps_unchanged_and_manual_sources(self):
        space = make_space()
        p_keep = make_page("p_keep", title="Keep")
        p_change = make_page("p_change", title="Changed")
        p_deleted = make_page("p_deleted", title="Deleted")
        http = FakeHttp(make_manifest([space], [p_keep, p_change]))
        http.page_markdowns = {"p_change": "new body"}
        http.manual_sources = ["source:manual-keep"]

        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                tmp, space_map={"engineering": "notebook:direct"}
            )
            initial_state = sync.empty_state()
            initial_state["workspaceId"] = "ws-1"
            initial_state["notebooks"] = {"engineering": "notebook:direct"}
            initial_state["sources"] = {
                "p_keep": state_entry(
                    p_keep, "notebook:direct", "source:keep", "same"
                ),
                "p_change": state_entry(
                    p_change,
                    "notebook:direct",
                    "source:old-change",
                    "old",
                    manifest_hash="old-hash",
                    fingerprint="old-fp",
                ),
                "p_deleted": state_entry(
                    p_deleted, "notebook:direct", "source:old-deleted"
                ),
            }
            sync.save_state(config.state_file, initial_state)

            _, code, out, err = run_worker(config, http)

            self.assertEqual(code, 0)
            self.assertEqual(err, "")
            pages_calls = [
                payload
                for _, method, path, payload in http.calls
                if path == "/api/notebook-sync/pages"
            ]
            self.assertEqual(pages_calls, [{"pageIds": ["p_change"]}])
            self.assertEqual(len(http.created_sources), 1)
            created = http.created_sources[0]
            self.assertEqual(created["payload"]["title"], "Engineering / Changed")
            self.assertEqual(
                created["payload"]["notebooks"], ["notebook:direct"]
            )
            self.assertEqual(
                http.deleted_sources, ["source:old-deleted", "source:old-change"]
            )
            self.assertEqual(http.manual_sources, ["source:manual-keep"])
            self.assertNotIn("source:manual-keep", http.deleted_sources)
            self.assertFalse(
                any(
                    path.startswith("/api/sources") and method == "GET"
                    for _, method, path, _ in http.calls
                )
            )

            state = sync.load_state(config.state_file)
            self.assertEqual(set(state["sources"]), {"p_keep", "p_change"})
            self.assertEqual(
                state["sources"]["p_keep"]["sourceId"], "source:keep"
            )
            self.assertEqual(
                state["sources"]["p_change"]["sourceId"], created["id"]
            )
            self.assertIn(
                "Summary: created=0 updated=1 deleted=1 skipped=1 failed=0",
                out,
            )
            self.assertNotIn("GET", [call[1] for call in http.calls if call[0] == "open_notebook" and call[2] == "/api/notebooks"])

    def test_never_deletes_manual_or_unrecorded_sources(self):
        space = make_space()
        p1 = make_page("p1", title="Guide")
        http = FakeHttp(make_manifest([space], [p1]))
        http.manual_sources = ["source:manual-1", "source:manual-2"]
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(tmp, space_map={})
            _, code, out, err = run_worker(config, http)

            self.assertEqual(code, 0)
            self.assertEqual(err, "")
            self.assertEqual(http.manual_sources, ["source:manual-1", "source:manual-2"])
            self.assertEqual(http.open_notebook_writes(), [])
            self.assertEqual(http.deleted_sources, [])
            self.assertIn(
                "Summary: created=0 updated=0 deleted=0 skipped=0 failed=0",
                out,
            )
            self.assertFalse(
                any(
                    path.startswith("/api/sources")
                    for _, _, path, _ in http.calls
                )
            )

    def test_excluded_space_recorded_sources_are_deleted_stale(self):
        space = make_space()
        p1 = make_page("p1", title="Secret")
        http = FakeHttp(make_manifest([space], [p1]))
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                tmp,
                space_map={"engineering": "notebook:direct"},
                exclude_spaces=["engineering"],
            )
            initial_state = sync.empty_state()
            initial_state["workspaceId"] = "ws-1"
            initial_state["sources"] = {
                "p1": state_entry(
                    p1, "notebook:direct", "source:old-excluded"
                )
            }
            sync.save_state(config.state_file, initial_state)
            _, code, out, err = run_worker(config, http)

            self.assertEqual(code, 0)
            self.assertEqual(err, "")
            self.assertEqual(http.deleted_sources, ["source:old-excluded"])
            self.assertEqual(
                [call for call in http.calls if call[2] == "/api/notebook-sync/pages"],
                [],
            )
            state = sync.load_state(config.state_file)
            self.assertEqual(state["sources"], {})
            self.assertIn(
                "Summary: created=0 updated=0 deleted=1 skipped=0 failed=0",
                out,
            )

    def test_dry_run_existing_state_has_no_writes_and_state_unchanged(self):
        space = make_space()
        p_change = make_page("p_change", title="Changed")
        p_stale = make_page("p_stale", title="Stale")
        http = FakeHttp(make_manifest([space], [p_change]))
        http.page_markdowns = {"p_change": "new body"}
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                tmp,
                space_map={"engineering": "notebook:direct"},
                dry_run=True,
            )
            initial_state = sync.empty_state()
            initial_state["workspaceId"] = "ws-1"
            initial_state["notebooks"] = {"engineering": "notebook:direct"}
            initial_state["sources"] = {
                "p_change": state_entry(
                    p_change,
                    "notebook:direct",
                    "source:old-change",
                    manifest_hash="old-hash",
                    fingerprint="old-fp",
                ),
                "p_stale": state_entry(
                    p_stale, "notebook:direct", "source:old-stale"
                ),
            }
            sync.save_state(config.state_file, initial_state)
            before = config.state_file.read_bytes()

            _, code, out, err = run_worker(config, http)

            self.assertEqual(code, 0)
            self.assertEqual(err, "")
            self.assertEqual(http.open_notebook_writes(), [])
            self.assertEqual(http.deleted_sources, [])
            self.assertEqual(config.state_file.read_bytes(), before)
            self.assertIn(
                "[dry-run] Would delete source source:old-stale for page p_stale",
                out,
            )
            self.assertIn("[dry-run] Would update page p_change", out)
            self.assertIn(
                "Summary (dry-run): created=0 updated=1 deleted=1 skipped=0 failed=0",
                out,
            )
            self.assertFalse(
                any(
                    path.startswith("/api/sources")
                    for _, _, path, _ in http.calls
                )
            )

    def test_dry_run_missing_notebook_plans_without_creating(self):
        space = make_space()
        p1 = make_page("p1", title="Guide")
        http = FakeHttp(make_manifest([space], [p1]))
        http.page_markdowns = {"p1": "body"}
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                tmp,
                space_map={"engineering": "Docs To Create"},
                dry_run=True,
            )
            _, code, out, err = run_worker(config, http)

            self.assertEqual(code, 0)
            self.assertEqual(err, "")
            self.assertEqual(http.open_notebook_writes(), [])
            self.assertEqual(http.created_notebooks, [])
            self.assertEqual(http.created_sources, [])
            self.assertFalse(config.state_file.exists())
            self.assertIn(
                "[dry-run] Would create Open Notebook notebook 'Docs To Create'",
                out,
            )
            self.assertEqual(
                [
                    (origin, method, path)
                    for origin, method, path, _ in http.calls
                    if origin == "open_notebook"
                ],
                [("open_notebook", "GET", "/api/notebooks")],
            )
            self.assertIn(
                "Summary (dry-run): created=0 updated=0 deleted=0 skipped=1 failed=0",
                out,
            )


    def test_workspace_mismatch_aborts_before_any_changes(self):
        space = make_space()
        p1 = make_page("p1", title="Guide")
        stale = make_page("p_stale", title="Stale")
        http = FakeHttp(make_manifest([space], [p1], workspace_id="ws-1"))
        http.page_markdowns = {"p1": "body"}
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                tmp, space_map={"engineering": "notebook:direct"}
            )
            initial_state = sync.empty_state()
            initial_state["workspaceId"] = "ws-old"
            initial_state["sources"] = {
                "p_stale": state_entry(
                    stale, "notebook:direct", "source:old-stale"
                )
            }
            sync.save_state(config.state_file, initial_state)
            before = config.state_file.read_bytes()
            logger = sync.RunLogger(out=io.StringIO(), err=io.StringIO())
            worker = sync.SyncWorker(config, http, logger, initial_state)

            with self.assertRaises(sync.FatalSyncError) as raised:
                worker.run()

            self.assertIn("Workspace mismatch", str(raised.exception))
            self.assertEqual(
                [
                    (origin, method, path)
                    for origin, method, path, _ in http.calls
                ],
                [
                    ("docmost", "POST", "/api/notebook-sync/ping"),
                    ("docmost", "POST", "/api/notebook-sync/manifest"),
                ],
            )
            self.assertEqual(http.open_notebook_writes(), [])
            self.assertEqual(http.deleted_sources, [])
            self.assertEqual(config.state_file.read_bytes(), before)

    def test_ping_manifest_workspace_mismatch_aborts(self):
        http = FakeHttp(make_manifest([], [], workspace_id="ws-1"))
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(tmp)
            logger = sync.RunLogger(out=io.StringIO(), err=io.StringIO())
            worker = sync.SyncWorker(
                config, http, logger, sync.empty_state()
            )
            worker.ping_workspace_id = "ws-other"
            with self.assertRaises(sync.FatalSyncError):
                worker._check_workspace("ws-1")
            self.assertEqual(http.calls, [])

    def test_missing_page_ids_delete_recorded_source(self):
        space = make_space()
        p1 = make_page("p1", title="Guide")
        http = FakeHttp(make_manifest([space], [p1]))
        http.missing_page_ids = {"p1"}
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                tmp, space_map={"engineering": "notebook:direct"}
            )
            initial_state = sync.empty_state()
            initial_state["workspaceId"] = "ws-1"
            initial_state["sources"] = {
                "p1": state_entry(
                    p1,
                    "notebook:direct",
                    "source:old-p1",
                    manifest_hash="old-hash",
                    fingerprint="old-fp",
                )
            }
            sync.save_state(config.state_file, initial_state)

            _, code, out, err = run_worker(config, http)

            self.assertEqual(code, 0)
            self.assertEqual(err, "")
            self.assertEqual(http.deleted_sources, ["source:old-p1"])
            self.assertEqual(http.created_sources, [])
            state = sync.load_state(config.state_file)
            self.assertEqual(state["sources"], {})
            self.assertIn(
                "Summary: created=0 updated=0 deleted=1 skipped=0 failed=0",
                out,
            )

    def test_source_create_failure_keeps_old_state_and_returns_2(self):
        space = make_space()
        p1 = make_page("p1", title="Broken")
        p2 = make_page("p2", title="Good")
        http = FakeHttp(make_manifest([space], [p1, p2]))
        http.page_markdowns = {"p1": "new p1", "p2": "new p2"}
        http.fail_source_page_ids = {"p1"}
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                tmp, space_map={"engineering": "notebook:direct"}
            )
            old_entry = state_entry(
                p1,
                "notebook:direct",
                "source:old-p1",
                "old p1",
                manifest_hash="old-hash",
                fingerprint="old-fp",
            )
            initial_state = sync.empty_state()
            initial_state["workspaceId"] = "ws-1"
            initial_state["sources"] = {"p1": old_entry}
            sync.save_state(config.state_file, initial_state)

            _, code, out, err = run_worker(config, http)

            self.assertEqual(code, 2)
            self.assertEqual(len(http.created_sources), 1)
            self.assertEqual(
                http.created_sources[0]["payload"]["title"],
                "Engineering / Good",
            )
            self.assertEqual(http.deleted_sources, [])
            self.assertIn(
                "Failed to create Open Notebook source for page p1", err
            )
            self.assertIn(
                "Summary: created=1 updated=0 deleted=0 skipped=0 failed=1",
                out,
            )
            self.assertNotIn("doc-secret-token", out + err)
            self.assertNotIn("onb-secret-password", out + err)

            state = sync.load_state(config.state_file)
            self.assertEqual(state["sources"]["p1"], old_entry)
            self.assertEqual(
                state["sources"]["p2"]["sourceId"], "source:new-1"
            )

    def test_old_source_cleanup_failure_warns_but_keeps_new_state(self):
        space = make_space()
        p1 = make_page("p1", title="Guide")
        http = FakeHttp(make_manifest([space], [p1]))
        http.page_markdowns = {"p1": "new body"}
        http.delete_fail_ids = {"source:old-p1"}
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                tmp, space_map={"engineering": "notebook:direct"}
            )
            initial_state = sync.empty_state()
            initial_state["workspaceId"] = "ws-1"
            initial_state["sources"] = {
                "p1": state_entry(
                    p1,
                    "notebook:direct",
                    "source:old-p1",
                    manifest_hash="old-hash",
                    fingerprint="old-fp",
                )
            }
            sync.save_state(config.state_file, initial_state)

            _, code, out, err = run_worker(config, http)

            self.assertEqual(code, 0)
            self.assertEqual(http.deleted_sources, [])
            self.assertIn("WARNING:", err)
            self.assertIn("orphan may remain", err)
            self.assertIn(
                "Summary: created=0 updated=1 deleted=0 skipped=0 failed=0",
                out,
            )
            state = sync.load_state(config.state_file)
            self.assertEqual(
                state["sources"]["p1"]["sourceId"], "source:new-1"
            )

    def test_force_rebuild_replaces_existing_source(self):
        space = make_space()
        p1 = make_page("p1", title="Guide")
        http = FakeHttp(make_manifest([space], [p1]))
        http.page_markdowns = {"p1": "same"}
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                tmp,
                space_map={"engineering": "notebook:direct"},
                force=True,
            )
            initial_state = sync.empty_state()
            initial_state["workspaceId"] = "ws-1"
            initial_state["sources"] = {
                "p1": state_entry(
                    p1, "notebook:direct", "source:keep", "same"
                )
            }
            sync.save_state(config.state_file, initial_state)

            _, code, out, err = run_worker(config, http)

            self.assertEqual(code, 0)
            self.assertEqual(err, "")
            self.assertEqual(http.deleted_sources, ["source:keep"])
            self.assertEqual(len(http.created_sources), 1)
            pages_calls = [
                payload
                for _, _, path, payload in http.calls
                if path == "/api/notebook-sync/pages"
            ]
            self.assertEqual(pages_calls, [{"pageIds": ["p1"]}])
            state = sync.load_state(config.state_file)
            self.assertEqual(
                state["sources"]["p1"]["sourceId"], "source:new-1"
            )
            self.assertIn(
                "Summary: created=0 updated=1 deleted=0 skipped=0 failed=0",
                out,
            )

    def test_same_fingerprint_only_updates_manifest_hash(self):
        space = make_space()
        p1 = make_page("p1", title="Guide")
        http = FakeHttp(make_manifest([space], [p1]))
        http.page_markdowns = {"p1": "same"}
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                tmp, space_map={"engineering": "notebook:direct"}
            )
            initial_state = sync.empty_state()
            initial_state["workspaceId"] = "ws-1"
            initial_state["sources"] = {
                "p1": state_entry(
                    p1,
                    "notebook:direct",
                    "source:keep",
                    "same",
                    manifest_hash="stale-hash",
                )
            }
            sync.save_state(config.state_file, initial_state)

            _, code, out, err = run_worker(config, http)

            self.assertEqual(code, 0)
            self.assertEqual(err, "")
            self.assertEqual(http.created_sources, [])
            self.assertEqual(http.deleted_sources, [])
            pages_calls = [
                payload
                for _, _, path, payload in http.calls
                if path == "/api/notebook-sync/pages"
            ]
            self.assertEqual(pages_calls, [{"pageIds": ["p1"]}])
            state = sync.load_state(config.state_file)
            self.assertEqual(
                state["sources"]["p1"]["sourceId"], "source:keep"
            )
            self.assertEqual(
                state["sources"]["p1"]["manifestHash"],
                sync.compute_manifest_hash(p1),
            )
            self.assertIn(
                "Summary: created=0 updated=0 deleted=0 skipped=1 failed=0",
                out,
            )

    def test_page_requests_are_batched_at_most_50(self):
        space = make_space()
        pages = [
            make_page(f"p{i:02d}", title=f"Page {i}", path=[f"Page {i}"])
            for i in range(55)
        ]
        http = FakeHttp(make_manifest([space], pages))
        http.page_markdowns = {page["id"]: f"body {page['id']}" for page in pages}
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                tmp, space_map={"engineering": "notebook:direct"}
            )
            _, code, out, err = run_worker(config, http)

            self.assertEqual(code, 0)
            self.assertEqual(err, "")
            page_requests = [
                payload["pageIds"]
                for _, _, path, payload in http.calls
                if path == "/api/notebook-sync/pages"
            ]
            self.assertEqual([len(ids) for ids in page_requests], [50, 5])
            self.assertEqual(
                page_requests[0] + page_requests[1],
                [page["id"] for page in pages],
            )
            self.assertEqual(len(http.created_sources), 55)
            state = sync.load_state(config.state_file)
            self.assertEqual(len(state["sources"]), 55)
            self.assertIn(
                "Summary: created=55 updated=0 deleted=0 skipped=0 failed=0",
                out,
            )

    def test_same_notebook_name_created_once_for_two_spaces(self):
        s1 = make_space("s1", "Engineering", "engineering")
        s2 = make_space("s2", "Product", "product")
        p1 = make_page("p1", title="Eng Page")
        p2 = make_page(
            "p2",
            title="Prod Page",
            space_id="s2",
            space_slug="product",
            space_name="Product",
        )
        http = FakeHttp(make_manifest([s1, s2], [p1, p2]))
        http.page_markdowns = {"p1": "eng", "p2": "prod"}
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                tmp,
                space_map={
                    "engineering": "Shared Docs",
                    "product": "Shared Docs",
                },
            )
            _, code, _, err = run_worker(config, http)

            self.assertEqual(code, 0)
            self.assertEqual(err, "")
            self.assertEqual(len(http.created_notebooks), 1)
            self.assertEqual(len(http.created_sources), 2)
            for item in http.created_sources:
                self.assertEqual(
                    item["payload"]["notebooks"], ["notebook:new-1"]
                )
            state = sync.load_state(config.state_file)
            self.assertEqual(
                state["notebooks"],
                {
                    "engineering": "notebook:new-1",
                    "product": "notebook:new-1",
                },
            )

    def test_notebook_create_failure_protects_existing_sources(self):
        space = make_space()
        p1 = make_page("p1", title="Guide")
        http = FakeHttp(make_manifest([space], [p1]))
        http.notebook_create_error = sync.HttpError(
            "HTTP 500 notebook create failed", status=500
        )
        with tempfile.TemporaryDirectory() as tmp:
            config = make_config(
                tmp, space_map={"engineering": "Broken Docs"}
            )
            old_entry = state_entry(
                p1, "notebook:old", "source:old-p1"
            )
            initial_state = sync.empty_state()
            initial_state["workspaceId"] = "ws-1"
            initial_state["sources"] = {"p1": old_entry}
            sync.save_state(config.state_file, initial_state)

            _, code, out, err = run_worker(config, http)

            self.assertEqual(code, 2)
            self.assertEqual(http.created_sources, [])
            self.assertEqual(http.deleted_sources, [])
            self.assertIn("Failed to create Open Notebook notebook", err)
            self.assertIn(
                "Summary: created=0 updated=0 deleted=0 skipped=0 failed=1",
                out,
            )
            state = sync.load_state(config.state_file)
            self.assertEqual(state["sources"], {"p1": old_entry})


class TestMainEntryPoint(unittest.TestCase):
    def test_main_missing_credentials_returns_1(self):
        out = io.StringIO()
        err = io.StringIO()
        with mock.patch("sys.stdout", out), mock.patch("sys.stderr", err):
            code = sync.main([], {})
        self.assertEqual(code, 1)
        self.assertIn("DOCMOST_SYNC_TOKEN is required", err.getvalue())

    def test_main_dry_run_creates_no_state_or_lock_files(self):
        space = make_space()
        p1 = make_page("p1", title="Guide")
        http = FakeHttp(make_manifest([space], [p1]))
        http.page_markdowns = {"p1": "body"}
        with tempfile.TemporaryDirectory() as tmp:
            config_path = Path(tmp) / "config.json"
            config_path.write_text(
                json.dumps(
                    {
                        "spaceMap": {"engineering": "notebook:direct"},
                        "defaultNotebook": None,
                        "excludeSpaces": [],
                    }
                ),
                encoding="utf-8",
            )
            state_path = Path(tmp) / "not-created" / "state.json"
            out = io.StringIO()
            err = io.StringIO()
            with mock.patch.object(
                sync, "HttpClient", return_value=http
            ) as http_client, mock.patch("sys.stdout", out), mock.patch(
                "sys.stderr", err
            ):
                code = sync.main(
                    [
                        "--dry-run",
                        "--config",
                        str(config_path),
                        "--state",
                        str(state_path),
                    ],
                    {
                        "DOCMOST_SYNC_TOKEN": "doc-secret-token",
                        "OPEN_NOTEBOOK_PASSWORD": "onb-secret-password",
                    },
                )
            self.assertEqual(code, 0)
            self.assertEqual(err.getvalue(), "")
            self.assertEqual(http.open_notebook_writes(), [])
            self.assertFalse(state_path.exists())
            self.assertFalse(state_path.parent.exists())
            self.assertFalse(Path(f"{state_path}.lock").exists())
            self.assertIn("Summary (dry-run):", out.getvalue())
            self.assertIn("created=1", out.getvalue())
            self.assertTrue(http_client.called)

    def test_main_workspace_mismatch_returns_1_without_changes(self):
        http = FakeHttp(make_manifest([], [], workspace_id="ws-1"))
        with tempfile.TemporaryDirectory() as tmp:
            config_path = Path(tmp) / "config.json"
            config_path.write_text(
                json.dumps({"spaceMap": {"engineering": "notebook:direct"}}),
                encoding="utf-8",
            )
            state_path = Path(tmp) / "state.json"
            initial_state = sync.empty_state()
            initial_state["workspaceId"] = "ws-old"
            initial_state["sources"] = {
                "p1": {
                    "sourceId": "source:old",
                    "notebookId": "notebook:direct",
                    "title": "Old",
                    "spaceSlug": "engineering",
                    "path": ["Old"],
                    "url": "https://docmost.example.com/old",
                    "manifestHash": "mh",
                    "fingerprint": "fp",
                }
            }
            sync.save_state(state_path, initial_state)
            before = state_path.read_bytes()
            out = io.StringIO()
            err = io.StringIO()
            with mock.patch.object(
                sync, "HttpClient", return_value=http
            ), mock.patch("sys.stdout", out), mock.patch("sys.stderr", err):
                code = sync.main(
                    ["--config", str(config_path), "--state", str(state_path)],
                    {
                        "DOCMOST_SYNC_TOKEN": "doc-secret-token",
                        "OPEN_NOTEBOOK_PASSWORD": "onb-secret-password",
                    },
                )
            self.assertEqual(code, 1)
            self.assertIn("ERROR:", err.getvalue())
            self.assertIn("Workspace mismatch", err.getvalue())
            self.assertEqual(http.open_notebook_writes(), [])
            self.assertEqual(http.deleted_sources, [])
            self.assertEqual(state_path.read_bytes(), before)

    def test_main_corrupt_state_returns_1_before_http(self):
        with tempfile.TemporaryDirectory() as tmp:
            state_path = Path(tmp) / "state.json"
            state_path.write_text("{broken", encoding="utf-8")
            before = state_path.read_bytes()
            out = io.StringIO()
            err = io.StringIO()
            with mock.patch.object(sync, "HttpClient") as http_client, mock.patch(
                "sys.stdout", out
            ), mock.patch("sys.stderr", err):
                code = sync.main(
                    ["--dry-run", "--state", str(state_path)],
                    {
                        "DOCMOST_SYNC_TOKEN": "doc-secret-token",
                        "OPEN_NOTEBOOK_PASSWORD": "onb-secret-password",
                    },
                )
            self.assertEqual(code, 1)
            self.assertIn("ERROR:", err.getvalue())
            self.assertIn("refusing to overwrite", err.getvalue())
            self.assertFalse(http_client.called)
            self.assertEqual(state_path.read_bytes(), before)


if __name__ == "__main__":
    unittest.main()

