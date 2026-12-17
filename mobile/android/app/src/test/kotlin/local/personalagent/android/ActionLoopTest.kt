package local.personalagent.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class ActionLoopTest {
    private val search = ScreenAction.Click("Search")
    private val pay = ScreenAction.Click("Pay now")

    @Test fun `routine steps all run and the loop finishes`() {
        val seen = mutableListOf<ScreenAction>()
        val loop = ActionLoop({ action, _ -> seen.add(action); ActionResult.Done })
        assertEquals(LoopOutcome.Finished(2), loop.run(listOf(search, ScreenAction.Scroll)) { _, _ -> error("no question expected") })
        assertEquals(listOf<ScreenAction>(search, ScreenAction.Scroll), seen)
    }

    @Test fun `a held step asks the owner and runs only after a yes`() {
        val confirmedCalls = mutableListOf<Boolean>()
        val driver = ScreenDriver { _, confirmed -> confirmedCalls.add(confirmed); if (confirmed) ActionResult.Done else ActionResult.NeedsConfirm("Spends money") }
        assertEquals(LoopOutcome.Finished(1), ActionLoop(driver).run(listOf(pay)) { _, _ -> true })
        assertEquals(listOf(false, true), confirmedCalls)
    }

    @Test fun `a no from the owner ends the loop without running the step`() {
        val confirmedCalls = mutableListOf<Boolean>()
        val driver = ScreenDriver { _, confirmed -> confirmedCalls.add(confirmed); ActionResult.NeedsConfirm("Spends money") }
        val outcome = ActionLoop(driver).run(listOf(search, pay)) { _, _ -> false }
        assertTrue(outcome is LoopOutcome.Declined)
        assertEquals(listOf(false), confirmedCalls)
    }

    @Test fun `a failed or denied step ends the loop at that step`() {
        val driver = ScreenDriver { action, _ -> if (action == ScreenAction.Back) ActionResult.Failed("Not attached") else ActionResult.Done }
        assertEquals(LoopOutcome.Failed(1, "Not attached"), ActionLoop(driver).run(listOf(search, ScreenAction.Back, search)) { _, _ -> true })
    }

    @Test fun `more steps than the limit are refused before any run`() {
        var calls = 0
        val loop = ActionLoop({ _, _ -> calls += 1; ActionResult.Done }, maxSteps = 40)
        assertEquals(LoopOutcome.TooLong(40), loop.run(List(41) { search }) { _, _ -> true })
        assertEquals(0, calls)
    }

    @Test fun `stop ends the loop before the next step`() {
        lateinit var loop: ActionLoop
        var calls = 0
        loop = ActionLoop({ _, _ -> calls += 1; loop.stop(); ActionResult.Done })
        assertEquals(LoopOutcome.Stopped(1), loop.run(listOf(search, search, search)) { _, _ -> true })
        assertEquals(1, calls)
    }
}
