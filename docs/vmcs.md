# VargaJoe Media Catalog Skin (VMCS)

Use [VMCS v2](vmcs-v2.md) for a composable shelf, interactive package preview
and display controls. The original template format below is still supported.

## VMCS v1

A `.vmcs` file is a portable ZIP package. A skin author chooses a shelf template,
orders card fields, groups the quick view, picks an independent item sheet
template and supplies a palette. Users can switch packages locally and customize
the quick view when the author allows it. One skin works across media types.

## Try a skin

1. Run `npm run build:skins`. The output in `.build/skin-packages/` contains
   Borostyán, Pulzár, Pulzár II, Fólió and portable copies of all four bundled skins.
2. Open **Beállítások → Megjelenés → Skin betöltése…** and choose
   `vmcs-amber.vmcs`. Review the author, version, ID, sample cards and any
   replacement warning. The sample uses fictional titles. The optional
   author-supplied image is illustrative.
3. Choose **Telepítés és használat** or cancel to keep the current skin.
   The shelf now uses a grid with a warm palette. The first quick view group
   shows impressions. **Részletek** opens a row-based sheet.
4. Change a field or group order in **Gyorsnézet**. Switch skins and return
   to check the saved choices. **Alapértékek visszaállítása** restores the
   selected skin's defaults.

## Responsibility and migration

The application owns the field vocabulary, media types, formatting, permissions,
actions, navigation, responsive behavior and accessible controls. The quick
view is read-only. The full sheet exposes the available metadata for the current
media type, even if a skin omits fields on the shelf. Editing requires a separate
action. Skin packages have no hook into saving, deletion or catalog APIs.

| Bundled skin and stable ID | Shelf | Default quick view | Sheet |
| --- | --- | --- | --- |
| Borítópolc `dense-v1` | `grid` | Publication, type, copy, notes, credits and links | `cover` |
| Lista `comfortable-v1` | `list` | Publisher, year, format, location, rating and notes | `rows` |
| Részletes `detailed-v1` | `expanded` | Borítópolc groups plus catalog dates | `columns` |
| Gyűjtemény `timeline-v1` | `collection` | Personal copy first, catalog dates, compact publication, notes and links | `cards` |

The four [descriptors](../static/skin-presets.js) use the same schema and
[compiler](../static/skin-format.js) as imported skins. Synchronous bundled
descriptors allow offline startup without downloading or decoding four ZIPs.
Existing IDs preserve saved selections and per-skin settings. Each original
shelf stylesheet remains a trusted template. The renderer uses `data-skin` for
package identity, `data-layout` for the shelf template and `data-sheet` for the
item sheet. An author can combine the grid and the row sheet, as Borostyán does.
Adding a new combination requires only a package. A new rendering primitive
requires an application change.

## Make a package

Copy [examples/amber](../examples/amber/) for a two-palette skin or
[examples/pulsar](../examples/pulsar/) for a fixed palette with a preview
and shelf background. Edit the files and give a fork its
own ID. Run `node scripts/build_skins.cjs path/to/source path/to/output`.
The builder includes recognized paths and validates the descriptors before
writing a stored ZIP. Alternatively ZIP the contents directly, with the
manifest at the archive root. Keep the names and case below.

| Path | Contents |
| --- | --- |
| `manifest.json` | Package identity, attribution and schema version |
| `theme.css` | Color tokens |
| `layouts/library.json` | Shelf template, card order and optional dimensions |
| `layouts/quickview.json` | Starting sections and customization policy |
| `layouts/details.json` | Item sheet template |
| `preview.png` | Optional static image for the import dialog |
| `assets/background.png` | Optional shelf background |

Use UTF-8 for all text. All JSON keys below are required unless labeled
optional. Unknown properties are rejected. Text must be nonempty and free
of control characters. Keep IDs stable across revisions.

### Manifest

```json
{
  "format": 1,
  "id": "vmcs-example",
  "name": "Example",
  "version": "1.0.0",
  "author": "Example Studio",
  "description": "A compact shelf with a two-column sheet."
}
```

`format` is the integer schema version. The package version has three
dot-separated numeric parts, up to 32 characters in total. Community IDs
match `^vmcs-[a-z][a-z0-9-]{2,47}$`. Name, author and description limits are
56, 80 and 280 UTF-16 code units. Attribution is supplied by the author.
The application does not authenticate publishers.

### Shelf and item sheet

```json
{
  "template": "grid",
  "card": ["title", "creator", "year", "badge", "game"],
  "minCardWidth": 198,
  "gap": 18,
  "radius": 16
}
```

Choose a shelf template from the migration table. The ordered card list must
include `title`. Optional entries are `badge`, `game`, `subtitle`, `creator`,
`year` and `extra`. Use each at most once. Optional integer dimensions are in
pixels. The ranges are 132–640 for minimum card width, 4–32 for gap and 0–32
for radius. Omit a dimension to use the template default.

The entire item sheet descriptor can be `{"template":"columns"}`. Choose
`cover`, `rows`, `columns` or `cards`. The application determines tabs and fields.

### Quick view

```json
{
  "customizable": true,
  "sections": [
    {"id": "impressions", "title": "Impressions", "fields": ["rating", "notes"]},
    "type",
    "characters",
    "links"
  ]
}
```

Use up to 32 ordered sections. The strings `type`, `characters` and `links`
insert application-rendered groups. Each custom group needs a unique ID
matching `^[a-z][a-z0-9_]*$` (up to 48 characters), a title of up to 56
characters and at least one field. Use each field and special group at most
once. The [field registry](../static/skin-format.js) defines these groups.

| Default group ID | Fields |
| --- | --- |
| `publisher` | publisher, publication_year, isbn, genre, language, country, format, pages, collection_status, location, quantity |
| `series` | series, issue_no, edition, printed_by, width, height, width_mm, height_mm, thickness_mm, weight_g, original_title, original_subtitle, original_publisher, original_publish_date, original_country, original_language, extras |
| `owner` | owner, acquisition_date, acquisition_source, condition, signed_by, acquisition_price, current_value, read_it, reading_dates, tags, subjects, rare |
| `rating` | rating, plot, notes |
| `date_added` | date_added, last_modified |

With customization enabled, the declared sections set initial visibility and
order. The editor adds unclaimed fields to their matching group ID or creates
the missing group. Lista moves rating and notes into `publisher`, so that
group offers 13 choices. Részletes keeps them separate and offers 11 there.
Both have the same field vocabulary. The editor shows synthetic examples for
every selection. Real items omit empty values.

Saved field choices and group order take precedence over defaults. Unknown
IDs are ignored. New groups follow existing groups. Setting `customizable`
to `false` applies only the declared sections and hides the editor.

### Palette

Start from [theme.css](../examples/amber/theme.css). Supply a complete
`:root` block and optionally a complete `[data-theme="dark"]` block. Use
six-digit hexadecimal colors for each `--catalog-` token with the suffixes
`bg`, `surface`, `text`, `muted`, `soft`, `primary`, `on-primary` and `border`.
Omitting the dark block gives a fixed palette. Check text contrast and focus
states at narrow and wide sizes. The parser accepts only these declarations.
Application code builds styles from validated values. Scripts, arbitrary CSS,
external resources and HTML templates are unsupported.

## Storage, updates and failure handling

- [Import](../static/skin-archive.js) reads ZIPs in memory, checks allowed
  paths, unique names, lengths and CRCs, and accepts stored or deflated
  entries. Deflate requires browser support for raw decompression. Directory
  entries for `assets/` and `layouts/` are optional. The archive and total
  decoded data each have a 2 MiB limit. Each text file is limited to 64 KiB.
  Each static PNG is limited to 1 MiB and 2048 pixels per side. The client
  decodes both images before offering installation.
- An ID match requires explicit replacement, even for an older version.
  Cancellation and failed validation do not change the active skin. The
  [library](../static/skin-library.js) saves before activation. Removal
  requires confirmation, clears the package and its overrides, and selects
  Borítópolc. Bundled IDs cannot be replaced or removed.
- Exports include package defaults. Personal choices, catalog records and
  credentials stay on the device. A bundled export gets a `vmcs-copy-` ID so
  it can coexist with the original. Imported packages retain their bytes.
- Browsers store packages in `catalog.vmcs.v1`, the selected ID in
  `libraryLayout` and overrides in `catalog.quickView.v1.<id>` per origin.
  Android uses WebView storage plus native display preferences. Windows uses
  the profile's `skin-library.json` for packages and overrides across local
  port changes. Both native clients persist the selection and offer native
  export dialogs. Keep a portable copy before clearing local app data.
- The library allows 24 installed skins and up to 4 MiB of serialized ASCII
  data including Base64 overhead, subject to available storage. A failed
  write leaves the previous package intact. A damaged library opens read-only.
  Invalid packages are skipped on startup and put the library into read-only mode. A missing selection falls back
  to Borítópolc.

## Verification and evolution

Run `npm run test:client` for schema, archive, rendering and preference tests.
With a configured Python fixture and Chromium, run `node tests/vmcs.e2e.cjs`
for a round trip through the UI and `node tests/skins.e2e.cjs` for the four
bundled views. Set `MEDIA_CATALOG_TEST_PYTHON` and `CHROME_PATH` when needed.
Exercise the native file chooser on each target before release.

Keep v1 packages readable as templates evolve. New incompatible capabilities
need a new format version and an explicit compatibility path. A community
gallery, publisher verification, automatic updates and executable plugins
are outside v1.
