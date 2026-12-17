package local.personalagent.android

import android.content.Context
import android.content.Intent
import android.net.Uri

/** The real phone behind [PhoneJobExecutor]: the Accessibility service, the package manager and the command-gated launcher. */
class AndroidPhoneEnv(private val context: Context, private val launcher: AppLauncher = AppLauncher(contextStarter(context)) { }) : PhoneEnv {
    private val attached = linkedSetOf<String>()
    private val money = linkedSetOf<String>()
    private fun service() = AgentAccessibilityService.instance

    override fun accessibilityOn() = service() != null

    override fun packageFor(label: String): String? {
        val manager = context.packageManager
        val main = Intent(Intent.ACTION_MAIN).addCategory(Intent.CATEGORY_LAUNCHER)
        return manager.queryIntentActivities(main, 0).firstOrNull { it.loadLabel(manager).toString().trim().equals(label.trim(), ignoreCase = true) }?.activityInfo?.packageName
    }

    override fun attach(pkg: String, money: Boolean) {
        attached += pkg; if (money) this.money += pkg
        AgentAccessibilityService.attach(attached.toSet(), this.money.toSet())
    }

    override fun detach(pkg: String) {
        attached -= pkg; money -= pkg
        AgentAccessibilityService.attach(attached.toSet(), money.toSet())
    }

    override fun isAttached(pkg: String) = pkg in attached
    override fun isMoney(pkg: String) = pkg in money

    override fun intents(pkg: String): List<IntentInfo> {
        val view = Intent(Intent.ACTION_VIEW, Uri.parse("https://example.com")).addCategory(Intent.CATEGORY_BROWSABLE).setPackage(pkg)
        return context.packageManager.queryIntentActivities(view, 0).map { IntentInfo("android.intent.action.VIEW", "https", null, it.activityInfo.exported) }
    }

    override fun readScreen(pkg: String): List<String>? {
        val service = service() ?: return null
        return if (service.foregroundPackage() == pkg) service.readVisibleText() else null
    }

    override fun run(pkg: String, steps: List<ScreenAction>, approved: Boolean): LoopOutcome {
        val service = service() ?: return LoopOutcome.Failed(0, "The Accessibility service is off.")
        return service.runFor(pkg, steps) { _, _ -> approved }
    }

    override fun launch(pkg: String, commandId: String?) = launcher.open(pkg, commandId)
}
