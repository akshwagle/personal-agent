package local.personalagent.android

import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.Context
import android.widget.RemoteViews

/** A one-button home screen widget. It shows nothing from the account. */
class AskWidget : AppWidgetProvider() {
    override fun onUpdate(context: Context, manager: AppWidgetManager, ids: IntArray) {
        val views = RemoteViews(context.packageName, R.layout.ask_widget)
        views.setOnClickPendingIntent(R.id.ask_widget, AskRequest.pending(context))
        manager.updateAppWidget(ids, views)
    }
}
