package local.personalagent.android

import java.time.Instant
import org.json.JSONArray
import org.json.JSONObject

/** One app on one device and how the agent reaches it. Holds only non-secret facts; `tokenRef` is a keychain name on the Mac, never a token. */
data class ConnectionRecord(
    val id: String, val appKey: String, val device: String, val adapter: String?, val status: String,
    val requirements: List<Requirement>, val answers: Map<String, String>, val tokenRef: String?,
    val updatedAt: String, val updatedBy: String, val generation: Int, val revoked: Boolean,
) {
    data class Requirement(val key: String, val kind: String, val label: String, val done: Boolean, val code: String?, val url: String? = null)
}

/** Records kept in a file the app owns. Merging follows the Mac's rules: higher generation, then a revoke, then the later write, then the Mac. */
class ConnectionStore(private val read: () -> String?, private val write: (String) -> Unit) {
    fun all(): List<ConnectionRecord> = read()?.let(::parse) ?: emptyList()

    /** Merge records from the other device. Returns the ids that changed here. */
    fun apply(remote: List<ConnectionRecord>): List<String> {
        val mine = all().associateBy { it.id }.toMutableMap()
        val changed = mutableListOf<String>()
        for (item in remote) {
            val current = mine[item.id]
            val winner = if (current == null) item else merge(current, item)
            if (current == null || winner !== current) { mine[item.id] = winner; changed += item.id }
        }
        if (changed.isNotEmpty()) write(toJson(mine.values.sortedBy { it.id }).toString())
        return changed
    }

    companion object {
        private val fields = setOf("id", "appKey", "device", "adapter", "status", "requirements", "answers", "tokenRef", "updatedAt", "updatedBy", "generation", "revoked")
        private val statuses = setOf("none", "needs-you", "connecting", "connected", "refused", "failed")
        private val devices = setOf("mac", "phone")
        private val kinds = setOf("os-permission", "sign-in", "question", "terms")
        private val secretName = Regex("^[a-z0-9][a-z0-9._-]{0,63}$")

        fun merge(a: ConnectionRecord, b: ConnectionRecord): ConnectionRecord {
            if (a.generation != b.generation) return if (a.generation > b.generation) a else b
            if (a.revoked != b.revoked) return if (a.revoked) a else b
            val timeA = Instant.parse(a.updatedAt); val timeB = Instant.parse(b.updatedAt)
            if (timeA != timeB) return if (timeA.isAfter(timeB)) a else b
            if (a.updatedBy != b.updatedBy) return if (a.updatedBy == "mac") a else b
            return a
        }

        /** Parses a list of records. A record with an unknown field (a token, say) or a bad value is dropped, never repaired. */
        fun parse(text: String): List<ConnectionRecord> = try {
            val array = JSONArray(text)
            (0 until array.length()).mapNotNull { runCatching { one(array.getJSONObject(it)) }.getOrNull() }
        } catch (_: Exception) { emptyList() }

        private fun one(json: JSONObject): ConnectionRecord? {
            if (json.keys().asSequence().any { it !in fields }) return null
            val appKey = json.getString("appKey"); val device = json.getString("device")
            if (device !in devices || json.getString("id") != "$appKey@$device") return null
            val status = json.getString("status"); if (status !in statuses) return null
            val tokenRef = if (json.isNull("tokenRef")) null else json.getString("tokenRef")
            if (tokenRef != null && !secretName.matches(tokenRef)) return null
            val updatedBy = json.getString("updatedBy"); if (updatedBy !in devices) return null
            Instant.parse(json.getString("updatedAt"))
            val answersJson = json.getJSONObject("answers")
            val answers = answersJson.keys().asSequence().associateWith { answersJson.getString(it) }
            if (answers.values.any { it.length > 300 }) return null
            val reqs = json.getJSONArray("requirements")
            val requirements = (0 until reqs.length()).map {
                val r = reqs.getJSONObject(it)
                if (r.getString("kind") !in kinds) return null
                val url = r.optString("url").ifEmpty { null }
                if (url != null && (url.length > 1000 || !Regex("^https://\\S+$").matches(url))) return null
                ConnectionRecord.Requirement(r.getString("key"), r.getString("kind"), r.getString("label"), r.getBoolean("done"), r.optString("code").ifEmpty { null }, url)
            }
            return ConnectionRecord(json.getString("id"), appKey, device, if (json.isNull("adapter")) null else json.getString("adapter"), status,
                requirements, answers, tokenRef, json.getString("updatedAt"), updatedBy, json.getInt("generation"), json.getBoolean("revoked"))
        }

        fun toJson(records: Collection<ConnectionRecord>): JSONArray = JSONArray().also { array ->
            for (r in records) array.put(JSONObject()
                .put("id", r.id).put("appKey", r.appKey).put("device", r.device).put("adapter", r.adapter ?: JSONObject.NULL).put("status", r.status)
                .put("requirements", JSONArray().also { list -> r.requirements.forEach { q -> list.put(JSONObject().put("key", q.key).put("kind", q.kind).put("label", q.label).put("done", q.done).also { o -> q.code?.let { c -> o.put("code", c) }; q.url?.let { u -> o.put("url", u) } }) } })
                .put("answers", JSONObject(r.answers)).put("tokenRef", r.tokenRef ?: JSONObject.NULL)
                .put("updatedAt", r.updatedAt).put("updatedBy", r.updatedBy).put("generation", r.generation).put("revoked", r.revoked))
        }

        /** The line a row shows for this record. */
        fun label(r: ConnectionRecord): String {
            val home = if (r.device == "mac") "your Mac" else "this phone"
            return when {
                r.revoked || r.status == "none" -> "Not connected"
                r.status == "connected" -> if (r.device == "mac") "Connected through your Mac" else "Connected on this phone"
                r.status == "connecting" -> if (r.requirements.any { it.kind == "sign-in" && !it.done && it.url != null } && r.device == "mac") "Finish signing in on this phone" else "Finish signing in on $home"
                r.status == "needs-you" -> "Needs you on $home"
                r.status == "refused" -> "The service refused this agent"
                else -> "Could not connect"
            }
        }
    }
}
