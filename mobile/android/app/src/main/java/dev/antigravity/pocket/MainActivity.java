package dev.antigravity.pocket;

import android.content.Intent;
import android.os.Bundle;
import android.webkit.WebView;

import com.getcapacitor.BridgeActivity;

import org.json.JSONObject;

public class MainActivity extends BridgeActivity {

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        registerPlugin(PocketBiometricPlugin.class);
        registerPlugin(PocketNativePlugin.class);
        super.onCreate(savedInstanceState);
        handleLaunchIntent(getIntent());
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleLaunchIntent(intent);
    }

    private void handleLaunchIntent(Intent intent) {
        if (intent == null) {
            return;
        }

        String tab = intent.getStringExtra("pocket_tab");
        if (tab == null || tab.trim().isEmpty()) {
            return;
        }
        tab = tab.trim();

        String rawSubTab = intent.getStringExtra("pocket_subtab");
        String subTab = rawSubTab != null ? rawSubTab.trim() : "";

        intent.removeExtra("pocket_tab");
        intent.removeExtra("pocket_subtab");

        final long ts = System.currentTimeMillis();
        final String js = "(function(){"
            + "if(window.__POCKET_LAUNCH_TARGET__&&window.__POCKET_LAUNCH_TARGET__.ts===" + ts + ")return;"
            + "var t={tab:" + JSONObject.quote(tab) + ",subTab:" + JSONObject.quote(subTab) + ",ts:" + ts + "};"
            + "window.__POCKET_LAUNCH_TARGET__=t;"
            + "window.dispatchEvent(new CustomEvent('pocketLaunchTarget',{detail:t}));"
            + "})();";

        dispatchLaunchJs(js, 150L);
        dispatchLaunchJs(js, 600L);
        dispatchLaunchJs(js, 1600L);
    }

    private void dispatchLaunchJs(final String js, long delayMs) {
        if (getBridge() == null) {
            return;
        }
        final WebView webView = getBridge().getWebView();
        if (webView == null) {
            return;
        }
        webView.postDelayed(() -> {
            WebView activeWebView = getBridge() != null ? getBridge().getWebView() : null;
            if (activeWebView != null) {
                activeWebView.evaluateJavascript(js, null);
            }
        }, delayMs);
    }
}
