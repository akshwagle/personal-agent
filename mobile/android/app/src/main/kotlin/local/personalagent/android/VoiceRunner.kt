package local.personalagent.android

import android.Manifest
import android.app.KeyguardManager
import android.app.Notification
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.media.AudioManager
import android.media.ToneGenerator
import android.net.Uri
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.os.VibrationEffect
import android.os.Vibrator
import android.speech.tts.TextToSpeech
import android.speech.tts.UtteranceProgressListener
import android.util.Log
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.filter
import kotlinx.coroutines.launch
import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONException
import org.json.JSONObject
import java.util.Locale

internal const val voiceReviewAction = "local.personalagent.android.VOICE_REVIEW"
private const val voiceNotification = 7400
internal const val voiceScheme = "pa-voice"

/** Runs [VoiceEngine] on this phone: the shared link, the vault, speech out and notifications. Main thread only. */
internal class VoiceRunner private constructor(private val app: Context) : VoicePort {
    private val main = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val vault = PairingVault.of(app)
    private val link = NativeLink.of(app)
    private val engine = VoiceEngine(this)
    private var pairingGeneration = vault.voiceBindingGeneration()
    private val nudge = Channel<Unit>(Channel.CONFLATED)
    private var pumping = false
    private var voice: TextToSpeech? = null
    private var voiceReady: Boolean? = null
    private var utterance = 0
    private val unsaid = mutableListOf<Pair<String, String>>()
    private val afterSpeech = mutableMapOf<String, () -> Unit>()

    /** The listening service's microphone, while it runs. */
    var ears: (((String?) -> Unit) -> Unit)? = null

    init {
        scope.launch { link.state.filter { it == LinkState.Connected }.collect { nudge.trySend(Unit) } }
    }

    /** Hands-free needs an unlocked, paired phone that can show the approval notification. */
    fun handsFree(): Boolean = unlocked() && deviceId() != null && canNotify()

    /** False when an earlier command is still in its cancel window. */
    fun wake(): Boolean {
        if (!engine.idle()) return false
        engine.wake()
        return true
    }

    fun typed(text: String) {
        if (handsFree()) engine.typed(text) else Log.i("PA-VOICE", "ignored: locked, unpaired or notifications off")
    }

    fun approve(id: String, digest: String) {
        engine.approve(id, digest)
        pump()
    }

    fun cancel(id: String) = if (id == heardTag) engine.cancelHeard() else engine.cancel(id)

    fun forget(id: String) = engine.forget(id)

    fun openReview(id: String): Boolean = engine.openReview(id)

    fun stageReview(id: String, text: String, saidAt: Long): Boolean = engine.stageReview(id, text, saidAt)

    fun acknowledgeReview(review: VoiceReview): Boolean = engine.acknowledgeReview(review)

    private fun changed() {
        val current = vault.voiceBindingGeneration()
        engine.reload(discardCapture = current != pairingGeneration)
        pairingGeneration = current
        pump()
    }

    /** Sends and follows what is waiting. The link is held only while there is something to do. */
    fun pump() {
        nudge.trySend(Unit)
        if (pumping || !engine.hasWork()) return
        pumping = true
        link.retain()
        scope.launch {
            var pause = 2_000L
            try {
                while (engine.hasWork()) {
                    nudge.tryReceive()
                    engine.pass()
                    if (!engine.hasWork()) break
                    pause = if (engine.waiting()) minOf(pause * 2, 60_000L) else 1_500L
                    withTimeoutOrNull(pause) { nudge.receive() }
                }
            } finally {
                pumping = false
                link.release()
            }
        }
    }

    override suspend fun mac(method: String, path: String, body: JSONObject?): Pair<Int, JSONObject> {
        val device = vault.device() ?: return 401 to JSONObject()
        val headers = mutableMapOf("accept" to "application/json", "authorization" to "Bearer ${device.token}")
        if (body != null) headers["content-type"] = "application/json"
        val response = link.request(method, path, body?.toString()?.toByteArray(), headers, timeout = 60_000, connectWait = 10_000)
        return response.status to try { JSONObject(String(response.body)) } catch (_: JSONException) { JSONObject() }
    }

    override fun deviceId(): String? = if (vault.load() == null) null else vault.device()?.deviceId
    override fun load(): String? = vault.read("jobs")
    override fun save(jobs: String?): Boolean = vault.write("jobs", jobs)
    override fun unlocked(): Boolean = app.getSystemService(KeyguardManager::class.java)?.isDeviceLocked == false
    override fun now(): Long = System.currentTimeMillis()
    override fun elapsed(): Long = SystemClock.elapsedRealtime()
    override fun log(state: String) { Log.i("PA-VOICE", state) }
    override fun after(ms: Long, action: () -> Unit) { main.postDelayed({ action(); pump() }, ms) }

    override fun listen(onText: (String?) -> Unit) {
        val microphone = ears
        val heard: (String?) -> Unit = { onText(it); pump() }
        if (microphone != null) microphone(heard) else heard(null)
    }

    override fun chime() {
        try {
            val tone = ToneGenerator(AudioManager.STREAM_NOTIFICATION, 70)
            tone.startTone(ToneGenerator.TONE_PROP_BEEP, 160)
            main.postDelayed({ tone.release() }, 400)
        } catch (_: RuntimeException) { /* Tone output is optional. */ }
        @Suppress("DEPRECATION")
        app.getSystemService(Vibrator::class.java)?.vibrate(VibrationEffect.createOneShot(60, VibrationEffect.DEFAULT_AMPLITUDE))
    }

    override fun say(text: String, then: (() -> Unit)?) {
        val id = "pa-${++utterance}"
        if (then != null) {
            afterSpeech[id] = then
            // A phone without a working voice must still move on.
            main.postDelayed({ spoken(id) }, 3_000L + text.length * 90L)
        }
        val engine = voice ?: TextToSpeech(app) { status -> main.post { ready(status == TextToSpeech.SUCCESS) } }.also { voice = it }
        when (voiceReady) {
            true -> engine.speak(text, TextToSpeech.QUEUE_ADD, null, id)
            false -> spoken(id)
            null -> unsaid.add(text to id)
        }
    }

    private fun ready(works: Boolean) {
        voiceReady = works
        val engine = voice ?: return
        if (works) {
            engine.language = Locale("en", "IN")
            engine.setOnUtteranceProgressListener(object : UtteranceProgressListener() {
                override fun onStart(utteranceId: String) {}
                override fun onDone(utteranceId: String) { main.post { spoken(utteranceId) } }
                @Deprecated("Required by the base class.")
                override fun onError(utteranceId: String) { main.post { spoken(utteranceId) } }
            })
        }
        unsaid.forEach { (text, id) -> if (works) engine.speak(text, TextToSpeech.QUEUE_ADD, null, id) else spoken(id) }
        unsaid.clear()
    }

    private fun spoken(id: String) { afterSpeech.remove(id)?.invoke() }

    private fun canNotify(): Boolean {
        val manager = app.getSystemService(NotificationManager::class.java) ?: return false
        return manager.areNotificationsEnabled() && (Build.VERSION.SDK_INT < 33 ||
            app.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)
    }

    override fun dismiss(tag: String) { app.getSystemService(NotificationManager::class.java)?.cancel(tag, voiceNotification) }

    override fun notice(notice: VoiceNotice) {
        if (!canNotify()) return
        val manager = app.getSystemService(NotificationManager::class.java) ?: return
        WakeWordService.createChannels(app)
        // The lock screen never shows what was said or what will be sent.
        val public = Notification.Builder(app, WakeWordService.commandChannel).setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("Personal Agent").setContentText("Unlock to see this update.").build()
        val review = if (VoiceAction.REVIEW !in notice.actions) null else notice.taskId?.let { taskScreen(notice.tag, it) } ?: reviewScreen(notice.tag)
        val builder = Notification.Builder(app, WakeWordService.commandChannel).setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(notice.title).setContentText(notice.text)
            .setStyle(Notification.BigTextStyle().bigText(notice.text))
            .setVisibility(Notification.VISIBILITY_PRIVATE).setPublicVersion(public).setOnlyAlertOnce(false)
            .setContentIntent(review ?: notice.taskId?.let { taskScreen(notice.tag, it) } ?: appScreen())
        if (notice.tag == heardTag) builder.setTimeoutAfter(VoiceFlow.cancelWindowMs)
        notice.expiresIn?.let { builder.setTimeoutAfter(it).setDeleteIntent(broadcast("forget/${notice.tag}")) }
        fun action(label: String, intent: PendingIntent, authenticated: Boolean = false) {
            val action = Notification.Action.Builder(null as android.graphics.drawable.Icon?, label, intent)
            if (authenticated && Build.VERSION.SDK_INT >= 31) action.setAuthenticationRequired(true)
            builder.addAction(action.build())
        }
        for (choice in notice.actions) when (choice) {
            VoiceAction.CANCEL -> action("Cancel", broadcast("cancel/${notice.tag}"))
            // Before Android 12 an action cannot require the unlock, so approving happens in the app there.
            VoiceAction.APPROVE -> if (Build.VERSION.SDK_INT >= 31 && notice.digest != null) {
                action("Approve", broadcast("approve/${notice.tag}/${notice.digest}"), authenticated = true)
            }
            VoiceAction.REVIEW -> review?.let { action("Review", it) }
        }
        try { manager.notify(notice.tag, voiceNotification, builder.build()) } catch (_: SecurityException) { /* Permission changed. */ }
    }

    // Every PendingIntent is immutable, names its class, and carries its own address, so one can never stand in for another.
    private val flags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT

    private fun broadcast(path: String): PendingIntent = PendingIntent.getBroadcast(app, 0,
        Intent(app, VoiceActionReceiver::class.java).setData(Uri.parse("$voiceScheme://$path")), flags)

    private fun reviewScreen(tag: String): PendingIntent = PendingIntent.getActivity(app, 0,
        Intent(app, MainActivity::class.java).setAction(voiceReviewAction).setData(Uri.parse("$voiceScheme://review/$tag"))
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP), flags)

    private fun taskScreen(tag: String, taskId: String): PendingIntent = PendingIntent.getActivity(app, 0,
        Intent(app, OpenInboxActivity::class.java).setData(Uri.parse("personal-agent-notification://review/$tag/$taskId")), flags)

    private fun appScreen(): PendingIntent = PendingIntent.getActivity(app, 0,
        Intent(app, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP), flags)

    companion object {
        private const val heardTag = "heard"
        private var shared: VoiceRunner? = null

        fun of(context: Context): VoiceRunner = shared ?: VoiceRunner(context.applicationContext).also { shared = it }

        /** The vault changed. A runner that does not exist yet reads it when it starts. */
        fun pairingChanged(context: Context) { shared?.changed() }

        fun pendingReview(context: Context, preferredId: String? = null): VoiceReview? {
            val runner = shared ?: if (PairingVault.of(context).has("jobs")) of(context) else return null
            return runner.engine.pendingReview(preferredId)
        }

        /** Picks up commands saved before the process stopped, without starting anything when there are none. */
        fun resume(context: Context) { if (PairingVault.of(context).has("jobs")) of(context).pump() }
    }
}

/** The Approve and Cancel buttons, and a dismissed approval. Not exported: only this app's own notifications can reach it. */
class VoiceActionReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val data = intent.data?.takeIf { it.scheme == voiceScheme } ?: return
        val parts = data.pathSegments
        val runner = VoiceRunner.of(context)
        when {
            data.host == "cancel" && parts.size == 1 -> runner.cancel(parts[0])
            data.host == "forget" && parts.size == 1 -> runner.forget(parts[0])
            data.host == "approve" && parts.size == 2 -> {
                runner.approve(parts[0], parts[1])
                // Keeps the process for the send; what is not confirmed by then is saved and checked later.
                val pending = goAsync()
                Handler(Looper.getMainLooper()).postDelayed({ pending.finish() }, 8_000)
            }
        }
    }
}
