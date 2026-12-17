package local.personalagent.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** adb shell am broadcast -a local.personalagent.android.DEBUG_VOICE --es text "..." -p local.personalagent.android */
class DebugVoiceReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        VoiceRunner.of(context).typed(intent.getStringExtra("text") ?: return)
    }
}
