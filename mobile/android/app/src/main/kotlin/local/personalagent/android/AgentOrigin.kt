package local.personalagent.android

import java.net.URI

private val localTask = Regex("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", RegexOption.IGNORE_CASE)
internal val inboxEvent = Regex("[0-9a-z_-]{1,120}", RegexOption.IGNORE_CASE)

/** The screens the page can be opened on. */
internal enum class AgentTab(val route: String) {
    COMMAND("command"), TASKS("today"), INBOX("inbox"), PLUGINS("plugins"), SETTINGS("settings")
}

/** The one origin the app shows and gives its native bridges to: the page files packaged inside the app. */
internal object AgentOrigin {
    private const val host = "appassets.androidplatform.net"
    const val url = "https://$host"

    fun isSameOrigin(input: String): Boolean {
        val candidate = httpsUri(input) ?: return false
        return host.equals(candidate.host, ignoreCase = true) && candidate.effectivePort == 443
    }

    fun permitsPage(input: String): Boolean {
        val candidate = httpsUri(input) ?: return false
        if (!isSameOrigin(input) || candidate.rawPath !in setOf("", "/") || candidate.rawFragment != null) return false
        val query = candidate.rawQuery ?: return true
        val parts = query.split('=', limit = 2)
        if (parts.size != 2) return false
        return when (parts[0]) {
            "view" -> AgentTab.entries.any { it.route == parts[1] }
            "task" -> localTask.matches(parts[1])
            "event" -> inboxEvent.matches(parts[1])
            else -> false
        }
    }

    fun page(tab: AgentTab) = "$url/?view=${tab.route}"

    fun task(id: String): String? = if (localTask.matches(id)) "$url/?task=$id" else null

    fun event(id: String): String? = if (inboxEvent.matches(id)) "$url/?event=$id" else null

    fun detail(input: String?, deviceId: String?, savedDeviceId: String?): String? =
        input?.takeIf { deviceId != null && deviceId == savedDeviceId && permitsPage(it) &&
            (it.startsWith("$url/?event=") || it.startsWith("$url/?task=")) }
}

internal val URI.effectivePort get() = if (port == -1) 443 else port

internal fun httpsUri(input: String): URI? = try {
    val uri = URI(input)
    uri.takeIf {
        it.scheme.equals("https", ignoreCase = true) && !it.isOpaque && it.host != null && it.rawUserInfo == null &&
            it.effectivePort in 1..65_535
    }
} catch (_: java.net.URISyntaxException) {
    null
}
