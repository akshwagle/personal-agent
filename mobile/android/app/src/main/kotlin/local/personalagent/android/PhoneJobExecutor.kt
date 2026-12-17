package local.personalagent.android

import org.json.JSONArray
import org.json.JSONObject

/** What the executor needs from the phone. [AndroidPhoneEnv] is the real one; tests use a fake. */
interface PhoneEnv {
    fun accessibilityOn(): Boolean
    fun packageFor(label: String): String?
    fun attach(pkg: String, money: Boolean = false)
    fun detach(pkg: String)
    fun isAttached(pkg: String): Boolean
    fun isMoney(pkg: String): Boolean
    fun intents(pkg: String): List<IntentInfo>
    fun readScreen(pkg: String): List<String>?
    fun run(pkg: String, steps: List<ScreenAction>, approved: Boolean): LoopOutcome
    fun launch(pkg: String, commandId: String?): Boolean
}

/**
 * Answers the Mac's requests about one phone app: status, attach, detach, tools and call. Reading is free once the owner has
 * attached the app. A step that changes anything runs only when the Mac says the owner approved that exact call, and the
 * phone's own [ScreenActionPolicy] still applies underneath. Opening an app needs the id of a command ([LaunchGuard]).
 */
class PhoneJobExecutor(private val env: PhoneEnv) {
    private fun no(code: String, data: String = "") = JSONObject().put("ok", false).put("code", code).put("data", data)
    private fun ok() = JSONObject().put("ok", true)

    fun handle(job: JSONObject): JSONObject {
        val op = job.optString("op")
        val label = job.optString("app")
        val pkg = env.packageFor(label)
        return when (op) {
            "status" -> if (pkg == null) no("not-installed") else ok().put("accessibility", env.accessibilityOn()).put("package", pkg)
            "attach" -> when {
                pkg == null -> no("not-installed")
                !env.accessibilityOn() -> no("permission-missing")
                else -> { env.attach(pkg, job.optBoolean("money")); ok() }
            }
            "detach" -> { if (pkg != null) env.detach(pkg); ok() }
            "tools" -> if (pkg == null || !env.isAttached(pkg)) no("not-connected") else {
                val list = AppDiscovery.toolsFor(pkg, label, env.intents(pkg), emptyList(), money = env.isMoney(pkg))
                ok().put("tools", JSONArray(list.map { JSONObject().put("name", it.name).put("description", it.description).put("kind", it.kind)
                    .put("money", it.money).put("irreversible", it.irreversible).put("needsFront", it.needsFront) }))
            }
            "call" -> if (pkg == null || !env.isAttached(pkg)) no("not-connected") else call(pkg, job)
            else -> no("bad-op")
        }
    }

    private fun call(pkg: String, job: JSONObject): JSONObject {
        val tool = job.optString("tool")
        val args = job.optJSONObject("args") ?: JSONObject()
        val approved = job.optBoolean("approved")
        fun step(action: ScreenAction): JSONObject {
            if (!approved) return no("approval-needed")
            return when (val outcome = env.run(pkg, listOf(action), approved)) {
                is LoopOutcome.Finished -> ok().put("data", "done")
                is LoopOutcome.Declined -> no("approval-needed", outcome.reason)
                is LoopOutcome.Failed -> no("failed", outcome.reason)
                is LoopOutcome.Stopped -> no("stopped")
                is LoopOutcome.TooLong -> no("failed", "Too many steps.")
            }
        }
        return when {
            tool == "read_screen" -> env.readScreen(pkg)?.let { ok().put("data", it.joinToString("\n")) } ?: no("failed", "That app is not in front.")
            // Scrolling and going back only move around; they do not change anything in the app.
            tool == "scroll" -> env.run(pkg, listOf(ScreenAction.Scroll), true).let { if (it is LoopOutcome.Finished) ok().put("data", "done") else no("failed") }
            tool == "go_back" -> env.run(pkg, listOf(ScreenAction.Back), true).let { if (it is LoopOutcome.Finished) ok().put("data", "done") else no("failed") }
            tool == "tap" -> args.optString("label").takeIf { it.isNotBlank() }?.let { step(ScreenAction.Click(it.take(200), args.optString("role").ifEmpty { null })) } ?: no("failed", "A tap needs the text of a control.")
            tool == "type_text" -> step(ScreenAction.Type(args.optString("text").take(500), intoPasswordField = false))
            tool == "open_app" || Regex("^open_[a-z0-9]+_link$").matches(tool) ->
                if (env.launch(pkg, job.optString("commandId").ifEmpty { null })) ok().put("data", "opened") else no("no-command")
            else -> no("no-route")
        }
    }
}
