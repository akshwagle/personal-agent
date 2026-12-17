package local.personalagent.android

import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.IOException

class VoiceEngineTest {
    private val digest = "a".repeat(64)
    private val task = "22222222-3333-4444-5555-666666666666"

    private inner class Phone : VoicePort {
        var online = true
        var loseApproval = false
        var unlocked = true
        var now = 1_797_000_000_000L
        var elapsed = 5_000L
        var stored: String? = null
        var canSave = true
        var device: String? = "device-1"
        var intent = JSONObject().put("kind", "file").put("safe", true).put("missing", JSONArray())
            .put("fields", JSONObject().put("name", "hello.txt").put("content", "hi"))
        var receiptTask: String? = null
        val sent = mutableListOf<Pair<String, String>>()
        val spoken = mutableListOf<String>()
        val notices = mutableMapOf<String, VoiceNotice>()
        var answers: ((String?) -> Unit)? = null
        var timer: (() -> Unit)? = null

        override suspend fun mac(method: String, path: String, body: JSONObject?): Pair<Int, JSONObject> {
            if (!online) throw IOException()
            sent += path to body?.toString().orEmpty()
            return when {
                path == "/api/commands/understand" -> 200 to JSONObject().put("intent", intent)
                path == "/api/external-actions" -> 200 to JSONObject().put("gmail", JSONObject().put("status", "connected")
                    .put("bindingId", "b".repeat(48)).put("actor", "me@example.invalid"))
                path == "/api/commands/preview" -> 200 to JSONObject().put("requestId", body!!.getString("requestId")).put("digest", digest)
                    .put("approvalRequired", true).apply { body.optJSONObject("action")?.let { put("gmail", it).put("destination", it.getString("actor")) } }
                path == "/api/commands/approve" -> if (loseApproval) throw IOException() else 201 to JSONObject().put("taskId", task)
                path == "/api/commands/receipt" -> 200 to JSONObject().put("taskId", receiptTask ?: JSONObject.NULL)
                else -> 200 to JSONObject().put("state", "completed").put("result", JSONObject().put("text", "Saved hello.txt."))
            }
        }
        fun count(path: String) = sent.count { it.first == path }
        override fun deviceId() = device
        override fun load() = stored
        override fun save(jobs: String?): Boolean {
            if (!canSave) return false
            stored = jobs
            return true
        }
        override fun say(text: String, then: (() -> Unit)?) { spoken += text; then?.invoke() }
        override fun notice(notice: VoiceNotice) { notices[notice.tag] = notice }
        override fun dismiss(tag: String) { notices.remove(tag) }
        override fun listen(onText: (String?) -> Unit) { answers = onText }
        override fun chime() {}
        override fun after(ms: Long, action: () -> Unit) { timer = action }
        override fun unlocked() = unlocked
        override fun now() = now
        override fun elapsed() = elapsed
        override fun log(state: String) {}

        /** Hey Baby, the words, and the 4 s window. */
        fun speak(engine: VoiceEngine, words: String) {
            engine.wake()
            answers!!(words)
            now += VoiceFlow.cancelWindowMs
            elapsed += VoiceFlow.cancelWindowMs
            timer!!()
        }
        fun passes(engine: VoiceEngine, times: Int = 4) = runBlocking { repeat(times) { engine.pass() } }
        val approval get() = notices.values.single { VoiceAction.REVIEW in it.actions }
    }

    private fun email(phone: Phone) {
        phone.intent = JSONObject().put("kind", "gmail-send").put("safe", false).put("missing", JSONArray())
            .put("fields", JSONObject().put("to", "sam@example.invalid").put("subject", "Hi").put("body", "Hello"))
    }

    @Test fun `a safe command is sent once, runs and speaks its result`() {
        val phone = Phone()
        val engine = VoiceEngine(phone)
        phone.speak(engine, "make a file hello.txt saying hi")
        assertEquals(listOf("Yes?"), phone.spoken)
        phone.passes(engine)
        assertEquals(listOf("Yes?", "On it.", "Saved hello.txt."), phone.spoken)
        assertEquals(listOf(1, 1, 1), listOf("understand", "preview", "approve").map { phone.count("/api/commands/$it") })
        assertTrue(!engine.hasWork())
    }

    @Test fun `cancel in the window sends nothing`() {
        val phone = Phone()
        val engine = VoiceEngine(phone)
        engine.wake()
        phone.answers!!("delete everything")
        engine.cancelHeard()
        phone.timer!!()
        phone.passes(engine)
        assertTrue(phone.sent.isEmpty())
    }

    @Test fun `a replacement drops both the old countdown and a late microphone result`() {
        val phone = Phone()
        val engine = VoiceEngine(phone)
        engine.wake()
        val oldCapture = phone.answers!!
        oldCapture("make a file on the original Mac")
        val oldCountdown = phone.timer!!
        phone.stored = null
        phone.device = "device-2"
        engine.reload(discardCapture = true)
        phone.now += VoiceFlow.cancelWindowMs
        phone.elapsed += VoiceFlow.cancelWindowMs
        oldCountdown()
        assertTrue(phone.notices.isEmpty())
        assertNull(phone.stored)

        engine.wake()
        oldCapture("old microphone result")
        assertTrue(phone.notices.isEmpty())
        phone.answers!!("make a file on the new Mac")
        phone.elapsed += VoiceFlow.cancelWindowMs
        phone.timer!!()
        phone.passes(engine)
        assertEquals(1, phone.count("/api/commands/understand"))
        assertTrue(phone.sent.first().second.contains("make a file on the new Mac"))
    }

    @Test fun `offline keeps the command and sends it once when the Mac is back, even after a restart`() {
        val phone = Phone()
        phone.online = false
        phone.speak(VoiceEngine(phone), "make a file")
        val engine = VoiceEngine(phone)
        phone.passes(engine)
        phone.online = true
        phone.passes(engine)
        assertEquals(1, phone.count("/api/commands/understand"))
        assertEquals(1, phone.count("/api/commands/approve"))
    }

    @Test fun `the offline line is spoken once`() {
        val phone = Phone()
        phone.online = false
        val engine = VoiceEngine(phone)
        phone.speak(engine, "make a file")
        phone.passes(engine)
        assertEquals(1, phone.spoken.count { it == VoiceFlow.offlineLine })
    }

    @Test fun `approve sends exactly the reviewed requestId and digest, once, only unlocked`() {
        val phone = Phone().also(::email)
        val engine = VoiceEngine(phone)
        phone.speak(engine, "email sam")
        phone.passes(engine)
        assertEquals(0, phone.count("/api/commands/approve"))
        val shown = phone.approval
        assertTrue(shown.title.contains("sam@example.invalid"))
        assertEquals(listOf(VoiceAction.APPROVE, VoiceAction.REVIEW), shown.actions)
        phone.answers = null
        engine.approve(shown.tag, "f".repeat(64))
        phone.unlocked = false
        engine.approve(shown.tag, digest)
        phone.passes(engine)
        assertEquals(0, phone.count("/api/commands/approve"))
        assertNull("an external send never listens for yes", phone.answers)
        phone.unlocked = true
        engine.approve(shown.tag, digest)
        engine.approve(shown.tag, digest)
        phone.passes(engine)
        val approvals = phone.sent.filter { it.first == "/api/commands/approve" }
        assertEquals(1, approvals.size)
        val body = JSONObject(approvals.single().second)
        assertEquals(setOf("requestId", "digest"), body.keys().asSequence().toSet())
        assertEquals(shown.tag to digest, body.getString("requestId") to body.getString("digest"))
    }

    @Test fun `an approval whose answer was lost is checked, not sent again`() {
        val phone = Phone().also(::email)
        val engine = VoiceEngine(phone)
        phone.speak(engine, "email sam")
        phone.passes(engine)
        phone.loseApproval = true
        engine.approve(phone.approval.tag, digest)
        phone.passes(engine)
        assertEquals(1, phone.count("/api/commands/approve"))
        assertTrue(phone.count("/api/commands/receipt") >= 1)
        // No receipt: the owner decides again.
        assertEquals(listOf(VoiceAction.APPROVE, VoiceAction.REVIEW), phone.approval.actions)
    }

    @Test fun `voice yes approves a safe local task that had to ask`() {
        val phone = Phone()
        phone.intent.put("safe", false)
        val engine = VoiceEngine(phone)
        phone.speak(engine, "look this up")
        phone.passes(engine)
        assertEquals(VoiceFlow.questionLine, phone.spoken.last())
        phone.now += 3_000
        phone.answers!!("yes")
        phone.passes(engine)
        assertEquals(1, phone.count("/api/commands/approve"))
    }

    @Test fun `review survives interruption and retires the approval before app acknowledgement`() {
        val phone = Phone().also(::email)
        val engine = VoiceEngine(phone)
        val saidAt = phone.now
        phone.speak(engine, "email sam")
        phone.passes(engine)
        val tag = phone.approval.tag
        phone.now += 40_000
        assertTrue(engine.openReview(tag))
        assertEquals(listOf(VoiceAction.REVIEW), phone.approval.actions)
        assertNull(phone.approval.digest)
        val review = VoiceReview(tag, "device-1", "email sam", saidAt, null)
        assertEquals(review, engine.pendingReview(tag))
        // The first WebView was interrupted. A later Activity can offer the same draft, even after the old preview window.
        phone.now += 15 * 60_000L
        val restarted = VoiceEngine(phone)
        assertEquals(review, restarted.pendingReview())
        assertTrue(!restarted.hasWork())
        restarted.approve(tag, digest)
        restarted.forget(tag)
        phone.passes(restarted)
        assertEquals(0, phone.count("/api/commands/approve"))
        assertEquals(review, restarted.pendingReview(tag))
        assertTrue(restarted.acknowledgeReview(review))
        assertNull(VoiceEngine(phone).pendingReview())
        assertTrue(phone.notices.isEmpty())
    }

    @Test fun `a restored notification from an older build cannot approve its unverified preview`() {
        val phone = Phone().also(::email)
        val first = VoiceEngine(phone)
        phone.speak(first, "email sam")
        phone.passes(first)
        val tag = phone.approval.tag
        val jobs = JSONArray(phone.stored)
        jobs.getJSONObject(0).remove("reviewVersion")
        phone.stored = jobs.toString()
        val restored = VoiceEngine(phone)
        restored.approve(tag, digest)
        phone.passes(restored)
        assertEquals(0, phone.count("/api/commands/approve"))
        assertTrue(restored.openReview(tag))
        assertEquals("email sam", restored.pendingReview(tag)?.text)
    }

    @Test fun `vault commit failures leave both opening and acknowledgement retryable`() {
        val phone = Phone().also(::email)
        val engine = VoiceEngine(phone)
        phone.speak(engine, "email sam")
        phone.passes(engine)
        val tag = phone.approval.tag
        phone.canSave = false
        assertTrue(!engine.openReview(tag))
        assertEquals(tag, phone.approval.tag)
        assertTrue(VoiceAction.APPROVE in phone.approval.actions)
        assertNull(engine.pendingReview(tag))
        phone.canSave = true
        assertTrue(engine.openReview(tag))
        val review = engine.pendingReview(tag)!!
        assertEquals("email sam", review.text)
        phone.canSave = false
        assertTrue(!engine.acknowledgeReview(review))
        assertEquals(review, VoiceEngine(phone).pendingReview())
        phone.canSave = true
        assertTrue(engine.acknowledgeReview(review))
        assertNull(engine.pendingReview())
    }

    @Test fun `review acknowledgements are exact and pairing changes discard pending voice drafts`() {
        val phone = Phone().also(::email)
        val engine = VoiceEngine(phone)
        phone.speak(engine, "email sam")
        phone.passes(engine)
        val tag = phone.approval.tag
        assertTrue(engine.openReview(tag))
        val review = engine.pendingReview(tag)!!
        assertTrue(!engine.acknowledgeReview(review.copy(text = "different")))
        phone.unlocked = false
        assertNull(engine.pendingReview(tag))
        phone.unlocked = true
        phone.device = "device-2"
        phone.stored = null
        engine.reload(discardCapture = true)
        assertNull(engine.pendingReview(tag))
        assertTrue(!engine.acknowledgeReview(review))
        assertTrue(phone.notices.isEmpty())
    }

    @Test fun `foreground oversize drafts are bounded and re-offered under their exact original identities`() {
        val phone = Phone()
        val engine = VoiceEngine(phone)
        val other = "33333333-4444-5555-6666-777777777777"
        val text = "x".repeat(maxVoiceReviewLength - 6) + "ending"
        assertTrue(!engine.stageReview(task, text + "x", phone.now))
        assertTrue(engine.stageReview(task, text, phone.now))
        assertTrue(engine.stageReview(task, text, phone.now))
        assertTrue(!engine.stageReview(task, text.reversed(), phone.now))
        assertTrue(engine.stageReview(other, "y".repeat(3001), phone.now))
        val restored = VoiceEngine(phone)
        assertEquals(text, restored.pendingReview()?.text)
        val second = restored.pendingReview(other)!!
        assertEquals(other, second.id)
        assertTrue(restored.acknowledgeReview(second))
        assertEquals(task, restored.pendingReview()?.id)
        phone.passes(restored)
        assertTrue(phone.sent.isEmpty())
    }

    @Test fun `an addressed voice command only offers the app review even if classified as safe`() {
        val phone = Phone()
        val text = "@fixture send this message"
        phone.intent.put("kind", "chat").put("fields", JSONObject().put("prompt", text))
        val engine = VoiceEngine(phone)
        phone.speak(engine, text)
        phone.passes(engine)
        val shown = phone.approval
        assertEquals(listOf(VoiceAction.REVIEW), shown.actions)
        assertEquals(0, phone.count("/api/commands/preview"))
        assertEquals(0, phone.count("/api/commands/approve"))
        assertTrue(engine.openReview(shown.tag))
        assertEquals(text, engine.pendingReview(shown.tag)?.text)
    }

    @Test fun `long email moves to app review before reserving a preview and keeps every word`() {
        val phone = Phone().also(::email)
        val body = "full message ".repeat(20) + "the last words"
        val command = "send email to sam@example.invalid saying $body"
        phone.intent.getJSONObject("fields").put("body", body)
        val engine = VoiceEngine(phone)
        phone.speak(engine, command)
        phone.passes(engine)
        val shown = phone.approval
        assertEquals(listOf(VoiceAction.REVIEW), shown.actions)
        assertNull(shown.digest)
        engine.approve(shown.tag, digest)
        phone.passes(engine)
        assertEquals(0, phone.count("/api/commands/preview"))
        assertEquals(0, phone.count("/api/commands/approve"))
        assertTrue(engine.openReview(shown.tag))
        assertEquals(command, engine.pendingReview(shown.tag)?.text)
    }

    @Test fun `oversize speech is editable in full without sending a shortened transcript to the Mac`() {
        val phone = Phone()
        val command = "Make a file " + "containing words ".repeat(200) + "with this ending"
        val engine = VoiceEngine(phone)
        phone.speak(engine, command)
        phone.passes(engine)
        assertTrue(phone.sent.isEmpty())
        assertEquals(listOf(VoiceAction.REVIEW), phone.approval.actions)
        val tag = phone.approval.tag
        assertTrue(engine.openReview(tag))
        assertEquals(command, engine.pendingReview(tag)?.text)
    }

    @Test fun `Business chat is sent only after the app sharing review`() {
        val phone = Phone()
        phone.intent.put("kind", "chat").put("fields", JSONObject().put("prompt", "ask a question"))
        val engine = VoiceEngine(phone)
        phone.speak(engine, "ask a question")
        phone.passes(engine)
        assertEquals(listOf(VoiceAction.REVIEW), phone.approval.actions)
        assertEquals(listOf("/api/commands/understand"), phone.sent.map { it.first })
    }

    @Test fun `opening the app keeps a waiting approval, a cleared pairing removes it`() {
        val phone = Phone().also(::email)
        val engine = VoiceEngine(phone)
        phone.speak(engine, "email sam")
        phone.passes(engine)
        val tag = phone.approval.tag
        engine.reload()
        assertEquals(tag, phone.approval.tag)
        phone.stored = null
        engine.reload()
        assertTrue(phone.notices.isEmpty())
        engine.approve(tag, digest)
        phone.passes(engine)
        assertEquals(0, phone.count("/api/commands/approve"))
    }

    @Test fun `an approval expires with the Mac's window`() {
        val phone = Phone().also(::email)
        val engine = VoiceEngine(phone)
        phone.speak(engine, "email sam")
        phone.passes(engine)
        val shown = phone.approval
        assertEquals(15 * 60_000L, shown.expiresIn)
        phone.now += 15 * 60_000L
        engine.approve(shown.tag, digest)
        phone.passes(engine)
        assertEquals(0, phone.count("/api/commands/approve"))
        assertTrue(!engine.openReview(shown.tag))
        assertTrue(phone.notices.isEmpty())
        assertNull(phone.stored)
    }

    @Test fun `a full queue is refused out loud and old approvals make room`() {
        val phone = Phone().also(::email)
        val engine = VoiceEngine(phone)
        repeat(20) { phone.speak(engine, "email sam"); phone.passes(engine) }
        phone.speak(engine, "email sam")
        assertEquals(VoiceFlow.fullLine, phone.spoken.last())
        phone.passes(engine)
        assertEquals(20, phone.count("/api/commands/understand"))
        phone.now += 15 * 60_000L
        phone.speak(engine, "email sam")
        phone.passes(engine)
        assertEquals(21, phone.count("/api/commands/understand"))
    }

    @Test fun `dismissing an approval's notification forgets it, never a command still to be sent`() {
        val phone = Phone().also(::email)
        val engine = VoiceEngine(phone)
        phone.speak(engine, "email sam")
        phone.passes(engine)
        engine.forget(phone.approval.tag)
        assertNull(phone.stored)
        phone.online = false
        phone.speak(engine, "email sam")
        phone.passes(engine)
        engine.forget(JSONArray(phone.stored).getJSONObject(0).getString("id"))
        assertTrue(engine.hasWork())
    }

    @Test fun `a clock change during the cancel window does not wedge it`() {
        val phone = Phone()
        val engine = VoiceEngine(phone)
        engine.wake()
        phone.answers!!("make a file")
        phone.now -= 3_600_000
        phone.elapsed += VoiceFlow.cancelWindowMs
        phone.timer!!()
        assertTrue(engine.idle())
        assertTrue(engine.hasWork())
    }

    @Test fun `another pairing drops what was waiting`() {
        val phone = Phone()
        phone.online = false
        val engine = VoiceEngine(phone)
        phone.speak(engine, "make a file")
        phone.passes(engine)
        phone.device = "device-2"
        phone.online = true
        phone.passes(engine)
        assertTrue(phone.sent.isEmpty())
        assertTrue(!engine.hasWork())
    }
}
