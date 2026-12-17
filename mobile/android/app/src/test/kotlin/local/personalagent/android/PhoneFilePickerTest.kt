package local.personalagent.android

import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

class PhoneFilePickerTest {
    @Test fun `selection stays exclusive through metadata and finishes exactly once`() {
        val picker = PhoneFilePickRequest<String>()
        val request = picker.begin("page")!!
        assertNull(picker.begin("second page"))
        assertSame(request, picker.receive(request.code))
        assertNull(picker.receive(request.code))
        assertNull(picker.begin("second page"))
        assertTrue(picker.finish(request))
        assertFalse(picker.finish(request))
        assertNull(picker.receive(request.code))
    }

    @Test fun `a cancelled page cannot deliver its in-flight result to the next page`() {
        val picker = PhoneFilePickRequest<String>()
        val previous = picker.begin("old page")!!
        assertSame(previous, picker.receive(previous.code))
        assertSame(previous, picker.cancel())
        val next = picker.begin("current page")!!
        assertFalse(picker.finish(previous))
        assertNull(picker.receive(previous.code))
        assertSame(next, picker.receive(next.code))
        assertTrue(picker.finish(next))
    }

    @Test fun `activity recreation preserves request numbering but drops previous callbacks`() {
        val before = PhoneFilePickRequest<String>()
        val previous = before.begin("previous Activity")!!
        val restored = PhoneFilePickRequest<String>(before.nextCode)
        val current = restored.begin("new Activity")!!
        assertNull(restored.receive(previous.code))
        assertFalse(restored.finish(previous))
        assertSame(current, restored.receive(current.code))
    }

    @Test fun `unknown and exact limit sizes can proceed to the upload review`() {
        assertTrue(phoneFileSizeAllowed(null))
        assertTrue(phoneFileSizeAllowed(0))
        assertTrue(phoneFileSizeAllowed(50L * 1024 * 1024))
        assertFalse(phoneFileSizeAllowed(50L * 1024 * 1024 + 1))
        assertFalse(phoneFileSizeAllowed(-1L))
    }
}
