# Game ownership and DLC interface

The catalog cards and item details show structured store/platform ownerships
and DLC relationships. The same interface is bundled in the browser, Windows
and Android clients, for server catalogs and native local catalogs.

## Browse and filter

Game cards show their store/platform pairs and a DLC badge. Open **Szűrők** and
use **Bolt**, **Platform** and **Játék / DLC**. The store/platform combination
must match one ownership row: a Steam/PC ownership and GOG/XBOX360 ownership do
not match Steam/XBOX360. DLC filters distinguish all DLC, linked DLC and DLC
whose base has not been identified. Filters combine with the normal title
search, media type and collection status; **Szűrők törlése** clears them.

These filters appear for all-media and game views. Changing to books or another
media type leaves that media view independent of the game filters. Search also
includes the structured store/platform labels and linked base title. A legacy
game without structured ownerships remains visible in unfiltered game views.

## Edit ownerships

Open a game and find **Játékkönyvtár**, then **Bolti és platformos birtoklás**.
Use **Új birtoklás**, **Szerkesztés** or **Birtoklás törlése**. Each record can
have its own store, platform, external product ID, URL, acquisition date, price,
status and source reference. Deleting a record leaves the game and its other
ownerships intact. Several acquisitions may intentionally use the same store.

Unknown values display as **Ismeretlen**. Empty source strings are distinct
from unknown values. Existing fields change only when edited, so saving a price
does not rewrite an unknown date or an original empty status. Prices and status
codes remain text; the interface does not infer a paid purchase from a code.
Imported raw source evidence and external identities are preserved, and are not
included in ownership edits. Legacy general acquisition/platform fields remain
independent; the interface does not copy values between the two representations.

Every save is followed by a fresh read. During an uncertain result, the panel
retains the request and its stable key in the current client session. Use
**Újraellenőrzés** to reconcile before retrying; a committed request is not
created again. A request that never reached the server can be retried with the
same key and payload. The panel blocks parallel mutations and warns before
leaving an unfinished editor. Catalog changes discard the old catalog's view
and never send its draft to a different catalog.

## Link DLC

The **DLC** checkbox marks the current item as DLC. Search for its base game,
choose the exact result (edition and item ID distinguish identical titles), and
save the DLC data. The interface does not choose a base by title automatically.
An unresolved DLC can remain marked with no base. **Kapcsolat törlése** removes
the link while retaining the DLC item. Base items show links to their DLC.

The API rejects self-links, DLC chains and deleting a base with linked DLC.
Validation and permission failures remain visible in the editor with the draft
retained. A separate ownership draft survives saving the DLC form and vice versa.

## Compatibility and checks

The shared Python backend supplies the same behavior for the web server and
both native local runtimes. `game_library: 1` advertises the structured detail
API; `game_library_ui: 1` advertises `GET /api/game-library/summary`. The summary
returns only card/filter fields in a fixed number of SQL queries, without raw
source evidence or per-card network calls. An older remote server gets an
explicit update notice; a summary failure gets a retry state, not invented empty
ownership data. The normal game read/create/update/delete permissions apply to
the controls and all API mutations.

```sh
npm run test:client
npm run build:client:windows
npm run build:client:android
npm run test:game-library
PYTHONPATH=src python -m unittest discover -s tests -p 'test_game_library*.py'
```

The browser acceptance suite uses disposable synthetic catalogs and copied
native assets with a remote-selection shell fixture. It does not substitute for
physical Android device acceptance. The Windows native acceptance script uses a
fresh private profile and generated local catalog with the actual packaged
WebView2 and bundled Python runtime. See [Game library API](game-library-api.md)
for the underlying contracts and backup guidance.
