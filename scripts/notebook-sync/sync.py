#!/usr/bin/env python3
"""Notebook Sync worker: Docmost pages -> Open Notebook text sources.

Standard library only (Python 3.13 target). Intended to run on the host
with `python3 -I`; it never talks to Docker internals, only loopback APIs.
"""

from __future__ import annotations

import argparse
import errno
import hashlib
import json
import os
import re
import sys
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable, Dict, List, Mapping, Optional, Sequence

try:
    import fcntl
except ImportError:  # pragma: no cover - Windows local runs
    fcntl = None


DEFAULT_DOCMOST_BASE_URL = "http://127.0.0.1:3010"
DEFAULT_OPEN_NOTEBOOK_BASE_URL = "http://127.0.0.1:5055"
DEFAULT_STATE_FILE = "./notebook-sync-state.json"
STATE_VERSION = 1
PAGE_BATCH_SIZE = 50
DOCMOST_TIMEOUT_SECONDS = 60
OPEN_NOTEBOOK_TIMEOUT_SECONDS = 120
DEFAULT_MAX_RETRIES = 3
DEFAULT_BACKOFF_BASE_SECONDS = 1.0
ERROR_SNIPPET_LIMIT = 300
MANIFEST_HASH_FIELDS = (
    "id",
    "title",
    "spaceSlug",
    "spaceName",
    "path",
    "url",
    "updatedAt",
)


class FatalSyncError(Exception):
    """Configuration, auth, workspace, or other fatal run-level error."""


class LockBusyError(Exception):
    """Another sync process holds the state lock."""


class HttpError(Exception):
    """HTTP or connection error with a short, sanitized body snippet."""

    def __init__(
        self,
        message: str,
        status: Optional[int] = None,
        body_snippet: str = "",
    ) -> None:
        super().__init__(message)
        self.status = status
        self.body_snippet = body_snippet


class RunLogger:
    def __init__(
        self,
        verbose: bool = False,
        out: Optional[Any] = None,
        err: Optional[Any] = None,
    ) -> None:
        self.verbose = verbose
        self.out = out if out is not None else sys.stdout
        self.err = err if err is not None else sys.stderr

    def info(self, message: str) -> None:
        print(message, file=self.out, flush=True)

    def verbose_info(self, message: str) -> None:
        if self.verbose:
            self.info(message)

    def warning(self, message: str) -> None:
        print(f"WARNING: {message}", file=self.err, flush=True)

    def error(self, message: str) -> None:
        print(f"ERROR: {message}", file=self.err, flush=True)


@dataclass
class Config:
    docmost_base_url: str
    docmost_sync_token: str
    open_notebook_base_url: str
    open_notebook_password: str
    state_file: Path
    config_file: Optional[Path] = None
    space_map: Dict[str, str] = field(default_factory=dict)
    default_notebook: Optional[str] = None
    exclude_spaces: List[str] = field(default_factory=list)
    dry_run: bool = False
    force: bool = False
    verbose: bool = False


def build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        description=(
            "Sync mapped Docmost pages into Open Notebook as text sources "
            "via the Notebook Sync API."
        )
    )
    parser.add_argument(
        "--config",
        metavar="PATH",
        default=None,
        help="JSON config path (overrides NOTEBOOK_SYNC_CONFIG)",
    )
    parser.add_argument(
        "--state",
        metavar="PATH",
        default=None,
        help="State JSON path (overrides NOTEBOOK_SYNC_STATE_FILE)",
    )
    parser.add_argument(
        "--dry-run",
        action="store_true",
        help="Plan actions only: no remote writes and no state file changes",
    )
    parser.add_argument(
        "--force",
        action="store_true",
        help="Rebuild all mapped pages, ignoring manifest hashes and fingerprints",
    )
    parser.add_argument(
        "--verbose",
        action="store_true",
        help="Enable verbose diagnostic logs",
    )
    return parser


def load_sync_config_file(
    path: Path,
) -> tuple[Dict[str, str], Optional[str], List[str]]:
    try:
        raw_text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise FatalSyncError(f"Cannot read config file {path}: {exc}") from exc

    try:
        data = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise FatalSyncError(
            f"Invalid JSON in config file {path}: {exc}"
        ) from exc

    if not isinstance(data, dict):
        raise FatalSyncError(f"Config file {path} must contain a JSON object")

    raw_space_map = data.get("spaceMap", {})
    if raw_space_map is None:
        raw_space_map = {}
    if not isinstance(raw_space_map, dict):
        raise FatalSyncError("Config field spaceMap must be an object")

    space_map: Dict[str, str] = {}
    for key, value in raw_space_map.items():
        if not isinstance(key, str) or not key.strip():
            raise FatalSyncError("spaceMap keys must be non-empty strings")
        if not isinstance(value, str) or not value.strip():
            raise FatalSyncError(
                f"spaceMap value for {key!r} must be a non-empty string"
            )
        if value.startswith("notebook:") and not value[len("notebook:") :].strip():
            raise FatalSyncError(
                f"spaceMap value for {key!r} has an empty notebook id"
            )
        space_map[key] = value

    default_notebook = data.get("defaultNotebook")
    if default_notebook is not None:
        if not isinstance(default_notebook, str):
            raise FatalSyncError("Config field defaultNotebook must be a string or null")
        if not default_notebook.strip():
            default_notebook = None
        elif default_notebook.startswith("notebook:") and not default_notebook[
            len("notebook:") :
        ].strip():
            raise FatalSyncError("defaultNotebook has an empty notebook id")

    exclude_spaces = data.get("excludeSpaces", [])
    if exclude_spaces is None:
        exclude_spaces = []
    if not isinstance(exclude_spaces, list) or any(
        not isinstance(item, str) for item in exclude_spaces
    ):
        raise FatalSyncError("Config field excludeSpaces must be a list of strings")

    return space_map, default_notebook, list(exclude_spaces)


def build_config(
    args: argparse.Namespace,
    env: Optional[Mapping[str, str]] = None,
) -> Config:
    environment = os.environ if env is None else env

    def env_value(name: str, default: str = "") -> str:
        value = environment.get(name)
        if value is None:
            return default
        if not isinstance(value, str):
            return default
        return value.strip()

    token = env_value("DOCMOST_SYNC_TOKEN")
    if not token:
        raise FatalSyncError("DOCMOST_SYNC_TOKEN is required")

    password = environment.get("OPEN_NOTEBOOK_PASSWORD")
    if not isinstance(password, str) or not password.strip():
        raise FatalSyncError("OPEN_NOTEBOOK_PASSWORD is required")

    config_path_value = args.config or env_value("NOTEBOOK_SYNC_CONFIG")
    config_path = (
        Path(os.path.expanduser(config_path_value)) if config_path_value else None
    )
    space_map: Dict[str, str] = {}
    default_notebook: Optional[str] = None
    exclude_spaces: List[str] = []
    if config_path is not None:
        space_map, default_notebook, exclude_spaces = load_sync_config_file(
            config_path
        )

    state_raw = (
        args.state
        or env_value("NOTEBOOK_SYNC_STATE_FILE")
        or DEFAULT_STATE_FILE
    )
    state_file = Path(os.path.expanduser(state_raw))

    return Config(
        docmost_base_url=env_value(
            "DOCMOST_BASE_URL", DEFAULT_DOCMOST_BASE_URL
        )
        or DEFAULT_DOCMOST_BASE_URL,
        docmost_sync_token=token,
        open_notebook_base_url=env_value(
            "OPEN_NOTEBOOK_BASE_URL", DEFAULT_OPEN_NOTEBOOK_BASE_URL
        )
        or DEFAULT_OPEN_NOTEBOOK_BASE_URL,
        open_notebook_password=password,
        state_file=state_file,
        config_file=config_path,
        space_map=space_map,
        default_notebook=default_notebook,
        exclude_spaces=exclude_spaces,
        dry_run=bool(getattr(args, "dry_run", False)),
        force=bool(getattr(args, "force", False)),
        verbose=bool(getattr(args, "verbose", False)),
    )


def empty_state() -> Dict[str, Any]:
    return {
        "version": STATE_VERSION,
        "workspaceId": "",
        "notebooks": {},
        "sources": {},
    }


def load_state(path: Path) -> Dict[str, Any]:
    if not path.exists():
        return empty_state()

    try:
        raw_text = path.read_text(encoding="utf-8")
    except OSError as exc:
        raise FatalSyncError(f"Cannot read state file {path}: {exc}") from exc

    try:
        data = json.loads(raw_text)
    except json.JSONDecodeError as exc:
        raise FatalSyncError(
            f"Invalid JSON in state file {path}: {exc}; refusing to overwrite it"
        ) from exc

    if not isinstance(data, dict):
        raise FatalSyncError(f"State file {path} must contain a JSON object")

    version = data.get("version")
    if version != STATE_VERSION:
        raise FatalSyncError(
            f"Unsupported state file version {version!r} in {path}; "
            f"expected {STATE_VERSION}"
        )

    workspace_id = data.get("workspaceId", "")
    if workspace_id is None:
        workspace_id = ""
    if not isinstance(workspace_id, str):
        raise FatalSyncError("State field workspaceId must be a string")

    notebooks = data.get("notebooks", {})
    if notebooks is None:
        notebooks = {}
    if not isinstance(notebooks, dict) or any(
        not isinstance(key, str) or not isinstance(value, str)
        for key, value in notebooks.items()
    ):
        raise FatalSyncError("State field notebooks must map strings to strings")

    sources = data.get("sources", {})
    if sources is None:
        sources = {}
    if not isinstance(sources, dict):
        raise FatalSyncError("State field sources must be an object")
    for page_id, entry in sources.items():
        if not isinstance(page_id, str) or not isinstance(entry, dict):
            raise FatalSyncError(
                "State field sources must map page ids to source objects"
            )

    data["version"] = STATE_VERSION
    data["workspaceId"] = workspace_id
    data["notebooks"] = notebooks
    data["sources"] = sources
    return data


def save_state(path: Path, state: Mapping[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(state, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    fd, temp_name = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent)
    )
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        try:
            os.chmod(temp_name, 0o600)
        except OSError:
            pass
        os.replace(temp_name, path)
        try:
            os.chmod(path, 0o600)
        except OSError:
            pass
    except BaseException:
        try:
            os.unlink(temp_name)
        except OSError:
            pass
        raise


class StateLock:
    """Exclusive non-blocking lock on `<state>.lock` using fcntl when present."""

    def __init__(self, state_path: Path, dry_run: bool = False) -> None:
        self.lock_path = Path(f"{state_path}.lock")
        self.dry_run = dry_run
        self._handle: Optional[Any] = None

    def __enter__(self) -> "StateLock":
        if self.dry_run:
            # Do not create files in dry-run mode; lock only an existing lock.
            if not self.lock_path.exists():
                return self
            try:
                self._handle = open(self.lock_path, "r+", encoding="utf-8")
            except OSError:
                return self
        else:
            self.lock_path.parent.mkdir(parents=True, exist_ok=True)
            self._handle = open(self.lock_path, "a+", encoding="utf-8")
            try:
                os.chmod(self.lock_path, 0o600)
            except OSError:
                pass

        if fcntl is not None and self._handle is not None:
            try:
                fcntl.flock(self._handle.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                self._handle.close()
                self._handle = None
                if exc.errno in (errno.EACCES, errno.EAGAIN):
                    raise LockBusyError(
                        "Another notebook sync is already running; exiting."
                    ) from exc
                raise
        return self

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> bool:
        if self._handle is not None:
            if fcntl is not None:
                try:
                    fcntl.flock(self._handle.fileno(), fcntl.LOCK_UN)
                except OSError:
                    pass
            try:
                self._handle.close()
            except OSError:
                pass
            self._handle = None
        return False


class HttpClient:
    """urllib.request JSON helper with bounded retries and secret redaction."""

    def __init__(
        self,
        docmost_base_url: str,
        docmost_token: str,
        open_notebook_base_url: str,
        open_notebook_password: str,
        timeout_docmost: float = DOCMOST_TIMEOUT_SECONDS,
        timeout_open_notebook: float = OPEN_NOTEBOOK_TIMEOUT_SECONDS,
        max_retries: int = DEFAULT_MAX_RETRIES,
        backoff_base: float = DEFAULT_BACKOFF_BASE_SECONDS,
        sleep: Callable[[float], None] = time.sleep,
    ) -> None:
        self.docmost_base_url = docmost_base_url.rstrip("/")
        self.docmost_token = docmost_token
        self.open_notebook_base_url = open_notebook_base_url.rstrip("/")
        self.open_notebook_password = open_notebook_password
        self.timeout_docmost = timeout_docmost
        self.timeout_open_notebook = timeout_open_notebook
        self.max_retries = max_retries
        self.backoff_base = backoff_base
        self.sleep = sleep
        self._secrets = [
            secret
            for secret in (docmost_token, open_notebook_password)
            if isinstance(secret, str) and secret
        ]

    def _redact(self, text: str) -> str:
        result = str(text)
        for secret in self._secrets:
            result = result.replace(secret, "***")
        result = re.sub(r"(?i)Bearer\s+\S+", "Bearer ***", result)
        return result

    def _redact_body(self, text: str) -> str:
        snippet = self._redact(" ".join(str(text).split()))
        if len(snippet) > ERROR_SNIPPET_LIMIT:
            snippet = snippet[:ERROR_SNIPPET_LIMIT] + "..."
        return snippet

    def _build_url(self, base_url: str, path: str) -> str:
        if not path.startswith("/"):
            path = "/" + path
        return base_url.rstrip("/") + path

    def docmost_post(self, path: str, payload: Any = None) -> Any:
        return self.request_json(
            "POST",
            self._build_url(self.docmost_base_url, path),
            token=self.docmost_token,
            payload={} if payload is None else payload,
            timeout=self.timeout_docmost,
        )

    def open_notebook_request(
        self, method: str, path: str, payload: Any = None
    ) -> Any:
        return self.request_json(
            method,
            self._build_url(self.open_notebook_base_url, path),
            token=self.open_notebook_password,
            payload=payload,
            timeout=self.timeout_open_notebook,
        )

    def request_json(
        self,
        method: str,
        url: str,
        token: str,
        payload: Any = None,
        timeout: float = DOCMOST_TIMEOUT_SECONDS,
    ) -> Any:
        method_upper = method.upper()
        data: Optional[bytes] = None
        headers = {
            "Accept": "application/json",
            "Authorization": f"Bearer {token}",
        }
        if payload is not None and method_upper != "GET":
            data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
            headers["Content-Type"] = "application/json"

        last_error: Optional[HttpError] = None
        total_attempts = self.max_retries + 1
        for attempt in range(total_attempts):
            request = urllib.request.Request(
                url, data=data, headers=headers, method=method_upper
            )
            try:
                with urllib.request.urlopen(request, timeout=timeout) as response:
                    status = response.getcode()
                    raw = response.read() or b""
            except urllib.error.HTTPError as exc:
                raw_bytes = b""
                try:
                    raw_bytes = exc.read() or b""
                except Exception:
                    raw_bytes = b""
                try:
                    exc.close()
                except Exception:
                    pass
                status = int(exc.code)
                body_text = raw_bytes.decode("utf-8", errors="replace")
                snippet = self._redact_body(body_text)
                message = self._redact(
                    f"HTTP {status} for {method_upper} {url}"
                    + (f": {snippet}" if snippet else "")
                )
                error = HttpError(message, status=status, body_snippet=snippet)
                if status == 429 or 500 <= status < 600:
                    last_error = error
                    if attempt < self.max_retries:
                        self.sleep(self.backoff_base * (2**attempt))
                        continue
                raise error from exc
            except (urllib.error.URLError, TimeoutError, OSError) as exc:
                message = self._redact(
                    f"Request failed for {method_upper} {url}: {exc}"
                )
                last_error = HttpError(message, status=None)
                if attempt < self.max_retries:
                    self.sleep(self.backoff_base * (2**attempt))
                    continue
                raise last_error from exc

            if not (200 <= status < 300):
                snippet = self._redact_body(
                    raw.decode("utf-8", errors="replace")
                )
                raise HttpError(
                    self._redact(
                        f"Unexpected HTTP {status} for {method_upper} {url}"
                        + (f": {snippet}" if snippet else "")
                    ),
                    status=status,
                    body_snippet=snippet,
                )
            if not raw:
                return None
            try:
                return json.loads(raw.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError) as exc:
                snippet = self._redact_body(
                    raw.decode("utf-8", errors="replace")
                )
                raise HttpError(
                    self._redact(
                        f"Invalid JSON response from {method_upper} {url} "
                        f"(HTTP {status})"
                        + (f": {snippet}" if snippet else "")
                    ),
                    status=status,
                    body_snippet=snippet,
                ) from exc

        if last_error is not None:
            raise last_error
        raise HttpError(f"Request failed for {method_upper} {url}")


def sha256_hex(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def compute_manifest_hash(page: Mapping[str, Any]) -> str:
    canonical = json.dumps(
        {field: page.get(field) for field in MANIFEST_HASH_FIELDS},
        sort_keys=True,
        ensure_ascii=False,
    )
    return sha256_hex(canonical)


def compute_fingerprint(page_title: str, content: str, notebook_id: str) -> str:
    digest = hashlib.sha256()
    digest.update(page_title.encode("utf-8"))
    digest.update(b"\n\x00\n")
    digest.update(content.encode("utf-8"))
    digest.update(b"\n\x00\n")
    digest.update(notebook_id.encode("utf-8"))
    return digest.hexdigest()


def build_source_title(page: Mapping[str, Any]) -> str:
    space_name = page.get("spaceName")
    path = page.get("path")
    if not isinstance(space_name, str):
        space_name = ""
    if not isinstance(path, list):
        path = []
    path_parts = [part for part in path if isinstance(part, str)]
    return f"{space_name} / " + " / ".join(path_parts)


def build_source_content(page: Mapping[str, Any], markdown: Any) -> str:
    if not isinstance(markdown, str):
        markdown = ""
    url = page.get("url") if isinstance(page.get("url"), str) else ""
    page_id = page.get("id") if isinstance(page.get("id"), str) else ""
    space_name = (
        page.get("spaceName") if isinstance(page.get("spaceName"), str) else ""
    )
    raw_path = page.get("path")
    path_parts = (
        [part for part in raw_path if isinstance(part, str)]
        if isinstance(raw_path, list)
        else []
    )
    path_line = f"{space_name} / " + " / ".join(path_parts)
    updated = (
        page.get("updatedAt") if isinstance(page.get("updatedAt"), str) else ""
    )
    title = page.get("title") if isinstance(page.get("title"), str) else ""
    return (
        f"Docmost 页面：{url}\n"
        f"Page ID: {page_id}\n"
        f"Space: {space_name}\n"
        f"Path: {path_line}\n"
        f"Updated: {updated}\n"
        f"\n"
        f"# {title}\n"
        f"\n"
        f"{markdown}"
    )


def normalize_space(raw: Any) -> Dict[str, Any]:
    if not isinstance(raw, dict):
        raise FatalSyncError("Unexpected manifest format: space is not an object")
    space_id = raw.get("id")
    if not isinstance(space_id, str) or not space_id:
        raise FatalSyncError("Unexpected manifest format: space has no id")
    slug_raw = raw.get("slug")
    slug = slug_raw if isinstance(slug_raw, str) else ""
    name_raw = raw.get("name")
    name = (
        name_raw
        if isinstance(name_raw, str) and name_raw
        else (slug or space_id)
    )
    description_raw = raw.get("description")
    description = description_raw if isinstance(description_raw, str) else ""
    return {
        "id": space_id,
        "name": name,
        "slug": slug,
        "description": description,
    }


def normalize_manifest_page(
    raw: Any, space_fallback: Optional[Mapping[str, Any]] = None
) -> Dict[str, Any]:
    if not isinstance(raw, dict):
        raise FatalSyncError("Unexpected manifest format: page is not an object")
    page_id = raw.get("id")
    if not isinstance(page_id, str) or not page_id:
        raise FatalSyncError("Unexpected manifest format: page has no id")
    space_id = raw.get("spaceId")
    if not isinstance(space_id, str) or not space_id:
        raise FatalSyncError(
            f"Unexpected manifest format: page {page_id} has no spaceId"
        )

    title_raw = raw.get("title")
    title = (
        title_raw
        if isinstance(title_raw, str) and title_raw
        else "untitled"
    )

    space_slug_raw = raw.get("spaceSlug")
    space_slug = space_slug_raw if isinstance(space_slug_raw, str) else ""
    if not space_slug and space_fallback is not None:
        fallback_slug = space_fallback.get("slug")
        if isinstance(fallback_slug, str):
            space_slug = fallback_slug

    space_name_raw = raw.get("spaceName")
    space_name = space_name_raw if isinstance(space_name_raw, str) else ""
    if not space_name:
        if space_fallback is not None:
            fallback_name = space_fallback.get("name")
            if isinstance(fallback_name, str):
                space_name = fallback_name
    if not space_name:
        space_name = space_slug

    raw_path = raw.get("path")
    path: List[str] = []
    if isinstance(raw_path, list):
        path = [part for part in raw_path if isinstance(part, str) and part]
    if not path:
        path = [title]

    slug_id_raw = raw.get("slugId")
    slug_id = slug_id_raw if isinstance(slug_id_raw, str) else ""
    url_raw = raw.get("url")
    url = url_raw if isinstance(url_raw, str) else ""
    created_raw = raw.get("createdAt")
    created_at = created_raw if isinstance(created_raw, str) else ""
    updated_raw = raw.get("updatedAt")
    updated_at = updated_raw if isinstance(updated_raw, str) else ""

    parent_raw = raw.get("parentPageId")
    parent_page_id = parent_raw if parent_raw is None or isinstance(parent_raw, str) else None
    position_raw = raw.get("position")
    position = (
        position_raw
        if isinstance(position_raw, (int, float)) and not isinstance(position_raw, bool)
        else None
    )

    return {
        "id": page_id,
        "slugId": slug_id,
        "title": title,
        "spaceId": space_id,
        "spaceSlug": space_slug,
        "spaceName": space_name,
        "parentPageId": parent_page_id,
        "position": position,
        "path": path,
        "url": url,
        "createdAt": created_at,
        "updatedAt": updated_at,
    }


def parse_manifest_payload(
    payload: Any,
) -> tuple[str, List[Dict[str, Any]], List[Dict[str, Any]]]:
    if not isinstance(payload, dict):
        raise FatalSyncError("Unexpected manifest response: expected an object")
    workspace_id = payload.get("workspaceId")
    if not isinstance(workspace_id, str) or not workspace_id:
        raise FatalSyncError("Unexpected manifest response: missing workspaceId")
    raw_spaces = payload.get("spaces")
    raw_pages = payload.get("pages")
    if not isinstance(raw_spaces, list) or not isinstance(raw_pages, list):
        raise FatalSyncError(
            "Unexpected manifest response: spaces and pages must be lists"
        )

    spaces = [normalize_space(item) for item in raw_spaces]
    spaces_by_id = {space["id"]: space for space in spaces}
    pages = [
        normalize_manifest_page(item, spaces_by_id.get(item.get("spaceId")))
        if isinstance(item, dict)
        else normalize_manifest_page(item)
        for item in raw_pages
    ]
    return workspace_id, spaces, pages


def merge_returned_page(
    raw_page: Mapping[str, Any], fallback: Mapping[str, Any]
) -> Dict[str, Any]:
    page = dict(fallback)
    for text_field in (
        "id",
        "slugId",
        "title",
        "spaceId",
        "spaceSlug",
        "spaceName",
        "url",
        "updatedAt",
    ):
        value = raw_page.get(text_field)
        if isinstance(value, str) and value:
            if text_field == "title" or not isinstance(page.get(text_field), str):
                page[text_field] = value
            elif text_field in ("id", "spaceId"):
                page[text_field] = value
            elif text_field in ("spaceSlug", "spaceName", "url", "updatedAt"):
                page[text_field] = value
    created_value = raw_page.get("createdAt")
    if isinstance(created_value, str) and created_value:
        page["createdAt"] = created_value

    path_value = raw_page.get("path")
    if (
        isinstance(path_value, list)
        and path_value
        and all(isinstance(part, str) for part in path_value)
    ):
        page["path"] = list(path_value)
    parent_value = raw_page.get("parentPageId")
    if parent_value is None or isinstance(parent_value, str):
        page["parentPageId"] = parent_value
    position_value = raw_page.get("position")
    if isinstance(position_value, (int, float)) and not isinstance(
        position_value, bool
    ):
        page["position"] = position_value

    markdown = raw_page.get("markdown")
    page["markdown"] = markdown if isinstance(markdown, str) else ""
    return page


def parse_pages_payload(payload: Any) -> tuple[Dict[str, Dict[str, Any]], set[str]]:
    if not isinstance(payload, dict):
        raise ValueError("expected a JSON object")
    raw_pages = payload.get("pages")
    if not isinstance(raw_pages, list):
        raise ValueError("pages must be a list")
    raw_missing = payload.get("missingPageIds", [])
    if raw_missing is None:
        raw_missing = []
    if not isinstance(raw_missing, list) or any(
        not isinstance(item, str) or not item for item in raw_missing
    ):
        raise ValueError("missingPageIds must be a list of strings")

    pages: Dict[str, Dict[str, Any]] = {}
    for raw_page in raw_pages:
        if not isinstance(raw_page, dict):
            raise ValueError("page entry must be an object")
        page_id = raw_page.get("id")
        if not isinstance(page_id, str) or not page_id:
            raise ValueError("page entry has no id")
        pages[page_id] = raw_page
    return pages, set(raw_missing)


def extract_notebook_list(payload: Any) -> List[Dict[str, Any]]:
    if isinstance(payload, list):
        return [item for item in payload if isinstance(item, dict)]
    if isinstance(payload, dict):
        for key in ("items", "notebooks", "data", "results"):
            value = payload.get(key)
            if isinstance(value, list):
                return [item for item in value if isinstance(item, dict)]
        data = payload.get("data")
        if isinstance(data, dict):
            for key in ("items", "notebooks", "results"):
                value = data.get(key)
                if isinstance(value, list):
                    return [item for item in value if isinstance(item, dict)]
    raise HttpError("Unexpected response from Open Notebook GET /api/notebooks")


def extract_created_notebook_id(payload: Any) -> Optional[str]:
    candidates: List[Any] = []
    if isinstance(payload, dict):
        candidates.append(payload.get("id"))
        data = payload.get("data")
        if isinstance(data, dict):
            candidates.append(data.get("id"))
        notebook = payload.get("notebook")
        if isinstance(notebook, dict):
            candidates.append(notebook.get("id"))
    for candidate in candidates:
        if isinstance(candidate, str) and candidate:
            return candidate
    return None


def extract_created_source_info(
    payload: Any,
) -> tuple[Optional[str], Optional[str], Optional[str]]:
    source_id: Optional[str] = None
    command_id: Optional[str] = None
    status: Optional[str] = None
    containers: List[Mapping[str, Any]] = []
    if isinstance(payload, dict):
        containers.append(payload)
        data = payload.get("data")
        if isinstance(data, dict):
            containers.append(data)
    for container in containers:
        if source_id is None:
            value = container.get("id")
            if isinstance(value, str) and value:
                source_id = value
        if command_id is None:
            value = container.get("command_id")
            if isinstance(value, str) and value:
                command_id = value
        if status is None:
            value = container.get("status")
            if isinstance(value, str) and value:
                status = value
    return source_id, command_id, status


def safe_source_path(source_id: str) -> str:
    return "/api/sources/" + urllib.parse.quote(source_id, safe=":")


class SyncWorker:
    def __init__(
        self,
        config: Config,
        http: Any,
        logger: RunLogger,
        state: Dict[str, Any],
    ) -> None:
        self.config = config
        self.http = http
        self.logger = logger
        self.state = state
        self.counts = {
            "created": 0,
            "updated": 0,
            "deleted": 0,
            "skipped": 0,
            "failed": 0,
        }
        self._state_dirty = False
        self._existing_by_name: Optional[Dict[str, str]] = None
        self._name_to_id_cache: Dict[str, str] = {}
        self._reported_missing_names: set[str] = set()
        self.ping_workspace_id: Optional[str] = None

    def _mark_dirty(self) -> None:
        self._state_dirty = True

    def _save_state(self) -> None:
        if self.config.dry_run:
            return
        try:
            save_state(self.config.state_file, self.state)
        except OSError as exc:
            raise FatalSyncError(
                f"Cannot save state file {self.config.state_file}: {exc}"
            ) from exc
        self._state_dirty = False

    def _preflight_ping(self) -> None:
        try:
            payload = self.http.docmost_post("/api/notebook-sync/ping", {})
        except HttpError as exc:
            if exc.status == 401:
                raise FatalSyncError(
                    "Notebook sync authentication failed (HTTP 401). "
                    "Check DOCMOST_SYNC_TOKEN."
                ) from exc
            if exc.status == 503:
                raise FatalSyncError(
                    "Notebook sync API is disabled or not configured on Docmost "
                    "(HTTP 503). Set NOTEBOOK_SYNC_TOKEN on the Docmost server."
                ) from exc
            raise FatalSyncError(f"Notebook sync ping failed: {exc}") from exc

        if not isinstance(payload, dict) or payload.get("ok") is not True:
            raise FatalSyncError(
                "Notebook sync ping returned an unexpected response"
            )
        workspace_id = payload.get("workspaceId")
        if not isinstance(workspace_id, str) or not workspace_id:
            raise FatalSyncError(
                "Notebook sync ping response has no workspaceId"
            )
        self.ping_workspace_id = workspace_id
        self.logger.verbose_info(
            f"Docmost ping OK for workspace {workspace_id}"
        )

    def _fetch_manifest(
        self,
    ) -> tuple[str, List[Dict[str, Any]], List[Dict[str, Any]]]:
        try:
            payload = self.http.docmost_post("/api/notebook-sync/manifest", {})
        except HttpError as exc:
            raise FatalSyncError(
                f"Failed to fetch Docmost manifest: {exc}"
            ) from exc
        return parse_manifest_payload(payload)

    def _check_workspace(self, manifest_workspace_id: str) -> None:
        if (
            self.ping_workspace_id is not None
            and self.ping_workspace_id != manifest_workspace_id
        ):
            raise FatalSyncError(
                "Workspace mismatch between ping "
                f"({self.ping_workspace_id}) and manifest "
                f"({manifest_workspace_id}); aborting without any changes."
            )

        state_workspace = self.state.get("workspaceId") or ""
        if state_workspace and state_workspace != manifest_workspace_id:
            raise FatalSyncError(
                "Workspace mismatch: state is bound to workspace "
                f"{state_workspace!r}, but manifest is for workspace "
                f"{manifest_workspace_id!r}; aborting without deleting anything."
            )
        if not state_workspace and not self.config.dry_run:
            self.state["workspaceId"] = manifest_workspace_id
            self._mark_dirty()

    def _select_mapped_spaces(
        self, spaces: Sequence[Mapping[str, Any]]
    ) -> List[tuple[Dict[str, Any], str]]:
        excluded = set(self.config.exclude_spaces)
        selected: List[tuple[Dict[str, Any], str]] = []
        ordered = sorted(
            spaces, key=lambda space: (space["name"], space["slug"], space["id"])
        )
        for raw_space in ordered:
            space = dict(raw_space)
            slug = space["slug"]
            name = space["name"]
            if slug in excluded or name in excluded:
                self.logger.verbose_info(
                    f"Space {name!r} ({slug}) is excluded; skipping"
                )
                continue
            mapping: Optional[str] = None
            if slug in self.config.space_map:
                mapping = self.config.space_map[slug]
            elif name in self.config.space_map:
                mapping = self.config.space_map[name]
            elif self.config.default_notebook:
                mapping = self.config.default_notebook
            if not mapping:
                self.logger.verbose_info(
                    f"Space {name!r} ({slug}) has no notebook mapping; skipping"
                )
                continue
            selected.append((space, mapping))
        return selected

    def _load_existing_notebooks(self) -> Dict[str, str]:
        if self._existing_by_name is not None:
            return self._existing_by_name
        try:
            payload = self.http.open_notebook_request("GET", "/api/notebooks")
        except HttpError as exc:
            raise FatalSyncError(
                f"Failed to list Open Notebook notebooks: {exc}"
            ) from exc
        try:
            items = extract_notebook_list(payload)
        except HttpError as exc:
            raise FatalSyncError(str(exc)) from exc

        by_name: Dict[str, str] = {}
        for item in items:
            notebook_id = item.get("id")
            if not isinstance(notebook_id, str) or not notebook_id:
                raise FatalSyncError(
                    "Unexpected Open Notebook notebook entry without an id"
                )
            notebook_name = item.get("name")
            if (
                isinstance(notebook_name, str)
                and notebook_name
                and notebook_name not in by_name
            ):
                by_name[notebook_name] = notebook_id
        self._existing_by_name = by_name
        return by_name

    def _resolve_notebooks(
        self, selected_spaces: Sequence[tuple[Dict[str, Any], str]]
    ) -> tuple[Dict[str, str], set[str]]:
        resolved: Dict[str, str] = {}
        unresolved_space_ids: set[str] = set()
        if not selected_spaces:
            return resolved, unresolved_space_ids

        needs_listing = any(
            not mapping.startswith("notebook:")
            for _, mapping in selected_spaces
        )
        existing_by_name: Dict[str, str] = {}
        if needs_listing:
            existing_by_name = self._load_existing_notebooks()

        for space, mapping in selected_spaces:
            space_id = space["id"]
            slug = space["slug"]
            space_name = space["name"]
            notebook_id: Optional[str] = None

            if mapping.startswith("notebook:"):
                notebook_id = mapping
                self.logger.verbose_info(
                    f"Space {space_name!r} uses existing notebook id {notebook_id}"
                )
            else:
                notebook_id = self._name_to_id_cache.get(mapping) or (
                    existing_by_name.get(mapping)
                )
                if not notebook_id:
                    if self.config.dry_run:
                        if mapping not in self._reported_missing_names:
                            self._reported_missing_names.add(mapping)
                            self.logger.info(
                                "[dry-run] Would create Open Notebook notebook "
                                f"{mapping!r} for Docmost space {space_name!r}"
                            )
                        unresolved_space_ids.add(space_id)
                        continue
                    try:
                        payload = self.http.open_notebook_request(
                            "POST",
                            "/api/notebooks",
                            {
                                "name": mapping,
                                "description": (
                                    "Synced from Docmost space " + space_name
                                ),
                            },
                        )
                    except HttpError as exc:
                        self.logger.error(
                            "Failed to create Open Notebook notebook "
                            f"{mapping!r} for Docmost space {space_name!r}: {exc}"
                        )
                        self.counts["failed"] += 1
                        unresolved_space_ids.add(space_id)
                        continue
                    created_id = extract_created_notebook_id(payload)
                    if not created_id:
                        self.logger.error(
                            "Open Notebook notebook creation for "
                            f"{mapping!r} returned no id"
                        )
                        self.counts["failed"] += 1
                        unresolved_space_ids.add(space_id)
                        continue
                    notebook_id = created_id
                    self._name_to_id_cache[mapping] = notebook_id
                    existing_by_name[mapping] = notebook_id
                    if not self.config.dry_run:
                        self.state.setdefault("notebooks", {})[slug] = notebook_id
                        self._mark_dirty()
                        self._save_state()
                    self.logger.info(
                        f"Created Open Notebook notebook {mapping!r} "
                        f"({notebook_id}) for Docmost space {space_name!r}"
                    )

            assert notebook_id is not None
            resolved[space_id] = notebook_id
            if not self.config.dry_run:
                notebooks_state = self.state.setdefault("notebooks", {})
                if notebooks_state.get(slug) != notebook_id:
                    notebooks_state[slug] = notebook_id
                    self._mark_dirty()

        if self._state_dirty and not self.config.dry_run:
            self._save_state()
        return resolved, unresolved_space_ids

    def run(self) -> int:
        self._preflight_ping()
        manifest_workspace_id, spaces, pages = self._fetch_manifest()
        self._check_workspace(manifest_workspace_id)

        selected_spaces = self._select_mapped_spaces(spaces)
        resolved_notebooks, unresolved_space_ids = self._resolve_notebooks(
            selected_spaces
        )
        space_by_id = {space["id"]: space for space in spaces}
        unresolved_space_slugs = {
            space_by_id[space_id]["slug"]
            for space_id in unresolved_space_ids
            if space_id in space_by_id
        }

        mapped_live_pages: Dict[str, tuple[Dict[str, Any], str]] = {}
        protected_live_page_ids: set[str] = set()
        for page in pages:
            page_id = page["id"]
            space_id = page["spaceId"]
            if space_id not in space_by_id:
                self.logger.verbose_info(
                    f"Ignoring page {page_id}: space {space_id} is not in manifest spaces"
                )
                continue
            if space_id in resolved_notebooks:
                mapped_live_pages[page_id] = (page, resolved_notebooks[space_id])
            elif space_id in unresolved_space_ids:
                protected_live_page_ids.add(page_id)

        stale_page_ids: List[str] = []
        for page_id in sorted(self.state["sources"]):
            if page_id in mapped_live_pages:
                continue
            if page_id in protected_live_page_ids:
                continue
            entry = self.state["sources"].get(page_id)
            entry_slug = entry.get("spaceSlug") if isinstance(entry, dict) else None
            if isinstance(entry_slug, str) and entry_slug in unresolved_space_slugs:
                continue
            stale_page_ids.append(page_id)

        for page_id in stale_page_ids:
            self._delete_recorded_source(
                page_id,
                "page is not in the mapped live Docmost page set",
            )

        changed: List[tuple[Dict[str, Any], str]] = []
        for page_id, (page, notebook_id) in mapped_live_pages.items():
            manifest_hash = compute_manifest_hash(page)
            entry = self.state["sources"].get(page_id)
            if (
                not self.config.force
                and isinstance(entry, dict)
                and entry.get("manifestHash") == manifest_hash
                and entry.get("notebookId") == notebook_id
                and isinstance(entry.get("sourceId"), str)
                and entry.get("sourceId")
            ):
                self.counts["skipped"] += 1
                self.logger.verbose_info(
                    f"Page {page_id} unchanged in manifest; skipping content fetch"
                )
                continue
            changed.append((page, notebook_id))

        if self.config.dry_run:
            for page_id in protected_live_page_ids:
                self.counts["skipped"] += 1
                self.logger.verbose_info(
                    f"[dry-run] Page {page_id} not processed because its notebook "
                    "would be created"
                )

        for start in range(0, len(changed), PAGE_BATCH_SIZE):
            batch = changed[start : start + PAGE_BATCH_SIZE]
            self._process_batch(batch)

        if not self.config.dry_run:
            self._save_state()

        prefix = "Summary (dry-run):" if self.config.dry_run else "Summary:"
        self.logger.info(
            f"{prefix} created={self.counts['created']} "
            f"updated={self.counts['updated']} "
            f"deleted={self.counts['deleted']} "
            f"skipped={self.counts['skipped']} "
            f"failed={self.counts['failed']}"
        )
        return 2 if self.counts["failed"] > 0 else 0

    def _remote_delete_source(self, source_id: str) -> None:
        try:
            self.http.open_notebook_request("DELETE", safe_source_path(source_id))
        except HttpError as exc:
            if exc.status == 404:
                self.logger.verbose_info(
                    f"Open Notebook source {source_id} is already gone (HTTP 404)"
                )
                return
            raise

    def _delete_recorded_source(self, page_id: str, reason: str) -> bool:
        entry = self.state["sources"].get(page_id)
        if not isinstance(entry, dict):
            self.logger.verbose_info(
                f"No recorded source for page {page_id}; nothing to delete"
            )
            return False
        source_id = entry.get("sourceId")
        if not isinstance(source_id, str) or not source_id:
            self.logger.warning(
                f"State entry for page {page_id} has no sourceId; "
                "removing the incomplete entry without touching Open Notebook"
            )
            if not self.config.dry_run:
                self.state["sources"].pop(page_id, None)
                self._mark_dirty()
                self._save_state()
            return False

        if self.config.dry_run:
            self.logger.info(
                f"[dry-run] Would delete source {source_id} for page {page_id} "
                f"({reason})"
            )
            self.counts["deleted"] += 1
            return True

        try:
            self._remote_delete_source(source_id)
        except HttpError as exc:
            self.logger.error(
                f"Failed to delete source {source_id} for page {page_id}: {exc}"
            )
            self.counts["failed"] += 1
            return False

        self.state["sources"].pop(page_id, None)
        self._mark_dirty()
        self._save_state()
        self.counts["deleted"] += 1
        self.logger.info(
            f"Deleted source {source_id} for page {page_id} ({reason})"
        )
        return True

    def _cleanup_replaced_source(self, old_source_id: str) -> None:
        if self.config.dry_run:
            return
        try:
            self._remote_delete_source(old_source_id)
        except HttpError as exc:
            self.logger.warning(
                f"New source is saved, but old source {old_source_id} could not "
                f"be deleted (orphan may remain): {exc}"
            )
            return
        self.logger.verbose_info(
            f"Deleted old source {old_source_id} after replacement"
        )

    def _process_batch(
        self, batch: Sequence[tuple[Dict[str, Any], str]]
    ) -> None:
        if not batch:
            return
        batch_ids = [page["id"] for page, _ in batch]
        try:
            payload = self.http.docmost_post(
                "/api/notebook-sync/pages", {"pageIds": batch_ids}
            )
        except HttpError as exc:
            self.logger.error(
                "Failed to fetch page contents for batch of "
                f"{len(batch_ids)} page(s): {exc}"
            )
            self.counts["failed"] += len(batch_ids)
            return

        try:
            raw_pages, missing_ids = parse_pages_payload(payload)
        except ValueError as exc:
            self.logger.error(
                "Invalid /api/notebook-sync/pages response for batch of "
                f"{len(batch_ids)} page(s): {exc}"
            )
            self.counts["failed"] += len(batch_ids)
            return

        requested_ids = set(batch_ids)
        extra_ids = sorted(set(raw_pages) - requested_ids)
        if extra_ids:
            self.logger.warning(
                "Docmost pages response contained unrequested page ids: "
                + ", ".join(extra_ids)
            )

        for manifest_page, notebook_id in batch:
            page_id = manifest_page["id"]
            if page_id in missing_ids:
                self.logger.info(
                    f"Page {page_id} is missing from Docmost; removing its source"
                )
                self._delete_recorded_source(
                    page_id, "page missing from Docmost"
                )
                continue
            raw_page = raw_pages.get(page_id)
            if raw_page is None:
                self.logger.error(
                    f"Docmost pages response omitted requested page {page_id}"
                )
                self.counts["failed"] += 1
                continue
            merged_page = merge_returned_page(raw_page, manifest_page)
            self._process_returned_page(
                manifest_page, merged_page, notebook_id
            )

        if not self.config.dry_run and self._state_dirty:
            self._save_state()

    def _process_returned_page(
        self,
        manifest_page: Mapping[str, Any],
        returned_page: Mapping[str, Any],
        notebook_id: str,
    ) -> None:
        page_id = manifest_page["id"]
        manifest_hash = compute_manifest_hash(manifest_page)
        title = build_source_title(returned_page)
        markdown = returned_page.get("markdown", "")
        content = build_source_content(returned_page, markdown)
        fingerprint = compute_fingerprint(title, content, notebook_id)

        old_entry = self.state["sources"].get(page_id)
        old_is_dict = isinstance(old_entry, dict)
        old_source_id = old_entry.get("sourceId") if old_is_dict else None
        if not isinstance(old_source_id, str) or not old_source_id:
            old_source_id = None
        old_notebook_id = old_entry.get("notebookId") if old_is_dict else None
        old_fingerprint = old_entry.get("fingerprint") if old_is_dict else None

        if (
            not self.config.force
            and old_source_id is not None
            and old_notebook_id == notebook_id
            and old_fingerprint == fingerprint
        ):
            updated_entry = dict(old_entry)
            updated_entry["manifestHash"] = manifest_hash
            updated_entry["title"] = title
            updated_entry["spaceSlug"] = returned_page.get("spaceSlug", "")
            updated_entry["path"] = list(returned_page.get("path", []))
            updated_entry["url"] = returned_page.get("url", "")
            self.state["sources"][page_id] = updated_entry
            self._mark_dirty()
            self.counts["skipped"] += 1
            self.logger.verbose_info(
                f"Page {page_id} fingerprint unchanged; updated manifest hash"
            )
            return

        had_old_source = old_source_id is not None
        if self.config.dry_run:
            if had_old_source:
                self.counts["updated"] += 1
                self.logger.info(
                    f"[dry-run] Would update page {page_id}: create a new source "
                    f"in notebook {notebook_id} and replace {old_source_id}"
                )
            else:
                self.counts["created"] += 1
                self.logger.info(
                    f"[dry-run] Would create source for page {page_id} "
                    f"in notebook {notebook_id}"
                )
            return

        request_body = {
            "type": "text",
            "title": title,
            "content": content,
            "notebooks": [notebook_id],
            "embed": True,
            "async_processing": True,
        }
        try:
            payload = self.http.open_notebook_request(
                "POST", "/api/sources/json", request_body
            )
        except HttpError as exc:
            self.logger.error(
                f"Failed to create Open Notebook source for page {page_id}: {exc}"
            )
            self.counts["failed"] += 1
            return

        new_source_id, command_id, status = extract_created_source_info(payload)
        if not new_source_id:
            self.logger.error(
                "Open Notebook source creation for page "
                f"{page_id} returned no source id"
            )
            self.counts["failed"] += 1
            return

        self.state["sources"][page_id] = {
            "sourceId": new_source_id,
            "notebookId": notebook_id,
            "title": title,
            "spaceSlug": returned_page.get("spaceSlug", ""),
            "path": list(returned_page.get("path", [])),
            "url": returned_page.get("url", ""),
            "manifestHash": manifest_hash,
            "fingerprint": fingerprint,
        }
        self._mark_dirty()
        self._save_state()

        command_label = command_id if command_id else "-"
        status_label = status if status else "-"
        if had_old_source:
            self.counts["updated"] += 1
            self.logger.info(
                f"Updated page {page_id} -> source {new_source_id} "
                f"(command_id={command_label}, status={status_label})"
            )
        else:
            self.counts["created"] += 1
            self.logger.info(
                f"Created source {new_source_id} for page {page_id} "
                f"(command_id={command_label}, status={status_label})"
            )

        if old_source_id is not None and old_source_id != new_source_id:
            self._cleanup_replaced_source(old_source_id)


def main(
    argv: Optional[Sequence[str]] = None,
    env: Optional[Mapping[str, str]] = None,
) -> int:
    parser = build_arg_parser()
    args = parser.parse_args(list(argv) if argv is not None else None)
    try:
        config = build_config(args, env)
    except FatalSyncError as exc:
        print(f"ERROR: {exc}", file=sys.stderr, flush=True)
        return 1

    logger = RunLogger(verbose=config.verbose)
    try:
        with StateLock(config.state_file, dry_run=config.dry_run):
            state = load_state(config.state_file)
            http = HttpClient(
                docmost_base_url=config.docmost_base_url,
                docmost_token=config.docmost_sync_token,
                open_notebook_base_url=config.open_notebook_base_url,
                open_notebook_password=config.open_notebook_password,
            )
            worker = SyncWorker(config, http, logger, state)
            return worker.run()
    except LockBusyError as exc:
        logger.info(str(exc))
        return 0
    except (FatalSyncError, HttpError) as exc:
        logger.error(str(exc))
        return 1
    except OSError as exc:
        logger.error(f"Local I/O error: {exc}")
        return 1


if __name__ == "__main__":
    sys.exit(main())



