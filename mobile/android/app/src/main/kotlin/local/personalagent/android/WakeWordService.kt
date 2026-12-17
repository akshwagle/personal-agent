package local.personalagent.android

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.IntentFilter
import android.os.BatteryManager
import android.os.PowerManager
import android.util.Log
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.content.pm.ServiceInfo
import android.graphics.Color
import android.graphics.PixelFormat
import android.graphics.drawable.GradientDrawable
import android.media.AudioManager
import android.media.ToneGenerator
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.provider.Settings
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import android.view.Gravity
import android.view.View
import android.view.WindowManager
import android.widget.TextView
import org.json.JSONObject
import org.vosk.Model
import org.vosk.Recognizer
import org.vosk.android.RecognitionListener
import org.vosk.android.SpeechService
import org.vosk.android.StorageService
import java.io.IOException
import java.security.SecureRandom
import java.util.UUID
import android.speech.RecognitionListener as SystemRecognitionListener

internal const val voiceCommandAction = "local.personalagent.android.VOICE_COMMAND"
internal const val voiceTextExtra = "text"
internal const val voiceUtteranceExtra = "utteranceId"
internal const val voiceHeardAtExtra = "heardAt"
internal const val voiceTokenExtra = "voiceToken"
private const val stopAction = "local.personalagent.android.STOP_WAKE_WORD"
private const val captureAction = "local.personalagent.android.CAPTURE_COMMAND"
private const val wakePreferences = "wake_word"
private const val wakeEnabledField = "enabled"
private const val listeningChannel = "wake_listening"
private const val listeningNotification = 7301
private const val commandNotification = 7302
private const val sampleRate = 16_000.0f

/** Process-local wake state shared with MainActivity. The token proves a voice intent came from this service. */
internal object WakeState {
    private val main = Handler(Looper.getMainLooper())
    private val listeners = linkedSetOf<(String) -> Unit>()
    @Volatile var state: String = "off"
        private set
    /** With the app in front, a command goes to its page as before. */
    @Volatile var appInFront = false
    val token: String = ByteArray(24).also { SecureRandom().nextBytes(it) }.joinToString("") { "%02x".format(it) }

    fun update(next: String) {
        state = next
        main.post { for (listener in listeners.toList()) listener(next) }
    }

    fun listen(listener: (String) -> Unit) { listeners.add(listener) }
    fun remove(listener: (String) -> Unit) { listeners.remove(listener) }
}

/**
 * Listens for "Hey Baby" with an offline Vosk keyword grammar, then captures one command with the system speech
 * recognizer. With the app closed and the phone unlocked the command runs from here ([VoiceRunner]); otherwise it
 * goes to MainActivity. Audio is never saved.
 */
class WakeWordService : Service(), RecognitionListener {
    private val main = Handler(Looper.getMainLooper())
    private var model: Model? = null
    private var recognizer: Recognizer? = null
    private var wake: SpeechService? = null
    private var speech: SpeechRecognizer? = null
    private var overlay: View? = null
    private var loading = false
    private var stopped = false
    private var triggered = false
    /** Battery saver or a low battery: the service stays up with the microphone closed, ready to resume by itself. */
    private var resting = false

    private val powerChanges = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val next = !mayListen(context)
            // Before the first start command there is nothing to pause or resume.
            if (!foreground || next == resting) return
            resting = next
            getSystemService(NotificationManager::class.java)?.notify(listeningNotification, listeningNotice())
            apply()
        }
    }
    private var foreground = false

    override fun onCreate() {
        super.onCreate()
        VoiceRunner.of(this).ears = ::capture
        registerReceiver(powerChanges, IntentFilter(PowerManager.ACTION_POWER_SAVE_MODE_CHANGED).apply {
            addAction(Intent.ACTION_BATTERY_CHANGED)
        })
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == stopAction) {
            setEnabled(this, false)
            stopSelf()
            return START_NOT_STICKY
        }
        // The owner tapped Ask while listening: hear one command, exactly as after "Hey Baby".
        if (intent?.action == captureAction) {
            if (!foreground) stopSelf()
            else if (!resting && wake != null && !triggered) {
                triggered = true
                onWake()
            }
            return START_NOT_STICKY
        }
        // A null intent is Android restarting this service by itself.
        if (intent == null && !enabled(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        resting = !mayListen(this)
        // Android 14+ refuses a microphone service started from the background, so a listening one is left as it is
        // and a refused one asks for one tap instead. Swiping the app away needs nothing: stopWithTask is false.
        val already = foreground
        foreground = WakePolicy.enterForeground(already, ::startInForeground) { postResumeNotice(this) }
        if (!foreground) {
            stopSelf()
            return START_NOT_STICKY
        }
        if (already) getSystemService(NotificationManager::class.java)?.notify(listeningNotification, listeningNotice())
        apply()
        VoiceRunner.resume(this)
        return START_STICKY
    }

    override fun onDestroy() {
        stopped = true
        VoiceRunner.of(this).ears = null
        unregisterReceiver(powerChanges)
        main.removeCallbacksAndMessages(null)
        releaseWake()
        speech?.destroy()
        speech = null
        removeOverlay()
        model?.close()
        model = null
        WakeState.update("off")
        stopForeground(STOP_FOREGROUND_REMOVE)
        super.onDestroy()
    }

    private fun apply() {
        if (resting) {
            releaseWake()
            speech?.destroy()
            speech = null
            Log.i("PA-WAKE", "listening stopped: battery saver or low battery")
            WakeState.update("resting")
        } else when {
            model == null && !loading -> loadModel()
            model != null && wake == null && speech == null -> listenForWake()
            model == null -> WakeState.update("starting")
        }
    }

    private fun listeningNotice(): Notification {
        val stop = PendingIntent.getService(this, 1, Intent(this, WakeWordService::class.java).setAction(stopAction),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val open = PendingIntent.getActivity(this, 2, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        return Notification.Builder(this, listeningChannel)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle(if (resting) "Hey Baby is resting" else "Listening for “Hey Baby”")
            .setContentText(if (resting) "Battery saver is on or the battery is low. Listening resumes by itself."
                else "Say “Hey Baby”, wait for the beep, then your command.")
            .setOngoing(true)
            .setShowWhen(false)
            .setContentIntent(open)
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .addAction(Notification.Action.Builder(null as android.graphics.drawable.Icon?, "Stop", stop).build())
            .build()
    }

    private fun startInForeground(): Boolean {
        if (!canListen(this)) return false
        createChannels(this)
        val notification = listeningNotice()
        return try {
            if (Build.VERSION.SDK_INT >= 30) startForeground(listeningNotification, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE)
            else startForeground(listeningNotification, notification)
            true
        } catch (_: RuntimeException) {
            // ForegroundServiceStartNotAllowedException or a missing microphone permission.
            WakeState.update("off")
            false
        }
    }

    private fun loadModel() {
        loading = true
        WakeState.update("starting")
        StorageService.unpack(this, "model-en-in", "model", { unpacked: Model ->
            loading = false
            if (stopped) unpacked.close() else {
                model = unpacked
                listenForWake()
            }
        }, { _: IOException ->
            loading = false
            postNotice("Hey Baby is unavailable", "The offline wake-word model is missing from this build.")
            // Terminal for this build: turn the setting off so every app resume doesn't retry and notify again.
            setEnabled(this, false)
            stopSelf()
        })
    }

    private fun listenForWake() {
        val loaded = model ?: return
        if (stopped || resting) return
        releaseWake()
        triggered = false
        try {
            val keywords = Recognizer(loaded, sampleRate, WakePhrase.grammarJson())
            recognizer = keywords
            wake = SpeechService(keywords, sampleRate).also { it.startListening(this) }
            Log.i("PA-WAKE", "listening")
            WakeState.update("listening")
        } catch (_: IOException) {
            releaseWake()
            main.postDelayed(::listenForWake, 5_000)
        }
    }

    private fun releaseWake() {
        wake?.let {
            it.stop()
            it.shutdown()
        }
        wake = null
        recognizer?.close()
        recognizer = null
    }

    private fun heard(json: String?, field: String) {
        if (triggered || json == null) return
        val text = try { JSONObject(json).optString(field) } catch (_: org.json.JSONException) { "" }
        if (!WakePhrase.matches(text)) return
        triggered = true
        main.post(::onWake)
    }

    // Partial results are ignored on purpose: a half-heard word must not wake the phone, only a finished phrase.
    override fun onPartialResult(hypothesis: String?) {}
    override fun onResult(hypothesis: String?) = heard(hypothesis, "text")
    override fun onFinalResult(hypothesis: String?) = heard(hypothesis, "text")
    override fun onError(exception: Exception?) {
        releaseWake()
        if (!stopped) main.postDelayed(::listenForWake, 2_000)
    }
    override fun onTimeout() { if (!stopped) main.post(::listenForWake) }

    private fun onWake() {
        if (stopped || resting) return
        releaseWake()
        WakeState.update("heard")
        val runner = VoiceRunner.of(this)
        if (!WakeState.appInFront && runner.handsFree()) {
            // It says "Yes?" and then asks for the microphone through [capture].
            if (!runner.wake()) main.postDelayed(::listenForWake, 300)
            return
        }
        beep()
        main.postDelayed({
            capture { heard ->
                val command = WakePhrase.command(heard)
                if (command != null && !stopped) {
                    WakeState.update("working")
                    deliver(command)
                }
            }
        }, 250)
    }

    private fun beep() {
        try {
            val tone = ToneGenerator(AudioManager.STREAM_NOTIFICATION, 70)
            tone.startTone(ToneGenerator.TONE_PROP_BEEP, 160)
            main.postDelayed({ tone.release() }, 400)
        } catch (_: RuntimeException) { /* Tone output is optional. */ }
    }

    /** Hears one utterance with the system recognizer, then goes back to the wake word. */
    private fun capture(onText: (String?) -> Unit) {
        if (stopped || resting || speech != null) return onText(null)
        releaseWake()
        if (!SpeechRecognizer.isRecognitionAvailable(this)) {
            postNotice("Speech recognition is unavailable", "Install or enable a speech recognition service to use Hey Baby.")
            listenForWake()
            return onText(null)
        }
        val system = SpeechRecognizer.createSpeechRecognizer(this)
        speech = system
        system.setRecognitionListener(object : SystemRecognitionListener {
            override fun onReadyForSpeech(params: Bundle?) {}
            override fun onBeginningOfSpeech() {}
            override fun onRmsChanged(rmsdB: Float) {}
            override fun onBufferReceived(buffer: ByteArray?) {}
            override fun onEndOfSpeech() {}
            override fun onPartialResults(partialResults: Bundle?) {}
            override fun onEvent(eventType: Int, params: Bundle?) {}
            override fun onError(error: Int) = finishCapture(system, null, onText)
            override fun onResults(results: Bundle?) =
                finishCapture(system, results?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull(), onText)
        })
        val request = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            .putExtra(RecognizerIntent.EXTRA_LANGUAGE, "en-IN")
            .putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, true)
            .putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            .putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, packageName)
        try { system.startListening(request) } catch (_: RuntimeException) { finishCapture(system, null, onText) }
    }

    private fun finishCapture(system: SpeechRecognizer, text: String?, onText: (String?) -> Unit) {
        if (speech !== system) return
        speech = null
        main.post { system.destroy() }
        if (!stopped) main.postDelayed(::listenForWake, 300)
        onText(text)
    }

    private fun deliver(command: String) {
        val launch = Intent(this, MainActivity::class.java)
            .setAction(voiceCommandAction)
            .putExtra(voiceTextExtra, command)
            .putExtra(voiceUtteranceExtra, UUID.randomUUID().toString())
            .putExtra(voiceHeardAtExtra, System.currentTimeMillis())
            .putExtra(voiceTokenExtra, WakeState.token)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        if (Settings.canDrawOverlays(this) && launchWithOverlay(launch, command)) return
        postCommand(launch, command)
    }

    /** Android 15+ only lets overlay apps start activities while their overlay is visible, so show a short status chip. */
    private fun launchWithOverlay(launch: Intent, command: String): Boolean {
        val windows = getSystemService(WindowManager::class.java) ?: return false
        val chip = TextView(this).apply {
            text = "Personal Agent: “${command.take(60)}${if (command.length > 60) "…" else ""}”"
            setTextColor(Color.WHITE)
            textSize = 14f
            val pad = (12 * resources.displayMetrics.density).toInt()
            setPadding(pad, pad / 2, pad, pad / 2)
            background = GradientDrawable().apply { cornerRadius = pad * 2f; setColor(Color.rgb(31, 95, 74)) }
        }
        val params = WindowManager.LayoutParams(WindowManager.LayoutParams.WRAP_CONTENT, WindowManager.LayoutParams.WRAP_CONTENT,
            WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY,
            WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE or WindowManager.LayoutParams.FLAG_NOT_TOUCHABLE,
            PixelFormat.TRANSLUCENT).apply {
            gravity = Gravity.TOP or Gravity.CENTER_HORIZONTAL
            y = (48 * resources.displayMetrics.density).toInt()
        }
        return try {
            removeOverlay()
            windows.addView(chip, params)
            overlay = chip
            main.postDelayed({
                try { startActivity(launch) } catch (_: RuntimeException) { postCommand(launch, command) }
            }, 200)
            main.postDelayed(::removeOverlay, 2_000)
            true
        } catch (_: RuntimeException) {
            removeOverlay()
            false
        }
    }

    private fun removeOverlay() {
        val view = overlay ?: return
        overlay = null
        try { getSystemService(WindowManager::class.java)?.removeView(view) } catch (_: RuntimeException) { /* Already removed. */ }
    }

    private fun postCommand(launch: Intent, command: String) {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        val open = PendingIntent.getActivity(this, commandNotification, launch, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val publicVersion = Notification.Builder(this, commandChannel)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("Personal Agent heard a command")
            .build()
        val builder = Notification.Builder(this, commandChannel)
            .setSmallIcon(R.drawable.ic_notification)
            .setContentTitle("Heard: “${command.take(80)}”")
            .setContentText("Tap to run it in Personal Agent.")
            .setCategory(Notification.CATEGORY_MESSAGE)
            .setVisibility(Notification.VISIBILITY_PRIVATE)
            .setPublicVersion(publicVersion)
            .setAutoCancel(true)
            .setContentIntent(open)
        if (Build.VERSION.SDK_INT < 34 || manager.canUseFullScreenIntent()) builder.setFullScreenIntent(open, true)
        manager.notify(commandNotification, builder.build())
    }

    private fun postNotice(title: String, text: String) {
        val manager = getSystemService(NotificationManager::class.java) ?: return
        createChannels(this)
        manager.notify(commandNotification + 1, Notification.Builder(this, commandChannel)
            .setSmallIcon(R.drawable.ic_notification).setContentTitle(title).setContentText(text).setAutoCancel(true).build())
    }

    companion object {
        const val commandChannel = "wake_commands"

        fun enabled(context: Context): Boolean =
            context.getSharedPreferences(wakePreferences, Context.MODE_PRIVATE).getBoolean(wakeEnabledField, false)

        fun setEnabled(context: Context, value: Boolean) {
            context.getSharedPreferences(wakePreferences, Context.MODE_PRIVATE).edit().putBoolean(wakeEnabledField, value).apply()
        }

        fun canListen(context: Context): Boolean =
            context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED

        fun mayListen(context: Context): Boolean {
            val battery = context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED))
            val level = battery?.getIntExtra(BatteryManager.EXTRA_LEVEL, -1) ?: -1
            val scale = battery?.getIntExtra(BatteryManager.EXTRA_SCALE, -1) ?: -1
            return WakePolicy.shouldListen(context.getSystemService(PowerManager::class.java)?.isPowerSaveMode == true,
                if (level >= 0 && scale > 0) level * 100 / scale else -1, enabled(context))
        }

        /** Call only while the app is in the foreground: Android requires that for microphone foreground services. */
        fun start(context: Context): Boolean {
            if (!canListen(context)) return false
            return try {
                context.startForegroundService(Intent(context, WakeWordService::class.java))
                context.getSystemService(NotificationManager::class.java)?.cancel(commandNotification + 2)
                true
            } catch (_: RuntimeException) { false }
        }

        /** For a running, listening service only. */
        fun listenNow(context: Context) {
            try { context.startService(Intent(context, WakeWordService::class.java).setAction(captureAction)) }
            catch (_: RuntimeException) { /* The composer is open either way. */ }
        }

        fun stop(context: Context) { context.stopService(Intent(context, WakeWordService::class.java)) }

        /** One tappable notice after a restart. Opening the app is what lets Android allow the microphone service again. */
        fun postResumeNotice(context: Context) {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
            createChannels(context)
            val open = PendingIntent.getActivity(context, 3, Intent(context, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP),
                PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
            manager.notify(commandNotification + 2, Notification.Builder(context, commandChannel).setSmallIcon(R.drawable.ic_notification)
                .setContentTitle(BootNotice.title).setContentText(BootNotice.text).setContentIntent(open).setAutoCancel(true).build())
        }

        fun createChannels(context: Context) {
            val manager = context.getSystemService(NotificationManager::class.java) ?: return
            manager.createNotificationChannel(NotificationChannel(listeningChannel, "Hey Baby listening", NotificationManager.IMPORTANCE_LOW).apply {
                description = "Shown while Personal Agent listens for “Hey Baby”."
                setShowBadge(false)
            })
            manager.createNotificationChannel(NotificationChannel(commandChannel, "Hey Baby commands", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "Commands heard after “Hey Baby”, their results and approvals."
                lockscreenVisibility = Notification.VISIBILITY_PRIVATE
            })
        }
    }
}
