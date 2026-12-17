"""Check resolved beta runtime and reviewed build-tool bytes against official HTTPS checksums.

Used when reviewing the initial Gradle verification metadata. Never updates trusted
checksums automatically; unresolved or mismatched artifacts fail the command.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
from pathlib import Path
import urllib.error
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
CACHE = ROOT / '.build/gradle/caches/modules-2/files-2.1'


def verify(entry: dict) -> dict:
    path = Path(entry['file'])
    group, name, version = entry['group'], entry['name'], entry['version']
    route = '/'.join([group.replace('.', '/'), name, version, path.name])
    if group.startswith(('androidx.', 'com.android.', 'com.google.android.', 'com.google.mlkit')):
        origins = ['https://dl.google.com/dl/android/maven2/']
    elif group == 'com.chaquo.python' and name == 'target':
        origins = ['https://chaquo.com/maven/']
    else:
        origins = ['https://repo.maven.apache.org/maven2/', 'https://dl.google.com/dl/android/maven2/']
    raw = path.read_bytes()
    for origin in origins:
        for algorithm in ('sha256', 'sha1'):
            url = origin + route + '.' + algorithm
            try:
                with urllib.request.urlopen(url, timeout=20) as response:
                    expected = response.read().decode().strip().split()[0].lower()
            except urllib.error.HTTPError as error:
                if error.code in (403, 404):
                    continue
                raise
            actual = hashlib.new(algorithm, raw).hexdigest()
            if expected != actual:
                raise ValueError(f'Official checksum mismatch: {group}:{name}:{version}:{path.name}')
            return {'group': group, 'name': name, 'version': version, 'file': path.name,
                    'sha256': hashlib.sha256(raw).hexdigest(), 'verifiedChecksumUrl': url,
                    'upstreamChecksumAlgorithm': algorithm}
    raise ValueError(f'No official checksum available: {group}:{name}:{version}:{path.name}')


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    report = json.loads((ROOT / 'android/app/build/reports/beta-runtime-dependencies.json').read_text())
    if not isinstance(report, dict) or report.get('schemaVersion') != 2:
        raise ValueError('Rerun :app:writeBetaRuntimeDependencies to resolve actual runtime artifacts')
    entries = report['artifacts']
    if not entries or report['moduleArtifactCount'] != len(entries):
        raise ValueError('Incomplete resolved runtime artifact inventory')
    for group, name, version in [('com.android.tools.build','gradle','8.13.0'),
                                  ('com.chaquo.python','gradle','17.2.0'),
                                  ('com.google.gms','google-services','4.4.4'),
                                  ('com.android.tools.build','aapt2','8.13.0-13719691')]:
        for path in (CACHE / group / name / version).glob('*/*'):
            if path.suffix != '.jar' and not (name == 'aapt2' and path.suffix == '.pom'):
                continue
            entries.append({'group': group, 'name': name, 'version': version, 'file': str(path)})
    # Recheck the explicit reviewed detached-tool inventory as well. This preserves
    # lint/aapt2 coverage when regenerating the report; it never discovers/trusts
    # an arbitrary cache tree or approves a new checksum from local bytes alone.
    reviewed = json.loads((ROOT / 'packaging/gradle-bootstrap-verification.json').read_text())
    for item in reviewed['artifacts']:
        if Path(item['file']).name != item['file']:
            raise ValueError('Reviewed artifact filename must be a basename')
        path = next((CACHE / item['group'] / item['name'] / item['version']).rglob(item['file']))
        entries.append({**item, 'file': str(path)})
    entries = list({entry['file']: entry for entry in entries}.values())
    with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
        result = list(pool.map(verify, entries))
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps({'schemaVersion': 1, 'artifacts': result,
        'scope': 'Resolved beta runtime AAR/JAR and explicit reviewed detached build tools; full transitive graph additionally pinned by verification-metadata.xml.'}, indent=2) + '\n')
    print(f'Independently verified {len(result)} runtime/plugin artifacts against official repository checksums')


if __name__ == '__main__':
    main()
