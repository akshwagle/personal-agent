package local.personalagent.android

/** One step the agent can take inside an app on this phone. */
sealed class ScreenAction {
    data class Click(val label: String, val role: String? = null) : ScreenAction()
    data class Type(val text: String, val intoPasswordField: Boolean) : ScreenAction()
    object Scroll : ScreenAction()
    object Back : ScreenAction()
}

sealed class ActionDecision {
    object Allow : ActionDecision()
    data class Confirm(val reason: String) : ActionDecision()
    data class Deny(val reason: String) : ActionDecision()
}

/**
 * Routine steps (search, open, add to cart, scroll) run on their own in an app the owner attached. A step that spends money,
 * sends, posts or deletes waits for the owner's confirmation, and so does every tap inside a banking or payment app.
 * Other apps, this app, system screens and password fields are never acted on.
 */
class ScreenActionPolicy(private val reach: ScreenReadPolicy, private val moneyPackages: Set<String> = emptySet()) {
    fun decide(packageName: String, action: ScreenAction): ActionDecision {
        if (!reach.mayRead(packageName)) return ActionDecision.Deny("The owner has not attached this app.")
        if (action is ScreenAction.Type && action.intoPasswordField) return ActionDecision.Deny("Passwords are never typed by the agent.")
        if (packageName in moneyPackages) return ActionDecision.Confirm("This is a money app, so each step asks.")
        if (action is ScreenAction.Click && irreversible.containsMatchIn(action.label)) return ActionDecision.Confirm("This step cannot be taken back.")
        return ActionDecision.Allow
    }

    private companion object {
        val irreversible = Regex("""\b(pay|place order|order now|buy|purchase|send|transfer|delete|remove account|confirm|submit|post|publish|book|subscribe)\b""", RegexOption.IGNORE_CASE)
    }
}
