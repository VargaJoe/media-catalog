"""Opt-in actual OSZK + exported Android recognition + disposable authenticated save proof.

This is a two-query public-book pilot, not an owner catalog migration. The browser
UI has a separate E2E; this pilot verifies real metadata-provider boundaries.
"""
import argparse
import json
import os
import sys
import tempfile
from pathlib import Path
from uuid import uuid4

ROOT = Path(__file__).resolve().parents[1]

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--run-public-sources', action='store_true', required=True)
    parser.add_argument('--browser-recognition-report', type=Path,
                        help='Actual browser pixel-recognition report from the local OCR pilot')
    options = parser.parse_args()
    report_dir = ROOT / 'artifacts/photo-fixtures'
    if options.browser_recognition_report:
        report = json.loads(options.browser_recognition_report.read_text(encoding='utf-8'))
        if isinstance(report, dict):
            assert report.get('status') == 'passed', 'Use a successful real browser recognition report'
            # Consume only pixel-recognition observations, never fixture search
            # records or source-prefilled draft fields from the browser suite.
            observations = {row['name']: {**row['recognition'], 'text': row['recognition']['raw_text'],
                                         'fixture': row['name']} for row in report['photos']}
        else:
            observations = {row['name']: {**row['result'], 'fixture': row['name']} for row in report}
        native = {'engine': observations['synthetic-hungarian-text.jpg']['engine']}
    else:
        native = json.loads((report_dir / 'native-recognition.json').read_text(encoding='utf-8'))
        observations = {row['fixture']: row for row in native['fixtures']}
    barcode = observations['synthetic-isbn-2019.jpg']
    text = observations['synthetic-hungarian-text.jpg']
    isbn = (next(row['raw_value'] for row in barcode['barcodes'] if row['format'] == 'EAN_13')
            if 'barcodes' in barcode else barcode['isbns'][0])
    assert isbn == '9789634157939' and 'A kis herceg' in text['text']
    work_parent = ROOT / 'artifacts/photo-pilot-runtime'
    work_parent.mkdir(parents=True, exist_ok=True)
    previous = Path.cwd()
    temporary = tempfile.TemporaryDirectory(dir=work_parent)
    repo = None
    try:
        work = Path(temporary.name)
        os.chdir(work)
        media = work / 'media'
        (media / 'covers').mkdir(parents=True)
        os.environ.update(MEDIA_CATALOG_ENV_FILE='', MEDIA_CATALOG_PASSWORD='disposable-photo-pilot',
                          MEDIA_CATALOG_PASSWORD_HASH='', MEDIA_CATALOG_MEDIA_DIR=str(media), ALLOWED_ORIGINS='',
                          GOOGLE_BOOKS_API_KEY='', GEMINI_API_KEY='')
        sys.path.insert(0, str(ROOT / 'src'))
        from fastapi.testclient import TestClient
        from api.main import app, get_item_repository
        from infrastructure.sqlite_item_repository import SQLiteItemRepository
        repo = SQLiteItemRepository(str(work / 'library.db'))
        app.dependency_overrides[get_item_repository] = lambda: repo
        with TestClient(app) as client:
            login = client.post('/api/auth/login', json={'password': 'disposable-photo-pilot', 'client': 'native'})
            login.raise_for_status()
            headers = {'Authorization': 'Bearer ' + login.json()['token']}
            searches = []
            # Review the visible OCR title into a search phrase without the
            # leading article. An exact author spelling/order can have no hits.
            for query in ({'source': 'oszk', 'isbn': isbn}, {'source': 'oszk', 'title': 'kis herceg'}):
                response = client.get('/api/book-search', params=query, headers=headers)
                response.raise_for_status()
                records = response.json()
                print('Public query:', query, 'results:', len(records), flush=True)
                assert records, 'Live OSZK coverage unexpectedly empty for ' + str(query)
                searches.append({'query': query, 'results': records})
                if 'isbn' in query:
                    import time
                    time.sleep(5.1)  # Honor the existing OSZK cooldown, no retry.
            candidate = searches[0]['results'][0]
            recognition = {'engine': native['engine'], 'raw_text': text['text'], 'isbns': [isbn]}
            payload = {
                'item': {'media_type': 'book', 'title': candidate['title'], 'authors': '; '.join(candidate['authors']),
                         'isbn': isbn, 'publisher': candidate['publisher'], 'publication_year': None, 'pages': None},
                'contributors': [{'name': name, 'role_type': 'author'} for name in candidate['authors']],
                'provenance': {'recognition': recognition, 'source_result': candidate, 'visual_match': None,
                               'edition_status': 'unverified'},
                'cover_choice': 'none', 'allow_duplicate': False,
            }
            # A reviewed edition uncertainty is deliberate: repeated ISBNs do
            # not justify copying a different printing's year/page count/cover.
            key = str(uuid4())
            saved = client.post('/api/book-photo/save', files={'payload': (None, json.dumps(payload, ensure_ascii=False))},
                                headers={**headers, 'Idempotency-Key': key})
            saved.raise_for_status()
            receipt = client.get('/api/book-photo/saves/' + key, headers=headers)
            receipt.raise_for_status()
            item_id = saved.json()['item_id']
            readback = client.get(f'/api/items/{item_id}', headers=headers)
            readback.raise_for_status()
            assert receipt.json()['provenance']['source_result'] == candidate
            assert receipt.json()['provenance']['recognition'] == recognition
            assert readback.json()['isbn'] == isbn and readback.json()['publication_year'] is None
            replay = client.post('/api/book-photo/save', files={'payload': (None, json.dumps(payload, ensure_ascii=False))},
                                 headers={**headers, 'Idempotency-Key': key})
            replay.raise_for_status()
            assert replay.json()['item_id'] == item_id and replay.json()['replayed']
            duplicate = client.post('/api/book-photo/save', files={'payload': (None, json.dumps(payload, ensure_ascii=False))},
                                    headers={**headers, 'Idempotency-Key': str(uuid4())})
            assert duplicate.status_code == 409 and duplicate.json()['detail']['code'] == 'duplicates'
            report = {'recognition_engine': native['engine'], 'barcode_fixture': barcode['fixture'], 'ocr_fixture': text['fixture'],
                      'synthetic_recognition_inputs': True, 'searches': searches, 'saved': saved.json(),
                      'readback': readback.json(), 'idempotent_replay': True, 'duplicate_blocked': True,
                      'edition_review': 'unverified; year/pages/cover deliberately not copied across repeated ISBN printings',
                      'catalog': 'temporary disposable SQLite; owner data untouched'}
            filename = 'browser-live-api-pilot.json' if options.browser_recognition_report else 'live-api-pilot.json'
            (report_dir / filename).write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')
            kind = 'browser pixel recognition' if options.browser_recognition_report else 'Android export'
            print(f'PASS: actual {kind} -> 2 live authenticated OSZK searches -> reviewed disposable save/readback/replay/duplicate.')
    finally:
        os.chdir(previous)
        if repo is not None:
            repo.engine.dispose()
        temporary.cleanup()

if __name__ == '__main__':
    main()
