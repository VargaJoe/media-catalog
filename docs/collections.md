# Series and personal lists

Open **Collections** to search and filter series and lists. A series groups
related content, such as a season, story arc or franchise. A personal list
records your own selection and order, such as books and films to revisit.
A title can belong to several groups while keeping one inventory record
and its usage history.

## Choose what appears on the shelf

Open a card's **•••** menu, use Shift+F10 on the focused card, or choose
**Listák és láthatóság** from the preview or details. **Priváttá teszem**
hides this inventory item in the normal view. Use **Visszavonás** to undo.
The flag belongs to that edition. Another linked edition can remain visible.

Under **Szűrők → Láthatóság**, choose **Normál** (visible items), **Csak
privát** (private items) or **Mind** (both). The view returns to normal after
reopening the catalog or clearing all filters. A group never changes this
setting. Overview counts, related items, history and collections follow the
selected view. A shared work can still be represented by its visible edition.
Switch to **Mind** to reorder a partially visible list or link a complete
series with mixed visibility.

This setting only affects presentation. The owner and authorized API clients
retain their access, including for imports and backups. Older clients may
show everything. Names and notes you write yourself may mention hidden items.
Check the view before showing your screen to someone else.

## Filter and save a selection

**Saját listák** lets you add the work to several manual lists or create
one. Existing notes, chapter memberships and manual ordering stay in place.
Filter by a manual list to browse matching editions in shelf order.

Open **Összetett szűrés** to combine criteria. Choose a media type to see
its specific fields. Values in the same field are alternatives. Different
fields must all match. Ranges include their endpoints. Use **Nincs megadva**
for unknown values. Search terms may match different fields of the same item.

For example, select movies and enter 100 as the maximum runtime. Choose
**Mentés csoportként**, enter a name and save. **Dinamikus csoportok** is
available from both the catalog filters and Collections. The catalog stores
the rules and calculates membership on each refresh. Changing a runtime from
95 to 105 removes that film from the example group. Open a group to narrow
the results temporarily. Choose **Szerkesztés** to change its saved rules,
rename it or save a copy. Deleting a group leaves its items intact.

Groups belong to a single catalog. After another client changes the same
catalog, refresh to see its updates. If a referenced list is archived or
deleted, repair the rule before opening the group. Sorting, pagination and
the visibility switch remain independent of the saved criteria.

## Link series from existing metadata

1. Choose the option to connect existing series. The preview groups the
   `series` and `issue_no` fields and, for comics, `series_group` data.
2. Review the media type, source name, proposed members and numbering.
   Distinct spellings, punctuation and whitespace can produce separate
   candidates. Check ambiguous, duplicate or missing numbers by hand.
3. Choose a new group or explicitly select a compatible existing group.
   A matching name alone does not select a destination. Confirm the
   proposed members. If the source or group changed, refresh the preview
   and check it again.

The link preserves original metadata, numbering, quantities and provenance.
Repeating a link keeps existing membership, notes and manual order. Members
you removed manually stay removed. Preview again to add newly discovered
members. Editing source metadata does not automatically rename a series or
remove members.

If linked editions disagree on media type, review the records before linking.
For a server catalog, include the database in your [backup](library-structure.md)
to preserve list order, series links and their source evidence.
