package io.gitjoe.mediacatalog;

import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.net.Uri;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebView;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeWebViewClient;
import java.io.ByteArrayInputStream;
import java.net.URI;
import java.util.Collections;

final class CatalogWebViewClient extends BridgeWebViewClient {
    private final Bridge catalogBridge;

    CatalogWebViewClient(Bridge bridge) {
        super(bridge);
        catalogBridge = bridge;
    }

    @Override
    public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
        URI url = NavigationPolicy.parse(request.getUrl().toString());
        if (NavigationPolicy.isLocal(url)) {
            // Includes the SDK's path guard and plugin policy; never bypass it.
            return super.shouldOverrideUrlLoading(view, request);
        }
        return blockOrOpenBrowser(request.getUrl(), url, request.isForMainFrame());
    }

    @Override
    @SuppressWarnings("deprecation")
    public boolean shouldOverrideUrlLoading(WebView view, String value) {
        URI url = NavigationPolicy.parse(value);
        if (NavigationPolicy.isLocal(url)) return catalogBridge.launchIntent(Uri.parse(value));
        return blockOrOpenBrowser(Uri.parse(value), url, true);
    }

    private boolean blockOrOpenBrowser(Uri target, URI parsed, boolean mainFrame) {
        if (NavigationPolicy.canOpenBrowser(parsed, mainFrame)) {
            try {
                catalogBridge.getActivity().startActivity(new Intent(Intent.ACTION_VIEW, target)
                    .addCategory(Intent.CATEGORY_BROWSABLE));
            } catch (ActivityNotFoundException ignored) {
                // The local UI remains usable without an installed browser.
            }
        }
        return true;
    }

    @Override
    public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
        // This app uses standard fetch/XHR, never the native HTTP proxy. Block
        // frames AND subresources, including programmatic loadUrl/POST paths
        // that may not invoke shouldOverrideUrlLoading. No remote body is fetched.
        if (NavigationPolicy.isProxyPath(request.getUrl().getPath())) {
            return new WebResourceResponse("text/plain", "UTF-8", 403, "Forbidden",
                Collections.singletonMap("Cache-Control", "no-store"),
                new ByteArrayInputStream(new byte[0]));
        }
        return super.shouldInterceptRequest(view, request);
    }
}
