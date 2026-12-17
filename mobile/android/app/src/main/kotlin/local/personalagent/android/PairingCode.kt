package local.personalagent.android

import java.net.URI
import java.net.URLDecoder
import java.util.Locale

private val signalHost = Regex("[a-z0-9.-]{1,200}|\\[[0-9a-f:]{2,45}]")

/**
 * The code the Mac shows (pa2://pair?s=…&e=…). The app only needs the signal server's origin, for the page's
 * security policy; the page itself checks the whole code and keeps the pairing.
 */
internal object PairingCode {
    /** What the owner reads before a pa2 link is used. */
    fun confirmation(origin: String, replacing: Boolean): String =
        "Continue only if you just made this code on your own Mac.\n\nConnection server: ${origin.removePrefix("https://")}\n\n" +
            "Commands not yet sent from this phone will be discarded." +
            if (replacing) " It replaces the Mac this phone uses now." else ""

    fun signalOrigin(input: String, now: Long = System.currentTimeMillis()): String? = try {
        val code = URI(input.trim().takeIf { it.length <= 600 }.orEmpty())
        val query = code.rawQuery.orEmpty().split('&').associate {
            it.substringBefore('=') to URLDecoder.decode(it.substringAfter('=', ""), "UTF-8")
        }
        val server = if (code.scheme == "pa2" && code.host == "pair") query["s"]?.let(::httpsUri) else null
        val host = server?.host?.lowercase(Locale.ROOT)
        if (server == null || host == null || !signalHost.matches(host) || (query["e"]?.toLongOrNull() ?: 0) <= now) null
        else if (server.effectivePort == 443) "https://$host" else "https://$host:${server.effectivePort}"
    } catch (_: Exception) {
        null
    }
}

/**
 * The signal server in use. A new code's server is used for the page's policy at once, and kept only when the page
 * accepts the code, so a refused code leaves the working pairing as it was.
 */
internal class SignalChoice(saved: String?) {
    var saved = saved
        private set
    private var offered: String? = null
    val current get() = offered ?: saved

    fun offer(origin: String) { offered = origin }

    /** The page's answer to a code, as evaluateJavascript reports it. */
    fun answer(result: String): Boolean {
        val accepted = result == "\"ok\""
        if (accepted) saved = current
        offered = null
        return accepted
    }

    fun clear() {
        saved = null
        offered = null
    }
}
