# Game library API

Servers advertising `game_library: 1` in `GET /api/server-info` support multiple
ownerships per game/edition, linked DLC and durable external source identities.
OpenAPI describes the new request/response models. The existing independent
`game` permissions (`read`, `create`, `update`, `delete`) apply.

The [shared game interface](game-library-ui.md) displays and edits these records
in the browser and native clients. `game_library_ui: 1` adds the bulk
`GET /api/game-library/summary` read for cards and paired store/platform filters.

## Atomic creation and exact lookup

Use the normal `POST /api/items` endpoint:

```json
{
  "media_type": "game",
  "title": "Example Expedition",
  "edition": "Standard",
  "source_identity": {"namespace": "example:games", "key": "record-001"},
  "game": {"is_dlc": false, "base_game_id": null},
  "ownerships": [
    {
      "key": "record-001:steam:pc",
      "store": "Steam",
      "platform": "PC",
      "external_id": "example-product-001",
      "url": "https://example.test/products/001",
      "acquired_on": "2025-01-02",
      "price": null,
      "acquisition_status": null,
      "source_reference": "example-source:record-001",
      "source_payload": {"original_status": "x"}
    },
    {"key": "record-001:gog:pc", "store": "GOG", "platform": "PC"}
  ]
}
```

The response is the normal `MediaItem`, including `id`; read structured state
through the endpoints below. Extension fields require `media_type=game`.
Without `source_identity`, repeated item POSTs keep creating separate items.

The exact, case-sensitive `(namespace, key)` pair is unique within the catalog.
Choose immutable source-record keys; titles and mutable row positions usually
make poor keys. Namespaces use lowercase letters, digits, `.`, `_`, `:` or `-`
(maximum 100 characters); source keys are nonblank, at most 512 characters,
without control characters. Titles never cause automatic merging, so different
editions with the same title remain distinct.

Identical create retries return the same ID after a lost response or restart.
Object property order is immaterial; array order is significant. The initial
payload fingerprint survives later edits. A changed initial payload with the
same identity returns `409`, without modifying the existing record. Recover
current state through:

```http
GET /api/items/by-source?namespace=example%3Agames&key=record-001
```

Lookup returns the current `MediaItem`, `404` for an unknown identity, or `410`
for a deleted item. It requires `read`. On item-create replay, a create-only
credential receives its original submitted fields and the stable ID, without
reading subsequent edits.

Several source records can intentionally map to one item. Attach another alias
with `PUT /api/items/{id}/source-identities`, body
`{"namespace":"example:games","key":"record-002"}`. It requires `update`,
returns only the submitted alias, and is idempotent on that item. `GET` on the
same path lists aliases. Assignment to another item returns `409`. Attached
aliases have no initial item-create receipt: POST creation through an alias
returns `409`; use exact lookup and ordinary edits to resume.

Deleting an item retains identity tombstones. Lookup and create replay return
`410`, including if SQLite later reuses the item's integer ID. Aliases cannot be
reassigned; deliberate recreation needs a new source key.

## Ownership records

| Method and path | Permission | Behavior |
| --- | --- | --- |
| `GET /api/items/{id}/ownerships` | read | List active ownerships, ordered by key. |
| `POST /api/items/{id}/ownerships` | create | Create, or replay the identical initial payload. |
| `PUT /api/items/{id}/ownerships/{key}` | update | Change supplied fields of an existing ownership. |
| `DELETE /api/items/{id}/ownerships/{key}` | delete | Delete and retain its key tombstone. |

The POST body uses the ownership shape above. Keys are stable, caller-chosen,
unique per item, at most 200 characters, using letters, digits, `.`, `_`, `:` or
`-`. Separate acquisitions may have the same store/platform. A store product's
`external_id` is independent of source-record identity.

PUT omits the immutable key. Omitted fields remain unchanged; `null` clears
nullable fields. For example `{"acquired_on":null,"price":"0 EUR"}` preserves
the store, platform, external ID and raw evidence. `source_payload` is a JSON
object: replace it explicitly, or clear with `{}`. Its serialized UTF-8 size is
limited to 64 KiB, and numbers must be finite. Mutation responses contain only
`{"key":"..."}`; use GET for readback.

Identical ownership POST retries preserve later edits; a changed initial
payload returns `409`. A deleted ownership key returns `410` on another POST
and cannot be reused within that item. Editing/deleting a missing or deleted
ownership returns `404`. Whole-item deletion detaches ownership tombstones so
new items cannot inherit records through reused integer IDs.

Fields other than `key` may be unknown. Missing values default to `null`; price,
status and date are never inferred from source codes. `price` and
`acquisition_status` are text to preserve currency/status conventions. Store
unmapped information in `source_payload` and its source reference. Ownership
URLs must be HTTP(S), without embedded credentials; these routes never fetch
them.

## DLC relationships

Create DLC as its own item with its own identity and ownerships. Set
`"game":{"is_dlc":true,"base_game_id":123}` in its create payload.
`GET /api/items/{id}/game` reads the relationship; `PUT` fully replaces it and
requires `update`. Explicit unresolved DLC is
`{"is_dlc":true,"base_game_id":null}`. Legacy unannotated games read as
`is_dlc=false` with no base; legacy `media_kind` remains independent.

A base must be an existing non-DLC game. Self-links, DLC chains and non-game
targets are rejected. A base with linked DLC cannot become DLC or be deleted;
unlink or delete the children first. Missing targets return `404`, conflicting
relationships `409`, and invalid request shapes `422`. Games with structured
state or identities cannot change media type. Rejected conversions preserve
metadata even when metadata clearing was requested.

## Compatibility and verification

Three additive tables hold the new state. Existing item, metadata, cover,
tracking and CLZ-origin records are not rewritten or automatically merged.
Flat acquisition fields remain independent, without automatic backfilling.
Creation and relationship checks are transactional. Existing-item mutations
check the actual item type within their write transaction. These routes grant
no additional import, administration or other-media permissions.

The existing catalog backup includes the added SQLite tables. Before deploying
to a populated catalog, create a verified database/media backup and rehearse
startup/readback on an isolated copy. Rollback restores that checkpoint and the
previous server image; older applications cannot manage the structured state.
These APIs do not perform an import or decide canonical source mappings.

Run the focused synthetic tests with:

```sh
PYTHONPATH=src python -m unittest discover -s tests -p 'test_game_library*.py'
```

For an actual TCP check, `python tests/game_library_tcp.py --help` describes the
disposable-fixture scenario. It requires an explicitly selected isolated server,
generated fixture credentials, synthetic book/comic baseline records, a fresh
namespace and `--allow-synthetic-writes`. It verifies structured readback,
ordinary CRUD, retry behavior, protected baseline/cover hashes and cleanup.

Reconcile source identities, canonical games/editions, ownerships and DLC
separately. Source-row count is not item count when several rows/stores map to
one game. Preserve the mapping independently of editable titles, then verify
exact lookup and structured readback before marking a record complete.
