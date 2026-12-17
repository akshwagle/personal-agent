package local.personalagent.android

/** Whatever carries out one step on the screen. The Accessibility service is the real one; tests use a fake. */
fun interface ScreenDriver {
    fun perform(action: ScreenAction, confirmed: Boolean): ActionResult
}

sealed class LoopOutcome {
    data class Finished(val done: Int) : LoopOutcome()
    data class Stopped(val done: Int) : LoopOutcome()
    data class Declined(val done: Int, val reason: String) : LoopOutcome()
    data class Failed(val done: Int, val reason: String) : LoopOutcome()
    data class TooLong(val limit: Int) : LoopOutcome()
}

/**
 * Runs a list of steps one after another. It never runs more than [maxSteps] steps, stops at once when [stop] is called, asks
 * [confirm] before any step the policy holds, and ends on the first denied or failed step instead of trying another way.
 */
class ActionLoop(private val driver: ScreenDriver, private val maxSteps: Int = 40) {
    @Volatile private var stopped = false
    fun stop() { stopped = true }

    fun run(steps: List<ScreenAction>, confirm: (ScreenAction, String) -> Boolean): LoopOutcome {
        if (steps.size > maxSteps) return LoopOutcome.TooLong(maxSteps)
        var done = 0
        for (step in steps) {
            if (stopped) return LoopOutcome.Stopped(done)
            var result = driver.perform(step, false)
            if (result is ActionResult.NeedsConfirm) {
                if (stopped) return LoopOutcome.Stopped(done)
                if (!confirm(step, result.reason)) return LoopOutcome.Declined(done, result.reason)
                result = driver.perform(step, true)
            }
            when (result) {
                is ActionResult.Done -> done += 1
                is ActionResult.Failed -> return LoopOutcome.Failed(done, result.reason)
                is ActionResult.NeedsConfirm -> return LoopOutcome.Failed(done, result.reason)
            }
        }
        return LoopOutcome.Finished(done)
    }
}
