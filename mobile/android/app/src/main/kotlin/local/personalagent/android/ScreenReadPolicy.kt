package local.personalagent.android

/** One piece of text on screen, and whether its field hides what is typed into it (a password). */
data class ScreenText(val text: String, val isPassword: Boolean)

/**
 * What the accessibility service may read. It reads only an app the owner attached as a plugin, never this app or the
 * system screens, and never a password field. The list starts empty, so a fresh install reads nothing.
 */
class ScreenReadPolicy(private val attachedPackages: Set<String>) {
    fun mayRead(packageName: String): Boolean = packageName in attachedPackages && packageName !in never

    fun keep(texts: List<ScreenText>): List<String> =
        texts.filter { !it.isPassword }.map { it.text.trim() }.filter { it.isNotEmpty() }.distinct().take(limit)

    companion object {
        private const val limit = 200
        val never = setOf("local.personalagent.android", "com.android.systemui", "com.android.settings", "com.samsung.android.settings")
    }
}
