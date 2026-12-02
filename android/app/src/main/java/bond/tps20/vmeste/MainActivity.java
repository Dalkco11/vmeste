package bond.tps20.vmeste;

import android.app.PictureInPictureParams;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.res.Configuration;
import android.net.Uri;
import androidx.lifecycle.Lifecycle;
import com.getcapacitor.PluginHandle;
import android.os.Build;
import android.os.Bundle;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowManager;
import android.webkit.WebChromeClient;
import android.widget.FrameLayout;
import androidx.activity.OnBackPressedCallback;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsControllerCompat;
import com.getcapacitor.Bridge;
import com.getcapacitor.BridgeActivity;
import com.getcapacitor.BridgeWebChromeClient;

public class MainActivity extends BridgeActivity {

    private View customView;
    private WebChromeClient.CustomViewCallback customViewCallback;
    private OnBackPressedCallback exitFullscreenOnBack;
    private boolean wasPip = false;

    /**
     * «Поделиться» из YouTube и других приложений приходит как ACTION_SEND с текстом,
     * где есть ссылка. Превращаем его в vmeste://share?url=…, чтобы @capacitor/app отдал
     * его странице как обычный deep link (getLaunchUrl при запуске, appUrlOpen когда открыто).
     */
    private static Intent shareToDeepLink(Intent intent) {
        if (intent == null || !Intent.ACTION_SEND.equals(intent.getAction())) return intent;
        String text = intent.getStringExtra(Intent.EXTRA_TEXT);
        if (text == null) return intent;
        java.util.regex.Matcher m = java.util.regex.Pattern.compile("https?://\\S+").matcher(text);
        if (!m.find()) return intent;
        return new Intent(Intent.ACTION_VIEW, Uri.parse("vmeste://share?url=" + Uri.encode(m.group())));
    }

    @Override
    protected void onNewIntent(Intent intent) {
        Intent converted = shareToDeepLink(intent);
        setIntent(converted);
        super.onNewIntent(converted);
    }

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(PipPlugin.class);
        setIntent(shareToDeepLink(getIntent()));
        super.onCreate(savedInstanceState);
        exitFullscreenOnBack = new OnBackPressedCallback(false) {
            @Override
            public void handleOnBackPressed() {
                hideCustomView();
            }
        };
        getOnBackPressedDispatcher().addCallback(this, exitFullscreenOnBack);
    }

    /**
     * Capacitor's BridgeWebChromeClient.onShowCustomView immediately cancels the custom view, so the
     * HTML5 video fullscreen button does nothing. Replace the client with one that really shows it.
     */
    @Override
    protected void load() {
        super.load();
        Bridge bridge = getBridge();
        if (bridge == null) return;
        // Any download (e.g. location.href = '/dl/android/x.apk') goes to the system.
        bridge.getWebView().setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK));
            } catch (ActivityNotFoundException | SecurityException ignored) {
                // no handler for this URL
            }
        });
        bridge.getWebView().setWebChromeClient(new BridgeWebChromeClient(bridge) {
            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                showCustomView(view, callback);
            }

            @Override
            public void onHideCustomView() {
                hideCustomView();
            }
        });
    }

    private void showCustomView(View view, WebChromeClient.CustomViewCallback callback) {
        if (customView != null) {
            callback.onCustomViewHidden();
            return;
        }
        customView = view;
        customViewCallback = callback;
        ((ViewGroup) getWindow().getDecorView()).addView(
            view,
            new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT)
        );
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        setSystemBarsHidden(true);
        if (exitFullscreenOnBack != null) exitFullscreenOnBack.setEnabled(true);
    }

    private void hideCustomView() {
        if (customView == null) return;
        ((ViewGroup) getWindow().getDecorView()).removeView(customView);
        customView = null;
        getWindow().clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        setSystemBarsHidden(false);
        if (exitFullscreenOnBack != null) exitFullscreenOnBack.setEnabled(false);
        if (customViewCallback != null) {
            customViewCallback.onCustomViewHidden();
            customViewCallback = null;
        }
    }

    private void setSystemBarsHidden(boolean hidden) {
        WindowInsetsControllerCompat c = WindowCompat.getInsetsController(getWindow(), getWindow().getDecorView());
        if (hidden) {
            c.setSystemBarsBehavior(WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE);
            c.hide(androidx.core.view.WindowInsetsCompat.Type.systemBars());
        } else {
            c.show(androidx.core.view.WindowInsetsCompat.Type.systemBars());
        }
    }

    @Override
    public void onUserLeaveHint() {
        super.onUserLeaveHint();
        // API 31+: setAutoEnterEnabled does it; entering manually as well would duplicate the transition.
        if (PipPlugin.isEnabled() && Build.VERSION.SDK_INT < Build.VERSION_CODES.S && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !isInPictureInPictureMode()) {
            try {
                PictureInPictureParams params = PipPlugin.paramsBuilder().build();
                enterPictureInPictureMode(params);
            } catch (RuntimeException ignored) {
                // PiP unavailable (disabled by user or unsupported)
            }
        }
    }

    @Override
    public void onPictureInPictureModeChanged(boolean isInPip, Configuration newConfig) {
        super.onPictureInPictureModeChanged(isInPip, newConfig);
        PipPlugin plugin = pipPlugin();
        if (isInPip) {
            wasPip = true;
            keepWebViewRunningInPip();
            if (plugin != null) plugin.notifyPip(true, false);
        } else {
            // Closed window: the activity is (or is about to be) stopped, not resumed.
            boolean stopped = !getLifecycle().getCurrentState().isAtLeast(Lifecycle.State.STARTED);
            if (stopped) wasPip = false;
            if (plugin != null) plugin.notifyPip(false, stopped);
        }
    }

    @Override
    public void onResume() {
        super.onResume();
        wasPip = false;
    }

    private PipPlugin pipPlugin() {
        if (getBridge() == null) return null;
        PluginHandle h = getBridge().getPlugin("Pip");
        return h == null ? null : (PipPlugin) h.getInstance();
    }

    @Override
    public void onPause() {
        super.onPause();
        keepWebViewRunningInPip();
    }

    @Override
    public void onStop() {
        super.onStop();
        if (wasPip && !isInPictureInPictureMode()) {
            // PiP window closed with the X: tell JS to pause (nothing to do natively).
            wasPip = false;
            PipPlugin plugin = pipPlugin();
            if (plugin != null) plugin.notifyPip(false, true);
        }
        keepWebViewRunningInPip();
    }

    /** The activity is paused/stopped while in PiP; keep the WebView (and the video) running. */
    private void keepWebViewRunningInPip() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && isInPictureInPictureMode() && getBridge() != null) {
            getBridge().getWebView().onResume();
            getBridge().getWebView().resumeTimers();
        }
    }
}
