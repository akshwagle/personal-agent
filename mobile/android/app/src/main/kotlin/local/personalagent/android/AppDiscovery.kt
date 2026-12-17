package local.personalagent.android

/** One entry point an app exposes to other apps, as the package manager reports it. */
data class IntentInfo(val action: String, val scheme: String?, val host: String?, val exported: Boolean)

/** One thing the agent can do in a phone app. Same shape as the tools on the Mac (kind, money, irreversible, needsFront). */
data class AppTool(val name: String, val description: String, val kind: String, val money: Boolean, val irreversible: Boolean, val needsFront: Boolean)

object AppDiscovery {
    private const val MAX_TOOLS = 25
    private val moneyWords = Regex("""\b(pay|buy|order|checkout|purchase|transfer|book|subscribe|donate|tip)\b""", RegexOption.IGNORE_CASE)
    private val irreversibleWords = Regex("""\b(send|delete|remove|post|publish|cancel|erase|reply|forward|share)\b""", RegexOption.IGNORE_CASE)

    private fun slug(text: String): String = text.lowercase().replace(Regex("[^a-z0-9]+"), "_").trim('_').take(40)

    /**
     * The tools for one app. Every app gets reading the screen, scrolling, going back, tapping and typing (through the
     * Accessibility service the owner switched on). Exported links the app handles become read tools that need it in front,
     * and its shortcuts become act tools. An intent that is not exported is never offered. In a money app every tool is flagged.
     */
    fun toolsFor(pkg: String, label: String, intents: List<IntentInfo>, shortcuts: List<String>, money: Boolean): List<AppTool> {
        val tools = linkedMapOf<String, AppTool>()
        fun add(tool: AppTool) { if (tools.size < MAX_TOOLS && tool.name !in tools) tools[tool.name] = tool.copy(money = tool.money || money) }
        add(AppTool("read_screen", "Read the text on screen in $label.", "read", false, false, false))
        add(AppTool("scroll", "Scroll the screen in $label.", "read", false, false, false))
        add(AppTool("go_back", "Go back one screen in $label.", "read", false, false, false))
        add(AppTool("tap", "Tap a control in $label by its visible text.", "act", false, false, false))
        add(AppTool("type_text", "Type into the focused field in $label.", "act", false, false, false))
        // Bringing an app to the front happens only for a command the owner gave; the phone refuses without a command id.
        add(AppTool("open_app", "Open $label (only for a command you gave).", "read", false, false, true))
        for (intent in intents.filter { it.exported && it.action == "android.intent.action.VIEW" && !it.scheme.isNullOrBlank() }) {
            val scheme = slug(intent.scheme!!)
            if (scheme.isNotEmpty()) add(AppTool("open_${scheme}_link", "Open a $scheme link in $label.", "read", false, false, true))
        }
        for (shortcut in shortcuts) {
            val name = slug(shortcut)
            if (name.isEmpty()) continue
            add(AppTool("shortcut_$name", "Run the $label shortcut \"${shortcut.take(60).replace(Regex("[\\p{Cc}\"]"), " ")}\".", "act",
                moneyWords.containsMatchIn(shortcut), irreversibleWords.containsMatchIn(shortcut), true))
        }
        return tools.values.toList()
    }
}
