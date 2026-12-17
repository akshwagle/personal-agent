package local.personalagent.android

import android.app.Activity
import android.app.KeyguardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.webkit.WebView
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONArray
import org.json.JSONObject

private const val deviceBridgeName = "PersonalAgentAndroidDevice"
private val deviceRequestId = Regex("[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", RegexOption.IGNORE_CASE)

/** Lets the paired settings page switch Hey Baby, open the connection dialog and see which known apps are installed. */
internal class AgentDeviceBridge(
    private val activity: Activity,
    private val wakeOn: () -> Unit,
    private val wakeOff: () -> Unit,
    private val connection: () -> Unit,
    private val wakeStatus: () -> JSONObject,
    private val pageState: (String, String) -> Unit = { _, _ -> },
    private val noteAvailable: () -> Boolean = { false },
) {
    private val vault by lazy { PairingVault.of(activity) }

    fun bind(view: WebView, endpoint: AgentOrigin, current: () -> Boolean) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        WebViewCompat.addWebMessageListener(view, deviceBridgeName, setOf(endpoint.url)) { _, message, sourceOrigin, isMainFrame, reply ->
            if (!current() || !isMainFrame || !endpoint.isSameOrigin(sourceOrigin.toString()) || message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
            val data = message.data?.takeIf { it.length <= maxAndroidNoteMessage } ?: return@addWebMessageListener
            val payload = try { JSONObject(data) } catch (_: org.json.JSONException) { return@addWebMessageListener }
            val id = payload.opt("id") as? String ?: return@addWebMessageListener
            val action = payload.opt("action") as? String ?: return@addWebMessageListener
            if (action == "save-note" || action == "read-note") {
                if (!deviceRequestId.matches(id)) return@addWebMessageListener
                val answer = noteResponse(id, action, payload)
                try { reply.postMessage(answer.toString()) } catch (_: IllegalStateException) { /* The page can retry the same task. */ }
                return@addWebMessageListener
            }
            // A notify request carries a title of up to 120 characters, which JSON escaping can lengthen.
            if (data.length > 900) return@addWebMessageListener
            if (action == "notify") {
                if (!deviceRequestId.matches(id)) return@addWebMessageListener
                val review = payload.opt("review") as? String
                val title = DevicePlugins.notice(payload.length(), payload.opt("source") as? String, payload.opt("title") as? String, review)
                    ?: return@addWebMessageListener
                showInboxNotice(activity, id, title, review)
                return@addWebMessageListener
            }
            if (action == "state") {
                if (payload.length() != 4 || !deviceRequestId.matches(id)) return@addWebMessageListener
                val reported = DevicePlugins.pageState(payload.opt("state") as? String ?: return@addWebMessageListener,
                    payload.opt("route") as? String ?: return@addWebMessageListener) ?: return@addWebMessageListener
                activity.runOnUiThread { pageState(reported.first, reported.second) }
                return@addWebMessageListener
            }
            if (payload.length() != 2 || !deviceRequestId.matches(id) || action !in DevicePlugins.actions) return@addWebMessageListener
            when (action) {
                "wake-on" -> wakeOn()
                "wake-off" -> wakeOff()
                "connection" -> connection()
            }
            val answer = JSONObject().put("id", id).put("ok", true).put("wake", wakeStatus())
                .put("apps", JSONArray(DevicePlugins.installed(::installed)))
            if (action == "share-apps") answer.put("launchable", launchable())
            reply.postMessage(answer.toString())
        }
    }

    private fun noteResponse(id: String, action: String, payload: JSONObject): JSONObject {
        val answer = JSONObject().put("id", id).put("ok", false)
        if (!noteAvailable() || activity.getSystemService(KeyguardManager::class.java)?.isDeviceLocked != false) return answer
        if (action == "save-note") {
            val request = AndroidNoteSave.parse(payload, System.currentTimeMillis()) ?: return answer
            val note = vault.saveAndroidNote(request) ?: return answer
            return answer.put("ok", true).put("receipt", note.receipt())
        }
        val request = AndroidNoteRead.parse(payload) ?: return answer
        val note = vault.readAndroidNote(request) ?: return answer
        return answer.put("ok", true).put("note", note.view())
    }

    /** The names of the apps with a launcher icon, so the owner can see what the agent could open. Names only, at most 300. */
    private fun launchable(): JSONArray {
        val manager = activity.packageManager
        val launcher = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        val names = manager.queryIntentActivities(launcher, 0)
            .filter { it.activityInfo.packageName != activity.packageName }
            .map { it.loadLabel(manager).toString().replace(Regex("[\\p{Cc}\\p{Zl}\\p{Zp}]+"), " ").trim().take(60) }
            .filter { it.isNotEmpty() }.distinct().sortedBy { it.lowercase() }.take(300)
        return JSONArray(names)
    }

    private fun installed(name: String): Boolean = try {
        activity.packageManager.getPackageInfo(name, 0); true
    } catch (_: PackageManager.NameNotFoundException) { false }
}
