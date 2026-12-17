# Working with catalogs

## Open the right catalog

In a browser, open the URL of the server that holds the catalog. Windows and
Android also have a launcher. Choose a local catalog for offline editing, or
enter an HTTPS server address and sign in if prompted. If the connection
fails, check the address and retry. A remote catalog needs its server.

- **Windows** — Extract the complete ZIP and run `MediaCatalog.exe`. Select an
  empty folder for a new catalog or choose the `library.db` file of an existing
  one. Preserve its media directory and any `library-config.json` settings.
- **Android** — Create a catalog in app storage or choose one from the managed
  catalog list. To use an existing folder, close other writers and select the
  folder containing `library.db` and `media/` in the system picker. The app
  works on a private copy and writes changes back to the selected folder.
  Resolve any pending writes or conflicts before opening that folder elsewhere.
  Clearing app storage or uninstalling removes private copies and local data.

**Close catalog** returns to the launcher and clears the selection for the
next startup. If you exit with a catalog open, the startup preference controls
whether the app resumes it.

## Add a first item

Choose the media type, enter a title, then fill in the fields you know.
Link people by role and add a cover if available. For a book, photo intake
can read a barcode or text. Select an ISBN if several appear, check the
edition and cover, correct the suggested fields, and confirm before saving.

Browser and Windows recognition run locally with ZXing and Tesseract.
Android uses ML Kit. A recognized ISBN or title can start a provider search
through the catalog engine. Lookup and cover matching can involve sending
data to the selected server and contacting external providers. A similar
cover alone cannot identify a printing. See [metadata review](enrichment.md).

For a CLZ import, [back up](library-structure.md) a server catalog first.
Select the export and any associated images, review the preview, then
confirm. Check a sample of the imported titles and covers before adding
more records.

## Track use separately from ownership

Record progress as you read, watch or play. Use history to revisit a prior
session and start a new cycle for a repeat. To group related titles or plan
what to read next, open [Collections](collections.md). Adding a title to a
list leaves the inventory count and history intact.
