"""Lightweight native shell; the complete engine starts only on catalog open."""
from __future__ import annotations

import json
import mimetypes
import os
from pathlib import Path
import sys
import tempfile
import threading
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import unquote, urlsplit


def validate_server_url(value: object) -> str:
    if not isinstance(value, str) or len(value) > 2048:
        raise ValueError("Server URL must be a string of at most 2048 characters")
    value = value.strip().rstrip("/")
    if not value:
        return ""
    parsed = urlsplit(value)
    if (not parsed.hostname or parsed.username or parsed.password or parsed.query
            or parsed.fragment or "\\" in value or any(c.isspace() for c in value)):
        raise ValueError("Use a server address without credentials, query or fragment")
    if parsed.scheme != "https" and not (
        parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1", "::1"}
    ):
        raise ValueError("HTTPS is required except for loopback development servers")
    # Accessing port also rejects malformed/out-of-range ports.
    _ = parsed.port
    return value.removesuffix("/api")


class ClientProfile:
    """The only native bridge: remember a server origin, never authentication."""

    def __init__(self, path: Path | None = None):
        self._path = path or Path(os.environ.get("LOCALAPPDATA", Path.home())) / "MediaCatalog" / "client.json"
        self._lock = threading.Lock()

    def load_profile(self) -> dict[str, str]:
        with self._lock:
            try:
                if self._path.stat().st_size > 4096:
                    return {"server_url": ""}
                data = json.loads(self._path.read_text(encoding="utf-8"))
                if not isinstance(data, dict) or set(data) != {"server_url"}:
                    return {"server_url": ""}
                return {"server_url": validate_server_url(data["server_url"])}
            except (OSError, ValueError, TypeError):
                return {"server_url": ""}

    def save_profile(self, profile: dict) -> dict[str, str]:
        if not isinstance(profile, dict) or set(profile) != {"server_url"}:
            raise ValueError("Only server_url may be saved")
        data = {"server_url": validate_server_url(profile["server_url"])}
        with self._lock:
            self._path.parent.mkdir(parents=True, exist_ok=True)
            temporary = None
            try:
                with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=self._path.parent,
                                                 prefix=".client-", suffix=".tmp", delete=False) as output:
                    temporary = Path(output.name)
                    json.dump(data, output)
                    output.flush()
                    os.fsync(output.fileno())
                os.replace(temporary, self._path)
            finally:
                if temporary is not None:
                    temporary.unlink(missing_ok=True)
        return data


class AssetServer(ThreadingHTTPServer):
    daemon_threads = True

    def __init__(self, root: Path):
        self.asset_root = root.resolve(strict=True)
        if not (self.asset_root / "index.html").is_file():
            raise FileNotFoundError("Bundled UI missing; run npm run build:client:windows")
        super().__init__(("127.0.0.1", 0), AssetHandler)

    @property
    def origin(self) -> str:
        return f"http://127.0.0.1:{self.server_port}"


class AssetHandler(BaseHTTPRequestHandler):
    server: AssetServer

    def log_message(self, format, *args):
        pass

    def do_HEAD(self):
        self._serve(head=True)

    def do_GET(self):
        self._serve(head=False)

    def _serve(self, *, head: bool):
        if self.headers.get_all("Host") != [f"127.0.0.1:{self.server.server_port}"]:
            self.send_error(403)
            return
        parsed = urlsplit(self.path)
        path = unquote(parsed.path)
        if parsed.scheme or parsed.netloc or "\\" in path or "\x00" in path:
            self.send_error(404)
            return
        parts = path.split("/")
        if any(part in {".", ".."} for part in parts):
            self.send_error(404)
            return
        if path in {"/", "/index.html"}:
            relative = "index.html"
        elif path.startswith(("/static/", "/layouts/")):
            relative = path.lstrip("/")
        else:
            self.send_error(404)
            return
        try:
            target = (self.server.asset_root / relative).resolve(strict=True)
            if not target.is_relative_to(self.server.asset_root) or not target.is_file():
                raise FileNotFoundError
            suffix = target.suffix.lower()
            ocr_asset = relative.startswith("static/photo-ocr/") and suffix in {".wasm", ".traineddata", ".json", ".md", ".txt", ""}
            if suffix not in {".html", ".js", ".css", ".svg", ".png", ".ico", ".woff2"} and not ocr_asset and relative != "static/terms.txt":
                raise FileNotFoundError
            content = target.read_bytes()
        except (OSError, ValueError):
            self.send_error(404)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/wasm" if target.suffix == ".wasm" else mimetypes.guess_type(target.name)[0] or "application/octet-stream")
        self.send_header("Content-Length", str(len(content)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.end_headers()
        if not head:
            self.wfile.write(content)


def bundled_assets() -> Path:
    if getattr(sys, "frozen", False):
        return Path(sys._MEIPASS) / "client-ui"
    return Path(__file__).resolve().parent / "build" / "client-windows"


class NavigationGuard:
    """Keep the profile bridge on the bundled UI; open web links externally."""

    def __init__(self, origin: str, opener=None):
        self._origin = urlsplit(origin)
        self._opener = opener or webbrowser.open

    def _external(self, url: str) -> None:
        parsed = urlsplit(url)
        if parsed.scheme in {"http", "https"} and parsed.hostname and not parsed.username and not parsed.password:
            self._opener(url)

    def navigation_starting(self, sender, args):
        parsed = urlsplit(str(args.Uri))
        if (parsed.scheme, parsed.netloc) != (self._origin.scheme, self._origin.netloc):
            args.Cancel = True
            self._external(str(args.Uri))

    def new_window_requested(self, sender, args):
        args.Handled = True
        self._external(str(args.Uri))


def install_navigation_guard(window, origin: str, opener=None) -> None:
    """Install on the UI thread before navigation (pinned pywebview/WebView2)."""
    guard = NavigationGuard(origin, opener)
    control = window.native.webview
    control.NavigationStarting += guard.navigation_starting

    def ready(sender, args):
        if args.IsSuccess:
            sender.CoreWebView2.NewWindowRequested -= window.native.browser.on_new_window_request
            sender.CoreWebView2.NewWindowRequested += guard.new_window_requested

    control.CoreWebView2InitializationCompleted += ready


def test_debugging_port(arguments=None) -> int | None:
    """Opt-in loopback WebView2 automation for the packaged-UI smoke test."""
    import argparse
    parser = argparse.ArgumentParser(description="Media Catalog remote client")
    parser.add_argument("--test-debugging-port", type=int, default=None)
    port = parser.parse_args(arguments).test_debugging_port
    if port is not None and not 1024 <= port <= 65535:
        parser.error("test debugging port must be between 1024 and 65535")
    return port


def install_close_guard(window) -> None:
    """WinForms closing is synchronous: never wait for WebView JS on its UI thread."""
    state = {"allowed": False, "checking": False}

    def closing():
        if state["allowed"]:
            return True
        if not state["checking"]:
            state["checking"] = True

            def check():
                try:
                    if window.evaluate_js("window.catalogCanLeave ? window.catalogCanLeave() : true") is not False:
                        # The WebView can still have queued profile writes on Alt+F4.
                        # Wait off the UI thread, bounded in case the renderer hangs.
                        flushed = threading.Event()
                        window.evaluate_js(
                            "Promise.resolve(window.catalogLifecycle?.ordering?.flush()).then(() => true)",
                            callback=lambda _: flushed.set(),
                        )
                        flushed.wait(3)
                        state["allowed"] = True
                        window.destroy()
                except Exception:
                    # A missing/crashed renderer must not trap the application.
                    state["allowed"] = True
                    window.destroy()
                finally:
                    state["checking"] = False
            threading.Thread(target=check, daemon=True).start()
        return False
    window.events.closing += closing


def main() -> None:
    # Import only at GUI startup so security tests need no desktop dependencies.
    import webview

    debug_port = test_debugging_port()
    if debug_port is not None:
        webview.settings["REMOTE_DEBUGGING_PORT"] = debug_port

    server = AssetServer(bundled_assets())
    worker = threading.Thread(target=server.serve_forever, daemon=True)
    worker.start()
    try:
        webview.settings["ALLOW_FILE_URLS"] = False
        webview.settings["IGNORE_SSL_ERRORS"] = False
        from desktop_catalog import DesktopCatalog
        bridge = DesktopCatalog(server.origin)
        window = webview.create_window("Media Catalog", server.origin, js_api=bridge,
                                      width=1200, height=800, min_size=(480, 600))
        bridge._window = window
        window.events.before_show += lambda: install_navigation_guard(window, server.origin)
        install_close_guard(window)
        webview.start(gui="edgechromium", private_mode=True)
    finally:
        if 'bridge' in locals():
            bridge._shutdown()
        server.shutdown()
        server.server_close()
        worker.join(timeout=3)


if __name__ == "__main__":
    if sys.argv[1:] == ["--catalog-runtime"]:
        from desktop_runtime import run
        run()
    else:
        main()
