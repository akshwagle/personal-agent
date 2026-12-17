package local.personalagent.android

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.UUID
import javax.crypto.KeyGenerator

class AndroidNoteTest {
    private val time = 2_000_000_000_000L
    private val task = "11111111-2222-3333-4444-555555555555"
    private val requestId = "88888888-7777-6666-5555-444444444444"
    private val firstLease = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
    private val secondLease = "aaaaaaaa-bbbb-cccc-dddd-ffffffffffff"
    private val identity = DeviceAccess("d".repeat(64), "device-1")
    private val link = LinkSecrets("https://signal.example.invalid", "p".repeat(24), "t".repeat(43), ByteArray(32) { 4 })
    private val entries = mutableMapOf<String, String>()
    private var commit = true
    private var damageNote = false
    private val store = object : VaultStore {
        override fun get(name: String) = entries[name]

        override fun edit(changes: Map<String, String?>): Boolean {
            if (!commit) return false
            for ((name, value) in changes) {
                if (value == null) entries.remove(name)
                else entries[name] = if (name == androidNotesEntry && damageNote) "broken" else value
            }
            return true
        }
    }
    private val key = KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    private fun vault() = PairingVault(store, AesGcmBox { key })
    private fun pair(vault: PairingVault): PairingVault {
        assertTrue(vault.save(link))
        assertTrue(vault.saveDevice(identity))
        return vault
    }

    private fun savePayload(taskId: String = task, deviceId: String = identity.deviceId, title: String = "Fixture note", text: String = "Keep this exact text.",
        lease: String = firstLease, expiresAt: Long = time + 45_000) = JSONObject().put("id", requestId).put("action", "save-note")
        .put("taskId", taskId).put("deviceId", deviceId).put("title", title).put("text", text).put("lease", lease).put("expiresAt", expiresAt)
        .put("digest", androidNoteDigest(taskId, deviceId, title, text))

    private fun save(payload: JSONObject = savePayload()) = AndroidNoteSave.parse(payload, time)!!

    @Test fun `exact note digest matches the browser and node JSON wire format`() {
        val title = "A/B \"quoted\" 📎"
        val text = "tabs\tnewline\nreturn\r\\ slash /\b\u000c\u0000\u001f\u2028\u2029 café"
        val expected = "eb401b4017f02916ad3a2f6f0c3feb6e6b707342cd2782d5713b27bcc2dcb254"
        assertEquals(expected, androidNoteDigest(task, identity.deviceId, title, text))
        val validText = text.replace("\u0000", "") + " and cafe\u0301"
        val parsed = save(savePayload(title = title, text = validText))
        assertEquals(title, parsed.note.title)
        assertEquals(validText, parsed.note.text)
        assertEquals(androidNoteDigest(task, identity.deviceId, title, validText), parsed.note.digest)
    }

    @Test fun `requests reject invalid scope stale leases and oversized UTF8 without trimming approved text`() {
        for (payload in listOf(savePayload(taskId = "wrong"), savePayload(deviceId = "a/b"), savePayload(lease = "wrong"),
            savePayload(expiresAt = time), savePayload(expiresAt = time - 1), savePayload(expiresAt = time + 60_001),
            savePayload(title = "t".repeat(121)), savePayload(title = " padded title"), savePayload(title = "line\nbreak"),
            savePayload(text = "é".repeat(4001)), savePayload(text = "bad \uD800"), savePayload(text = "a\u0000b"), savePayload(text = " \u00a0"),
            savePayload().put("digest", "a".repeat(64)), savePayload().put("extra", true), savePayload().put("expiresAt", time.toString()))) {
            assertNull(AndroidNoteSave.parse(payload, time))
        }
        val text = "é".repeat(4000)
        assertEquals(text, save(savePayload(text = text)).note.text)
        assertEquals(" \n retained ", save(savePayload(text = " \n retained ")).note.text)
        assertNotNull(AndroidNoteSave.parse(savePayload(expiresAt = time + 60_000), time))
    }

    @Test fun `a checked note survives vault recreation and accepts exact replay under a fresh lease`() {
        val original = pair(vault())
        val requested = save()
        val note = original.saveAndroidNote(requested) { time }!!
        assertEquals(requested.note.digest, note.digest)
        assertTrue(note.receipt().getBoolean("saved"))
        assertEquals(setOf("taskId", "digest", "saved"), note.receipt().keys().asSequence().toSet())
        assertFalse(entries.getValue(androidNotesEntry).contains(note.text))
        assertFalse(entries.getValue(androidNotesEntry).contains(note.title))
        val prior = entries.toMap()
        val restored = vault()
        val read = JSONObject().put("id", requestId).put("action", "read-note").put("taskId", task).put("digest", note.digest)
        val same = restored.readAndroidNote(AndroidNoteRead.parse(read)!!)!!
        assertEquals(setOf("taskId", "digest", "title", "text"), same.view().keys().asSequence().toSet())
        assertEquals(note.text, same.text)
        assertTrue(restored.saveAndroidNote(save(savePayload(lease = secondLease))) { time }!!.matches(note))
        assertNull(restored.saveAndroidNote(save(savePayload(text = "changed"))) { time })
        assertNull(restored.readAndroidNote(AndroidNoteRead(task, "a".repeat(64))))
        assertNull(AndroidNoteRead.parse(read.put("extra", true)))
        assertEquals(prior, entries)
    }

    @Test fun `expired or foreign leases and failed or corrupted writes cannot produce receipts`() {
        val target = vault()
        assertNull(target.saveAndroidNote(save()) { time })
        pair(target)
        assertNull(target.saveAndroidNote(save(savePayload(deviceId = "device-2"))) { time })
        val short = save(savePayload(expiresAt = time + 25))
        var checked = 0
        assertNull(target.saveAndroidNote(short) { if (++checked == 1) time else time + 25 })
        commit = false
        assertNull(target.saveAndroidNote(save()) { time })
        assertFalse(entries.containsKey(androidNotesEntry))
        commit = true
        damageNote = true
        assertNull(target.saveAndroidNote(save()) { time })
        damageNote = false
        assertNull(target.saveAndroidNote(save()) { time })
        assertEquals("broken", entries[androidNotesEntry])
    }

    @Test fun `successful replacement and Forget clear encrypted notes with the previous pairing`() {
        val target = pair(vault())
        val requested = save()
        val read = AndroidNoteRead(task, requested.note.digest)
        assertNotNull(target.saveAndroidNote(requested) { time })
        val prior = entries.toMap()
        assertTrue(target.save(link))
        assertTrue(target.saveDevice(identity))
        assertNotNull(target.readAndroidNote(read))
        assertFalse(target.clearDevice("other-phone"))
        assertNotNull(target.readAndroidNote(read))
        commit = false
        assertFalse(target.clear())
        assertEquals(prior[androidNotesEntry], entries[androidNotesEntry])
        assertNotNull(target.readAndroidNote(read))
        commit = true
        val other = LinkSecrets(link.signalUrl, "q".repeat(24), link.token, link.key)
        assertTrue(target.save(other))
        assertFalse(entries.containsKey(androidNotesEntry))
        assertTrue(target.saveDevice(identity))
        assertNull(target.readAndroidNote(read))
        assertNotNull(target.saveAndroidNote(requested) { time })
        assertTrue(target.clearDevice(identity.deviceId))
        assertFalse(entries.containsKey(androidNotesEntry))
        assertTrue(target.saveDevice(identity))
        assertNotNull(target.saveAndroidNote(requested) { time })
        assertTrue(target.clear())
        assertFalse(entries.containsKey(androidNotesEntry))
    }

    @Test fun `a full private note ledger preserves old notes and still verifies exact replay`() {
        val target = pair(vault())
        val first = save()
        assertNotNull(target.saveAndroidNote(first) { time })
        repeat(maxAndroidNotes - 1) {
            assertNotNull(target.saveAndroidNote(save(savePayload(taskId = UUID.randomUUID().toString()))) { time })
        }
        val prior = entries.toMap()
        assertNull(target.saveAndroidNote(save(savePayload(taskId = UUID.randomUUID().toString()))) { time })
        assertTrue(target.saveAndroidNote(first) { time }!!.matches(first.note))
        assertEquals(prior, entries)
    }
}
