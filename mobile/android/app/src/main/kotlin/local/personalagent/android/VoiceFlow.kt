package local.personalagent.android

/*
 * One spoken command, from the wake word to the result. Pure: the service performs the effects and reports back
 * with events, so every rule about when something is sent or approved is tested on the JVM.
 */

/** Only [LOCAL_SAFE] can be approved by voice. [REVIEW_ONLY] can only be approved on its card in the app. */
internal enum class ActionKind { LOCAL_SAFE, EXTERNAL, REVIEW_ONLY }

internal enum class VoiceAction { CANCEL, APPROVE, REVIEW }

internal sealed class VoiceState {
    object Idle : VoiceState()
    object Listening : VoiceState()
    data class Confirming(val text: String, val until: Long) : VoiceState()
    data class Sending(val text: String) : VoiceState()
    data class Running(val taskId: String) : VoiceState()
    /** Before approval there is no task yet, so [taskId] is the command's requestId, which the approval repeats. */
    data class NeedsApproval(val taskId: String, val summary: String, val kind: ActionKind, val askedAt: Long) : VoiceState()
    data class Done(val taskId: String, val spoken: String) : VoiceState()
    data class Failed(val reason: String) : VoiceState()
}

internal sealed class VoiceEvent {
    object Wake : VoiceEvent()
    data class Heard(val text: String, val now: Long) : VoiceEvent()
    object NothingHeard : VoiceEvent()
    object Cancel : VoiceEvent()
    data class Tick(val now: Long) : VoiceEvent()
    /** The Mac has the command. */
    object Accepted : VoiceEvent()
    object Offline : VoiceEvent()
    data class NeedsOk(val taskId: String, val summary: String, val kind: ActionKind, val now: Long) : VoiceEvent()
    /** Speech heard after a question. */
    data class Said(val text: String, val now: Long) : VoiceEvent()
    /** The notification's Approve button. */
    data class Approve(val taskId: String, val unlocked: Boolean) : VoiceEvent()
    data class Review(val taskId: String) : VoiceEvent()
    data class Started(val taskId: String) : VoiceEvent()
    data class Finished(val taskId: String, val line: String?) : VoiceEvent()
    data class Problem(val reason: String) : VoiceEvent()
}

internal sealed class VoiceEffect {
    object Chime : VoiceEffect()
    object Vibrate : VoiceEffect()
    object StartCapture : VoiceEffect()
    /** Shows what was heard for [VoiceFlow.cancelWindowMs] with a Cancel button. */
    data class ShowHeard(val text: String) : VoiceEffect()
    data class Send(val text: String) : VoiceEffect()
    data class Speak(val text: String) : VoiceEffect()
    data class Notify(val title: String, val actions: List<VoiceAction>) : VoiceEffect()
    data class OpenReview(val taskId: String) : VoiceEffect()
    data class Approve(val taskId: String) : VoiceEffect()
    /** The owner said no: forget the waiting approval. Nothing ran. */
    data class Drop(val taskId: String) : VoiceEffect()
}

internal object VoiceFlow {
    const val cancelWindowMs = 4_000L
    const val answerWindowMs = 15_000L
    const val yesLine = "Yes?"
    const val sentLine = "On it."
    const val offlineLine = "Your Mac is offline. I'll send it when it's back."
    const val approvalLine = "This needs your OK. Check the notification."
    const val questionLine = "Should I go ahead? Say yes or no."
    const val doneLine = "Done."
    const val fullLine = "Too many commands are waiting. Check your notifications."
    const val failureLine = "That didn't work. I've put the details in Personal Agent."

    private val yes = setOf("yes", "yeah", "yep", "yes please", "go ahead", "yes go ahead")
    private val no = setOf("no", "nope", "no thanks", "cancel", "stop")

    fun next(state: VoiceState, event: VoiceEvent): Pair<VoiceState, List<VoiceEffect>> {
        val unchanged = state to emptyList<VoiceEffect>()
        return when (event) {
            VoiceEvent.Wake -> if (state is VoiceState.Idle || state is VoiceState.Done || state is VoiceState.Failed) {
                VoiceState.Listening to listOf(VoiceEffect.Chime, VoiceEffect.Vibrate, VoiceEffect.Speak(yesLine), VoiceEffect.StartCapture)
            } else unchanged
            is VoiceEvent.Heard -> if (state is VoiceState.Listening) {
                VoiceState.Confirming(event.text, event.now + cancelWindowMs) to listOf(VoiceEffect.ShowHeard(event.text))
            } else unchanged
            VoiceEvent.NothingHeard -> if (state is VoiceState.Listening) VoiceState.Idle to emptyList() else unchanged
            VoiceEvent.Cancel -> if (state is VoiceState.Confirming || state is VoiceState.Listening) VoiceState.Idle to emptyList() else unchanged
            is VoiceEvent.Tick -> if (state is VoiceState.Confirming && event.now >= state.until) {
                VoiceState.Sending(state.text) to listOf(VoiceEffect.Send(state.text))
            } else unchanged
            VoiceEvent.Accepted -> if (state is VoiceState.Sending) state to listOf(VoiceEffect.Speak(sentLine)) else unchanged
            VoiceEvent.Offline -> if (state is VoiceState.Sending) VoiceState.Idle to listOf(VoiceEffect.Speak(offlineLine),
                VoiceEffect.Notify(offlineLine, listOf(VoiceAction.CANCEL))) else unchanged
            is VoiceEvent.NeedsOk -> if (state is VoiceState.Sending) needsOk(event) else unchanged
            is VoiceEvent.Said -> answer(state, event) ?: unchanged
            is VoiceEvent.Approve -> if (state is VoiceState.NeedsApproval && state.taskId == event.taskId && event.unlocked &&
                state.kind != ActionKind.REVIEW_ONLY) {
                VoiceState.Running(state.taskId) to listOf(VoiceEffect.Approve(state.taskId))
            } else unchanged
            is VoiceEvent.Review -> if (state is VoiceState.NeedsApproval && state.taskId == event.taskId) {
                VoiceState.Idle to listOf(VoiceEffect.OpenReview(state.taskId))
            } else unchanged
            is VoiceEvent.Started -> if (state is VoiceState.Sending || state is VoiceState.Running) {
                VoiceState.Running(event.taskId) to emptyList()
            } else unchanged
            is VoiceEvent.Finished -> if (state is VoiceState.Sending || state is VoiceState.Running) {
                val spoken = event.line ?: doneLine
                VoiceState.Done(event.taskId, spoken) to listOf(VoiceEffect.Speak(spoken), VoiceEffect.Notify(spoken, emptyList()))
            } else unchanged
            is VoiceEvent.Problem -> if (state is VoiceState.Sending || state is VoiceState.Running) {
                VoiceState.Failed(event.reason) to listOf(VoiceEffect.Speak(failureLine), VoiceEffect.Notify(event.reason, emptyList()))
            } else unchanged
        }
    }

    private fun needsOk(event: VoiceEvent.NeedsOk): Pair<VoiceState, List<VoiceEffect>> {
        val state = VoiceState.NeedsApproval(event.taskId, event.summary, event.kind, event.now)
        val actions = if (event.kind == ActionKind.REVIEW_ONLY) listOf(VoiceAction.REVIEW) else listOf(VoiceAction.APPROVE, VoiceAction.REVIEW)
        val notice = VoiceEffect.Notify(event.summary, actions)
        return state to if (event.kind == ActionKind.LOCAL_SAFE) listOf(VoiceEffect.Speak(questionLine), notice, VoiceEffect.StartCapture)
        else listOf(VoiceEffect.Speak(approvalLine), notice)
    }

    private fun answer(state: VoiceState, event: VoiceEvent.Said): Pair<VoiceState, List<VoiceEffect>>? {
        if (state !is VoiceState.NeedsApproval || state.kind != ActionKind.LOCAL_SAFE) return null
        if (event.now - state.askedAt > answerWindowMs) return null
        return when (WakePhrase.normalize(event.text)) {
            in yes -> VoiceState.Running(state.taskId) to listOf(VoiceEffect.Approve(state.taskId))
            in no -> VoiceState.Idle to listOf(VoiceEffect.Drop(state.taskId))
            else -> null
        }
    }
}
