"""Prepare the pinned CPython 3.12 Android wheelhouse without touching host environments.

Downloads are hash checked. Native Flet wheels supply libraries, never a Flet UI.
Build Pillow 13 first with build_android_python.ps1 -BuildNative; --bootstrap is
an explicit temporary import gate and is never beta-release acceptance.
"""
from __future__ import annotations

import argparse
import base64
import concurrent.futures
import csv
import email
import hashlib
import io
import json
from pathlib import Path
import re
import struct
import tarfile
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]
CONFIG = ROOT / "packaging/android"
BUILD = ROOT / ".build/android-python"
EPOCH = (1980, 1, 1, 0, 0, 0)


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def download(entry: dict) -> Path:
    destination = BUILD / "downloads" / entry["filename"]
    destination.parent.mkdir(parents=True, exist_ok=True)
    if not destination.exists() or sha256(destination.read_bytes()) != entry["sha256"]:
        with urllib.request.urlopen(entry["url"], timeout=120) as response:
            data = response.read()
        if sha256(data) != entry["sha256"]:
            raise RuntimeError(f"Source digest mismatch: {entry['filename']}")
        destination.write_bytes(data)
    return destination


def write_wheel(destination: Path, files: dict[str, bytes]) -> None:
    record = next(name for name in files if name.endswith(".dist-info/WHEEL")).rsplit("/", 1)[0] + "/RECORD"
    files = {name: data for name, data in files.items() if not name.endswith(("/RECORD", "/RECORD.jws", "/RECORD.p7s"))}
    rows = []
    for name, data in sorted(files.items()):
        digest = base64.urlsafe_b64encode(hashlib.sha256(data).digest()).rstrip(b"=").decode()
        rows.append((name, f"sha256={digest}", len(data)))
    rows.append((record, "", ""))
    buffer = io.StringIO(newline="")
    csv.writer(buffer, lineterminator="\n").writerows(rows)
    files[record] = buffer.getvalue().encode()
    destination.parent.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(destination, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as wheel:
        for name, data in sorted(files.items()):
            info = zipfile.ZipInfo(name, date_time=EPOCH)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o100644 << 16
            wheel.writestr(info, data, compresslevel=9)


def adapt_wheel(source: Path, destination: Path) -> None:
    files = {}
    with zipfile.ZipFile(source) as wheel:
        for info in wheel.infolist():
            name = info.filename
            if info.is_dir():
                continue
            if name.startswith("opt/"):
                if not name.startswith("opt/lib/") or ".so" not in name:
                    continue
                name = "chaquopy/lib/" + name.rsplit("/", 1)[-1]
            files[name] = wheel.read(info)
    if source.name.startswith("flet_libtiff-"):
        dist_info = next(name for name in files if name.endswith(".dist-info/WHEEL")).rsplit("/", 1)[0]
        for notice in sorted((CONFIG / "licenses").glob("*")):
            if notice.is_file():
                files[f"{dist_info}/licenses/{notice.name}"] = notice.read_bytes()
    write_wheel(destination, files)


def pure_source_wheel(source: Path, destination: Path, *, package: str, version: str,
                      source_prefix: str, metadata_name: str, requires: tuple[str, ...] = ()) -> None:
    """Preserve upstream runtime/data and licenses, omitting optional build-only C code."""
    files = {}
    dist_info = f"{package}-{version}.dist-info"
    with tarfile.open(source) as archive:
        members = [member for member in archive.getmembers() if member.isfile()]
        for member in members:
            relative = member.name.split("/", 1)[1]
            if relative.startswith(source_prefix):
                name = relative.removeprefix(source_prefix)
                if name.endswith((".c", ".h", ".pyc")) or "__pycache__/" in name:
                    continue
                files[f"{package}/{name}"] = archive.extractfile(member).read()
            elif re.match(r"(?i)(license|copying|notice|copyright)(\.|$)", relative) or relative in {"README.txt", "README.md"}:
                files[f"{dist_info}/licenses/{relative}"] = archive.extractfile(member).read()
        metadata = next(member for member in members if member.name.endswith(metadata_name))
        original = email.message_from_bytes(archive.extractfile(metadata).read())
    summary = original.get("Summary", package)
    license_name = original.get("License", "See bundled licenses and source file notices")
    # The upstream PyZ3950 setup advertises a dummy extension but has no runtime C code.
    lines = ["Metadata-Version: 2.1", f"Name: {original.get('Name', package)}", f"Version: {version}",
             f"Summary: {summary}", f"License: {license_name}"]
    if original.get("Requires-Python"):
        lines.append(f"Requires-Python: {original['Requires-Python']}")
    lines.extend(f"Requires-Dist: {requirement}" for requirement in requires)
    files[f"{dist_info}/METADATA"] = ("\n".join(lines) + "\n\n").encode()
    files[f"{dist_info}/WHEEL"] = b"Wheel-Version: 1.0\nGenerator: media-catalog-pure-source-adapter\nRoot-Is-Purelib: true\nTag: py3-none-any\n"
    files[f"{dist_info}/SOURCE.json"] = (json.dumps({"archive": source.name, "sha256": sha256(source.read_bytes()),
        "adaptation": "Runtime Python and data preserved; build-only dummy/optional C extension omitted."}, sort_keys=True) + "\n").encode()
    write_wheel(destination, files)


def elf_details(data: bytes) -> dict | None:
    if data[:4] != b"\x7fELF":
        return None
    if data[4:6] != b"\x02\x01":
        raise RuntimeError("Expected a little-endian 64-bit Android ELF")
    header = struct.unpack_from("<16sHHIQQQIHHHHHH", data)
    loads, dynamic = [], None
    for index in range(header[10]):
        segment = struct.unpack_from("<IIQQQQQQ", data, header[5] + index * header[9])
        if segment[0] == 1:
            loads.append(segment)
        elif segment[0] == 2:
            dynamic = segment
    tags = []
    if dynamic:
        for offset in range(dynamic[2], dynamic[2] + dynamic[5], 16):
            tag, value = struct.unpack_from("<QQ", data, offset)
            if not tag:
                break
            tags.append((tag, value))
    strings_address = next((value for tag, value in tags if tag == 5), None)
    strings_offset = None
    if strings_address is not None:
        strings_offset = next(segment[2] + strings_address - segment[3] for segment in loads
                              if segment[3] <= strings_address < segment[3] + segment[5])
    needed = []
    if strings_offset is not None:
        for tag, value in tags:
            if tag == 1:
                start = strings_offset + value
                needed.append(data[start:data.index(b"\0", start)].decode())
    return {"machine": header[2], "load_alignments": sorted({segment[7] for segment in loads}),
            "compatible_16kb": all(segment[7] >= 16384 and segment[2] % 16384 == segment[3] % 16384 for segment in loads),
            "needed": needed}


def verify_wheels(wheels: list[Path]) -> list[dict]:
    report = []
    for path in wheels:
        with zipfile.ZipFile(path) as wheel:
            for name in wheel.namelist():
                if ".so" not in name:
                    continue
                details = elf_details(wheel.read(name))
                if details:
                    if not details["compatible_16kb"]:
                        raise RuntimeError(f"ELF is not compatible with 16 KB pages: {path.name}:{name}")
                    machine = 183 if "arm64_v8a" in path.name else 62
                    if details["machine"] != machine:
                        raise RuntimeError(f"Wrong ELF architecture: {path.name}:{name}")
                    report.append({"wheel": path.name, "path": name, **details})
    # libpython is provided by Chaquopy; the other names below are NDK platform libraries.
    system = {"libpython3.12.so", "libpython3.so", "libandroid.so", "libc.so", "libdl.so",
              "liblog.so", "libm.so", "libz.so", "libmediandk.so", "libcamera2ndk.so"}
    for machine in (62, 183):
        supplied = {Path(item["path"]).name for item in report if item["machine"] == machine}
        for item in report:
            if item["machine"] == machine:
                missing = set(item["needed"]) - supplied - system
                if missing:
                    raise RuntimeError(f"Unbundled ELF dependencies in {item['path']}: {sorted(missing)}")
    return report


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bootstrap", action="store_true", help="Temporary Pillow 12.3 import gate; never a release wheelhouse")
    parser.add_argument("--native-sources", action="store_true", help="Also download pinned cross-build support sources")
    parser.add_argument("--download-only", action="store_true", help="Populate verified source cache without changing an existing wheelhouse")
    args = parser.parse_args()
    lock = json.loads((CONFIG / "sources-lock.json").read_text())
    selected = [entry for entry in lock["artifacts"]
                if (args.bootstrap or entry.get("role") != "bootstrap")
                and (args.native_sources or entry.get("role") != "native-build")]
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        downloaded = dict(zip((entry["filename"] for entry in selected), pool.map(download, selected)))
    if args.download_only:
        print(f"Verified {len(downloaded)} cached source artifacts; wheelhouse unchanged.")
        return
    wheelhouse = BUILD / "wheels"
    wheelhouse.mkdir(parents=True, exist_ok=True)
    generated = []
    for entry in selected:
        if not entry["filename"].endswith(".whl"):
            continue
        destination = wheelhouse / entry["filename"]
        adapt_wheel(downloaded[entry["filename"]], destination)
        generated.append(destination)
    for package, version, archive, prefix, metadata, requires in (
        ("PyZ3950", "2.5.1a1", "pyz3950.tar.gz", "PyZ3950/", ".egg-info/PKG-INFO", ("ply==3.11",)),
        ("markupsafe", "3.0.4", "markupsafe.tar.gz", "src/markupsafe/", "/PKG-INFO", ()),
    ):
        destination = wheelhouse / f"{package}-{version}-py3-none-any.whl"
        pure_source_wheel(downloaded[archive], destination, package=package, version=version,
                          source_prefix=prefix, metadata_name=metadata, requires=requires)
        generated.append(destination)
    if not args.bootstrap:
        for abi in ("arm64_v8a", "x86_64"):
            native = BUILD / "native-dist" / f"pillow-13.0.0-1-cp312-cp312-android_24_{abi}.whl"
            if not native.exists():
                raise SystemExit("Pillow 13 native wheel missing. Run scripts/build_android_python.ps1 -BuildNative first.")
            destination = wheelhouse / native.name
            adapt_wheel(native, destination)
            generated.append(destination)
    # Remove stale generated wheels only inside this task's verified wheelhouse.
    for stale in wheelhouse.glob("*.whl"):
        if stale not in generated:
            stale.unlink()
    elf_report = verify_wheels(generated)
    requirements = set()
    for path in generated:
        with zipfile.ZipFile(path) as wheel:
            metadata = email.message_from_bytes(wheel.read(next(name for name in wheel.namelist() if name.endswith(".dist-info/METADATA"))))
        requirements.add(f"{metadata['Name']}=={metadata['Version']}")
    (BUILD / "requirements.txt").write_text("\n".join(sorted(requirements, key=str.casefold)) + "\n")
    (BUILD / "elf-report.json").write_text(json.dumps(elf_report, indent=2) + "\n")
    output = {"python": "3.12", "bootstrap_only": args.bootstrap,
              "wheels": [{"filename": path.name, "sha256": sha256(path.read_bytes())} for path in sorted(generated)],
              "elf_count": len(elf_report), "all_elf_16kb": True}
    (BUILD / "wheelhouse-manifest.json").write_text(json.dumps(output, indent=2) + "\n")
    print(f"Prepared {len(generated)} wheels; {len(elf_report)} native ELF files pass 16 KB validation. Bootstrap only: {args.bootstrap}")


if __name__ == "__main__":
    main()
