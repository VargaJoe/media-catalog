"""Bounded cover decoding uses original bytes and accepts small static covers."""
import hashlib
from io import BytesIO
import struct
import unittest
import zlib

from PIL import Image

from domain.cover_assets import CoverError, MAX_COVER_BYTES
from infrastructure.cover_validation import validate_cover


def image_bytes(image_format="PNG", *, size=(3, 2), **options):
    output = BytesIO()
    with Image.new("RGB", size, (34, 89, 144)) as image:
        image.save(output, format=image_format, **options)
    return output.getvalue()


def png_dimensions(width, height):
    """Change only the header dimensions; validation must reject before decoding."""
    data = bytearray(image_bytes(size=(1, 1)))
    data[16:24] = struct.pack(">II", width, height)
    data[29:33] = struct.pack(">I", zlib.crc32(data[12:29]) & 0xFFFFFFFF)
    return bytes(data)


class CoverValidationTests(unittest.TestCase):
    def assert_rejected(self, data, status=422):
        with self.assertRaises(CoverError) as caught:
            validate_cover(data)
        self.assertEqual(caught.exception.status, status)
        self.assertNotIn("SECRET", str(caught.exception))

    def test_static_formats_detected_from_bytes_and_tiny_png_accepted(self):
        for image_format, mime_type, extension in (("PNG", "image/png", ".png"),
                                                   ("JPEG", "image/jpeg", ".jpg"),
                                                   ("WEBP", "image/webp", ".webp")):
            with self.subTest(format=image_format):
                data = image_bytes(image_format, size=(1, 1))
                result = validate_cover(data)
                self.assertEqual((result.mime_type, result.extension), (mime_type, extension))
                self.assertEqual((result.width, result.height, result.size_bytes), (1, 1, len(data)))
                self.assertEqual(result.sha256, hashlib.sha256(data).hexdigest())

    def test_exif_and_original_encoding_remain_part_of_the_digest(self):
        exif = Image.Exif()
        exif[274] = 6
        exif[270] = "Synthetic original image metadata"
        data = image_bytes("JPEG", size=(8, 3), quality=73, exif=exif)
        result = validate_cover(data)
        self.assertEqual((result.width, result.height), (8, 3))
        self.assertEqual(result.sha256, hashlib.sha256(data).hexdigest())
        with Image.open(BytesIO(data)) as original:
            self.assertEqual(original.getexif()[270], "Synthetic original image metadata")

    def test_empty_oversize_unsupported_and_corrupt_images_have_safe_errors(self):
        self.assert_rejected(b"")
        self.assert_rejected(b"SECRET is not an image")
        self.assert_rejected(b"x" * (MAX_COVER_BYTES + 1), status=413)
        self.assert_rejected(image_bytes("BMP"))
        self.assert_rejected(image_bytes("PNG")[:-12])
        self.assert_rejected(image_bytes("JPEG")[:60])

    def test_pixel_limit_zero_dimensions_and_decompression_bombs(self):
        for width, height in ((5001, 5000), (0, 1), (999999, 999999)):
            with self.subTest(dimensions=(width, height)):
                self.assert_rejected(png_dimensions(width, height))

    def test_animated_png_and_webp_are_rejected(self):
        with Image.new("RGB", (3, 2), "red") as first, Image.new("RGB", (3, 2), "blue") as second:
            for image_format in ("PNG", "WEBP"):
                with self.subTest(format=image_format):
                    output = BytesIO()
                    first.save(output, format=image_format, save_all=True, append_images=[second], duration=100)
                    self.assert_rejected(output.getvalue())


if __name__ == "__main__":
    unittest.main()
