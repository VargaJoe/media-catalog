"""Extract the pinned official CPython Windows ZIP under .build only; no installer runs."""
import hashlib
import io
import json
from pathlib import Path
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def main():
    lock = json.loads((ROOT / 'packaging/windows-toolchain.json').read_text())
    destination = ROOT / '.build/toolchains' / ('python-' + lock['version'])
    if (destination / 'python.exe').is_file():
        raise SystemExit(f'Toolchain already present; preserve it: {destination}')
    with urllib.request.urlopen(lock['url'], timeout=60) as response:
        raw = response.read()
    if hashlib.sha256(raw).hexdigest() != lock['sha256']:
        raise ValueError('Official Windows Python archive hash mismatch')
    destination.mkdir(parents=True, exist_ok=True)
    with zipfile.ZipFile(io.BytesIO(raw)) as archive:
        for entry in archive.infolist():
            target = (destination / entry.filename).resolve()
            if not target.is_relative_to(destination.resolve()):
                raise ValueError('Unsafe toolchain archive entry')
        archive.extractall(destination)
    print(destination / 'python.exe')


if __name__ == '__main__':
    main()
