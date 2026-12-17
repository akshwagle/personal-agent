package local.personalagent.android

import org.json.JSONArray
import org.json.JSONObject
import java.time.DateTimeException
import java.time.Instant
import java.time.LocalDateTime
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/*
 * What a spoken command asks the Mac to review: the same request bodies the page builds in public/mobile/app.js
 * (applyIntent and commandBody), for the kinds that need no choice or checkbox. Everything else opens in the app.
 */
internal sealed class VoicePlan {
    /** [auto] is a safe command, which runs through its pinned preview without asking, as on the page. */
    class Preview(val body: JSONObject, val kind: ActionKind, val auto: Boolean,
        val destination: String? = null, val scope: String? = null) : VoicePlan()
    class InApp(val reason: String) : VoicePlan()

    /** What the approval notification shows. [title] names the action, [text] what it sends or makes. */
    class Notice(val title: String, val text: String, val kind: ActionKind)

    companion object {
        private const val shown = 120
        private const val longestNotice = 400
        private val direction = Regex("[\\u061c\\u200e\\u200f\\u202a-\\u202e\\u2066-\\u2069]")
        private val digest = Regex("[a-f0-9]{64}")
        private val binding = Regex("[a-f0-9]{48}")
        private val slackLink = Regex("https://([a-z0-9-]+\\.slack\\.com)/archives/(C[A-Z0-9]{5,32})(?:/p(\\d{10})(\\d{6}))?/?")
        private val userId = Regex("[UW][A-Z0-9]{5,32}")
        private val wallTime = DateTimeFormatter.ofPattern("uuuu-MM-dd'T'HH:mm:ss", Locale.ROOT)
        private val namedZone = Regex("\\b[A-Za-z]{2,}(?:/[A-Za-z][A-Za-z0-9_+-]*){1,2}\\b")
        private val shortZone = Regex("\\b(?:UTC|GMT)(?:[+-]\\d{1,2}(?::?\\d{2})?)?\\b|\\b(?:PST|PDT|MST|MDT|CST|CDT|EST|EDT|IST|BST|CET|CEST|JST|AEST|AEDT|NZST|NZDT)\\b")
        private const val fullReview = "Check the complete command in Personal Agent."

        fun needsAccess(intent: JSONObject): Boolean =
            intent.optString("kind") in setOf("slack-post", "slack-reply", "gmail-send", "calendar-create")

        fun of(requestId: String, text: String, intent: JSONObject, access: JSONObject?, runner: String, now: Long, stale: Boolean,
            zone: TimeZone = TimeZone.getDefault()): VoicePlan {
            val kind = intent.optString("kind")
            val fields = intent.optJSONObject("fields") ?: JSONObject()
            if ((intent.optJSONArray("missing")?.length() ?: 0) > 0) return InApp("Add the missing details in Personal Agent.")
            fun field(name: String) = (fields.opt(name) as? String).orEmpty()
            val passed = listOf("at", "start").any { name -> time(fields.opt(name))?.let { it <= now } == true }
            val auto = intent.opt("safe") == true && !stale && !passed
            fun body(mode: String, by: String) = JSONObject().put("requestId", requestId).put("mode", mode).put("runner", by)
            fun local(body: JSONObject, runsAlone: Boolean = auto) = forReview(Preview(body, ActionKind.LOCAL_SAFE, runsAlone))
            fun external(action: JSONObject, destination: String? = null, scope: String? = null) =
                forReview(Preview(body("external-action", "local").put("action", action), ActionKind.EXTERNAL, false, destination, scope))
            fun chat(prompt: String, runsAlone: Boolean): VoicePlan = if (runner != "ollama" || text.startsWith("@"))
                InApp("Review what to share with your agent in Personal Agent.")
            else local(body("chat", "ollama").put("prompt", prompt.trim()), runsAlone)
            return when (kind) {
                "chat", "unknown" -> chat(field("prompt").ifBlank { text }, auto)
                "research" -> chat(text, false)
                "gcp-read" -> InApp("Allow Google Cloud in Personal Agent on your Mac first.")
                "folder-read" -> InApp("Allow this folder in Personal Agent on your Mac first.")
                "calendar-read" -> InApp("Approve this calendar read in Personal Agent.")
                "app-read" -> if (fields.opt("service") == "slack") InApp("Choose the Slack channel in Personal Agent.") else InApp("Approve this read in Personal Agent.")
                "file" -> {
                    val name = field("name")
                    val check = fields.opt("check").takeIf { it in setOf("text", "json", "javascript") } as? String ?: when {
                        name.endsWith(".json", true) -> "json"
                        Regex("\\.[cm]?js$", RegexOption.IGNORE_CASE).containsMatchIn(name) -> "javascript"
                        else -> "text"
                    }
                    local(body("file", "local").put("prompt", text).put("operation",
                        JSONObject().put("path", name.trim()).put("content", field("content")).put("check", check)))
                }
                "reminder" -> {
                    val at = time(fields.opt("at"))
                    if (at == null || at <= now) return InApp("The time in this command has already passed.")
                    val title = field("title").ifBlank { text }.trim()
                    local(body("reminder", "local").put("prompt", title).put("reminder", JSONObject().put("title", title).put("at", at)))
                }
                "slack-post", "slack-reply" -> {
                    val posting = kind == "slack-post"
                    val link = field(if (posting) "channel" else "threadLink").trim()
                    val match = slackLink.matchEntire(link)?.takeIf { posting == (it.groupValues[3].isEmpty()) }
                        ?: return InApp("Add the exact Slack link in Personal Agent.")
                    val (_, host, channel, seconds, fraction) = match.groupValues
                    val accounts = access?.optJSONArray("destinations").objects().filter {
                        it.optString("workspaceLabel") == host && it.optBoolean(if (posting) "channelPost" else "reply") && binding.matches(it.optString("bindingId"))
                    }
                    val account = accounts.singleOrNull()?.takeIf { userId.matches(it.optString("userId")) }
                        ?: return InApp("Choose the Slack account in Personal Agent.")
                    val actor = account.getString("userId")
                    val action = JSONObject().put("operation", if (posting) "slack.post" else "slack.reply")
                        .put("bindingId", account.getString("bindingId")).put("userId", actor).put("text", field("text"))
                        .put(if (posting) "channelLink" else "threadLink", link)
                    val scope = if (posting) "One top-level message in public channel $channel of this workspace"
                        else "Channel $channel, parent message $seconds.$fraction"
                    external(action, "$host as $actor", scope)
                }
                "gmail-send" -> {
                    val writer = access?.optJSONObject("gmail")?.takeIf { it.optString("status") == "connected" }
                        ?: return InApp("Allow Gmail send access on your Mac first.")
                    val to = when (val value = fields.opt("to")) {
                        is JSONArray -> (0 until value.length()).mapNotNull { value.opt(it) as? String }
                        is String -> value.split(",")
                        else -> emptyList()
                    }.map(String::trim).filter(String::isNotEmpty)
                    external(JSONObject().put("operation", "gmail.send").put("bindingId", writer.optString("bindingId")).put("actor", writer.optString("actor"))
                        .put("to", JSONArray(to)).put("cc", JSONArray()).put("bcc", JSONArray())
                        .put("subject", field("subject")).put("body", field("body")))
                }
                "calendar-create" -> {
                    val writer = access?.optJSONObject("calendar")?.takeIf { it.optString("status") == "connected" }
                        ?: return InApp("Allow Calendar write access on your Mac first.")
                    val start = time(fields.opt("start"))
                    val end = time(fields.opt("end"))
                    if (start == null || end == null || start <= now || end <= start) return InApp("Check the event time in Personal Agent.")
                    val eventZone = try { ZoneId.of(field("timeZone").ifBlank { zone.id }) }
                        catch (_: DateTimeException) { return InApp("Check the event time zone in Personal Agent.") }
                    if (namedZone.findAll(text).plus(shortZone.findAll(text)).any { it.value != eventZone.id }) {
                        return InApp("Check the requested event time zone in Personal Agent.")
                    }
                    val first = wall(start, eventZone) ?: return InApp("Check the event start in Personal Agent.")
                    val last = wall(end, eventZone) ?: return InApp("Check the event end in Personal Agent.")
                    external(JSONObject().put("operation", "calendar.create").put("bindingId", writer.optString("bindingId"))
                        .put("actor", writer.optString("actor")).put("calendarId", writer.optString("calendarId")).put("summary", field("title"))
                        .put("start", first).put("end", last)
                        .put("timeZone", eventZone.id).put("visibility", "private").put("allDay", false).put("attendees", JSONArray())
                        .put("notificationLevel", "NONE").put("useDefaultReminders", false).put("overrideReminders", JSONArray()))
                }
                // Drive and Slack direct messages need a checkbox or a link only the app can collect.
                else -> InApp("Finish this one in Personal Agent.")
            }
        }

        /** ISO times from the Mac's intent, with an offset, or null. */
        private fun time(value: Any?): Long? {
            val text = value as? String ?: return null
            return try { OffsetDateTime.parse(text).toInstant().takeIf { it.nano % 1_000_000 == 0 }?.toEpochMilli() }
            catch (_: DateTimeException) { null }
        }

        private fun wall(time: Long, zone: ZoneId): String? {
            val value = LocalDateTime.ofInstant(Instant.ofEpochMilli(time), zone)
            return if (value.nano == 0 && zone.rules.getValidOffsets(value).size == 1) wallTime.format(value) else null
        }

        private fun JSONArray?.objects(): List<JSONObject> = if (this == null) emptyList() else (0 until length()).mapNotNull(::optJSONObject)
        private fun JSONArray.strings(): List<String?> = (0 until length()).map { opt(it) as? String }

        private fun presentation(plan: Preview, reviewedZone: String? = null): Pair<String, String> {
            val body = plan.body
            val action = body.optJSONObject("action")
            return when (action?.optString("operation")) {
                "gmail.send" -> "Send email to ${action.getJSONArray("to").strings().joinToString(", ")}" to
                    "From ${action.getString("actor")}\nSubject: ${action.getString("subject")}\n${action.getString("body")}"
                "slack.post", "slack.reply" -> {
                    val posting = action.getString("operation") == "slack.post"
                    val link = action.getString(if (posting) "channelLink" else "threadLink")
                    (if (posting) "Post in a public Slack channel" else "Reply in a Slack thread") to
                        "${link.removePrefix("https://")}\n${plan.destination}\n${action.getString("text")}"
                }
                "calendar.create" -> "Create a private calendar event" to buildString {
                    appendLine(action.getString("summary"))
                    appendLine("${action.getString("start")} to ${action.getString("end")} (${reviewedZone ?: action.getString("timeZone")})")
                    appendLine("${action.getString("calendarId")} as ${action.getString("actor")}")
                    append("No guests, notifications or reminders")
                }
                else -> when (body.getString("mode")) {
                    "file" -> body.getJSONObject("operation").let { "Create ${it.getString("path")}" to it.getString("content") }
                    "reminder" -> "Set a reminder" to body.getJSONObject("reminder").let { "${it.getString("title")}\n${Date(it.getLong("at"))}" }
                    else -> "Ask your agent" to body.getString("prompt")
                }
            }
        }

        private fun forReview(plan: Preview): VoicePlan {
            val (title, text) = presentation(plan)
            return if (fits(title, text)) plan else InApp(fullReview)
        }

        private fun fits(title: String, text: String): Boolean = title.length <= shown && title.length + text.length <= longestNotice &&
            text.lineSequence().all { it.length <= shown } && text.lineSequence().count() <= 5 && !direction.containsMatchIn(title + text)

        /**
         * The notification for the Mac's review of [plan], or null when the review is not exactly what was asked.
         * The digest in [view] pins everything the Mac will do, and the approval repeats it unchanged.
         */
        fun notice(plan: Preview, view: JSONObject): Notice? {
            val body = plan.body
            if (view.optString("requestId") != body.getString("requestId") || !digest.matches(view.optString("digest")) ||
                view.opt("approvalRequired") != true) return null
            val action = body.optJSONObject("action")
            var calendarZone: String? = null
            when (action?.optString("operation")) {
                null -> {}
                "gmail.send" -> {
                    val echo = view.optJSONObject("gmail") ?: return null
                    if (view.opt("destination") != action.opt("actor") ||
                        listOf("bindingId", "actor", "subject", "body").any { echo.opt(it) != action.opt(it) } ||
                        listOf("to", "cc", "bcc").any { echo.optJSONArray(it)?.strings() != action.getJSONArray(it).strings() } ||
                        echo.has("replyThreadId") || echo.has("attachments")) return null
                }
                "slack.post", "slack.reply" -> {
                    if (view.opt("text") != action.opt("text") || view.opt("destination") != plan.destination || view.opt("scope") != plan.scope) return null
                }
                "calendar.create" -> {
                    val echo = view.optJSONObject("calendar") ?: return null
                    if (listOf("bindingId", "actor", "calendarId", "summary", "start", "end", "allDay", "visibility",
                            "notificationLevel", "useDefaultReminders").any { echo.opt(it) != action.opt(it) } ||
                        listOf("attendees", "overrideReminders").any { echo.optJSONArray(it)?.length() != 0 }) return null
                    val reviewedZone = echo.opt("timeZone") as? String ?: return null
                    if (reviewedZone != action.getString("timeZone")) {
                        val equivalent = try { ZoneId.of(reviewedZone).rules == ZoneId.of(action.getString("timeZone")).rules }
                            catch (_: DateTimeException) { false }
                        if (!equivalent) return null
                    }
                    calendarZone = reviewedZone
                }
                else -> return null
            }
            val (title, text) = presentation(plan, calendarZone)
            return if (fits(title, text)) Notice(title, text, plan.kind) else Notice("Review in Personal Agent", fullReview, ActionKind.REVIEW_ONLY)
        }

        /** The task's own one-line result, or null. */
        fun resultLine(task: JSONObject): String? =
            (task.optJSONObject("result")?.opt("text") as? String)?.lineSequence()?.map(String::trim)?.firstOrNull(String::isNotEmpty)?.take(200)
    }
}
