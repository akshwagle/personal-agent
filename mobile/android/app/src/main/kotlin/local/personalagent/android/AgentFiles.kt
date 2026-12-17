package local.personalagent.android

import android.app.Activity
import android.content.Intent
import android.util.Base64
import android.webkit.WebView
import android.widget.Toast
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction

private const val saveDocument = 8202
private const val maxFileBytes = 120_000
private val fileNameControls = Regex("[\\p{Cc}\\p{Cf}/\\\\:]")
private val encodedBytes = Regex("[A-Za-z0-9+/]+={0,2}")

internal class AgentFiles(private val activity: Activity) {
    private data class Export(val name: String, val mimeType: String, val content: ByteArray)

    private var pending: Export? = null

    fun bind(view: WebView, endpoint: AgentOrigin, current: () -> Boolean) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) return
        WebViewCompat.addWebMessageListener(view, "PersonalAgentAndroidFiles", setOf(endpoint.url)) { _, message, sourceOrigin, isMainFrame, _ ->
            if (!isMainFrame || !current() || !endpoint.isSameOrigin(sourceOrigin.toString()) || message.type != WebMessageCompat.TYPE_STRING) return@addWebMessageListener
            val document = message.data?.let(::readExport)
            if (document == null) {
                notify("This file could not be saved by the Android app.")
                return@addWebMessageListener
            }
            if (pending == null) pick(document)
        }
    }

    fun clear() { pending = null }

    private fun readExport(payload: String): Export? {
        if (payload.length > maxFileBytes * 4 / 3 + 900) return null
        val data = try { JSONObject(payload) } catch (_: org.json.JSONException) { return null }
        if (data.length() != 3) return null
        val name = data.opt("name") as? String ?: return null
        val media = data.opt("mimeType") as? String ?: return null
        val base64 = data.opt("base64") as? String ?: return null
        if (name.isBlank() || name != name.trim() || name.startsWith('.') || name.toByteArray().size > 120 || fileNameControls.containsMatchIn(name) ||
            media !in setOf("application/octet-stream", "text/plain", "text/calendar") || (media == "text/calendar" && !name.endsWith(".ics", ignoreCase = true)) ||
            (base64.isNotEmpty() && !encodedBytes.matches(base64))) return null
        val content = try { Base64.decode(base64, Base64.NO_WRAP) } catch (_: IllegalArgumentException) { return null }
        if (content.size > maxFileBytes || Base64.encodeToString(content, Base64.NO_WRAP) != base64) return null
        val text = try {
            Charsets.UTF_8.newDecoder().onMalformedInput(CodingErrorAction.REPORT).onUnmappableCharacter(CodingErrorAction.REPORT)
                .decode(ByteBuffer.wrap(content)).toString()
        } catch (_: CharacterCodingException) { return null }
        if ('\u0000' in text || (media == "text/calendar" && !text.startsWith("BEGIN:VCALENDAR\r\n"))) return null
        val documentType = when {
            media == "text/calendar" -> media
            name.endsWith(".json", ignoreCase = true) -> "application/json"
            else -> "text/plain"
        }
        return Export(name, documentType, content)
    }

    @Suppress("DEPRECATION")
    private fun pick(document: Export) {
        val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE).setType(document.mimeType)
            .putExtra(Intent.EXTRA_TITLE, document.name)
        pending = document
        try { activity.startActivityForResult(intent, saveDocument) } catch (_: android.content.ActivityNotFoundException) {
            pending = null
            notify("No document picker is available.")
        }
    }

    fun result(requestCode: Int, resultCode: Int, data: Intent?): Boolean {
        if (requestCode != saveDocument) return false
        val document = pending
        pending = null
        val destination = data?.data
        if (resultCode != Activity.RESULT_OK || document == null || destination?.scheme != "content") return true
        Thread {
            val saved = try {
                activity.contentResolver.openOutputStream(destination, "wt")?.use { it.write(document.content); true } ?: false
            } catch (_: Exception) { false }
            activity.runOnUiThread { notify(if (saved) "File saved." else "The file could not be saved.") }
        }.start()
        return true
    }

    private fun notify(text: String) = Toast.makeText(activity, text, Toast.LENGTH_LONG).show()
}
