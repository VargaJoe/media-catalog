# HTTP and MCP access

An external client can use the same HTTP API as the interface. The optional
stdio MCP adapter translates tool calls to HTTP. It requires a running server
and uses the owner's permissions. Grant access only to trusted clients and
configure approval for writes in the host.

Servers can also provide [scoped catalog client credentials](client-access.md)
for catalog reads and selected media-type item editing. The same HTTP bearer
credential works with this adapter; host approval does not expand its server
permissions.

## Connect directly

Read `GET /api/server-info` to check the selected server and `auth_required`.
Use HTTPS for remote connections. If authentication is required, send
`POST /api/auth/login` with a JSON body containing `client` set to `native`
and a privately supplied `password`. Use the returned `token` as a bearer
token on subsequent requests to that server only. Keep credentials and
authentication responses out of logs and prompts.

Read `GET /openapi.json` for current schemas. Try
`GET /api/catalog-page?media_type=book&after_id=0&limit=10` to list books.
Use the returned `next_after_id` as the next `after_id` until it is null or
the requested count is reached. This cursor also works when edits cause
records to leave a filtered result set. The maximum page size is 100.

## Use the stdio adapter

Install the adapter in a virtual environment and try it with the
[local server](local-server.md). From the repository root in PowerShell, run

```powershell
python -m pip install -r requirements-mcp.txt
$env:MEDIA_CATALOG_URL = "http://127.0.0.1:8085"
python scripts/catalog_mcp.py
```

The process waits for an MCP client on standard input. In the host, configure
the same Python interpreter, script, working directory and environment.
For authenticated access supply `MEDIA_CATALOG_TOKEN` or
`MEDIA_CATALOG_PASSWORD` through the host's secret settings.

| Tool | Purpose |
| --- | --- |
| `catalog_discover` | Search for `catalog-page` or `enrichment`, then inspect a returned `operation_id` and its schemas. |
| `catalog_read` | Call a discovered GET or HEAD operation with its path and query parameters. |
| `catalog_write` | Call an approved mutation with a JSON body or multipart form and files. |
| `catalog_cover` | Read a stored `covers/...` path as base64 with its media type. |

Uploads use absolute paths on the adapter host. The combined default limit
is 20 MiB per call. `MEDIA_CATALOG_MAX_UPLOAD_MB` accepts 1–100, subject to
each endpoint's own limits. After a timeout, read the current state before
deciding whether a write is needed. Respect `Retry-After` on HTTP 429.

For the [scoped cover API](scoped-covers.md), discover the upload operation and
pass its stable UUID as `catalog_write.idempotency_key`, the image's absolute
local path as `files.file`, and optional JSON options as `form.options`. Preserve
these exact values when retrying. Read the operation receipt with `catalog_read`.
Read image bytes using the discovered item-scoped content operation, which
returns base64 through `catalog_read`; restricted clients do not use the global
`catalog_cover` path. The HTTP server applies its smaller image limits as well.

## Review a book proposal

1. Read `GET /api/items/{item_id}`, `GET /api/enrichment-fields` and
   `GET /api/book-search/sources`. Use the selected source with
   `GET /api/items/{item_id}/metadata-search?source=oszk` for an OSZK lookup.
2. Prepare `source`, `edition_note` and `changes`. Each field needs a value,
   kind (`source`, `measured` or `estimated`) and evidence with a title,
   excerpt and timezone-aware `accessed_at`. Source claims require a URL.
   Keep the provider's `source_details` at proposal level.
3. Validate with `POST /api/items/{item_id}/enrichment/preview`. Save an
   authorized proposal with `POST /api/items/{item_id}/enrichment`.
4. Read `GET /api/enrichment/{proposal_id}`. After review, submit the current
   revision and explicit `current` or `proposed` choices for every field to
   `POST /api/enrichment/{proposal_id}/apply`. Read the item back.
5. For an authorized undo, use `POST /api/enrichment/{proposal_id}/undo`
   with the current revision. On HTTP 409, refresh and review the conflict.

See the [review guide](enrichment.md) and the [optional research skill](../skills/media-catalog/SKILL.md).
