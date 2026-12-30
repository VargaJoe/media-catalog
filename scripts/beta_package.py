"""Fail-closed beta version, notices, provenance and final package inventory helpers.

Run with the isolated packaging interpreter. No owner files are read or copied.
An internal manifest describes inputs; its sidecar alone hashes the final artifact.
"""
from __future__ import annotations

import argparse
import hashlib
import importlib.metadata
import json
from pathlib import Path, PurePosixPath
import re
import shutil
import ssl
import subprocess
import sys
import zipfile

ROOT = Path(__file__).resolve().parents[1]
TERMS = ("LICENSE", "licenses/MediaCatalog-artwork.txt", "NOTICE.md")
POLICY = json.loads((ROOT / "packaging/beta-policy.json").read_text())
LICENSE_NAME = re.compile(r"(?i)^(?:licen[cs]e|copying|notice|copyright|patents)(?:[._-].*|$)")


def digest(path: Path) -> str:
    with path.open("rb") as stream:
        return hashlib.file_digest(stream, "sha256").hexdigest()


def write_json(path: Path, data: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(data, indent=2, sort_keys=True) + "\n", encoding="utf-8")


def version(root: Path = ROOT) -> str:
    value = (root / "VERSION").read_text().strip()
    if not re.fullmatch(r"\d+\.\d+\.\d+(?:-[a-z0-9]+(?:\.[a-z0-9]+)*)?", value):
        raise ValueError("VERSION is not a safe semantic version")
    if json.loads((root / "package.json").read_text())["version"] != value:
        raise ValueError("package.json and VERSION differ")
    package_lock = json.loads((root / "package-lock.json").read_text())
    if package_lock["version"] != value or package_lock.get('packages', {}).get('', {}).get('version', value) != value:
        raise ValueError("package-lock.json and VERSION differ")
    code = int(re.search(r"versionCode\s+(\d+)", (root / "android/app/build.gradle").read_text())[1])
    if code != POLICY["versionCode"] or code <= POLICY["previousAndroidVersionCode"]:
        raise ValueError("Android versionCode must match policy and exceed the previous APK")
    return value


def safe_output(path: Path, root: Path = ROOT) -> Path:
    """Generated outputs must stay in designated build/artifact trees, even via links."""
    resolved = path.resolve()
    if not any(resolved != (root / part).resolve() and resolved.is_relative_to((root / part).resolve())
               for part in (".build", "build", "dist", "artifacts", "android/app/src/main/assets/beta")):
        raise ValueError(f"Unsafe packaging output: {path}")
    return resolved


def git(*args: str) -> str:
    return subprocess.check_output(["git", "-C", str(ROOT), *args], text=True).strip()


def source_state(allow_dirty: bool) -> dict:
    dirty = bool(git("status", "--porcelain", "--untracked-files=normal"))
    if dirty and not allow_dirty:
        raise ValueError("Beta candidate requires a clean source commit; commit reviewed changes first")
    return {"sourceCommit": git("rev-parse", "HEAD"), "sourceDirty": dirty}


def check_name(name: str) -> None:
    path = PurePosixPath(name.replace("\\", "/"))
    if path.is_absolute() or ".." in path.parts or any(":" in part for part in path.parts):
        raise ValueError(f"Unsafe package member: {name}")
    forbidden = set(POLICY["forbiddenComponents"])
    if any(part.casefold() in forbidden or part.casefold().endswith((".db", ".mcbackup", ".p12", ".pfx", ".jks", ".keystore", ".dpapi", ".key"))
           or part.casefold().startswith(".env.") for part in path.parts):
        raise ValueError(f"Forbidden package member: {name}")


def license_file(name: str) -> bool:
    parts = PurePosixPath(name.replace("\\", "/")).parts
    return bool(parts and (LICENSE_NAME.match(parts[-1]) or "licenses" in [p.lower() for p in parts[:-1]])) and not name.endswith((".py", ".pyc"))


def android_runtime_dependencies(report: Path) -> list[dict]:
    """Accept only a complete artifact-resolved inventory with bytes still present."""
    if not report.is_file():
        raise ValueError('Run :app:writeBetaRuntimeDependencies before Android notice collection')
    data = json.loads(report.read_text())
    if not isinstance(data, dict) or data.get('schemaVersion') != 2 or data.get('configuration') != 'betaRuntimeClasspath':
        raise ValueError('Stale Android runtime inventory; rerun :app:writeBetaRuntimeDependencies')
    artifacts = data.get('artifacts', [])
    if not artifacts or data.get('moduleArtifactCount') != len(artifacts):
        raise ValueError('Incomplete Android runtime module artifact inventory')
    bootstrap = data.get('bootstrap', {})
    if not bootstrap.get('file') or not Path(bootstrap['file']).is_file():
        raise ValueError('Prepared Android bootstrap missing; rerun :app:writeBetaRuntimeDependencies')
    if digest(Path(bootstrap['file'])) != bootstrap.get('sha256'):
        raise ValueError('Prepared Android bootstrap hash mismatch')
    seen = set()
    for entry in artifacts:
        for key in ('group', 'name', 'version'):
            if not re.fullmatch(r'[A-Za-z0-9_.+-]+', entry[key]):
                raise ValueError(f'Unsafe Android runtime component {key}')
        identity = tuple(entry[key] for key in ('group', 'name', 'version', 'artifact'))
        if identity in seen:
            raise ValueError(f'Duplicate Android runtime artifact: {identity}')
        seen.add(identity)
        archive = Path(entry['file'])
        pom = Path(entry['pomFile'])
        if not archive.is_file() or not pom.is_file():
            raise ValueError('Android runtime artifact/POM bytes missing; rerun :app:writeBetaRuntimeDependencies')
        if archive.name != entry['artifact'] or archive.suffix not in ('.aar', '.jar') or not zipfile.is_zipfile(archive):
            raise ValueError(f'Invalid resolved Android runtime archive: {archive.name}')
        if digest(archive) != entry['sha256'] or digest(pom) != entry['pomSha256']:
            raise ValueError(f'Android runtime artifact/POM hash mismatch: {identity}')
    return artifacts


def notices(target: str, output: Path) -> dict:
    output = safe_output(output)
    if output.exists():
        shutil.rmtree(output)
    output.mkdir(parents=True, exist_ok=True)
    inventory = []

    def put(component: str, name: str, data: bytes, origin: str) -> None:
        check_name(name)
        destination = output / component / name
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(data)
        inventory.append({"component": component, "path": destination.relative_to(output).as_posix(),
                          "sha256": digest(destination), "origin": origin})

    def supplement(component: str) -> bool:
        directory = ROOT / "packaging/notices" / component
        found = False
        for path in sorted(directory.rglob("*")):
            if path.is_file():
                put(component, path.relative_to(directory).as_posix(), path.read_bytes(), "versioned upstream notice")
                found = True
        return found

    if target == "windows":
        for dist in sorted(importlib.metadata.distributions(), key=lambda d: d.metadata["Name"].lower()):
            name = dist.metadata["Name"]
            if name == "pip":
                continue
            found = False
            for entry in dist.files or []:
                if ".." not in entry.parts and license_file(str(entry)) and dist.locate_file(entry).is_file():
                    put(f"python-{name}-{dist.version}", str(entry), dist.locate_file(entry).read_bytes(), "installed distribution RECORD")
                    found = True
            if not found and not supplement(name.lower()):
                raise ValueError(f"Missing original license for Python distribution: {name}")
        cpython = Path(sys.base_prefix) / "LICENSE.txt"
        put("CPython", "LICENSE.txt", cpython.read_bytes(), f"CPython {sys.version.split()[0]} installation")
        cpython_notices = Path(sys.base_prefix) / 'Doc/html/license.html'
        if not cpython_notices.is_file():
            raise ValueError('Official CPython distribution third-party license.html missing')
        put('CPython', 'third-party-license.html', cpython_notices.read_bytes(), 'official CPython distribution third-party notices')
    else:
        wheelhouse = ROOT / ".build/android-python/wheels"
        manifest = json.loads((wheelhouse.parent / "wheelhouse-manifest.json").read_text())
        if manifest["bootstrap_only"]:
            raise ValueError("Bootstrap Android wheelhouse is forbidden")
        for entry in manifest["wheels"]:
            wheel = wheelhouse / entry["filename"]
            if digest(wheel) != entry["sha256"]:
                raise ValueError(f"Wheelhouse hash mismatch: {wheel.name}")
            found = False
            with zipfile.ZipFile(wheel) as archive:
                for name in archive.namelist():
                    if not name.endswith("/") and license_file(name):
                        put(wheel.stem, name, archive.read(name), "verified Android wheel")
                        found = True
            if not found and not supplement(wheel.name.split("-")[0].lower()):
                raise ValueError(f"Missing original license for Android wheel: {wheel.name}")
        supplement("android-runtime")
        report = ROOT / 'android/app/build/reports/beta-runtime-dependencies.json'
        dependencies = android_runtime_dependencies(report)
        prepared_bootstrap = json.loads(report.read_text())['bootstrap']
        runtime_lock = json.loads((ROOT / 'packaging/android/runtime-lock.json').read_text())
        for entry in runtime_lock['runtimeArtifacts']:
            if entry['component'] != 'bootstrap' or not entry['filename'].endswith('.imy'):
                continue
            bootstrap = Path(prepared_bootstrap['file'])
            if digest(bootstrap) != entry['sha256']:
                raise ValueError('Chaquopy bootstrap hash differs from reviewed runtime')
            with zipfile.ZipFile(bootstrap) as archive:
                for name in archive.namelist():
                    if not name.endswith('/') and license_file(name):
                        put('android-bootstrap', name, archive.read(name), 'verified Chaquopy runtime bootstrap original notice')
        for entry in dependencies:
            component = f"android-{entry['group']}-{entry['name']}-{entry['version']}"
            archive_path = Path(entry['file'])
            with zipfile.ZipFile(archive_path) as archive:
                for name in archive.namelist():
                    if not name.endswith('/') and license_file(name):
                        put(component, name, archive.read(name), 'resolved runtime AAR/JAR original notice')
            put(component, 'upstream.pom', Path(entry['pomFile']).read_bytes(), 'resolved original Maven component license declarations')
        put('android-runtime', 'runtime-components.json', json.dumps([
            {key: value for key, value in entry.items() if key not in ('file', 'pomFile')} for entry in dependencies
        ], indent=2).encode(), 'resolved betaRuntimeClasspath')
    for component in ("ply", "proxy_tools", "pyz3950", "native-extra"):
        supplement(component)
    # Includes the original OCR/Capacitor licenses and transitive JS notices.
    for package in sorted((ROOT / "node_modules").rglob("package.json")):
        if "/node_modules/" in package.parent.relative_to(ROOT / "node_modules").as_posix():
            continue
        try:
            meta = json.loads(package.read_text(encoding="utf-8"))
        except (ValueError, UnicodeDecodeError):
            continue
        for path in package.parent.iterdir():
            if path.is_file() and license_file(path.name):
                label = re.sub(r"[^A-Za-z0-9._-]", "_", meta.get("name", package.parent.name))
                put(f"javascript-{label}-{meta.get('version', 'unknown')}", path.name, path.read_bytes(), "npm package license")
    if not inventory:
        raise ValueError("No third-party notices collected")
    result = {"schemaVersion": 1, "target": target, "files": inventory}
    write_json(output / "inventory.json", result)
    return result


def prepare(target: str, output: Path, allow_dirty: bool, tools: list[str]) -> dict:
    identity = source_state(allow_dirty)
    value = version()
    tool_versions = {"python": sys.version.split()[0], "openssl": ssl.OPENSSL_VERSION,
                     "node": subprocess.check_output(["node", "--version"], text=True).strip(),
                     "npm": subprocess.check_output([shutil.which('npm.cmd') or 'npm', '--version'], text=True).strip()}
    if target == 'windows' and tool_versions['python'] != POLICY['windowsPython']:
        raise ValueError(f"Windows beta requires reviewed Python {POLICY['windowsPython']}")
    for entry in tools:
        key, sep, val = entry.partition("=")
        if not sep or not key or not val:
            raise ValueError("--tool must be key=value")
        tool_versions[key] = val
    locks = {name: digest(ROOT / name) for name in POLICY["lockFiles"] if (ROOT / name).is_file()}
    # Git's source allowlist excludes ignored owner data, wheelhouses and rejected
    # static/local-runtime experiments. Include newly reviewed files in dirty dev builds.
    names = git("ls-files", "--cached", "--others", "--exclude-standard", "--",
                *POLICY["sourceFiles"], *POLICY["sourceRoots"]).splitlines()
    source_files = [ROOT / name for name in names if (ROOT / name).is_file()]
    source_inventory = {}
    for path in sorted(source_files):
        name = path.relative_to(ROOT).as_posix()
        check_name(name)
        source_inventory[name] = digest(path)
    result = {"schemaVersion": 1, **identity, "version": value, "versionCode": POLICY["versionCode"],
              "target": target, "toolVersions": tool_versions, "lockSha256": locks,
              "sourceFilesSha256": source_inventory, "reproducibility": "Pinned inputs and recorded provenance; byte-for-byte reproducibility is not claimed."}
    if target == 'android':
        result['androidRuntime'] = json.loads((ROOT / 'packaging/android/runtime-lock.json').read_text())
    else:
        result['pythonDistributions'] = {dist.metadata['Name']: dist.version for dist in importlib.metadata.distributions()}
    write_json(safe_output(output), result)
    return result


def verify_android_signers(artifact: Path, jar: Path | None) -> dict:
    """Check the actual APK on both sides of the Android 9 rotation boundary."""
    if not jar or not jar.is_file():
        raise ValueError("Android SDK apksigner is required")

    def run(*args: str) -> str:
        return subprocess.run(["java", "-jar", str(jar), *args], check=True,
                              capture_output=True, encoding="utf-8", errors="replace").stdout

    previous = POLICY["androidPreviousCertificateSha256"]
    current = POLICY["androidCertificateSha256"]
    rotation = POLICY["androidRotationMinSdk"]
    if previous == current or rotation != 28:
        raise ValueError("Invalid Android signing policy")
    # Check Android 9 separately so a later rotation cannot mask a missed boundary.
    ranges = [(24, rotation - 1, previous), (rotation, rotation, current), (rotation + 1, 36, current)]
    for low, high, signer in ranges:
        output = run("verify", "--print-certs", "--min-sdk-version", str(low),
                     "--max-sdk-version", str(high), str(artifact))
        actual = re.findall(r"^Signer #\d+ certificate SHA-256 digest: ([0-9a-f]{64})$", output, re.M)
        if actual != [signer]:
            raise ValueError(f"Unexpected Android signer for API {low}-{high}")

    lineage = run("lineage", "--in", str(artifact), "--print-certs")
    chain = re.findall(r"^Signer #\d+ in lineage certificate SHA-256 digest: ([0-9a-f]{64})$", lineage, re.M)
    permissions = re.findall(r"^Has (.+?) capability *: (true|false)$", lineage.split("Signer #2")[0], re.M)
    if chain != [previous, current] or dict(permissions) != {
        "installed data": "true", "shared UID": "false", "permission": "true",
        "rollback": "false", "auth": "false",
    }:
        raise ValueError("Unexpected Android signing lineage or capabilities")
    return {"androidCertificateSha256": current, "androidPreviousCertificateSha256": previous,
            "androidRotationMinSdk": rotation}


def finalize(artifact: Path, manifest_path: Path, apksigner_jar: Path | None) -> dict:
    artifact = safe_output(artifact)
    manifest = json.loads(manifest_path.read_text())
    # Detect a source edit during the build, including changes to tracked files.
    state = source_state(manifest["sourceDirty"])
    if state != {key: manifest[key] for key in state}:
        raise ValueError("Source state changed during build")
    for name, expected in manifest["sourceFilesSha256"].items():
        if digest(ROOT / name) != expected:
            raise ValueError(f"Source input changed during build: {name}")
    for name, expected in manifest["lockSha256"].items():
        if digest(ROOT / name) != expected:
            raise ValueError(f"Dependency input changed during build: {name}")
    inventory = []
    with zipfile.ZipFile(artifact) as archive:
        for member in archive.infolist():
            if member.is_dir():
                continue
            check_name(member.filename)
            inventory.append({"path": member.filename, "bytes": member.file_size})
        names = [entry["path"] for entry in inventory]
        internal = "assets/beta/build-manifest.json" if artifact.suffix == ".apk" else "MediaCatalog/build-manifest.json"
        if json.loads(archive.read(internal)) != manifest:
            raise ValueError("Internal manifest differs from build input manifest")
        root = internal.removesuffix("build-manifest.json")
        for path in TERMS:
            if names.count(root + path) != 1 or archive.read(root + path) != (ROOT / path).read_bytes():
                raise ValueError(f"Missing or mismatched distribution file: {path}")
        notice_index = root + "THIRD_PARTY_NOTICES/inventory.json"
        if notice_index not in names:
            raise ValueError("Final package has no third-party license inventory")
        notice_root = notice_index.removesuffix('inventory.json')
        notice_inventory = json.loads(archive.read(notice_index))
        if not notice_inventory.get('files'):
            raise ValueError('Final license inventory is empty')
        for entry in notice_inventory['files']:
            check_name(entry['path'])
            if hashlib.sha256(archive.read(notice_root + entry['path'])).hexdigest() != entry['sha256']:
                raise ValueError(f"Packaged original notice differs: {entry['path']}")
        if artifact.suffix == ".zip":
            for name in names:
                parts = PurePosixPath(name).parts
                if parts[0] != "MediaCatalog" or parts[1] not in POLICY["windowsTopLevel"]:
                    raise ValueError(f"Unexpected Windows top-level member: {name}")
        else:
            for name in names:
                top = PurePosixPath(name).parts[0]
                if top not in POLICY['androidTopLevel'] and not re.fullmatch(r'classes\d*\.dex', top):
                    raise ValueError(f'Unexpected Android top-level member: {name}')
            runtime = manifest['androidRuntime']
            ca = runtime['caBundle']
            if hashlib.sha256(archive.read(ca['apkPath'])).hexdigest() != ca['sha256']:
                raise ValueError('APK CA bundle differs from refreshed reviewed certifi bundle')
            for name, expected in runtime['nativeLibraries'].items():
                if hashlib.sha256(archive.read(name)).hexdigest() != expected:
                    raise ValueError(f'APK Python native runtime differs from pinned target: {name}')
    signing = {"androidCertificateSha256": None}
    if artifact.suffix == ".apk":
        signing = verify_android_signers(artifact, apksigner_jar)
    result = {**manifest, "artifact": {"filename": artifact.name, "bytes": artifact.stat().st_size, "sha256": digest(artifact)},
              "packageInventory": inventory, **signing}
    write_json(artifact.with_suffix(artifact.suffix + ".manifest.json"), result)
    artifact.with_suffix(artifact.suffix + ".sha256").write_text(f"{digest(artifact)}  {artifact.name}\n", encoding="ascii")
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("version")
    for command in ("prepare", "notices"):
        child = commands.add_parser(command)
        child.add_argument("--target", choices=("windows", "android"), required=True)
        child.add_argument("--output", type=Path, required=True)
        if command == "prepare":
            child.add_argument("--allow-dirty", action="store_true")
            child.add_argument("--tool", action="append", default=[])
    child = commands.add_parser("finalize")
    child.add_argument("--artifact", type=Path, required=True)
    child.add_argument("--manifest", type=Path, required=True)
    child.add_argument("--apksigner-jar", type=Path)
    args = parser.parse_args()
    if args.command == "version":
        print(version())
    elif args.command == "notices":
        print(f"Collected {len(notices(args.target, args.output)['files'])} original notice files")
    elif args.command == "prepare":
        prepare(args.target, args.output, args.allow_dirty, args.tool)
    else:
        result = finalize(args.artifact, args.manifest, args.apksigner_jar)
        print(json.dumps(result["artifact"]))


if __name__ == "__main__":
    main()
