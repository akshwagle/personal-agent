package local.personalagent.android

import org.junit.Assert.assertEquals
import org.junit.Test

class AskTileServiceTest {
    @Test fun theMicrophoneStartsOnlyWhenHeyBabyIsAlreadyListening() {
        assertEquals(true, AskRequest.microphone(enabled = true, state = "listening"))
        assertEquals(false, AskRequest.microphone(enabled = false, state = "listening"))
        for (state in listOf("off", "resting", "starting", "heard", "working")) {
            assertEquals(false, AskRequest.microphone(enabled = true, state = state))
        }
    }

    @Test fun aTapIsUsedOnce() {
        AskRequest.offer()
        assertEquals(true, AskRequest.take())
        assertEquals(false, AskRequest.take())
    }
}
