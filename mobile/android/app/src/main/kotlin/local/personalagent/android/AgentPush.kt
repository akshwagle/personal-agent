package local.personalagent.android

import android.Manifest
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import org.json.JSONObject

private const val pushBridgeName = "PersonalAgentAndroidPush"
private const val pushPermissionsRequest = 8201
private const val channel = "agent_updates"
private const val eventField = "eventId"
private const val pendingEventField = "openInboxEvent"
private const val pendingReviewField = "openReviewTask"
private const val enabledField = "nativePushEnabled"
private const val deviceField = "pushDeviceId"
private const val deliveredField = "shownInboxEvents"
private const val noticeScheme = "personal-agent-notification"
private val requestId = Regex("[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", RegexOption.IGNORE_CASE)
private val pushStateLock = Any()

private fun Context.pushPreferences() = getSharedPreferences("native-push", Context.MODE_PRIVATE)
private fun Context.hasFirebase() = FirebaseApp.getApps(this).isNotEmpty()
internal fun Context.pushDevice(): DeviceAccess? {
    val settings = pushPreferences()
    if (!settings.getBoolean(enabledField, false)) return null
    return PairingVault.of(this).device()?.takeIf { it.deviceId == settings.getString(deviceField, null) }
}
private val Context.notifications: NotificationManager get() = getSystemService(NotificationManager::class.java)
private fun Context.canNotify() = notifications.areNotificationsEnabled() &&
    notifications.getNotificationChannel(channel)?.importance != NotificationManager.IMPORTANCE_NONE &&
    (Build.VERSION.SDK_INT < 33 || checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)

@Suppress("DEPRECATION") // The paired service uses FCM HTTP v1 registration tokens.
internal fun disableAgentPush(context: Context) {
    synchronized(pushStateLock) {
        context.pushPreferences().edit().remove(enabledField).remove(deviceField).remove(pendingEventField).remove(pendingReviewField).remove(deliveredField).apply()
        for (item in context.notifications.activeNotifications) {
            if (item.id == 1 && item.tag != null && item.notification.channelId in setOf(channel, updatesChannel)) {
                context.notifications.cancel(item.tag, item.id)
            }
        }
    }
    PushTokenRefresh.cancel(context)
    if (context.hasFirebase()) {
        FirebaseMessaging.getInstance().apply {
            isAutoInitEnabled = false
            deleteToken()
        }
    }
}

internal fun takeInboxEvent(context: Context): String? {
    val settings = context.pushPreferences()
    val event = settings.getString(pendingEventField, null)
    settings.edit().remove(pendingEventField).apply()
    return event?.takeIf(inboxEvent::matches)
}

internal fun takeReviewTask(context: Context): String? {
    val settings = context.pushPreferences()
    val task = settings.getString(pendingReviewField, null)
    settings.edit().remove(pendingReviewField).apply()
    return task?.takeIf { AgentOrigin.task(it) != null }
}

internal class AgentPushBridge(private val activity: Activity) {
    private class Request(val id: String, val reply: JavaScriptReplyProxy, val view: WebView, val current: () -> Boolean)

    private var waitingPermission: Request? = null
    private var generation = 0

    fun bind(view: WebView, endpoint: AgentOrigin, current: () -> Boolean) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        WebViewCompat.addWebMessageListener(view, pushBridgeName, setOf(endpoint.url)) { actualView, message, sourceOrigin, isMainFrame, reply ->
            if (!current() || !isMainFrame || !endpoint.isSameOrigin(sourceOrigin.toString()) || message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
            val data = message.data?.takeIf { it.length <= 180 } ?: return@addWebMessageListener
            val payload = try { JSONObject(data) } catch (_: org.json.JSONException) { return@addWebMessageListener }
            val id = payload.opt("id") as? String ?: return@addWebMessageListener
            if (payload.length() != 2 || !requestId.matches(id)) return@addWebMessageListener
            val vault = PairingVault.of(activity)
            val binding = vault.voiceBindingGeneration()
            val request = Request(id, reply, actualView) { current() && binding == vault.voiceBindingGeneration() }
            when (payload.opt("action")) {
                "status" -> respond(request, status = true)
                "enable" -> if (activity.hasFirebase() && vault.device() != null) enable(request) else respond(request, error = "setup_required")
                "sync" -> if (activity.hasFirebase() && vault.device() != null && activity.pushPreferences().getBoolean(enabledField, false) &&
                    (!activity.pushPreferences().contains(deviceField) || activity.pushDevice() != null)) fetchToken(request, false)
                    else respond(request, error = "notifications_disabled")
                "disable" -> {
                    disable()
                    respond(request)
                }
                else -> respond(request, error = "unsupported_action")
            }
        }
    }

    private fun enable(request: Request) {
        if (waitingPermission != null) return respond(request, error = "busy")
        if (Build.VERSION.SDK_INT >= 33 && activity.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            waitingPermission = request
            activity.requestPermissions(arrayOf(Manifest.permission.POST_NOTIFICATIONS), pushPermissionsRequest)
        } else fetchToken(request, true)
    }

    fun permissionResult(code: Int): Boolean {
        if (code != pushPermissionsRequest) return false
        val request = waitingPermission ?: return true
        waitingPermission = null
        if (request.current()) fetchToken(request, true)
        return true
    }

    fun close(view: WebView) {
        if (waitingPermission?.view === view) waitingPermission = null
        generation++
    }

    fun disable() {
        waitingPermission = null
        generation++
        disableAgentPush(activity)
    }

    @Suppress("DEPRECATION") // The paired service uses FCM HTTP v1 registration tokens.
    private fun fetchToken(request: Request, enable: Boolean) {
        if (!activity.canNotify()) return respond(request, error = "permission_denied")
        val device = PairingVault.of(activity).device() ?: return respond(request, error = "setup_required")
        val next = generation
        val messaging = FirebaseMessaging.getInstance()
        messaging.token.addOnCompleteListener { task ->
            if (generation != next || !request.current()) return@addOnCompleteListener
            val token = if (task.isSuccessful) task.result?.takeIf(fcmToken::matches) else null
            if (token == null) return@addOnCompleteListener respond(request, error = "token_unavailable")
            // An existing opt-in gains its device binding on the first authenticated sync after upgrading.
            synchronized(pushStateLock) {
                activity.pushPreferences().edit().putBoolean(enabledField, true).putString(deviceField, device.deviceId).apply()
            }
            if (enable) messaging.isAutoInitEnabled = true
            respond(request, token = token)
        }
    }

    private fun respond(request: Request, token: String? = null, error: String? = null, status: Boolean = false) {
        if (!request.current()) return
        request.reply.postMessage(JSONObject().put("id", request.id).put("ok", error == null).apply {
            if (token != null) put("token", token)
            if (error != null) put("error", error)
            if (status) {
                put("enabled", activity.pushDevice() != null)
                put("permission", activity.canNotify())
                put("configured", activity.hasFirebase())
            }
        }.toString())
    }
}

private const val updatesChannel = "updates"

internal data class NoticeOpen(val event: String, val task: String? = null)

internal fun remoteInboxEvent(data: Map<String, String>, includesNotification: Boolean): String? =
    if (!includesNotification && data.size == 1) data[eventField]?.takeIf(requestId::matches) else null

internal fun noticeOpen(scheme: String?, route: String?, segments: List<String>, paired: Boolean, remoteEnabled: Boolean): NoticeOpen? {
    if (!paired || scheme != noticeScheme) return null
    val event = segments.firstOrNull()?.takeIf(inboxEvent::matches) ?: return null
    return when (route) {
        "inbox" -> if (remoteEnabled && segments.size == 1) NoticeOpen(event) else null
        "local-inbox" -> if (segments.size == 1) NoticeOpen(event) else null
        "review" -> segments.getOrNull(1)?.takeIf { segments.size == 2 && AgentOrigin.task(it) != null }?.let { NoticeOpen(event, it) }
        else -> null
    }
}

/** A local notification for a new inbox item the paired page reported. Each item is shown once, also if a push already did. */
internal fun showInboxNotice(context: Context, event: String, title: String, review: String? = null) {
    val manager = context.notifications
    if (!manager.areNotificationsEnabled() || (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED)) return
    manager.createNotificationChannel(NotificationChannel(updatesChannel, "Inbox updates", NotificationManager.IMPORTANCE_DEFAULT))
    if (manager.getNotificationChannel(updatesChannel)?.importance == NotificationManager.IMPORTANCE_NONE) return
    // A tap opens this Inbox event, or its exact task review, through a screen only this app can start.
    val route = if (review == null) "local-inbox/$event" else "review/$event/$review"
    val device = PairingVault.of(context).device() ?: return
    val open = Intent(context, OpenInboxActivity::class.java).setData(Uri.parse("$noticeScheme://$route")).putExtra(deviceField, device.deviceId)
    val tap = PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    val builder = Notification.Builder(context, updatesChannel).setSmallIcon(R.drawable.ic_notification)
        .setContentTitle(context.getString(R.string.app_name)).setContentText(title)
        .setContentIntent(tap).setAutoCancel(true).setVisibility(Notification.VISIBILITY_PRIVATE)
    for (label in DevicePlugins.noticeActions(review)) {
        builder.addAction(Notification.Action.Builder(null as android.graphics.drawable.Icon?, label, tap).build())
    }
    val notice = builder.build()
    synchronized(pushStateLock) {
        val settings = context.pushPreferences()
        val delivered = settings.getString(deliveredField, null)?.split(',').orEmpty()
        if (event in delivered) return
        try {
            manager.notify(event, 1, notice)
            settings.edit().putString(deliveredField, (delivered + event).takeLast(128).joinToString(",")).apply()
        } catch (_: SecurityException) { /* Permission can change before posting. */ }
    }
}

class AgentMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        pushDevice()?.let { PushTokenRefresh.schedule(this, it.deviceId) }
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val event = remoteInboxEvent(message.data, message.notification != null) ?: return
        val device = pushDevice() ?: return
        if (!canNotify()) return
        notifications.createNotificationChannel(NotificationChannel(channel, "Personal Agent updates", NotificationManager.IMPORTANCE_DEFAULT))
        if (notifications.getNotificationChannel(channel)?.importance == NotificationManager.IMPORTANCE_NONE) return
        val intent = Intent(this, OpenInboxActivity::class.java).setData(Uri.parse("$noticeScheme://inbox/$event")).putExtra(deviceField, device.deviceId)
        val tap = PendingIntent.getActivity(this, 0, intent, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val notice = Notification.Builder(this, channel).setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(getString(R.string.app_name)).setContentText("An update is ready. Open Personal Agent to view it.")
            .setContentIntent(tap).setAutoCancel(true).setVisibility(Notification.VISIBILITY_PUBLIC).build()
        synchronized(pushStateLock) {
            val settings = pushPreferences()
            if (pushDevice() != device) return
            val delivered = settings.getString(deliveredField, null)?.split(',').orEmpty()
            if (event in delivered) return
            try {
                notifications.notify(event, 1, notice)
                settings.edit().putString(deliveredField, (delivered + event).takeLast(128).joinToString(",")).apply()
            } catch (_: SecurityException) { /* Permission can change before posting. */ }
        }
    }
}

class OpenInboxActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val data = intent.data?.takeIf { it.query == null && it.fragment == null }
        val settings = pushPreferences()
        val device = PairingVault.of(this).device()
        val paired = device != null && device.deviceId == intent.getStringExtra(deviceField)
        val target = data?.let { noticeOpen(it.scheme, it.authority, it.pathSegments, paired, pushDevice() != null) }
        if (target != null) {
            // An action button does not clear its notification by itself.
            notifications.cancel(target.event, 1)
            settings.edit().remove(pendingEventField).remove(pendingReviewField).apply {
                if (target.task == null) putString(pendingEventField, target.event) else putString(pendingReviewField, target.task)
            }.apply()
            startActivity(Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
        }
        finish()
    }
}
