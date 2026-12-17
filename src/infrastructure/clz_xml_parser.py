import xml.etree.ElementTree as ET
import json
import hashlib
from datetime import date
from typing import List, Dict, Any, Optional, Tuple

from domain.clz_identity import json_record, source_key


# CLZ role id → our role_type mapping (books)
_BOOK_ROLE_MAP = {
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

# Keep backward-compat alias
_ROLE_MAP = _BOOK_ROLE_MAP

# CLZ role id → our role_type mapping (comics)
_COMIC_ROLE_MAP = {
    'dfWriter': 'writer',
    'dfArtist': 'artist',
    'dfPenciler': 'penciller',
    'dfInker': 'inker',
    'dfColorist': 'colorist',
    'dfLetterer': 'letterer',
    'dfScripter': 'scripter',
    'dfPlotter': 'plotter',
    'dfPainter': 'painter',
    'dfSeparator': 'separator',
    'dfCoverPenciler': 'cover_penciller',
    'dfCoverInker': 'cover_inker',
    'dfCoverColorist': 'cover_colorist',
    'dfCoverDesigner': 'cover_artist',
    'dfEditor': 'editor',
    'dfEditorInChief': 'editor_in_chief',
    'dfTranslator': 'translator',
    'dfUserRole1': 'contributor',
    'dfUserRole2': 'contributor',
    'dfUserRole3': 'contributor',
}


def _parse_clz_date(raw: Optional[str]) -> Optional[date]:
    """Parse CLZ date string in Hungarian locale format: 'YYYY. MM. DD. HH:MM:SS'."""
    if not raw:
        return None
    raw = raw.strip()
    # Try full datetime format first: "2016. 01. 02. 11:56:43"
    for fmt in ('%Y. %m. %d. %H:%M:%S', '%Y. %m. %d.', '%Y'):
        try:
            from datetime import datetime
            return datetime.strptime(raw, fmt).date()
        except ValueError:
            continue
    return None


def _parse_clz_year(raw: Optional[str]) -> Optional[int]:
    """Parse a year string; returns int or None."""
    if not raw:
        return None
    try:
        return int(raw.strip())
    except ValueError:
        return None


def _displayname(elem, path: str) -> str:
    """Find a sub-element by path and return its displayname child text."""
    node = elem.find(path)
    if node is None:
        return ''
    return node.findtext('displayname', '').strip()


def _displayname_or_text(elem, path: str) -> str:
    """Return a pick-list display name, falling back to the element text."""
    node = elem.find(path)
    if node is None:
        return ''
    display_name = node.findtext('displayname', '').strip()
    return display_name or (node.text or '').strip()


def _bool_value(elem, path: str) -> bool:
    """Parse the boolvalue attribute used by CLZ, with a text fallback."""
    node = elem.find(path)
    if node is None:
        return False
    if node.get('boolvalue') is not None:
        return node.get('boolvalue') == '1'
    return (node.text or '').strip().lower() in ('yes', 'true', '1')


def _int_value(elem, path: str) -> Optional[int]:
    raw = elem.findtext(path, '').strip()
    try:
        return int(raw) if raw else None
    except ValueError:
        return None


def _list_displaynames(elem, path: str) -> List[str]:
    return [
        name
        for node in elem.findall(path)
        if (name := node.findtext('displayname', '').strip())
    ]


def _links(elem) -> List[str]:
    return [
        url
        for link in elem.findall('links/link')
        if (url := link.findtext('url', '').strip())
    ]


def parse_clz_xml(file_path: str) -> Tuple[List[Dict[str, Any]], str]:
    """
    Auto-detect CLZ XML format and parse.
    Returns (items, media_type).
    Raises ValueError for malformed XML or unknown formats. ET.parse also accepts
    a file-like object, allowing upload preview without writing a temporary file.
    """
    try:
        if hasattr(file_path, 'read'):
            payload = file_path.read()
        else:
            with open(file_path, 'rb') as source:
                payload = source.read()
        if isinstance(payload, str):
            payload = payload.encode('utf-8')
        tree = ET.ElementTree(ET.fromstring(payload))
    except ET.ParseError as error:
        raise ValueError(f"Malformed CLZ XML: {error}") from error
    root = tree.getroot()

    parsers = {'bookinfo': ('book', _parse_book_xml), 'comicinfo': ('comic', _parse_comic_xml),
               'movieinfo': ('movie', _parse_movie_xml), 'gameinfo': ('game', _parse_game_xml),
               'musicinfo': ('music', _parse_music_xml)}
    if root.tag not in parsers:
        raise ValueError(f"Unknown CLZ XML format: root element is <{root.tag}>")
    media_type, parser = parsers[root.tag]
    items = parser(root)
    container = root.find(media_type + 'list')
    elements = [] if container is None else (
        list(container) if media_type == 'book' else container.findall(media_type))
    if len(elements) != len(items):
        raise ValueError('Collector source records could not be aligned with parsed items')
    export_sha = hashlib.sha256(payload).hexdigest()
    for position, (item, element) in enumerate(zip(items, elements)):
        local_id = element.findtext('id', '').strip() or None
        key = source_key(local_id, item.get('index'), item.get('title'), item.get('issue_no'), media_type)
        added = element.find('dateadded')
        timestamp = (added.findtext('date') or added.text or '').strip() if added is not None else ''
        item['_clz_source'] = {
            'source_namespace': 'clz:' + media_type,
            'source_key': key or ('record:' + export_sha + ':' + str(position)),
            'export_sha256': export_sha, 'source_position': position,
            'source_record_id': local_id, 'legacy_index': item.get('index'),
            'source_timestamp': timestamp or None,
            'raw_record_xml': ET.tostring(element, encoding='unicode'),
            'parsed_record': json_record(item),
        }
    return items, media_type


def _parse_book_xml(root) -> List[Dict[str, Any]]:
    """
    Parse CLZ Book Collector XML.
    All CLZ fields are extracted; unmappable fields are silently skipped.
    """
    books = []

    booklist = root.find('booklist')
    if booklist is None:
        return books

    for book_elem in booklist:
        book = {}

        # CLZ index for legacy comparison
        book['index'] = int(book_elem.findtext('index', '0') or 0)

        # ── mainsection ──────────────────────────────────────────────────────
        main = book_elem.find('mainsection')
        if main is not None:
            book['title'] = main.findtext('title', '').strip()
            book['subtitle'] = main.findtext('subtitle', '').strip()
            book['plot'] = main.findtext('plot', '').strip()
            try:
                book['pagecount'] = int(main.findtext('pagecount', '0') or 0)
            except ValueError:
                book['pagecount'] = 0
            try:
                book['rating'] = int(main.findtext('myrating', '0') or 0)
            except ValueError:
                book['rating'] = 0

            # Series (inside mainsection)
            series_elem = main.find('series')
            book['series'] = series_elem.findtext('displayname', '').strip() if series_elem else ''

            # Original publication details (inside mainsection/original)
            orig = main.find('original')
            if orig is not None:
                book['original_title'] = orig.findtext('origtitle', '').strip()
                book['original_subtitle'] = orig.findtext('origsubtitle', '').strip()
                book['original_language'] = _displayname(orig, 'origlanguage')
                book['original_country'] = _displayname(orig, 'origcountry')
                book['original_publisher'] = _displayname(orig, 'origpublisher')
                # Original publication year
                op_date = orig.find('origpublicationdate')
                if op_date is not None:
                    yr = op_date.find('year')
                    book['original_publication_year'] = yr.findtext('displayname', '').strip() if yr else ''
                else:
                    book['original_publication_year'] = ''
            else:
                book['original_title'] = ''
                book['original_subtitle'] = ''
                book['original_language'] = ''
                book['original_country'] = ''
                book['original_publisher'] = ''
                book['original_publication_year'] = ''

            # All credited persons (authors + other roles)
            persons = []
            for author_elem in main.findall('authors/author'):
                person_node = author_elem.find('person')
                if person_node is not None:
                    role_id = author_elem.findtext('roleid', '').strip()
                    role_label = author_elem.findtext('role', 'Author').strip()
                    persons.append({
                        'displayname': person_node.findtext('displayname', '').strip(),
                        'sortname': person_node.findtext('sortname', '').strip(),
                        'role_id': role_id,
                        'role_label': role_label,
                        'role_type': _BOOK_ROLE_MAP.get(role_id, 'contributor'),
                    })
            book['authors'] = persons

        # ── top-level fields ──────────────────────────────────────────────────
        book['isbn'] = book_elem.findtext('isbn', '').strip()

        publisher_elem = book_elem.find('publisher')
        book['publisher'] = publisher_elem.findtext('displayname', '').strip() if publisher_elem else ''

        language_elem = book_elem.find('language')
        book['language'] = language_elem.findtext('displayname', '').strip() if language_elem else ''

        country_elem = book_elem.find('country')
        book['country'] = country_elem.findtext('displayname', '').strip() if country_elem else ''

        format_elem = book_elem.find('format')
        book['format'] = format_elem.findtext('displayname', '').strip() if format_elem else ''

        # Publication year
        pub_date_elem = book_elem.find('publicationdate')
        if pub_date_elem:
            year_elem = pub_date_elem.find('year')
            book['publication_year'] = year_elem.findtext('displayname', '').strip() if year_elem else ''
        else:
            book['publication_year'] = ''

        # Issue number (top-level)
        book['issue_no'] = book_elem.findtext('issuenr', '').strip()

        # Physical dimensions
        try:
            book['width'] = float(book_elem.findtext('width', '0') or 0) or None
        except ValueError:
            book['width'] = None
        try:
            book['height'] = float(book_elem.findtext('height', '0') or 0) or None
        except ValueError:
            book['height'] = None

        # Genres (all of them)
        genres = []
        for genre_elem in book_elem.findall('genres/genre'):
            g = genre_elem.findtext('displayname', '').strip()
            if g:
                genres.append(g)
        book['genres'] = genres

        # Subjects
        subjects = []
        for subj_elem in book_elem.findall('subjects/subject'):
            s = subj_elem.findtext('displayname', '').strip()
            if s:
                subjects.append(s)
        book['subjects'] = subjects

        # Tags & links
        book['tags'] = book_elem.findtext('tags', '').strip()

        links = []
        for link_elem in book_elem.findall('links/link'):
            url = link_elem.findtext('url', '').strip() or link_elem.text or ''
            url = url.strip()
            if url:
                links.append(url)
        book['links'] = links

        # Cover images
        book['coverfront'] = book_elem.findtext('coverfront', '').strip()
        book['thumbfilepath'] = book_elem.findtext('thumbfilepath', '').strip()

        # Collection metadata
        rare_elem = book_elem.find('rare')
        book['rare'] = (rare_elem.get('boolvalue') == '1') if rare_elem is not None else False

        cstatus_elem = book_elem.find('collectionstatus')
        if cstatus_elem is not None:
            # listid=3 → In Collection; other values (1=Wish List, 2=Ordered, etc.)
            book['collection_status'] = cstatus_elem.get('listid') == '3'
        else:
            book['collection_status'] = True

        try:
            book['quantity'] = int(book_elem.findtext('quantity', '1') or 1)
        except ValueError:
            book['quantity'] = 1

        # Read status
        readit_elem = book_elem.find('readit')
        if readit_elem is not None:
            book['readit'] = readit_elem.get('boolvalue') == '1' or readit_elem.text == 'Yes'
        else:
            book['readit'] = False

        # Reading dates (may have multiple readingdate elements)
        reading_dates = []
        for rd_elem in book_elem.findall('readingdate'):
            raw_rd = rd_elem.text or ''
            rd = _parse_clz_date(raw_rd.strip())
            if rd:
                reading_dates.append(rd.isoformat())
        book['reading_dates'] = reading_dates

        # Extras & CLZ internal
        book['extras'] = book_elem.findtext('extras', '').strip()
        book['clz_book_id'] = book_elem.findtext('clzbookid', '').strip()

        # Characters & notes (inside mainsection)
        if main is not None:
            book['characters'] = main.findtext('characters', '').strip()
            book['notes'] = main.findtext('notes', '').strip()
        else:
            book['characters'] = ''
            book['notes'] = ''

        # Personal / ownership fields (top-level, displayname sub-elem)
        owner_elem = book_elem.find('owner')
        book['owner'] = owner_elem.findtext('displayname', '').strip() if owner_elem is not None else ''

        location_elem = book_elem.find('location')
        book['location'] = location_elem.findtext('displayname', '').strip() if location_elem is not None else ''

        condition_elem = book_elem.find('condition')
        book['condition'] = condition_elem.findtext('displayname', '').strip() if condition_elem is not None else ''

        # Acquisition price / store (plain text elements)
        book['purchase_price'] = book_elem.findtext('purchaseprice', '').strip()
        store_elem = book_elem.find('store')
        book['store'] = store_elem.findtext('displayname', '').strip() if store_elem is not None else book_elem.findtext('store', '').strip()

        # Current value
        cv_elem = book_elem.find('currentprice')
        book['current_value'] = cv_elem.findtext('displayname', '').strip() if cv_elem is not None else ''

        # Edition & printed by (plain text or displayname)
        edition_elem = book_elem.find('edition')
        book['edition'] = edition_elem.findtext('displayname', '').strip() if edition_elem is not None else book_elem.findtext('edition', '').strip()

        printedby_elem = book_elem.find('printedby')
        book['printed_by'] = printedby_elem.findtext('displayname', '').strip() if printedby_elem is not None else book_elem.findtext('printedby', '').strip()

        # Signed by (signees list → join display names)
        signees = []
        for signee_elem in book_elem.findall('signees/signee'):
            sn = signee_elem.findtext('displayname', '').strip()
            if sn:
                signees.append(sn)
        book['signed_by'] = ', '.join(signees) if signees else ''

        # Abridged & first edition flags (bool attributes)
        abridged_elem = book_elem.find('abridged')
        book['abridged'] = (abridged_elem.get('boolvalue') == '1') if abridged_elem is not None else False
        audio_length_minutes = _int_value(book_elem, 'audiolengthminutes') or 0
        audio_files = [
            value
            for node in book_elem.findall('audiobooklinks//*')
            if not list(node) and (value := (node.text or '').strip())
        ]
        has_narrator = any(
            person.get('role_id') == 'dfNarrator'
            for person in book.get('authors', [])
        )
        book['duration_seconds'] = audio_length_minutes * 60 or None
        book['audio_files'] = json.dumps(audio_files, ensure_ascii=False) if audio_files else None
        book['is_audiobook'] = bool(
            audio_length_minutes
            or audio_files
            or has_narrator
            or 'audio' in book.get('format', '').lower()
        )

        firstedition_elem = book_elem.find('firstedition')
        book['first_edition'] = (firstedition_elem.get('boolvalue') == '1') if firstedition_elem is not None else False

        # ── dates ─────────────────────────────────────────────────────────────
        dateadded_elem = book_elem.find('dateadded')
        book['date_added'] = _parse_clz_date(
            dateadded_elem.findtext('date') if dateadded_elem is not None else None
        )

        lastmodified_elem = book_elem.find('lastmodified')
        book['last_modified'] = _parse_clz_date(
            lastmodified_elem.findtext('date') if lastmodified_elem is not None else None
        )

        # Purchase date (may be empty element or contain a date string)
        pd_elem = book_elem.find('purchasedate')
        if pd_elem is not None:
            book['purchase_date'] = _parse_clz_date(pd_elem.text)
        else:
            book['purchase_date'] = None

        books.append(book)

    return books


def _parse_comic_xml(root) -> List[Dict[str, Any]]:
    """Parse CLZ Comic Collector XML (<comicinfo> / <comiclist> / <comic>)."""
    comics = []

    comiclist = root.find('comiclist')
    if comiclist is None:
        return comics

    for comic_elem in comiclist.findall('comic'):
        item: Dict[str, Any] = {}

        item['index'] = int(comic_elem.findtext('index', '0') or 0)

        # ── mainsection ──────────────────────────────────────────────────────
        main = comic_elem.find('mainsection')
        if main is not None:
            item['title'] = main.findtext('title', '').strip()
            item['plot'] = main.findtext('plot', '').strip()
            try:
                item['rating'] = int(main.findtext('myrating', '0') or 0)
            except ValueError:
                item['rating'] = 0
            try:
                item['pagecount'] = int(main.findtext('pagecount', '0') or 0)
            except ValueError:
                item['pagecount'] = 0

            # Issue number inside mainsection
            item['issue_no'] = main.findtext('issuenr', '').strip()

            # Series (inside mainsection)
            series_elem = main.find('series')
            item['series'] = series_elem.findtext('displayname', '').strip() if series_elem else ''

            # CLZ Comic ID
            item['clz_source_id'] = main.findtext('bpcomicid', '').strip()

            # Credits: try <allcreators> (top-level) and <mainsection>/<credits>
            persons = []
            for person_elem in comic_elem.findall('allcreators/person'):
                name = person_elem.findtext('displayname', '').strip()
                if not name:
                    continue
                role_id = person_elem.findtext('roleid', '').strip()
                persons.append({
                    'displayname': name,
                    'sortname': person_elem.findtext('sortname', '').strip(),
                    'role_id': role_id,
                    'role_type': _COMIC_ROLE_MAP.get(role_id, 'contributor'),
                })
            # Also check <mainsection>/<credits>/<credit> structure if present
            for credit_elem in main.findall('credits/credit'):
                person_node = credit_elem.find('person')
                if person_node is None:
                    continue
                name = person_node.findtext('displayname', '').strip()
                if not name:
                    continue
                role_id = credit_elem.findtext('roleid', '').strip()
                persons.append({
                    'displayname': name,
                    'sortname': person_node.findtext('sortname', '').strip(),
                    'role_id': role_id,
                    'role_type': _COMIC_ROLE_MAP.get(role_id, 'contributor'),
                })
            item['authors'] = persons
        else:
            item['title'] = ''
            item['plot'] = ''
            item['rating'] = 0
            item['pagecount'] = 0
            item['issue_no'] = ''
            item['series'] = ''
            item['clz_source_id'] = ''
            item['authors'] = []

        # ── top-level fields ─────────────────────────────────────────────────
        # Comics use <barcode> instead of <isbn>
        item['isbn'] = comic_elem.findtext('barcode', '').strip() or comic_elem.findtext('isbn', '').strip()

        publisher_elem = comic_elem.find('publisher')
        item['publisher'] = publisher_elem.findtext('displayname', '').strip() if publisher_elem else ''

        language_elem = comic_elem.find('language')
        item['language'] = language_elem.findtext('displayname', '').strip() if language_elem else ''

        country_elem = comic_elem.find('country')
        item['country'] = country_elem.findtext('displayname', '').strip() if country_elem else ''

        format_elem = comic_elem.find('format')
        item['format'] = format_elem.findtext('displayname', '').strip() if format_elem else ''

        # Publication year (cover date)
        for date_tag in ('publicationdate', 'releasedate'):
            pub_elem = comic_elem.find(date_tag)
            if pub_elem is not None:
                year_elem = pub_elem.find('year')
                item['publication_year'] = year_elem.findtext('displayname', '').strip() if year_elem else ''
                if item['publication_year']:
                    break
        else:
            item['publication_year'] = ''

        # Issue number top-level (may differ from mainsection)
        if not item.get('issue_no'):
            item['issue_no'] = comic_elem.findtext('issuenr', '').strip()

        # Genres & tags
        genres = [g.findtext('displayname', '').strip() for g in comic_elem.findall('genres/genre') if g.findtext('displayname')]
        item['genres'] = genres
        item['tags'] = comic_elem.findtext('tags', '').strip()

        # Links
        links = []
        for link_elem in comic_elem.findall('links/link'):
            url = (link_elem.findtext('url') or '').strip()
            if url:
                links.append(url)
        item['links'] = links

        # Cover images
        item['coverfront'] = comic_elem.findtext('coverfront', '').strip()
        item['thumbfilepath'] = comic_elem.findtext('thumbfilepath', '').strip()

        # Collection status
        rare_elem = comic_elem.find('rare')
        item['rare'] = (rare_elem.get('boolvalue') == '1') if rare_elem is not None else False

        cstatus_elem = comic_elem.find('collectionstatus')
        item['collection_status'] = (cstatus_elem.get('listid') == '3') if cstatus_elem is not None else True

        try:
            item['quantity'] = int(comic_elem.findtext('quantity', '1') or 1)
        except ValueError:
            item['quantity'] = 1

        # Read status
        readit_elem = comic_elem.find('readit')
        if readit_elem is not None:
            item['readit'] = readit_elem.text == 'Yes'
        else:
            item['readit'] = False

        # Reading dates
        reading_dates = []
        for rd_elem in comic_elem.findall('readingdate'):
            rd = _parse_clz_date((rd_elem.text or '').strip())
            if rd:
                reading_dates.append(rd.isoformat())
        item['reading_dates'] = reading_dates

        # Personal / ownership
        owner_elem = comic_elem.find('owner')
        item['owner'] = owner_elem.findtext('displayname', '').strip() if owner_elem is not None else ''

        location_elem = comic_elem.find('location')
        item['location'] = (
            location_elem.findtext('displayname', '').strip()
            or (location_elem.text or '').strip()
        ) if location_elem is not None else ''

        item['purchase_price'] = comic_elem.findtext('purchaseprice', '').strip()

        store_elem = comic_elem.find('store')
        item['store'] = store_elem.findtext('displayname', '').strip() if store_elem is not None else comic_elem.findtext('store', '').strip()

        signees = [s.findtext('displayname', '').strip() for s in comic_elem.findall('signees/signee') if s.findtext('displayname')]
        item['signed_by'] = ', '.join(signees) if signees else ''

        if main is not None:
            item['notes'] = main.findtext('notes', '').strip()
            item['characters'] = main.findtext('characters', '').strip()
        else:
            item['notes'] = ''
            item['characters'] = ''

        # Dates
        dateadded_elem = comic_elem.find('dateadded')
        item['date_added'] = _parse_clz_date(
            dateadded_elem.findtext('date') if dateadded_elem is not None else None
        )
        lastmodified_elem = comic_elem.find('lastmodified')
        item['last_modified'] = _parse_clz_date(
            lastmodified_elem.findtext('date') if lastmodified_elem is not None else None
        )
        pd_elem = comic_elem.find('purchasedate')
        item['purchase_date'] = _parse_clz_date(pd_elem.text if pd_elem is not None else None)

        # ── Comic-specific type_metadata fields ───────────────────────────────
        seriesgroup_elem = comic_elem.find('seriesgroup')
        item['series_group'] = seriesgroup_elem.findtext('displayname', '').strip() if seriesgroup_elem is not None else ''

        tpb_elem = comic_elem.find('tradepaperback')
        item['tpb'] = (tpb_elem.get('boolvalue') == '1') if tpb_elem is not None else False

        wrap_elem = comic_elem.find('wraparoundcover')
        item['wraparound_cover'] = (wrap_elem.get('boolvalue') == '1') if wrap_elem is not None else False

        key_elem = comic_elem.find('iskeycomic')
        item['is_key_comic'] = (key_elem.get('listid') not in (None, '0')) if key_elem is not None else False

        keycats = [k.findtext('displayname', '').strip() for k in comic_elem.findall('keycategories/keycategory') if k.findtext('displayname')]
        item['key_category'] = ', '.join(keycats) if keycats else ''

        grade_elem = comic_elem.find('grade')
        item['grade'] = grade_elem.findtext('displayname', '').strip() if grade_elem is not None else ''

        slabbed_elem = comic_elem.find('slabbed')
        item['slabbed'] = (slabbed_elem.get('boolvalue') == '1') if slabbed_elem is not None else False

        comics.append(item)

    return comics


def _parse_movie_xml(root) -> List[Dict[str, Any]]:
    """Parse CLZ Movie Collector XML, keeping TV series as movie metadata."""
    items: List[Dict[str, Any]] = []
    movie_list = root.find('movielist')
    if movie_list is None:
        return items

    role_map = {
        'dfActor': 'actor',
        'dfDirector': 'director',
        'dfWriter': 'writer',
        'dfProducer': 'producer',
        'dfCinematography': 'cinematographer',
        'dfMusician': 'musician',
    }

    for elem in movie_list.findall('movie'):
        release_year = _parse_clz_year(elem.findtext('releasedate/year/displayname'))
        people: List[Dict[str, Any]] = []
        for credit in elem.findall('cast/star') + elem.findall('crew/crewmember'):
            role_id = credit.findtext('roleid', '').strip()
            role_type = role_map.get(role_id, 'contributor')
            people.append({
                'displayname': credit.findtext('person/displayname', '').strip(),
                'role_id': role_id,
                'role_label': role_type,
                'character_name': credit.findtext('character', '').strip() or None,
            })

        viewing_dates = [
            parsed.isoformat()
            for node in elem.findall('viewingdate')
            if (parsed := _parse_clz_date((node.text or '').strip()))
        ]
        studios = _list_displaynames(elem, 'studios/studio')
        genres = _list_displaynames(elem, 'genres/genre')
        formats = _list_displaynames(elem, 'formats/format')

        items.append({
            'index': _int_value(elem, 'index') or 0,
            'title': elem.findtext('title', '').strip(),
            'subtitle': elem.findtext('edition', '').strip(),
            'publication_year': release_year,
            'publisher': studios[0] if studios else elem.findtext('distributor', '').strip(),
            'language': _displayname_or_text(elem, 'language'),
            'country': _displayname_or_text(elem, 'country'),
            'format': ', '.join(formats) or _displayname_or_text(elem, 'package'),
            'genres': genres,
            'series': _displayname_or_text(elem, 'series'),
            'plot': elem.findtext('plot', '').strip(),
            'notes': elem.findtext('notes', '').strip(),
            'tags': elem.findtext('tags', '').strip(),
            'collection_status': _displayname_or_text(elem, 'collectionstatus') == 'In Collection',
            'quantity': _int_value(elem, 'quantity') or 1,
            'owner': _displayname_or_text(elem, 'owner'),
            'location': _displayname_or_text(elem, 'location'),
            'condition': _displayname_or_text(elem, 'condition'),
            'store': _displayname_or_text(elem, 'store'),
            'purchase_price': elem.findtext('purchaseprice', '').strip(),
            'purchase_date': _parse_clz_date(elem.findtext('purchasedate')),
            'rating': _int_value(elem, 'myrating') or 0,
            'readit': _bool_value(elem, 'seenit'),
            'reading_dates': viewing_dates,
            'links': _links(elem),
            'coverfront': elem.findtext('coverfront', '').strip() or elem.findtext('poster', '').strip(),
            'thumbfilepath': elem.findtext('thumbfilepath', '').strip(),
            'date_added': _parse_clz_date(elem.findtext('dateadded')),
            'last_modified': _parse_clz_date(elem.findtext('lastmodified')),
            'clz_source_id': elem.findtext('bpmovieid', '').strip(),
            'authors': [person for person in people if person['displayname']],
            'imdb_url': elem.findtext('imdburl', '').strip(),
            'imdb_rating': elem.findtext('imdbrating', '').strip(),
            'imdb_votes': _int_value(elem, 'imdbvotes'),
            'tmdb_id': elem.findtext('tmdbid', '').strip(),
            'runtime': _int_value(elem, 'runtime'),
            'release_year': release_year,
            'dvd_release_year': _parse_clz_year(elem.findtext('dvdreleasedate/year/displayname')),
            'audience_rating': _displayname_or_text(elem, 'audiencerating'),
            'screen_ratio': ', '.join(_list_displaynames(elem, 'ratios/ratio')),
            'color': elem.findtext('color', '').strip(),
            'hdr': elem.findtext('hdr', '').strip(),
            'nr_discs': len(elem.findall('discs/disc')) or None,
            'original_title': elem.findtext('originaltitle', '').strip(),
            'is_tv_series': _bool_value(elem, 'istvseries'),
            'episode_count': _int_value(elem, 'episodecount'),
            'studio': ', '.join(studios),
        })
    return items


def _parse_game_xml(root) -> List[Dict[str, Any]]:
    """Parse CLZ Game Collector XML (video games and gaming hardware)."""
    items: List[Dict[str, Any]] = []
    game_list = root.find('gamelist')
    if game_list is None:
        return items

    for elem in game_list.findall('game'):
        people: List[Dict[str, Any]] = []
        for credit in elem.findall('credits/*'):
            role_id = credit.findtext('roleid', '').strip()
            role_label = (
                credit.findtext('role', '').strip()
                or credit.findtext('role/displayname', '').strip()
                or 'contributor'
            )
            people.append({
                'displayname': credit.findtext('person/displayname', '').strip(),
                'role_id': role_id,
                'role_label': role_label.lower().replace('/', '_'),
            })

        completion_dates = [
            parsed.isoformat()
            for node in elem.findall('completiondate')
            if (parsed := _parse_clz_date((node.text or '').strip()))
        ]
        release_year = _parse_clz_year(elem.findtext('releasedate/year/displayname'))
        media_kind = _displayname_or_text(elem, 'gameshardware').lower() or (
            'hardware' if _bool_value(elem, 'hardware') else 'game'
        )

        items.append({
            'index': _int_value(elem, 'index') or 0,
            'title': elem.findtext('title', '').strip(),
            'subtitle': elem.findtext('subtitle', '').strip(),
            'publication_year': release_year,
            'publisher': _displayname_or_text(elem, 'publisher'),
            'language': _displayname_or_text(elem, 'language'),
            'format': _displayname_or_text(elem, 'format'),
            'genres': _list_displaynames(elem, 'genres/genre'),
            'series': _displayname_or_text(elem, 'series'),
            'plot': elem.findtext('description', '').strip(),
            'notes': elem.findtext('notes', '').strip(),
            'tags': elem.findtext('tags', '').strip(),
            'collection_status': _displayname_or_text(elem, 'collectionstatus') == 'In Collection',
            'quantity': _int_value(elem, 'quantity') or 1,
            'owner': _displayname_or_text(elem, 'owner'),
            'location': _displayname_or_text(elem, 'location'),
            'condition': _displayname_or_text(elem, 'condition'),
            'store': _displayname_or_text(elem, 'store'),
            'purchase_price': elem.findtext('purchaseprice', '').strip(),
            'purchase_date': _parse_clz_date(elem.findtext('purchasedate')),
            'rating': _int_value(elem, 'myrating') or 0,
            'readit': _bool_value(elem, 'completed'),
            'reading_dates': completion_dates,
            'links': _links(elem),
            'coverfront': elem.findtext('coverfront', '').strip(),
            'thumbfilepath': elem.findtext('thumbfilepath', '').strip(),
            'date_added': _parse_clz_date(elem.findtext('dateadded')),
            'last_modified': _parse_clz_date(elem.findtext('lastmodified')),
            'clz_source_id': elem.findtext('bpgameid', '').strip(),
            'authors': [person for person in people if person['displayname']],
            'isbn': elem.findtext('upc', '').strip(),
            'platform': _displayname_or_text(elem, 'platform'),
            'clz_platform_id': elem.findtext('clzplatformid', '').strip(),
            'developer': _displayname_or_text(elem, 'developer'),
            'audience_rating': _displayname_or_text(elem, 'audiencerating'),
            'review_rating': _int_value(elem, 'reviewrating'),
            'nr_disks': _int_value(elem, 'nrdisks'),
            'multiplayer': _displayname_or_text(elem, 'multiplayer'),
            'region': _displayname_or_text(elem, 'region'),
            'is_hardware': media_kind == 'hardware',
            'media_kind': media_kind,
            'hardware_category': _displayname_or_text(elem, 'hardwarecategory'),
            'upc': elem.findtext('upc', '').strip(),
            'description': elem.findtext('description', '').strip(),
        })
    return items


def _music_people(elem) -> List[Dict[str, Any]]:
    people: List[Dict[str, Any]] = []
    containers = (
        ('artists/artist', 'album_artist'),
        ('composers/composer', 'composer'),
        ('conductors/conductor', 'conductor'),
        ('musicians/musician', 'musician'),
    )
    for path, role in containers:
        for person in elem.findall(path):
            name = person.findtext('displayname', '').strip()
            if name:
                people.append({
                    'displayname': name,
                    'role_id': '',
                    'role_label': role,
                })
    return people


def _music_tracks(elem) -> List[Dict[str, Any]]:
    tracks: List[Dict[str, Any]] = []
    for disc_position, disc in enumerate(elem.findall('details/detail'), start=1):
        disc_number = _int_value(disc, 'index') or disc_position
        for track_position, track in enumerate(disc.findall('details/detail'), start=1):
            tracks.append({
                'disc': disc_number,
                'track': _int_value(track, 'index') or track_position,
                'title': track.findtext('title', '').strip(),
                'length_seconds': _int_value(track, 'lengthsecs'),
                'artists': _list_displaynames(track, 'artists/artist'),
            })
    return tracks


def _parse_music_xml(root) -> List[Dict[str, Any]]:
    """Parse legacy/current Music Collector XML using its stable musicinfo hierarchy."""
    items: List[Dict[str, Any]] = []
    music_list = root.find('musiclist')
    if music_list is None:
        return items

    for elem in music_list.findall('music'):
        release_year = _parse_clz_year(elem.findtext('releasedate/year/displayname'))
        original_release_year = _parse_clz_year(elem.findtext('origreleasedate/year/displayname'))
        recording_year = _parse_clz_year(elem.findtext('recordingdate/year/displayname'))
        artists = _list_displaynames(elem, 'artists/artist')
        tracks = _music_tracks(elem)

        items.append({
            'index': _int_value(elem, 'index') or 0,
            'title': elem.findtext('title', '').strip(),
            'publication_year': release_year,
            'publisher': _displayname_or_text(elem, 'label'),
            'country': _displayname_or_text(elem, 'country'),
            'format': _displayname_or_text(elem, 'format'),
            'genres': _list_displaynames(elem, 'genres/genre'),
            'notes': elem.findtext('notes', '').strip(),
            'tags': elem.findtext('tags', '').strip(),
            'collection_status': _displayname_or_text(elem, 'collectionstatus') == 'In Collection',
            'quantity': _int_value(elem, 'quantity') or 1,
            'owner': _displayname_or_text(elem, 'owner'),
            'location': _displayname_or_text(elem, 'location'),
            'condition': _displayname_or_text(elem, 'condition'),
            'store': _displayname_or_text(elem, 'store'),
            'purchase_price': elem.findtext('purchaseprice', '').strip(),
            'purchase_date': _parse_clz_date(elem.findtext('purchasedate/date') or elem.findtext('purchasedate')),
            'rating': _int_value(elem, 'rating') or 0,
            'links': _links(elem),
            'coverfront': elem.findtext('coverfront', '').strip(),
            'thumbfilepath': elem.findtext('thumbfilepath', '').strip(),
            'date_added': _parse_clz_date(elem.findtext('dateadded')),
            'last_modified': _parse_clz_date(elem.findtext('lastmodified')),
            'clz_source_id': elem.findtext('bpalbumid', '').strip(),
            'authors': _music_people(elem),
            'album_artist': ', '.join(artists),
            'label': _displayname_or_text(elem, 'label'),
            'catalog_number': elem.findtext('labelnumber', '').strip(),
            'packaging': _displayname_or_text(elem, 'packaging'),
            'length_seconds': _int_value(elem, 'lengthsecs'),
            'disc_count': _int_value(elem, 'nrdiscs'),
            'track_count': _int_value(elem, 'nrtracks'),
            'original_release_year': original_release_year,
            'recording_year': recording_year,
            'live': _bool_value(elem, 'live'),
            'sound': _displayname_or_text(elem, 'sounds'),
            'spar_code': _displayname_or_text(elem, 'spars'),
            'vinyl_color': elem.findtext('vinylcolor', '').strip(),
            'vinyl_weight': elem.findtext('vinylweight', '').strip(),
            'rpm': elem.findtext('rpm', '').strip(),
            'upc': elem.findtext('upc', '').strip(),
            'tracks_json': json.dumps(tracks, ensure_ascii=False),
        })
    return items
