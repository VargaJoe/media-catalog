"""Disposable real API for browser tests; never reads the owner's environment/media/database."""
import base64
import os
from pathlib import Path
import socket
import sys
import tempfile
import types
import threading
import time

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / 'src'))


def run_fixture_server(app, listener):
    """Release a disposable API when its Windows venv redirector is stopped."""
    import uvicorn
    parent = os.getppid()
    server = uvicorn.Server(uvicorn.Config(app, log_level='error', access_log=False,
                                          timeout_graceful_shutdown=1))

    def watch_parent():
        if os.name == 'nt':
            import ctypes
            kernel = ctypes.WinDLL('kernel32', use_last_error=True)
            kernel.OpenProcess.restype = ctypes.c_void_p
            handle = kernel.OpenProcess(0x00100000, False, parent)
            if handle:
                try:
                    kernel.WaitForSingleObject(ctypes.c_void_p(handle), 0xFFFFFFFF)
                finally:
                    kernel.CloseHandle(ctypes.c_void_p(handle))
        else:
            while os.getppid() == parent:
                time.sleep(.1)
        server.should_exit = True

    threading.Thread(target=watch_parent, daemon=True).start()
    try:
        server.run(sockets=[listener])
    finally:
        listener.close()


def main(*, login_limit=10):
    import uvicorn
    with tempfile.TemporaryDirectory(prefix='media-catalog-e2e-') as temporary:
        work = Path(temporary)
        os.chdir(work)
        media = work / 'media'
        (media / 'covers').mkdir(parents=True)
        (media / 'covers' / 'fixture.png').write_bytes(base64.b64decode(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII='))
        os.environ.update(MEDIA_CATALOG_ENV_FILE='', MEDIA_CATALOG_PASSWORD='e2e-test-password', MEDIA_CATALOG_PASSWORD_HASH='',
                          MEDIA_CATALOG_MEDIA_DIR=str(media), ALLOWED_ORIGINS='',
                          MEDIA_CATALOG_SERVER_NAME='Integration catalog')
        external = types.ModuleType('infrastructure.external_book_search')
        for name in ('search_open_library', 'import_remote_cover', 'search_mokka_z3950',
                     'search_google_gemini', 'search_google_books', 'build_mokka_query_debug'):
            setattr(external, name, lambda *args, **kwargs: [])
        external.gemini_available = lambda: False
        external.google_books_available = lambda: False
        sys.modules['infrastructure.external_book_search'] = external
        oszk = types.ModuleType('infrastructure.oszk_book_search')
        def oszk_fixture(**kwargs):
            from types import SimpleNamespace
            return [SimpleNamespace(title='OSZK fixture edition', isbn=kwargs.get('isbn'),
                source='oszk', source_id='fixture-2019', source_urls=['https://nektar.oszk.hu/'],
                edition_match='exact_isbn', publication_year=2019, pages=368, height='25 cm',
                series='Fixture series', translators=['Fixture Translator'], illustrators=['Fixture Illustrator'], extras=None,
                source_details={'record_id': 'fixture-2019', 'database': 'OSZK fixture',
                    'raw_record': '=001 fixture-2019\n=300 $a368 p.$c25 cm\n=700 $aFixture Translator$eford.\n<img src=x onerror=alert(1)>',
                    'field_evidence': {'pages': '300 $a368 p.', 'height': '300 $c25 cm', 'series': '490 $aFixture series',
                        'translators': '700 $aFixture Translator$eford.', 'illustrators': '700 $aFixture Illustrator$eill.'},
                    'notes': [{'field': 'dimensions', 'label': 'Catalog dimensions', 'value': '25 cm',
                        'reason': 'Catalog description; not a measured height.'},
                        {'field': 'unknown_role', 'label': 'Unmapped responsibility', 'value': '<img src=x onerror=alert(1)>',
                         'reason': 'Role abbreviation is uncertain; retained as source data.'}]})]
        oszk.search_oszk = oszk_fixture
        oszk.oszk_available = lambda: True
        sys.modules['infrastructure.oszk_book_search'] = oszk
        from api.main import app
        # Controlled multi-lifecycle tests may need a larger fixture budget;
        # production policy and this fixture's normal default remain unchanged.
        app.state.owner_auth.login_limit = login_limit
        listener = socket.socket()
        listener.bind(('127.0.0.1', 0))
        print(f'FIXTURE_PORT={listener.getsockname()[1]}', flush=True)
        run_fixture_server(app, listener)


if __name__ == '__main__':
    main()
