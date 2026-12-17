package local.personalagent.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class DevicePluginsTest {
    @Test fun reportsOnlyKnownPluginsThatAreInstalled() {
        val installed = setOf("com.Slack", "com.google.android.gm", "com.example.unrelated")
        assertEquals(listOf("gmail", "slack"), DevicePlugins.installed { it in installed })
    }

    @Test fun reportsNothingWhenNoKnownAppIsInstalled() {
        assertTrue(DevicePlugins.installed { false }.isEmpty())
    }

    @Test fun queriesOnlyTheKnownPackagesSoTheFullAppListIsNeverRead() {
        assertEquals(setOf("calendar", "drive", "github", "gmail", "slack"), DevicePlugins.packages.values.toSet())
    }

    @Test fun acceptsOnlyTheFourDeviceActions() {
        assertTrue(DevicePlugins.actions.containsAll(listOf("status", "wake-on", "wake-off", "connection", "share-apps")))
        assertEquals(5, DevicePlugins.actions.size)
    }

    @Test fun `notify accepts only known sources and short titles`() {
        for (source in listOf("gmail", "calendar", "drive", "slack", "github", "chat", "files", "system")) {
            assertEquals("A task completed.", DevicePlugins.notice(4, source, "A task completed."))
        }
        assertEquals("a b", DevicePlugins.notice(4, "chat", " a\n\u0000b "))
        assertEquals("x".repeat(120), DevicePlugins.notice(4, "chat", "x".repeat(120)))
        assertEquals(null, DevicePlugins.notice(4, "chat", "x".repeat(121)))
        assertEquals(null, DevicePlugins.notice(4, "chat", " \n "))
        assertEquals(null, DevicePlugins.notice(4, "bank", "Hello"))
        assertEquals(null, DevicePlugins.notice(5, "chat", "Hello"))
        assertEquals(null, DevicePlugins.notice(4, null, "Hello"))
        assertEquals(null, DevicePlugins.notice(4, "chat", null))
    }

    @Test fun acceptsOnlyKnownPageStatesAndRoutes() {
        assertEquals("online" to "command", DevicePlugins.pageState("online", "command"))
        assertEquals("muted" to "settings", DevicePlugins.pageState("muted", "settings"))
        assertEquals(null, DevicePlugins.pageState("hacked", "command"))
        assertEquals(null, DevicePlugins.pageState("online", "javascript:alert(1)"))
        assertEquals(null, DevicePlugins.pageState("online", "task"))
    }

    @Test fun `a review target is accepted only with a task id and the matching key count`() {
        val task = "22222222-2222-4222-8222-222222222222"
        assertEquals("A task needs your attention.", DevicePlugins.notice(5, "chat", "A task needs your attention.", task))
        assertEquals(null, DevicePlugins.notice(4, "chat", "Hello", task))
        assertEquals(null, DevicePlugins.notice(5, "chat", "Hello", "javascript:alert(1)"))
        assertEquals(null, DevicePlugins.notice(5, "chat", "Hello", "../settings"))
        assertEquals("https://appassets.androidplatform.net/?task=$task", AgentOrigin.task(task))
        assertTrue(AgentOrigin.permitsPage(AgentOrigin.task(task)!!))
        assertEquals(null, AgentOrigin.task("x&view=settings"))
    }

    @Test fun `a review notice offers Review only`() {
        assertEquals(listOf("Review"), DevicePlugins.noticeActions("22222222-2222-4222-8222-222222222222"))
        assertEquals(emptyList<String>(), DevicePlugins.noticeActions(null))
    }

    @Test fun `the page text follows the phone's font size up to twice the normal size`() {
        assertEquals(100, DevicePlugins.textZoom(1.0f))
        assertEquals(130, DevicePlugins.textZoom(1.3f))
        assertEquals(200, DevicePlugins.textZoom(2.6f))
        assertEquals(85, DevicePlugins.textZoom(0.5f))
    }
}
