package local.personalagent.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class VoiceFlowTest {
    private fun run(start: VoiceState, vararg events: VoiceEvent): Pair<VoiceState, List<VoiceEffect>> {
        var state = start
        val effects = mutableListOf<VoiceEffect>()
        for (event in events) VoiceFlow.next(state, event).let { (next, more) -> state = next; effects += more }
        return state to effects
    }

    private fun asked(kind: ActionKind) = VoiceFlow.next(VoiceState.Sending("do it"), VoiceEvent.NeedsOk("id-1", "Send it", kind, 1_000))

    @Test fun `wake then speech sends exactly once after the 4 second cancel window`() {
        val (woken, first) = run(VoiceState.Idle, VoiceEvent.Wake)
        assertEquals(VoiceState.Listening, woken)
        assertEquals(listOf(VoiceEffect.Chime, VoiceEffect.Vibrate, VoiceEffect.Speak("Yes?"), VoiceEffect.StartCapture), first)
        val (confirming, shown) = run(woken, VoiceEvent.Heard("make a file", 10_000))
        assertEquals(VoiceState.Confirming("make a file", 14_000), confirming)
        assertEquals(listOf(VoiceEffect.ShowHeard("make a file")), shown)
        assertEquals(confirming to emptyList<VoiceEffect>(), run(confirming, VoiceEvent.Tick(13_999)))
        val (sending, effects) = run(confirming, VoiceEvent.Tick(14_000), VoiceEvent.Tick(14_001), VoiceEvent.Heard("again", 14_002))
        assertEquals(VoiceState.Sending("make a file"), sending)
        assertEquals(listOf(VoiceEffect.Send("make a file")), effects)
        assertEquals(listOf(VoiceEffect.Speak("On it.")), run(sending, VoiceEvent.Accepted).second)
    }

    @Test fun `cancel during the window sends nothing`() {
        val (state, effects) = run(VoiceState.Listening, VoiceEvent.Heard("send it", 0), VoiceEvent.Cancel, VoiceEvent.Tick(10_000))
        assertEquals(VoiceState.Idle, state)
        assertTrue(effects.none { it is VoiceEffect.Send })
    }

    @Test fun `an external send needs the unlocked Approve action and never voice yes`() {
        val (state, effects) = asked(ActionKind.EXTERNAL)
        assertEquals(listOf(VoiceEffect.Speak("This needs your OK. Check the notification."),
            VoiceEffect.Notify("Send it", listOf(VoiceAction.APPROVE, VoiceAction.REVIEW))), effects)
        for (word in listOf("yes", "yes go ahead", "approve")) assertEquals(state to emptyList<VoiceEffect>(), run(state, VoiceEvent.Said(word, 2_000)))
        assertEquals(state to emptyList<VoiceEffect>(), run(state, VoiceEvent.Approve("id-1", unlocked = false)))
        assertEquals(state to emptyList<VoiceEffect>(), run(state, VoiceEvent.Approve("another", unlocked = true)))
        val (running, approved) = run(state, VoiceEvent.Approve("id-1", unlocked = true), VoiceEvent.Approve("id-1", unlocked = true))
        assertEquals(VoiceState.Running("id-1"), running)
        assertEquals(listOf(VoiceEffect.Approve("id-1")), approved)
    }

    @Test fun `voice yes within 15 seconds approves a safe local task`() {
        val (state, effects) = asked(ActionKind.LOCAL_SAFE)
        assertEquals(VoiceEffect.Speak("Should I go ahead? Say yes or no."), effects.first())
        assertTrue(VoiceEffect.StartCapture in effects)
        assertEquals(listOf(VoiceEffect.Approve("id-1")), run(state, VoiceEvent.Said("Yes.", 16_000)).second)
        assertEquals(state to emptyList<VoiceEffect>(), run(state, VoiceEvent.Said("yes", 16_001)))
        assertEquals(state to emptyList<VoiceEffect>(), run(state, VoiceEvent.Said("yes but not now", 2_000)))
        assertEquals(VoiceState.Idle to listOf(VoiceEffect.Drop("id-1")), run(state, VoiceEvent.Said("no", 2_000)))
    }

    @Test fun `an action that needs the app only offers Review`() {
        val (state, effects) = asked(ActionKind.REVIEW_ONLY)
        assertEquals(VoiceEffect.Notify("Send it", listOf(VoiceAction.REVIEW)), effects.last())
        assertEquals(state to emptyList<VoiceEffect>(), run(state, VoiceEvent.Approve("id-1", unlocked = true)))
        assertEquals(state to emptyList<VoiceEffect>(), run(state, VoiceEvent.Said("yes", 2_000)))
        assertEquals(VoiceState.Idle to listOf(VoiceEffect.OpenReview("id-1")), run(state, VoiceEvent.Review("id-1")))
    }

    @Test fun `Mac offline queues the command and speaks the offline line`() {
        val (state, effects) = run(VoiceState.Listening, VoiceEvent.Heard("remind me", 0), VoiceEvent.Tick(4_000), VoiceEvent.Offline)
        assertEquals(VoiceState.Idle, state)
        assertEquals(1, effects.count { it == VoiceEffect.Send("remind me") })
        assertTrue(VoiceEffect.Speak("Your Mac is offline. I'll send it when it's back.") in effects)
        assertTrue(effects.none { it == VoiceEffect.Speak("On it.") })
    }

    @Test fun `done speaks the result line or Done and failure speaks one line`() {
        assertEquals(VoiceState.Done("t", "Saved hello.txt.") to listOf(VoiceEffect.Speak("Saved hello.txt."), VoiceEffect.Notify("Saved hello.txt.", emptyList())),
            run(VoiceState.Running("t"), VoiceEvent.Finished("t", "Saved hello.txt.")))
        assertEquals(VoiceState.Done("t", "Done."), run(VoiceState.Running("t"), VoiceEvent.Finished("t", null)).first)
        val (failed, effects) = run(VoiceState.Running("t"), VoiceEvent.Problem("Access changed."))
        assertEquals(VoiceState.Failed("Access changed."), failed)
        assertEquals(VoiceEffect.Speak("That didn't work. I've put the details in Personal Agent."), effects.first())
    }
}
