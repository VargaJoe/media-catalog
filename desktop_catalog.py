"""Native lifecycle and process ownership, independent of the catalog engine."""
from __future__ import annotations

from base64 import b64decode, b64encode
import copy
from contextlib import contextmanager
import hashlib
import json
import math
import os
from pathlib import Path
import re
import secrets
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from urllib.request import Request, urlopen

PAGES = {"home", "library", "people", "import", "settings", "history", "progress", "lists"}
LAYOUTS = {"dense-v1", "comfortable-v1", "detailed-v1", "timeline-v1"}
_COMMUNITY_LAYOUT = re.compile(r"vmcs-[a-z][a-z0-9-]{2,47}")
_SKIN_FIELD = re.compile(r"[A-Za-z0-9_]{1,64}")
_SKIN_LIBRARY_LIMIT = 4 * 1024 * 1024
_SKIN_PACKAGE_LIMIT = 2 * 1024 * 1024
_SKIN_PACKAGE_COUNT = 24
_PHOTO_MARKER = "media-catalog.photo-save.v1"
_IMPORT_MARKER = "media-catalog.pending-import.v1"
_PERSONAL_MARKER = "media-catalog.personal.pending.v1"
_OPERATION_KEYS = {_PHOTO_MARKER, _IMPORT_MARKER, _PERSONAL_MARKER}
_LEGACY_OPERATION_LIMIT = 16384
_OPERATION_LIMIT = 1200000
_MARKER_LIMIT = 4096
_PERSONAL_LIMIT = 1100000
_PERSONAL_BODY_LIMIT = 262144


def _unique_json_object(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError("Duplicate operation marker field")
        value[key] = item
    return value


def _utf8_size(value):
    try:
        return len(value.encode("utf-8"))
    except UnicodeError as error:
        raise ValueError("Invalid UTF-8 operation marker") from error


def _strict_operation_json(serialized):
    def nonfinite(_):
        raise ValueError("Operation JSON cannot contain non-finite numbers")
    try:
        return json.loads(serialized, object_pairs_hook=_unique_json_object, parse_constant=nonfinite)
    except RecursionError as error:
        raise ValueError("Operation marker JSON is nested too deeply") from error


def _canonical_operation_uuid(value):
    if not isinstance(value, str) or str(uuid.UUID(value)) != value:
        raise ValueError("Personal operation needs a canonical catalog/request UUID")


def _validate_personal_marker(serialized):
    if not isinstance(serialized, str) or _utf8_size(serialized) > _PERSONAL_LIMIT:
        raise ValueError("Personal operation marker exceeds 1100000 UTF-8 bytes")
    records = _strict_operation_json(serialized)
    if not isinstance(records, list) or len(records) > 4:
        raise ValueError("Personal operation marker must contain at most four records")
    catalogs = set()
    for record in records:
        if (not isinstance(record, dict) or not {"catalog_id", "body"} <= record.keys()
                or not record.keys() <= {"catalog_id", "body", "server"}):
            raise ValueError("Unsupported personal operation record fields")
        _canonical_operation_uuid(record["catalog_id"])
        if record["catalog_id"] in catalogs:
            raise ValueError("A catalog can have only one uncertain personal command")
        catalogs.add(record["catalog_id"])
        if "server" in record:
            if not isinstance(record["server"], str) or not 0 < len(record["server"]) <= 2048:
                raise ValueError("Personal operation display label exceeds its bounds")
            _utf8_size(record["server"])
        body = record["body"]
        if not isinstance(body, str) or _utf8_size(body) > _PERSONAL_BODY_LIMIT:
            raise ValueError("Personal command body exceeds 262144 UTF-8 bytes")
        command = _strict_operation_json(body)
        if not isinstance(command, dict) or set(command) != {"request_id", "catalog_id", "operation", "payload"}:
            raise ValueError("Unsupported personal command fields")
        _canonical_operation_uuid(command["request_id"])
        if command["catalog_id"] != record["catalog_id"]:
            raise ValueError("Personal command belongs to another catalog")
        if not isinstance(command["operation"], str) or not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", command["operation"]):
            raise ValueError("Invalid personal command operation")
        if not isinstance(command["payload"], dict):
            raise ValueError("Personal command payload must be an object")
        pending, count = [(command["payload"], 0)], 0
        while pending:
            value, depth = pending.pop()
            count += 1
            if count > 20000 or depth > 32:
                raise ValueError("Personal command payload exceeds structural bounds")
            if isinstance(value, dict):
                for key, item in value.items():
                    _utf8_size(key)
                    pending.append((item, depth + 1))
            elif isinstance(value, list):
                pending.extend((item, depth + 1) for item in value)
            elif isinstance(value, str):
                _utf8_size(value)
            elif isinstance(value, (int, float)):
                try:
                    if not math.isfinite(value):
                        raise ValueError("Personal command numbers must be finite")
                except OverflowError as error:
                    raise ValueError("Personal command numbers must be finite") from error
    return serialized


def _validate_operation_state_size(state, raw_size=None):
    if _utf8_size(json.dumps(state, ensure_ascii=False)) > _OPERATION_LIMIT:
        raise ValueError("Operation marker storage exceeds 1200000 bytes")
    legacy = {key: value for key, value in state.items() if key != _PERSONAL_MARKER}
    if (_utf8_size(json.dumps(legacy, ensure_ascii=False)) > _LEGACY_OPERATION_LIMIT
            or (_PERSONAL_MARKER not in state and raw_size is not None and raw_size > _LEGACY_OPERATION_LIMIT)):
        raise ValueError("Legacy operation marker storage exceeds 16384 bytes")


def _validate_operation_marker(key, serialized):
    if key == _PERSONAL_MARKER:
        return _validate_personal_marker(serialized)
    from desktop import validate_server_url
    if not isinstance(serialized, str) or len(serialized.encode("utf-8")) > _MARKER_LIMIT:
        raise ValueError("Operation marker must be JSON text of at most 4096 bytes")
    try:
        value = json.loads(serialized, object_pairs_hook=_unique_json_object)
    except RecursionError as error:
        raise ValueError("Operation marker JSON is nested too deeply") from error
    required = {"server", "id"} if key == _PHOTO_MARKER else {"server"}
    if not isinstance(value, dict) or not required <= value.keys() or not value.keys() <= required | {"catalog", "id"}:
        raise ValueError("Operation marker contains unsupported fields")
    if not isinstance(value["server"], str) or not 0 < len(value["server"]) <= 2048:
        raise ValueError("Operation marker needs a display label of at most 2048 characters")
    if "id" in value:
        identifier = value["id"]
        if not isinstance(identifier, str):
            raise ValueError("Operation marker needs a UUIDv4")
        parsed = uuid.UUID(identifier)
        if parsed.version != 4 or str(parsed) != identifier.lower():
            raise ValueError("Operation marker needs a UUIDv4")
    if "catalog" in value:
        catalog = value["catalog"]
        if not isinstance(catalog, str) or not 0 < len(catalog) <= 2048:
            raise ValueError("Operation marker needs a valid catalog identity")
        if re.fullmatch(r"local:windows:[a-f0-9]{64}", catalog):
            pass
        elif catalog.startswith("local:android:"):
            identifier = catalog.removeprefix("local:android:")
            if str(uuid.UUID(identifier)) != identifier:
                raise ValueError("Operation marker needs a canonical Android catalog UUID")
        elif validate_server_url(catalog) != catalog:
            raise ValueError("Operation marker needs a normalized catalog address")
    return serialized


def _load_operation_markers(path):
    try:
        with path.open("rb") as source:
            content = source.read(_OPERATION_LIMIT + 1)
    except FileNotFoundError:
        return {}
    try:
        if len(content) > _OPERATION_LIMIT:
            raise ValueError("Operation marker file exceeds 1200000 bytes")
        value = json.loads(content.decode("utf-8"), object_pairs_hook=_unique_json_object)
        if not isinstance(value, dict) or not value.keys() <= _OPERATION_KEYS:
            raise ValueError("Unsupported operation marker storage")
        for key, serialized in value.items():
            _validate_operation_marker(key, serialized)
        _validate_operation_state_size(value, len(content))
        return value
    except (ValueError, TypeError, UnicodeError, RecursionError) as error:
        raise ValueError("A műveletek helyreállítási állapota sérült vagy nem támogatott. "
                         "A catalog-operations.json fájlt változatlanul megőriztük; a mentés nem indult el.") from error


@contextmanager
def _operation_storage_lock(path):
    if os.name != "nt":
        yield
        return
    import ctypes
    from ctypes import wintypes
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.CreateMutexW.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.ReleaseMutex.argtypes = [wintypes.HANDLE]
    kernel.ReleaseMutex.restype = wintypes.BOOL
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    kernel.CloseHandle.restype = wintypes.BOOL
    canonical = os.path.normcase(str(path.resolve()))
    name = "Local\\MediaCatalogOperations-" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    handle = kernel.CreateMutexW(None, False, name)
    if not handle:
        raise ctypes.WinError(ctypes.get_last_error())
    acquired = False
    try:
        status = kernel.WaitForSingleObject(handle, 10000)
        # An abandoned mutex is owned by us now; still validate the entire file.
        acquired = status in (0, 0x80)
        if not acquired:
            if status == 0xFFFFFFFF:
                raise ctypes.WinError(ctypes.get_last_error())
            raise OSError("A műveletek helyreállítási állapota foglalt; nem mentettünk módosítást.")
        yield
    finally:
        if acquired:
            kernel.ReleaseMutex(handle)
        kernel.CloseHandle(handle)


def _valid_layout(value):
    return isinstance(value, str) and (value in LAYOUTS or _COMMUNITY_LAYOUT.fullmatch(value) is not None)


def preferences(value):
    if (not isinstance(value, dict) or set(value) != {"layout", "appearance"}
            or not _valid_layout(value["layout"]) or value["appearance"] not in ("system", "light", "dark")):
        raise ValueError("Invalid display preferences")
    return value.copy()


def _skin_package(name, encoded):
    # The shared client validates the archive. Native code only transports opaque bytes.
    if (not isinstance(name, str) or not _COMMUNITY_LAYOUT.fullmatch(name)
            or not isinstance(encoded, str) or not encoded
            or len(encoded) > ((_SKIN_PACKAGE_LIMIT + 2) // 3) * 4):
        raise ValueError("Invalid skin package")
    content = b64decode(encoded, validate=True)
    if len(content) > _SKIN_PACKAGE_LIMIT or b64encode(content).decode("ascii") != encoded:
        raise ValueError("Invalid skin package")
    return content


def _validate_skin_library(value, version=1):
    if not isinstance(value, str) or len(value) > _SKIN_LIBRARY_LIMIT or not value.isascii():
        raise ValueError("Invalid skin library")
    try:
        library = json.loads(value, object_pairs_hook=_unique_json_object)
    except (ValueError, RecursionError) as error:
        raise ValueError("Invalid skin library") from error
    keys = {"packages", "preferences"}
    if version == 2:
        keys.update(("version", "display", "selected"))
    if not isinstance(library, dict) or set(library) != keys:
        raise ValueError("Invalid skin library")
    packages, settings = library["packages"], library["preferences"]
    if (not isinstance(packages, dict) or len(packages) > _SKIN_PACKAGE_COUNT
            or not isinstance(settings, dict) or len(settings) > _SKIN_PACKAGE_COUNT + len(LAYOUTS)):
        raise ValueError("Invalid skin library")
    for name, encoded in packages.items():
        _skin_package(name, encoded)
    for name, options in settings.items():
        if not _valid_layout(name) or not isinstance(options, dict) or set(options) != {"order", "fields"}:
            raise ValueError("Invalid skin preferences")
        for fields in options.values():
            if (not isinstance(fields, list) or len(fields) > 256
                    or any(not isinstance(key, str) or not _SKIN_FIELD.fullmatch(key) for key in fields)):
                raise ValueError("Invalid skin fields")
    if version == 2:
        selected, display = library["selected"], library["display"]
        if (type(library["version"]) is not int or library["version"] != 2
                or not isinstance(selected, str) or (selected and selected not in packages)
                or not isinstance(display, dict) or not display.keys() <= packages.keys()
                or not settings.keys() <= packages.keys()):
            raise ValueError("Invalid skin profile")
        # Author-specific bounds and control availability are checked by the shared compiler/client.
        for options in display.values():
            if not isinstance(options, dict) or not options.keys() <= {"card.opacity", "cover.width", "rating.visible"}:
                raise ValueError("Invalid display controls")
            for key, low, high in (("card.opacity", 88, 100), ("cover.width", 64, 240)):
                if key in options and (type(options[key]) is not int or not low <= options[key] <= high):
                    raise ValueError("Invalid display dimensions")
            if "rating.visible" in options and type(options["rating.visible"]) is not bool:
                raise ValueError("Invalid rating visibility")
    return packages.keys()


def _atomic_write(path: Path, content: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = None
    try:
        with tempfile.NamedTemporaryFile(dir=path.parent, suffix=".tmp", delete=False) as output:
            temporary = Path(output.name)
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        if temporary:
            temporary.unlink(missing_ok=True)


def atomic_json(path: Path, value: dict) -> None:
    _atomic_write(path, json.dumps(value, ensure_ascii=False).encode("utf-8"))


def descriptor(value):
    from desktop import validate_server_url
    if not isinstance(value, dict):
        raise ValueError("Invalid catalog selection")
    if value.get("mode") == "local" and set(value) <= {"mode", "path", "page"}:
        path = value.get("path")
        if not isinstance(path, str) or not Path(path).is_absolute():
            raise ValueError("Select an absolute catalog folder")
        result = {"mode": "local", "path": str(Path(path).resolve())}
    elif value.get("mode") == "remote" and set(value) <= {"mode", "url", "page"}:
        url = validate_server_url(value.get("url"))
        if not url:
            raise ValueError("Enter a server address")
        result = {"mode": "remote", "url": url}
    else:
        raise ValueError("Invalid catalog selection")
    result["page"] = value.get("page") if value.get("page") in PAGES else "home"
    return result


_ORDER = re.compile(r"(recent|title|author|year|acquired|modified|original):(asc|desc)")


def _order_key(catalog):
    if not catalog:
        return None
    identity = os.path.normcase(catalog["path"]) if catalog["mode"] == "local" else catalog["url"]
    return hashlib.sha256(identity.encode("utf-8")).hexdigest()


class CatalogSession:
    def __init__(self, path: Path):
        self.path = path
        self.data = {"version": 1, "resume_on_start": False, "active": None, "history": [],
                     "preferences": {"layout": "dense-v1", "appearance": "system"}}
        try:
            if path.stat().st_size > 32768:
                raise ValueError("Profile too large")
            data = json.loads(path.read_text(encoding="utf-8"))
            if data.get("version") != 1 or type(data.get("resume_on_start")) is not bool:
                raise ValueError("Invalid session profile")
            self.data.update(resume_on_start=data["resume_on_start"],
                             active=descriptor(data["active"]) if data.get("active") else None,
                             history=[descriptor(x) for x in data.get("history", [])[:10]],
                             preferences=preferences(data.get("preferences", self.data["preferences"])))
        except (OSError, ValueError, TypeError, AttributeError):
            pass

    def update(self, **changes):
        updated = {**self.data, **changes}
        atomic_json(self.path, updated)
        self.data = updated

    def activate(self, catalog):
        catalog = descriptor(catalog)
        key = lambda item: (item["mode"], item.get("path", item.get("url")))
        history = [catalog] + [x for x in self.data["history"] if key(x) != key(catalog)]
        self.update(active=catalog, history=history[:10])


class LocalRuntime:
    def __init__(self):
        self.process = None
        self.connection = None

    def start(self, folder: Path, origin: str):
        self.stop()
        token = secrets.token_urlsafe(32)
        env = {k: v for k, v in os.environ.items() if not k.startswith("MEDIA_CATALOG_")}
        # Never inherit the server owner's credentials, .env, media or paths.
        with tempfile.TemporaryDirectory(prefix="media-catalog-runtime-") as temporary:
            ready = Path(temporary) / "ready.json"
            resources = (Path(sys._MEIPASS) / "client-ui" if getattr(sys, "frozen", False)
                         else Path(__file__).resolve().parent)
            env.update(MEDIA_CATALOG_ENV_FILE="", MEDIA_CATALOG_RESOURCE_DIR=str(resources),
                       MEDIA_CATALOG_MEDIA_DIR=str(self.media_dir(folder)),
                       MEDIA_CATALOG_LOG_DIR=str(folder / "logs"),
                       MEDIA_CATALOG_LOCAL_TOKEN=token, MEDIA_CATALOG_SHELL_ORIGIN=origin,
                       MEDIA_CATALOG_PARENT_PID=str(os.getpid()), MEDIA_CATALOG_READY_FILE=str(ready),
                       ALLOWED_ORIGINS=origin)
            command = ([sys.executable, "--catalog-runtime"] if getattr(sys, "frozen", False) else
                       [sys.executable, str(Path(__file__).resolve().with_name("desktop.py")), "--catalog-runtime"])
            log = folder / "logs"
            log.mkdir(exist_ok=True)
            with (log / "runtime.log").open("ab") as output:
                self.process = subprocess.Popen(command, cwd=folder, env=env, stdin=subprocess.DEVNULL,
                                                stdout=output, stderr=output,
                                                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
            try:
                deadline = time.monotonic() + 45
                base = None
                while time.monotonic() < deadline:
                    if self.process.poll() is not None:
                        raise RuntimeError("A helyi katalógus nem indult el. Részletek: logs/runtime.log")
                    if ready.exists():
                        try:
                            port = json.loads(ready.read_text(encoding="ascii"))["port"]
                            base = f"http://127.0.0.1:{int(port)}"
                            with urlopen(Request(base + "/api/server-info", headers={"Authorization": "Bearer " + token}), timeout=1) as response:
                                if response.status == 200:
                                    self.connection = {"base": base, "token": token, "mode": "local"}
                                    return self.connection.copy()
                        except (OSError, ValueError, KeyError):
                            pass
                    time.sleep(.1)
                raise RuntimeError("A helyi katalógus indítása túllépte az időkorlátot. Részletek: logs/runtime.log")
            except BaseException:
                self.stop()
                raise

    @staticmethod
    def media_dir(folder):
        config = folder / "library-config.json"
        value = json.loads(config.read_text(encoding="utf-8")).get("media_dir", "media") if config.exists() else "media"
        media = Path(value)
        media = media if media.is_absolute() else folder / media
        if not media.is_dir():
            raise ValueError("A katalógus média mappája nem található. A library.db mellett a media mappát is őrizd meg.")
        return media.resolve()

    def stop(self):
        if self.process and self.process.poll() is None:
            if os.name == "nt":
                # A Windows venv executable can be a redirector with a real
                # interpreter child. Stopping only that redirector leaves the
                # catalog listener and SQLite/log handles alive until app exit.
                # This PID is the subprocess created by this runtime instance.
                taskkill = Path(os.environ.get("SystemRoot", "C:/Windows")) / "System32/taskkill.exe"
                try:
                    subprocess.run([str(taskkill), "/PID", str(self.process.pid), "/T", "/F"],
                                   stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                   creationflags=subprocess.CREATE_NO_WINDOW, timeout=8, check=True)
                except (OSError, subprocess.SubprocessError):
                    self.process.terminate()
            else:
                self.process.terminate()
            try:
                self.process.wait(timeout=8)
            except subprocess.TimeoutExpired:
                self.process.kill()
                self.process.wait(timeout=5)
        self.process = None
        self.connection = None


class DesktopCatalog:
    """Bridge methods are serialized; no overlapping open/close/profile writes."""
    def __init__(self, origin: str, profile_dir: Path | None = None):
        root = profile_dir or Path(os.environ.get("MEDIA_CATALOG_PROFILE_DIR") or
                                   str(Path(os.environ.get("LOCALAPPDATA", Path.home())) / "MediaCatalog"))
        self._session = CatalogSession(root / "catalog-session.json")
        self._skin_paths = {1: root / "skin-library.json", 2: root / "skin-library-v2.json"}
        self._skin_versions = {1: None, 2: None}
        self._operations_path = root / "catalog-operations.json"
        self._order_folder = root / "catalog-orders"
        self._catalog_folder_path = root / "catalog-folder.json"
        from desktop_credentials import RememberedLoginStore
        self._remembered_logins = RememberedLoginStore(root / "remembered-logins")
        self._runtime = LocalRuntime()
        self._origin = origin
        self._window = None
        self._active = None
        self._lock = threading.RLock()
        self._started = False

    def _load_order(self, key):
        if not key:
            return None
        try:
            with (self._order_folder / f"{key}.json").open("rb") as source:
                value = json.loads(source.read(256))["order"]
            if isinstance(value, str) and _ORDER.fullmatch(value):
                return value
        except (OSError, ValueError, TypeError, KeyError):
            pass
        return None

    def _response(self):
        connection = self._runtime.connection.copy() if self._runtime.connection else None
        if connection and self._active and self._active["mode"] == "local":
            canonical = os.path.normcase(str(Path(self._active["path"]).resolve()))
            connection["catalog_id"] = "local:windows:" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()
            connection["catalog_label"] = self._active["path"]
        key = _order_key(self._active)
        return {**copy.deepcopy(self._session.data), "active": copy.deepcopy(self._active),
                "connection": connection, "order_key": key, "order": self._load_order(key)}

    def load_catalog_session(self):
        with self._lock:
            if not self._started:
                self._started = True
                saved = self._session.data["active"]
                # Starting at the launcher consumes an old active session. History
                # remains selectable but can NEVER resurrect a closed catalog.
                if saved and self._session.data["resume_on_start"]:
                    try:
                        return self._open(saved)
                    except Exception as error:
                        self._session.update(active=None)
                        return {**self._response(), "error": str(error), "failed_catalog": saved}
                self._session.update(active=None)
            return self._response()

    def load_operation_markers(self):
        with self._lock:
            return _load_operation_markers(self._operations_path)

    def load_remembered_login(self, server):
        with self._lock:
            self._remembered_login_endpoint(server)
            return self._remembered_logins.load(server)

    def store_remembered_login(self, server, password):
        with self._lock:
            self._remembered_login_endpoint(server)
            return self._remembered_logins.store(server, password)

    def forget_remembered_login(self, server):
        with self._lock:
            self._remembered_login_endpoint(server)
            return self._remembered_logins.forget(server)

    def _remembered_login_endpoint(self, server):
        from desktop_credentials import _server, RememberedLoginError
        normalized = _server(server)
        if not self._active or self._active["mode"] != "remote" or normalized != self._active["url"]:
            raise RememberedLoginError("REMEMBER_INVALID_SERVER")

    def save_operation_marker(self, key, serialized_or_null, expected_serialized=None):
        with self._lock, _operation_storage_lock(self._operations_path):
            # Read and validate every entry before any update, including deletes.
            # Corrupt or newer state must never be silently replaced with {}.
            current = _load_operation_markers(self._operations_path)
            if not isinstance(key, str) or key not in _OPERATION_KEYS:
                raise ValueError("Unsupported operation marker key")
            if serialized_or_null is not None:
                _validate_operation_marker(key, serialized_or_null)
            if expected_serialized is not None:
                _validate_operation_marker(key, expected_serialized)
            actual = current.get(key)
            if actual == serialized_or_null and actual == expected_serialized:
                return current
            if actual != expected_serialized or (key != _PERSONAL_MARKER and actual is not None and serialized_or_null is not None):
                raise ValueError("A függő művelet másik példányban megváltozott vagy még nincs lezárva. "
                                 "Töltsd újra az alkalmazást és ellenőrizd a katalógust; a mentés nem indult el.")
            updated = current.copy()
            if serialized_or_null is None:
                updated.pop(key, None)
            else:
                updated[key] = serialized_or_null
            _validate_operation_state_size(updated)
            if updated != current:
                atomic_json(self._operations_path, updated)
            return updated

    def _open(self, value):
        if self._active:
            raise ValueError("Előbb zárd be a nyitott katalógust.")
        selected = descriptor(value)
        if selected["mode"] == "local":
            folder = Path(selected["path"])
            if not (folder / "library.db").is_file():
                raise ValueError("A kiválasztott mappában nincs library.db. Új katalógushoz válaszd a létrehozást.")
            self._runtime.start(folder, self._origin)
        try:
            self._session.activate(selected)
        except BaseException:
            self._runtime.stop()
            raise
        self._active = selected
        return self._response()

    def open_catalog(self, value):
        with self._lock:
            return self._open(value)

    def get_catalog_folder(self):
        """Read the creation parent without creating it or starting a catalog."""
        with self._lock:
            try:
                with self._catalog_folder_path.open("rb") as source:
                    content = source.read(8193)
                if len(content) > 8192:
                    raise ValueError()
                value = json.loads(content.decode("utf-8"))
                if not isinstance(value, dict) or set(value) != {"path"}:
                    raise ValueError()
                return {"path": descriptor({"mode": "local", "path": value["path"]})["path"]}
            except (OSError, ValueError, TypeError, RecursionError):
                return {"path": str(Path(os.environ.get("USERPROFILE") or Path.home()) / "Media Catalog")}

    def _initial_catalog_directory(self):
        folder = Path(self.get_catalog_folder()["path"])
        if not folder.is_dir() and not self._catalog_folder_path.exists():
            recent = next((item for item in self._session.data["history"] if item["mode"] == "local"), None)
            if recent:
                folder = Path(recent["path"])
        # Native dialogs require an existing directory. Reading/cancelling must
        # never create the proposed default or a previously disconnected path.
        while not folder.is_dir() and folder.parent != folder:
            folder = folder.parent
        return str(folder) if folder.is_dir() else str(Path.home())

    def choose_catalog_folder(self):
        import webview
        with self._lock:
            chosen = self._window.create_file_dialog(webview.FileDialog.FOLDER,
                                                     directory=self._initial_catalog_directory())
            if not chosen:
                return None
            folder = Path(descriptor({"mode": "local", "path": chosen[0]})["path"])
            if not folder.is_dir():
                raise ValueError("Válassz egy meglévő mappát a katalógusok számára.")
            value = {"path": str(folder)}
            atomic_json(self._catalog_folder_path, value)
            return value

    def create_named_catalog(self, name, parent=None):
        with self._lock:
            if self._active:
                raise ValueError("Előbb zárd be a nyitott katalógust.")
            if (not isinstance(name, str) or not 1 <= len(name) <= 100 or name != name.strip()
                    or name.endswith(".") or re.search(r'[<>:"/\\|?*\x00-\x1f\x7f]', name)
                    or name.split(".", 1)[0].rstrip(" .").upper() in {"CON", "PRN", "AUX", "NUL", "CONIN$", "CONOUT$"}
                    or re.fullmatch(r"(?:COM|LPT)[1-9¹²³]", name.split(".", 1)[0].rstrip(" ."), re.IGNORECASE)):
                raise ValueError("Adj meg 1–100 karakteres érvényes katalógusnevet, mappajelek nélkül.")
            selected_parent = self.get_catalog_folder()["path"] if parent is None else parent
            root = Path(descriptor({"mode": "local", "path": selected_parent})["path"])
            folder = root / name
            if folder.exists() or folder.is_symlink():
                raise ValueError("Ilyen nevű mappa már létezik. Válassz másik katalógusnevet.")
            # Persist the explicit parent choice before opening the runtime, so
            # a preference-write failure cannot disguise a successful opening.
            atomic_json(self._catalog_folder_path, {"path": str(root)})
            # mkdir(exist_ok=False) also rejects existing empty folders and
            # symlinks, and prevents concurrent named creations from colliding.
            root.mkdir(parents=True, exist_ok=True)
            try:
                folder.mkdir(exist_ok=False)
            except FileExistsError:
                raise ValueError("Ilyen nevű mappa már létezik. Válassz másik katalógusnevet.") from None
            return self.create_catalog(str(folder))

    def choose_catalog(self, create=False):
        import webview
        with self._lock:
            if self._active:
                raise ValueError("Előbb zárd be a nyitott katalógust.")
            if create:
                chosen = self._window.create_file_dialog(webview.FileDialog.FOLDER,
                                                         directory=self._initial_catalog_directory())
            else:
                chosen = self._window.create_file_dialog(webview.FileDialog.OPEN, allow_multiple=False,
                                                       file_types=("Katalógus (*.db)",),
                                                       directory=self._initial_catalog_directory())
            if not chosen:
                return None
            if not create and Path(chosen[0]).name.lower() != "library.db":
                raise ValueError("A katalógus library.db fájlját válaszd. Más nevű adatbázist nem nyitunk meg helyette.")
            folder = Path(chosen[0]) if create else Path(chosen[0]).parent
            return self.create_catalog(str(folder)) if create else self._open({"mode": "local", "path": str(folder)})

    def create_catalog(self, path):
        # A new catalog is always explicit and may never overwrite existing data.
        with self._lock:
            if self._active:
                raise ValueError("Előbb zárd be a nyitott katalógust.")
            folder = Path(descriptor({"mode": "local", "path": path})["path"])
            folder.mkdir(parents=True, exist_ok=True)
            if any(folder.iterdir()):
                raise ValueError("Új katalógushoz válassz üres mappát. Meglévő adatok nem írhatók felül.")
            (folder / "media").mkdir()
            # SQLite initializes the database inside the runtime, using the full
            # existing schema. A zero-byte DB is a valid new SQLite catalog.
            (folder / "library.db").touch(exist_ok=False)
            return self._open({"mode": "local", "path": str(folder)})

    def close_catalog(self):
        with self._lock:
            self._session.update(active=None)
            self._runtime.stop()
            self._active = None
            return self._response()

    def set_catalog_resume(self, enabled):
        if type(enabled) is not bool:
            raise ValueError("Invalid resume setting")
        with self._lock:
            self._session.update(resume_on_start=enabled)
            return self._response()

    def save_catalog_page(self, page):
        with self._lock:
            if self._active and page in PAGES and self._active.get("page") != page:
                selected = {**self._active, "page": page}
                self._session.activate(selected)
                self._active = selected

    def save_catalog_preferences(self, value):
        with self._lock:
            self._session.update(preferences=preferences(value))

    def _skin_library_snapshot(self, version):
        try:
            with self._skin_paths[version].open("rb") as source:
                content = source.read(_SKIN_LIBRARY_LIMIT + 1)
        except FileNotFoundError:
            return b"", None
        return content, hashlib.sha256(content).digest()

    def _read_library(self, version):
        with self._lock, _operation_storage_lock(self._skin_paths[1]):
            content, digest = self._skin_library_snapshot(version)
            value = content.decode("ascii")
            if digest is not None:
                _validate_skin_library(value, version)
            self._skin_versions[version] = digest
            return value

    def _save_library(self, value, version):
        # Share the v1 lock across both files so competing windows cannot overspend the combined quota.
        with self._lock, _operation_storage_lock(self._skin_paths[1]):
            ids = _validate_skin_library(value, version)
            other = 2 if version == 1 else 1
            sibling, digest = self._skin_library_snapshot(other)
            if (digest != self._skin_versions[other]
                    or self._skin_library_snapshot(version)[1] != self._skin_versions[version]):
                raise ValueError("A skintár másik ablakban változott. Indítsd újra az alkalmazást.")
            if digest is not None:
                existing = _validate_skin_library(sibling.decode("ascii"), other)
                if (ids & existing or len(ids) + len(existing) > _SKIN_PACKAGE_COUNT
                        or len(value) + len(sibling) > _SKIN_LIBRARY_LIMIT):
                    raise ValueError("Invalid combined skin library")
            content = value.encode("ascii")
            _atomic_write(self._skin_paths[version], content)
            self._skin_versions[version] = hashlib.sha256(content).digest()
            return True

    def read_skin_library(self):
        return self._read_library(1)

    def save_skin_library(self, value):
        return self._save_library(value, 1)

    def read_skin_library_v2(self):
        return self._read_library(2)

    def save_skin_library_v2(self, value):
        return self._save_library(value, 2)

    def export_skin_package(self, name, base64):
        import webview
        with self._lock:
            content = _skin_package(name, base64)
            chosen = self._window.create_file_dialog(webview.FileDialog.SAVE,
                                                     save_filename=name + ".vmcs",
                                                     file_types=("Media Catalog skin (*.vmcs)",))
            if not chosen:
                return False
            path = Path(chosen[0])
            if not path.is_absolute() or path.suffix.lower() != ".vmcs":
                raise ValueError("Choose a .vmcs file")
            _atomic_write(path, content)
            return True

    def save_catalog_order(self, key, value):
        with self._lock:
            if (not self._active or key != _order_key(self._active)
                    or not isinstance(value, str) or not _ORDER.fullmatch(value)):
                raise ValueError("Invalid catalog order")
            # Session and history updates in other instances must not overwrite this choice.
            atomic_json(self._order_folder / f"{key}.json", {"order": value})

    def exit_app(self):
        # A WebView event asks about unsaved work before destroy. Active session
        # persists here, unlike explicit close_catalog().
        self._window.destroy()

    def _shutdown(self):
        with self._lock:
            self._runtime.stop()
