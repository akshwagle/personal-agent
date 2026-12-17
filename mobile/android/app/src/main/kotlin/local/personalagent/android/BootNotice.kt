package local.personalagent.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/**
 * After a restart Android will not let an app start a microphone service on its own, so Hey Baby cannot quietly resume.
 * Instead of silently staying off, the phone shows one notice; tapping it opens the app, which restarts listening.
 */
internal object BootNotice {
    const val title = "Tap to turn Hey Baby back on"
    const val text = "Android stopped it, and only opening the app can start it again."

    fun shouldNotify(action: String?, enabled: Boolean): Boolean = action == Intent.ACTION_BOOT_COMPLETED && enabled
}

class BootReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        if (BootNotice.shouldNotify(intent.action, WakeWordService.enabled(context))) WakeWordService.postResumeNotice(context)
    }
}
