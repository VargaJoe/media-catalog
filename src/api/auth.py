"""Owner sessions and scoped clients. Owner sessions live only in this process."""
import base64
import hashlib
import hmac
import logging
import os
import re
import secrets
import threading
import time
from collections import OrderedDict, deque
from dataclasses import dataclass
from typing import Literal

from fastapi import FastAPI, HTTPException, Request, Response
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from starlette._utils import get_route_path

from api.agent_auth import AgentAuth, agent_identity

COOKIE_NAME = "media_catalog_session"
NATIVE_ORIGIN_RE = r"(?:http://127\.0\.0\.1:[0-9]{1,5}|https://localhost)"
HASH_ITERATIONS = 600_000


def hash_password(password: str) -> str:
    salt = secrets.token_bytes(24)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, HASH_ITERATIONS)
    return "$".join(("pbkdf2_sha256", str(HASH_ITERATIONS),
                     base64.b64encode(salt).decode(), base64.b64encode(digest).decode()))


def parse_hash(encoded: str) -> tuple[int, bytes, bytes]:
    try:
        algorithm, iterations, salt, digest = encoded.split("$")
        rounds = int(iterations)
        salt_bytes = base64.b64decode(salt, validate=True)
        digest_bytes = base64.b64decode(digest, validate=True)
        if algorithm != "pbkdf2_sha256" or not HASH_ITERATIONS <= rounds <= 2_000_000:
            raise ValueError
        if len(salt_bytes) < 16 or len(digest_bytes) != 32:
            raise ValueError
        return rounds, salt_bytes, digest_bytes
    except (ValueError, TypeError) as exc:
        raise ValueError("Invalid MEDIA_CATALOG_PASSWORD_HASH; remove it and set MEDIA_CATALOG_PASSWORD instead") from exc


@dataclass
class Session:
    client: str
    last_used: float


class OwnerAuth:
    def __init__(self, password_hash="", *, server_name="Media Catalog", idle_seconds=43200,
                 max_sessions=128, login_limit=10, login_window=60, origins=(), clock=time.monotonic):
        self.password_hash = password_hash
        self.parsed_hash = parse_hash(password_hash) if password_hash else None
        self.server_name = server_name
        self.idle_seconds = max(1, idle_seconds)
        self.max_sessions = max(1, max_sessions)
        self.login_limit = login_limit
        self.login_window = login_window
        self.origins = list(origins)
        # The previous Docker Compose default was '*'. An image-only upgrade
        # must still start, without retaining that unrestricted CORS policy.
        if "*" in self.origins:
            self.origins = [origin for origin in self.origins if origin != "*"]
            logging.getLogger(__name__).warning(
                "Ignoring legacy ALLOWED_ORIGINS=*. Same-origin web access and "
                "built-in native clients remain available; use explicit origins "
                "for any additional cross-origin clients."
            )
        if any("*" in origin for origin in self.origins):
            raise ValueError("ALLOWED_ORIGINS requires explicit origins; wildcard patterns are not supported")
        self.clock = clock
        self.sessions = OrderedDict()
        # Global budget cannot be bypassed by rotating or spoofing client IPs.
        self.login_attempts = deque()
        self.lock = threading.RLock()

    @classmethod
    def from_environment(cls):
        password = os.getenv("MEDIA_CATALOG_PASSWORD", "")
        password_hash = os.getenv("MEDIA_CATALOG_PASSWORD_HASH", "")
        if password:
            if password_hash:
                raise ValueError("Set only MEDIA_CATALOG_PASSWORD or MEDIA_CATALOG_PASSWORD_HASH, not both")
            if not 12 <= len(password) <= 1024:
                raise ValueError("MEDIA_CATALOG_PASSWORD must contain 12 to 1024 characters")
            # Hash once at startup, not on every request. Never log the password.
            password_hash = hash_password(password)
        return cls(password_hash,
                   server_name=os.getenv("MEDIA_CATALOG_SERVER_NAME", "Media Catalog"),
                   idle_seconds=int(os.getenv("MEDIA_CATALOG_SESSION_IDLE_SECONDS", "43200")),
                   origins=[origin.strip() for origin in os.getenv("ALLOWED_ORIGINS", "").split(",")
                            if origin.strip()])

    @property
    def enabled(self):
        return self.parsed_hash is not None

    def origin_allowed(self, request):
        origin = request.headers.get("origin")
        return (not origin or origin == f"{request.url.scheme}://{request.url.netloc}"
                or origin in self.origins or re.fullmatch(NATIVE_ORIGIN_RE, origin) is not None)

    @staticmethod
    def same_origin(request):
        origin = request.headers.get("origin")
        # Missing Origin is supported for same-origin browser requests only.
        return ((origin is not None and origin == f"{request.url.scheme}://{request.url.netloc}")
                or (origin is None and request.headers.get("sec-fetch-site") == "same-origin"))

    @staticmethod
    def credential(request):
        authorization = request.headers.get("authorization")
        if authorization:
            scheme, _, token = authorization.partition(" ")
            return (token, "native") if scheme.lower() == "bearer" else ("", "native")
        return request.cookies.get(COOKIE_NAME, ""), "web"

    def authenticated(self, request):
        token, client = self.credential(request)
        with self.lock:
            session = self.sessions.get(token)
            if not session or session.client != client:
                return False
            if self.clock() - session.last_used >= self.idle_seconds:
                del self.sessions[token]
                return False
            session.last_used = self.clock()
            self.sessions.move_to_end(token)
            return True

    def login(self, password, client):
        with self.lock:
            now = self.clock()
            while self.login_attempts and now - self.login_attempts[0] >= self.login_window:
                self.login_attempts.popleft()
            if len(self.login_attempts) >= self.login_limit:
                raise HTTPException(429, "Too many login attempts. Try again later.",
                                    headers={"Retry-After": str(self.login_window)})
            self.login_attempts.append(now)
        rounds, salt, expected = self.parsed_hash
        actual = hashlib.pbkdf2_hmac("sha256", password.encode(), salt, rounds)
        if not hmac.compare_digest(actual, expected):
            raise HTTPException(401, "Incorrect password")
        with self.lock:
            for token in list(self.sessions):
                if self.clock() - self.sessions[token].last_used >= self.idle_seconds:
                    del self.sessions[token]
            while len(self.sessions) >= self.max_sessions:
                self.sessions.popitem(last=False)
            token = secrets.token_urlsafe(32)
            self.sessions[token] = Session(client, self.clock())
            return token


class LoginRequest(BaseModel):
    password: str = Field(min_length=1, max_length=1024)
    client: Literal["native", "web"]


def install_owner_auth(app: FastAPI, auth: OwnerAuth, *, agent_auth: AgentAuth | None = None):
    app.state.owner_auth = auth
    agents = agent_auth if agent_auth is not None else AgentAuth.from_environment()
    app.state.agent_auth = agents
    from api.access_keys import install_access_key_routes
    install_access_key_routes(app, auth, agents)

    @app.middleware("http")
    async def protect_catalog(request: Request, call_next):
        # Match the same application-relative path as Starlette's router, including
        # deployments where the ASGI path already contains the proxy root_path.
        path = get_route_path(request.scope)
        protected = path == "/api" or path.startswith("/api/") or path == "/media" or path.startswith("/media/")
        public = path in {"/api/server-info", "/api/auth/login"}
        if protected and request.method != "OPTIONS":
            owner = auth.enabled and auth.authenticated(request)
            credential = agents.authenticate(request) if auth.enabled and not owner else None
            if credential is not None:
                if not agents.permits(credential, request.method, path):
                    return JSONResponse({"detail": "Request is outside the client permissions"}, status_code=403,
                                        headers={"Cache-Control": "no-store"})
                request.state.agent_credential = credential
            elif not public and (auth.enabled or agents.configured) and not owner:
                return JSONResponse({"detail": "Authentication required"}, status_code=401,
                                    headers={"Cache-Control": "no-store"})
            _, client = auth.credential(request)
            if owner and not public and client == "web":
                mutation = request.method not in {"GET", "HEAD", "OPTIONS"}
                has_origin = "origin" in request.headers
                if (mutation or has_origin) and not auth.same_origin(request):
                    return JSONResponse({"detail": "Same-origin request required"}, status_code=403,
                                        headers={"Cache-Control": "no-store"})
        response = await call_next(request)
        if protected:
            response.headers["Cache-Control"] = "no-store"
        return response

    # Outermost: preflights and even 401 responses carry appropriate CORS headers.
    # Cookies are same-origin only; remote clients exclusively use bearer tokens.
    app.add_middleware(CORSMiddleware, allow_origins=auth.origins,
                       allow_origin_regex=NATIVE_ORIGIN_RE, allow_credentials=False,
                       allow_methods=["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
                       expose_headers=["X-Catalog-Features"],
                       allow_headers=["Authorization", "Content-Type", "Idempotency-Key"])

    @app.get("/api/server-info")
    def server_info():
        from api.version import APP_VERSION
        info = {"product": "media-catalog", "api_version": 1, "app_version": APP_VERSION, "server_name": auth.server_name,
                "auth_required": auth.enabled or agents.configured, "remote_enabled": auth.enabled,
                "scoped_client_access": 1, "api_key_management": 1,
                "game_library": 1, "game_library_ui": 1}
        if getattr(app.state, "clz_staged_covers", False):
            info["clz_staged_covers"] = True
        if getattr(app.state, "personal_tracking", False):
            info["personal_tracking"] = app.state.personal_tracking
        if getattr(app.state, "shelf_tools", False):
            info["shelf_tools"] = app.state.shelf_tools
        if getattr(app.state, "creator_summary", False):
            info["creator_summary"] = app.state.creator_summary
        if getattr(app.state, "scoped_covers", False):
            info["scoped_covers"] = app.state.scoped_covers
        if getattr(app.state, "cover_actions", False):
            info["cover_actions"] = app.state.cover_actions
        if getattr(app.state, "cover_list_guard", False):
            info["cover_list_guard"] = app.state.cover_list_guard
        return info

    @app.post("/api/auth/login")
    def login(payload: LoginRequest, request: Request, response: Response):
        if not auth.enabled:
            raise HTTPException(409, "Owner password is not configured")
        if not auth.origin_allowed(request) or (payload.client == "web" and not auth.same_origin(request)):
            raise HTTPException(403, "Origin not allowed")
        token = auth.login(payload.password, payload.client)
        if payload.client == "native":
            return {"token": token}
        # Replace an existing web session instead of leaving a valid orphan token.
        old_token = request.cookies.get(COOKIE_NAME)
        with auth.lock:
            if old_token:
                auth.sessions.pop(old_token, None)
        response.set_cookie(COOKIE_NAME, token, httponly=True, secure=request.url.scheme == "https",
                            samesite="strict", path="/")
        return {"authenticated": True}

    @app.get("/api/auth/session")
    def session(request: Request):
        result = {"authenticated": True, "auth_required": auth.enabled or agents.configured}
        credential = agent_identity(request)
        if credential is not None:
            result["caller"] = credential.caller()
        return result

    @app.post("/api/auth/logout")
    def logout(request: Request, response: Response):
        token, _ = auth.credential(request)
        with auth.lock:
            auth.sessions.pop(token, None)
        response.delete_cookie(COOKIE_NAME, path="/", httponly=True, samesite="strict",
                               secure=request.url.scheme == "https")
        return {"authenticated": False}
