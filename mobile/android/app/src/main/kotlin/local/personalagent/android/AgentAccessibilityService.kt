package local.personalagent.android

import android.accessibilityservice.AccessibilityService
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo

/**
 * Works inside apps the owner attached: [readVisibleText] lists what is on screen and [perform] taps, types, scrolls or
 * goes back. Both obey [policy] and [actions]; a step that needs the owner's confirmation is returned, never run.
 * With nothing attached it does nothing.
 */
class AgentAccessibilityService : AccessibilityService() {
    override fun onServiceConnected() { instance = this }
    override fun onUnbind(intent: android.content.Intent?): Boolean { if (instance === this) instance = null; return super.onUnbind(intent) }
    override fun onAccessibilityEvent(event: AccessibilityEvent?) = Unit
    override fun onInterrupt() = Unit

    /** The window in front, with its tree brought up to date. The service only listens for window changes, so a cached tree can be stale. */
    private fun freshRoot(): AccessibilityNodeInfo? = rootInActiveWindow?.also { it.refresh() }

    fun foregroundPackage(): String? = rootInActiveWindow?.packageName?.toString()

    /** The visible text of the app in front, or null when the owner has not attached it. */
    fun readVisibleText(): List<String>? {
        val root = freshRoot() ?: return null
        val pkg = root.packageName?.toString() ?: return null
        if (!policy.mayRead(pkg)) return null
        val found = mutableListOf<ScreenText>()
        fun walk(node: AccessibilityNodeInfo, depth: Int) {
            if (depth > 40) return
            val text = (node.text ?: node.contentDescription)?.toString()
            if (!text.isNullOrBlank()) found += ScreenText(text, node.isPassword)
            for (i in 0 until node.childCount) node.getChild(i)?.let { walk(it, depth + 1) }
        }
        walk(root, 0)
        return policy.keep(found)
    }

    /** Runs one step in the app in front when [actions] allows it. A held step is returned so the owner can confirm it. */
    fun perform(action: ScreenAction, confirmed: Boolean = false, expectedPackage: String? = null): ActionResult {
        val root = freshRoot() ?: return ActionResult.Failed("No app is in front.")
        val pkg = root.packageName?.toString() ?: return ActionResult.Failed("No app is in front.")
        // The window is read again here, so check it is still the app the run was started for.
        if (expectedPackage != null && pkg != expectedPackage) return ActionResult.Failed("Another app is in front, so nothing was tapped.")
        when (val decision = actions.decide(pkg, action)) {
            is ActionDecision.Deny -> return ActionResult.Failed(decision.reason)
            is ActionDecision.Confirm -> if (!confirmed) return ActionResult.NeedsConfirm(decision.reason)
            ActionDecision.Allow -> Unit
        }
        val done = when (action) {
            is ScreenAction.Click -> root.findAccessibilityNodeInfosByText(action.label).filter { matchesRole(it, action.role) }.firstNotNullOfOrNull { clickable(it) }
                ?.performAction(AccessibilityNodeInfo.ACTION_CLICK) ?: false
            is ScreenAction.Type -> {
                val field = root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)
                if (field == null || field.isPassword) false else field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT,
                    android.os.Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, action.text) })
            }
            ScreenAction.Scroll -> scrollable(root)?.performAction(AccessibilityNodeInfo.ACTION_SCROLL_FORWARD) ?: false
            ScreenAction.Back -> performGlobalAction(GLOBAL_ACTION_BACK)
        }
        return if (done) ActionResult.Done else ActionResult.Failed("That step did not work on this screen.")
    }

    /**
     * Runs [steps] one after another in [target], through the same loop the tests cover. The loop stops when [stop] is called
     * on the returned loop, asks [confirm] for steps the policy holds, and a step does not run if another app is in front.
     * This never opens an app: the owner (or [AppLauncher], for a command) has to have it in front already.
     */
    fun runFor(target: String, steps: List<ScreenAction>, loop: ActionLoop = newLoop(target), confirm: (ScreenAction, String) -> Boolean): LoopOutcome =
        loop.run(steps, confirm)

    fun newLoop(target: String): ActionLoop =
        ActionLoop(TargetedDriver(target, { rootInActiveWindow?.packageName?.toString() }, ScreenDriver { action, confirmed -> perform(action, confirmed, target) }))

    private fun matchesRole(node: AccessibilityNodeInfo, role: String?): Boolean {
        val type = node.className?.toString() ?: return role == null
        return when (role) {
            null, "link", "item", "text" -> true
            "button" -> type.endsWith("Button")
            "field" -> type.endsWith("EditText")
            "switch" -> type.endsWith("Switch") || type.endsWith("CheckBox")
            "tab" -> type.contains("Tab")
            else -> false
        }
    }

    private fun clickable(node: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        var current: AccessibilityNodeInfo? = node
        repeat(6) { if (current?.isClickable == true) return current; current = current?.parent }
        return null
    }

    private fun scrollable(node: AccessibilityNodeInfo): AccessibilityNodeInfo? {
        if (node.isScrollable) return node
        for (i in 0 until node.childCount) node.getChild(i)?.let { scrollable(it)?.let { found -> return found } }
        return null
    }

    companion object {
        @Volatile var instance: AgentAccessibilityService? = null
        @Volatile var policy: ScreenReadPolicy = ScreenReadPolicy(emptySet())
        @Volatile var actions: ScreenActionPolicy = ScreenActionPolicy(policy)

        /** Sets the apps the owner attached, and which of them move money. Both policies change together. */
        fun attach(packages: Set<String>, moneyPackages: Set<String> = emptySet()) {
            policy = ScreenReadPolicy(packages)
            actions = ScreenActionPolicy(policy, moneyPackages)
        }
    }
}

sealed class ActionResult {
    object Done : ActionResult()
    data class NeedsConfirm(val reason: String) : ActionResult()
    data class Failed(val reason: String) : ActionResult()
}
