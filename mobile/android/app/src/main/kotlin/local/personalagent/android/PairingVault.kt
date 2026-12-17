package local.personalagent.android

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import org.json.JSONException
import org.json.JSONObject
import java.net.URI
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

private val pairIdPattern = Regex("[A-Za-z0-9_-]{22,64}")
private val tokenPattern = Regex("[A-Za-z0-9_-]{22,128}")
private val keyPattern = Regex("[A-Za-z0-9_-]{43}")
private val helloPattern = Regex("[A-Za-z0-9_-]{59}")

/** The pairing with the Mac. Not a data class, so it never prints its token or key. */
internal class LinkSecrets(val signalUrl: String, val pairId: String, val token: String, val key: ByteArray, val hello: String? = null) {
    fun withoutHello() = LinkSecrets(signalUrl, pairId, token, key)
    fun samePairing(other: LinkSecrets) = signalUrl == other.signalUrl && pairId == other.pairId && token == other.token &&
        key.contentEquals(other.key)

    companion object {
        /** The rules of readLinkRecord in public/mobile/direct-link.js: https, or http on loopback for tests. */
        fun parse(signalUrl: String?, pairId: String?, token: String?, key: String?, hello: String?): LinkSecrets? {
            val url = try { URI(signalUrl ?: return null) } catch (_: java.net.URISyntaxException) { return null }
            val loopback = url.scheme == "http" && url.host in setOf("127.0.0.1", "[::1]", "localhost")
            if ((url.scheme != "https" && !loopback) || url.host == null || url.userInfo != null || url.query != null || url.fragment != null) return null
            if (pairId?.let(pairIdPattern::matches) != true || token?.let(tokenPattern::matches) != true || key?.let(keyPattern::matches) != true) return null
            return LinkSecrets(url.toString().removeSuffix("/"), pairId, token, Base64.getUrlDecoder().decode(key),
                hello?.takeIf(helloPattern::matches))
        }
    }
}

/** This phone's access to the Mac's API, copied from the paired page so a spoken command works with the page closed. */
internal data class DeviceAccess(val token: String, val deviceId: String) {
    override fun toString() = "DeviceAccess($deviceId)"
}

internal data class LinkCounters(val send: Long, val recv: Long)
internal data class ActivePairing(val link: LinkSecrets, val generation: Long)

internal interface VaultStore {
    fun get(name: String): String?
    /** False leaves all previous values visible. Null values remove an entry. */
    fun edit(changes: Map<String, String?>): Boolean
}

/** AES-GCM with the entry name as associated data, so one entry cannot be put in another's place. */
internal class AesGcmBox(private val key: () -> SecretKey) {
    fun seal(name: String, plain: ByteArray): String {
        // The Android Keystore chooses the IV itself.
        val cipher = Cipher.getInstance("AES/GCM/NoPadding").apply { init(Cipher.ENCRYPT_MODE, key()); updateAAD(name.toByteArray()) }
        return Base64.getEncoder().encodeToString(cipher.iv + cipher.doFinal(plain))
    }

    fun open(name: String, sealed: String): ByteArray {
        val raw = Base64.getDecoder().decode(sealed)
        require(raw.size > 28) { "Too short." }
        return Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, raw, 0, 12))
            updateAAD(name.toByteArray())
        }.doFinal(raw, 12, raw.size - 12)
    }
}

private val pairingEntries = listOf("link", "device", "jobs", "counters", androidNotesEntry)
private const val maxCounter = 9_007_199_254_740_991L
private const val managedSelection = "managedSelection"

/** Pairing secrets, waiting voice commands and device-owned notes stay encrypted with the Android Keystore. */
internal class PairingVault(private val store: VaultStore, private val box: AesGcmBox) {
    private var generation = 0L
    private var voiceGeneration = 0L

    @Synchronized
    fun save(link: LinkSecrets, pageCounters: JSONObject? = null, replace: Boolean = true, legacyDevice: DeviceAccess? = null): Boolean = safely {
        val prior = load()
        val same = prior?.samePairing(link) == true
        if (!replace && !same && (prior != null || usesNativeSelection())) return@safely false
        val priorDevice = if (same && legacyDevice != null) device() else null
        if (priorDevice != null && priorDevice != legacyDevice) return@safely false
        val changes = mutableMapOf<String, String?>(managedSelection to "1")
        if (!same) pairingEntries.forEach { changes[it] = null }
        // A legacy page can carry its counters into the vault. A new key for the same room starts independently.
        val page = pageCounters?.takeIf { it.optString("pairId") == link.pairId && (same || prior?.pairId != link.pairId) }
        val adopted = page?.let {
            val send = integerCounter(it.opt("send"))
            val recv = integerCounter(it.opt("recv"))
            if (send != null && recv != null) LinkCounters(send, recv) else null
        }
        if (adopted != null) {
            val last = if (same) counters() else LinkCounters(0, 0)
            changes["counters"] = encodeCounters(LinkCounters(maxOf(last.send, adopted.send), maxOf(last.recv, adopted.recv)))
        }
        // A repeated migration may still have the hello that the existing native session already cleared.
        val savedLink = if (same && prior?.hello == null) link.withoutHello() else link
        changes["link"] = sealLink(savedLink)
        if (legacyDevice != null && priorDevice == null) {
            changes["device"] = sealDevice(legacyDevice)
            changes["jobs"] = null
            changes[androidNotesEntry] = null
        }
        if (!store.edit(changes)) return@safely false
        if (!same) generation++
        if (!same || (legacyDevice != null && priorDevice == null)) voiceGeneration++
        true
    }

    @Synchronized
    fun load(): LinkSecrets? = json("link")?.let {
        LinkSecrets.parse(it.optString("signalUrl"), it.optString("pairId"), it.optString("token"), it.optString("key"), it.opt("hello") as? String)
    }

    @Synchronized
    fun clear(): Boolean = safely {
        val changes = pairingEntries.associateWith<String, String?> { null } + (managedSelection to "1")
        if (!store.edit(changes)) return@safely false
        generation++
        voiceGeneration++
        true
    }

    @Synchronized
    fun activePairing(): ActivePairing? = load()?.let { ActivePairing(it, generation) }

    @Synchronized
    fun isCurrent(pairing: ActivePairing): Boolean = pairing.generation == generation

    @Synchronized
    fun voiceBindingGeneration(): Long = voiceGeneration

    @Synchronized
    fun usesNativeSelection(): Boolean = store.get(managedSelection) == "1"

    @Synchronized
    fun clearHello(pairing: ActivePairing): Boolean = safely {
        if (!isCurrent(pairing)) return@safely false
        val current = load() ?: return@safely false
        current.hello == null || store.edit(mapOf("link" to sealLink(current.withoutHello())))
    }

    @Synchronized
    fun saveDevice(device: DeviceAccess): Boolean = safely {
        if (load() == null) return@safely false
        val changes = mutableMapOf<String, String?>("device" to sealDevice(device))
        val replaced = device() != device
        if (replaced) {
            changes["jobs"] = null
            changes[androidNotesEntry] = null
        }
        if (!store.edit(changes)) return@safely false
        if (replaced) voiceGeneration++
        true
    }

    @Synchronized
    fun device(): DeviceAccess? = json("device")?.let {
        DeviceAccess(it.optString("token"), it.optString("deviceId")).takeIf { found -> found.token.isNotEmpty() }
    }

    @Synchronized
    fun clearDevice(expectedDeviceId: String? = null): Boolean = safely {
        if (expectedDeviceId != null && device()?.deviceId != expectedDeviceId) {
            return@safely !has("device") && !has("jobs") && !has(androidNotesEntry)
        }
        if (!store.edit(mapOf("device" to null, "jobs" to null, androidNotesEntry to null))) return@safely false
        voiceGeneration++
        true
    }

    @Synchronized
    fun write(name: String, value: String?): Boolean = safely {
        store.edit(mapOf(name to value?.let { box.seal(name, it.toByteArray()) }))
    }

    @Synchronized
    fun has(name: String): Boolean = store.get(name) != null

    @Synchronized
    fun read(name: String): String? = try {
        store.get(name)?.let { String(box.open(name, it)) }
    } catch (_: GeneralSecurityException) { null } catch (_: RuntimeException) { null }

    /** A task ID can commit one note. An exact replay is checked against encrypted readback. */
    @Synchronized
    fun saveAndroidNote(request: AndroidNoteSave, now: () -> Long = System::currentTimeMillis): AndroidNote? {
        val incoming = request.note
        if (load() == null || device()?.deviceId != incoming.deviceId || !request.current(now())) return null
        val ledger = if (has(androidNotesEntry)) json(androidNotesEntry) ?: return null else JSONObject()
        if (ledger.has(incoming.taskId)) return ledger.note(incoming.taskId)?.takeIf { it.matches(incoming) }
        if (ledger.length() >= maxAndroidNotes || !request.current(now())) return null
        ledger.put(incoming.taskId, incoming.stored())
        if (!write(androidNotesEntry, ledger.toString())) return null
        return json(androidNotesEntry)?.note(incoming.taskId)?.takeIf { it.matches(incoming) }
    }

    @Synchronized
    fun readAndroidNote(request: AndroidNoteRead): AndroidNote? {
        if (load() == null) return null
        val deviceId = device()?.deviceId ?: return null
        return json(androidNotesEntry)?.note(request.taskId)?.takeIf { it.deviceId == deviceId && it.digest == request.digest }
    }

    private fun JSONObject.note(taskId: String): AndroidNote? =
        optJSONObject(taskId)?.let(AndroidNote::parse)?.takeIf { it.taskId == taskId }

    private fun json(name: String): JSONObject? = try { read(name)?.let(::JSONObject) } catch (_: JSONException) { null }

    private fun sealLink(link: LinkSecrets): String {
        val value = JSONObject().put("signalUrl", link.signalUrl).put("pairId", link.pairId).put("token", link.token)
            .put("key", Base64.getUrlEncoder().withoutPadding().encodeToString(link.key)).apply { link.hello?.let { put("hello", it) } }
        return box.seal("link", value.toString().toByteArray())
    }

    private fun sealDevice(device: DeviceAccess): String {
        val value = JSONObject().put("token", device.token).put("deviceId", device.deviceId)
        return box.seal("device", value.toString().toByteArray())
    }

    private fun safely(write: () -> Boolean): Boolean = try { write() }
        catch (_: GeneralSecurityException) { false }
        catch (_: RuntimeException) { false }

    private fun integerCounter(value: Any?): Long? {
        val number = value as? Number ?: return null
        val count = number.toLong()
        return count.takeIf { it in 0..maxCounter && count.toDouble() == number.toDouble() }
    }

    private fun encodeCounters(next: LinkCounters) = "${next.send} ${next.recv}"

    /** Message counters are not secret. Neither direction ever goes back for the same pairing. */
    @Synchronized
    fun counters(): LinkCounters {
        val parts = store.get("counters")?.split(' ', limit = 3)
        val send = parts?.getOrNull(0)?.toLongOrNull()
        val recv = parts?.getOrNull(1)?.toLongOrNull()
        return if (parts?.size == 2 && send != null && recv != null && send in 0..maxCounter && recv in 0..maxCounter) LinkCounters(send, recv)
        else LinkCounters(0, 0)
    }

    @Synchronized
    fun counters(next: LinkCounters): Boolean = safely {
        val last = counters()
        next.send in last.send..maxCounter && next.recv in last.recv..maxCounter &&
            store.edit(mapOf("counters" to encodeCounters(next)))
    }

    @Synchronized
    fun counters(pairing: ActivePairing): LinkCounters? = if (isCurrent(pairing)) counters() else null

    @Synchronized
    fun reserveSendCounter(pairing: ActivePairing, now: Long): Long? {
        val last = counters(pairing) ?: return null
        val next = maxOf(last.send + 1, now)
        return next.takeIf { counters(LinkCounters(next, last.recv)) }
    }

    @Synchronized
    fun saveReceivedCounter(pairing: ActivePairing, received: Long): Boolean {
        val last = counters(pairing) ?: return false
        return received > last.recv && counters(LinkCounters(last.send, received))
    }

    companion object {
        private const val alias = "personal-agent.vault"
        @Volatile private var shared: PairingVault? = null

        fun of(context: Context): PairingVault = shared ?: synchronized(this) {
            shared ?: PairingVault(preferences(context.applicationContext), AesGcmBox(::keystoreKey)).also { shared = it }
        }

        private fun preferences(context: Context) = object : VaultStore {
            private val values = context.getSharedPreferences("vault", Context.MODE_PRIVATE)
            // SharedPreferences can publish a failed edit to its process-local map. Always build the entire
            // dedicated vault from the last successful snapshot, including on the next write after a failure.
            private var saved = values.all.mapNotNull { (name, value) -> (value as? String)?.let { name to it } }.toMap()
            @Synchronized override fun get(name: String): String? = saved[name]
            @Synchronized override fun edit(changes: Map<String, String?>): Boolean {
                val next = saved.toMutableMap()
                for ((name, value) in changes) {
                    if (value == null) next.remove(name) else next[name] = value
                }
                if (!values.edit().clear().apply { next.forEach { (name, value) -> putString(name, value) } }.commit()) return false
                saved = next
                return true
            }
        }

        @Synchronized private fun keystoreKey(): SecretKey {
            val keystore = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
            (keystore.getKey(alias, null) as? SecretKey)?.let { return it }
            return KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore").apply {
                init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM).setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                    .setKeySize(256).build())
            }.generateKey()
        }
    }
}
