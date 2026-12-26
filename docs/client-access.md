# Scoped catalog client access

External clients can use revocable bearer credentials through the normal HTTP
API or the existing stdio MCP adapter. Each credential is tied to one catalog
UUID, has an expiry and names the media types it may edit. Normal owner sign-in
continues to work independently.

## Server configuration

Set `MEDIA_CATALOG_AGENT_CREDENTIALS_FILE` to an absolute private file path in
the server container. Keep it outside every static/media directory. A typical
container arrangement mounts an operator-only host directory at
`/run/catalog-access` and sets the variable to
`/run/catalog-access/registry.json`. The operator directory must not be part of
the image build or a downloadable asset tree. Keep owner authentication enabled.

The server reads the registry for each agent request, so revocation and scope
changes do not require a restart. Invalid, missing or expired credentials are
rejected. The server verifies the selected database's existing catalog identity
without initializing or migrating it.

## Issue a reading credential

From a source checkout use `python scripts/catalog_access.py`; in the server
image use `python /app/scripts/catalog_access.pyc`. Run with the configured
server environment and an already initialized catalog:

```sh
python /app/scripts/catalog_access.pyc issue \
  --registry /run/catalog-access/registry.json \
  --database /app/library.db \
  --output /run/catalog-access/client-reader.json \
  --url https://catalog.example \
  --id reader --scope read --media-type game
```

The command writes the full bearer credential only to the new private client
file. Its standard output contains identity, scope and expiry, never the token.
The server registry contains only its SHA256 verifier and permission metadata.
Existing output files and credential IDs cannot be overwritten by issuance.
POSIX files use mode0600; Windows files grant access only to the current user
and SYSTEM. Serialize operator changes through the CLI; an interrupted `.lock`
must be investigated before an operator removes it.

Transfer the client file through an approved protected host store. Do not paste
it into chat, prompts, URLs, Git, an issue or a PR. The recipient loads its token
from that store and sends it only to the configured server using HTTPS.

## Verify and enable item editing

With `Authorization: Bearer <loaded-token>`, read `GET /api/auth/session`.
Its `caller` identifies the client, catalog, scopes and editable media types.
Use the normal paginated catalog reads and compare the selected catalog UUID.

`catalog:read` allows catalog reads and rejects all mutations. First verify
allowed and denied operations in an isolated synthetic catalog. Once the
operator has approved editing, change the existing credential's scope:

```sh
python /app/scripts/catalog_access.pyc set-scope \
  --registry /run/catalog-access/registry.json --id reader --scope write
```

`items:write` adds only normal item CRUD:

| Method and path | Permission |
|---|---|
| `POST /api/items` | Create an item in an allowed media type |
| `PUT /api/items/{id}` | Edit an allowed existing item; keep its allowed media type |
| `PUT /api/items/{id}/metadata` | Edit its existing typed metadata |
| `DELETE /api/items/{id}` | Delete an allowed existing item |

Other mutation routes, including bulk import and owner authentication operations,
remain unavailable to these credentials. Existing API validation and conflicts
apply. Granting access does not add import formats or metadata fields, and a
normal create request remains a create request rather than an upsert.

## Revoke or inspect

```sh
python /app/scripts/catalog_access.pyc inspect --registry /run/catalog-access/registry.json
python /app/scripts/catalog_access.pyc revoke --registry /run/catalog-access/registry.json --id reader
```

Inspection omits both tokens and verifiers. Revocation is effective on the next
request and does not change catalog records. A revoked credential cannot be
reactivated by changing its scope; issue a new credential ID when needed.

## MCP client

Use the existing [HTTP/MCP guide](agent-connection.md). Set the approved server
origin in `MEDIA_CATALOG_URL` and load `MEDIA_CATALOG_TOKEN` from the protected
client file through the host's secret settings. `catalog_discover` describes the
API, `catalog_read` performs reads, and `catalog_write` still requires both host
approval and a server credential with the corresponding permission.
