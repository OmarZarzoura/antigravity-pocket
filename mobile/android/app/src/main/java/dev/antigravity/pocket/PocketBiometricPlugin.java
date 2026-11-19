package dev.antigravity.pocket;

import androidx.annotation.NonNull;
import androidx.biometric.BiometricManager;
import androidx.biometric.BiometricPrompt;
import androidx.core.content.ContextCompat;
import androidx.fragment.app.FragmentActivity;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.concurrent.Executor;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Capacitor plugin providing native biometric / device-credential verification
 * for protected Master Control actions.
 */
@CapacitorPlugin(name = "PocketBiometric")
public class PocketBiometricPlugin extends Plugin {

    private static final int ALLOWED_AUTHENTICATORS =
        BiometricManager.Authenticators.BIOMETRIC_WEAK | BiometricManager.Authenticators.DEVICE_CREDENTIAL;

    @PluginMethod
    public void isAvailable(PluginCall call) {
        BiometricManager manager = BiometricManager.from(getContext());
        int canAuth = manager.canAuthenticate(ALLOWED_AUTHENTICATORS);

        JSObject result = new JSObject();
        result.put("available", canAuth == BiometricManager.BIOMETRIC_SUCCESS);
        result.put("code", canAuth);
        call.resolve(result);
    }

    @PluginMethod
    public void authenticate(PluginCall call) {
        if (!(getActivity() instanceof FragmentActivity)) {
            call.reject("Biometric prompt requires a FragmentActivity host");
            return;
        }

        final String rawTitle = call.getString("title");
        final String rawSubtitle = call.getString("subtitle");
        final String title = (rawTitle != null && !rawTitle.trim().isEmpty())
            ? rawTitle
            : "Confirm Master Control Action";
        final String subtitle = (rawSubtitle != null && !rawSubtitle.trim().isEmpty())
            ? rawSubtitle
            : "Verify identity to unlock laptop controls";

        final FragmentActivity activity = (FragmentActivity) getActivity();

        activity.runOnUiThread(() -> {
            try {
                Executor executor = ContextCompat.getMainExecutor(getContext());
                AtomicBoolean settled = new AtomicBoolean(false);

                BiometricPrompt prompt = new BiometricPrompt(
                    activity,
                    executor,
                    new BiometricPrompt.AuthenticationCallback() {
                        @Override
                        public void onAuthenticationError(int errorCode, @NonNull CharSequence errString) {
                            super.onAuthenticationError(errorCode, errString);
                            if (settled.compareAndSet(false, true)) {
                                call.reject(errString.toString(), String.valueOf(errorCode));
                            }
                        }

                        @Override
                        public void onAuthenticationSucceeded(@NonNull BiometricPrompt.AuthenticationResult result) {
                            super.onAuthenticationSucceeded(result);
                            if (settled.compareAndSet(false, true)) {
                                JSObject payload = new JSObject();
                                payload.put("authenticated", true);
                                call.resolve(payload);
                            }
                        }

                        @Override
                        public void onAuthenticationFailed() {
                            // Keep prompt active so the user can retry after a single unrecognized attempt.
                            super.onAuthenticationFailed();
                        }
                    }
                );

                BiometricPrompt.PromptInfo promptInfo = new BiometricPrompt.PromptInfo.Builder()
                    .setTitle(title)
                    .setSubtitle(subtitle)
                    .setAllowedAuthenticators(ALLOWED_AUTHENTICATORS)
                    .build();

                prompt.authenticate(promptInfo);
            } catch (Exception ex) {
                call.reject("Failed to launch biometric prompt: " + ex.getMessage(), ex);
            }
        });
    }
}
