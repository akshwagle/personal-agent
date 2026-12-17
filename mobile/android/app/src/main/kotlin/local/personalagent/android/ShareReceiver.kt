package local.personalagent.android

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import android.widget.Toast

/** Text shared from another app. It is untrusted: bounded, cleaned, kept in memory only and never run by the app. */
object SharedText {
    const val LIMIT = 2_800
    // Control characters other than a new line or tab, and the ones that reorder how text is shown.
    private val hidden = Regex("[\\p{Cc}&&[^\\n\\t]]|[\\u200E\\u200F\\u202A-\\u202E\\u2066-\\u2069]")
    private var waiting: String? = null

    fun parse(action: String?, type: String?, text: CharSequence?): String? {
        if (action != "android.intent.action.SEND" || type?.substringBefore(';')?.trim() != "text/plain" || text == null) return null
        val clean = text.subSequence(0, minOf(text.length, LIMIT * 2)).toString()
            .replace("\r\n", "\n").replace(hidden, "").trim().take(LIMIT)
        return clean.dropLastWhile(Char::isHighSurrogate).ifEmpty { null }
    }

    @Synchronized fun offer(text: String) { waiting = text }
    @Synchronized fun take(): String? = waiting.also { waiting = null }
}

/** The system share sheet's entry. It only hands the text to the app, which puts it in the composer. Files are not read. */
class ShareReceiver : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val text = try {
            SharedText.parse(intent.action, intent.type, intent.getCharSequenceExtra(Intent.EXTRA_TEXT))
        } catch (_: RuntimeException) { null } // An extra this app cannot unpack.
        if (text == null) Toast.makeText(this, "Share text or a link. Files can’t be added yet.", Toast.LENGTH_LONG).show()
        else {
            SharedText.offer(text)
            startActivity(Intent(this, MainActivity::class.java)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
        }
        finish()
    }
}
