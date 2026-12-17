package local.personalagent.android

import android.app.Activity
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.service.quicksettings.TileService

/** A tap on the tile or widget, waiting for the app. It only asks for the composer; it carries no command. */
object AskRequest {
    private var waiting = false

    @Synchronized fun offer() { waiting = true }
    @Synchronized fun take(): Boolean = waiting.also { waiting = false }

    /** The microphone starts only when Hey Baby is already listening, so a tap never switches it on. */
    fun microphone(enabled: Boolean, state: String) = enabled && state == "listening"

    fun intent(context: Context): Intent = Intent(context, AskActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

    fun pending(context: Context): PendingIntent = PendingIntent.getActivity(context, 4, intent(context), PendingIntent.FLAG_IMMUTABLE)
}

/** Not exported: only this app's own tile and widget can ask for the composer and its microphone. */
class AskActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        AskRequest.offer()
        startActivity(Intent(this, MainActivity::class.java)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP))
        finish()
    }
}

/** The "Ask agent" Quick Settings tile. A locked phone asks to be unlocked first. */
class AskTileService : TileService() {
    override fun onClick() {
        super.onClick()
        if (isLocked) unlockAndRun(::open) else open()
    }

    @Suppress("DEPRECATION")
    private fun open() {
        if (Build.VERSION.SDK_INT >= 34) startActivityAndCollapse(AskRequest.pending(this))
        else startActivityAndCollapse(AskRequest.intent(this))
    }
}
