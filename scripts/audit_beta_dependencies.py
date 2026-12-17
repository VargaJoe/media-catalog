"""Query OSV for exact installed Windows and actual Android wheel versions.

Only public package names/versions are sent. npm audit separately checks package-lock.
This is advisory coverage, not a claim that embedded C libraries or runtimes are safe.
"""
from __future__ import annotations

import argparse
from datetime import datetime, timezone
import email
import hashlib
import importlib.metadata
import json
from pathlib import Path
import urllib.request
import zipfile

ROOT = Path(__file__).resolve().parents[1]


def packages(target: str) -> list[dict]:
    result = {}
    if target == 'windows':
        for dist in importlib.metadata.distributions():
            result[(dist.metadata['Name'], dist.version)] = None
    else:
        manifest = json.loads((ROOT / '.build/android-python/wheelhouse-manifest.json').read_text())
        if manifest['bootstrap_only']:
            raise ValueError('Cannot audit bootstrap wheels as beta dependencies')
        for entry in manifest['wheels']:
            with zipfile.ZipFile(ROOT / '.build/android-python/wheels' / entry['filename']) as archive:
                name = next(n for n in archive.namelist() if n.endswith('.dist-info/METADATA'))
                meta = email.message_from_bytes(archive.read(name))
                result[(meta['Name'], meta['Version'])] = None
        runtime = json.loads((ROOT / 'packaging/android/runtime-lock.json').read_text())
        entry = next(e for e in runtime['runtimeArtifacts'] if e['filename'].endswith('.imy'))
        bootstrap = next((ROOT / '.build/gradle/caches/modules-2/files-2.1/com.chaquo.python.runtime/bootstrap').rglob(entry['filename']))
        if hashlib.sha256(bootstrap.read_bytes()).hexdigest() != entry['sha256']:
            raise ValueError('Unreviewed Chaquopy bootstrap bytes')
        with zipfile.ZipFile(bootstrap) as archive:
            if any(n.startswith('setuptools/') for n in archive.namelist()):
                raise ValueError('Bootstrap now includes setuptools code: reassess previous subset disposition')
            for name in archive.namelist():
                if name.endswith('.dist-info/METADATA'):
                    meta = email.message_from_bytes(archive.read(name))
                    result[(meta['Name'], meta['Version'])] = None
    return [{'package': {'name': name, 'ecosystem': 'PyPI'}, 'version': version} for name, version in sorted(result)]


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--target', choices=['windows', 'android'], required=True)
    parser.add_argument('--output', type=Path, required=True)
    args = parser.parse_args()
    queries = packages(args.target)
    request = urllib.request.Request('https://api.osv.dev/v1/querybatch',
        json.dumps({'queries': queries}).encode(), {'Content-Type': 'application/json'}, method='POST')
    with urllib.request.urlopen(request, timeout=60) as response:
        results = json.load(response)['results']
    findings = [{'package': query['package']['name'], 'version': query['version'],
                 'advisories': result.get('vulns', [])} for query, result in zip(queries, results) if result.get('vulns')]
    subset_advisories = {'GHSA-5rjg-fvgr-3xxf', 'GHSA-cx63-2mw6-8hw5', 'GHSA-h35f-9h28-mq5c',
                         'GHSA-xmj3-9gf7-h52w', 'PYSEC-2025-49', 'PYSEC-2026-1918', 'PYSEC-2026-3447'}
    for finding in findings:
        assessed_subset = args.target == 'android' and finding['package'] == 'setuptools' and finding['version'] == '68.2.2' and all(
            entry['id'] in subset_advisories for entry in finding['advisories'])
        finding['disposition'] = 'not-applicable-reviewed-subset' if assessed_subset else 'actionable'
        if assessed_subset:
            finding['reason'] = 'Exact hash-verified Chaquopy bootstrap contains pkg_resources only; affected setuptools package_index, _distutils/filelist and wheel modules are absent. Android does not build sdists or perform legacy Windows wheel installation.'
    actionable = [finding for finding in findings if finding['disposition'] == 'actionable']
    report = {'target': args.target, 'queriedAtUtc': datetime.now(timezone.utc).isoformat(),
              'source': 'https://api.osv.dev/v1/querybatch', 'packages': queries, 'findings': findings,
              'actionableFindingCount': len(actionable),
              'coverage': 'Exact Python distributions only; npm audit and native/runtime review remain separate.'}
    args.output.parent.mkdir(parents=True, exist_ok=True)
    args.output.write_text(json.dumps(report, indent=2) + '\n')
    print(f"{args.target}: {len(queries)} exact distributions, {len(findings)} raw package findings, {len(actionable)} actionable")
    for finding in findings:
        print(f"{finding['package']}=={finding['version']}: " + ', '.join(v['id'] for v in finding['advisories']))
    raise SystemExit(bool(actionable))


if __name__ == '__main__':
    main()
