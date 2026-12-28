# Scoped cover API

The same cover service works for every supported media type. Browser, Windows
and Android servers expose the common Python API. `GET /api/server-info`
advertises `scoped_covers: 1` for upload and reads, and `cover_actions: 1`
for revision-checked primary selection and unlink.

## Operations and permissions

| Method and route | Required permission on the current item type |
| --- | --- |
| `POST /api/items/{id}/covers/upload` | `update` |
| `POST /api/items/{id}/covers/primary` | `update` |
| `POST /api/items/{id}/covers/unlink` | `delete` |
| `GET /api/items/{id}/covers` | `read` |
| `GET /api/items/{id}/covers/{cover_id}/content` | `read` |
| `GET /api/items/{id}/cover-operations/{request_id}` | `update`, own operation only |

`create` does not permit changing an existing item's cover. A restricted client
reads image bytes through the item-scoped content URL returned by this service.
It does not need general access to the media directory. Existing owner upload
and remote-search operations retain their separate permission boundary.

Scoped core item creation starts without image references. Core item updates
may reorder existing references. Removing even one occurrence through an item
update also requires `delete` on both the current and resulting media types.
Attach new images through the upload service. Owner catalogue editing retains
its existing workflow.

Upload multipart fields are exactly one `file` and an optional `options` JSON
string. The `Idempotency-Key` header must be a UUID generated before sending.
Static JPEG, PNG and WebP files are accepted up to 5 MiB and 25 million pixels.
The decoded format determines the stored extension and MIME type. Filename and
claimed MIME type do not determine the format. Bytes are preserved exactly;
animated, corrupt, unsupported and oversized files are rejected. This service
does not download URLs. `source_reference` is optional metadata only.

```text
POST /api/items/42/covers/upload
Authorization: Bearer <client credential>
Idempotency-Key: <new UUID>
Content-Type: multipart/form-data; boundary=...

file: <binary image>
options: {"source_reference":"https://example.test/product"}
```

A new upload returns HTTP 201 and a receipt with `request_id`, `item_id`,
`asset_id`, catalogue-relative `path`, item-scoped `content_url`, `sha256`,
`mime_type`, `size_bytes`, `width` and `height`. Repeating the same request returns
the same attachment with HTTP 200 and `replayed: true`. Reusing the key with a
different item, image or options returns HTTP 409. Save both the UUID and the
exact options/bytes until the result has been reconciled.

After a lost response, request the caller's own operation receipt. HTTP 404 means
no operation is visible to that caller; retry the identical upload. A completed
receipt does not reapply any subsequent item edits. HTTP 410 means its item or
attachment was removed; inspect the current item before starting a new operation.
Deletion followed by integer item-ID reuse cannot recover an old attachment.

## Existing covers and deliberate primary changes

Servers with `cover_actions: 1` return an opaque `item_instance` in item
records and cover lists. Keep it with the original item and check it against
every cover list, including the first one fetched after creation. If they
differ, stop and reopen the item. SQLite can reuse a deleted item's numeric ID.

The opaque list `revision` binds both that instance and the stored cover list.
Supply `expected_revision` for append uploads as well as replacements to reject
a delayed first delivery after deletion or a concurrent edit. Legacy append
uploads without this option still target the item currently at that ID.
After a server upgrade, refresh any list fetched using an earlier revision format.

An upload appends by default, preserving the existing primary image, order,
relative paths and dictionary metadata. An empty list naturally gets a primary
image. Identical bytes already managed on that item can reuse the attachment.
Existing legacy string and dictionary-path entries remain readable. An unknown
legacy structure is rejected without replacing the stored value.

To promote an uploaded image to primary, first read `GET /api/items/{id}/covers`
and save its `revision`, then send these options:

```json
{"replace_primary":true,"expected_revision":"<revision from the cover list>"}
```

A changed cover state returns HTTP 409. Promotion retains the previous image as
another cover; it does not overwrite its file. A successful replay never moves a
cover again, even if another editor has since changed the list.

## Selecting or unlinking an existing cover

Read the current list and keep the revision, zero-based position and exact
`id` of the selected entry together. A path may occur more than once, with
different metadata but the same ID. Ask the user to confirm the selected
occurrence before unlinking it. Send exactly these three JSON fields, using
a fresh UUID per action.

```text
POST /api/items/42/covers/primary
Authorization: Bearer <client credential>
Idempotency-Key: <new UUID>
Content-Type: application/json

{"expected_revision":"<list revision>","position":1,"cover_id":"<covers[1].id>"}
```

`primary` moves the entire selected entry to the front. `unlink` accepts the
same request format at `/api/items/42/covers/unlink` and removes just that entry.
The first remaining entry becomes primary. Both actions preserve the relative
order and metadata of all other entries. Neither action deletes files. When
the final reference to a managed image disappears, the upload receipt and
content URL return HTTP 410.

Both actions return HTTP 200 with `item_id`, `request_id`, `action`, the resulting
`revision` and `replayed`. After a lost response, repeat the same POST with the
original UUID and selection. A replay returns the stored result with
`replayed: true`, even after subsequent list edits. Refresh the list for its
current state. The GET operation receipt endpoint is for uploads only.

A stale revision, a mismatched selection or reuse of a UUID by the same caller
for a different cover operation returns HTTP 409. Refresh the list and review
the selection before issuing a new request. An action receipt cannot be used
for another item that reuses a deleted item's numeric ID.

## Storage, recovery and backups

Managed images use immutable generated relative paths under `covers/`. Asset
metadata and durable operation receipts are stored in additive database tables.
Existing records receive a stable instance once during database initialization.
An insert trigger assigns each new item its own instance, independent of title,
media type, tracking links and cover paths. Reading covers never allocates one.
The service rechecks the actual item type within its write transaction. Reads
check that an image is still linked to that item and that the file's bytes match
the recorded digest. Responses never expose filesystem paths or other clients'
receipts.

SQLite and filesystem writes are separate operations. The image is written and
flushed before the database link is committed. A handled failure removes only
the newly created unreferenced file. A process kill in that interval may leave
an unreferenced generated file; it cannot create a completed receipt without
the committed attachment. Reconcile the operation receipt before retrying. Do
not delete files merely because an interrupted request is suspected: compare
the complete database references and retain a backup before maintenance.

Portable catalogue backups already include the full database and media tree,
including assets and receipts. Restore them together. A database-only restore
does not restore image bytes. Verify a portable backup and compare content
hashes after restoration.

## Validation

The automated suite uses generated images and disposable databases. It covers
byte preservation, existing metadata, permission separation, malformed requests,
retries, concurrent requests, stale revisions, deleted targets and backup restore.
`tests/scoped_covers_tcp.py` exercises the compiled service over a real local TCP
endpoint with generated fixture credentials. It accepts no default catalogue.

Public-URL import is separate from these item-scoped operations.
