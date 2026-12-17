package io.gitjoe.mediacatalog;

import java.net.URI;
import java.net.URISyntaxException;

/** The caller supplies CatalogClient.normalizeServer's result; preserve that exact URL. */
final class RememberedLoginValidation {
    private RememberedLoginValidation() {}

    static String server(String value, boolean allowDebugLoopback) throws RememberedLoginException {
        if (value == null || value.isEmpty() || value.length() > 4096 || !value.equals(value.trim())
                || value.indexOf('\\') >= 0 || value.chars().anyMatch(c -> c <= 32 || c == 127)) {
            throw invalidServer();
        }
        try {
            URI uri = new URI(value);
            String host = uri.getHost();
            boolean loopback = "localhost".equals(host) || "127.0.0.1".equals(host) || "[::1]".equals(host);
            boolean safeScheme = "https".equals(uri.getScheme())
                || (allowDebugLoopback && "http".equals(uri.getScheme()) && loopback);
            if (!safeScheme || host == null || host.isEmpty() || uri.getRawUserInfo() != null
                    || uri.getRawQuery() != null || uri.getRawFragment() != null
                    || uri.getPort() < -1 || uri.getPort() > 65535 || uri.getPort() == 0) {
                throw invalidServer();
            }
            return value;
        } catch (URISyntaxException ignored) {
            throw invalidServer();
        }
    }

    static void password(String value) throws RememberedLoginException {
        if (value == null || value.isEmpty() || value.length() > 2048 || value.codePointCount(0, value.length()) > 1024
                || value.codePoints().allMatch(c -> Character.isWhitespace(c) || Character.isSpaceChar(c))) {
            throw new RememberedLoginException("REMEMBER_INVALID_PASSWORD",
                "Enter a password containing 1 to 1024 characters.");
        }
        // Do not trim passwords or replace an unpaired UTF-16 surrogate during UTF-8 encoding.
        for (int i = 0; i < value.length(); i++) {
            char character = value.charAt(i);
            if (Character.isHighSurrogate(character)) {
                if (i + 1 >= value.length() || !Character.isLowSurrogate(value.charAt(++i))) {
                    throw new RememberedLoginException("REMEMBER_INVALID_PASSWORD", "Enter a valid password.");
                }
            } else if (Character.isLowSurrogate(character)) {
                throw new RememberedLoginException("REMEMBER_INVALID_PASSWORD", "Enter a valid password.");
            }
        }
    }

    private static RememberedLoginException invalidServer() {
        return new RememberedLoginException("REMEMBER_INVALID_SERVER",
            "Choose a valid HTTPS server address without credentials, a query, or a fragment.");
    }
}
