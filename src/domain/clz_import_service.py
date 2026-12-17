import json
import os
import shutil
import uuid
import unicodedata
from pathlib import Path
from typing import List, Dict, Any, Tuple, Optional

from domain.models import ALLOWED_ROLES, ItemPersonCreate, MediaItemCreate, PersonCreate
from domain.clz_identity import CLZIdentityIndex, prepared_records
from repositories.item_repository import ItemRepository
from repositories.person_repository import PersonRepository
from repositories.item_person_repository import ItemPersonRepository


IMPORT_RESULT_ROW_LIMIT = 200
COVER_EXTENSIONS = {'.jpg', '.jpeg', '.png', '.gif', '.bmp', '.webp'}


def normalize_cover_reference(value: str) -> str:
    """Compare exported Windows paths and selected relative paths without opening them."""
    return unicodedata.normalize('NFC', value.strip().replace('\\', '/')).casefold()


def _result_text(value: str, limit: int = 1500) -> str:
    """Limit visible details independently of the source/imported field value."""
    return value if len(value) <= limit else value[:limit] + '… [truncated]'


class CLZImportService:
    """Service for importing media items from CLZ XML exports."""

    def __init__(self, book_repo: ItemRepository, person_repo: PersonRepository,
                 book_person_repo: ItemPersonRepository, media_base_path: Path = None,
                 uploaded_covers: Optional[Dict[str, Optional[Path]]] = None):
        self.book_repo = book_repo
        self.person_repo = person_repo
        self.book_person_repo = book_person_repo
        self.media_base_path = media_base_path or Path.cwd() / "media"
        # None retains the server-owned path workflow. Even an empty mapping
        # explicitly forbids resolving exported paths against this filesystem.
        self.uploaded_covers = uploaded_covers

    # ------------------------------------------------------------------
    # Public entry points
    # ------------------------------------------------------------------

    def import_books(self, parsed_books: List[Dict[str, Any]]) -> Tuple[int, List[str]]:
        """Backward-compatible wrapper – delegates to import_items as 'book'."""
        return self.import_items(parsed_books, media_type='book')

    def import_items(self, parsed_items: List[Dict[str, Any]], media_type: str = 'book') -> Tuple[int, List[str]]:
        """Backward-compatible tuple with the original completed-import count."""
        result = self.import_items_with_result(parsed_items, media_type, row_limit=None)
        return result['imported_count'], result['warnings']

    def _identity_index(self):
        return CLZIdentityIndex(self.book_repo.get_all(), self.book_repo.get_import_origins())

    def preview_items(self, parsed_items: List[Dict[str, Any]], media_type: str = 'book') -> Dict[str, Any]:
        """Read current duplicate keys and validate the shared builder without covers or writes."""
        identities = self._identity_index()
        result = {'total_count': len(parsed_items), 'new_count': 0, 'skipped_count': 0,
                  'invalid_count': 0, 'media_type': media_type, 'rows': [],
                  'warnings': ['Preview counts are estimates; the catalog may change before confirmation.'],
                  'truncated': len(parsed_items) > IMPORT_RESULT_ROW_LIMIT}
        if not parsed_items:
            result['warnings'].append('The XML export contains no items.')
        if self.uploaded_covers is not None:
            result['cover_selection'], cover_warnings = self._cover_selection_summary(parsed_items)
            result['warnings'].extend(cover_warnings)
        elif any(item.get('coverfront') or item.get('thumbfilepath') for item in parsed_items):
            result['warnings'].append('Cover files are not checked or copied during preview; import may report cover warnings.')
        for position, (item_data, origin) in enumerate(prepared_records(parsed_items, media_type)):
            title = item_data.get('title', '').strip()
            legacy_index = item_data.get('index')
            try:
                existing_id = identities.find(item_data, origin, media_type)
                if existing_id is not None:
                    status, message = 'skipped', 'This Collector source record already exists or occurs earlier in this file.'
                    identities.remember(existing_id, item_data, origin, media_type)
                else:
                    self._create_item_data(item_data, media_type, import_covers=False)
                    self._build_type_metadata(item_data, media_type)
                    status, message = 'new', 'Ready to import (estimate).'
                    identities.remember(-(position + 1), item_data, origin, media_type)
            except Exception as error:
                status, message = 'invalid', str(error)
            result[f'{status}_count'] += 1
            if len(result['rows']) < IMPORT_RESULT_ROW_LIMIT:
                result['rows'].append({'title': _result_text(title, 500), 'legacy_index': legacy_index,
                                       'status': status, 'message': _result_text(message)})
        if result['invalid_count']:
            result['warnings'].append(f"{result['invalid_count']} item(s) failed shared import-data validation.")
        return result

    def import_items_with_result(self, parsed_items: List[Dict[str, Any]], media_type: str = 'book',
                                 row_limit: Optional[int] = IMPORT_RESULT_ROW_LIMIT) -> Dict[str, Any]:
        """Report committed/possible partial effects while retaining sequential import semantics.

        imported_count retains the legacy completed-flow count. partial_count is
        supplementary: a completed import with a cover/credit warning counts in
        both, whereas a saved item whose metadata fails counts only as partial.
        Rows provide the definitive mutually exclusive outcome of each item.
        """
        identities = self._identity_index()
        result = {'total_count': len(parsed_items), 'imported_count': 0, 'skipped_count': 0,
                  'failed_count': 0, 'partial_count': 0, 'media_type': media_type,
                  'rows': [], 'warnings': [], 'warning_count': 0,
                  'truncated': row_limit is not None and len(parsed_items) > row_limit,
                  'warnings_truncated': False}
        if self.uploaded_covers is not None:
            result['cover_selection'], _ = self._cover_selection_summary(parsed_items)

        def record(title, legacy_index, status, message, item_id=None, warnings=()):
            row = {'title': _result_text(title, 500), 'legacy_index': legacy_index,
                   'status': status, 'message': _result_text(message)}
            if item_id is not None:
                row['item_id'] = item_id
            if row_limit is None or len(result['rows']) < row_limit:
                result['rows'].append(row)
            # Legacy warnings contains the import messages as well as actual warnings.
            for text in (message, *warnings):
                result['warning_count'] += 1
                if row_limit is None or len(result['warnings']) < row_limit:
                    result['warnings'].append(text if row_limit is None else _result_text(text))
                else:
                    result['warnings_truncated'] = True

        for item_data, origin in prepared_records(parsed_items, media_type):
            book = None
            create_started = False
            book_create = None
            item_warnings = []
            title = item_data.get('title', '').strip()
            legacy_index = item_data.get('index')
            try:
                existing_id = identities.find(item_data, origin, media_type)
                if existing_id is not None:
                    # Preserve a newly observed export even when catalog content
                    # has since been edited, retyped or consolidated.
                    self.book_repo.attach_import_origin(existing_id, origin)
                    identities.remember(existing_id, item_data, origin, media_type)
                    result['skipped_count'] += 1
                    record(title, legacy_index, 'skipped', f"'{title}' (index {legacy_index}, {media_type}) already exists, skipping")
                    continue

                # Create base item
                book_create = self._create_item_data(item_data, media_type, warnings=item_warnings)
                create_started = True
                book = self.book_repo.create_with_import_origin(book_create, origin)
                assert book.id is not None
                identities.remember(book.id, item_data, origin, media_type)

                # Save type-specific metadata to item_metadata table
                type_meta = self._build_type_metadata(item_data, media_type)
                if type_meta and hasattr(self.book_repo, 'set_item_metadata'):
                    self.book_repo.set_item_metadata(book.id, type_meta)

                # Handle persons / credits
                self._handle_persons(book.id, item_data, warnings=item_warnings)

                result['imported_count'] += 1
                status = 'partial' if item_warnings else 'imported'
                if item_warnings:
                    result['partial_count'] += 1
                message = f"'{title}' (index {legacy_index}, {media_type}) imported"
                if item_warnings:
                    message += ' with warnings: ' + '; '.join(item_warnings)
                record(title, legacy_index, status, message, book.id, item_warnings)

            except Exception as e:
                # Repository create commits before readback. Even an exception
                # before it returns can leave a saved item, so never claim rollback.
                partial = create_started or (book_create is not None and bool(book_create.covers))
                status = 'partial' if partial else 'failed'
                result['partial_count' if partial else 'failed_count'] += 1
                message = f"Failed to import '{title}' (index {legacy_index}): {e}"
                if partial:
                    message += '. An item, metadata, people or copied covers may remain; inspect the catalog before retrying.'
                record(title, legacy_index, status, message, book.id if book else None, item_warnings)

        return result

    def _create_item_data(self, item_data: Dict[str, Any], media_type: str, *,
                          import_covers: bool = True, warnings: Optional[List[str]] = None) -> MediaItemCreate:
        """Build a BookCreate (base fields) from parsed CLZ item data."""
        # Multiple genres → comma-separated string
        genres_list = [g for g in item_data.get('genres', []) if g]
        genre = ', '.join(genres_list) if genres_list else None

        # Publication year
        pub_year = None
        if item_data.get('publication_year'):
            try:
                pub_year = int(item_data['publication_year'])
            except (ValueError, TypeError):
                pass

        # Original publication year → date (year-only)
        original_publish_date = None
        if item_data.get('original_publication_year'):
            try:
                yr = int(item_data['original_publication_year'])
                from datetime import date as date_type
                original_publish_date = date_type(yr, 1, 1)
            except (ValueError, TypeError):
                pass

        # Reading dates → JSON list
        reading_dates_list = item_data.get('reading_dates', [])
        reading_dates = json.dumps(reading_dates_list) if reading_dates_list else None

        # Links → JSON list
        links_list = item_data.get('links', [])
        links = json.dumps(links_list) if links_list else None

        # Subjects → comma-separated
        subjects_list = [s for s in item_data.get('subjects', []) if s]
        subjects = ', '.join(subjects_list) if subjects_list else None

        # Characters – raw text from CLZ (may be empty)
        characters_raw = item_data.get('characters', '').strip() or None

        # Notes + abridged/firstedition flags if applicable
        notes_parts = []
        if item_data.get('notes', '').strip():
            notes_parts.append(item_data['notes'].strip())
        if item_data.get('abridged', False):
            notes_parts.append('[Abridged edition]')
        if item_data.get('first_edition', False):
            notes_parts.append('[First edition]')
        notes_raw = '\n'.join(notes_parts) or None

        # date_added / last_modified come from CLZ; fall back to today
        date_added = item_data.get('date_added') or None
        last_modified = item_data.get('last_modified') or None

        # Physical dimensions: CLZ stores 0 for unset → treat 0 as None
        width = item_data.get('width') or None
        height = item_data.get('height') or None

        # Page count: 0 means not set
        pagecount = item_data.get('pagecount') or None

        # Rating: 0 means not rated in CLZ
        rating = item_data.get('rating') or None
        people = item_data.get('authors', [])
        creator_names = [
            person.get('displayname', '').strip()
            for person in people
            if person.get('displayname', '').strip()
        ]

        item = MediaItemCreate(
            media_type=media_type,
            clz_source_id=item_data.get('clz_source_id') or item_data.get('clz_book_id') or None,
            title=item_data['title'],
            subtitle=item_data.get('subtitle') or None,
            isbn=item_data.get('isbn') or None,
            genre=genre,
            collection_status=item_data.get('collection_status', True),
            authors=', '.join(dict.fromkeys(creator_names)) or None,
            publisher=item_data.get('publisher') or None,
            language=item_data.get('language') or None,
            country=item_data.get('country') or None,
            format=item_data.get('format') or None,
            pages=pagecount,
            publication_year=pub_year,
            series=item_data.get('series') or None,
            issue_no=item_data.get('issue_no') or None,
            edition=item_data.get('edition') or None,
            printed_by=item_data.get('printed_by') or None,
            width=width,
            height=height,
            original_title=item_data.get('original_title') or None,
            original_subtitle=item_data.get('original_subtitle') or None,
            original_publisher=item_data.get('original_publisher') or None,
            original_publish_date=original_publish_date,
            original_country=item_data.get('original_country') or None,
            original_language=item_data.get('original_language') or None,
            extras=item_data.get('extras') or None,
            owner=item_data.get('owner') or None,
            location=item_data.get('location') or None,
            condition=item_data.get('condition') or None,
            signed_by=item_data.get('signed_by') or None,
            current_value=item_data.get('current_value') or None,
            acquisition_source=item_data.get('store') or None,
            acquisition_price=item_data.get('purchase_price') or None,
            plot=item_data.get('plot') or None,
            notes=notes_raw,
            rating=rating,
            read_it=item_data.get('readit', False),
            reading_dates=reading_dates,
            tags=item_data.get('tags') or None,
            covers=None,
            links=links,
            characters=characters_raw,
            subjects=subjects,
            rare=item_data.get('rare', False),
            quantity=item_data.get('quantity') or 1,
            legacy_index=item_data.get('index'),
            clz_book_id=item_data.get('clz_book_id') or None,
            date_added=date_added,
            last_modified=last_modified,
            acquisition_date=item_data.get('purchase_date'),
        )
        # Validate base fields before copying files. Preview never enters the
        # cover helper, including its filesystem existence checks.
        if import_covers:
            item.covers = self._import_cover_images(item_data, warnings=warnings)
        return item

    def _build_type_metadata(self, item_data: Dict[str, Any], media_type: str) -> Dict[str, str]:
        """Build the type-specific metadata dict for item_metadata table storage."""
        meta: Dict[str, Any] = {}
        if media_type == 'book':
            for key in ('isbn', 'edition', 'printed_by', 'width', 'height', 'subjects', 'extras',
                        'original_title', 'original_subtitle', 'original_publisher',
                        'original_country', 'original_language', 'audio_files',
                        'duration_seconds'):
                v = item_data.get(key)
                if v:
                    meta[key] = v
            yr = item_data.get('original_publication_year')
            if yr:
                meta['original_publish_year'] = str(yr)
            meta['is_audiobook'] = str(item_data.get('is_audiobook', False)).lower()
            meta['abridged'] = str(item_data.get('abridged', False)).lower()
        elif media_type == 'comic':
            for key in ('series_group', 'grade', 'key_category'):
                v = item_data.get(key)
                if v:
                    meta[key] = v
            # Barcode stored separately from isbn base field
            if item_data.get('isbn'):
                meta['barcode'] = item_data['isbn']
            yr = item_data.get('publication_year')
            if yr:
                meta['release_year'] = str(yr)
            for bool_key in ('tpb', 'wraparound_cover', 'is_key_comic', 'slabbed'):
                meta[bool_key] = str(item_data.get(bool_key, False)).lower()
        elif media_type == 'movie':
            for key in ('imdb_url', 'imdb_rating', 'imdb_votes', 'tmdb_id', 'runtime',
                        'release_year', 'dvd_release_year', 'audience_rating',
                        'screen_ratio', 'color', 'hdr', 'nr_discs', 'original_title',
                        'episode_count', 'studio'):
                if item_data.get(key) not in (None, ''):
                    meta[key] = item_data[key]
            meta['is_tv_series'] = str(item_data.get('is_tv_series', False)).lower()
        elif media_type == 'game':
            for key in ('platform', 'clz_platform_id', 'developer', 'audience_rating',
                        'review_rating', 'nr_disks', 'multiplayer', 'region',
                        'media_kind', 'hardware_category', 'upc', 'description'):
                if item_data.get(key) not in (None, ''):
                    meta[key] = item_data[key]
            meta['is_hardware'] = str(item_data.get('is_hardware', False)).lower()
        elif media_type == 'music':
            for key in ('album_artist', 'label', 'catalog_number', 'packaging',
                        'length_seconds', 'disc_count', 'track_count',
                        'original_release_year', 'recording_year', 'sound',
                        'spar_code', 'vinyl_color', 'vinyl_weight', 'rpm', 'upc',
                        'tracks_json'):
                if item_data.get(key) not in (None, ''):
                    meta[key] = item_data[key]
            meta['live'] = str(item_data.get('live', False)).lower()
        return {k: str(v) for k, v in meta.items() if v is not None}

    def _handle_persons(self, item_id: int, item_data: Dict[str, Any], warnings: Optional[List[str]] = None):
        """Handle creating persons and relationships for an item (all roles, not just Author)."""
        for person_data in item_data.get('authors', []):
            try:
                name = person_data.get('displayname', '').strip()
                if not name:
                    continue

                # Find or create person
                person = self.person_repo.get_by_name(name)
                if not person:
                    person_create = PersonCreate(name=name)
                    person = self.person_repo.create(person_create)
                assert person.id is not None, "Person ID should not be None after creation"

                # Parsers know the media-specific role vocabulary (comic,
                # movie, music, etc.), so keep their normalized value.  Older
                # parser payloads without role_type still use the legacy map.
                normalized_role = str(person_data.get('role_type', '')).strip().lower()
                role = normalized_role if normalized_role in ALLOWED_ROLES else self._map_role_id(
                    person_data.get('role_id', ''),
                    person_data.get('role_label', ''),
                )
                item_person_create = ItemPersonCreate(
                    person_id=person.id,
                    role_type=role,
                    character_name=person_data.get('character_name'),
                )
                self.book_person_repo.add_person_to_item(item_id, item_person_create)

            except Exception as e:
                title = item_data.get('title', 'Unknown')
                message = f"Skipped person '{person_data.get('displayname')}' for '{title}': {e}"
                if warnings is not None:
                    warnings.append(message)
                else:
                    print(f"[CLZ import] {message}")

    def _map_role_id(self, role_id: str, role_label: str = '') -> str:
        """Map CLZ role id (dfAuthor, dfEditor, …) to our role_type."""
        from domain.models import ALLOWED_ROLES
        mapping = {
            'dfAuthor': 'author',
            'dfEditor': 'editor',
            'dfTranslator': 'translator',
            'dfIllustrator': 'illustrator',
            'dfCoverDesigner': 'cover_artist',
            'dfForewordAuthor': 'foreword',
            'dfPhotographer': 'photographer',
            'dfNarrator': 'narrator',
            'dfGhostwriter': 'ghostwriter',
            'dfUserRole1': 'contributor',
            'dfUserRole2': 'contributor',
            'dfUserRole3': 'contributor',
        }
        role = mapping.get(role_id)
        if not role:
            # Fallback: normalise label text
            label_lower = role_label.lower()
            role = label_lower if label_lower in ALLOWED_ROLES else 'contributor'
        return role

    def _map_role(self, role_str: str) -> str:
        """Legacy shim – kept for backwards compatibility."""
        return self._map_role_id('', role_str)

    def _import_cover_images(self, book_data: Dict[str, Any], warnings: Optional[List[str]] = None) -> str | None:
        """Import cover images from CLZ paths to media/covers/ and return relative paths as JSON."""
        cover_paths = []

        # Check for coverfront and thumbfilepath
        potential_covers = []
        if book_data.get('coverfront'):
            potential_covers.append(book_data['coverfront'])
        if book_data.get('thumbfilepath'):
            potential_covers.append(book_data['thumbfilepath'])

        copied_uploads = set()
        # Import each cover if it exists
        for cover_path in potential_covers:
            # Clean the path: strip whitespace only (preserve spaces in directory names)
            cover_path = cover_path.strip()
            source_path = cover_path
            if self.uploaded_covers is not None:
                selected, warning = self._resolve_uploaded_cover(cover_path)
                if warning:
                    if warnings is not None:
                        warnings.append(warning)
                    continue
                if selected in copied_uploads:
                    continue
                copied_uploads.add(selected)
                source_path = self.uploaded_covers[selected]

            if source_path is not None and os.path.exists(source_path) and os.path.isfile(source_path):
                try:
                    # Generate new filename with UUID
                    file_ext = Path(source_path).suffix.lower()
                    if file_ext in COVER_EXTENSIONS:
                        new_filename = f"{uuid.uuid4()}{file_ext}"
                        media_covers_dir = self.media_base_path / "covers"
                        media_covers_dir.mkdir(parents=True, exist_ok=True)

                        dest_path = media_covers_dir / new_filename
                        shutil.copy2(source_path, dest_path)

                        # Store relative path
                        cover_paths.append(f"covers/{new_filename}")
                    elif warnings is not None:
                        warnings.append(f"Cover file has an unsupported extension: {cover_path}")
                except Exception as e:
                    # Log error but continue with other covers
                    message = f"Failed to import cover image {cover_path}: {e}"
                    if warnings is not None:
                        warnings.append(message)
                    else:
                        print(message)
                    continue
            elif warnings is not None:
                warnings.append(f"Cover file is unavailable on this server: {cover_path}")

        # Return JSON array of relative paths, or None if no covers
        return json.dumps(cover_paths) if cover_paths else None

    def _resolve_uploaded_cover(self, reference: str):
        """Use the strongest unambiguous suffix, then a unique basename fallback."""
        reference_parts = normalize_cover_reference(reference).split('/')
        candidates = []
        for name in self.uploaded_covers:
            parts = normalize_cover_reference(name).split('/')
            score = 0
            for left, right in zip(reversed(reference_parts), reversed(parts)):
                if left != right:
                    break
                score += 1
            if score:
                candidates.append((score, name))
        if not candidates:
            return None, f"No selected image matches the exported cover: {reference}"
        best = max(score for score, _ in candidates)
        matches = [name for score, name in candidates if score == best]
        if len(matches) != 1:
            return None, f"Ambiguous selected images for exported cover (choose matching folders): {reference}"
        return matches[0], None

    def _cover_selection_summary(self, parsed_items):
        summary = {'selected_count': len(self.uploaded_covers), 'matched_count': 0,
                   'missing_count': 0, 'ambiguous_count': 0, 'unused_count': 0}
        used, warnings = set(), []
        for item in parsed_items:
            for reference in dict.fromkeys(item.get(key) for key in ('coverfront', 'thumbfilepath') if item.get(key)):
                selected, warning = self._resolve_uploaded_cover(reference)
                if selected is not None:
                    used.add(selected)
                    summary['matched_count'] += 1
                else:
                    summary['ambiguous_count' if warning.startswith('Ambiguous') else 'missing_count'] += 1
                    if len(warnings) < IMPORT_RESULT_ROW_LIMIT:
                        warnings.append(_result_text(warning))
        summary['unused_count'] = len(self.uploaded_covers) - len(used)
        if summary['unused_count']:
            warnings.append(f"{summary['unused_count']} selected image(s) are not matched to exported covers.")
        if summary['missing_count'] or summary['ambiguous_count']:
            warnings.append('Unmatched or ambiguous covers will be omitted; item data can still be imported.')
        return summary, warnings
