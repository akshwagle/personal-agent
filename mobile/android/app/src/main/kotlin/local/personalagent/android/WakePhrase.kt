package local.personalagent.android

import java.util.Locale

/** Pure helpers for the "Hey Baby" wake phrase. Kept free of Android APIs so they run in JVM unit tests. */
internal object WakePhrase {
    val grammar: List<String> = listOf("hey baby", "hey babe")
    const val maxCommand = 3000
    private val wakeWords = Regex("(^| )hey (baby|babe)( |$)")
    private val leadingWake = Regex("^\\s*(?:(?:hey|hi)[\\s,.!-]+(?:baby|babe)\\b[\\s,.:;!?-]*)+", RegexOption.IGNORE_CASE)
    private val uuid = Regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$")

    fun normalize(text: String): String = text.lowercase(Locale.ROOT)
        .replace(Regex("[^a-z0-9' ]+"), " ").replace(Regex("\\s+"), " ").trim()

    /** True when the recognized text contains the wake phrase as whole words. */
    fun matches(text: String): Boolean = wakeWords.containsMatchIn(normalize(text))

    /** Removes a repeated wake phrase from the start of a command and returns null for empty commands. */
    fun command(text: String?): String? {
        if (text == null) return null
        val cleaned = text.replace(Regex("[\\u0000-\\u001F\\u007F]"), " ").replace(leadingWake, "").trim()
        if (cleaned.isEmpty() || normalize(cleaned).isEmpty()) return null
        return cleaned
    }

    /** Builds the Vosk grammar JSON, including the unknown-word token so other speech is rejected. */
    fun grammarJson(): String = (grammar + "[unk]").joinToString(prefix = "[", postfix = "]", separator = ",") { "\"$it\"" }

    fun validUtterance(id: String?): Boolean = id != null && uuid.matches(id)
}
