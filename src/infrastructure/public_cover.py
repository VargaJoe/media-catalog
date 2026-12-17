"""Public cover fetch with pinned DNS, verified TLS, bounded redirects and no retries.

No environment proxies are used. A DNS timeout retains at most one resolver
worker; subsequent calls fail closed while that worker is outstanding.
"""
import concurrent.futures
import http.client
import ipaddress
import socket
import ssl
import threading
import time
from urllib.parse import urljoin, urlsplit

MAX_IMAGE_BYTES = 5 * 1024 * 1024
FETCH_SECONDS = 12.0
_dns_pool = concurrent.futures.ThreadPoolExecutor(max_workers=1, thread_name_prefix="cover-dns")
_dns_lock = threading.Lock()
_dns_future = None
_transition_ranges = tuple(ipaddress.ip_network(value) for value in ("64:ff9b::/96", "64:ff9b:1::/48", "2002::/16", "2001::/32"))


class CoverUnavailable(ValueError):
    """Safe public error; never include the URL, credentials, or resolver error."""


def _public_address(address):
    return (address.is_global and not address.is_multicast and not address.is_reserved
        and not getattr(address, "is_site_local", False) and not any(
        address.version == network.version and address in network for network in _transition_ranges)
    )


def _remaining(deadline):
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise CoverUnavailable("Cover request time budget exceeded")
    return remaining


def validate_cover_url(value):
    try:
        if not isinstance(value, str) or len(value) > 2048 or any(ord(c) <= 32 or ord(c) == 127 for c in value):
            raise ValueError()
        parsed = urlsplit(value)
        host = parsed.hostname
        if parsed.scheme not in {"http", "https"} or not host or parsed.username is not None or parsed.password is not None:
            raise ValueError()
        if "\\" in value or "%" in host or parsed.fragment:
            raise ValueError()
        port = parsed.port or (443 if parsed.scheme == "https" else 80)
        # Cover services use standard web ports. Block alternate service ports.
        if port != (443 if parsed.scheme == "https" else 80):
            raise ValueError()
        host = host.encode("idna").decode("ascii").rstrip(".")
        if host.lower() == "localhost" or host.lower().endswith((".localhost", ".local", ".internal")):
            raise ValueError()
        try:
            address = ipaddress.ip_address(host)
        except ValueError:
            address = None
        if address is not None and not _public_address(address):
            raise ValueError()
        return parsed, host, port
    except (ValueError, UnicodeError):
        raise CoverUnavailable("Cover URL is not a permitted public HTTP(S) address") from None


def _resolve(host, port, deadline):
    global _dns_future
    with _dns_lock:
        if _dns_future is not None and not _dns_future.done():
            raise CoverUnavailable("Public cover resolver is busy")
        _dns_future = _dns_pool.submit(socket.getaddrinfo, host, port, 0, socket.SOCK_STREAM)
        future = _dns_future
    try:
        entries = future.result(timeout=min(2.0, _remaining(deadline)))
    except (concurrent.futures.TimeoutError, OSError):
        raise CoverUnavailable("Public cover host could not be resolved") from None
    if not entries:
        raise CoverUnavailable("Public cover host could not be resolved")
    # Reject the whole DNS answer if even one address is private/non-routable.
    for entry in entries:
        try:
            address = ipaddress.ip_address(entry[4][0])
            if entry[0] not in {socket.AF_INET, socket.AF_INET6} or not _public_address(address):
                raise ValueError()
        except ValueError:
            raise CoverUnavailable("Public cover host resolves to a forbidden address") from None
    return entries[0]


def _connect(host, port, scheme, entry, deadline):
    family, socktype, protocol, _, sockaddr = entry
    connection = http.client.HTTPConnection(host, port, timeout=min(3.0, _remaining(deadline)))
    sock = socket.socket(family, socktype, protocol)
    try:
        sock.settimeout(min(3.0, _remaining(deadline)))
        sock.connect(sockaddr)  # The validated literal address is never resolved again.
        if scheme == "https":
            sock = ssl.create_default_context().wrap_socket(sock, server_hostname=host)
        connection.sock = sock
        return connection
    except Exception:
        sock.close()
        raise


def fetch_public_cover(url, deadline=None):
    """Return at most 5MiB, following at most two individually validated redirects."""
    deadline = deadline if deadline is not None else time.monotonic() + FETCH_SECONDS
    current = url
    try:
        for redirect in range(3):
            parsed, host, port = validate_cover_url(current)
            entry = _resolve(host, port, deadline)
            connection = _connect(host, port, parsed.scheme, entry, deadline)
            transport = connection.sock
            def expire(sock=transport):
                try:
                    sock.shutdown(socket.SHUT_RDWR)
                except OSError:
                    pass
            watchdog = threading.Timer(_remaining(deadline), expire)
            watchdog.daemon = True
            watchdog.start()
            try:
                path = parsed.path or "/"
                if parsed.query:
                    path += "?" + parsed.query
                connection.sock.settimeout(min(3.0, _remaining(deadline)))
                connection.request("GET", path, headers={"User-Agent": "MediaCatalog-cover-comparison/1", "Accept": "image/*", "Accept-Encoding": "identity"})
                response = connection.getresponse()
                if response.status in {301, 302, 303, 307, 308}:
                    location = response.getheader("Location")
                    if redirect == 2 or not location:
                        raise CoverUnavailable("Cover redirect limit exceeded")
                    current = urljoin(current, location)
                    continue
                if response.status != 200:
                    raise CoverUnavailable("Cover provider did not return an image")
                if not (response.getheader("Content-Type") or "").lower().startswith("image/"):
                    raise CoverUnavailable("Cover provider did not return an image")
                if (response.getheader("Content-Encoding") or "identity").lower() != "identity":
                    raise CoverUnavailable("Encoded cover responses are not supported")
                length = response.getheader("Content-Length")
                if length is not None and (not length.isdigit() or int(length) > MAX_IMAGE_BYTES):
                    raise CoverUnavailable("Cover exceeds the image size limit")
                chunks, size = [], 0
                while True:
                    transport.settimeout(min(2.0, _remaining(deadline)))
                    # read1 returns after one socket read, so a slow trickle cannot
                    # reset a per-read timeout indefinitely inside read(n).
                    chunk = response.read1(min(65536, MAX_IMAGE_BYTES + 1 - size))
                    if not chunk:
                        break
                    chunks.append(chunk)
                    size += len(chunk)
                    if size > MAX_IMAGE_BYTES:
                        raise CoverUnavailable("Cover exceeds the image size limit")
                if not size:
                    raise CoverUnavailable("Cover provider returned an empty image")
                _remaining(deadline)
                if length is not None and size != int(length):
                    raise CoverUnavailable("Cover provider returned an incomplete image")
                return b"".join(chunks)
            finally:
                watchdog.cancel()
                connection.close()
    except CoverUnavailable:
        raise
    except (OSError, ValueError, http.client.HTTPException):
        raise CoverUnavailable("Cover request was unavailable") from None
