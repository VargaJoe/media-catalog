"""Validate stored cover bytes without rewriting image content or metadata."""
import hashlib
from io import BytesIO
import threading
import warnings

from domain.cover_assets import (CoverError, MAX_COVER_BYTES, MAX_COVER_PIXELS,
                                 SUPPORTED_COVER_FORMATS, ValidatedCover)

_decode_gate = threading.BoundedSemaphore(1)


def validate_cover(data: bytes) -> ValidatedCover:
    """Detect, verify and fully decode one bounded static JPEG, PNG or WebP."""
    if len(data) > MAX_COVER_BYTES:
        raise CoverError(413, "cover_too_large", "A cover must be at most 5 MiB")
    if not data:
        raise CoverError(422, "invalid_image", "A nonempty cover image is required")
    if not _decode_gate.acquire(blocking=False):
        raise CoverError(429, "busy", "Another cover is being validated; retry later")
    try:
        return _inspect_cover(data)
    finally:
        _decode_gate.release()


def _inspect_cover(data):
    try:
        from PIL import Image
    except ImportError:
        raise CoverError(503, "image_dependency_unavailable", "Cover validation is unavailable") from None

    def inspect(image):
        width, height = image.size
        if (image.format not in SUPPORTED_COVER_FORMATS or width <= 0 or height <= 0
                or width * height > MAX_COVER_PIXELS or getattr(image, "n_frames", 1) != 1):
            raise ValueError()
        return image.format, width, height

    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(BytesIO(data)) as image:
                image_format, width, height = inspect(image)
                image.verify()
            # verify() checks the container; load() also exercises the complete
            # pixel decoder. Neither operation changes the submitted bytes.
            with Image.open(BytesIO(data)) as image:
                if inspect(image) != (image_format, width, height):
                    raise ValueError()
                image.load()
    except Exception:
        # Malformed containers can fail in several Pillow decoder plugins.
        # Keep their exception details and any submitted metadata private.
        raise CoverError(422, "invalid_image", "Use one valid static JPEG, PNG or WebP up to 25 megapixels") from None

    mime_type, extension = SUPPORTED_COVER_FORMATS[image_format]
    return ValidatedCover(sha256=hashlib.sha256(data).hexdigest(), mime_type=mime_type,
                          extension=extension, size_bytes=len(data), width=width, height=height)


validate_cover_bytes = validate_cover
