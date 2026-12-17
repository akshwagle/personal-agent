package local.personalagent.android

import kotlin.math.roundToInt

/**
 * Only the five services below are looked up on their own. The list of launchable apps is read only when the owner
 * taps "Show my phone apps on my Mac", and only app names leave the phone.
 */
object DevicePlugins {
    val packages = mapOf(
        "com.google.android.gm" to "gmail",
        "com.google.android.calendar" to "calendar",
        "com.google.android.apps.docs" to "drive",
        "com.Slack" to "slack",
        "com.github.android" to "github",
    )

    /** "share-apps" lists the launchable apps, and the page only sends it when the owner taps the button for it. */
    val actions = setOf("status", "wake-on", "wake-off", "connection", "share-apps")

    private val noticeSources = packages.values.toSet() + setOf("chat", "files", "system")

    /**
     * The text of a "notify" request from the paired page, or null unless it has a known source, a short title and exactly
     * 4 keys, or 5 with the task to review.
     */
    fun notice(keys: Int, source: String?, title: String?, review: String? = null): String? {
        if (keys != (if (review == null) 4 else 5) || (review != null && AgentOrigin.task(review) == null) ||
            source !in noticeSources || title == null || title.length > 120) return null
        return title.replace(Regex("[\\p{Cc}\\p{Zl}\\p{Zp}]+"), " ").trim().ifEmpty { null }
    }

    /** There is never an Approve button: approving needs the exact details, which are only on the task. */
    fun noticeActions(review: String?): List<String> = if (review == null) emptyList() else listOf("Review")

    /** The WebView's text size in percent for the phone's font size setting, which Android allows up to 200 %. */
    fun textZoom(fontScale: Float): Int = (fontScale * 100).roundToInt().coerceIn(85, 200)

    private val pageStates = setOf("online", "offline", "muted", "")

    /** Accepts a state report from the paired page only when both values are known ones. */
    fun pageState(state: String, route: String): Pair<String, String>? =
        if (state in pageStates && AgentTab.entries.any { it.route == route }) state to route else null

    fun installed(isInstalled: (String) -> Boolean): List<String> =
        packages.filterKeys(isInstalled).values.sorted()
}
