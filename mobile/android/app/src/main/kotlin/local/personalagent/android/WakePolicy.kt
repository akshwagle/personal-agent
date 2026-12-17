package local.personalagent.android

/** When Hey Baby may keep the microphone open: switched on, no battery saver, and at least 15 % battery. */
object WakePolicy {
    private const val minimumPercent = 15

    /** A negative [batteryPercent] means the phone reported no level. */
    fun shouldListen(powerSave: Boolean, batteryPercent: Int, enabled: Boolean): Boolean =
        enabled && !powerSave && batteryPercent !in 0 until minimumPercent

    /** Whether the listening service is in the foreground afterwards. One that already is stays untouched. */
    fun enterForeground(already: Boolean, start: () -> Boolean, refused: () -> Unit): Boolean =
        already || start().also { if (!it) refused() }
}
