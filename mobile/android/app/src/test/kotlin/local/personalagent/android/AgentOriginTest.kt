package local.personalagent.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class AgentOriginTest {
    private val base = "https://appassets.androidplatform.net"

    @Test fun `only asset-origin pages and known task or event ids are allowed`() {
        assertEquals(base, AgentOrigin.url)
        for (tab in AgentTab.entries) assertTrue(AgentOrigin.permitsPage(AgentOrigin.page(tab)))
        assertTrue(AgentOrigin.permitsPage("$base/?task=c5c34c92-d0bb-494e-aecc-6930b31f14d0"))
        assertTrue(AgentOrigin.permitsPage(AgentOrigin.event("event-12_a")!!))
        assertNull(AgentOrigin.event("no/slash"))
        for (page in listOf("$base/desktop", "$base/api/today", "$base/?view=inbox&other=1", "$base/?task=value", "$base/#command",
            "https://user@appassets.androidplatform.net/?view=inbox", "http://appassets.androidplatform.net/",
            "https://appassets.androidplatform.net:444/", "https://appassets.androidplatform.net.evil.invalid/", "file:///etc/hosts")) {
            assertFalse(page, AgentOrigin.permitsPage(page))
        }
        assertFalse(AgentOrigin.isSameOrigin("https://example.com/"))
    }

    @Test fun `the app serves only its bundled page files under a policy naming the signal server`() {
        assertEquals("index.html", PhonePages.file("")?.first)
        assertEquals("direct-link.js", PhonePages.file("direct-link.js")?.first)
        assertEquals("reach.js" to "text/javascript", PhonePages.file("reach.js"))
        assertEquals("completion-notice.js" to "text/javascript", PhonePages.file("completion-notice.js"))
        assertTrue(AgentOrigin.permitsPage("$base/?view=plugins"))
        for (path in listOf("plugins-view.js", "plugins.css", "conversation.js", "conversation.css")) assertEquals(path, PhonePages.file(path)?.first)
        for (id in listOf("gmail", "calendar", "drive", "slack", "github")) {
            assertEquals("assets/plugins/$id.svg" to "image/svg+xml", PhonePages.file("assets/plugins/$id.svg"))
        }
        for (path in listOf("sw.js", "api/today", "../model-en-in/uuid", "index.html/..")) assertNull(path, PhonePages.file(path))
        assertTrue(PhonePages.policy("https://signal.example.dev").contains("connect-src 'self' https://signal.example.dev wss://signal.example.dev;"))
        assertTrue(PhonePages.policy(null).contains("connect-src 'self';"))
    }

    @Test fun `a pairing code gives its signal server only while it is current and https`() {
        fun code(server: String, expires: Long) = "pa2://pair?s=$server&p=${"p".repeat(22)}&t=${"t".repeat(32)}&k=${"k".repeat(59)}&e=$expires"
        assertEquals("https://signal.example.dev", PairingCode.signalOrigin(code("https%3A%2F%2Fsignal.example.dev", 2_000), now = 1_000))
        assertEquals("https://localhost:19443", PairingCode.signalOrigin(" " + code("https%3A%2F%2Flocalhost%3A19443", 2_000) + "\n", now = 1_000))
        assertNull(PairingCode.signalOrigin(code("https%3A%2F%2Fsignal.example.dev", 1_000), now = 1_000))
        for (bad in listOf(code("http%3A%2F%2Fsignal.example.dev", 2_000), code("https%3A%2F%2Fa.dev%3B%20script-src%20*", 2_000),
            "personalagent://pair?v=1", "https://pair?s=https%3A%2F%2Fa.dev&e=2000", "pa2://other?e=2000", "")) {
            assertNull(bad, PairingCode.signalOrigin(bad, now = 1_000))
        }
    }

    @Test fun newSignalServerIsSavedOnlyWhenThePageAcceptsTheCode() {
        val choice = SignalChoice("https://old.example.dev")
        choice.offer("https://new.example.dev")
        assertEquals("https://new.example.dev", choice.current)
        assertEquals("https://old.example.dev", choice.saved)
        assertFalse(choice.answer("\"The pairing code is damaged.\""))
        assertEquals("https://old.example.dev", choice.current)
        choice.offer("https://new.example.dev")
        assertTrue(choice.answer("\"ok\""))
        assertEquals("https://new.example.dev", choice.saved)
        assertEquals("https://new.example.dev", choice.current)
        choice.clear()
        assertNull(choice.current)
    }

    @Test fun pairingLinkConfirmationNamesTheServerAndWhatIsLost() {
        val text = PairingCode.confirmation("https://signal.example.dev:8443", replacing = true)
        assertTrue(text.contains("signal.example.dev:8443"))
        assertTrue(text.contains("not yet sent") && text.contains("discarded"))
        assertTrue(text.contains("replaces"))
        assertFalse(PairingCode.confirmation("https://signal.example.dev", replacing = false).contains("replaces"))
    }
}
