package local.personalagent.android

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Assert.assertEquals
import org.junit.Test

class WakePolicyTest {
    @Test fun `battery saver stops listening`() {
        assertFalse(WakePolicy.shouldListen(powerSave = true, batteryPercent = 90, enabled = true))
    }

    @Test fun `below 15 percent stops listening`() {
        assertFalse(WakePolicy.shouldListen(powerSave = false, batteryPercent = 14, enabled = true))
        assertTrue(WakePolicy.shouldListen(powerSave = false, batteryPercent = 15, enabled = true))
    }

    @Test fun `enabled and healthy listens`() {
        assertTrue(WakePolicy.shouldListen(powerSave = false, batteryPercent = 80, enabled = true))
        assertFalse(WakePolicy.shouldListen(powerSave = false, batteryPercent = 80, enabled = false))
        // A phone that reports no level is not treated as empty.
        assertTrue(WakePolicy.shouldListen(powerSave = false, batteryPercent = -1, enabled = true))
    }

    @Test fun `a listening service is never put in the foreground again, and a refusal asks for a tap`() {
        var starts = 0
        var notices = 0
        assertTrue(WakePolicy.enterForeground(true, { starts++; false }, { notices++ }))
        assertEquals(0 to 0, starts to notices)
        assertTrue(WakePolicy.enterForeground(false, { true }, { notices++ }))
        assertFalse(WakePolicy.enterForeground(false, { false }, { notices++ }))
        assertEquals(1, notices)
    }
}
