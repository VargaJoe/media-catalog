import json
from pathlib import Path
import sys
import tempfile
import threading
import time

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import webview
from desktop import AssetServer, ClientProfile, bundled_assets, install_navigation_guard

result = {"passed": False}
opened = []
temporary = tempfile.TemporaryDirectory()
server = AssetServer(bundled_assets())
threading.Thread(target=server.serve_forever, daemon=True).start()
window = webview.create_window('Media Catalog smoke', server.origin, hidden=True,
                               js_api=ClientProfile(Path(temporary.name) / 'client.json'))
window.events.before_show += lambda: install_navigation_guard(window, server.origin, opened.append)

def smoke():
    try:
        if not window.events.loaded.wait(25):
            raise RuntimeError('UI load timed out')
        end = time.monotonic() + 10
        state = None
        while time.monotonic() < end:
            state = window.evaluate_js("JSON.stringify({native: window.MEDIA_CATALOG_CLIENT, bridge: !!window.pywebview?.api?.load_profile, panel: !document.getElementById('connection-panel')?.hidden, message: document.getElementById('connection-message')?.textContent})")
            state = json.loads(state)
            if state['bridge'] and state['panel']:
                break
            time.sleep(.2)
        version = (Path(__file__).resolve().parents[1] / 'VERSION').read_text().strip()
        assert state['native'] == {'native': True, 'platform': 'windows', 'version': version}, state
        assert state['bridge'] and state['panel'], state
        done = threading.Event()
        profile = []
        window.evaluate_js("window.pywebview.api.save_profile({server_url:'https://catalog.example.test/library'}).then(() => window.pywebview.api.load_profile())", lambda value: (profile.append(value), done.set()))
        assert done.wait(10), 'profile bridge timeout'
        assert profile == [{'server_url': 'https://catalog.example.test/library'}], profile
        window.evaluate_js("window.open('https://example.test/external', '_blank'); true")
        end = time.monotonic() + 5
        while not opened and time.monotonic() < end:
            time.sleep(.1)
        assert opened == ['https://example.test/external'], opened
        window.evaluate_js("location.assign('https://example.test/top-level'); true")
        end = time.monotonic() + 5
        while len(opened) < 2 and time.monotonic() < end:
            time.sleep(.1)
        assert opened[-1] == 'https://example.test/top-level', opened
        assert window.get_current_url().startswith(server.origin), window.get_current_url()
        result.update(passed=True, state=state, profile=profile, external_requests=opened, current_url=window.get_current_url())
    except Exception as error:
        result['error'] = repr(error)
    finally:
        window.destroy()

webview.start(smoke, gui='edgechromium', private_mode=True)
server.shutdown()
server.server_close()
temporary.cleanup()
print(json.dumps(result))
sys.exit(0 if result['passed'] else 1)
