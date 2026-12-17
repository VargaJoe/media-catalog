package io.gitjoe.mediacatalog;

import static org.junit.Assert.*;
import org.junit.Test;

public class NavigationPolicyTest {
    @Test public void proxyCannotNavigateOrOpenBrowser() {
        for (String host : new String[]{"https://localhost", "https://example.test"}) {
            for (String path : new String[]{"/_capacitor_http_interceptor_", "/_capacitor_http_interceptor_/x",
                    "/%5Fcapacitor_http_interceptor_", "/_capacitor_https_interceptor_"}) {
                var url = NavigationPolicy.parse(host + path + "?u=https%3A%2F%2Fexample.test");
                assertFalse(NavigationPolicy.isLocal(url));
                assertFalse(NavigationPolicy.canOpenBrowser(url, true));
                assertFalse(NavigationPolicy.canOpenBrowser(url, false));
                assertTrue(NavigationPolicy.isProxyPath(url.getPath()));
            }
        }
    }

    @Test public void localUiAndHashRoutingReachSdk() {
        for (String path : new String[]{"/", "/index.html", "/#library", "/static/app.js", "/layouts/dense-v1.css"}) {
            assertTrue(NavigationPolicy.isLocal(NavigationPolicy.parse("https://localhost" + path)));
            assertTrue(NavigationPolicy.isLocal(NavigationPolicy.parse("https://localhost:443" + path)));
        }
    }

    @Test public void externalLinksOnlyOpenMainFrameInBrowser() {
        for (String value : new String[]{"https://example.test/book", "http://example.test/book"}) {
            var url = NavigationPolicy.parse(value);
            assertFalse(NavigationPolicy.isLocal(url));
            assertTrue(NavigationPolicy.canOpenBrowser(url, true));
            assertFalse(NavigationPolicy.canOpenBrowser(url, false));
        }
    }

    @Test public void malformedOrUntrustedSchemesStayBlocked() {
        for (String value : new String[]{"https://user:secret@localhost/", "https://localhost:444/",
                "http://localhost/", "javascript:alert(1)", "file:///etc/passwd", "intent://example",
                "data:text/html,attack", "//example.test/book", "https://", "bad url"}) {
            var url = NavigationPolicy.parse(value);
            assertFalse(NavigationPolicy.isLocal(url));
            // Foreign HTTP(S) ports/schemes may open safely outside the WebView.
            if (!value.equals("https://localhost:444/") && !value.equals("http://localhost/")) {
                assertFalse(NavigationPolicy.canOpenBrowser(url, true));
            }
        }
    }
}
