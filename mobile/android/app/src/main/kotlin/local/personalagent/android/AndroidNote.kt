package local.personalagent.android

import org.json.JSONObject
import java.security.MessageDigest

private val noteUuid = Regex("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")
private val noteDeviceId = Regex("[A-Za-z0-9_-]{1,80}")
private val noteSha256 = Regex("[a-f0-9]{64}")
private val titleControls = Regex("[\\p{Cc}\\p{Cf}]")
private const val hex = "0123456789abcdef"
private const val maxNoteLeaseMs = 60_000L

internal const val maxAndroidNoteMessage = 52_000
internal const val androidNotesEntry = "notes"
internal const val maxAndroidNotes = 32

private fun javascriptSpace(char: Char): Boolean = char in '\t'..'\r' || char in '\u2000'..'\u200a' ||
    char in " \u00a0\u1680\u2028\u2029\u202f\u205f\u3000\ufeff"

internal class AndroidNote private constructor(val taskId: String, val deviceId: String, val title: String, val text: String, val digest: String) {
    fun matches(other: AndroidNote): Boolean = taskId == other.taskId && deviceId == other.deviceId && title == other.title &&
        text == other.text && digest == other.digest

    fun receipt(): JSONObject = JSONObject().put("taskId", taskId).put("digest", digest).put("saved", true)

    fun view(): JSONObject = JSONObject().put("taskId", taskId).put("title", title).put("text", text).put("digest", digest)

    fun stored(): JSONObject = view().put("deviceId", deviceId)

    companion object {
        fun parse(value: JSONObject): AndroidNote? {
            val taskId = value.opt("taskId") as? String ?: return null
            val deviceId = value.opt("deviceId") as? String ?: return null
            val title = value.opt("title") as? String ?: return null
            val text = value.opt("text") as? String ?: return null
            val digest = value.opt("digest") as? String ?: return null
            val encoder = Charsets.UTF_8.newEncoder()
            if (!noteUuid.matches(taskId) || !noteDeviceId.matches(deviceId) || title.length !in 1..120 ||
                javascriptSpace(title.first()) || javascriptSpace(title.last()) || titleControls.containsMatchIn(title) ||
                text.length !in 1..8000 || text.all(::javascriptSpace) || '\u0000' in text ||
                !encoder.canEncode(title) || !encoder.canEncode(text) || text.toByteArray().size > 8000 ||
                !noteSha256.matches(digest) || digest != androidNoteDigest(taskId, deviceId, title, text)) return null
            return AndroidNote(taskId, deviceId, title, text, digest)
        }
    }
}

internal class AndroidNoteSave private constructor(val note: AndroidNote, private val expiresAt: Long) {
    fun current(now: Long): Boolean = expiresAt > now && expiresAt - now <= maxNoteLeaseMs

    companion object {
        fun parse(payload: JSONObject, now: Long): AndroidNoteSave? {
            val lease = payload.opt("lease") as? String ?: return null
            val expiration = payload.opt("expiresAt")
            if (payload.length() != 9 || !noteUuid.matches(lease) || (expiration !is Int && expiration !is Long)) return null
            val note = AndroidNote.parse(payload) ?: return null
            return AndroidNoteSave(note, (expiration as Number).toLong()).takeIf { it.current(now) }
        }
    }
}

internal data class AndroidNoteRead(val taskId: String, val digest: String) {
    companion object {
        fun parse(payload: JSONObject): AndroidNoteRead? {
            val id = payload.opt("taskId") as? String ?: return null
            val hash = payload.opt("digest") as? String ?: return null
            return if (payload.length() == 4 && noteUuid.matches(id) && noteSha256.matches(hash)) AndroidNoteRead(id, hash) else null
        }
    }
}

/** Matches JSON.stringify([taskId, deviceId, title, text]) for well-formed strings, independently of org.json quoting. */
internal fun androidNoteDigest(taskId: String, deviceId: String, title: String, text: String): String {
    val canonical = listOf(taskId, deviceId, title, text).joinToString(",", "[", "]") { value ->
        buildString {
            append('"')
            for (char in value) when (char) {
                '"' -> append("\\\"")
                '\\' -> append("\\\\")
                '\b' -> append("\\b")
                '\t' -> append("\\t")
                '\n' -> append("\\n")
                '\u000c' -> append("\\f")
                '\r' -> append("\\r")
                in '\u0000'..'\u001f' -> append("\\u00").append(hex[char.code shr 4]).append(hex[char.code and 15])
                else -> append(char)
            }
            append('"')
        }
    }
    return MessageDigest.getInstance("SHA-256").digest(canonical.toByteArray()).joinToString("") {
        "${hex[(it.toInt() and 255) shr 4]}${hex[it.toInt() and 15]}"
    }
}
