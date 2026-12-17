package local.personalagent.android

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.TimeZone

class VoicePlanTest {
    private val id = "11111111-2222-3333-4444-555555555555"
    private val digest = "a".repeat(64)
    private val now = 1_797_000_000_000L
    private val utc = TimeZone.getTimeZone("UTC")

    private fun intent(kind: String, safe: Boolean, fields: Map<String, Any>, missing: List<String> = emptyList()) =
        JSONObject().put("kind", kind).put("safe", safe).put("fields", JSONObject(fields)).put("missing", JSONArray(missing))

    private fun plan(intent: JSONObject, access: JSONObject? = null, stale: Boolean = false, runner: String = "business") =
        VoicePlan.of(id, "the words", intent, access, runner, now, stale, utc)

    private val gmail = JSONObject().put("gmail", JSONObject().put("status", "connected").put("bindingId", "b".repeat(48)).put("actor", "me@example.invalid"))
    private val mail = intent("gmail-send", false, mapOf("to" to JSONArray(listOf("sam@example.invalid")), "subject" to "Hi", "body" to "Hello Sam"))
    private val calendar = JSONObject().put("calendar", JSONObject().put("status", "connected").put("bindingId", "b".repeat(48))
        .put("actor", "me@example.invalid").put("calendarId", "me@example.invalid"))

    @Test fun `a safe file runs by itself with the exact body the page sends`() {
        val result = plan(intent("file", true, mapOf("name" to "hello.txt", "content" to "hi"))) as VoicePlan.Preview
        assertTrue(result.auto)
        assertEquals(ActionKind.LOCAL_SAFE, result.kind)
        assertEquals("local", result.body.getString("runner"))
        assertEquals("""{"path":"hello.txt","content":"hi","check":"text"}""".let { JSONObject(it).toString() }, result.body.getJSONObject("operation").toString())
        assertEquals(id, result.body.getString("requestId"))
    }

    @Test fun `a replayed command whose time passed or that is stale never runs by itself`() {
        val chat = intent("chat", true, mapOf("prompt" to "hello"))
        assertTrue(!(plan(chat, stale = true, runner = "ollama") as VoicePlan.Preview).auto)
        val late = intent("reminder", false, mapOf("title" to "call", "at" to "2020-01-01T10:00:00+00:00"))
        assertTrue(plan(late) is VoicePlan.InApp)
        assertEquals("ollama", (plan(chat, runner = "ollama") as VoicePlan.Preview).body.getString("runner"))
    }

    @Test fun `a local research fallback waits for a yes and Business requires app review`() {
        val research = intent("research", true, mapOf("prompt" to "look", "urls" to JSONArray()))
        assertTrue(plan(research) is VoicePlan.InApp)
        val result = plan(research, runner = "ollama") as VoicePlan.Preview
        assertTrue(!result.auto)
        assertEquals("chat", result.body.getString("mode"))
        assertEquals("the words", result.body.getString("prompt"))
    }

    @Test fun `an email is external and its notice names the sender recipient and all the message text`() {
        val result = plan(mail, gmail) as VoicePlan.Preview
        assertEquals(ActionKind.EXTERNAL, result.kind)
        assertTrue(!result.auto)
        val action = result.body.getJSONObject("action")
        val view = JSONObject().put("requestId", id).put("digest", digest).put("approvalRequired", true).put("destination", "me@example.invalid")
            .put("gmail", JSONObject(action.toString()))
        val notice = VoicePlan.notice(result, view)!!
        assertEquals(ActionKind.EXTERNAL, notice.kind)
        assertTrue(notice.title.contains("sam@example.invalid"))
        assertEquals("From me@example.invalid\nSubject: Hi\nHello Sam", notice.text)
        // The Mac showing anything else than what was sent is never approved.
        view.getJSONObject("gmail").put("to", JSONArray(listOf("other@example.invalid")))
        assertNull(VoicePlan.notice(result, view))
        assertNull(VoicePlan.notice(result, view.put("requestId", "another")))
    }

    @Test fun `a Slack post needs one matching account and an echo of the exact text`() {
        val post = intent("slack-post", false, mapOf("channel" to "https://acme.slack.com/archives/C123456", "text" to "hello"))
        val account = JSONObject().put("bindingId", "c".repeat(48)).put("workspaceLabel", "acme.slack.com").put("userId", "U123456").put("channelPost", true)
        val access = JSONObject().put("destinations", JSONArray(listOf(account)))
        val result = plan(post, access) as VoicePlan.Preview
        val view = JSONObject().put("requestId", id).put("digest", digest).put("approvalRequired", true).put("text", "hello")
            .put("destination", "acme.slack.com as U123456").put("scope", "One top-level message in public channel C123456 of this workspace")
        assertTrue(VoicePlan.notice(result, view)!!.text.contains("C123456"))
        assertNull(VoicePlan.notice(result, view.put("text", "changed")))
        assertTrue(plan(post, JSONObject().put("destinations", JSONArray())) is VoicePlan.InApp)
    }

    @Test fun `a Slack reply review pins the selected sender and exact parent message`() {
        val link = "https://acme.slack.com/archives/C123456/p1797970001000001"
        val reply = intent("slack-reply", true, mapOf("threadLink" to link, "text" to "hello"))
        val account = JSONObject().put("bindingId", "c".repeat(48)).put("workspaceLabel", "acme.slack.com")
            .put("userId", "U123456").put("reply", true)
        val result = plan(reply, JSONObject().put("destinations", JSONArray(listOf(account)))) as VoicePlan.Preview
        assertTrue(!result.auto)
        val view = JSONObject().put("requestId", id).put("digest", digest).put("approvalRequired", true).put("text", "hello")
            .put("destination", "acme.slack.com as U123456").put("scope", "Channel C123456, parent message 1797970001.000001")
        assertTrue(VoicePlan.notice(result, view)!!.text.contains(link.removePrefix("https://")))
        assertNull(VoicePlan.notice(result, JSONObject(view.toString()).put("destination", "acme.slack.com as U888888")))
        assertNull(VoicePlan.notice(result, view.put("scope", "Channel C123456, parent message 1797970001.000002")))
    }

    @Test fun `what needs a checkbox, a missing field or an account stays in the app`() {
        assertTrue(plan(intent("drive-folder", false, mapOf("name" to "x"))) is VoicePlan.InApp)
        assertTrue(plan(intent("slack-dm", false, mapOf("to" to "U1", "text" to "hi"))) is VoicePlan.InApp)
        assertTrue(plan(intent("file", false, mapOf("name" to "a.txt"), listOf("content"))) is VoicePlan.InApp)
        assertTrue(plan(mail) is VoicePlan.InApp)
    }

    @Test fun `oversize body recipient list and direction controls go to the complete card before preview`() {
        val many = JSONArray((1..20).map { "person$it@example.invalid" })
        assertTrue(plan(intent("gmail-send", false, mapOf("to" to many, "subject" to "s", "body" to "b")), gmail) is VoicePlan.InApp)
        for (body in listOf("a".repeat(150), "look\u202e here", "First\nSecond\nThird\nFourth")) {
            assertTrue(plan(intent("gmail-send", false, mapOf("to" to "sam@example.invalid", "subject" to "s", "body" to body)), gmail) is VoicePlan.InApp)
        }
    }

    @Test fun `a calendar review preserves instants in the selected zone and verifies its exact effects`() {
        val result = plan(intent("calendar-create", false, mapOf("title" to "Planning", "timeZone" to "Asia/Kolkata",
            "start" to "2027-01-15T09:15:20Z", "end" to "2027-01-15T10:15:20Z")), calendar) as VoicePlan.Preview
        val action = result.body.getJSONObject("action")
        assertEquals("2027-01-15T14:45:20", action.getString("start"))
        assertEquals("2027-01-15T15:45:20", action.getString("end"))
        assertEquals("Asia/Kolkata", action.getString("timeZone"))
        val view = JSONObject().put("requestId", id).put("digest", digest).put("approvalRequired", true)
        val echo = JSONObject(action.toString())
        assertTrue(VoicePlan.notice(result, view.put("calendar", echo))!!.text.contains("Asia/Kolkata"))
        assertTrue(VoicePlan.notice(result, view.put("calendar", JSONObject(echo.toString()).put("timeZone", "Asia/Calcutta")))!!.text.contains("Asia/Calcutta"))
        assertNull(VoicePlan.notice(result, view.put("calendar", JSONObject(echo.toString()).put("timeZone", "Asia/Tokyo"))))
        assertNull(VoicePlan.notice(result, view.put("calendar", JSONObject(echo.toString()).put("notificationLevel", "ALL"))))
        assertNull(VoicePlan.notice(result, view.put("calendar", JSONObject(echo.toString()).put("start", "2027-01-15T14:45:20Z"))))
        assertNull(VoicePlan.notice(result, view.put("calendar", JSONObject(echo.toString()).put("actor", "another@example.invalid"))))
    }

    @Test fun `an ambiguous wall clock second or unsupported time zone goes to the app`() {
        val fields = mapOf("title" to "Planning", "timeZone" to "America/New_York",
            "start" to "2027-11-07T05:30:00Z", "end" to "2027-11-07T07:30:00Z")
        assertTrue(plan(intent("calendar-create", false, fields), calendar) is VoicePlan.InApp)
        assertTrue(plan(intent("calendar-create", false, fields + ("timeZone" to "Not/AZone")), calendar) is VoicePlan.InApp)
        val command = "Schedule Planning in Asia/Tokyo"
        assertTrue(VoicePlan.of(id, command, intent("calendar-create", false, fields + mapOf("timeZone" to "UTC",
            "start" to "2027-01-15T09:15:20Z", "end" to "2027-01-15T10:15:20Z")), calendar, "business", now, false, utc) is VoicePlan.InApp)
    }

    @Test fun `the spoken result is one short line of the task's own result`() {
        assertEquals("First line.", VoicePlan.resultLine(JSONObject().put("result", JSONObject().put("text", "\n First line.\nSecond"))))
        assertNull(VoicePlan.resultLine(JSONObject().put("result", JSONObject.NULL)))
        assertEquals(200, VoicePlan.resultLine(JSONObject().put("result", JSONObject().put("text", "y".repeat(500))))!!.length)
    }
}
