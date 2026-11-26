package dev.antigravity.pocket;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.speech.RecognizerIntent;

import androidx.activity.result.ActivityResult;
import androidx.core.app.NotificationCompat;
import androidx.core.app.NotificationManagerCompat;
import androidx.core.content.ContextCompat;
import androidx.core.content.FileProvider;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/**
 * Capacitor plugin providing native Android actions for Antigravity Pocket:
 * external browser launch, APK download & install, file download/share,
 * Android speech recognition, and local alerts.
 */
@CapacitorPlugin(name = "PocketNative")
public class PocketNativePlugin extends Plugin {

    private static final String CHANNEL_ID = "pocket_alerts";
    private static final String CHANNEL_NAME = "Antigravity Pocket Alerts";
    private static final String APK_MIME_TYPE = "application/vnd.android.package-archive";
    private static final int CONNECT_TIMEOUT_MS = 15000;
    private static final int READ_TIMEOUT_MS = 60000;
    private static final int IO_BUFFER_SIZE = 8192;

    private final ExecutorService executor = Executors.newCachedThreadPool();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());

    private static final class DownloadResult {
        final File file;
        final long bytes;

        DownloadResult(File file, long bytes) {
            this.file = file;
            this.bytes = bytes;
        }
    }

    @PluginMethod
    public void openExternalUrl(PluginCall call) {
        final String url = normalizeHttpUrl(call.getString("url"));
        if (url == null) {
            call.reject("A valid http:// or https:// url is required");
            return;
        }

        runOnMainThread(() -> {
            Context launchCtx = getLaunchContext();
            if (launchCtx == null) {
                call.reject("Android context is unavailable");
                return;
            }
            try {
                Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(url));
                intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                launchCtx.startActivity(intent);
                JSObject result = new JSObject();
                result.put("ok", true);
                call.resolve(result);
            } catch (ActivityNotFoundException ex) {
                call.reject("No application available to open URL", ex);
            } catch (Exception ex) {
                call.reject("Failed to open external URL: " + ex.getMessage(), ex);
            }
        });
    }

    @PluginMethod
    public void downloadAndInstallApk(PluginCall call) {
        final String url = normalizeHttpUrl(call.getString("url"));
        if (url == null) {
            call.reject("A valid http:// or https:// url is required");
            return;
        }

        final String token = call.getString("token");
        final String safeName = sanitizeFilename(
            call.getString("filename"),
            "antigravity-pocket-debug.apk",
            true
        );

        final Context ctx = getContext();
        if (ctx == null) {
            call.reject("Android context is unavailable");
            return;
        }
        if (executor.isShutdown()) {
            call.reject("Plugin executor is shutting down");
            return;
        }

        executor.execute(() -> {
            try {
                DownloadResult downloaded = downloadToCache(ctx, url, token, safeName);
                Uri apkUri = FileProvider.getUriForFile(
                    ctx,
                    ctx.getPackageName() + ".fileprovider",
                    downloaded.file
                );

                runOnMainThread(() -> {
                    try {
                        Intent installIntent = new Intent(Intent.ACTION_VIEW);
                        installIntent.setDataAndType(apkUri, APK_MIME_TYPE);
                        installIntent.addFlags(
                            Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK
                        );
                        ctx.startActivity(installIntent);

                        JSObject result = new JSObject();
                        result.put("ok", true);
                        result.put("installed", true);
                        result.put("path", downloaded.file.getAbsolutePath());
                        result.put("bytes", downloaded.bytes);
                        call.resolve(result);
                    } catch (ActivityNotFoundException ex) {
                        call.reject("No package installer activity found", ex);
                    } catch (Exception ex) {
                        call.reject("Failed to launch APK installer: " + ex.getMessage(), ex);
                    }
                });
            } catch (Exception ex) {
                call.reject("APK download failed: " + ex.getMessage(), ex);
            }
        });
    }

    @PluginMethod
    public void downloadFile(PluginCall call) {
        final String url = normalizeHttpUrl(call.getString("url"));
        if (url == null) {
            call.reject("A valid http:// or https:// url is required");
            return;
        }

        final String token = call.getString("token");
        final String safeName = sanitizeFilename(call.getString("filename"), "download.bin", false);
        final String rawMime = call.getString("mimeType");
        final String mimeType = (rawMime != null && !rawMime.trim().isEmpty())
            ? rawMime.trim()
            : "application/octet-stream";
        final Boolean shareOpt = call.getBoolean("share", true);
        final boolean share = shareOpt != null ? shareOpt : true;

        final Context ctx = getContext();
        if (ctx == null) {
            call.reject("Android context is unavailable");
            return;
        }
        if (executor.isShutdown()) {
            call.reject("Plugin executor is shutting down");
            return;
        }

        executor.execute(() -> {
            try {
                DownloadResult downloaded = downloadToCache(ctx, url, token, safeName);
                final boolean savedToDownloads = copyToPublicDownloadsIfSupported(
                    ctx,
                    downloaded.file,
                    safeName,
                    mimeType
                );

                if (!share) {
                    JSObject result = new JSObject();
                    result.put("ok", true);
                    result.put("filename", safeName);
                    result.put("savedToDownloads", savedToDownloads);
                    result.put("shared", false);
                    result.put("bytes", downloaded.bytes);
                    call.resolve(result);
                    return;
                }

                final Uri fileUri = FileProvider.getUriForFile(
                    ctx,
                    ctx.getPackageName() + ".fileprovider",
                    downloaded.file
                );

                runOnMainThread(() -> {
                    boolean didShare = false;
                    Context launchCtx = getLaunchContext();
                    if (launchCtx != null) {
                        try {
                            Intent sendIntent = new Intent(Intent.ACTION_SEND);
                            sendIntent.setType(mimeType);
                            sendIntent.putExtra(Intent.EXTRA_STREAM, fileUri);
                            sendIntent.putExtra(Intent.EXTRA_SUBJECT, safeName);
                            sendIntent.setClipData(ClipData.newRawUri("", fileUri));
                            sendIntent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);

                            Intent chooser = Intent.createChooser(sendIntent, safeName);
                            chooser.addFlags(
                                Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION
                            );
                            launchCtx.startActivity(chooser);
                            didShare = true;
                        } catch (ActivityNotFoundException ignored) {
                            didShare = false;
                        }
                    }

                    JSObject result = new JSObject();
                    result.put("ok", true);
                    result.put("filename", safeName);
                    result.put("savedToDownloads", savedToDownloads);
                    result.put("shared", didShare);
                    result.put("bytes", downloaded.bytes);
                    call.resolve(result);
                });
            } catch (Exception ex) {
                call.reject("File download failed: " + ex.getMessage(), ex);
            }
        });
    }

    @PluginMethod
    public void startVoiceInput(PluginCall call) {
        final String rawPrompt = call.getString("prompt");
        final String prompt = (rawPrompt != null && !rawPrompt.trim().isEmpty())
            ? rawPrompt.trim()
            : "Speak your prompt for Antigravity";

        final String rawLang = call.getString("language");
        final String language = (rawLang != null && !rawLang.trim().isEmpty())
            ? rawLang.trim()
            : "en-US";

        final Intent intent = new Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM);
        intent.putExtra(RecognizerIntent.EXTRA_LANGUAGE, language);
        intent.putExtra(RecognizerIntent.EXTRA_PROMPT, prompt);

        runOnMainThread(() -> {
            try {
                startActivityForResult(call, intent, "handleVoiceResult");
            } catch (ActivityNotFoundException ex) {
                JSObject result = new JSObject();
                result.put("ok", false);
                result.put("unsupported", true);
                call.resolve(result);
            } catch (Exception ex) {
                call.reject("Failed to start voice input: " + ex.getMessage(), ex);
            }
        });
    }

    @ActivityCallback
    private void handleVoiceResult(PluginCall call, ActivityResult result) {
        if (call == null) {
            return;
        }

        if (result != null && result.getResultCode() == Activity.RESULT_OK && result.getData() != null) {
            ArrayList<String> matches = result.getData().getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS);
            if (matches != null) {
                for (String candidate : matches) {
                    if (candidate != null && !candidate.trim().isEmpty()) {
                        JSObject payload = new JSObject();
                        payload.put("ok", true);
                        payload.put("text", candidate.trim());
                        call.resolve(payload);
                        return;
                    }
                }
            }
        }

        JSObject canceled = new JSObject();
        canceled.put("ok", false);
        canceled.put("canceled", true);
        call.resolve(canceled);
    }

    @PluginMethod
    public void showNotification(PluginCall call) {
        final Context ctx = getContext();
        if (ctx == null) {
            call.reject("Android context is unavailable");
            return;
        }

        final String rawTitle = call.getString("title");
        final String title = (rawTitle != null && !rawTitle.trim().isEmpty())
            ? rawTitle.trim()
            : "Antigravity Pocket";
        final String rawBody = call.getString("body");
        final String body = rawBody != null ? rawBody : "";
        final Integer idArg = call.getInt("id");
        final int notifId = idArg != null ? idArg : (int) (System.currentTimeMillis() & 0x7fffffff);
        final String rawTab = call.getString("tab");
        final String tab = rawTab != null ? rawTab.trim() : "";

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager manager = ctx.getSystemService(NotificationManager.class);
            if (manager != null && manager.getNotificationChannel(CHANNEL_ID) == null) {
                NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    CHANNEL_NAME,
                    NotificationManager.IMPORTANCE_HIGH
                );
                channel.setDescription("Alerts from Antigravity Pocket");
                manager.createNotificationChannel(channel);
            }
        }

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(ctx, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED) {
                JSObject result = new JSObject();
                result.put("ok", false);
                result.put("permissionRequired", true);
                call.resolve(result);
                return;
            }
        }

        Intent launchIntent = new Intent(ctx, MainActivity.class);
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        if (!tab.isEmpty()) {
            launchIntent.putExtra("pocket_tab", tab);
        }

        PendingIntent contentIntent = PendingIntent.getActivity(
            ctx,
            notifId,
            launchIntent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );

        NotificationCompat.Builder builder = new NotificationCompat.Builder(ctx, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.stat_notify_more)
            .setContentTitle(title)
            .setContentText(body)
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setAutoCancel(true)
            .setContentIntent(contentIntent);

        if (!body.isEmpty()) {
            builder.setStyle(new NotificationCompat.BigTextStyle().bigText(body));
        }

        try {
            NotificationManagerCompat.from(ctx).notify(notifId, builder.build());
            JSObject result = new JSObject();
            result.put("ok", true);
            call.resolve(result);
        } catch (SecurityException ex) {
            JSObject result = new JSObject();
            result.put("ok", false);
            result.put("permissionRequired", true);
            call.resolve(result);
        }
    }

    @Override
    protected void handleOnDestroy() {
        executor.shutdownNow();
        super.handleOnDestroy();
    }

    private Context getLaunchContext() {
        Activity activity = getActivity();
        return activity != null ? activity : getContext();
    }

    private void runOnMainThread(Runnable task) {
        if (Looper.myLooper() == Looper.getMainLooper()) {
            task.run();
        } else {
            mainHandler.post(task);
        }
    }

    private static String normalizeHttpUrl(String rawUrl) {
        if (rawUrl == null) {
            return null;
        }
        String trimmed = rawUrl.trim();
        if (trimmed.isEmpty()) {
            return null;
        }
        String lower = trimmed.toLowerCase(Locale.ROOT);
        if (lower.startsWith("https://")) {
            return "https://" + trimmed.substring(8);
        }
        if (lower.startsWith("http://")) {
            return "http://" + trimmed.substring(7);
        }
        return null;
    }

    private static String sanitizeFilename(String raw, String fallback, boolean ensureApkExt) {
        String candidate = raw != null ? raw.replace('\\', '/') : "";
        int lastSlash = candidate.lastIndexOf('/');
        if (lastSlash >= 0) {
            candidate = candidate.substring(lastSlash + 1);
        }
        candidate = candidate
            .replace("..", "")
            .replaceAll("[\\r\\n\\t\\0]", "")
            .replaceAll("[:*?\"<>|]", "_")
            .trim();

        if (candidate.isEmpty() || ".".equals(candidate)) {
            candidate = fallback;
        }
        if (ensureApkExt && !candidate.toLowerCase(Locale.ROOT).endsWith(".apk")) {
            candidate = candidate + ".apk";
        }
        return candidate;
    }

    private static DownloadResult downloadToCache(
        Context ctx,
        String urlStr,
        String token,
        String safeName
    ) throws IOException {
        File downloadsDir = new File(ctx.getCacheDir(), "downloads");
        if (!downloadsDir.exists() && !downloadsDir.mkdirs() && !downloadsDir.isDirectory()) {
            throw new IOException("Unable to create cache downloads directory");
        }
        File outFile = new File(downloadsDir, safeName);
        File tempFile = new File(downloadsDir, safeName + ".part");

        HttpURLConnection conn = null;
        try {
            URL url = new URL(urlStr);
            conn = (HttpURLConnection) url.openConnection();
            conn.setRequestMethod("GET");
            conn.setConnectTimeout(CONNECT_TIMEOUT_MS);
            conn.setReadTimeout(READ_TIMEOUT_MS);
            conn.setInstanceFollowRedirects(true);
            if (token != null) {
                String cleanToken = token.replaceAll("[\\r\\n]", "").trim();
                if (!cleanToken.isEmpty()) {
                    conn.setRequestProperty("Authorization", "Bearer " + cleanToken);
                }
            }

            int status = conn.getResponseCode();
            if (status < 200 || status >= 300) {
                String snippet = readErrorSnippet(conn.getErrorStream(), 512);
                throw new IOException("HTTP " + status + (snippet.isEmpty() ? "" : ": " + snippet));
            }

            long totalBytes = 0;
            try (
                InputStream in = new BufferedInputStream(conn.getInputStream());
                FileOutputStream out = new FileOutputStream(tempFile, false)
            ) {
                byte[] buffer = new byte[IO_BUFFER_SIZE];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    out.write(buffer, 0, read);
                    totalBytes += read;
                }
                out.flush();
            }

            if (outFile.exists() && !outFile.delete()) {
                throw new IOException("Unable to replace existing cached file");
            }
            if (!tempFile.renameTo(outFile)) {
                copyFile(tempFile, outFile);
                //noinspection ResultOfMethodCallIgnored
                tempFile.delete();
            }

            return new DownloadResult(outFile, totalBytes);
        } catch (IOException ex) {
            if (tempFile.exists()) {
                //noinspection ResultOfMethodCallIgnored
                tempFile.delete();
            }
            throw ex;
        } finally {
            if (conn != null) {
                conn.disconnect();
            }
        }
    }

    private static boolean copyToPublicDownloadsIfSupported(
        Context ctx,
        File sourceFile,
        String safeName,
        String mimeType
    ) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
            return false;
        }
        ContentResolver resolver = ctx.getContentResolver();
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
        values.put(MediaStore.Downloads.MIME_TYPE, mimeType);
        values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
        values.put(MediaStore.Downloads.IS_PENDING, 1);

        Uri itemUri = null;
        try {
            itemUri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
            if (itemUri == null) {
                return false;
            }
            try (
                InputStream in = new FileInputStream(sourceFile);
                OutputStream out = resolver.openOutputStream(itemUri)
            ) {
                if (out == null) {
                    throw new IOException("MediaStore output stream unavailable");
                }
                byte[] buffer = new byte[IO_BUFFER_SIZE];
                int read;
                while ((read = in.read(buffer)) != -1) {
                    out.write(buffer, 0, read);
                }
                out.flush();
            }
            ContentValues done = new ContentValues();
            done.put(MediaStore.Downloads.IS_PENDING, 0);
            resolver.update(itemUri, done, null, null);
            return true;
        } catch (Exception ex) {
            if (itemUri != null) {
                try {
                    resolver.delete(itemUri, null, null);
                } catch (Exception ignored) {
                    // Best-effort cleanup of pending row
                }
            }
            return false;
        }
    }

    private static void copyFile(File src, File dst) throws IOException {
        try (InputStream in = new FileInputStream(src); OutputStream out = new FileOutputStream(dst, false)) {
            byte[] buffer = new byte[IO_BUFFER_SIZE];
            int read;
            while ((read = in.read(buffer)) != -1) {
                out.write(buffer, 0, read);
            }
            out.flush();
        }
    }

    private static String readErrorSnippet(InputStream stream, int maxBytes) {
        if (stream == null) {
            return "";
        }
        try (InputStream in = stream; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buf = new byte[256];
            int remaining = maxBytes;
            int read;
            while (remaining > 0 && (read = in.read(buf, 0, Math.min(buf.length, remaining))) != -1) {
                out.write(buf, 0, read);
                remaining -= read;
            }
            return out.toString(StandardCharsets.UTF_8.name()).replaceAll("\\s+", " ").trim();
        } catch (IOException ignored) {
            return "";
        }
    }
}
