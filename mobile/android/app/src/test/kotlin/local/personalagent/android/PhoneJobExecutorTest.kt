package local.personalagent.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PhoneJobExecutorTest {
    private class Env : PhoneEnv {
        var accessibility = true
        val attached = mutableSetOf<String>()
        val money = mutableSetOf<String>()
        val ran = mutableListOf<List<ScreenAction>>()
        val launched = mutableListOf<Pair<String, String?>>()
        var screen: List<String>? = listOf("Fixture shop", "Biryani 349")
        var outcome: LoopOutcome = LoopOutcome.Finished(1)
        override fun accessibilityOn() = accessibility
        override fun packageFor(label: String) = if (label == "Swiggy") "in.swiggy.android" else null
        override fun attach(pkg: String, money: Boolean) { attached += pkg; if (money) this.money += pkg }
        override fun detach(pkg: String) { attached -= pkg }
        override fun isAttached(pkg: String) = pkg in attached
        override fun isMoney(pkg: String) = pkg in money
        override fun intents(pkg: String) = listOf(IntentInfo("android.intent.action.VIEW", "https", "www.swiggy.com", true))
        override fun readScreen(pkg: String) = screen
        override fun run(pkg: String, steps: List<ScreenAction>, approved: Boolean): LoopOutcome { ran += steps; return outcome }
        override fun launch(pkg: String, commandId: String?): Boolean { launched += pkg to commandId; return LaunchGuard.allow(commandId) }
    }

    private fun job(vararg pairs: Pair<String, Any>) = JSONObject(mapOf(*pairs))

    @Test fun `status tells whether the switch is on and which package the label is`() {
        val answer = PhoneJobExecutor(Env()).handle(job("op" to "status", "app" to "Swiggy"))
        assertTrue(answer.getBoolean("ok")); assertTrue(answer.getBoolean("accessibility")); assertEquals("in.swiggy.android", answer.getString("package"))
        assertFalse(PhoneJobExecutor(Env().also { it.accessibility = false }).handle(job("op" to "status", "app" to "Swiggy")).getBoolean("accessibility"))
        assertFalse(PhoneJobExecutor(Env()).handle(job("op" to "status", "app" to "Nope")).getBoolean("ok"))
    }

    @Test fun `attach only works with the switch on, and detach removes it`() {
        val env = Env().also { it.accessibility = false }
        val executor = PhoneJobExecutor(env)
        assertFalse(executor.handle(job("op" to "attach", "app" to "Swiggy")).getBoolean("ok"))
        env.accessibility = true
        assertTrue(executor.handle(job("op" to "attach", "app" to "Swiggy")).getBoolean("ok"))
        assertTrue(env.isAttached("in.swiggy.android"))
        executor.handle(job("op" to "detach", "app" to "Swiggy"))
        assertFalse(env.isAttached("in.swiggy.android"))
    }

    @Test fun `tools lists what discovery found`() {
        val env = Env()
        assertFalse(PhoneJobExecutor(env).handle(job("op" to "tools", "app" to "Swiggy")).getBoolean("ok"))
        env.attach("in.swiggy.android", false)
        val answer = PhoneJobExecutor(env).handle(job("op" to "tools", "app" to "Swiggy"))
        val names = (0 until answer.getJSONArray("tools").length()).map { answer.getJSONArray("tools").getJSONObject(it).getString("name") }
        assertTrue(names.containsAll(listOf("read_screen", "tap", "open_https_link")))
    }

    @Test fun `every tool of an app attached as a money app is flagged money`() {
        val env = Env(); env.attach("in.swiggy.android", true)
        val answer = PhoneJobExecutor(env).handle(job("op" to "tools", "app" to "Swiggy"))
        val list = answer.getJSONArray("tools")
        assertTrue((0 until list.length()).all { list.getJSONObject(it).getBoolean("money") })
    }

    @Test fun `read_screen returns the visible text only for an attached app`() {
        val env = Env(); val executor = PhoneJobExecutor(env)
        assertFalse(executor.handle(job("op" to "call", "app" to "Swiggy", "tool" to "read_screen")).getBoolean("ok"))
        env.attach("in.swiggy.android", false)
        val answer = executor.handle(job("op" to "call", "app" to "Swiggy", "tool" to "read_screen"))
        assertTrue(answer.getBoolean("ok")); assertEquals("Fixture shop\nBiryani 349", answer.getString("data"))
    }

    @Test fun `tap runs one click step in the attached app`() {
        val env = Env().also { it.attach("in.swiggy.android", false) }
        val answer = PhoneJobExecutor(env).handle(JSONObject("""{"op":"call","app":"Swiggy","tool":"tap","args":{"label":"Add to cart"},"approved":true}"""))
        assertTrue(answer.getBoolean("ok"))
        assertEquals(listOf(listOf<ScreenAction>(ScreenAction.Click("Add to cart"))), env.ran)
    }

    @Test fun `a tap that is not approved on the Mac is not run`() {
        val env = Env().also { it.attach("in.swiggy.android", false) }
        val answer = PhoneJobExecutor(env).handle(JSONObject("""{"op":"call","app":"Swiggy","tool":"tap","args":{"label":"Add to cart"}}"""))
        assertFalse(answer.getBoolean("ok")); assertEquals("approval-needed", answer.getString("code"))
        assertTrue(env.ran.isEmpty())
    }

    @Test fun `an outcome that did not finish is reported as a failure with the reason`() {
        val env = Env().also { it.attach("in.swiggy.android", false); it.outcome = LoopOutcome.Failed(0, "Another app is in front, so nothing was tapped.") }
        val answer = PhoneJobExecutor(env).handle(JSONObject("""{"op":"call","app":"Swiggy","tool":"tap","args":{"label":"x"},"approved":true}"""))
        assertFalse(answer.getBoolean("ok")); assertTrue(answer.getString("data").contains("another app", ignoreCase = true))
    }

    @Test fun `opening a link needs the command id and goes through the launch guard`() {
        val env = Env().also { it.attach("in.swiggy.android", false) }
        val executor = PhoneJobExecutor(env)
        assertFalse(executor.handle(job("op" to "call", "app" to "Swiggy", "tool" to "open_https_link")).getBoolean("ok"))
        assertTrue(executor.handle(job("op" to "call", "app" to "Swiggy", "tool" to "open_https_link", "commandId" to "cmd-8f2a1c9e")).getBoolean("ok"))
        assertEquals(listOf("in.swiggy.android" to "cmd-8f2a1c9e"), env.launched.filter { it.second != null })
    }

    @Test fun `open_app needs the command id too`() {
        val env = Env().also { it.attach("in.swiggy.android", false) }
        val executor = PhoneJobExecutor(env)
        assertFalse(executor.handle(job("op" to "call", "app" to "Swiggy", "tool" to "open_app")).getBoolean("ok"))
        assertTrue(executor.handle(job("op" to "call", "app" to "Swiggy", "tool" to "open_app", "commandId" to "cmd-8f2a1c9e")).getBoolean("ok"))
    }

    @Test fun `unknown ops and tools are refused`() {
        val env = Env().also { it.attach("in.swiggy.android", false) }
        assertFalse(PhoneJobExecutor(env).handle(job("op" to "format-disk")).getBoolean("ok"))
        assertFalse(PhoneJobExecutor(env).handle(job("op" to "call", "app" to "Swiggy", "tool" to "rm_rf")).getBoolean("ok"))
    }
}
