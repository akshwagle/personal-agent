package local.personalagent.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class ReleaseManifestTest {
    @Test fun `release manifest has no DEBUG_VOICE receiver`() {
        // A release build is made from the main (and any release) sources; only src/debug may name the broadcast.
        val shipped = listOf(File("src/main"), File("src/release")).flatMap { it.walkTopDown().filter(File::isFile) }
            .filter { it.extension in setOf("xml", "kt", "java") }
        assertTrue(shipped.any { it.name == "AndroidManifest.xml" })
        assertEquals(emptyList<File>(), shipped.filter { file -> file.readText().let { "DEBUG_VOICE" in it || "DebugVoiceReceiver" in it } })
        val debug = File("src/debug/AndroidManifest.xml").readText()
        assertTrue("DEBUG_VOICE" in debug && "android.permission.DUMP" in debug)
    }

    @Test fun `approvals come only through a receiver other apps cannot reach`() {
        val manifest = File("src/main/AndroidManifest.xml").readText()
        assertTrue("""<receiver android:name=".VoiceActionReceiver" android:exported="false" />""" in manifest)
        assertTrue("""android:stopWithTask="false"""" in manifest)
    }
}
