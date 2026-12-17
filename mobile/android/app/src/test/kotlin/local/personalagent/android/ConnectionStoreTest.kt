package local.personalagent.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ConnectionStoreTest {
    private fun record(status: String = "connected", at: String = "2026-12-14T00:00:05.000Z", by: String = "mac", generation: Int = 0, revoked: Boolean = false, extra: String = "") =
        """{"id":"swiggy@mac","appKey":"swiggy","device":"mac","adapter":"official-mcp","status":"$status","requirements":[],"answers":{"use":"Compare"},"tokenRef":"mcp-mcp-swiggy-com","updatedAt":"$at","updatedBy":"$by","generation":$generation,"revoked":$revoked$extra}"""

    private fun store(initial: String? = null): Pair<ConnectionStore, () -> String?> {
        var saved: String? = initial
        return ConnectionStore({ saved }, { saved = it }) to { saved }
    }

    @Test fun aTieInTimeGoesToTheMac() {
        val (store, _) = store("[" + record(status = "failed", by = "phone") + "]")
        store.apply(ConnectionStore.parse("[" + record(status = "connected", by = "mac") + "]"))
        assertEquals("connected", store.all().single().status)
        val (other, _) = store("[" + record(status = "connected", by = "mac") + "]")
        other.apply(ConnectionStore.parse("[" + record(status = "failed", by = "phone") + "]"))
        assertEquals("connected", other.all().single().status)
    }

    @Test fun aRevokeBeatsALaterConnectedCopyOfTheSameGeneration() {
        val (store, _) = store("[" + record(status = "none", at = "2026-12-14T00:00:01.000Z", generation = 1, revoked = true) + "]")
        val changed = store.apply(ConnectionStore.parse("[" + record(status = "connected", at = "2026-12-14T00:00:09.000Z", by = "phone", generation = 1) + "]"))
        assertTrue(changed.isEmpty())
        assertTrue(store.all().single().revoked)
        store.apply(ConnectionStore.parse("[" + record(status = "connected", generation = 2) + "]"))
        assertFalse(store.all().single().revoked)
    }

    @Test fun labelsSayWhichDeviceHoldsTheConnection() {
        val connected = ConnectionStore.parse("[" + record() + "]").single()
        assertEquals("Connected through your Mac", ConnectionStore.label(connected))
        val waiting = ConnectionStore.parse("[" + record(status = "connecting") + "]").single()
        assertEquals("Finish signing in on your Mac", ConnectionStore.label(waiting))
        val phone = ConnectionStore.parse("[" + record().replace("swiggy@mac", "swiggy@phone").replace("\"device\":\"mac\"", "\"device\":\"phone\"") + "]").single()
        assertEquals("Connected on this phone", ConnectionStore.label(phone))
    }

    @Test fun aRecordThatCarriesATokenIsDropped() {
        assertTrue(ConnectionStore.parse("[" + record(extra = ""","token":"sk-abc"""") + "]").isEmpty())
        assertTrue(ConnectionStore.parse("[" + record().replace("mcp-mcp-swiggy-com", "has space") + "]").isEmpty())
    }

    @Test fun aSignInStepCarriesAnHttpsLinkTheOwnerOpensOnThePhone() {
        val step = """"requirements":[{"key":"sign-in","kind":"sign-in","label":"Open the sign-in page on your phone","done":false,"url":"https://svc.example/authorize?x=1"}]"""
        val waiting = ConnectionStore.parse("[" + record(status = "connecting").replace("\"requirements\":[]", step) + "]").single()
        assertEquals("https://svc.example/authorize?x=1", waiting.requirements.single().url)
        assertEquals("Finish signing in on this phone", ConnectionStore.label(waiting))
        assertTrue(ConnectionStore.parse("[" + record(status = "connecting").replace("\"requirements\":[]", step.replace("https://svc.example/authorize?x=1", "javascript:alert(1)")) + "]").isEmpty())
    }

    @Test fun garbageReadsAsNothing() {
        assertTrue(ConnectionStore.parse("not json").isEmpty())
        assertTrue(store("{").first.all().isEmpty())
        assertTrue(store(null).first.all().isEmpty())
    }

    @Test fun whatIsSavedIsWhatWasRead() {
        val (store, saved) = store()
        store.apply(ConnectionStore.parse("[" + record() + "]"))
        assertEquals("swiggy@mac", ConnectionStore.parse(saved()!!).single().id)
        assertFalse(saved()!!.contains("\"token\""))
    }
}
