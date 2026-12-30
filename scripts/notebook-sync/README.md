# Notebook Sync worker

Host-side Python 3 standard-library worker. Pulls mapped Docmost pages from
`/api/notebook-sync/*` and writes them to Open Notebook as text sources.

Run on the host, outside the Docmost container, so both loopback services
(`127.0.0.1:3010` and `127.0.0.1:5055`) are reachable.

## Files

- `sync.py` — worker (Python 3.13+, stdlib only, supports `python3 -I`)
- `config.example.json` — mapping example
- `test_sync.py` — stdlib `unittest` tests with mocked HTTP/state

## Environment

| Variable | Required | Default |
|---|---|---|
| `DOCMOST_SYNC_TOKEN` | yes | — |
| `OPEN_NOTEBOOK_PASSWORD` | yes | — |
| `DOCMOST_BASE_URL` | no | `http://127.0.0.1:3010` |
| `OPEN_NOTEBOOK_BASE_URL` | no | `http://127.0.0.1:5055` |
| `NOTEBOOK_SYNC_STATE_FILE` | no | `./notebook-sync-state.json` |
| `NOTEBOOK_SYNC_CONFIG` | no | — (no mappings) |

Do not put tokens/passwords in the JSON config or commit them.

## Usage

```bash
# Show options
python3 -I scripts/notebook-sync/sync.py --help

# Plan only: no Open Notebook writes, no state changes
NOTEBOOK_SYNC_CONFIG=/etc/notebook-sync/config.json \
DOCMOST_SYNC_TOKEN=... OPEN_NOTEBOOK_PASSWORD=... \
python3 -I scripts/notebook-sync/sync.py --dry-run --verbose

# Real run
NOTEBOOK_SYNC_CONFIG=/etc/notebook-sync/config.json \
NOTEBOOK_SYNC_STATE_FILE=/var/lib/notebook-sync/state.json \
DOCMOST_SYNC_TOKEN=... OPEN_NOTEBOOK_PASSWORD=... \
python3 -I scripts/notebook-sync/sync.py --config /etc/notebook-sync/config.json
```

CLI flags: `--config PATH`, `--state PATH`, `--dry-run`, `--force`, `--verbose`.
`--force` rebuilds every mapped page (ignores manifest hashes and fingerprints).
Exit codes: `0` ok/overlap-skipped, `1` fatal config/auth/workspace/network/
state error, `2` completed with per-source failures.

## Config

```json
{
  "spaceMap": {
    "engineering": "Engineering Docs",
    "guides": "notebook:REPLACE_WITH_EXISTING_NOTEBOOK_ID"
  },
  "defaultNotebook": null,
  "excludeSpaces": ["general"]
}
```

Resolution for each Docmost space: skip if slug or name is in `excludeSpaces`;
otherwise look up `spaceMap` by slug, then by name, then `defaultNotebook`.
A value beginning with `notebook:` is used verbatim as an existing notebook id;
any other value is an exact Open Notebook notebook name (created if absent).
Unmapped spaces are skipped, and any previously synced source recorded in state
for them is deleted as stale on the next run.

## Safety

- The worker only deletes Open Notebook sources recorded in its own state file
  (`state.sources[*].sourceId`). It never lists/deletes arbitrary sources, so
  manually uploaded sources stay untouched.
- A non-empty state `workspaceId` mismatch aborts before deleting anything.
- State is written atomically with mode `600`; `<state>.lock` prevents overlap.
- Existing source cleanup after a successful replacement is best-effort: a
  failed cleanup logs a warning and never rolls back the new source.
- Preserve the state file between runs. Losing it causes new sources to be
  created without deleting the old ones (and old recorded sources are orphaned).

See `docs/notebook-sync/README.md` for the server API contract and deployment
example.
