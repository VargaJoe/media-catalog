"""Reproducible, disposable SQLite tracking workload; never opens a user catalog.

Run from the project root (PYTHONPATH=src):
  .venv/Scripts/python.exe tests/tracking_performance.py

The default workload has 10,000 mixed-media inventory items, 100,000 usage
records (half history entries, half absolute checkpoints), one cycle per item,
100 personal lists and 10,000 memberships. A hot target owns 10,000 of the
records so its bounded details and aggregate queries also get exercised.

Measurements cover repository reads plus JSON serialization. They do not
measure HTTP, rendering, startup of a packaged client, or a physical phone.
First-call timings follow fixture construction and are not OS cold-cache tests.
The fixture database and JSON evidence are retained in ignored .build/performance.
"""
from __future__ import annotations

import argparse
from collections import Counter
from contextlib import closing
from datetime import date, datetime, timedelta, timezone
import hashlib
import json
from pathlib import Path
import platform
import sqlite3
import statistics
import subprocess
import sys
from time import perf_counter
from unittest.mock import patch
from uuid import NAMESPACE_URL, uuid4, uuid5

from infrastructure.sqlite_item_repository import SQLiteItemRepository
from infrastructure.sqlite_tracking_repository import SQLiteTrackingRepository
from infrastructure.tracking_schema import SCHEMA_VERSION, install_tracking


PROJECT = Path(__file__).resolve().parents[1]
OUTPUT_ROOT = PROJECT / ".build" / "performance"
MEDIA = ("book", "comic", "movie", "game", "music", "board_game")
UNITS = {"book": "page", "comic": "page", "movie": "minute", "game": "percent",
         "music": "track", "board_game": "session"}
UNKNOWN = {"precision": "unknown", "value": None, "timezone": None}
CREATED = "2026-01-01T00:00:00+00:00"


def encoded(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False)


def identity(value):
    return str(uuid5(NAMESPACE_URL, "media-catalog-performance/" + value))


def timed(function, *args, **kwargs):
    start = perf_counter()
    result = function(*args, **kwargs)
    return result, round((perf_counter() - start) * 1000, 3)


def measure_read(function, validate):
    result, repository_ms = timed(function)
    payload, serialization_ms = timed(lambda: encoded(result).encode("utf-8"))
    validate(result)
    return {"repository_ms": repository_ms, "serialization_ms": serialization_ms,
            "total_ms": round(repository_ms + serialization_ms, 3), "payload_bytes": len(payload)}, result


def summarize(samples):
    values = sorted(sample["total_ms"] for sample in samples)
    return {"samples": samples, "median_ms": round(statistics.median(values), 3),
            "min_ms": min(values), "max_ms": max(values)}


def checked_page(page, expected_total, page_size, offset=0):
    assert page["total"] == expected_total, (page["total"], expected_total)
    assert page["limit"] == page_size and page["offset"] == offset
    assert len(page["items"]) == min(page_size, max(0, expected_total - offset))
    ids = [row["id"] for row in page["items"]]
    assert len(set(ids)) == len(ids), "A page contains duplicate records"


def git_value(*args):
    completed = subprocess.run(["git", *args], cwd=PROJECT, capture_output=True, text=True, check=False)
    return completed.stdout.strip() if completed.returncode == 0 else None


def source_evidence():
    paths = ("src/domain/tracking.py", "src/infrastructure/sqlite_tracking_repository.py",
             "src/infrastructure/tracking_schema.py", "src/infrastructure/sqlite_item_repository.py",
             "src/api/tracking.py", "tests/tracking_performance.py")
    return {"commit": git_value("rev-parse", "HEAD"), "branch": git_value("branch", "--show-current"),
            "working_tree_dirty": bool(git_value("status", "--porcelain")),
            "sha256": {path: hashlib.sha256((PROJECT / path).read_bytes()).hexdigest() for path in paths}}


def seed_inventory(items, path, count):
    with closing(sqlite3.connect(path)) as db:
        db.executemany("""INSERT INTO media_items
            (id,title,media_type,collection_status,read_it,pages,rating,format)
            VALUES (?,?,?,?,?,?,?,?)""",
            ((index + 1, f"Synthetic {index + 1:05d}", MEDIA[index % len(MEDIA)],
              int(index % 5 != 0), 0, 300 if MEDIA[index % len(MEDIA)] == "book" else None,
              index % 11, None) for index in range(count)))
        db.commit()
        assert db.execute("SELECT count(*) FROM media_items").fetchone()[0] == count


def seed_activity(path, target_rows, record_count, hot_records, list_count, member_count):
    target_ids = [row["id"] for row in target_rows]
    cycles = {row["id"]: identity("cycle/" + row["id"]) for row in target_rows}
    units = {row["id"]: UNITS[row["media_type"]] for row in target_rows}
    history_count = record_count // 2
    checkpoint_count = record_count - history_count
    hot_entries = min(history_count, hot_records // 2)
    hot_checkpoints = min(checkpoint_count, hot_records - hot_entries)
    entry_counts = Counter()

    def select_target(index, hot_count):
        return target_ids[0] if index < hot_count else target_ids[1 + (index - hot_count) % (len(target_ids) - 1)]

    def occurred(index):
        if index % 17 == 0:
            return UNKNOWN, None, "unknown"
        value = (date(2020, 1, 1) + timedelta(days=index % 1800)).isoformat()
        return {"precision": "day", "value": value, "timezone": None}, value, "day"

    def entries():
        for index in range(history_count):
            target_id = select_target(index, hot_entries)
            entry_counts[target_id] += 1
            supplied, sort_date, precision = occurred(index)
            # Recurring board-game targets get session facts, never whole-game completions.
            kind = "completed" if units[target_id] != "session" and index % 3 == 0 else "session"
            data = {"kind": kind, "occurred": supplied, "note": "Synthetic history fixture", "duration_seconds": None}
            yield (identity(f"entry/{index}"), target_id, cycles[target_id], None, sort_date,
                   precision, encoded(data), 1, CREATED, None, None)

    def checkpoints():
        for index in range(checkpoint_count):
            target_id = select_target(index, hot_checkpoints)
            supplied, sort_date, precision = occurred(index)
            data = {"unit": units[target_id], "amount": index % 101, "occurred": supplied,
                    "note": "Synthetic absolute checkpoint"}
            yield (identity(f"checkpoint/{index}"), cycles[target_id], sort_date,
                   precision, encoded(data), 1, CREATED, None)

    with closing(sqlite3.connect(path)) as db:
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("BEGIN IMMEDIATE")
        db.executemany("INSERT INTO tracking_cycles (id,target_id,data_json,revision,created_at) VALUES (?,?,?,?,?)",
            ((cycles[target_id], target_id, encoded({"label": "Synthetic cycle", "unit": units[target_id],
               "total": None if units[target_id] == "session" else 100, "status": "active",
               "started": UNKNOWN, "ended": UNKNOWN}), 1, CREATED) for target_id in target_ids))
        db.executemany("""INSERT INTO tracking_entries
            (id,target_id,cycle_id,component_id,date_sort,date_precision,data_json,revision,created_at,deleted_at,source_key)
            VALUES (?,?,?,?,?,?,?,?,?,?,?)""", entries())
        db.executemany("""INSERT INTO tracking_checkpoints
            (id,cycle_id,date_sort,date_precision,data_json,revision,created_at,deleted_at)
            VALUES (?,?,?,?,?,?,?,?)""", checkpoints())
        db.executemany("INSERT INTO tracking_lists (id,data_json,revision,created_at,deleted_at) VALUES (?,?,?,?,?)",
            ((identity(f"list/{index}"), encoded({"name": f"Synthetic list {index + 1:03d}", "description": "Disposable performance fixture",
              "kind": "goal" if index % 2 else "manual", "archived": False}), 1, CREATED, None) for index in range(list_count)))
        per_list, remainder = divmod(member_count, list_count)
        db.executemany("INSERT INTO tracking_members (owner_id,owner_kind,position,target_id,component_id,note) VALUES (?,?,?,?,?,?)",
            ((identity(f"list/{index}"), "list", position, target_ids[(index * 97 + position) % len(target_ids)], None,
              "Synthetic member note") for index in range(list_count)
             for position in range(per_list + int(index < remainder))))
        db.commit()
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    return {"entry_count": history_count, "checkpoint_count": checkpoint_count,
            "entry_counts": entry_counts, "cycle_ids": cycles, "hot_target_id": target_ids[0]}


def row_counts(path):
    with closing(sqlite3.connect(path)) as db:
        tables = ("media_items", "tracking_targets", "tracking_cycles", "tracking_entries",
                  "tracking_checkpoints", "tracking_lists", "tracking_members", "tracking_observations", "tracking_legacy_pending")
        return {table: db.execute("SELECT count(*) FROM " + table).fetchone()[0] for table in tables}


def benchmark(args, directory, evidence):
    path = directory / "catalog.db"
    evidence["database"] = str(path)
    initialization = {}
    # Construct only the existing inventory schema, then benchmark the real
    # additive migration against a populated pre-tracking catalog.
    with patch("infrastructure.tracking_schema.install_tracking"):
        items, initialization["inventory_schema_ms"] = timed(SQLiteItemRepository, str(path))
    try:
        _, initialization["inventory_bulk_seed_ms"] = timed(seed_inventory, items, path, args.items)
        _, initialization["tracking_schema_install_ms"] = timed(install_tracking, items.engine)
        repository, initialization["legacy_observation_migration_ms"] = timed(SQLiteTrackingRepository, path)
        _, initialization["idempotent_schema_check_ms"] = timed(install_tracking, items.engine)
        with repository.connection() as db:
            targets = [dict(row) for row in db.execute("SELECT id,media_type FROM tracking_targets ORDER BY item_id")]
        activity, initialization["activity_bulk_seed_ms"] = timed(seed_activity, path, targets, args.records,
                                                                  args.hot_records, args.lists, args.members)
        repository, initialization["repository_reopen_ms"] = timed(SQLiteTrackingRepository, path)
        evidence.update(initialization_ms=initialization, catalog_id=repository.catalog_id,
                        schema_version=SCHEMA_VERSION, seeded_counts=row_counts(path))
        counts = evidence["seeded_counts"]
        assert counts["tracking_targets"] == counts["media_items"] == args.items
        assert counts["tracking_entries"] + counts["tracking_checkpoints"] == args.records
        assert counts["tracking_lists"] == args.lists and counts["tracking_members"] == args.members
        assert counts["tracking_legacy_pending"] == 0
        print("Seeded fixture: " + encoded(counts), flush=True)

        measurements = {}
        page_results = {}
        query_specs = {
            "targets_first_page": (lambda: repository.targets(limit=args.page_size), args.items),
            "history_first_page": (lambda: repository.history(limit=args.page_size), activity["entry_count"]),
            "progress_first_page": (lambda: repository.progress(limit=args.page_size), args.items),
            "lists_first_page": (lambda: repository.collections("list", limit=args.page_size), args.lists),
        }
        for name, (query, expected_total) in query_specs.items():
            def validate(page, expected_total=expected_total, name=name):
                checked_page(page, expected_total, args.page_size)
                if name == "progress_first_page":
                    for cycle in page["items"]:
                        assert cycle["progress"]["session_count"] == activity["entry_counts"][cycle["target_id"]]
            first, page = measure_read(query, validate)
            page_results[name] = page
            repeated = [measure_read(query, validate)[0] for _ in range(args.repeats)]
            measurements[name] = {"first": first, "repeated": summarize(repeated)}
            print(f"{name}: first {first['total_ms']:.3f} ms; median {measurements[name]['repeated']['median_ms']:.3f} ms; {first['payload_bytes']} bytes", flush=True)

        second_specs = {
            "targets_first_page": lambda: repository.targets(limit=args.page_size, offset=args.page_size),
            "history_first_page": lambda: repository.history(limit=args.page_size, offset=args.page_size),
            "progress_first_page": lambda: repository.progress(limit=args.page_size, offset=args.page_size),
            "lists_first_page": lambda: repository.collections("list", limit=args.page_size, offset=args.page_size),
        }
        for name, query in second_specs.items():
            first = page_results[name]
            second = query()
            checked_page(second, first["total"], args.page_size, args.page_size)
            assert {row["id"] for row in first["items"]}.isdisjoint(row["id"] for row in second["items"])

        hot_target = activity["hot_target_id"]
        hot_cycle = activity["cycle_ids"][hot_target]

        def verify_hot_cycle(result):
            assert result["progress"]["session_count"] == activity["entry_counts"][hot_target]
            assert len(result["checkpoints"]) <= 200, "Cycle detail must bound checkpoint payloads"

        first, _ = measure_read(lambda: repository.cycle_detail(hot_cycle), verify_hot_cycle)
        measurements["hot_cycle_detail"] = {"first": first}
        print(f"hot_cycle_detail: {first['total_ms']:.3f} ms; {first['payload_bytes']} bytes", flush=True)

        def verify_hot_target(result):
            assert len(result["entries"]) <= 200, "Target detail must bound history payloads"
            assert len(result["checkpoints"]) <= 200, "Target detail must bound checkpoint payloads"

        first, _ = measure_read(lambda: repository.detail(hot_target), verify_hot_target)
        measurements["hot_target_detail"] = {"first": first}
        print(f"hot_target_detail: {first['total_ms']:.3f} ms; {first['payload_bytes']} bytes", flush=True)

        first_list = identity("list/0")
        expected_members = args.members // args.lists + int(args.members % args.lists > 0)
        first, _ = measure_read(lambda: repository.collections("list", first_list, limit=100),
                               lambda result: checked_list_detail(result, expected_members))
        measurements["one_list_detail"] = {"first": first}

        if args.include_export:
            first, _ = measure_read(repository.export, lambda result: check_export(result, repository.catalog_id, counts))
            measurements["full_export"] = {"first": first}
        evidence["measurements"] = measurements
        evidence["database_bytes"] = path.stat().st_size
        evidence["validation"] = {"foreign_keys": "passed", "fixture_counts": "passed",
                                  "page_bounds_totals_unique_ids": "passed", "adjacent_pages_disjoint": "passed",
                                  "progress_aggregate_counts": "passed", "hot_detail_payload_bounds": "passed",
                                  "ordered_list_members": "passed"}
    finally:
        items.engine.dispose()


def checked_list_detail(result, expected):
    assert result["total"] == expected
    assert len(result["members"]) == min(expected, 100)
    assert [member["position"] for member in result["members"]] == list(range(min(expected, 100)))


def check_export(result, catalog_id, counts):
    assert result["catalog_id"] == catalog_id
    assert len(result["tables"]["tracking_entries"]) == counts["tracking_entries"]
    assert len(result["tables"]["tracking_checkpoints"]) == counts["tracking_checkpoints"]


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--items", type=int, default=10000)
    parser.add_argument("--records", type=int, default=100000)
    parser.add_argument("--hot-records", type=int, default=10000)
    parser.add_argument("--lists", type=int, default=100)
    parser.add_argument("--members", type=int, default=10000)
    parser.add_argument("--page-size", type=int, default=50)
    parser.add_argument("--repeats", type=int, default=5)
    parser.add_argument("--include-export", action="store_true", help="Also materialize and serialize the full portable export")
    parser.add_argument("--output-dir", type=Path, default=OUTPUT_ROOT,
                        help="Evidence parent directory, restricted to this project's .build/performance")
    args = parser.parse_args(argv)
    if args.items < 2 or args.records < 2 or args.lists < 1 or args.members < 0 or args.repeats < 1:
        parser.error("Require at least 2 items/records, 1 list/repeat and nonnegative memberships")
    if not 1 <= args.page_size <= 200 or not 0 <= args.hot_records <= args.records:
        parser.error("Page size must be 1..200 and hot records 0..records")
    if args.members > args.lists * min(args.items, 10000):
        parser.error("Each list must have at most 10,000 distinct target members")
    root = args.output_dir.resolve()
    if not OUTPUT_ROOT.resolve().is_relative_to(PROJECT) or not root.is_relative_to(OUTPUT_ROOT.resolve()):
        parser.error("Output must stay within the project .build/performance directory")
    directory = root / ("tracking-" + datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ-") + uuid4().hex[:8])
    directory.mkdir(parents=True, exist_ok=False)
    evidence_path = directory / "evidence.json"
    evidence = {"format": "media-catalog-tracking-performance", "version": 1,
                "started_utc": datetime.now(timezone.utc).isoformat(), "status": "running",
                "source": source_evidence(), "environment": {"python": sys.version, "sqlite": sqlite3.sqlite_version,
                    "platform": platform.platform(), "processor": platform.processor()},
                "fixture": {key: value for key, value in vars(args).items() if key != "output_dir"},
                "method": {"layer": "SQLite repository calls plus JSON serialization", "cache": "First calls follow fixture construction; OS caches are not cleared",
                    "seeding": "SQL bulk fixture writes; production inventory schema, tracking DDL and legacy migration run unchanged",
                    "records": "Half history entries, half checkpoints; one cycle per target",
                    "not_measured": ["HTTP transport", "rendering", "packaged-client startup", "physical phone", "cover-card scrolling"]}}
    try:
        benchmark(args, directory, evidence)
        evidence["status"] = "passed"
        return_code = 0
    except Exception as error:
        evidence["status"] = "failed"
        evidence["error"] = {"type": type(error).__name__, "detail": str(error)}
        print(f"Benchmark failed: {type(error).__name__}: {error}", file=sys.stderr, flush=True)
        return_code = 1
    finally:
        evidence["finished_utc"] = datetime.now(timezone.utc).isoformat()
        evidence_path.write_text(json.dumps(evidence, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print("Evidence: " + str(evidence_path), flush=True)
    return return_code


if __name__ == "__main__":
    raise SystemExit(main())
