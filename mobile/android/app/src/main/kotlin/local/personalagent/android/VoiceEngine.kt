package local.personalagent.android

import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject
import java.io.IOException
import java.time.ZoneId
import java.util.TimeZone
import java.util.UUID
import kotlin.math.abs

/** A notification about one command. [tag] is its requestId. [digest] is set when [actions] include Approve. */
internal data class VoiceNotice(
    val tag: String, val title: String, val text: String = "", val actions: List<VoiceAction> = emptyList(),
    val digest: String? = null, val taskId: String? = null,
    /** Set for a waiting approval: the notice goes away then, and dismissing it forgets the command. */
    val expiresIn: Long? = null,
)

/** What the engine needs from the phone. Every call is made on one thread. */
internal interface VoicePort {
    /** Throws IOException when the Mac cannot be reached or its answer is lost. */
    suspend fun mac(method: String, path: String, body: JSONObject?): Pair<Int, JSONObject>
    /** The paired device, or null when there is no pairing to send with. */
    fun deviceId(): String?
    fun load(): String?
    fun save(jobs: String?): Boolean
    fun say(text: String, then: (() -> Unit)? = null)
    fun notice(notice: VoiceNotice)
    fun dismiss(tag: String)
    fun listen(onText: (String?) -> Unit)
    fun chime()
    fun after(ms: Long, action: () -> Unit)
    fun unlocked(): Boolean
    fun now(): Long
    /** Milliseconds since the phone started; setting the clock does not move it. */
    fun elapsed(): Long
    /** State names only, never what was said. */
    fun log(state: String)
}

private const val heardTag = "heard"
private const val quietAfterMs = 10 * 60_000L
private const val followMs = 15 * 60_000L
private const val staleMs = 7 * 86_400_000L
private const val maxJobs = 20
/** The Mac drops an unapproved preview after this (approvalWindow in src/mobile-store.js). */
private const val approvalWindowMs = 15 * 60_000L
private const val exactReviewVersion = 1
internal const val maxVoiceReviewLength = 32_000

internal data class VoiceReview(val id: String, val deviceId: String, val text: String, val saidAt: Long, val timeZone: String?)

/** One command this service created. The page never sees it, and this engine never sends the page's commands. */
private class Job(val id: String, val text: String, val saidAt: Long, val deviceId: String) {
    var stage = "queued" // queued, approval, review, approving, unconfirmed, running
    var digest = ""
    var title = ""
    var detail = ""
    var kind = ActionKind.REVIEW_ONLY
    var auto = false
    var taskId = ""
    var attempts = 0
    var askedAt = 0L
    var reviewVersion = 0
    var timeZone: String? = null
    /** It waited for the Mac, so it is no longer spoken about as if just said. */
    var waited = false

    fun json(): JSONObject = JSONObject().put("id", id).put("text", text).put("saidAt", saidAt).put("deviceId", deviceId)
        .put("stage", stage).put("digest", digest).put("title", title).put("detail", detail).put("kind", kind.name).put("auto", auto)
        .put("taskId", taskId).put("attempts", attempts).put("askedAt", askedAt).put("waited", waited)
        .put("reviewVersion", reviewVersion).put("timeZone", timeZone)

    fun review() = VoiceReview(id, deviceId, text, saidAt, timeZone)

    companion object {
        fun of(value: JSONObject) = Job(value.getString("id"), value.getString("text"), value.getLong("saidAt"), value.getString("deviceId")).apply {
            stage = value.getString("stage")
            digest = value.getString("digest")
            title = value.getString("title")
            detail = value.getString("detail")
            kind = ActionKind.valueOf(value.getString("kind"))
            auto = value.getBoolean("auto")
            taskId = value.getString("taskId")
            attempts = value.getInt("attempts")
            askedAt = value.getLong("askedAt")
            waited = value.getBoolean("waited")
            reviewVersion = value.optInt("reviewVersion")
            timeZone = value.opt("timeZone") as? String
        }
    }
}

/**
 * Runs spoken commands with the app closed: the same understand, preview, approve and receipt requests the page makes,
 * under one requestId per command, which the Mac runs at most once. What is waiting is saved before anything is sent.
 */
internal class VoiceEngine(private val port: VoicePort) {
    private val jobs = restore()
    private var front: VoiceState = VoiceState.Idle
    private var heard = 0
    private var capture = 0
    private val sending = Mutex()

    private fun restore(): MutableList<Job> {
        val list = try { JSONArray(port.load() ?: "[]") } catch (_: JSONException) { JSONArray() }
        return (0 until list.length()).mapNotNull {
            try { Job.of(list.getJSONObject(it)) } catch (_: JSONException) { null } catch (_: IllegalArgumentException) { null }
        }.onEach {
            // Check the original receipt before offering another decision after a possible send.
            if (it.stage == "approving" && (!it.auto || it.reviewVersion != exactReviewVersion)) it.stage = "unconfirmed"
        }.toMutableList()
    }

    private fun persist(): Boolean = port.save(if (jobs.isEmpty()) null else JSONArray(jobs.map(Job::json)).toString())

    /** The pairing may have changed: the vault has already dropped what belonged to an old one. */
    fun reload(discardCapture: Boolean = false) {
        if (discardCapture) cancelHeard()
        val kept = restore().map { it.id }.toSet()
        jobs.filter { it.id !in kept }.forEach { port.dismiss(it.id) }
        jobs.removeAll { it.id !in kept }
    }

    /** Whether anything still has to reach the Mac or be followed there. */
    fun hasWork(): Boolean = jobs.any { it.stage != "approval" && it.stage != "review" }

    /** True while a command waits because the Mac could not be reached. */
    fun waiting(): Boolean = jobs.any { it.stage != "approval" && it.stage != "review" && it.waited }

    // From the wake word to the end of the cancel window.

    fun wake() {
        val (next, effects) = VoiceFlow.next(front, VoiceEvent.Wake)
        val attempt = if (front != VoiceState.Listening && next == VoiceState.Listening) ++capture else capture
        front = next
        for (effect in effects) when (effect) {
            VoiceEffect.Chime -> port.chime()
            is VoiceEffect.Speak -> port.say(effect.text) {
                if (attempt == capture && front == VoiceState.Listening) port.listen { text ->
                    if (attempt == capture) heard(text)
                }
            }
            else -> {} // Vibrate comes with the chime; capture starts once "Yes?" has been said.
        }
        port.log("Listening")
    }

    fun heard(text: String?) {
        val words = WakePhrase.command(text)
        val (next, effects) = VoiceFlow.next(front, if (words == null) VoiceEvent.NothingHeard else VoiceEvent.Heard(words, port.elapsed()))
        front = next
        if (effects.none { it is VoiceEffect.ShowHeard }) return
        val saidAt = port.now()
        val mine = ++heard
        val nextStep = if (words!!.length > WakePhrase.maxCommand) "This command needs review in Personal Agent." else "Sending to your Mac in 4 seconds."
        port.notice(VoiceNotice(heardTag, "Heard: “${words.take(80)}”", nextStep, listOf(VoiceAction.CANCEL)))
        // The margin covers the millisecond the timer's clock and elapsed time can differ by.
        port.after(VoiceFlow.cancelWindowMs + 50) {
            if (mine != heard) return@after
            val (sent, more) = VoiceFlow.next(front, VoiceEvent.Tick(port.elapsed()))
            front = sent
            more.filterIsInstance<VoiceEffect.Send>().forEach { submit(it.text, saidAt) }
        }
    }

    /** The same path as speech, without the microphone, for the debug build's broadcast. */
    fun typed(text: String) {
        capture++
        front = VoiceState.Listening
        heard(text)
    }

    /** Ready for a wake word: nothing is being heard or counted down. */
    fun idle(): Boolean = front == VoiceState.Idle

    fun cancelHeard() {
        capture++
        heard++
        front = VoiceFlow.next(front, VoiceEvent.Cancel).first
        port.dismiss(heardTag)
    }

    private fun submit(text: String, saidAt: Long) {
        port.dismiss(heardTag)
        front = VoiceState.Idle
        val device = port.deviceId() ?: return
        val job = Job(UUID.randomUUID().toString(), text, saidAt, device)
        if (text.length > maxVoiceReviewLength) {
            return port.notice(VoiceNotice(job.id, "Say a shorter command", "This command is too long to keep for review."))
        }
        expire()
        if (jobs.size >= maxJobs) {
            port.say(VoiceFlow.fullLine)
            return port.notice(VoiceNotice(job.id, VoiceFlow.fullLine, "Too many commands are waiting."))
        }
        jobs.add(job)
        if (!persist()) {
            jobs.remove(job)
            return port.notice(VoiceNotice(job.id, VoiceFlow.failureLine, "This phone could not keep the command."))
        }
        port.log("Sending")
    }

    // The owner's choices.

    /** The notification's Approve button. Only the exact review that was shown can be approved. */
    fun approve(id: String, digest: String) {
        expire()
        val job = jobs.firstOrNull { it.id == id && canApprove(it) && it.digest == digest } ?: return
        apply(job, state(job), VoiceEvent.Approve(id, port.unlocked()))
    }

    private fun canApprove(job: Job): Boolean = job.stage == "approval" && job.deviceId == port.deviceId() &&
        job.reviewVersion == exactReviewVersion && job.digest.isNotEmpty() && job.kind != ActionKind.REVIEW_ONLY

    /** Cancel on a command still waiting for the Mac. */
    fun cancel(id: String) {
        if (jobs.removeAll { it.id == id && it.stage == "queued" }) { persist(); port.dismiss(id) }
    }

    /** The owner swiped the approval's notification away. */
    fun forget(id: String) {
        jobs.firstOrNull { it.id == id && it.stage == "approval" }?.let(::remove)
    }

    /** The Mac no longer accepts these approvals. Open app drafts have their own acknowledgement. */
    private fun expire() {
        val now = port.now()
        jobs.filter { it.stage == "approval" && abs(now - it.askedAt) >= approvalWindowMs }
            .forEach { if (removeSaved(it)) port.dismiss(it.id) }
    }

    /** Stop notification approval before offering the full command to the app. */
    fun openReview(id: String): Boolean {
        expire()
        val job = jobs.firstOrNull { it.id == id && it.deviceId == port.deviceId() } ?: return false
        if (job.stage == "review") return true
        if (job.stage != "approval") return false
        val digest = job.digest
        job.stage = "review"
        job.digest = ""
        if (!persist()) {
            job.stage = "approval"
            job.digest = digest
            return false
        }
        port.notice(VoiceNotice(job.id, "Continue your review", "Open Personal Agent to review your voice command.", listOf(VoiceAction.REVIEW)))
        return true
    }

    /** An overlong foreground command also needs a draft before the app can offer editing. */
    fun stageReview(id: String, text: String, saidAt: Long): Boolean {
        if (!WakePhrase.validUtterance(id) || text.length !in (WakePhrase.maxCommand + 1)..maxVoiceReviewLength) return false
        val device = port.deviceId() ?: return false
        expire()
        jobs.firstOrNull { it.id == id }?.let {
            return it.stage == "review" && it.deviceId == device && it.text == text && it.saidAt == saidAt
        }
        if (jobs.size >= maxJobs) return false
        val job = Job(id, text, saidAt, device).apply { stage = "review" }
        jobs.add(job)
        if (persist()) return true
        jobs.remove(job)
        return false
    }

    fun pendingReview(preferredId: String? = null): VoiceReview? {
        expire()
        if (!port.unlocked()) return null
        val device = port.deviceId() ?: return null
        val candidates = jobs.filter { it.stage == "review" && it.deviceId == device }
        return (candidates.firstOrNull { it.id == preferredId } ?: candidates.firstOrNull())?.review()
    }

    /** The app accepted the exact draft. Failed vault writes leave it available for idempotent retry. */
    fun acknowledgeReview(review: VoiceReview): Boolean {
        val job = jobs.firstOrNull { it.stage == "review" && it.deviceId == port.deviceId() && it.review() == review } ?: return false
        if (!removeSaved(job)) return false
        port.dismiss(job.id)
        return true
    }

    private fun removeSaved(job: Job): Boolean {
        val index = jobs.indexOf(job)
        if (index < 0) return false
        jobs.removeAt(index)
        if (persist()) return true
        jobs.add(index, job)
        return false
    }

    private fun said(job: Job, text: String?) {
        if (text == null || job !in jobs || !canApprove(job) || !port.unlocked()) return
        apply(job, state(job), VoiceEvent.Said(text, port.now()))
    }

    // Talking to the Mac.

    /** One step for each command that is not waiting for the owner. */
    suspend fun pass() = sending.withLock {
        expire()
        val device = port.deviceId()
        if (jobs.removeAll { it.deviceId != device }) persist()
        for (job in jobs.toList()) {
            if (job !in jobs) continue
            try {
                when (job.stage) {
                    "queued" -> understand(job)
                    "approving" -> sendApproval(job)
                    "unconfirmed" -> checkReceipt(job)
                    "running" -> follow(job)
                }
            } catch (_: IOException) {
                unreachable(job)
                break // The rest wait in order.
            } catch (_: JSONException) {
                fail(job, "Your Mac sent an answer this app could not read.")
            }
        }
    }

    private fun unreachable(job: Job) {
        if (job !in jobs) return
        val first = !job.waited
        job.waited = true
        if (job.stage == "approving" && !job.auto) job.stage = "unconfirmed"
        persist()
        if (!first) return
        if (job.stage == "queued") apply(job, VoiceState.Sending(job.text), VoiceEvent.Offline)
        if (job.stage == "unconfirmed") port.notice(VoiceNotice(job.id, "Waiting for your Mac to confirm", job.title))
    }

    private suspend fun understand(job: Job) {
        if (job.text.length > WakePhrase.maxCommand) {
            return ask(job, "Shorten the command", "Review and edit the full command in Personal Agent.", ActionKind.REVIEW_ONLY)
        }
        val age = port.now() - job.saidAt
        val body = JSONObject().put("requestId", job.id).put("text", job.text).put("saidAt", job.saidAt)
            .put("source", "voice").put("utteranceId", job.id).put("heardAt", job.saidAt)
        val (status, result) = port.mac("POST", "/api/commands/understand", body)
        if (job !in jobs || refused(job, status, result)) return
        if (result.has("duplicateOf")) {
            remove(job)
            return port.notice(VoiceNotice(job.id, "Already handled", "Your Mac took this one."))
        }
        val intent = result.getJSONObject("intent")
        val kind = intent.optString("kind")
        val fields = intent.optJSONObject("fields") ?: JSONObject()
        if (kind == "calendar-create") {
            val zone = fields.optString("timeZone").ifBlank { TimeZone.getDefault().id }
            job.timeZone = try { ZoneId.of(zone).id } catch (_: java.time.DateTimeException) { null }
        }
        if (job.text.startsWith("@") || (intent.optJSONArray("repairs")?.length() ?: 0) > 0) {
            return ask(job, "Review in Personal Agent", "Check the full command and its interpretation in the app.", ActionKind.REVIEW_ONLY)
        }
        var access: JSONObject? = null
        if (VoicePlan.needsAccess(intent)) {
            val (code, value) = port.mac("GET", "/api/external-actions", null)
            if (job !in jobs || refused(job, code, value)) return
            access = value
        }
        val plan = VoicePlan.of(job.id, job.text, intent, access, "business", port.now(), age > staleMs)
        if (plan is VoicePlan.InApp) return ask(job, "Finish this in Personal Agent", plan.reason, ActionKind.REVIEW_ONLY)
        plan as VoicePlan.Preview
        val (code, view) = port.mac("POST", "/api/commands/preview", plan.body)
        if (job !in jobs || refused(job, code, view)) return
        if (view.opt("requestId") == job.id && view.opt("approvalRequired") == false && view.opt("taskId") is String) {
            return started(job, view.getString("taskId"))
        }
        val notice = VoicePlan.notice(plan, view) ?: return fail(job, "Your Mac's review did not match what was asked.")
        if (notice.kind == ActionKind.REVIEW_ONLY) return ask(job, notice.title, notice.text, notice.kind)
        job.digest = view.getString("digest")
        job.reviewVersion = exactReviewVersion
        if (!job.waited) apply(job, VoiceState.Sending(job.text), VoiceEvent.Accepted)
        if (!plan.auto) return ask(job, notice.title, notice.text, notice.kind)
        // A safe command the owner said is its own approval; the Mac still checks the pinned digest.
        job.auto = true
        job.stage = "approving"
        if (!persist()) return fail(job, "This phone could not keep the command.")
        sendApproval(job)
    }

    private fun ask(job: Job, title: String, text: String, kind: ActionKind) {
        job.stage = "approval"
        job.title = title
        job.detail = text
        job.kind = kind
        job.askedAt = port.now()
        if (kind == ActionKind.REVIEW_ONLY) job.digest = ""
        if (!persist()) return fail(job, "This phone could not keep the review.")
        apply(job, VoiceState.Sending(job.text), VoiceEvent.NeedsOk(job.id, title, kind, job.askedAt))
    }

    private suspend fun sendApproval(job: Job) {
        val (status, receipt) = port.mac("POST", "/api/commands/approve", JSONObject().put("requestId", job.id).put("digest", job.digest))
        if (job !in jobs || refused(job, status, receipt)) return
        started(job, receipt.getString("taskId"))
    }

    private suspend fun checkReceipt(job: Job) {
        val (status, receipt) = port.mac("POST", "/api/commands/receipt", JSONObject().put("requestId", job.id).put("digest", job.digest))
        if (job !in jobs || refused(job, status, receipt)) return
        val task = receipt.opt("taskId") as? String
        // Nothing was saved: the owner decides again.
        if (task != null) started(job, task)
        else if (job.reviewVersion == exactReviewVersion) ask(job, job.title, job.detail, job.kind)
        else ask(job, "Review in Personal Agent", "Check the full command in the app.", ActionKind.REVIEW_ONLY)
    }

    private fun started(job: Job, taskId: String) {
        job.stage = "running"
        job.taskId = taskId
        job.attempts = 0
        job.waited = false
        job.askedAt = port.now()
        persist()
        port.dismiss(job.id)
        port.log("Running")
    }

    private suspend fun follow(job: Job) {
        val (status, task) = port.mac("GET", "/api/tasks/" + job.taskId, null)
        if (job !in jobs || refused(job, status, task)) return
        when (task.optString("state")) {
            "completed" -> finish(job, VoiceEvent.Finished(job.taskId, VoicePlan.resultLine(task)))
            "failed", "cancelled" -> finish(job, VoiceEvent.Problem("Open Personal Agent for the details."))
            "blocked" -> if (task.has("providerApproval")) {
                remove(job)
                say(job, VoiceFlow.approvalLine)
                port.notice(VoiceNotice(job.id, "Your decision is needed", job.text.take(120), listOf(VoiceAction.REVIEW), taskId = job.taskId))
            } else finish(job, VoiceEvent.Problem("Open Personal Agent for the details."))
            else -> if (port.now() - job.askedAt > followMs) {
                remove(job)
                port.notice(VoiceNotice(job.id, "Still working", "Open Personal Agent to follow it.", taskId = job.taskId))
            }
        }
    }

    /** Handles an answer that is not a success. True when the step is over. */
    private fun refused(job: Job, status: Int, body: JSONObject): Boolean {
        if (status in 200..299) return false
        if (status == 401) {
            jobs.toList().forEach(::remove)
            port.notice(VoiceNotice(job.id, VoiceFlow.failureLine, "Pair this phone with your Mac again."))
        } else if (status < 500 || ++job.attempts >= 5) {
            fail(job, (body.opt("error") as? String)?.take(200) ?: "Your Mac did not accept this command.")
        } else persist()
        return true
    }

    private fun fail(job: Job, reason: String) = finish(job, VoiceEvent.Problem(reason))

    private fun finish(job: Job, event: VoiceEvent) {
        remove(job)
        apply(job, VoiceState.Running(job.taskId.ifEmpty { job.id }), event)
    }

    private fun remove(job: Job) {
        jobs.remove(job)
        persist()
    }

    private fun state(job: Job): VoiceState = VoiceState.NeedsApproval(job.id, job.title, job.kind, job.askedAt)

    /** Nothing is said out loud about a command from long ago. */
    private fun say(job: Job, line: String, then: (() -> Unit)? = null) {
        if (port.now() - job.saidAt <= quietAfterMs) port.say(line, then)
    }

    private fun apply(job: Job, from: VoiceState, event: VoiceEvent) {
        val (next, effects) = VoiceFlow.next(from, event)
        if (next != from) port.log(next.javaClass.simpleName)
        for (effect in effects) when (effect) {
            // A result can hold private text, so a locked phone only says that it is done.
            is VoiceEffect.Speak -> say(job, if (next is VoiceState.Done && !port.unlocked()) VoiceFlow.doneLine else effect.text,
                if (VoiceEffect.StartCapture in effects && !job.waited && port.unlocked()) ({ port.listen { said(job, it) } }) else null)
            is VoiceEffect.Notify -> port.notice(VoiceNotice(job.id, effect.title,
                when (next) { is VoiceState.NeedsApproval -> job.detail; is VoiceState.Failed -> VoiceFlow.failureLine; else -> job.text.take(120) },
                effect.actions, job.digest.takeIf { VoiceAction.APPROVE in effect.actions }, job.taskId.ifEmpty { null },
                approvalWindowMs.takeIf { next is VoiceState.NeedsApproval }))
            is VoiceEffect.Approve -> {
                job.stage = "approving"
                job.auto = false
                port.dismiss(job.id)
                if (!persist()) fail(job, "This phone could not keep the approval.")
            }
            is VoiceEffect.Drop -> { remove(job); port.dismiss(job.id) }
            else -> {}
        }
    }
}
