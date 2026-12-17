package io.gitjoe.mediacatalog;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Matrix;
import android.util.Base64;
import androidx.exifinterface.media.ExifInterface;
import com.getcapacitor.JSObject;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;

/** Bounded in-memory intake. Re-encoding exports pixels only and removes EXIF/GPS. */
final class PhotoImage {
    private PhotoImage() {}

    static byte[] read(InputStream input) throws IOException, PhotoInputException {
        if (input == null) throw new PhotoInputException("INVALID_IMAGE", "The photo cannot be opened. Choose it again.");
        try (InputStream stream = input; ByteArrayOutputStream output = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            int count;
            while ((count = stream.read(buffer)) != -1) {
                if (output.size() + count > PhotoInputLimits.MAX_SOURCE_BYTES) {
                    throw new PhotoInputException("IMAGE_TOO_LARGE", "The photo exceeds 20 MiB. Choose a smaller image.");
                }
                output.write(buffer, 0, count);
            }
            return output.toByteArray();
        }
    }

    static Bitmap fromBase64(String value) throws PhotoInputException {
        PhotoInputLimits.validateBase64(value);
        try {
            byte[] bytes = Base64.decode(value, Base64.NO_WRAP);
            if (bytes.length > PhotoInputLimits.MAX_JPEG_BYTES) {
                throw new PhotoInputException("IMAGE_TOO_LARGE", "The photo exceeds 5 MiB. Choose a smaller image.");
            }
            return decode(bytes);
        } catch (IllegalArgumentException exception) {
            throw new PhotoInputException("INVALID_IMAGE", "The photo data is invalid. Choose the photo again.");
        } catch (OutOfMemoryError error) {
            throw memoryError();
        }
    }

    static Bitmap decode(byte[] bytes) throws PhotoInputException {
        Bitmap original = null;
        Bitmap upright = null;
        try {
            if (bytes.length == 0) throw new PhotoInputException("INVALID_IMAGE", "The photo is empty. Choose another image.");
            if (bytes.length > PhotoInputLimits.MAX_SOURCE_BYTES) {
                throw new PhotoInputException("IMAGE_TOO_LARGE", "The photo exceeds 20 MiB. Choose a smaller image.");
            }
            BitmapFactory.Options options = new BitmapFactory.Options();
            options.inJustDecodeBounds = true;
            BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
            options.inSampleSize = PhotoInputLimits.sampleSize(options.outWidth, options.outHeight);
            if (!"image/jpeg".equals(options.outMimeType) && !"image/png".equals(options.outMimeType)
                    && !"image/webp".equals(options.outMimeType)) {
                throw new PhotoInputException("INVALID_IMAGE", "Choose a readable JPEG, PNG or WebP image.");
            }
            options.inJustDecodeBounds = false;
            options.inPreferredConfig = Bitmap.Config.ARGB_8888;
            original = BitmapFactory.decodeByteArray(bytes, 0, bytes.length, options);
            if (original == null) throw new PhotoInputException("INVALID_IMAGE", "The photo cannot be decoded. Choose another image.");
            int orientation = ExifInterface.ORIENTATION_NORMAL;
            try {
                orientation = new ExifInterface(new ByteArrayInputStream(bytes))
                    .getAttributeInt(ExifInterface.TAG_ORIENTATION, ExifInterface.ORIENTATION_NORMAL);
            } catch (IOException ignored) {
                // Images with no EXIF still have usable pixels.
            }
            upright = orient(original, orientation);
            if (upright != original) original.recycle();
            original = null;
            if (Math.max(upright.getWidth(), upright.getHeight()) > PhotoInputLimits.MAX_EDGE) {
                double factor = (double) PhotoInputLimits.MAX_EDGE / Math.max(upright.getWidth(), upright.getHeight());
                Bitmap scaled = Bitmap.createScaledBitmap(upright, Math.max(1, (int) (upright.getWidth() * factor)),
                    Math.max(1, (int) (upright.getHeight() * factor)), true);
                if (scaled != upright) upright.recycle();
                upright = scaled;
            }
            Bitmap result = upright;
            upright = null;
            return result;
        } catch (OutOfMemoryError error) {
            throw memoryError();
        } finally {
            if (original != null && !original.isRecycled()) original.recycle();
            if (upright != null && !upright.isRecycled()) upright.recycle();
        }
    }

    static Bitmap orient(Bitmap bitmap, int orientation) {
        Matrix transform = new Matrix();
        switch (orientation) {
            case ExifInterface.ORIENTATION_FLIP_HORIZONTAL: transform.setScale(-1, 1); break;
            case ExifInterface.ORIENTATION_ROTATE_180: transform.setRotate(180); break;
            case ExifInterface.ORIENTATION_FLIP_VERTICAL: transform.setScale(1, -1); break;
            case ExifInterface.ORIENTATION_TRANSPOSE: transform.setRotate(90); transform.postScale(-1, 1); break;
            case ExifInterface.ORIENTATION_ROTATE_90: transform.setRotate(90); break;
            case ExifInterface.ORIENTATION_TRANSVERSE: transform.setRotate(-90); transform.postScale(-1, 1); break;
            case ExifInterface.ORIENTATION_ROTATE_270: transform.setRotate(-90); break;
            default: return bitmap;
        }
        return Bitmap.createBitmap(bitmap, 0, 0, bitmap.getWidth(), bitmap.getHeight(), transform, true);
    }

    static JSObject normalized(byte[] bytes) throws PhotoInputException {
        Bitmap bitmap = decode(bytes);
        try {
            // Transparent PNG/WebP backgrounds become white for JPEG and OCR readability.
            if (bitmap.hasAlpha()) {
                Bitmap transparent = bitmap;
                bitmap = Bitmap.createBitmap(transparent.getWidth(), transparent.getHeight(), Bitmap.Config.ARGB_8888);
                try {
                    Canvas canvas = new Canvas(bitmap);
                    canvas.drawColor(Color.WHITE);
                    canvas.drawBitmap(transparent, 0, 0, null);
                } finally { transparent.recycle(); }
            }
            try (ByteArrayOutputStream output = new ByteArrayOutputStream()) {
                int quality = 92;
                do {
                    output.reset();
                    if (!bitmap.compress(Bitmap.CompressFormat.JPEG, quality, output)) {
                        throw new PhotoInputException("INVALID_IMAGE", "The photo could not be prepared. Try another photo.");
                    }
                    quality -= 10;
                } while (output.size() > PhotoInputLimits.MAX_JPEG_BYTES && quality >= 42);
                if (output.size() > PhotoInputLimits.MAX_JPEG_BYTES) {
                    throw new PhotoInputException("IMAGE_TOO_LARGE", "The prepared photo exceeds 5 MiB. Choose a smaller image.");
                }
                JSObject data = new JSObject();
                data.put("base64", Base64.encodeToString(output.toByteArray(), Base64.NO_WRAP));
                data.put("format", "jpeg");
                data.put("width", bitmap.getWidth());
                data.put("height", bitmap.getHeight());
                return data;
            }
        } catch (OutOfMemoryError error) {
            throw memoryError();
        } catch (IOException exception) {
            throw new PhotoInputException("PHOTO_ERROR", "The photo could not be prepared. Try again.");
        } finally {
            bitmap.recycle();
        }
    }

    static PhotoInputException memoryError() {
        return new PhotoInputException("IMAGE_TOO_LARGE", "There is not enough memory for this photo. Choose a smaller image.");
    }
}
