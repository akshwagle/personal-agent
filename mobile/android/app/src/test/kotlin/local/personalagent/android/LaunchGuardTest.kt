package local.personalagent.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class LaunchGuardTest {
    @Test fun `no command id means no launch`() {
        assertFalse(LaunchGuard.allow(null))
        assertFalse(LaunchGuard.allow(""))
        assertFalse(LaunchGuard.allow("short"))
        assertFalse(LaunchGuard.allow("has spaces and ; shell"))
    }

    @Test fun `a command id from the owner's command is accepted`() {
        assertTrue(LaunchGuard.allow("cmd-8f2a1c9e"))
    }

    @Test fun `the launcher starts an app only after the guard and records which command opened it`() {
        val started = mutableListOf<String>()
        val noted = mutableListOf<String>()
        val launcher = AppLauncher(start = { started += it; true }, note = { noted += it })
        assertFalse(launcher.open("in.swiggy.android", null))
        assertEquals(emptyList<String>(), started)
        assertTrue(launcher.open("in.swiggy.android", "cmd-8f2a1c9e"))
        assertEquals(listOf("in.swiggy.android"), started)
        assertEquals(listOf("cmd-8f2a1c9e opened in.swiggy.android"), noted)
    }

    @Test fun `this app and system screens are never launched for a command`() {
        val launcher = AppLauncher(start = { true }, note = {})
        assertFalse(launcher.open("com.android.settings", "cmd-8f2a1c9e"))
        assertFalse(launcher.open("not a package", "cmd-8f2a1c9e"))
    }

    @Test fun `a tap is refused when another app is in front`() {
        assertEquals(null, ForegroundGuard.check("in.swiggy.android", "in.swiggy.android"))
        assertTrue(ForegroundGuard.check("in.swiggy.android", "com.instagram.android")!!.contains("another app", ignoreCase = true))
        assertTrue(ForegroundGuard.check("in.swiggy.android", null)!!.isNotEmpty())
    }

    @Test fun `a targeted driver runs steps only while the target app is in front`() {
        var front: String? = "in.swiggy.android"
        val ran = mutableListOf<ScreenAction>()
        val driver = TargetedDriver("in.swiggy.android", { front }, ScreenDriver { action, _ -> ran += action; ActionResult.Done })
        assertEquals(ActionResult.Done, driver.perform(ScreenAction.Click("Search"), false))
        front = "com.instagram.android"
        val refused = driver.perform(ScreenAction.Click("Like"), false)
        assertTrue(refused is ActionResult.Failed)
        assertEquals(listOf<ScreenAction>(ScreenAction.Click("Search")), ran)
    }

    @Test fun `a loop through a targeted driver ends on the first refused step`() {
        var front = "in.swiggy.android"
        val driver = TargetedDriver("in.swiggy.android", { front }, ScreenDriver { _, _ -> front = "com.other.app"; ActionResult.Done })
        val outcome = ActionLoop(driver).run(listOf(ScreenAction.Click("A"), ScreenAction.Click("B"), ScreenAction.Click("C"))) { _, _ -> true }
        assertEquals(LoopOutcome.Failed(1, "Another app is in front, so nothing was tapped."), outcome)
    }
}
