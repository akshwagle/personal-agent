package local.personalagent.android

import android.content.Context
import android.os.Handler
import android.os.Looper
import android.webkit.WebView
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import org.json.JSONException
import org.json.JSONObject
import java.util.Base64
import java.util.Locale

private const val linkBridgeName = "PersonalAgentAndroidLink"
private val bridgeId = Regex("[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")
private val bridgeToken = Regex("[a-f0-9]{64}")
private val bridgeDevice = Regex("[A-Za-z0-9_-]{1,80}")

/**
 * The paired page's way to the Mac: its requests go over the app's one link. The page hands the pairing to the Keystore
 * vault here and can never read it back. Nothing here logs.
 */
internal class AgentLinkBridge(context: Context) {
    private val app = context.applicationContext
    private val vault = PairingVault.of(app)
    private val link = NativeLink.of(app)
    private val main = Handler(Looper.getMainLooper())
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private var page: JavaScriptReplyProxy? = null
    private var watching: Job? = null
    private var deviceCode: String? = null
    private var held = false
    private val onPairCode: (ActivePairing, String) -> Unit = { pairing, code ->
        main.post {
            if (vault.isCurrent(pairing)) {
                deviceCode = code
                emit(JSONObject().put("event", "pair").put("code", code))
            }
        }
    }

    private fun device(value: JSONObject): DeviceAccess? {
        val token = (value.opt("token") as? String)?.takeIf(bridgeToken::matches) ?: return null
        val id = (value.opt("deviceId") as? String)?.takeIf(bridgeDevice::matches) ?: return null
        return DeviceAccess(token, id)
    }

    fun bind(view: WebView, endpoint: AgentOrigin, current: () -> Boolean) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        page = null
        link.onPairCode = onPairCode
        WebViewCompat.addWebMessageListener(view, linkBridgeName, setOf(endpoint.url)) { _, message, sourceOrigin, isMainFrame, reply ->
            if (!current() || !isMainFrame || !endpoint.isSameOrigin(sourceOrigin.toString()) || message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
            val data = message.data?.takeIf { it.length <= 400_000 } ?: return@addWebMessageListener
            val payload = try { JSONObject(data) } catch (_: JSONException) { return@addWebMessageListener }
            val id = (payload.opt("id") as? String)?.takeIf(bridgeId::matches) ?: return@addWebMessageListener
            page = reply
            handle(id, payload, reply)
        }
    }

    private fun handle(id: String, payload: JSONObject, reply: JavaScriptReplyProxy) {
        val answer = JSONObject().put("id", id)
        fun send(ok: Boolean) { try { reply.postMessage(answer.put("ok", ok).toString()) } catch (_: IllegalStateException) { /* The page is gone. */ } }
        // Handled in the order received, so a request after "save" already uses the saved pairing.
        when (payload.opt("action")) {
            "request" -> scope.launch {
                try {
                    val headers = payload.optJSONObject("headers") ?: JSONObject()
                    val path = payload.getString("path")
                    require(path.startsWith("/api/"))
                    val response = link.request(payload.getString("method"), path,
                        (payload.opt("body") as? String)?.let(Base64.getDecoder()::decode),
                        headers.keys().asSequence().associateWith(headers::getString),
                        payload.optLong("timeout", 15_000).coerceIn(1_000, 130_000))
                    answer.put("status", response.status).put("headers", JSONObject(response.headers))
                        .put("body", Base64.getEncoder().encodeToString(response.body))
                    send(true)
                } catch (_: LinkException) { send(false) }
                catch (_: JSONException) { send(false) }
                catch (_: IllegalArgumentException) { send(false) }
            }
            "save" -> {
                val record = payload.optJSONObject("record")
                val parsed = record?.let {
                    LinkSecrets.parse(it.opt("signalUrl") as? String, it.opt("pairId") as? String, it.opt("token") as? String,
                        it.opt("key") as? String, it.opt("hello") as? String)
                }
                val migration = payload.opt("migration") == true
                val legacy = payload.optJSONObject("device")?.takeIf { migration }?.let(::device)
                val saved = parsed != null && (!payload.has("device") || legacy != null) &&
                    vault.save(parsed, record?.optJSONObject("counters"), replace = !migration, legacyDevice = legacy)
                if (saved) {
                    answer.put("deviceId", vault.device()?.deviceId ?: JSONObject.NULL)
                    deviceCode = null
                    VoiceRunner.pairingChanged(app)
                    link.reset()
                }
                send(saved)
            }
            "status" -> {
                val linked = vault.load() != null
                answer.put("linked", linked).put("managed", vault.usesNativeSelection())
                    .put("state", if (linked) link.state.value.name.lowercase() else "offline")
                    .put("peerSeenAt", if (linked) link.peerSeenAt() ?: JSONObject.NULL else JSONObject.NULL)
                    .put("deviceId", if (linked) vault.device()?.deviceId ?: JSONObject.NULL else JSONObject.NULL)
                send(true)
                deviceCode?.let { emit(JSONObject().put("event", "pair").put("code", it)) }
                watch()
            }
            "device" -> {
                val saved = device(payload)?.let(vault::saveDevice) == true
                if (saved) { deviceCode = null; VoiceRunner.pairingChanged(app) }
                send(saved)
            }
            "forget" -> {
                send(forget())
            }
            "forget-device" -> {
                val expected = (payload.opt("deviceId") as? String)?.takeIf(bridgeDevice::matches)
                val cleared = (!payload.has("deviceId") || expected != null) && vault.clearDevice(expected)
                if (cleared) { deviceCode = null; VoiceRunner.pairingChanged(app) }
                send(cleared)
            }
            else -> send(false)
        }
    }

    private fun emit(event: JSONObject) {
        try { page?.postMessage(event.toString()) } catch (_: IllegalStateException) { /* The page is gone. */ }
    }

    private fun watch() {
        watching?.cancel()
        watching = scope.launch {
            link.reachabilityChanges.collect { state ->
                emit(JSONObject().put("event", "state").put("state", state.name.lowercase())
                    .put("peerSeenAt", link.peerSeenAt() ?: JSONObject.NULL))
            }
        }
    }

    /** The link stays up while the app is in front, as the page's own link did. */
    fun resume() {
        if (!held) { held = true; link.retain() }
        link.check()
    }

    fun pause() {
        if (held) { held = false; link.release() }
    }

    /** Forget pairing: the secrets and anything waiting to be sent go with it. */
    fun savedSignal(): String? = vault.load()?.signalUrl?.let(::httpsUri)?.let { server ->
        val host = server.host.lowercase(Locale.ROOT)
        if (server.effectivePort == 443) "https://$host" else "https://$host:${server.effectivePort}"
    }

    fun usesNativeSelection(): Boolean = vault.usesNativeSelection()

    fun forget(): Boolean {
        if (!vault.clear()) return false
        deviceCode = null
        VoiceRunner.pairingChanged(app)
        link.reset()
        return true
    }

    fun close() {
        pause()
        page = null
        // A newer activity may have bound the shared link since.
        if (link.onPairCode === onPairCode) link.onPairCode = { _, _ -> }
        scope.cancel()
    }
}
