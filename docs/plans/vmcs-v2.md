# VMCS v2 • Composable shelf cards and a faithful preview

**Design record · 2026-12-30.** See the [v2 author guide](../vmcs-v2.md)
for implemented behavior, differences from this plan and test commands.
[VMCS v1](../vmcs.md) remains supported. The [Pulzár II design fixture](pulsar-v2.design.json) maps proposed
archive paths to JSON objects. It illustrates the format and cannot be imported.
For a future build, split its five entries into files, reuse the
[Pulzár palette](../../examples/pulsar/theme.css) and background, and generate
a fresh optional preview image. Keep the `.vmcs` extension.

## What Pulzár taught us

[Pulzár](../../examples/pulsar/) used only v1 features. It combined the
`expanded` shelf, 336 px minimum card width, the maximum 32 px gap, a 24 px
radius, a fixed palette, a PNG background, custom quick groups and the
`columns` sheet. The following measurements come from the six-item local
fixture on the v1 branch merged in PR #10. Widths are CSS pixels.

| View | Window | Columns | Card | Cover | Gaps in grid |
| --- | ---: | ---: | ---: | ---: | ---: |
| Shelf | 1440 | 3 | 451 | 120 | 10% |
| Shelf | 1280 | 3 | 397 | 120 | 10% |
| Shelf | 1024 | 2 | 477 | 120 | 10% |
| Shelf | 768 | 2 | 349 | 120 | 11% |
| Shelf | 390 | 1 | 351 | 80 | 9% |
| Shelf | 320 | 1 | 281 | 80 | 9% |
| Quick view open | 1440 | 2 | 385 | 120 | 11% |
| Quick view open | 1024 | 1 | 555 | 120 | 9% |

The final column measures grid area outside card rectangles. It excludes
rounded corners and says nothing about image brightness. No measured view
overflowed horizontally. Preserve that property.

| Observed constraint | v2 decision | Demonstration in Pulzár II |
| --- | --- | --- |
| Increasing gaps spent space with little room for artwork | Paint the shelf behind its heading and grid. Adjust the card fill separately from text | 38% background shade, 90% surface opacity, 24 px normal gap |
| The template chose cover size, placement and title hierarchy | Compose rows and stacks using typed elements and local font roles | Cover at left, 128 px regular, 94 px compact, independent title |
| `extra` bundled metadata. The score had no individual card slot | Address scalar fields separately and allow one type-specific choice | Year and genre, a useful fact, then a score |
| The open panel changes width at the same window size | Size the grid against the available list pane and each card against its own box | At 1440 px, three columns become two |
| Import samples could suggest a different layout | Render synthetic items through the same component and constraints as the shelf | Six media types, narrow and wide, with and without the panel |
| Custom quick groups already worked | Keep their IDs and meaning. Add compact presentation options | Ma estére, Röviden, Hol találom?, type data, links |

**First product test.** A second author must be able to move the cover above
the title, remove the score, change the palette and lead with location in
quick view by editing the package only. No branch in application code may
test for a particular community ID. A generic component that only reproduces
Pulzár would fail this test.

## Who decides what appears

| Decision | Skin author | Reader | Polc |
| --- | --- | --- | --- |
| Shelf | Composition, dimensions, breakpoints, visual roles | Adjust exposed controls, switch or reset | Constrain width, render text, select items, manage scrolling |
| Quick view | Header, groups, initial order and style, customization policy | Choose fields and reorder groups when enabled | Filter and format available values, supply Details and close |
| Full sheet | Template, divider, tab and hero treatment | Browse all applicable tabs, explicitly enter edit mode if allowed | Own every field, type switch, validation, permissions, save and delete |
| Data and navigation | Reference known display keys | Use existing sort, search and filters | Own fetching, caching, actions, focus and accessibility |

Keep the field vocabulary shared. Different counts are expected when groups
differ. Lista can still offer 13 fields in its basic group while Részletes
offers 11 because the former also groups rating and notes there. Show
“selected / available in this group” and searchable field names. Moving a
field must never duplicate it or change what the full sheet exposes.

## Package contract

Keep the v1 ZIP rules and the same required paths. Add `appearance.json`
only for format 2. First validate the bounded directory and manifest, then
dispatch to a strict version-specific path and property allowlist. Reject
duplicate entries, invalid IDs, unknown properties, invalid colors, wrong
types, inconsistent references and malformed layouts before preview. Report
the file, JSON path, expected range and actual issue in the UI. Keep the
current active selection intact. Apply the same validator in the builder,
browser import and startup restore.

- `manifest.json` retains v1 attribution and version rules. Integer `format`
  identifies the grammar. The three-part package version identifies the
  author's revision. `requires` and `optional` are disjoint lists of unique
  versioned capabilities. The fixture uses all five proposed capabilities.
  Require `card.flow/1` and `quick.sections/1`. Require
  `background.shelf/1` when the declared shelf background is essential.
  A missing requirement blocks installation with a named reason.
- `summary.byType/1` degrades to a declared common field. `sheet.style/1`
  degrades to the declared v1 sheet template. A background marked optional
  degrades to the palette background. List omissions in preview. An
  optional feature must have a defined fallback in the grammar. An unknown
  declaration with no accompanying data can be ignored if optional.
  Unknown keys and malformed optional data still fail validation.
- `theme.css` remains eight hex color tokens per block, parsed as data.
  `appearance.palette` is `fixed` for one complete block or `system` for
  two. Use v1 theme selection with two blocks. Permit only static packaged
  `assets/background.png` and an illustrative `preview.png`. No URLs,
  downloadable fonts, arbitrary styles, expressions, HTML or script.
- Keep the 2 MiB archive and decoded total limits, 64 KiB per text file,
  1 MiB per PNG and 2048 px per side. Keep 24 installed packages and 4 MiB
  serialized library data across formats combined. Show the resulting
  storage cost before replacing a skin.

### Appearance and layout rules

All dimensions below are integer CSS pixels unless marked otherwise. Reject
out-of-range author input. Clamp valid preferences to the current available
space at render time without saving those temporary limits.

| Region | Proposed rules |
| --- | --- |
| Background | Optional. Scope `shelf` or `grid`, fit `cover` or `contain`, anchor `center`, `top` or `bottom`. Shade 0–90% using the palette background. Keep navigation, dialogs and quick view independently opaque. |
| Card | Fill role `surface` or `soft`, border role `border` or `primary`, opacity 88–100%, radius 0–32, padding 8–24. Apply opacity to fill only. |
| Typography | Local families `sans`, `serif`, `mono`. Sizes 16–32 for title, 14–20 for body, 12–16 for eyebrow. Weights 400, 500, 600, 700. Respect text scaling. |
| Grid | Gap 8–40. One to six ascending thresholds starting at 0 with one column. Counts 1–6, increasing. Evaluate inclusive lower bounds against the list content box after panel, insets and scrollbar. |
| Compact | Optional card threshold 280–480 measured at outer card width, strict less-than. Compact cover 64–120 and title 16–24. Cannot increase the normal sizes. |

Pulzár II requests 1 / 2 / 3 / 4 columns at list widths 0 / 720 / 1120 /
1560. Cap the requested count at the number of 280 px cards that actually
fit including gaps, with one column as the floor. Use at most 16 px gap
below 900 px of list content width. Below 900 px show quick view as a
single pane with a return action. Otherwise reserve up to 36% (maximum
450 px) plus a 24 px gutter before computing columns. Keep the selected
item and scroll anchor through resize and closure.

### Card grammar in layouts/library.json

One `card.layout` root and optional `card.compact`. Each node contains exactly
one operation plus the modifiers allowed for that operation. Limit each
card to 24 nodes including containers, four levels including the root and
eight children per container. Reject empty containers, duplicate scalar
slots, unknown field IDs and repeated title, cover, marker or badge.

| Operation | Meaning |
| --- | --- |
| `row` | Ordered wrapping children. Optional `separator: "dot"` between nonempty text children only. A cover beside a stack occupies its own column. |
| `stack` | Ordered vertical children. Omit empty rows and their spacing. A cover first gives a poster layout. |
| `cover` | Optional. Width 64–240, fit `contain` or `cover`, radius 0–24. Use a reserved box and host placeholder for missing artwork. |
| `field` | Exactly one unconditional `title`. Also allow `subtitle`, `creator`, `publication_year`, `genre`, `format`, `rating`, `publisher`, `location`. Optional lines 1–3. |
| `badge` and `marker` | Host-formatted `mediaType` and `owned` respectively. The marker uses the catalog's ownership semantics and accessible labels. It cannot toggle state. |
| `byType` | At most one map. Each key chooses a supported fact for that type. Optional `fallback` names a permitted common scalar other than title. |

Use `title`, `muted`, `accent`, `body` or `score` on fields where applicable.
Reserve `score` for rating and `title` for title. A type choice may use body,
muted or accent. The host supplies localized labels, units, separators and
score scale. Prefer the actual title in the accessible name, including when
clamped. A card has one selection target. No nested actions.

In a side-by-side row cap the cover at 44% of available inner width, 38%
in compact mode. Apply the compact width as an additional ceiling. Reserve
enough space for the text. If even a 64 px cover and 144 px text plus gap
cannot fit, stack vertically. Keep the entire value available in Details.

A second, poster-first package can use this complete `card.layout` value
under the same grammar. Remove the unused score control and type capability
from its descriptors. Set the first quick section to the access group.

```json
{
  "stack": [
    {"cover": {"width": 208, "fit": "contain", "radius": 4}},
    {"field": "title", "style": "title", "lines": 2},
    {"row": [{"field": "location"}, {"field": "format"}], "separator": "dot"}
  ]
}
```

## Field availability and request budget

In [app.js](../../static/app.js), `loadBooks` obtains the list and related
creator data. `viewBook` obtains `/api/items/{id}/metadata` for a selected
item. Keep this separation. Define a shared field registry giving each key
its allowed regions, valid media types, source, formatter and synthetic
value. Resolve a card against a small view model. Never pass a database
object or evaluate a package-supplied property path.

| Type | Proposed key | Source and example | Without extra data |
| --- | --- | --- | --- |
| Book | `pages` | List, 312 oldal | Use list |
| Comic | `issue_no` | List, 1. szám | Use list, preserve nonnumeric issues |
| Film | `runtime` | Film metadata in minutes, 118 perc | Format |
| Music | `track_count` | Album metadata, 3 szám | Format |
| Game | `platform` | Game metadata, PC | Format. An ownership platform can differ |
| Board game | `players` | Derived from `min_players` and `max_players`, 2–5 játékos | Format |

Display a single player count when equal, a localized bound when only one
is known and no range for inconsistent bounds. Preserve meaningful zero
and false values. Treat null, blank strings and empty collections as absent.
A missing or unsupported fact falls back to the declared common field if
it is independently permitted. Suppress denied values and empty groups.
If a title is absent, use the application's localized untitled label.
Never show synthetic values in the real shelf.

1. **List-only milestone.** Use the [existing list](../../src/api/main.py)
   and [MediaItem](../../src/domain/models.py). No additional requests.
   Resolve pages and issue number locally. Show the real fallback for the
   other four types in the runtime and its capability-aware import preview.
2. **Optional typed summaries.** Introduce a host capability for a read-only
   batch projection. Proposed transport is `GET /api/item-summaries?ids=7,12`
   for up to 100 unique visible IDs. Return only applicable, allowed scalar
   facts, for example
   `[{"id":7,"media_type":"movie","runtime":118},{"id":12,"media_type":"board_game","min_players":2,"max_players":5}]`.
   Keep the response schema fixed. Use existing authorization and set-based
   reads bounded by distinct types. No free-form field or query parameters
   from the package. Omit inaccessible items. Verify client/server capability
   at session setup or use list-only mode on older or offline clients.
3. **Request budget.** One batch per new visible set of up to 100 relevant
   uncached IDs. Coalesce scroll changes, skip types resolved locally,
   reuse in-flight work and drop obsolete responses by catalog, profile,
   request generation, item ID and type. Clear or invalidate on change of
   identity, catalog, permissions, refresh, edit or media type. Keep summaries
   in memory only. Do not retry on a timer. Network failure leaves a usable
   shelf. No full metadata requests until selection. Preserve sort, filters,
   page boundaries and scroll position when values arrive.

## Quick view and full sheet

Keep the v1 section grammar, field uniqueness and reserved groups `type`,
`characters` and `links`. An optional header has a 64–144 px cover and an
ordered unique subset of `mediaType`, `title`, `creator` with title required.
Custom sections gain `facts` for short chips, `rows` for label/value pairs
and `prose` for paragraphs. Default to rows. Long text in a chip must wrap
or use a row. Host-rendered type, character and link lists retain their
semantics. No custom link handlers. Show only groups with usable data.

For Pulzár II the first question is “what shall I choose tonight?”.
Genre, score, tags and language lead. Plot and notes follow. Location,
format and acquisition source help find the copy. A user who hides the
score on cards can still see it in this first group. A user who removes
it from that group still finds it in Details.

Selection always opens a read-only quick view, even with no optional values.
Keep a discreet **Részletek** action and a return control. No Edit or Delete
in the quick view. The full sheet retains the v1 template enumeration.
Optional `heroCoverWidth` 80–200, `fieldStyle` (`plain` or `ruled`) and
`tabs` (`pills` or `underline`) affect presentation only. Show media type
once. Keep common and type-specific tabs complete. A separate permitted
edit action opens the existing editor. The existing editor owns transitions,
unsaved changes and all writes. On save, recompute the affected card,
quick view and tab set together. On cancel restore the prior selection.

Wrap long titles, links, facts and tab labels. Stack columns before overflow.
Use one vertical content scroller per pane and maintain visible keyboard
focus, Escape and focus return. Target 44 × 44 px controls, 4.5:1 normal
text and 3:1 large text and focus indicators. Check the fill composited
over both extreme backdrops. Use opaque fills or a safe host palette when
needed. Give text above the image a protected backing. Honor forced colors,
zoom and reduced transparency without changing the saved package.

## Settings and import journey

1. **Choose** a local file in Beállítások → Megjelenés. Validate before
   activation. Show author-supplied name and attribution, format, package
   version, storage impact, replacements and optional fallbacks.
2. **Try** six fictional items. Reuse the production renderer, styles and
   measurement logic in an isolated subtree. Switch width, media type,
   populated/sparse data and quick view. Offer a sheet sample. Label any
   author image as illustration. Provide sample values for every selectable
   field including publication details. Never apply preview styles globally.
3. **Personalize** only author-enabled controls. For Pulzár II offer
   `card.opacity` (88–100%, default 90), `cover.width` (88–160 px, default
   128, step 4) and `rating.visible` (default true). The author may constrain the
   general cover range of 64–240 using an optional `cover.control` object
   with integer `min`, `max` and `step` (1–16). Require the default and
   both endpoints to be reachable. Use step 1 if no object is supplied.
   Display the effective compact size when constrained. Only offer controls
   that have a matching component. Give quick view its own v1 customization
   switch and editor. Keep a draft until Apply. Cancel discards it.
4. **Apply** only after successful storage. The active renderer consumes
   the same compiled structure as the preview. Provide separate resets for
   display and quick view, plus a return to the previous skin. Reset affects
   only the active skin and profile.
5. **Replace** a matching ID only after confirmation, including downgrades.
   Show which choices survive. Match group order by stable section ID and
   field visibility by stable field ID. Keep valid choices, move fields
   with their new group, append new groups in author order and initialize
   new fields from defaults. Ignore removed or disabled options. On failure
   restore the previous package, choices and selection.

### Compatibility and persistence

- Dispatch v1 through its current template compiler. Leave the four built-in
  IDs, exports, Borostyán and Pulzár v1 intact. Keep existing preferences and
  start without network access. No automatic rewriting. Install `vmcs-pulsar-next`
  alongside `vmcs-pulsar`. A v1-only client must reject a format 2 import
  cleanly. The same ID across format majors requires a new ID for coexistence.
- Keep existing v1 keys and files readable by older clients. Store v2
  packages, selected ID and reader choices separately in a versioned profile
  snapshot (proposed web key `catalog.vmcs.v2`, Windows profile file
  `skin-library-v2.json`, Android equivalent WebView storage and native
  selection). Key choices by profile, format major and package ID. Retain the
  last valid v1 selection for downgrade. A v2 client explicitly selecting v1
  clears the v2 selection pointer. Use one authoritative active record per
  client and reconcile native mirrors at startup.
- Validate a candidate snapshot before replacing the previous one. Use an
  atomic write per store, keep the previous state until all writes succeed,
  and test interruption between stores. A damaged store must stay recoverable
  without being overwritten. A missing active skin opens a valid prior
  selection or Borítópolc. Removal clears only the selected package's data.
  Export the original package defaults and assets, excluding preferences,
  catalog entries, profile details and credentials.

## Delivery sequence and acceptance

| Stage | Work and code boundaries | Gate |
| --- | --- | --- |
| A · Contract | Extend [format](../../static/skin-format.js), [archive](../../static/skin-archive.js) and [builder](../../scripts/build_skins.cjs). Add format dispatch, parsed data and errors, plus a second poster-first fixture. | Both v2 fixtures compile. Reject malformed trees, unsupported requirements and invalid assets. All v1 packages still round-trip. |
| B · First visual decision | Add a shared card renderer beside [catalog-view](../../static/catalog-view.js). Mount in a local shelf and import preview. Use list-only data. | Compare both fixtures at 390 and 1440 px, open and closed. Show the four fallbacks explicitly. Check both layouts before broadening controls. |
| C · Personalization | Integrate [skin-library](../../static/skin-library.js), quick sections, [details](../../static/item-details.js), preview drafts, reset, replacement and native persistence. | Apply, cancel, restart, switch, downgrade, quota failure and export preserve the intended package and preferences. |
| D · Typed data | Add the optional projection only after measuring the list-only prototype. Exercise supported, offline, denied and older-server paths. | Six facts correct with full support. No per-card requests. Stale data never crosses a selection, profile or type. |
| E · Compatibility | Run client, API, browser and native checks. Document package authoring and actual results separately from this proposal. | v1 regressions clear, v2 acceptance below, explicit product review before release. |

### Verification matrix for implementation

- Start from `npm run test:client`, `npm run build:skins`,
  `node tests/vmcs.e2e.cjs` and `node tests/skins.e2e.cjs`. Add format 2
  cases and backend tests for the proposed projection. This plan records
  future checks and makes no runtime test claim.
- Test 320, 390, 768, 1024, 1280, 1440 and 1920 px, panel open and closed.
  Check each grid threshold and compact boundary at −1, exact and +1 CSS px.
  Compare preview and live geometry at equal **pane** widths, with the same
  fictional content and effective preferences. Allow 1 px rounding. Require
  no unintended horizontal scrolling, including the tab bar and 200% zoom.
- Cover six types with complete, sparse, missing-cover, long text, zero
  score and missing-copy cases. Include an item with only a title. Test
  keyboard-only selection, close, return and read-only access. Ensure all
  type tabs and list editors survive skin and type changes.
- Count requests for 100 visible records, repeated renders, a quick selection
  change and a failed batch. Ensure one or zero extra summary calls per new
  set. No summary traffic during synthetic preview. Compare first useful
  paint and scrolling with v1 on the same dataset before setting budgets.
- Test all four bundled views, both v1 examples and two structurally
  different v2 packages. Verify real Windows and Android file pickers,
  export, restart, profile isolation and offline fallback separately from
  browser emulation.

**Deferred.** A visual layout builder, custom artwork layers, custom fonts,
online discovery, publisher accounts, automatic updates and executable
plugins are outside this iteration. Start with the shared shelf and preview.
Use the first two independent designs to decide whether additional layout
operators are worth supporting.
