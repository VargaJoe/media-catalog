# Scoped catalog client access

External clients can use revocable bearer credentials through the normal HTTP
API or the existing stdio MCP adapter. Each credential is tied to one catalog
UUID, has an expiry and separate read/create/update/delete permissions for each
media type. Normal owner sign-in
continues to work independently.

See [Game library API](game-library-api.md) for structured store/platform
ownership, DLC relationships and retry-safe external identities using these
same per-media permissions.

See [Scoped cover API](scoped-covers.md) for byte-preserving image uploads,
item-scoped image reads and durable upload receipts. Attaching a cover to an
existing item uses its `update` permission; image reads use `read`.

## Server configuration

Set `MEDIA_CATALOG_AGENT_CREDENTIALS_FILE` to an absolute private file path in
the server container. Keep it outside every static/media directory. A typical
container arrangement mounts an operator-only host directory at
`/run/catalog-access` and sets the variable to
`/run/catalog-access/registry.json`. The operator directory must not be part of
the image build or a downloadable asset tree. Keep owner authentication enabled.

The server reads the registry for each agent request, so revocation and permission
changes do not require a restart. Invalid, missing or expired credentials are
rejected. The server verifies the selected database's existing catalog identity
without initializing or migrating it.

## Owner settings

Sign in as the owner and open Settings → API keys. The owner can issue keys,
change their media-type permissions and expiry, and revoke them. The issued
token is returned once; save the downloaded connection file in the recipient's
protected secret store. Listing or editing an existing key never reveals its
token or stored verifier. The default expiry is ten calendar years.

`GET /api/server-info` advertises `api_key_management: 1` alongside the existing
`scoped_client_access: 1` capability. The management API is owner-only:

| Method and path | Request | Result |
|---|---|---|
| `GET /api/access/keys` | None | `configured`, `writable`, `capacity: 64`, `media_types`, `keys` |
| `POST /api/access/keys` | `id`, `permissions`, optional UTC `expires_at` | `key`, one-time `token` |
| `PUT /api/access/keys/{id}` | `permissions`, optional UTC `expires_at` | Updated `key`; omitted expiry stays unchanged |
| `DELETE /api/access/keys/{id}` | None | Disabled `key` |

Key metadata contains `id`, `catalog_id`, `permissions`, `expires_at` and
`enabled`. All management responses use `Cache-Control: no-store`; normal owner
session and same-origin protections apply. Agent credentials cannot manage
keys, including their own key. Local mode without an owner password cannot use
these owner settings.

The permission matrix is sparse: `{"game":["read","create"],"book":["update"]}`
grants exactly those actions. Omitted media types have no permissions. Empty
matrices, empty action lists, duplicate actions and unknown types/actions are
rejected. No catalog-read grant is required to issue a create-only, update-only
or delete-only key; it can still inspect its own identity using
`GET /api/auth/session`.

An unconfigured registry returns `configured: false`, `writable: false` and an
empty key list. To enable owner issuance, configure the private path and create
an empty protected registry with the CLI `init` command below. An existing
protected registry on a read-only mount remains listable with `writable: false`.
Owner mutations require private permissions and a writable registry **directory**,
because publication replaces the complete file atomically. Mount the directory,
rather than an individual registry file, when enabling owner changes. On POSIX,
the file must be owned by the server user or managed by root, with no group/other
permissions; a root-run container can manage an operator-owned mode0600 file.
On Windows its protected ACL must grant access only to the current user and
SYSTEM. Invalid or missing configured registries fail closed and need operator
repair. The server never initializes or replaces a malformed registry silently.

```sh
python /app/scripts/catalog_access.pyc init --registry /run/catalog-access/registry.json
```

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
and SYSTEM. Owner settings and the CLI share the same exclusive `.lock`; an interrupted `.lock`
must be investigated before an operator removes it.

Transfer the client file through an approved protected host store. Do not paste
it into chat, prompts, URLs, Git, an issue or a PR. The recipient loads its token
from that store and sends it only to the configured server using HTTPS.

## Verify and enable item editing

With `Authorization: Bearer <loaded-token>`, read `GET /api/auth/session`.
Its `caller` identifies the client, catalog and exact `permissions` matrix.
The `scopes` and `media_types` summaries remain for compatibility; clients must
use the matrix when distinguishing individual actions.
Use the normal paginated catalog reads and compare the selected catalog UUID.

The legacy CLI `--scope read` grants reads across all current media types;
`--media-type` selects the write types for a later legacy write-scope grant.
First verify
allowed and denied operations in an isolated synthetic catalog. Once the
operator has approved editing, change the existing credential's scope:

```sh
python /app/scripts/catalog_access.pyc set-scope \
  --registry /run/catalog-access/registry.json --id reader --scope write
```

The legacy `--scope write` adds create/update/delete for the selected media
types while retaining reads across all types. For a restricted read or
individual mutation permissions, use repeatable `--permission TYPE:ACTION`
instead of `--scope`/`--media-type`:

```sh
python /app/scripts/catalog_access.pyc set-scope \
  --registry /run/catalog-access/registry.json --id reader \
  --permission game:read --permission game:create --permission game:update
```

The same granular flags work with `issue`. Item actions are enforced separately:

| Method and path | Permission |
|---|---|
| `POST /api/items` | `create` on its media type |
| `PUT /api/items/{id}` | `update` on both existing and proposed media types |
| `PUT /api/items/{id}/metadata` | `update` on its existing media type |
| `DELETE /api/items/{id}` | `delete` on its existing media type |

List/search reads omit unreadable media types. Catalog-page filtering happens
before counts, offset/cursor pagination and continuation calculation. Item
detail, metadata, import origins and item people require read access to that
item's media type. For credentials without read access to **all** current media
types, global `/api/people...`, `/api/tracking/...` and `/media/...` reads are
explicitly denied, because these aggregate or shared-file routes cannot yet
provide safe per-type results. Such keys can read item people through
`/api/items/{id}/people` when the item itself is readable. Credentials with
all-type reads retain existing aggregate and media access.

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
Revoked IDs remain reserved and count toward the fixed capacity of 64 keys.

The server accepts strict schema1 legacy registries and schema2 registries.
The first successful owner or CLI mutation atomically writes schema2, retaining
all existing token verifiers, catalog bindings, expiry and enabled states. Legacy
`catalog:read` maps to read on every currently supported media type; legacy
`items:write` maps to create/update/delete on its selected types. Other existing
keys keep the same effective access. Schema2 records contain `permissions`
instead of `scopes` and `media_types`; no token rotation accompanies conversion.
The raw registry remains private and must never be copied into an issue or PR.
An optional validated `legacy_media_types` hint retains the old CLI selection
across conversion, including read-only keys that later receive legacy write
scope. It grants no HTTP permissions and is omitted from owner key metadata.
For a granular read-only key without that hint, supply `--media-type` explicitly
when switching to legacy scope flags; the CLI never infers all-type writing.

## MCP client

Use the existing [HTTP/MCP guide](agent-connection.md). Set the approved server
origin in `MEDIA_CATALOG_URL` and load `MEDIA_CATALOG_TOKEN` from the protected
client file through the host's secret settings. `catalog_discover` describes the
API, `catalog_read` performs reads, and `catalog_write` still requires both host
approval and a server credential with the corresponding permission.
