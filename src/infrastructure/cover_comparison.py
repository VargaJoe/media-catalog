"""Actual ORB/RANSAC alignment plus conservative aligned appearance checks."""
import io
import warnings

from fastapi import HTTPException

from infrastructure.public_cover import MAX_IMAGE_BYTES

MAX_PIXELS = 16_000_000
MAX_EDGE = 1600
METHOD = "orb-ransac-appearance-v1"


def image_modules():
    try:
        import cv2
        import numpy as np
        from PIL import Image, ImageOps
        return cv2, np, Image, ImageOps
    except ImportError:
        raise HTTPException(503, {"code": "image_dependency_unavailable", "message": "Install the book-photo image dependencies from requirements.txt"}) from None


def decode_image(data, edge=MAX_EDGE):
    _, _, Image, ImageOps = image_modules()
    if not data or len(data) > MAX_IMAGE_BYTES:
        raise HTTPException(413 if data else 422, {"code": "invalid_image", "message": "An image up to 5 MiB is required"})
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(data)) as original:
                width, height = original.size
                if width < 32 or height < 32 or width * height > MAX_PIXELS or max(width, height) > 16000:
                    raise ValueError()
                if original.format not in {"JPEG", "PNG", "WEBP"} or getattr(original, "n_frames", 1) != 1:
                    raise ValueError()
                original.draft("RGB", (edge, edge))
                original.load()
                # Resize before transpose: avoid copying a full-resolution PNG
                # merely to apply capture orientation.
                original.thumbnail((edge, edge), Image.Resampling.LANCZOS)
                image = ImageOps.exif_transpose(original)
                return image.convert("RGB")
    except (ValueError, OSError, Image.DecompressionBombError, Image.DecompressionBombWarning):
        raise HTTPException(422, {"code": "invalid_image", "message": "Use a valid JPEG, PNG or WebP image up to 16 megapixels"}) from None


def clean_cover(data):
    """Apply orientation, downsize and remove EXIF/private capture metadata."""
    image = decode_image(data)
    output = io.BytesIO()
    image.save(output, format="JPEG", quality=88, optimize=True)
    return output.getvalue()


def _result(state, score=0.0, inliers=0, coverage=0.0, note=""):
    return {"state": state, "score": round(float(score), 4), "inliers": int(inliers), "coverage": round(float(coverage), 4), "note": note}


def compare_images(photo, cover):
    """Return visual similarity only; no output certifies an edition or dimensions."""
    cv, np, _, _ = image_modules()
    first = np.asarray(photo)
    second = np.asarray(cover)
    for name, image in (("first", first), ("second", second)):
        height, width = image.shape[:2]
        if max(height, width) > 1000:
            image = cv.resize(image, (round(width * 1000 / max(height, width)), round(height * 1000 / max(height, width))))
        if name == "first": first = image
        else: second = image
    gray_photo, gray_cover = cv.cvtColor(first, cv.COLOR_RGB2GRAY), cv.cvtColor(second, cv.COLOR_RGB2GRAY)
    orb = cv.ORB_create(nfeatures=1800, fastThreshold=12)
    kp_cover, desc_cover = orb.detectAndCompute(gray_cover, None)
    kp_photo, desc_photo = orb.detectAndCompute(gray_photo, None)
    if desc_cover is None or desc_photo is None or min(len(kp_cover), len(kp_photo)) < 20:
        return _result("unavailable", note="Too little cover detail for a reliable comparison")
    pairs = cv.BFMatcher(cv.NORM_HAMMING).knnMatch(desc_cover, desc_photo, k=2)
    good = [pair[0] for pair in pairs if len(pair) == 2 and pair[0].distance < 0.72 * pair[1].distance]
    # One photo feature cannot count repeatedly as independent cover evidence.
    unique = {}
    for match in sorted(good, key=lambda match: match.distance):
        unique.setdefault(match.trainIdx, match)
    good = list(unique.values())
    if len(good) < 10:
        return _result("different", note="No stable matching cover geometry")
    source = np.float32([kp_cover[m.queryIdx].pt for m in good]).reshape(-1, 1, 2)
    target = np.float32([kp_photo[m.trainIdx].pt for m in good]).reshape(-1, 1, 2)
    transform, mask = cv.findHomography(source, target, cv.RANSAC, 4.0, maxIters=1800, confidence=0.995)
    if transform is None or mask is None or not np.isfinite(transform).all():
        return _result("different", note="No stable matching cover geometry")
    selected = mask.ravel().astype(bool)
    inliers = int(selected.sum())
    ratio = inliers / len(good)
    ch, cw = gray_cover.shape
    corners = np.float32([[0, 0], [cw-1, 0], [cw-1, ch-1], [0, ch-1]]).reshape(-1, 1, 2)
    projected = cv.perspectiveTransform(corners, transform).reshape(-1, 2)
    area = abs(cv.contourArea(projected))
    if not np.isfinite(projected).all() or not cv.isContourConvex(projected) or area < 0.01 * gray_photo.size or area > 2 * gray_photo.size:
        return _result("different", inliers=inliers, note="Implausible cover geometry")
    coverage = abs(cv.contourArea(cv.convexHull(source[selected]))) / (cw * ch) if inliers >= 3 else 0.0
    aligned = cv.warpPerspective(first, np.linalg.inv(transform), (cw, ch))
    visible = cv.warpPerspective(np.ones(gray_photo.shape, dtype=np.uint8), np.linalg.inv(transform), (cw, ch)) > 0
    if visible.mean() < 0.85:
        return _result("possible", inliers=inliers, coverage=coverage, note="Only part of the cover is visible; review manually")
    # Compare smoothed spatial/color appearance after alignment; unlike feature
    # matching, this detects editions that share artwork but alter large regions.
    a = cv.GaussianBlur(aligned.astype(np.float32) / 255, (11, 11), 0)
    b = cv.GaussianBlur(second.astype(np.float32) / 255, (11, 11), 0)
    x, y = a[visible], b[visible]
    gain = np.clip(y.std(axis=0) / np.maximum(x.std(axis=0), 0.04), 0.75, 1.3)
    adjusted = np.clip((a - x.mean(axis=0)) * gain + y.mean(axis=0), 0, 1)
    error = np.abs(adjusted - b).mean(axis=2)
    appearance = max(0.0, 1.0 - float(error[visible].mean()) / 0.25)
    changed_fraction = float((error[visible] > 0.18).mean())
    score = 0.45 * appearance + 0.25 * min(1.0, coverage / 0.5) + 0.30 * ratio
    if inliers >= 30 and ratio >= 0.55 and coverage >= 0.25 and appearance >= 0.78 and changed_fraction <= 0.10:
        return _result("strong", score, inliers, coverage, "Strong visual cover similarity; edition remains unverified")
    if inliers >= 12 and ratio >= 0.35 and coverage >= 0.10 and appearance >= 0.50 and changed_fraction <= 0.18:
        return _result("possible", score, inliers, coverage, "Possible visual similarity; review the cover and edition manually")
    return _result("different", score, inliers, coverage, "Cover geometry or aligned appearance differs")
