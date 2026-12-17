package local.personalagent.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BootNoticeTest {
    @Test fun noticesOnlyAfterRestartWhileHeyBabyWasTurnedOn() {
        assertTrue(BootNotice.shouldNotify("android.intent.action.BOOT_COMPLETED", enabled = true))
        assertFalse(BootNotice.shouldNotify("android.intent.action.BOOT_COMPLETED", enabled = false))
        assertFalse(BootNotice.shouldNotify("android.intent.action.MY_PACKAGE_REPLACED", enabled = true))
        assertFalse(BootNotice.shouldNotify(null, enabled = true))
    }

    @Test fun saysWhatHappenedAndWhatToDo() {
        assertEquals("Tap to turn Hey Baby back on", BootNotice.title)
        assertEquals("Android stopped it, and only opening the app can start it again.", BootNotice.text)
    }
}
