package io.gitjoe.mediacatalog;

import java.net.URI;
import java.net.URISyntaxException;

/** App boundary checks. Allowed local navigation still passes Capacitor's guard. */
final class NavigationPolicy {
    private NavigationPolicy() {}

    static boolean isProxyPath(String path) {
        return path != null && (path.startsWith("/_capacitor_http_interceptor_")
            || path.startsWith("/_capacitor_https_interceptor_"));
    }

    static URI parse(String value) {
        try { return new URI(value); }
        catch (URISyntaxException | NullPointerException ignored) { return null; }
    }

    static boolean isLocal(URI url) {
        return url != null && "https".equals(url.getScheme()) && "localhost".equals(url.getHost())
            && (url.getPort() == -1 || url.getPort() == 443) && url.getRawUserInfo() == null
            && !isProxyPath(url.getPath());
    }

    static boolean canOpenBrowser(URI url, boolean mainFrame) {
        return mainFrame && url != null && url.getHost() != null && url.getRawUserInfo() == null
            && ("https".equals(url.getScheme()) || "http".equals(url.getScheme()))
            && !isProxyPath(url.getPath()) && !isLocal(url);
    }
}
