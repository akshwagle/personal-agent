package local.personalagent.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ScreenReadPolicyTest {
    @Test fun `nothing is read until the owner attached that app`() {
        assertFalse(ScreenReadPolicy(emptySet()).mayRead("in.swiggy.android"))
        val policy = ScreenReadPolicy(setOf("in.swiggy.android"))
        assertTrue(policy.mayRead("in.swiggy.android"))
        assertFalse(policy.mayRead("com.zomato.android"))
    }

    @Test fun `this app and the system are never read even if listed`() {
        val policy = ScreenReadPolicy(setOf("local.personalagent.android", "com.android.systemui", "com.android.settings"))
        assertFalse(policy.mayRead("local.personalagent.android"))
        assertFalse(policy.mayRead("com.android.systemui"))
        assertFalse(policy.mayRead("com.android.settings"))
    }

    @Test fun `visible text is trimmed, de-duplicated, limited and drops password fields`() {
        val policy = ScreenReadPolicy(setOf("p"))
        val lines = policy.keep(listOf(ScreenText(" Biryani ", false), ScreenText("Biryani", false), ScreenText("secret", true), ScreenText("", false)) + (1..300).map { ScreenText("row $it", false) })
        assertEquals("Biryani", lines.first())
        assertFalse(lines.contains("secret"))
        assertEquals(200, lines.size)
    }
}
