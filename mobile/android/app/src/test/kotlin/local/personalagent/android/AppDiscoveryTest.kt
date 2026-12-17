package local.personalagent.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class AppDiscoveryTest {
    private val view = IntentInfo("android.intent.action.VIEW", "https", "www.swiggy.com", exported = true)

    @Test fun `every app gets the screen tools, read ones are read and tapping is act`() {
        val tools = AppDiscovery.toolsFor("in.swiggy.android", "Swiggy", emptyList(), emptyList(), money = false).associateBy { it.name }
        assertEquals("read", tools.getValue("read_screen").kind)
        assertEquals("read", tools.getValue("scroll").kind)
        assertEquals("read", tools.getValue("go_back").kind)
        assertEquals("act", tools.getValue("tap").kind)
        assertEquals("act", tools.getValue("type_text").kind)
        assertTrue(tools.getValue("open_app").needsFront)
    }

    @Test fun `an exported view link becomes a read tool that needs the app in front`() {
        val tools = AppDiscovery.toolsFor("in.swiggy.android", "Swiggy", listOf(view), emptyList(), money = false)
        val link = tools.single { it.name == "open_https_link" }
        assertEquals("read", link.kind)
        assertTrue(link.needsFront)
    }

    @Test fun `an intent that is not exported is never offered`() {
        val tools = AppDiscovery.toolsFor("p.q", "Q", listOf(view.copy(exported = false)), emptyList(), money = false)
        assertFalse(tools.any { it.name.endsWith("_link") })
    }

    @Test fun `a shortcut becomes an act tool with a safe name`() {
        val tools = AppDiscovery.toolsFor("p.q", "Q", emptyList(), listOf("Reorder last meal!", "x\"; rm -rf /"), money = false)
        val names = tools.filter { it.name.startsWith("shortcut_") }.map { it.name }
        assertTrue(names.contains("shortcut_reorder_last_meal"))
        assertTrue(names.all { Regex("^[a-z0-9_]{1,48}$").matches(it) })
        assertTrue(tools.filter { it.name.startsWith("shortcut_") }.all { it.kind == "act" })
    }

    @Test fun `a shortcut or tool that sends, pays or deletes is flagged`() {
        val tools = AppDiscovery.toolsFor("p.q", "Q", emptyList(), listOf("Pay bill", "Delete history", "Open menu"), money = false).associateBy { it.name }
        assertTrue(tools.getValue("shortcut_pay_bill").money)
        assertTrue(tools.getValue("shortcut_delete_history").irreversible)
        assertFalse(tools.getValue("shortcut_open_menu").money)
    }

    @Test fun `in a money app every tool carries the money flag`() {
        val tools = AppDiscovery.toolsFor("com.sbi.yono", "YONO", listOf(view), emptyList(), money = true)
        assertTrue(tools.all { it.money })
    }

    @Test fun `the list is capped and names are unique`() {
        val shortcuts = (1..80).map { "Thing $it" }
        val tools = AppDiscovery.toolsFor("p.q", "Q", emptyList(), shortcuts, money = false)
        assertTrue(tools.size <= 25)
        assertEquals(tools.size, tools.map { it.name }.toSet().size)
    }
}
