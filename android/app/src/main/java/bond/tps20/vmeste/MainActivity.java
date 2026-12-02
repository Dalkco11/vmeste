package bond.tps20.vmeste;

import android.app.PictureInPictureParams;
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

    @Override
    public void onCreate(Bundle savedInstanceState) {
        registerPlugin(PipPlugin.class);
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
        if (PipPlugin.isEnabled() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !isInPictureInPictureMode()) {
            try {
                PictureInPictureParams params = PipPlugin.paramsBuilder().build();
                enterPictureInPictureMode(params);
            } catch (RuntimeException ignored) {
                // PiP unavailable (disabled by user or unsupported)
            }
        }
    }

    @Override
    public void onPause() {
        super.onPause();
        keepWebViewRunningInPip();
    }

    @Override
    public void onStop() {
        super.onStop();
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
