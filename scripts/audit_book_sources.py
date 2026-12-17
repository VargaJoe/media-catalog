"""Read-only, bounded live OSZK audit against a real catalog. No app imports/migrations.

Reports contain private catalog metadata: keep output under ignored artifacts/.
Run explicitly; this is not an automated test or an enrichment writer.
"""
import argparse
import hashlib
import json
import random
import re
import socket
import sqlite3
import time
from collections import Counter
from contextlib import closing
from datetime import datetime, timezone
from pathlib import Path


def isbn_key(value):
    value = re.sub(r"[^0-9X]", "", (value or "").upper())
    if len(value) == 10 and value[:9].isdigit():
        digits = [10 if c == "X" else int(c) for c in value]
        if sum((10 - i) * n for i, n in enumerate(digits)) % 11:
            return None
        base = "978" + value[:9]
        return base + str((-sum(int(c) * (1 if i % 2 == 0 else 3)
                                for i, c in enumerate(base))) % 10)
    if len(value) == 13 and value.isdigit() and value.startswith(("978", "979")):
        if sum(int(c) * (1 if i % 2 == 0 else 3) for i, c in enumerate(value)) % 10 == 0:
            return value
    return None


def absent(value):
    return value is None or str(value).strip() == ""


def load_catalog(path):
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as conn:
        conn.execute("PRAGMA query_only=ON")
        conn.row_factory = sqlite3.Row
        fields = "id,title,isbn,publisher,publication_year,language,format,pages,width,height,genre"
        rows = [dict(r) for r in conn.execute(
            f"SELECT {fields} FROM media_items WHERE media_type='book' ORDER BY id")]
        authors = {}
        for r in conn.execute("SELECT ip.item_id,p.name FROM item_people ip JOIN people p "
                              "ON p.id=ip.person_id WHERE lower(ip.role_type)='author' ORDER BY ip.id"):
            authors.setdefault(r[0], []).append(r[1])
        for row in rows:
            row["authors"] = authors.get(row["id"], [])
            row["normalized_isbn"] = isbn_key(row["isbn"])
        return rows


def select_sample(rows):
    rng = random.Random(20260927)
    used = set()
    result = []
    groups = [
        ("hu_missing_pages", 2, lambda r: r["language"] == "Hungarian" and
         r["normalized_isbn"] and absent(r["pages"])),
        ("hu_missing_dimensions", 1, lambda r: r["language"] == "Hungarian" and
         r["normalized_isbn"] and (absent(r["height"]) or absent(r["width"]))),
    ]
    for group, count, predicate in groups:
        pool = [r for r in rows if r["id"] not in used and predicate(r)]
        for row in rng.sample(pool, min(count, len(pool))):
            used.add(row["id"])
            result.append({"group": group, "current": row})
    return result


def decode_record(raw):
    from pymarc import MARCReader
    if isinstance(raw, str):
        raw = raw.encode("latin1")
    record = next(MARCReader(raw, to_unicode=True, force_utf8=True, utf8_handling="replace"), None)
    if record is None:
        raise ValueError("Unparseable MARC record")

    def values(tag, code):
        return [v for f in record.get_fields(tag) for v in f.get_subfields(code)]

    result = {"record_id": record["001"].data if record["001"] else None,
              "isbn": values("020", "a"), "title": values("245", "a"),
              # Older HUNMARC records split surname ($a) and given names ($j).
              "authors": [" ".join(f.get_subfields("a", "j")) for f in record.get_fields("100")],
              "publisher": values("260", "b") + values("264", "b"),
              "publication_year_raw": values("260", "c") + values("264", "c"),
              "pages_raw": values("300", "a"), "dimensions_raw": values("300", "c"),
              "language": values("041", "a"), "edition": values("250", "a"),
              "source_url": "https://nektar.oszk.hu/", "source_database": "tagetes2.oszk.hu:1616/ANY",
              "marc_evidence": [str(f) for f in record.get_fields(
                  "001", "020", "041", "100", "245", "250", "260", "264", "300")]}
    result["isbn_keys"] = list(filter(None, [isbn_key(v.split("(")[0]) for v in result["isbn"]]))
    return result


def search_one(row):
    from PyZ3950 import zoom
    key = row["normalized_isbn"]
    # This small live probe sends ISBNs only, never titles or other catalog fields.
    if not key:
        return {"status": "invalid_isbn", "records": []}
    query = '@attr 1=7 "' + re.sub(r"[^0-9X]", "", row["isbn"].upper()) + '"'
    connection = None
    try:
        connection = zoom.Connection("tagetes2.oszk.hu", 1616)
        connection.databaseName = "ANY"
        connection.preferredRecordSyntax = "USMARC"
        connection.elementSetName = "F"
        hits = connection.search(zoom.Query("PQF", query))
        records = [decode_record(hits[i].data) for i in range(min(len(hits), 10))]
        matched = [r for r in records if key and key in r["isbn_keys"]]
        return {"status": "exact_isbn_candidates" if matched else
                "title_candidates_unverified" if records and not key else "no_exact_match",
                "query": query, "total_hits": len(hits), "truncated": len(hits) > 10,
                "records": records, "exact_isbn_records": len(matched)}
    except Exception as exc:
        return {"status": "error", "error": type(exc).__name__ + ": " + str(exc)[:250], "records": []}
    finally:
        if connection:
            connection.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--database", type=Path, default=Path("library.db"))
    parser.add_argument("--output", type=Path, default=Path("artifacts/source-audit/oszk-local.json"))
    parser.add_argument("--live", action="store_true", help="Send at most 3 ISBN searches, sequentially, >=5s apart; no retries")
    args = parser.parse_args()
    database = args.database.resolve()
    before = hashlib.sha256(database.read_bytes()).hexdigest()
    rows = load_catalog(database)
    report = {"created_at": datetime.now(timezone.utc).isoformat(), "database_sha256_before": before,
              "book_count": len(rows), "languages": dict(Counter(r["language"] for r in rows)),
              "missing": {k: sum(absent(r[k]) for r in rows) for k in
                          ("isbn", "publisher", "publication_year", "language", "format", "pages", "width", "height", "genre")},
              "missing_linked_authors": sum(not r["authors"] for r in rows),
              "invalid_nonempty_isbn": sum(not absent(r["isbn"]) and not r["normalized_isbn"] for r in rows),
              "sample_method": "seed 20260927; disjoint targeted strata, not a representative coverage estimate",
              "sample": select_sample(rows), "live": args.live}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    socket.setdefaulttimeout(8)
    if args.live:
        for index, entry in enumerate(report["sample"]):
            if index:
                time.sleep(5)
            entry["result"] = search_one(entry["current"])
            print(index + 1, entry["current"]["id"], entry["result"]["status"], flush=True)
            args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    report["database_sha256_after"] = hashlib.sha256(database.read_bytes()).hexdigest()
    report["database_unchanged"] = before == report["database_sha256_after"]
    report["status_counts"] = dict(Counter(e.get("result", {}).get("status", "not_run") for e in report["sample"]))
    args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding="utf-8")
    print(json.dumps({k: v for k, v in report.items() if k != "sample"}, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
