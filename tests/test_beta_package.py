import importlib.util
import hashlib
import json
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch
import zipfile

SPEC = importlib.util.spec_from_file_location('beta_package', Path(__file__).parents[1] / 'scripts/beta_package.py')
beta = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(beta)


class BetaPackageTests(unittest.TestCase):
    def test_safe_output_and_escape(self):
        root = Path(tempfile.gettempdir()) / 'beta-policy-fixture'
        self.assertEqual(beta.safe_output(root / 'artifacts/v1/app.zip', root), (root / 'artifacts/v1/app.zip').resolve())
        for name in ['../owner.db', 'artifacts/../../owner.db', '.', 'artifacts']:
            with self.subTest(name=name), self.assertRaises(ValueError):
                beta.safe_output(root / name, root)

    def test_forbidden_private_and_rejected_members(self):
        for name in ['MediaCatalog/.env', 'assets/library.db', 'assets/0library.db', '../escape', 'C:/escape',
                     'assets/media/private.png', 'static/local-runtime/python.whl', 'assets/.env.local', 'backup.mcbackup',
                     'assets/signing.dpapi', 'assets/store.P12', 'keys/store.pfx', 'assets/android.keystore',
                     'assets/profile.jks', 'assets/private.key']:
            with self.subTest(name=name), self.assertRaises(ValueError):
                beta.check_name(name)
        beta.check_name('MediaCatalog/_internal/client-ui/static/catalog-identity.js')

    def test_android_signing_requires_sdk_and_distinct_identities(self):
        with self.assertRaisesRegex(ValueError, 'apksigner'):
            beta.verify_android_signers(Path('candidate.apk'), None)
        with patch.dict(beta.POLICY, androidCertificateSha256=beta.POLICY['androidPreviousCertificateSha256']):
            with self.assertRaisesRegex(ValueError, 'policy'):
                beta.verify_android_signers(Path('candidate.apk'), Path(__file__))

    def test_android_signing_checks_both_api_ranges_and_lineage(self):
        previous = beta.POLICY['androidPreviousCertificateSha256']
        current = beta.POLICY['androidCertificateSha256']
        old = f'Signer #1 certificate SHA-256 digest: {previous}\n'
        new = f'Signer #1 certificate SHA-256 digest: {current}\n'
        proof = (f'Signer #1 in lineage certificate SHA-256 digest: {previous}\n'
                 'Has installed data capability: true\nHas shared UID capability    : false\n'
                 'Has permission capability    : true\nHas rollback capability      : false\n'
                 'Has auth capability          : false\n'
                 f'Signer #2 in lineage certificate SHA-256 digest: {current}\n')

        def verify(*reports):
            results = [beta.subprocess.CompletedProcess([], 0, stdout=report) for report in reports]
            with patch.object(beta.subprocess, 'run', side_effect=[results[0], results[1], results[1], results[2]]) as run:
                result = beta.verify_android_signers(Path('candidate.apk'), Path(__file__))
                for call, low, high in zip(run.call_args_list, ('24', '28', '29'), ('27', '28', '36')):
                    self.assertEqual(call.args[0][-5:], ['--min-sdk-version', low, '--max-sdk-version', high, 'candidate.apk'])
                    self.assertTrue(call.kwargs['check'])
                return result

        self.assertEqual(verify(old, new, proof), {
            'androidCertificateSha256': current, 'androidPreviousCertificateSha256': previous,
            'androidRotationMinSdk': 28,
        })
        for reports in [(old, old, proof), (new, new, proof), (old, new + old, proof),
                        (old, new, ''), (old, new, proof.replace(previous, current)),
                        (old, new, proof.replace('permission capability    : true', 'permission capability    : false')),
                        (old, new, proof.replace('rollback capability      : false', 'rollback capability      : true')),
                        (old, new, proof.replace('true', 'false'))]:
            with self.subTest(reports=reports), self.assertRaises(ValueError):
                verify(*reports)

    def test_clean_candidate_required(self):
        with patch.object(beta, 'git', return_value=' M VERSION'):
            with self.assertRaisesRegex(ValueError, 'clean source'):
                beta.source_state(False)

    def test_original_license_path_filter(self):
        for name in ['numpy.dist-info/licenses/LICENSE.txt', 'cv2/LICENSE-3RD-PARTY.txt', 'META-INF/NOTICE']:
            self.assertTrue(beta.license_file(name))
        for name in ['packaging/licenses/__init__.py', 'packaging/licenses/_spdx.pyc', 'README.md']:
            self.assertFalse(beta.license_file(name))

    def test_version_requires_all_sources_and_monotonic_android_code(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / 'android/app').mkdir(parents=True)
            (root / 'VERSION').write_text('1.2.3-beta.1\n')
            for name in ['package.json', 'package-lock.json']:
                (root / name).write_text(json.dumps({'version': '1.2.3-beta.1'}))
            (root / 'android/app/build.gradle').write_text(f'versionCode {beta.POLICY["versionCode"]}')
            self.assertEqual(beta.version(root), '1.2.3-beta.1')
            (root / 'android/app/build.gradle').write_text(f'versionCode {beta.POLICY["previousAndroidVersionCode"]}')
            with self.assertRaisesRegex(ValueError, 'versionCode'):
                beta.version(root)
            (root / 'VERSION').write_text('../../owner')
            with self.assertRaisesRegex(ValueError, 'semantic version'):
                beta.version(root)

    def test_sidecar_hashes_final_bytes_and_verifies_internal_manifest(self):
        with tempfile.TemporaryDirectory(dir=beta.ROOT / '.build') as directory:
            folder = Path(directory)
            manifest = {'sourceCommit': 'a' * 40, 'sourceDirty': False, 'sourceFilesSha256': {}, 'lockSha256': {}}
            path = folder / 'manifest.json'
            beta.write_json(path, manifest)
            artifact = folder / 'beta.zip'
            with zipfile.ZipFile(artifact, 'w') as archive:
                archive.writestr('MediaCatalog/build-manifest.json', json.dumps(manifest))
                for name in beta.TERMS:
                    archive.writestr('MediaCatalog/' + name, (beta.ROOT / name).read_bytes())
                notice = b'original dependency grant'
                archive.writestr('MediaCatalog/THIRD_PARTY_NOTICES/dependency/LICENSE', notice)
                archive.writestr('MediaCatalog/THIRD_PARTY_NOTICES/inventory.json', json.dumps({'files': [
                    {'path': 'dependency/LICENSE', 'sha256': hashlib.sha256(notice).hexdigest()}
                ]}))
            with patch.object(beta, 'source_state', return_value={k: manifest[k] for k in ['sourceCommit', 'sourceDirty']}):
                result = beta.finalize(artifact, path, None)
            self.assertEqual(result['artifact']['sha256'], beta.digest(artifact))
            self.assertEqual(result['artifact']['bytes'], artifact.stat().st_size)
            self.assertNotIn('artifact', json.loads(path.read_text()))
            with zipfile.ZipFile(artifact, 'a') as archive:
                archive.writestr('MediaCatalog/library.db', 'private')
            with patch.object(beta, 'source_state', return_value={k: manifest[k] for k in ['sourceCommit', 'sourceDirty']}):
                with self.assertRaisesRegex(ValueError, 'Forbidden'):
                    beta.finalize(artifact, path, None)

    def test_project_distribution_terms(self):
        # Only first-party declarations. Third-party grants must remain intact.
        expected = {
            "LICENSE": "d11baebe82e73f7c7aba29e363219e36926392b1f60e50dcaf40d7eb13c16794",
            "licenses/MediaCatalog-artwork.txt": "a39123236102aa1821165d2d2fe5c5f997a73fe76265c63bd5350df7a8b65937",
            "NOTICE.md": "92172f45e38637e6de8195d17825e7f73d56cb78e42de9a7a37664ec2e62d785",
        }
        self.assertEqual(set(beta.TERMS), set(expected))
        for name, digest in expected.items():
            text = (beta.ROOT / name).read_text(encoding="utf-8")
            self.assertEqual(hashlib.sha256(text.encode("utf-8")).hexdigest(), digest, name)
        package = json.loads((beta.ROOT / 'package.json').read_text())
        lock = json.loads((beta.ROOT / 'package-lock.json').read_text())
        for data in (package, lock['packages']['']):
            self.assertEqual(data['license'], 'SEE LICENSE IN LICENSE')
        readme = (beta.ROOT / 'README.md').read_text(encoding='utf-8')
        for path in beta.TERMS:
            self.assertIn(f']({path})', readme)
        self.assertIn('LicenseRef-MediaCatalog-1.1 AND LicenseRef-MediaCatalog-Artwork-1.1',
                      (beta.ROOT / 'Dockerfile').read_text())

    def test_checked_in_version_is_coherent(self):
        self.assertEqual(beta.version(), (beta.ROOT / 'VERSION').read_text().strip())

    def test_android_runtime_inventory_requires_every_declared_artifact_and_pom(self):
        with tempfile.TemporaryDirectory(dir=beta.ROOT / '.build') as directory:
            root = Path(directory)
            archive = root / 'runtime.aar'
            with zipfile.ZipFile(archive, 'w') as target:
                target.writestr('META-INF/LICENSE', 'original runtime grant')
            pom = root / 'runtime.pom'
            pom.write_text('<project><licenses><license><name>Apache-2.0</name></license></licenses></project>')
            entry = {'group': 'example.runtime', 'name': 'runtime', 'version': '1.0',
                     'artifact': archive.name, 'file': str(archive), 'sha256': beta.digest(archive),
                     'pomFile': str(pom), 'pomSha256': beta.digest(pom)}
            report = root / 'runtime.json'
            bootstrap = root / 'bootstrap.imy'
            bootstrap.write_bytes(archive.read_bytes())
            data = {'schemaVersion': 2, 'configuration': 'betaRuntimeClasspath', 'moduleArtifactCount': 1,
                    'artifacts': [entry], 'bootstrap': {'file': str(bootstrap), 'sha256': beta.digest(bootstrap)}}
            beta.write_json(report, data)
            self.assertEqual(beta.android_runtime_dependencies(report), [entry])
            # A partial cache/report cannot turn into a silently reduced notice set.
            data['moduleArtifactCount'] = 2
            beta.write_json(report, data)
            with self.assertRaisesRegex(ValueError, 'Incomplete'):
                beta.android_runtime_dependencies(report)
            data['moduleArtifactCount'] = 1
            beta.write_json(report, data)
            original = archive.read_bytes()
            archive.unlink()
            with self.assertRaisesRegex(ValueError, 'bytes missing'):
                beta.android_runtime_dependencies(report)
            archive.write_bytes(original)
            pom.write_text('changed declaration')
            with self.assertRaisesRegex(ValueError, 'hash mismatch'):
                beta.android_runtime_dependencies(report)
            pom.unlink()
            with self.assertRaisesRegex(ValueError, 'bytes missing'):
                beta.android_runtime_dependencies(report)

    def test_android_runtime_inventory_rejects_cache_scan_format_and_empty_result(self):
        with tempfile.TemporaryDirectory(dir=beta.ROOT / '.build') as directory:
            report = Path(directory) / 'runtime.json'
            report.write_text('[]')
            with self.assertRaisesRegex(ValueError, 'Stale'):
                beta.android_runtime_dependencies(report)
            beta.write_json(report, {'schemaVersion': 2, 'configuration': 'betaRuntimeClasspath',
                                     'moduleArtifactCount': 0, 'artifacts': []})
            with self.assertRaisesRegex(ValueError, 'Incomplete'):
                beta.android_runtime_dependencies(report)


if __name__ == '__main__':
    unittest.main()
