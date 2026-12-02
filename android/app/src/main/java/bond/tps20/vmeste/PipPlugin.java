package bond.tps20.vmeste;

import android.app.Activity;
import android.app.PictureInPictureParams;
import android.os.Build;
import android.util.Rational;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

/**
 * Pip.setAutoEnter({ enabled, aspectRatio? }): while enabled, leaving the app (Home / gesture)
 * switches the activity to Picture-in-Picture. The web client enables it while a video plays.
 */
@CapacitorPlugin(name = "Pip")
public class PipPlugin extends Plugin {

    private static final double MIN_RATIO = 1 / 2.39;
    private static final double MAX_RATIO = 2.39;

    private static volatile boolean enabled = false;
    private static volatile Rational ratio = new Rational(16, 9);

    public static boolean isEnabled() {
        return enabled;
    }

    public static PictureInPictureParams.Builder paramsBuilder() {
        PictureInPictureParams.Builder b = new PictureInPictureParams.Builder().setAspectRatio(ratio);
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
            b.setAutoEnterEnabled(enabled);
        }
        return b;
    }

    private static volatile boolean active = false;

    /** Called by MainActivity on PiP mode changes; stopped=true when the PiP window was closed. */
    public void notifyPip(boolean isActive, boolean stopped) {
        active = isActive;
        JSObject data = new JSObject();
        data.put("active", isActive);
        data.put("stopped", stopped);
        notifyListeners("pipChange", data);
    }

    @PluginMethod
    public void enter(PluginCall call) {
        updateRatio(call);
        Activity activity = getActivity();
        if (activity == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            call.reject("PiP is not supported");
            return;
        }
        activity.runOnUiThread(() -> {
            try {
                boolean ok = activity.enterPictureInPictureMode(paramsBuilder().build());
                JSObject res = new JSObject();
                res.put("active", ok);
                call.resolve(res);
            } catch (RuntimeException e) {
                call.reject("PiP failed: " + e.getMessage());
            }
        });
    }

    @PluginMethod
    public void isActive(PluginCall call) {
        JSObject res = new JSObject();
        res.put("active", active);
        call.resolve(res);
    }

    private void updateRatio(PluginCall call) {
        Double r = call.getDouble("aspectRatio");
        if (r != null && r > 0) {
            double c = Math.max(MIN_RATIO, Math.min(MAX_RATIO, r));
            ratio = new Rational((int) Math.round(c * 10000), 10000);
        }
    }

    @PluginMethod
    public void setAutoEnter(PluginCall call) {
        enabled = Boolean.TRUE.equals(call.getBoolean("enabled", false));
        updateRatio(call);
        Activity activity = getActivity();
        if (activity != null && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            activity.runOnUiThread(() -> {
                try {
                    activity.setPictureInPictureParams(paramsBuilder().build());
                } catch (RuntimeException ignored) {
                    // activity is finishing or PiP is unsupported on this device
                }
            });
        }
        JSObject res = new JSObject();
        res.put("enabled", enabled);
        call.resolve(res);
    }
}
