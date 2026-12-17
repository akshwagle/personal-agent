package local.personalagent.android

/**
 * Nothing on this phone opens another app by itself. A launch needs the id of a command the owner gave; no id, no launch.
 * [AppLauncher] is the only place that starts another app, so there is one place to read and one place to test.
 */
object LaunchGuard {
    private val commandId = Regex("^[A-Za-z0-9_-]{8,64}$")
    fun allow(commandId: String?): Boolean = commandId != null && this.commandId.matches(commandId)
}

class AppLauncher(private val start: (String) -> Boolean, private val note: (String) -> Unit) {
    private val packageName = Regex("^[A-Za-z][A-Za-z0-9_]*(\\.[A-Za-z0-9_]+)+$")

    /** Opens [pkg] for the command [commandId]. Returns false, and starts nothing, when the id is missing or the app is off limits. */
    fun open(pkg: String, commandId: String?): Boolean {
        if (!LaunchGuard.allow(commandId) || !packageName.matches(pkg) || pkg in ScreenReadPolicy.never) return false
        if (!start(pkg)) return false
        note("$commandId opened $pkg")
        return true
    }
}

/** A step runs only in the app it was meant for. If another app came to the front, the step does not run. */
object ForegroundGuard {
    fun check(target: String, foreground: String?): String? = when {
        foreground == null -> "No app is in front."
        foreground != target -> "Another app is in front, so nothing was tapped."
        else -> null
    }
}

/** Wraps a screen driver so each step first checks that [target] is the app in front. */
class TargetedDriver(private val target: String, private val foreground: () -> String?, private val inner: ScreenDriver) : ScreenDriver {
    override fun perform(action: ScreenAction, confirmed: Boolean): ActionResult {
        ForegroundGuard.check(target, foreground())?.let { return ActionResult.Failed(it) }
        return inner.perform(action, confirmed)
    }
}

/** The one place that starts another app. Doctor allows this file and flags any other source that does the same. */
fun contextStarter(context: android.content.Context): (String) -> Boolean = { pkg ->
    val intent = context.packageManager.getLaunchIntentForPackage(pkg)?.addFlags(android.content.Intent.FLAG_ACTIVITY_NEW_TASK)
    if (intent == null) false else try { context.startActivity(intent); true } catch (_: RuntimeException) { false }
}
