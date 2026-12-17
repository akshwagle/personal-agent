package local.personalagent.android

/** The phone page files packaged in the app (assets/phone-shell), served at the asset origin. */
internal object PhonePages {
    private val files = listOf("index.html", "app.js", "relay.js", "relay-ui.js", "local-store.js", "link-frames.js", "direct-link.js",
        "drawer.js", "reach.js", "app.css", "drawer.css", "manifest.webmanifest", "icon.svg",
        "plugins-view.js", "plugins.css", "conversation.js", "conversation.css", "completion-notice.js") + listOf("gmail", "calendar", "drive", "slack", "github").map { "assets/plugins/$it.svg" }

    /** The file name and content type for a path without its leading slash, or null. */
    fun file(path: String): Pair<String, String>? {
        val name = path.ifEmpty { "index.html" }.takeIf { it in files } ?: return null
        return name to when (name.substringAfterLast('.')) {
            "html" -> "text/html"
            "js" -> "text/javascript"
            "css" -> "text/css"
            "svg" -> "image/svg+xml"
            else -> "application/manifest+json"
        }
    }

    /** The same policy the Mac builds with mobilePagePolicy: only the app's own files and the paired signal server. */
    fun policy(signal: String?): String {
        val connect = if (signal == null) "" else " $signal ${signal.replaceFirst("https:", "wss:")}"
        return "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'$connect; img-src 'self'; " +
            "manifest-src 'self'; worker-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'"
    }
}
