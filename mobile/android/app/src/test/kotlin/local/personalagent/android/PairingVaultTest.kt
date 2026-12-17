package local.personalagent.android

import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import javax.crypto.KeyGenerator

class PairingVaultTest {
    private val entries = mutableMapOf<String, String>()
    private val edits = mutableListOf<Map<String, String?>>()
    private var writeSucceeds = true
    private val store = object : VaultStore {
        override fun get(name: String) = entries[name]
        override fun edit(changes: Map<String, String?>): Boolean {
            edits += changes.toMap()
            if (!writeSucceeds) return false
            for ((name, value) in changes) {
                if (value == null) entries.remove(name) else entries[name] = value
            }
            return true
        }
    }
    private val aes = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    private val vault = PairingVault(store, AesGcmBox { aes })
    private val link = LinkSecrets("https://signal.example.invalid", "p".repeat(24), "t".repeat(43), ByteArray(32) { it.toByte() })
    private val device = DeviceAccess("d".repeat(64), "device-1")

    @Test fun `the pairing comes back and nothing readable is stored`() {
        assertTrue(vault.save(link))
        vault.saveDevice(device)
        vault.write("jobs", """{"text":"private words"}""")
        val loaded = vault.load()!!
        assertEquals(link.pairId, loaded.pairId)
        assertArrayEquals(link.key, loaded.key)
        assertEquals(device, vault.device())
        val stored = entries.values.joinToString()
        for (secret in listOf(link.token, "private words", device.token, "AAECAwQF")) assertFalse(stored.contains(secret))
    }

    @Test fun `a damaged or swapped entry reads as nothing`() {
        vault.save(link)
        vault.saveDevice(device)
        entries["device"] = entries.getValue("link")
        assertNull(vault.device())
        entries["link"] = "bm90IHNlYWxlZA"
        assertNull(vault.load())
    }

    @Test fun `another pairing removes the old device access, counters and waiting commands`() {
        vault.save(link)
        vault.saveDevice(device)
        vault.write("jobs", "x")
        vault.counters(LinkCounters(5, 6))
        // The same pairing again, for example without its hello, keeps them.
        vault.save(link)
        assertEquals(LinkCounters(5, 6), vault.counters())
        assertEquals("x", vault.read("jobs"))
        vault.save(LinkSecrets(link.signalUrl, "q".repeat(24), link.token, link.key))
        assertNull(vault.device())
        assertNull(vault.read("jobs"))
        assertEquals(LinkCounters(0, 0), vault.counters())
        assertTrue(vault.clear())
        assertNull(vault.load())
        assertEquals(setOf("managedSelection"), entries.keys)
    }

    @Test fun `a failing Keystore is a failure, not a crash`() {
        vault.save(link)
        val broken = PairingVault(store, AesGcmBox { throw java.security.ProviderException("keystore") })
        assertFalse(broken.write("jobs", "x"))
        assertNull(broken.read("link"))
        assertNull(broken.load())
    }

    @Test fun `the page's counters move in with its pairing and never go back`() {
        assertTrue(vault.save(link, pageCounters(link.pairId, 9L, 1_797_000_000_000L), replace = false, legacyDevice = device))
        assertEquals(LinkCounters(9, 1_797_000_000_000L), vault.counters())
        assertEquals(device, vault.device())
        assertEquals(1, edits.size)
        assertTrue(vault.save(link, pageCounters(link.pairId, 12L, 3L), replace = false))
        assertEquals(LinkCounters(12, 1_797_000_000_000L), vault.counters())
        assertTrue(vault.save(link, pageCounters("q".repeat(24), 99L, Long.MAX_VALUE), replace = false))
        assertTrue(vault.save(link, pageCounters(link.pairId, 99L, Long.MAX_VALUE), replace = false))
        assertEquals(LinkCounters(12, 1_797_000_000_000L), vault.counters())
    }

    @Test fun `failed replacement and forgetting preserve every previous value and require one durable edit`() {
        assertTrue(vault.save(link))
        assertTrue(vault.saveDevice(device))
        assertTrue(vault.write("jobs", "old waiting command"))
        assertTrue(vault.counters(LinkCounters(5, 6)))
        val old = entries.toMap()
        val current = vault.activePairing()!!
        val voice = vault.voiceBindingGeneration()
        val candidate = LinkSecrets("https://new.example.invalid", "q".repeat(24), link.token, link.key)
        writeSucceeds = false
        assertFalse(vault.save(candidate))
        assertEquals(5, edits.size)
        assertFalse(vault.clear())
        assertEquals(6, edits.size)
        assertEquals(old, entries)
        assertTrue(vault.isCurrent(current))
        assertEquals(voice, vault.voiceBindingGeneration())
        assertEquals("old waiting command", vault.read("jobs"))

        writeSucceeds = true
        assertTrue(vault.save(candidate))
        assertEquals(7, edits.size)
        assertFalse(vault.isCurrent(current))
        assertTrue(vault.voiceBindingGeneration() > voice)
        assertEquals(candidate.pairId, vault.load()?.pairId)
        assertNull(vault.device())
        assertNull(vault.read("jobs"))
        assertEquals(LinkCounters(0, 0), vault.counters())
        assertTrue(vault.clear())
        assertEquals(8, edits.size)
        assertNull(vault.load())
        assertTrue(vault.usesNativeSelection())
        assertFalse(vault.save(link, replace = false, legacyDevice = device))
        assertEquals(8, edits.size)
        assertNull(vault.load())
    }

    @Test fun `an old web pairing cannot replace native credentials and the same room with a new key is a new pairing`() {
        val withHello = LinkSecrets(link.signalUrl, link.pairId, link.token, link.key, "b".repeat(59))
        assertTrue(vault.save(withHello))
        assertTrue(vault.saveDevice(device))
        val first = vault.activePairing()!!
        assertTrue(vault.clearHello(first))
        assertTrue(vault.save(withHello, replace = false, legacyDevice = device))
        assertNull(vault.load()?.hello)
        assertEquals(1_000L, vault.reserveSendCounter(first, 1_000L))
        assertTrue(vault.saveReceivedCounter(first, 7L))
        val rekeyed = LinkSecrets(link.signalUrl, link.pairId, link.token, ByteArray(32) { 5 })
        assertFalse(vault.save(rekeyed, replace = false, legacyDevice = device))
        assertTrue(vault.isCurrent(first))
        assertTrue(vault.save(rekeyed, pageCounters(link.pairId, 9_999L, 18L)))
        assertFalse(vault.isCurrent(first))
        assertEquals(LinkCounters(0, 0), vault.counters())
        assertNull(vault.reserveSendCounter(first, 8_000L))
        assertFalse(vault.saveReceivedCounter(first, 101L))
        assertFalse(vault.clearHello(first))
        assertNull(vault.device())
    }

    @Test fun `device replacement and stale device clearing preserve pending commands until the correct commit`() {
        assertTrue(vault.save(link))
        assertTrue(vault.saveDevice(device))
        assertTrue(vault.write("jobs", "old job"))
        assertTrue(vault.counters(LinkCounters(5, 6)))
        val replacement = DeviceAccess("a".repeat(64), "device-2")
        val old = entries.toMap()
        writeSucceeds = false
        assertFalse(vault.saveDevice(replacement))
        assertFalse(vault.clearDevice(device.deviceId))
        assertEquals(old, entries)

        writeSucceeds = true
        assertTrue(vault.saveDevice(replacement))
        assertNull(vault.read("jobs"))
        assertTrue(vault.write("jobs", "new job"))
        assertFalse(vault.clearDevice(device.deviceId))
        assertEquals(replacement, vault.device())
        assertEquals("new job", vault.read("jobs"))
        assertTrue(vault.clearDevice(replacement.deviceId))
        assertNull(vault.device())
        assertNull(vault.read("jobs"))
        assertTrue(vault.clearDevice(replacement.deviceId))
        assertEquals(LinkCounters(5, 6), vault.counters())
    }

    private fun pageCounters(pairId: String, send: Long, recv: Long) =
        JSONObject().put("pairId", pairId).put("send", send).put("recv", recv)

    @Test fun `only a well formed pairing is accepted, over https or loopback`() {
        fun parsed(url: String, pair: String = link.pairId, key: String = "A".repeat(43)) =
            LinkSecrets.parse(url, pair, link.token, key, null)
        assertEquals("https://signal.example.invalid", parsed("https://signal.example.invalid/")!!.signalUrl)
        assertEquals("http://127.0.0.1:8788", parsed("http://127.0.0.1:8788")!!.signalUrl)
        assertNull(parsed("http://signal.example.invalid"))
        assertNull(parsed("https://user@signal.example.invalid"))
        assertNull(parsed("https://signal.example.invalid?x=1"))
        assertNull(parsed("https://signal.example.invalid", pair = "short"))
        assertNull(parsed("https://signal.example.invalid", key = "short"))
        assertFalse(link.toString().contains(link.token))
    }
}
