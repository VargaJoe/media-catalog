# VMCS v2 author guide

A format 2 package composes a shelf card from application components. The same
renderer draws the six fictional samples in Settings and real catalog cards.
The [original template format](vmcs.md) remains available alongside it.

## Try both examples

1. Run `npm run build:skins`. In **Beállítások → Megjelenés → Skin betöltése…**
   choose `.build/skin-packages/vmcs-pulsar-next.vmcs`. Compare the narrow and
   wide samples. Select a card for quick view and a short details sample.
   **Kevés adat** shows how cards behave when metadata is missing.
2. Adjust the card fill, cover width and score. **Mégse** discards the import.
   **Telepítés és használat** installs the package with the chosen controls.
   On an installed skin choose **Megjelenés mentése** to keep changes.
   **Alapértékek** resets the draft. Quick view has its own reset and autosave.
3. Try `vmcs-folio.vmcs`. The cover moves above the title. The only display
   slider controls cover width. Quick view starts with the physical copy.
   Choose the previous skin in the selector to return to its saved settings.
4. Select a real item. **Részletek** opens the complete read-only tabbed sheet.
   Editing requires a separate action. The package cannot control navigation,
   permissions, queries or writes.

## Build a package

Copy [Pulzár II](../examples/pulsar-next/) or [Fólió](../examples/folio/).
Give the fork a distinct `vmcs-` ID. Run
`node scripts/build_skins.cjs path/to/source path/to/output`. Keep the v1 ZIP
and palette rules. Add `appearance.json`. Use the integer `format: 2` and
list each capability exactly once in `requires` or `optional`.

| Capability | When to declare it |
| --- | --- |
| `card.flow/1`, `quick.sections/1` | Always required |
| `background.shelf/1` | Exactly when the background and its packaged PNG are present |
| `summary.byType/1` | For a type-specific slot. Prefer optional with a common fallback for older and offline catalogs |
| `sheet.style/1` | When details include visual modifiers |

Unknown requirements block installation. Unknown optional declarations are
reported. Unknown data keys are rejected. The compiler accepts only parsed
tokens, bounded values, recognized field IDs and local PNGs. The
[design tables](plans/vmcs-v2.md#appearance-and-layout-rules) give the numeric
ranges. [Compiler tests](../tests/skin_v2.test.cjs) illustrate rejected inputs.

### Compose a card

Start with the [poster layout](../examples/folio/layouts/library.json) or the
[side-by-side layout](../examples/pulsar-next/layouts/library.json). The root
is one operation. Use at most 24 nodes, four levels and eight children per
container. Include one unconditional title. Each scalar and control slot can
appear only once, including a fallback.

- `row` and `stack` hold ordered children. A row can include
  `"separator": "dot"`. A cover in a row shares space with the text.
- `cover` declares width, fit and radius. Set `control` for custom minimum,
  maximum and step. If omitted, the slider spans 64–240 in steps of one.
  The selected width is a ceiling. Narrow cards can use smaller covers.
- `badge` displays the media type. `marker` displays ownership.
- `field` takes a scalar from the [field registry](../static/skin-format.js).
  Use `style` for role and `lines` for clamping. Missing values are omitted.
  Keep `score` for rating and `title` for title.
- `byType` selects a fact from the [six supported mappings](plans/vmcs-v2.md#field-availability-and-request-budget).
  The list already supplies pages and issue number. The other four types use
  a single read-only batch for up to 100 relevant page items if the list
  advertises `summary.byType/1`. A missing value or unavailable batch falls
  back to the common field or an empty slot. The next list load refreshes
  the in-memory cache.

The grid uses the available list width. The host limits columns to preserve
280 px cards where possible. The shared catalog shell uses a full-screen
quick view up to 960 px. Above this size it reserves up to 36% or 450 px
for the panel. Reduced transparency makes cards opaque and keeps the shelf
artwork. Forced colors also suppress the artwork. Unsafe contrast falls back
to opaque fills or readable colors.

### Personalization and storage

Expose only the controls listed in `appearance.customizable`. Available keys
are `card.opacity`, `cover.width` and `rating.visible`. The last two require
the corresponding card nodes. Settings use fictional data. The details
sample illustrates a subset of fields. To check all tabs use a catalog item.

Use unique, stable section IDs in `layouts/quickview.json`. Custom section
styles are `facts`, `rows` and `prose`. The header can order media type,
title and creator. Keep title. Use `layouts/details.json` to choose a v1
sheet template, hero cover width, tab treatment and field dividers.

The combined library limit is 24 imported skins and 4 MiB serialized data.
Format 2 packages, overrides and selection share one profile snapshot.
Web and Android use `catalog.vmcs.v2` in browser or WebView storage. Windows
uses `skin-library-v2.json`. The v1 selection remains available to older
clients. Never reuse IDs across format majors. Replacement keeps compatible
settings and requires confirmation. Export returns the original package.

## Verify

Run `npm run test:client`, `npm run test:vmcs`, `npm run test:skins` and
`npm run test:item-details`. Use a disposable fixture with
`MEDIA_CATALOG_TEST_PYTHON` and `CHROME_PATH` as needed. Leave
`VMCS_PREVIEW_PASSWORD` unset for the combined run. Set `VMCS_EVIDENCE` to
a local output folder for browser screenshots. After a Windows preview build,
point `MEDIA_CATALOG_WINDOWS_EXE` to its executable and run
`node tests/windows_game_library.e2e.cjs` to check profile persistence.
