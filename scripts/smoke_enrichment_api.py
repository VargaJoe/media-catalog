"""Exercise the real authenticated HTTP API against a disposable catalog.

Default: no provider calls. --live-oszk: one ISBN lookup, no retries.
--case-file: replay saved real-source evidence without another provider request.
All modes use disposable catalogs without reading the owner's database or using browser/MCP.
"""
import argparse
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone

ROOT = Path(__file__).resolve().parents[1]


def serve(directory):
    os.chdir(directory)
    sys.path.insert(0, str(ROOT / 'src'))
    import uvicorn
    from api.main import app
    listener = socket.socket()
    listener.bind(('127.0.0.1', 0))
    print(f'API_PORT={listener.getsockname()[1]}', flush=True)
    server = uvicorn.Server(uvicorn.Config(app, log_level='error', access_log=False))

    @app.post('/api/__smoke_shutdown', include_in_schema=False)
    def shutdown():
        server.should_exit = True
        return {'stopping': True}

    server.run(sockets=[listener])


def exercise_saved_case(request, route, item, body):
    """Review a real-source proposal on disposable items, including failure isolation."""
    if str(ROOT / 'src') not in sys.path:
        sys.path.insert(0, str(ROOT / 'src'))
    from domain.enrichment import EnrichmentRequest
    body = EnrichmentRequest.model_validate(body).model_dump(mode='json')
    assert item.get('height_mm') and item['height_mm'] > 0, 'Case needs an independent measured height fixture'
    assert 'height_mm' not in body['changes'], 'Keep the independent height_mm fixture outside candidate changes'
    assert 'height' not in body['changes'] or isinstance(body['changes']['height']['value'], str), \
        'Case height candidate must be catalog-description text with its source units'
    missing_scalar = next((field for field in ('pages', 'weight_g')
        if field in body['changes'] and item.get(field) is None), None)
    assert missing_scalar, 'Case needs missing pages or weight_g'
    person = request('POST', '/api/people', {'name': 'Disposable existing author'})
    request('POST', route + '/people', {'person_id': person['id'], 'role_type': 'author'})
    original_people = request('GET', route + '/people')
    request('PUT', route + '/metadata', {'height': item.get('height')})
    original_metadata = request('GET', route + '/metadata')
    preview = request('POST', route + '/enrichment/preview', body)
    normalized = {row['field']: row['proposed'] for row in preview['rows']}
    assert preview['source_details'] == body.get('source_details')
    assert any(row['conflict'] for row in preview['rows']), 'Case must include a deliberate current/proposed conflict'
    assert request('GET', route + '/enrichment') == []
    assert request('GET', route) == item
    proposal = request('POST', route + '/enrichment', body)
    path = f'/api/enrichment/{proposal["id"]}'
    reread = request('GET', path)
    assert {row['field']: row for row in reread['rows']} == {row['field']: row for row in proposal['rows']}
    assert reread['state'] == 'pending'
    for row in reread['rows']:
        claim = body['changes'][row['field']]
        assert row['proposed'] == normalized[row['field']] and row['evidence'] == claim['evidence']
    assert reread['source_details'] == body.get('source_details')
    assert request('GET', route) == item
    choices = {row['field']: 'current' if row['conflict'] else 'proposed' for row in reread['rows']}
    accepted = {row['field']: row['proposed'] for row in reread['rows']
        if choices[row['field']] == 'proposed' and row['changed']}
    assert accepted, 'Case must contain at least one missing field'

    # location is excluded from enrichment, so this probe never changes a candidate field.
    request('PUT', route, {'location': 'Intervening disposable edit ' + secrets.token_hex(8)})
    changed = request('GET', route)
    request('POST', path + '/apply', {'revision': reread['revision'], 'choices': choices}, expected=409)
    assert request('GET', route) == changed
    assert request('GET', route + '/people') == original_people
    assert request('GET', route + '/metadata') == original_metadata
    fresh = request('GET', path)
    applied = request('POST', path + '/apply', {'revision': fresh['revision'], 'choices': choices})
    assert applied['state'] == 'applied'
    rows = {row['field']: row for row in request('GET', path)['rows']}
    for field, value in accepted.items():
        assert rows[field]['current'] == value
    for row in reread['rows']:
        if choices[row['field']] == 'current':
            assert rows[row['field']]['current'] == row['current']
    assert request('GET', route)['height_mm'] == item['height_mm']
    assert all(link in request('GET', route + '/people') for link in original_people)
    after_metadata = request('GET', route + '/metadata')
    for field in original_metadata:
        assert after_metadata[field] == (str(accepted[field]) if field in accepted else original_metadata[field])
    request('POST', path + '/apply', {'revision': applied['revision'], 'choices': choices}, expected=409)

    # A fresh revision alone cannot authorize undo across a later conflicting edit.
    scalar = missing_scalar
    request('PUT', route, {scalar: accepted[scalar] + 1})
    undo_conflict = request('GET', path)
    assert not undo_conflict['can_undo']
    request('POST', path + '/undo', {'revision': undo_conflict['revision']}, expected=409)
    assert request('GET', route)[scalar] == accepted[scalar] + 1
    request('PUT', route, {scalar: accepted[scalar]})
    fresh = request('GET', path)
    undone = request('POST', path + '/undo', {'revision': fresh['revision']})
    assert undone['state'] == 'undone' and undone['source_details'] == body.get('source_details')
    restored = {row['field']: row['current'] for row in undone['rows']}
    assert restored == {row['field']: row['current'] for row in reread['rows']}
    # Relationship IDs may be recreated on undo; compare the original people/roles.
    links = lambda rows: sorted((row['person_id'], row['role_type'], row['character_name']) for row in rows)
    assert links(request('GET', route + '/people')) == links(original_people)
    assert request('GET', route + '/metadata') == original_metadata
    assert request('GET', route)['height_mm'] == item['height_mm']

    if 'height' in body['changes']:
        height_body = {**body, 'changes': {'height': body['changes']['height']}}
        height = request('POST', route + '/enrichment', height_body)
        height_path = f'/api/enrichment/{height["id"]}'
        applied_height = request('POST', height_path + '/apply',
            {'revision': height['revision'], 'choices': {'height': 'proposed'}})
        after = request('GET', route)
        assert str(after['height']) == str(normalized['height']) and after['height_mm'] == item['height_mm']
        if 'height' in original_metadata:
            assert request('GET', route + '/metadata')['height'] == str(normalized['height'])
        if applied_height['state'] == 'applied':
            request('POST', height_path + '/undo', {'revision': applied_height['revision']})
        else:
            assert applied_height['state'] == 'rejected'  # unchanged height is a reviewed no-op
        assert request('GET', route)['height'] == item['height']
        assert request('GET', route + '/metadata') == original_metadata

    second_item = request('POST', '/api/items', {key: item[key] for key in
        ('title', 'media_type', 'isbn', 'publication_year', 'publisher', 'language', 'format')})
    second_route = f'/api/items/{second_item["id"]}'
    second = request('POST', second_route + '/enrichment', body)
    request('POST', '/api/items/2147483647/enrichment', body, expected=404)
    assert request('GET', f'/api/enrichment/{second["id"]}')['state'] == 'pending'
    assert request('GET', path)['state'] == 'undone'
    assert request('GET', second_route) == second_item
    assert len(request('GET', route + '/enrichment')) == (2 if 'height' in body['changes'] else 1)
    return ['saved payload and evidence readback', 'dry-run saves nothing', 'proposal changes no item',
        'current/proposed conflict', 'intervening edit stale 409 with no partial changes',
        'explicit keep/apply', 'replayed apply 409', 'fresh-revision undo conflict 409',
        'conditional undo restores fields, metadata and contributors', 'height preserves measured height_mm',
        'one book 404 leaves other proposals readable']


def smoke(live, case_file=None):
    import httpx
    case = json.loads(Path(case_file).read_text(encoding='utf-8')) if case_file is not None else None
    if case_file is not None and (not isinstance(case, dict)
            or not isinstance(case.get('item'), dict) or not isinstance(case.get('proposal'), dict)):
        raise ValueError('Case must be an object containing item and proposal objects')
    artifacts = ROOT / 'artifacts'
    artifacts.mkdir(exist_ok=True)
    password = secrets.token_urlsafe(24)
    with tempfile.TemporaryDirectory(prefix='api-smoke-', dir=artifacts) as directory:
        media = Path(directory) / 'media'
        media.mkdir()
        env = {**os.environ, 'MEDIA_CATALOG_ENV_FILE': '', 'MEDIA_CATALOG_PASSWORD': password,
               'MEDIA_CATALOG_PASSWORD_HASH': '', 'MEDIA_CATALOG_MEDIA_DIR': str(media),
               'ALLOWED_ORIGINS': '', 'PYTHONPYCACHEPREFIX': str(artifacts / 'pycache')}
        log_path = Path(directory) / 'server.log'
        with log_path.open('w', encoding='utf-8') as log:
            server = subprocess.Popen([sys.executable, '-u', str(Path(__file__).resolve()),
                                       '--serve', directory], cwd=ROOT, env=env,
                                      stdout=log, stderr=log,
                                      creationflags=subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0)
            token = None
            port = None
            try:
                deadline = time.monotonic() + 30
                port = None
                while time.monotonic() < deadline:
                    for line in log_path.read_text(encoding='utf-8').splitlines():
                        if line.startswith('API_PORT='):
                            port = int(line.split('=', 1)[1])
                    if port:
                        break
                    if server.poll() is not None:
                        raise RuntimeError('Disposable API server exited during startup')
                    time.sleep(.1)
                if not port:
                    raise RuntimeError('Disposable API server startup timeout')
                with httpx.Client(base_url=f'http://127.0.0.1:{port}', timeout=25, trust_env=False) as client:
                    ready_deadline = time.monotonic() + 10
                    while True:
                        try:
                            client.get('/api/server-info').raise_for_status()
                            break
                        except httpx.HTTPError:
                            if time.monotonic() >= ready_deadline:
                                raise RuntimeError('Disposable API server readiness timeout') from None
                            time.sleep(.1)

                    def request(method, path, body=None, expected=200):
                        response = client.request(method, path, json=body)
                        if response.status_code != expected:
                            raise RuntimeError(f'{method} {path}: expected {expected}, got {response.status_code}')
                        return response.json()

                    request('GET', '/api/items', expected=401)
                    login = request('POST', '/api/auth/login', {'password': password, 'client': 'native'})
                    token = login['token']
                    client.headers['Authorization'] = 'Bearer ' + token
                    schema = request('GET', '/openapi.json')
                    assert '/api/items/{item_id}/metadata-search' in schema['paths']
                    sources = request('GET', '/api/book-search/sources')
                    assert any(s['id'] == 'oszk' and s['available'] for s in sources)
                    item = request('POST', '/api/items', case['item'] if case else {'title': '365 mese lányoknak',
                        'media_type': 'book', 'isbn': '9789634376415', 'language': 'Hungarian'})
                    route = f'/api/items/{item["id"]}'
                    page = request('GET', '/api/catalog-page?media_type=book&language=Hungarian&limit=1')
                    assert page['items'][0]['id'] == item['id']
                    fields = request('GET', '/api/enrichment-fields')
                    assert 'pages' in fields['fields']
                    if case:
                        checks = exercise_saved_case(request, route, item, case['proposal'])
                        print(json.dumps({'result': 'PASS', 'transport': 'authenticated HTTP',
                            'catalog': 'disposable', 'provider_requests': 0,
                            'evidence': 'saved source payload supplied by --case-file', 'checks': checks}, indent=2))
                        return
                    candidate = None
                    if live:
                        # One call only. Stop on provider error or missing candidate.
                        candidates = request('GET', route + '/metadata-search?source=oszk')
                        candidate = next((r for r in candidates if r['edition_match'] == 'exact_isbn'
                                          and r.get('pages')), None)
                        if candidate is None:
                            raise RuntimeError('No exact-ISBN page-count candidate returned by OSZK')
                    value = candidate['pages'] if candidate else 368
                    details = candidate['source_details'] if candidate else {
                        'record_id': 'synthetic-fixture', 'database': 'test fixture',
                        'raw_record': '=300 $a368 p.', 'field_evidence': {'pages': '=300 $a368 p.'}, 'notes': []}
                    evidence = {'url': candidate['source_urls'][0] if candidate else 'https://example.com/test-fixture',
                        'title': 'OSZK NEKTÁR' if live else 'Synthetic API smoke fixture',
                        'excerpt': details['field_evidence'].get('pages', f'Pages: {value}')[:2000],
                        'accessed_at': datetime.now(timezone.utc).isoformat()}
                    body = {'source': 'oszk' if live else 'synthetic API smoke',
                        'edition_note': f'ISBN 9789634376415; record {candidate["source_id"]}' if candidate else 'Synthetic API workflow test',
                        'changes': {'pages': {'value': value, 'kind': 'source', 'evidence': [evidence]}},
                        'source_details': details}
                    preview = request('POST', route + '/enrichment/preview', body)
                    assert preview['rows'][0]['proposed'] == value
                    assert preview['source_details'] == details
                    assert request('GET', route)['pages'] is None
                    assert request('GET', route + '/enrichment') == []
                    proposal = request('POST', route + '/enrichment', body)
                    assert request('GET', route)['pages'] is None
                    applied = request('POST', f'/api/enrichment/{proposal["id"]}/apply',
                        {'revision': proposal['revision'], 'choices': {'pages': 'proposed'}})
                    assert request('GET', route)['pages'] == value
                    request('POST', f'/api/enrichment/{proposal["id"]}/apply',
                        {'revision': proposal['revision'], 'choices': {'pages': 'proposed'}}, expected=409)
                    undone = request('POST', f'/api/enrichment/{proposal["id"]}/undo', {'revision': applied['revision']})
                    assert undone['state'] == 'undone' and request('GET', route)['pages'] is None
                    assert undone['source_details'] == details and request('GET', route)['extras'] is None
                    print(json.dumps({'result': 'PASS', 'transport': 'authenticated HTTP; no browser or MCP',
                        'catalog': 'disposable', 'provider_requests': 1 if live else 0,
                        'provider': 'oszk' if live else 'synthetic', 'pages': value,
                        'source_record': candidate['source_id'] if candidate else None,
                        'checks': ['auth', 'OpenAPI', 'catalog read', 'source discovery', 'dry-run',
                                   'proposal', 'apply', 'stale revision 409', 'undo',
                                   'raw source retained separately', 'extras unchanged']}, ensure_ascii=False, indent=2))
            finally:
                if port and token and server.poll() is None:
                    try:
                        httpx.post(f'http://127.0.0.1:{port}/api/__smoke_shutdown',
                            headers={'Authorization': 'Bearer ' + token}, timeout=3, trust_env=False)
                    except httpx.HTTPError:
                        server.terminate()
                elif server.poll() is None:
                    server.terminate()
                try:
                    server.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    server.kill()
                    server.wait(timeout=10)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--live-oszk', action='store_true', help='One live ISBN query; no retries')
    mode.add_argument('--case-file', help='Private JSON with item and proposal; replay saved evidence on disposable items only')
    parser.add_argument('--serve', help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.serve:
        serve(args.serve)
    else:
        smoke(args.live_oszk, args.case_file)
