package io.gitjoe.mediacatalog;

import static org.junit.Assert.*;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import com.getcapacitor.BridgeWebViewClient;
import androidx.test.core.app.ActivityScenario;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.filters.SdkSuppress;
import androidx.test.platform.app.InstrumentationRegistry;
import java.util.Collections;
import java.util.Map;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;
import org.junit.Test;
import org.junit.runner.RunWith;

/** Runs the installed SDK and app WebView boundary on an Android runtime. */
@RunWith(AndroidJUnit4.class)
@SdkSuppress(minSdkVersion = 26) // WebView.getWebViewClient() verifies the installed client.
public class CatalogWebViewClientTest {
    private CatalogWebViewClient installedClient(MainActivity activity) {
        var client = activity.getBridge().getWebView().getWebViewClient();
        assertTrue("MainActivity must install the app navigation boundary", client instanceof CatalogWebViewClient);
        assertSame(activity.getBridge().getWebViewClient(), client);
        return (CatalogWebViewClient) client;
    }

    private String evaluate(ActivityScenario<MainActivity> scenario, String script) throws InterruptedException {
        var result = new AtomicReference<String>();
        var done = new CountDownLatch(1);
        scenario.onActivity(activity -> activity.getBridge().getWebView().evaluateJavascript(script, value -> {
            result.set(value);
            done.countDown();
        }));
        assertTrue("JavaScript callback timed out", done.await(10, TimeUnit.SECONDS));
        return result.get();
    }

    private void awaitJavascript(ActivityScenario<MainActivity> scenario, String condition) throws InterruptedException {
        long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(10);
        do {
            if ("true".equals(evaluate(scenario, condition))) return;
            Thread.sleep(50);
        } while (System.nanoTime() < deadline);
        fail("JavaScript condition timed out: " + condition + "; URL: " + evaluate(scenario, "location.href")
            + "; proxy checks: " + evaluate(scenario, "JSON.stringify(window.__catalogProxyChecks)"));
    }

    private void awaitLocalUi(ActivityScenario<MainActivity> scenario) throws InterruptedException {
        scenario.onActivity(this::installedClient);
        awaitJavascript(scenario, "location.origin === 'https://localhost' && document.readyState === 'complete'"
            + " && typeof window.mediaCatalogHandleBack === 'function' && typeof window.catalogClient === 'object'");
    }

    private WebResourceRequest request(String value, boolean main, String method) {
        return new WebResourceRequest() {
            public Uri getUrl() { return Uri.parse(value); }
            public boolean isForMainFrame() { return main; }
            public boolean isRedirect() { return false; }
            public boolean hasGesture() { return true; }
            public String getMethod() { return method; }
            public Map<String, String> getRequestHeaders() { return Collections.emptyMap(); }
        };
    }

    @Test public void proxyBlockedForMainFrameIframeAndSubresource() {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            scenario.onActivity(activity -> {
                var bridge = activity.getBridge();
                var client = installedClient(activity);
                for (String path : new String[]{"/_capacitor_http_interceptor_", "/%5Fcapacitor_http_interceptor_",
                        "/_capacitor_http_interceptor_/suffix", "/_capacitor_https_interceptor_"}) {
                    String url = "https://localhost" + path + "?u=https%3A%2F%2Fexample.test%2Fattack";
                    assertTrue(bridge.launchIntent(Uri.parse(url)) || path.contains("https_interceptor"));
                    assertTrue(client.shouldOverrideUrlLoading(bridge.getWebView(), url));
                    for (boolean main : new boolean[]{true, false}) {
                        for (String method : new String[]{"GET", "POST"}) {
                            var req = request(url, main, method);
                            assertTrue(client.shouldOverrideUrlLoading(bridge.getWebView(), req));
                            var response = client.shouldInterceptRequest(bridge.getWebView(), req);
                            assertNotNull(response);
                            assertEquals(403, response.getStatusCode());
                            assertEquals("no-store", response.getResponseHeaders().get("Cache-Control"));
                        }
                    }
                }
                var local = request("https://localhost/index.html#library", true, "GET");
                assertFalse(client.shouldOverrideUrlLoading(bridge.getWebView(), local));
                assertNotNull(client.shouldInterceptRequest(bridge.getWebView(), local));
            });
        }
    }

    @Test public void externalMainFrameUsesBrowserIntentAndIframeStaysBlocked() {
        var instrumentation = InstrumentationRegistry.getInstrumentation();
        var filter = new IntentFilter(Intent.ACTION_VIEW);
        filter.addDataScheme("https");
        filter.addDataScheme("http");
        filter.addCategory(Intent.CATEGORY_BROWSABLE);
        var monitor = instrumentation.addMonitor(filter, null, true);
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            scenario.onActivity(activity -> {
                var bridge = activity.getBridge();
                var client = installedClient(activity);
                assertTrue(client.shouldOverrideUrlLoading(bridge.getWebView(),
                    request("https://example.test/book", false, "GET")));
                assertEquals(0, monitor.getHits());
                assertTrue(client.shouldOverrideUrlLoading(bridge.getWebView(),
                    request("https://example.test/book", true, "GET")));
            });
            assertTrue(instrumentation.checkMonitorHit(monitor, 1));
        } finally {
            instrumentation.removeMonitor(monitor);
        }
    }

    @Test public void realWebViewXhrAndIframePostReturnEmpty403() throws InterruptedException {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            awaitLocalUi(scenario);
            evaluate(scenario,
                "(function() {"
                + " const checks = window.__catalogProxyChecks = { get: null, post: null, iframe: null };"
                + " const proxy = '/_capacitor_http_interceptor_?u=https%3A%2F%2Fexample.com';"
                + " function request(key, method, path) {"
                + "   const xhr = new XMLHttpRequest(); xhr.open(method, path); xhr.timeout = 5000;"
                + "   xhr.onload = () => { checks[key] = { status: xhr.status, body: xhr.responseText }; };"
                + "   xhr.onerror = () => { checks[key] = { error: 'network' }; };"
                + "   xhr.ontimeout = () => { checks[key] = { error: 'timeout' }; };"
                + "   xhr.send(method === 'POST' ? 'test' : null);"
                + " }"
                + " request('get', 'GET', proxy);"
                + " request('post', 'POST', '/%5Fcapacitor_http_interceptor_?u=https%3A%2F%2Fexample.com');"
                + " const frame = document.createElement('iframe'); frame.name = 'catalog-proxy-test';"
                + " frame.onload = function() {"
                + "   frame.onload = function() {"
                + "     try { checks.iframe = { url: frame.contentWindow.location.href, body: frame.contentDocument.body.textContent }; }"
                + "     catch (error) { checks.iframe = { error: error.name }; }"
                + "   };"
                + "   const form = document.createElement('form'); form.method = 'POST'; form.action = proxy; form.target = frame.name;"
                + "   document.body.appendChild(form); form.submit();"
                + " };"
                + " document.body.appendChild(frame);"
                + " return true;"
                + "})()");
            awaitJavascript(scenario, "Boolean(window.__catalogProxyChecks?.get && window.__catalogProxyChecks?.post"
                + " && window.__catalogProxyChecks?.iframe)");
            String checks = evaluate(scenario, "JSON.stringify(window.__catalogProxyChecks)");
            assertEquals(checks, "true", evaluate(scenario,
                "window.__catalogProxyChecks.get.status === 403 && window.__catalogProxyChecks.get.body === ''"
                + " && window.__catalogProxyChecks.post.status === 403 && window.__catalogProxyChecks.post.body === ''"
                + " && ((window.__catalogProxyChecks.iframe.url?.startsWith('https://localhost/_capacitor_http_interceptor_')"
                + " && window.__catalogProxyChecks.iframe.body === '') || window.__catalogProxyChecks.iframe.error === 'SecurityError')"));
            assertEquals("Local catalog remains loaded", "true", evaluate(scenario,
                "location.origin === 'https://localhost' && typeof window.mediaCatalogHandleBack === 'function'"));
        }
    }

    @Test public void programmaticMainFrameLoadCannotFetchRemoteProxyBody() throws InterruptedException {
        try (ActivityScenario<MainActivity> scenario = ActivityScenario.launch(MainActivity.class)) {
            awaitLocalUi(scenario);
            String target = "https://localhost/_capacitor_http_interceptor_?u=https%3A%2F%2Fexample.com";
            CountDownLatch received = new CountDownLatch(1), finished = new CountDownLatch(1);
            AtomicInteger status = new AtomicInteger();
            AtomicBoolean emptyBody = new AtomicBoolean(), mainFrame = new AtomicBoolean();
            AtomicReference<String> errorUrl = new AtomicReference<>(), finishedUrl = new AtomicReference<>();
            scenario.onActivity(activity -> {
                var bridge = activity.getBridge();
                CatalogWebViewClient production = installedClient(activity);
                // Chromium isolates intercepted main-frame error pages. Observe
                // real runtime callbacks because JavaScript may not run there.
                // Every navigation/interception decision remains the actual
                // installed production client's decision.
                bridge.setWebViewClient(new BridgeWebViewClient(bridge) {
                    @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                        return production.shouldOverrideUrlLoading(view, request);
                    }
                    @Override @SuppressWarnings("deprecation")
                    public boolean shouldOverrideUrlLoading(WebView view, String url) {
                        return production.shouldOverrideUrlLoading(view, url);
                    }
                    @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
                        WebResourceResponse response = production.shouldInterceptRequest(view, request);
                        if (request.isForMainFrame() && target.equals(request.getUrl().toString()) && response != null) {
                            try { emptyBody.set(response.getData() != null && response.getData().read() == -1); }
                            catch (java.io.IOException ignored) { emptyBody.set(false); }
                        }
                        return response;
                    }
                    @Override public void onReceivedHttpError(WebView view, WebResourceRequest request, WebResourceResponse response) {
                        if (target.equals(request.getUrl().toString())) {
                            status.set(response.getStatusCode());
                            mainFrame.set(request.isForMainFrame());
                            errorUrl.set(request.getUrl().toString());
                            received.countDown();
                        }
                        super.onReceivedHttpError(view, request, response);
                    }
                    @Override public void onPageFinished(WebView view, String url) {
                        if (target.equals(url) || "chrome-error://chromewebdata/".equals(url)) {
                            finishedUrl.set(url);
                            finished.countDown();
                        }
                        super.onPageFinished(view, url);
                    }
                });
                bridge.getWebView().loadUrl(target);
            });
            long deadline = System.nanoTime() + TimeUnit.SECONDS.toNanos(15);
            assertTrue("Real WebView must receive the blocked main-frame response", received.await(15, TimeUnit.SECONDS));
            assertTrue("Blocked local navigation must finish", finished.await(Math.max(1, deadline - System.nanoTime()), TimeUnit.NANOSECONDS));
            assertEquals(target, errorUrl.get());
            assertTrue("The 403 must belong to the programmatic main-frame request", mainFrame.get());
            assertEquals(403, status.get());
            assertTrue("Production interception must return no remote body", emptyBody.get());
            assertTrue(target.equals(finishedUrl.get()) || "chrome-error://chromewebdata/".equals(finishedUrl.get()));
        }
    }
}
