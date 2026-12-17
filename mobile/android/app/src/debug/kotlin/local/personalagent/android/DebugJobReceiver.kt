package local.personalagent.android

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import org.json.JSONObject
import kotlin.concurrent.thread

/**
 * Debug builds only. Lets adb hand the phone adapter one job on an emulator, so the Mac driver can be tested without the paired
 * page: adb shell am broadcast -a local.personalagent.android.DEBUG_JOB --es job '{"op":"status","app":"Fixture Shop"}'
 * The answer comes back as the broadcast result. DUMP is held by the adb shell and by no ordinary app.
 */
class DebugJobReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val text = intent.getStringExtra("job") ?: return
        val pending = goAsync()
        thread {
            val answer = try { PhoneJobExecutor(env(context)).handle(JSONObject(text)) } catch (e: Exception) { JSONObject().put("ok", false).put("code", "failed") }
            pending.setResultData(answer.toString()); pending.finish()
        }
    }

    private companion object {
        @Volatile var shared: AndroidPhoneEnv? = null
        fun env(context: Context) = shared ?: AndroidPhoneEnv(context.applicationContext).also { shared = it }
    }
}
