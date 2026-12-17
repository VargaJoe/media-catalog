package io.gitjoe.mediacatalog;

import com.getcapacitor.BridgeActivity;
import android.os.Bundle;
import android.webkit.WebSettings;
import androidx.activity.OnBackPressedCallback;

public class MainActivity extends BridgeActivity {
    @Override
    public void onResume() {
        super.onResume();
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().evaluateJavascript(
                "window.dispatchEvent(new Event('media-catalog-resume'))", null);
        }
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(PhotoInputPlugin.class);
        registerPlugin(RememberedLoginPlugin.class);
        registerPlugin(CatalogRuntimePlugin.class);
        super.onCreate(savedInstanceState);
        getBridge().getWebView().getSettings().setCacheMode(WebSettings.LOAD_NO_CACHE);
        // Route target=_blank through the same navigation policy; no extra WebView.
        getBridge().getWebView().getSettings().setSupportMultipleWindows(false);
        getBridge().getWebView().clearCache(true);
        getBridge().setWebViewClient(new CatalogWebViewClient(getBridge()));
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                getBridge().getWebView().evaluateJavascript(
                    "window.mediaCatalogHandleBack ? window.mediaCatalogHandleBack() : false",
                    handled -> {
                        if ("true".equals(handled)) return;
                        if (getBridge().getWebView().canGoBack()) {
                            getBridge().getWebView().goBack();
                        } else {
                            setEnabled(false);
                            getOnBackPressedDispatcher().onBackPressed();
                            setEnabled(true);
                        }
                    });
            }
        });
    }
}
