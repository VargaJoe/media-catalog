#!/usr/bin/env python3
"""Main entry point for media-catalog application."""

import sys
import os
sys.path.insert(0, os.path.join(os.path.dirname(__file__), 'src'))

import uvicorn
from api.main import app


def _get_port(default: int = 8000) -> int:
    """Determine the port to run the app on from environment variables.

    In Docker: always use 8000 (port mapping is in docker-compose.yml)
    Local dev: Priority:
        1. MEDIA_CATALOG_PORT
        2. PORT
        3. default
    """
    # In Docker, always use port 8000. Host port is configured in docker-compose.yml
    if os.getenv("DOCKER_CONTAINER"):
        return 8000

    port_val = os.getenv("MEDIA_CATALOG_PORT") or os.getenv("PORT")
    if not port_val:
        return default
    try:
        return int(port_val)
    except ValueError:
        print(f"Invalid port value '{port_val}', falling back to {default}")
        return default


def _get_host(default: str = "0.0.0.0") -> str:
    """Determine the host/interface to bind the app on from environment variables.

    In Docker: always 0.0.0.0 (listen on all interfaces)
    Local dev:
        1. MEDIA_CATALOG_HOST
        2. default (0.0.0.0 - listen on all interfaces)

    Examples:
    - 0.0.0.0 - Listen on all interfaces (default, required for Docker)
    - 127.0.0.1 - Listen only on localhost
    - 192.168.1.0 - Listen on LAN interface
    """
    if os.getenv("DOCKER_CONTAINER"):
        return "0.0.0.0"  # Always listen on all interfaces in Docker

    host_val = os.getenv("MEDIA_CATALOG_HOST")
    if not host_val:
        return default
    return host_val.strip()


if __name__ == "__main__":
    port = _get_port(8000)
    host = _get_host("0.0.0.0")
    uvicorn.run(app, host=host, port=port)
