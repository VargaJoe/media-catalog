"""Optional OSZK HUNMARC lookup with one query and per-connection timeouts."""
import codecs
import re
import socket
import time

from infrastructure.external_book_search import BookSearchResult, _book_result

try:
    from PyZ3950 import zoom, z3950
    from pymarc import MARCReader
except ImportError:
    zoom = None
    MARCReader = None

OSZK_HOST = "tagetes2.oszk.hu"
OSZK_PORT = 1616
OSZK_DATABASE = "ANY"
OSZK_CATALOG_URL = "https://nektar.oszk.hu/"
OSZK_TIMEOUT_SECONDS = 15


def oszk_available():
    return zoom is not None and MARCReader is not None


def _isbn(value):
    """Return checksum-validated normalized ISBN, preserving its 10/13 form."""
    if not isinstance(value, str) or not re.fullmatch(r"[0-9Xx\s-]+", value):
        return None
    value = re.sub(r"[\s-]", "", value).upper()
    if re.fullmatch(r"[0-9]{9}[0-9X]", value):
        digits = [int(c) if c != "X" else 10 for c in value]
        return value if sum((10 - i) * digit for i, digit in enumerate(digits)) % 11 == 0 else None
    if re.fullmatch(r"97[89][0-9]{10}", value):
        return value if sum(int(c) * (1 if i % 2 == 0 else 3) for i, c in enumerate(value)) % 10 == 0 else None
    return None


def _isbn_key(value):
    value = _isbn(value)
    if value and len(value) == 10:
        prefix = "978" + value[:9]
        return prefix + str((-sum(int(c) * (1 if i % 2 == 0 else 3) for i, c in enumerate(prefix))) % 10)
    return value


def _quote(value):
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"').replace("\r", " ").replace("\n", " ") + '"'


def _query(title, author, isbn):
    if isbn:
        normalized = _isbn(isbn)
        if not normalized:
            raise ValueError("OSZK ISBN must be a valid ISBN-10 or ISBN-13 with a correct checksum")
        return f"@attr 1=7 {_quote(normalized)}"
    clauses = [f"@attr 1={attribute} {_quote(value.strip())}" for attribute, value in ((4, title), (1003, author))
               if value and value.strip()]
    return "@and " + " ".join(clauses) if len(clauses) == 2 else (clauses[0] if clauses else None)


def _values(record, tag, code):
    return [value for field in record.get_fields(tag) for value in field.get_subfields(code) if value]


def _first(record, tag, code):
    return next(iter(_values(record, tag, code)), None)


def _clean(value):
    return value.strip().rstrip(" /:;,") if value else None


def _name(field):
    surname, given = _clean(field.get("a")), _clean(field.get("j"))
    return f"{surname}, {given}" if surname and given else surname


def _evidence(fields, codes):
    """Keep only the subfields behind a proposal, with a bounded display size."""
    lines = []
    for field in fields:
        if field.is_control_field():
            lines.append(str(field))
        else:
            values = "".join(f"${subfield.code}{subfield.value}" for subfield in field.subfields
                             if subfield.code in codes)
            if values:
                lines.append(f"={field.tag}  {''.join(field.indicators)}{values}")
    text = "\n".join(lines)
    suffix = " … (további adatok a teljes rekordban)"
    return text if len(text) <= 2000 else text[:2000 - len(suffix)] + suffix


# HUNMARC 700$4 uses textual role labels/abbreviations; accept the explicit
# MARC relator codes too. A bare 700 name does not identify a contributor role.
# https://www.ki.oszk.hu/sites/default/files/dokumentumtar/hunmarc.pdf pp.160–161
# https://www.loc.gov/marc/relators/relaterm.html
_ROLE_FIELDS = {
    "aut": "authors", "author": "authors", "szerző": "authors", "szerz": "authors",
    "társszerző": "authors", "coauthor": "authors",
    "trl": "translators", "translator": "translators", "fordító": "translators", "ford": "translators",
    "ill": "illustrators", "illustrator": "illustrators", "illusztrátor": "illustrators",
    "edt": "editors", "editor": "editors", "szerkesztő": "editors", "szerk": "editors",
    "cov": "cover_artists", "cover designer": "cover_artists", "borítótervező": "cover_artists",
    "borítórajzoló": "cover_artists", "borítóillusztrátor": "cover_artists",
}


def _series_value(value):
    value = _clean(value)
    return value.strip("() ") if value else None


def _linked_series_value(value):
    value = _series_value(value)
    match = re.fullmatch(r"(.+?)\s+(?:ISSN\s+)?([0-9]{4}-[0-9]{3}[0-9Xx])", value or "", re.IGNORECASE)
    if match:
        digits = [10 if char.upper() == "X" else int(char) for char in match.group(2) if char != "-"]
        if sum((8 - index) * digit for index, digit in enumerate(digits)) % 11 == 0:
            return _series_value(match.group(1))
    return value


def _parse_record(record, requested_isbn=None):
    identifiers = []
    for value in _values(record, "020", "a"):
        match = re.match(r"[0-9Xx\s-]+", value)
        normalized = _isbn(match.group(0)) if match else None
        if normalized:
            identifiers.append(normalized)
    if requested_isbn and _isbn_key(requested_isbn) not in {_isbn_key(value) for value in identifiers}:
        return None
    title = _clean(_first(record, "245", "a"))
    linked_part = None
    # HUNMARC component records can carry their title only in 787, together
    # with a volume number (e.g. Vadvirágok 2., OSZK 000000611100). Restrict
    # this to a single identified component link; unrelated-work titles must
    # never stand in for the searched edition's title.
    if record.leader[7] in ("a", "d"):
        links = record.get_fields("787")
        if len(links) == 1 and links[0].get("t") and links[0].get("v") and links[0].get("w"):
            linked_part = links[0]
            if not title:
                title = _clean(linked_part.get("t"))
    if not title:
        return None

    # Store the complete human-readable MARC record once. Never silently cut
    # a record to fit the provenance limit or offer it as a catalog extras value.
    raw_record = str(record)
    if len(raw_record) > 20000:
        return None
    control = record.get_fields("001")
    record_id = control[0].data if control else None
    details = {"record_id": record_id, "database": f"{OSZK_HOST}:{OSZK_PORT}/{OSZK_DATABASE}",
               "raw_record": raw_record, "field_evidence": {}, "notes": []}

    def evidence(name, fields, codes):
        value = _evidence(fields, codes)
        if value:
            details["field_evidence"][name] = value

    def note(name, label, value, reason):
        notes = details["notes"]
        if len(notes) >= 29:
            if len(notes) == 29:
                notes.append({"field": "source_record", "label": "További forrásadatok",
                              "value": "További értékek találhatók a teljes MARC rekordban.",
                              "reason": "A külön felsorolt megjegyzések száma elérte a megjelenítési korlátot."})
            return
        suffix = " … (további adatok a teljes rekordban)"
        value = value if len(value) <= 2000 else value[:2000 - len(suffix)] + suffix
        notes.append({"field": name, "label": label, "value": value, "reason": reason})

    if not _first(record, "245", "a"):
        evidence("title", [linked_part], "tvw")
    else:
        evidence("title", record.get_fields("245"), "a")
    evidence("subtitle", record.get_fields("245"), "b")
    contributors = {name: [] for name in ("authors", "translators", "illustrators", "editors", "cover_artists")}
    contributor_fields = {name: [] for name in contributors}
    for field in record.get_fields("100"):
        name = _name(field)
        if name:
            contributors["authors"].append(name)
            contributor_fields["authors"].append(field)
    unknown_contributors = []
    for field in record.get_fields("700"):
        name = _name(field)
        if not name:
            continue
        roles = {_ROLE_FIELDS.get(value.strip(" .:;,").casefold()) for value in field.get_subfields("e", "4")}
        roles.discard(None)
        # Analytic/linked-work entries do not establish a role for this whole book.
        if roles and not field.get("t") and not field.get("8") and field.indicators[1] != "2":
            for role in roles:
                contributors[role].append(name)
                contributor_fields[role].append(field)
        else:
            unknown_contributors.append(name)
    if unknown_contributors:
        note("contributors", "További közreműködők", "; ".join(dict.fromkeys(unknown_contributors)),
             "A személyek szerepe ennél a könyvnél nem egyértelmű; a teljes rekordban ellenőrizhető.")
    for name in contributors:
        contributors[name] = list(dict.fromkeys(contributors[name]))
        evidence(name, contributor_fields[name], "aje4")

    series_fields = record.get_fields("490", "440") or record.get_fields("830")
    series_values = list(dict.fromkeys(_series_value(value) for field in series_fields
                                      for value in field.get_subfields("a") if _series_value(value)))
    volume_values = list(dict.fromkeys(_series_value(value) for field in series_fields
                                      for value in field.get_subfields("v") if _series_value(value)))
    series = series_values[0] if len(series_values) == 1 else None
    issue_no = _clean(linked_part.get("v")) if linked_part else (
        volume_values[0] if series and len(volume_values) == 1 else None)
    if linked_part and not series_fields:
        # HUNMARC 787$k describes the linked multi-volume work's series. Keep
        # that origin visible and remove only a checksum-valid trailing ISSN.
        series_values = list(dict.fromkeys(_linked_series_value(value)
                                          for value in linked_part.get_subfields("k") if value))
        series = series_values[0] if len(series_values) == 1 else None
        if series:
            evidence("series", [linked_part], "kw")
            note("series", "Sorozat forrása", series,
                 "A sorozat a többkötetes mű kapcsolt rekordjából származik; a kiadói adatait külön kell ellenőrizni.")
    elif series:
        evidence("series", series_fields, "anpxv")
    if issue_no:
        evidence("issue_no", [linked_part] if linked_part else series_fields, "vw")
    if len(series_values) > 1:
        note("series", "Több sorozat", "; ".join(series_values), "Több sorozati adat nem vonható össze egyetlen sorozatmezőbe.")
    if not linked_part and len(volume_values) > 1:
        note("issue_no", "Több kötetjelzés", "; ".join(volume_values), "Nem választható ki egyetlen kötetjelzés.")

    original_title = original_subtitle = None
    uniform = record.get_fields("130", "240")
    if (len(uniform) == 1 and (uniform[0].get("i") or uniform[0].get("l"))
            and not record.get_fields("243", "730") and not any(uniform[0].get(code) for code in ("k", "n", "p", "8"))):
        # HUNMARC 240$i explicitly denotes the translation language; $l
        # denotes a translation also containing the original (spec pp.90–91).
        original_title = _clean(uniform[0].get("a"))
        original_subtitle = _clean(uniform[0].get("b"))
        evidence("original_title", uniform, "ail")
        evidence("original_subtitle", uniform, "b")
    elif uniform:
        note("original_title", "Egységesített cím", _evidence(uniform, "abilknp"),
             "A besorolási cím alapján az eredeti cím nem állapítható meg egyértelműen.")

    subjects = []
    subject_fields = []
    for field in record.get_fields("650", "651"):
        if not field.get("a"):
            continue
        terms = [_clean(subfield.value).rstrip(".") for subfield in field.subfields
                 if subfield.code in "avxyz" and _clean(subfield.value)]
        if terms:
            subjects.append(" — ".join(terms))
            subject_fields.append(field)
    subjects_value = "; ".join(dict.fromkeys(subjects)) or None
    if subjects_value:
        evidence("subjects", subject_fields, "avxyz")

    page_values = list(dict.fromkeys(_values(record, "300", "a")))
    raw_pages = page_values[0] if len(page_values) == 1 else None
    page_match = re.fullmatch(r"\s*([0-9]+)\s*(?:p\.?|old\.?)\s*", raw_pages or "", re.IGNORECASE)
    pages = int(page_match.group(1)) if page_match and int(page_match.group(1)) > 0 else None
    evidence("pages", record.get_fields("300"), "a")
    if page_values and pages is None:
        note("pages", "Összetett terjedelem", "; ".join(page_values),
             "A terjedelem nem egyetlen oldalszámot jelöl; kézi ellenőrzést igényel.")
    language_codes = []
    for value in _values(record, "041", "a"):
        if re.fullmatch(r"(?:[a-z]{3})+", value):
            language_codes.extend(value[i:i + 3] for i in range(0, len(value), 3))
    language_names = {"hun": "Hungarian", "eng": "English", "ger": "German", "fre": "French", "ita": "Italian", "spa": "Spanish", "rus": "Russian", "jpn": "Japanese"}
    languages = list(dict.fromkeys(language_names.get(code, code) for code in language_codes))
    original_values = _values(record, "041", "h")
    original_language = None
    if original_values:
        # HUNMARC p.74 uses h for original AND intermediary languages;
        # even a single code does not establish which meaning applies.
        evidence("original_language", record.get_fields("041"), "h")
        note("original_language", "Eredeti vagy közvetítő nyelv", "; ".join(original_values),
             "A HUNMARC 041$h az eredeti és a közvetítő nyelvet is jelölheti; ebből önmagában nem határozható meg az eredeti nyelv.")
    bindings = {_clean(value).casefold() for value in _values(record, "020", "j") if _clean(value)}
    binding = {"fűzött": "Softcover", "kötött": "Hardcover"}.get(next(iter(bindings))) if len(bindings) == 1 else None
    # In MARC21's 264, only publication statements (second indicator 1)
    # describe this edition's publisher/year; copyright/manufacture do not.
    imprint_fields = record.get_fields("260") or [field for field in record.get_fields("264") if field.indicators[1] == "1"]
    year_values = list(dict.fromkeys(value for field in imprint_fields for value in field.get_subfields("c") if value))
    year_raw = year_values[0] if len(year_values) == 1 else None
    # A lone copyright/approximate year is still not a stated publication year.
    exact_year = re.fullmatch(r"\s*([12][0-9]{3})\s*[.,]?\s*", year_raw or "")
    publication_year = int(exact_year.group(1)) if exact_year else None
    if year_values and publication_year is None:
        note("publication_year", "Megjelenési év leírása", "; ".join(year_values),
             "A leírás több évet, becsült évet vagy szerzői jogi dátumot is jelölhet; kézi ellenőrzést igényel.")
    for field in record.get_fields("264"):
        if field.indicators[1] != "1" and field.get("c"):
            note("publication_year", "Egyéb keltezés", field.get("c"),
                 "Ez a keltezés nem megjelenési adat, ezért nem kerül a megjelenési év mezőbe.")
    dimensions = _values(record, "300", "c")
    height = dimensions[0] if len(set(dimensions)) == 1 else None
    for value in dict.fromkeys(dimensions):
        note("height", "Könyvtári méretleírás", value,
             "Katalogizálási méretleírás, nem pontos milliméteres mérés; a példányon ellenőrizhető.")
    for name, tags, codes in (("isbn", ("020",), "a"), ("format", ("020",), "j"),
                              ("language", ("041",), "a"), ("edition", ("250",), "a"),
                              ("printed_by", ("260",), "f"), ("height", ("300",), "c")):
        evidence(name, record.get_fields(*tags), codes)
    evidence("publication_year", imprint_fields, "c")
    evidence("publisher", imprint_fields, "b")
    return _book_result(
        title=title, subtitle=_clean(_first(record, "245", "b")), **contributors,
        publisher=_clean(next((value for field in imprint_fields for value in field.get_subfields("b") if value), None)),
        publication_year=publication_year,
        isbn=_isbn(requested_isbn) if requested_isbn else next(iter(identifiers), None),
        language="; ".join(languages) or None, edition=_clean(_first(record, "250", "a")),
        subjects=subjects_value, series=series, issue_no=issue_no,
        original_title=original_title, original_subtitle=original_subtitle,
        original_language=original_language,
        pages=pages, format=binding, height=height,
        printed_by=_clean(_first(record, "260", "f")), extras=None, source_details=details,
        source="oszk", source_id=record_id, source_urls=[OSZK_CATALOG_URL],
        edition_match="exact_isbn" if requested_isbn else "unverified",
    )


class _DeadlineSocket:
    """Own one socket and bound all its I/O by the same deadline."""
    def __init__(self):
        self.socket = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        self.deadline = time.monotonic() + OSZK_TIMEOUT_SECONDS

    def _call(self, operation, *args):
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("OSZK connection timeout")
        self.socket.settimeout(remaining)
        try:
            return getattr(self.socket, operation)(*args)
        except TimeoutError:
            raise TimeoutError("OSZK connection timeout") from None

    def connect(self, address):
        return self._call("connect", address)

    def send(self, data):
        self._call("sendall", data)
        return len(data)

    def recv(self, size):
        return self._call("recv", size)

    def close(self):
        self.socket.close()


if zoom is not None:
    class _TimedClient(z3950.Client):
        """Minimal unauthenticated SDK handshake using an owned timed socket.

        PyZ3950 Client.__init__ does not expose socket injection or timeout;
        Conn.__init__ does. Keep protocol encoding and all transactions in SDK.
        """
        def __init__(self, host, port):
            self._owned_socket = _DeadlineSocket()
            z3950.Conn.__init__(self, sock=self._owned_socket,
                               ConnectionError=zoom.ConnectionError,
                               ProtocolError=zoom.ProtocolError,
                               UnexpectedCloseError=zoom.UnexpectedCloseError)
            try:
                self.sock.connect((host, port))
                request = z3950.make_initreq(
                    ["namedResultSets"], v3=z3950.Z3950_VERS == 3,
                    negotiate_charset=True,
                    preferredMessageSize=262144, maximumRecordSize=131072,
                    implementationId="media-catalog", implementationName="OSZK lookup")
                proposal = z3950.CharsetNegotReq(["utf-8"], None, False)
                z3950.set_charset_negot(request, proposal.pack_proposal(), z3950.Z3950_VERS == 3)
                self.initresp = self.transact(("initRequest", request), "initResponse")
                self.v3_flag = self.initresp.protocolVersion["version_3"]
                negotiated = z3950.get_charset_negot(self.initresp)
                records_in_charset = False
                if negotiated is not None:
                    response = z3950.CharsetNegotResp()
                    response.unpack_negot_resp(negotiated)
                    if response.charset not in (None, "utf-8"):
                        raise zoom.ProtocolError("OSZK did not select the proposed UTF-8 charset")
                    records_in_charset = response.records_in_charsets
                # OSZK query text uses UTF-8 even if the target omits a
                # negotiation response. MARC remains an opaque OCTET STRING.
                self.set_codec("utf-8", records_in_charset)
                # This SDK's Python 3 decoder passes a one-char-per-byte str
                # into codecs that expect bytes. Adapt only GeneralString.
                codec = codecs.lookup("utf-8")
                self.decode_ctx.set_codec(z3950.asn1.GeneralString,
                                          (codec.encode, lambda value: codec.decode(value.encode("latin1"))))
                self.search_results = {}
                self.max_to_request = 5
                self.default_recordSyntax = z3950.Z3950_RECSYN_USMARC_ov
            except Exception:
                self._owned_socket.close()
                raise

    class _TimedConnection(zoom.Connection):
        def connect(self):
            self._resultSetCtr += 1
            self._lastConnectCtr = self._resultSetCtr
            if self._cli is not None:
                return
            self._cli = _TimedClient(self.host, self.port)
            self.namedResultSets = self._cli.get_option("namedResultSets")

        def close(self):
            if self._cli is not None:
                self._cli._owned_socket.close()
else:
    _TimedConnection = None


def _utf8_query(query):
    request = zoom.Query("PQF", query)

    def encode_terms(rpn):
        kind, value = rpn
        if kind == "rpnRpnOp":
            encode_terms(value.rpn1)
            encode_terms(value.rpn2)
        elif kind == "op" and value[0] == "attrTerm":
            clause = value[1]
            kind, text = clause.term
            if kind == "general":
                # SDK charset negotiation covers GeneralString only. RPN
                # general terms are OCTET STRING and need explicit bytes;
                # changing the global octet codec would corrupt MARC records.
                clause.term = (kind, text.encode("utf-8"))

    encode_terms(request.query[1].rpn)
    return request


def search_oszk(title=None, author=None, isbn=None, limit=5) -> list[BookSearchResult]:
    limit = max(0, min(limit, 5))
    query = _query(title, author, isbn)
    if not query or not limit:
        return []
    if not oszk_available():
        raise RuntimeError("OSZK search requires PyZ3950 and pymarc")
    connection = _TimedConnection(OSZK_HOST, OSZK_PORT, connect=False)
    try:
        connection.databaseName = OSZK_DATABASE
        connection.preferredRecordSyntax = "USMARC"
        connection.elementSetName = "F"
        connection.presentChunk = limit
        connection.connect()
        records = connection.search(_utf8_query(query))
        results = []
        for index in range(min(limit, len(records))):
            raw = records[index].data
            # PyZ3950 decodes ASN.1 octet strings into one-character-per-byte
            # strings. Restore the original MARC bytes before UTF-8 decoding.
            if isinstance(raw, str):
                raw = raw.encode('latin1')
            if not isinstance(raw, (bytes, bytearray)):
                continue
            record = next(MARCReader(raw, to_unicode=True, force_utf8=True), None)
            if record is not None:
                result = _parse_record(record, isbn)
                if result is not None:
                    results.append(result)
        return results
    finally:
        connection.close()
