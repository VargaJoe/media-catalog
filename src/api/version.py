"""Application release version, shared with packaging through the root VERSION file."""
from pathlib import Path
import os

APP_VERSION = (Path(os.getenv("MEDIA_CATALOG_RESOURCE_DIR", str(Path(__file__).resolve().parents[2]))) / "VERSION").read_text(encoding="ascii").strip()
