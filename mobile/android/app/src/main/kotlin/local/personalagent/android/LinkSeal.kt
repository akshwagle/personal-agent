package local.personalagent.android

import java.security.GeneralSecurityException
import java.security.SecureRandom
import java.util.Base64
import javax.crypto.Cipher
import javax.crypto.spec.GCMParameterSpec
import javax.crypto.spec.SecretKeySpec

/**
 * Sealing of connection details, the Kotlin twin of src/e2e.js and public/mobile/relay.js: AES-256-GCM with the tag
 * before the ciphertext and "pairId|direction|counter" as associated data, base64url without padding.
 */
internal object LinkSeal {
    private const val ivBytes = 12
    private const val tagBytes = 16

    private fun cipher(mode: Int, key: ByteArray, iv: ByteArray, pairId: String, direction: String, counter: Long): Cipher {
        require(key.size == 32) { "Invalid link key." }
        return Cipher.getInstance("AES/GCM/NoPadding").apply {
            init(mode, SecretKeySpec(key, "AES"), GCMParameterSpec(tagBytes * 8, iv))
            updateAAD("$pairId|$direction|$counter".toByteArray())
        }
    }

    fun seal(key: ByteArray, payload: String, pairId: String, direction: String, counter: Long,
        iv: ByteArray = ByteArray(ivBytes).also(SecureRandom()::nextBytes)): String {
        val out = cipher(Cipher.ENCRYPT_MODE, key, iv, pairId, direction, counter).doFinal(payload.toByteArray())
        val body = out.size - tagBytes
        return Base64.getUrlEncoder().withoutPadding().encodeToString(iv + out.copyOfRange(body, out.size) + out.copyOfRange(0, body))
    }

    /** Throws when the message was changed, or sealed for another pairing, direction or counter. */
    fun open(key: ByteArray, sealed: String, pairId: String, direction: String, counter: Long): String {
        val raw = Base64.getUrlDecoder().decode(sealed)
        require(raw.size >= ivBytes + tagBytes + 1) { "Message is too short." }
        val joined = raw.copyOfRange(ivBytes + tagBytes, raw.size) + raw.copyOfRange(ivBytes, ivBytes + tagBytes)
        return String(cipher(Cipher.DECRYPT_MODE, key, raw.copyOfRange(0, ivBytes), pairId, direction, counter).doFinal(joined))
    }

    /** The payload, or null for a replay (not above [last]) and for a message that does not open. */
    fun accept(key: ByteArray, sealed: String, pairId: String, direction: String, counter: Long, last: Long): String? {
        if (counter <= last) return null
        return try { open(key, sealed, pairId, direction, counter) }
        catch (_: GeneralSecurityException) { null }
        catch (_: IllegalArgumentException) { null }
    }
}
