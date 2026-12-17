"""Current-Windows-user DPAPI storage for explicit remembered remote logins.

Only ciphertext reaches disk. The server participates in both the file identity
and DPAPI's authenticated optional entropy; another server cannot reuse a blob.
"""
from __future__ import annotations

import ctypes
from ctypes import wintypes
from contextlib import contextmanager
import hashlib
import os
from pathlib import Path
import tempfile
import threading


_MAGIC = b"MC-LOGIN-1\x00"
_MAX_RECORD = 16384
_NAMESPACE = b"media-catalog.remembered-login.v1\x00"


class RememberedLoginError(RuntimeError):
    """Stable, non-secret error code also preserved by pywebview's message."""

    def __init__(self, code):
        self.code = code
        super().__init__(code)


def _server(value):
    from desktop import validate_server_url
    try:
        server = validate_server_url(value)
        if not server:
            raise ValueError()
        server.encode("utf-8")
        return server
    except (ValueError, TypeError, UnicodeError):
        raise RememberedLoginError("REMEMBER_INVALID_SERVER") from None


def _password(value):
    try:
        if not isinstance(value, str) or not 1 <= len(value) <= 1024 or value.isspace():
            raise ValueError()
        return value.encode("utf-8")
    except (ValueError, UnicodeError):
        raise RememberedLoginError("REMEMBER_INVALID_PASSWORD") from None


class _Blob(ctypes.Structure):
    _fields_ = [("size", wintypes.DWORD), ("data", ctypes.POINTER(ctypes.c_ubyte))]


def _crypt(data, entropy, *, decrypt):
    if os.name != "nt":
        raise OSError("Windows secure storage is unavailable")
    crypt = ctypes.WinDLL("crypt32", use_last_error=True)
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    function = crypt.CryptUnprotectData if decrypt else crypt.CryptProtectData
    description_type = ctypes.POINTER(wintypes.LPWSTR) if decrypt else wintypes.LPCWSTR
    function.argtypes = [ctypes.POINTER(_Blob), description_type, ctypes.POINTER(_Blob),
                         ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(_Blob)]
    function.restype = wintypes.BOOL
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    kernel.LocalFree.restype = ctypes.c_void_p
    source = ctypes.create_string_buffer(data)
    context = ctypes.create_string_buffer(entropy)
    incoming = _Blob(len(data), ctypes.cast(source, ctypes.POINTER(ctypes.c_ubyte)))
    optional = _Blob(len(entropy), ctypes.cast(context, ctypes.POINTER(ctypes.c_ubyte)))
    outgoing = _Blob()
    try:
        # CRYPTPROTECT_UI_FORBIDDEN; deliberately omit LOCAL_MACHINE protection.
        if not function(ctypes.byref(incoming), None, ctypes.byref(optional), None, None,
                        0x1, ctypes.byref(outgoing)):
            raise OSError("Windows secure storage operation failed")
        if not 0 < outgoing.size <= _MAX_RECORD:
            raise OSError("Windows secure storage returned an invalid record")
        return ctypes.string_at(outgoing.data, outgoing.size)
    finally:
        ctypes.memset(source, 0, ctypes.sizeof(source))
        ctypes.memset(context, 0, ctypes.sizeof(context))
        if outgoing.data:
            ctypes.memset(outgoing.data, 0, outgoing.size)
            kernel.LocalFree(outgoing.data)


def _protect(data, entropy):
    return _crypt(data, entropy, decrypt=False)


def _unprotect(data, entropy):
    return _crypt(data, entropy, decrypt=True)


@contextmanager
def _storage_lock(path):
    """Serialize tombstone/ciphertext ordering across separate Windows shells."""
    if os.name != "nt":
        yield
        return
    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.CreateMutexW.argtypes = [ctypes.c_void_p, wintypes.BOOL, wintypes.LPCWSTR]
    kernel.CreateMutexW.restype = wintypes.HANDLE
    kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    kernel.WaitForSingleObject.restype = wintypes.DWORD
    kernel.ReleaseMutex.argtypes = [wintypes.HANDLE]
    kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    canonical = os.path.normcase(str(path.resolve()))
    name = "Local\\MediaCatalogLogin-" + hashlib.sha256(canonical.encode("utf-8")).hexdigest()
    handle = kernel.CreateMutexW(None, False, name)
    if not handle:
        raise OSError("Windows secure storage lock is unavailable")
    acquired = False
    try:
        acquired = kernel.WaitForSingleObject(handle, 10000) in (0, 0x80)
        if not acquired:
            raise OSError("Windows secure storage lock is unavailable")
        yield
    finally:
        if acquired:
            kernel.ReleaseMutex(handle)
        kernel.CloseHandle(handle)


def _atomic_bytes(path, content):
    temporary = None
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(mode="wb", dir=path.parent,
                                         prefix=".login-", suffix=".tmp", delete=False) as output:
            temporary = Path(output.name)
            output.write(content)
            output.flush()
            os.fsync(output.fileno())
        os.replace(temporary, path)
    finally:
        if temporary is not None:
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                # A failed cleanup can leave ciphertext or a nonsecret tombstone.
                pass


class RememberedLoginStore:
    def __init__(self, directory: Path):
        self.directory = directory
        self._lock = threading.RLock()
        self._suppressed = set()

    def _path(self, server):
        return self.directory / (hashlib.sha256(server.encode("utf-8")).hexdigest() + ".bin")

    def _blocked_path(self, server):
        return self._path(server).with_suffix(".blocked")

    def _policy_path(self, server):
        # A separately writable native profile location protects logout even if
        # the ciphertext directory becomes read-only before its tombstone write.
        return self.directory.parent / "remembered-login-policy" / self._blocked_path(server).name

    @contextmanager
    def _guard(self, server):
        try:
            with self._lock, _storage_lock(self._path(server)):
                yield
        except OSError:
            raise RememberedLoginError("REMEMBER_STORAGE_UNAVAILABLE") from None

    def load(self, supplied_server):
        server = _server(supplied_server)
        if server in self._suppressed:
            return {"remembered": False}
        with self._guard(server):
            for blocked in (self._policy_path(server), self._blocked_path(server)):
                try:
                    blocked.stat()
                except FileNotFoundError:
                    pass
                else:
                    # Any durable native suppression fails closed, including a
                    # policy written before an unsuccessful ciphertext mutation.
                    return {"remembered": False}
            try:
                with self._path(server).open("rb") as source:
                    record = source.read(_MAX_RECORD + 1)
            except FileNotFoundError:
                return {"remembered": False}
            if len(record) <= len(_MAGIC) or not record.startswith(_MAGIC) or len(record) > _MAX_RECORD:
                raise RememberedLoginError("REMEMBER_STORED_LOGIN_INVALID")
            try:
                plaintext = _unprotect(record[len(_MAGIC):], _NAMESPACE + server.encode("utf-8"))
                password = plaintext.decode("utf-8")
                _password(password)
                return {"remembered": True, "password": password}
            except (OSError, ValueError, UnicodeError, RememberedLoginError):
                raise RememberedLoginError("REMEMBER_STORED_LOGIN_INVALID") from None

    def store(self, supplied_server, password):
        server = _server(supplied_server)
        plaintext = _password(password)
        with self._guard(server):
            ciphertext = _protect(plaintext, _NAMESPACE + server.encode("utf-8"))
            record = _MAGIC + ciphertext
            if not ciphertext or len(record) > _MAX_RECORD:
                raise OSError()
            _atomic_bytes(self._path(server), record)
            # Only a newly verified explicit opt-in store may unblock this server.
            self._blocked_path(server).unlink(missing_ok=True)
            self._policy_path(server).unlink(missing_ok=True)
            self._suppressed.discard(server)
            return {"remembered": True}

    def forget(self, supplied_server):
        server = _server(supplied_server)
        with self._lock:
            # Keep this process blocked even when the OS refuses every durable
            # write. An earlier store must finish before setting this guard.
            # Total I/O failure is reported; it cannot promise a cold restart.
            self._suppressed.add(server)
            with self._guard(server):
                _atomic_bytes(self._policy_path(server), b"blocked-v1\n")
                _atomic_bytes(self._blocked_path(server), b"blocked-v1\n")
                self._path(server).unlink(missing_ok=True)
                return {"forgotten": True}
