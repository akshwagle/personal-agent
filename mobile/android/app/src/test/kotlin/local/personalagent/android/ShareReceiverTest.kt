package local.personalagent.android

import org.junit.Assert.assertEquals
import org.junit.Test

class ShareReceiverTest {
    private val send = "android.intent.action.SEND"

    @Test fun takesSharedTextAndLinks() {
        assertEquals("hello", SharedText.parse(send, "text/plain", "  hello  "))
        assertEquals("https://example.test/a?b=1", SharedText.parse(send, "text/plain; charset=utf-8", "https://example.test/a?b=1"))
        assertEquals("one\ntwo\tthree", SharedText.parse(send, "text/plain", "one\r\ntwo\tthree"))
    }

    @Test fun refusesEverythingElse() {
        assertEquals(null, SharedText.parse("android.intent.action.VIEW", "text/plain", "hello"))
        assertEquals(null, SharedText.parse("android.intent.action.SEND_MULTIPLE", "text/plain", "hello"))
        assertEquals(null, SharedText.parse(send, "image/png", "hello"))
        assertEquals(null, SharedText.parse(send, null, "hello"))
        assertEquals(null, SharedText.parse(send, "text/plain", null))
        assertEquals(null, SharedText.parse(send, "text/plain", " \u0000\n "))
    }

    @Test fun limitsTheSizeAndDropsHiddenCharacters() {
        assertEquals(SharedText.LIMIT, SharedText.parse(send, "text/plain", "x".repeat(5_000_000))!!.length)
        assertEquals("pay abc", SharedText.parse(send, "text/plain", "pay ‮abc⁦\u0007"))
        // A cut never leaves half of a two-part character.
        assertEquals("x".repeat(SharedText.LIMIT - 1), SharedText.parse(send, "text/plain", "x".repeat(SharedText.LIMIT - 1) + "😀"))
    }

    @Test fun holdsOneShareUntilItIsTaken() {
        SharedText.offer("first")
        SharedText.offer("second")
        assertEquals("second", SharedText.take())
        assertEquals(null, SharedText.take())
    }
}
