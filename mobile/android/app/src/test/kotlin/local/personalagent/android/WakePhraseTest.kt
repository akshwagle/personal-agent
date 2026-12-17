package local.personalagent.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class WakePhraseTest {
    @Test fun matchesTheWakePhraseAsWholeWords() {
        assertTrue(WakePhrase.matches("hey baby"))
        assertTrue(WakePhrase.matches("[unk] Hey, Baby!"))
        assertTrue(WakePhrase.matches("hey babe"))
        assertFalse(WakePhrase.matches("hi babe"))
        assertFalse(WakePhrase.matches("hi baby"))
        assertFalse(WakePhrase.matches("hey babysitter"))
        assertFalse(WakePhrase.matches("they baby"))
        assertFalse(WakePhrase.matches("[unk]"))
        assertFalse(WakePhrase.matches(""))
    }

    @Test fun stripsTheWakePhraseAndRejectsEmptyCommands() {
        assertEquals("remind me to call mom at 6 pm", WakePhrase.command("Hey Baby, remind me to call mom at 6 pm"))
        assertEquals("Make a file notes.txt", WakePhrase.command("hey baby hey baby Make a file notes.txt"))
        assertEquals("what's on my calendar", WakePhrase.command("  what's on my calendar "))
        assertNull(WakePhrase.command("Hey baby."))
        assertNull(WakePhrase.command("   "))
        assertNull(WakePhrase.command(null))
        val longCommand = "a".repeat(5000) + " keep these last words"
        assertEquals(longCommand, WakePhrase.command("Hey Baby, $longCommand"))
    }

    @Test fun buildsGrammarAndValidatesUtteranceIds() {
        assertEquals("[\"hey baby\",\"hey babe\",\"[unk]\"]", WakePhrase.grammarJson())
        assertTrue(WakePhrase.validUtterance("0f8fad5b-d9cb-469f-a165-70867728950e"))
        assertFalse(WakePhrase.validUtterance("not-a-uuid"))
        assertFalse(WakePhrase.validUtterance(null))
    }
}
