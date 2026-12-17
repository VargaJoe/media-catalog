"""Explicit read-only snapshot for native acceptance; never used by normal tests."""
import argparse
from contextlib import closing
import hashlib
import json
from pathlib import Path
import shutil
import sqlite3


def sha(path):
    with path.open("rb") as source:
        return hashlib.file_digest(source, "sha256").hexdigest()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--media", type=Path, required=True)
    parser.add_argument("--target", type=Path, required=True)
    args = parser.parse_args()
    if args.target.exists() or args.target.resolve().is_relative_to(args.media.resolve()):
        parser.error("Target must be a new folder outside source media")
    before = sha(args.source)
    args.target.mkdir(parents=True)
    with closing(sqlite3.connect(args.source.resolve().as_uri() + "?mode=ro", uri=True)) as source:
        with closing(sqlite3.connect(args.target / "library.db")) as target:
            source.backup(target)
            tables = {name for (name,) in target.execute("SELECT name FROM sqlite_master WHERE type='table'")}
            table = "media_items" if "media_items" in tables else "books"
            count = target.execute(f'SELECT count(*) FROM "{table}"').fetchone()[0]
    shutil.copytree(args.media, args.target / "media")
    after = sha(args.source)
    if before != after:
        raise RuntimeError("Source database changed during snapshot; do not claim unchanged source")
    evidence = {"source_sha256_before": before, "source_sha256_after": after, "source_read_only": True,
                "source_items": count, "media_files": sum(1 for p in (args.target / "media").rglob("*") if p.is_file())}
    (args.target / "snapshot-evidence.json").write_text(json.dumps(evidence, indent=2), encoding="utf-8")
    print(json.dumps(evidence))


if __name__ == "__main__":
    main()
