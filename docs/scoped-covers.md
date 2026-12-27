# Scoped cover API

The same cover service works for every supported media type. Browser, Windows
and Android servers expose the common Python API. `GET /api/server-info`
advertises `scoped_covers: 1` when this service is available.

## Operations and permissions

| Method and route | Required permission on the current item type |
| --- | --- |
| `POST /api/items/{id}/covers/upload` | `update` |
| `GET /api/items/{id}/covers` | `read` |
| `GET /api/items/{id}/covers/{cover_id}/content` | `read` |
| `GET /api/items/{id}/cover-operations/{request_id}` | `update`, own operation only |

`create` does not permit changing an existing item's cover. A restricted client
reads image bytes through the item-scoped content URL returned by this service.
It does not need general access to the media directory. Existing owner upload
and remote-search operations retain their separate permission boundary.

Scoped core item creation starts without image references. Core item updates
may reorder or remove references already on that item; attach new images through
the upload service. Owner catalogue editing retains its existing workflow.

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

## Storage, recovery and backups

Managed images use immutable generated relative paths under `covers/`. Asset
metadata and durable operation receipts are stored in additive database tables.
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

Shared browser and native cover controls and public-URL import are separate
follow-up increments.
