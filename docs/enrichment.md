# Review book metadata

Open a book's editor and choose the metadata search. Select an available
provider or load a saved proposal. Compare the edition, suggested values
and supporting evidence before saving changes.

- **Check the edition.** Compare ISBN, author, publisher, year and printing.
  Different printings can share an ISBN. A title match can identify a work
  without identifying its edition. Leave uncertain fields unchanged.
- **Check the current data.** The comparison also considers linked contributors
  and duplicate metadata fields. Keep an existing value or accept a proposed
  value for each field. Contributor names use semicolons as separators, so a
  comma inside a name is preserved.
- **Check the units.** Use millimetres for cover width (`width_mm`), height
  (`height_mm`) and spine thickness (`thickness_mm`). Weight is in grams
  (`weight_g`). Keep descriptions such as “25 cm” in their descriptive field.
  Distinguish source values, measurements and estimates.

OSZK NEKTÁR is available for Hungarian editions. Open Library supports
ISBN and title searches. Google Books requires `GOOGLE_BOOKS_API_KEY`.
Configure optional service keys on the [server](local-server.md).
Provider results and externally supplied evidence need review.

## Apply or undo

Previewing a proposal leaves the book unchanged. Saving a proposal records
its evidence and makes it available for review. Applying it changes only
the accepted fields. Keeping every current value rejects the proposal.
Personal notes, ownership, acquisition details, usage history and covers
are outside this workflow.

If the book changes while you review it, fetch a fresh comparison. Undo
restores recorded values and relationships only while they still match
the applied state. Check any intervening edits before trying again.
See [HTTP and MCP access](agent-connection.md) for the corresponding API.
