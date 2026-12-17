package io.gitjoe.mediacatalog;

/** Kept independent of Android so the resource boundary can be checked on the JVM. */
final class PhotoInputLimits {
    static final int MAX_EDGE = 2000;
    static final int MAX_JPEG_BYTES = 5 * 1024 * 1024 - 1;
    static final int MAX_SOURCE_BYTES = 20 * 1024 * 1024;
    static final int MAX_BASE64_CHARS = ((MAX_JPEG_BYTES + 2) / 3) * 4;

    private PhotoInputLimits() {}

    static int sampleSize(int width, int height) throws PhotoInputException {
        if (width <= 0 || height <= 0) {
            throw new PhotoInputException("INVALID_IMAGE", "Choose a readable JPEG, PNG or WebP image.");
        }
        if (width > 20000 || height > 20000 || (long) width * height > 100000000L) {
            throw new PhotoInputException("IMAGE_TOO_LARGE", "The photo is too large. Choose a smaller image.");
        }
        int sample = 1;
        while ((width + sample - 1) / sample > MAX_EDGE || (height + sample - 1) / sample > MAX_EDGE) {
            sample *= 2;
        }
        return sample;
    }

    static void validateBase64(String base64) throws PhotoInputException {
        if (base64 == null || base64.isEmpty()) {
            throw new PhotoInputException("INVALID_IMAGE", "Choose a photo before starting recognition.");
        }
        if (base64.length() > MAX_BASE64_CHARS) {
            throw new PhotoInputException("IMAGE_TOO_LARGE", "The photo is too large. Choose a smaller image.");
        }
        // Only the plain base64 returned by getPhoto is accepted, never URLs or data URLs.
        if (base64.length() % 4 != 0) {
            throw new PhotoInputException("INVALID_IMAGE", "The photo data is invalid. Choose the photo again.");
        }
        int padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
        for (int i = 0; i < base64.length(); i++) {
            char c = base64.charAt(i);
            boolean alphabet = c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z'
                || c >= '0' && c <= '9' || c == '+' || c == '/';
            if (!alphabet && !(c == '=' && i >= base64.length() - padding)) {
                throw new PhotoInputException("INVALID_IMAGE", "The photo data is invalid. Choose the photo again.");
            }
        }
    }
}
