package dev.antigravity.pocket;

import android.app.PendingIntent;
import android.appwidget.AppWidgetManager;
import android.appwidget.AppWidgetProvider;
import android.content.Context;
import android.content.Intent;
import android.widget.RemoteViews;

/**
 * Home-screen quick control widget providing 1-tap deep jumps into
 * Chats, Screen Peek, Apps & Clipboard, and Host Controls.
 */
public class PocketWidgetProvider extends AppWidgetProvider {

    private static final String ACTION_CHATS = "dev.antigravity.pocket.WIDGET_CHATS";
    private static final String ACTION_SCREEN = "dev.antigravity.pocket.WIDGET_SCREEN";
    private static final String ACTION_APPS = "dev.antigravity.pocket.WIDGET_APPS";
    private static final String ACTION_HOST = "dev.antigravity.pocket.WIDGET_HOST";

    @Override
    public void onUpdate(Context context, AppWidgetManager appWidgetManager, int[] appWidgetIds) {
        for (int appWidgetId : appWidgetIds) {
            RemoteViews views = new RemoteViews(context.getPackageName(), R.layout.widget_pocket);

            views.setOnClickPendingIntent(
                R.id.widget_btn_chats,
                createLaunchPendingIntent(context, 1001, ACTION_CHATS, "chats", "")
            );
            views.setOnClickPendingIntent(
                R.id.widget_btn_screen,
                createLaunchPendingIntent(context, 1002, ACTION_SCREEN, "host", "screen")
            );
            views.setOnClickPendingIntent(
                R.id.widget_btn_apps,
                createLaunchPendingIntent(context, 1003, ACTION_APPS, "host", "apps")
            );
            views.setOnClickPendingIntent(
                R.id.widget_btn_host,
                createLaunchPendingIntent(context, 1004, ACTION_HOST, "host", "laptop")
            );

            appWidgetManager.updateAppWidget(appWidgetId, views);
        }
    }

    private PendingIntent createLaunchPendingIntent(
        Context context,
        int requestCode,
        String action,
        String tab,
        String subTab
    ) {
        Intent intent = new Intent(context, MainActivity.class);
        intent.setAction(action);
        intent.addFlags(
            Intent.FLAG_ACTIVITY_NEW_TASK
                | Intent.FLAG_ACTIVITY_CLEAR_TOP
                | Intent.FLAG_ACTIVITY_SINGLE_TOP
        );
        intent.putExtra("pocket_tab", tab);
        intent.putExtra("pocket_subtab", subTab);

        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
        );
    }
}
