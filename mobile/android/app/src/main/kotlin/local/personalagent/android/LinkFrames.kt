package local.personalagent.android

import org.json.JSONArray
import org.json.JSONException
import org.json.JSONObject

/*
 * Frames for the phone-Mac data channel, the Kotlin twin of public/mobile/link-frames.js.
 * One message is a JSON text header, binary chunks (16-byte id + up to 16 KiB of body), then a JSON text "end".
 * Messages with different ids may be interleaved. Everything the assembler reads comes from the network peer.
 */

internal sealed class LinkFrame {
    class Text(val text: String) : LinkFrame()
    class Binary(val bytes: ByteArray) : LinkFrame()
}

internal class LinkMessage(
    val kind: String, val id: String, val method: String?, val path: String?, val status: Int,
    val headers: Map<String, String>, val body: ByteArray,
)

/** [id] names the message that was thrown away, when the frame carried one. */
internal class LinkFrameException(message: String, val id: String?) : Exception(message)

private const val idBytes = 16
private const val maxPending = 64
private val uuidPattern = Regex("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}")
private val methodPattern = Regex("[A-Z]+")

internal object LinkFrames {
    const val chunk = 16_384

    fun encodeRequest(id: String, method: String, path: String, headers: Map<String, String>, body: ByteArray): Sequence<LinkFrame> {
        require(uuidPattern.matches(id)) { "A frame id must be a lowercase UUID." }
        require(methodPattern.matches(method)) { "Bad frame method." }
        require(path.startsWith("/")) { "Bad frame path." }
        return sequence {
            yield(LinkFrame.Text(JSONObject().put("t", "req").put("id", id).put("method", method).put("path", path)
                .put("headers", JSONObject(headers)).put("size", body.size).toString()))
            val prefix = id.replace("-", "").chunked(2).map { it.toInt(16).toByte() }.toByteArray()
            for (offset in body.indices step chunk) {
                yield(LinkFrame.Binary(prefix + body.copyOfRange(offset, minOf(offset + chunk, body.size))))
            }
            yield(LinkFrame.Text(JSONObject().put("t", "end").put("id", id).toString()))
        }
    }

    fun idOf(bytes: ByteArray): String {
        val hex = bytes.copyOfRange(0, idBytes).joinToString("") { "%02x".format(it) }
        return "${hex.substring(0, 8)}-${hex.substring(8, 12)}-${hex.substring(12, 16)}-${hex.substring(16, 20)}-${hex.substring(20)}"
    }
}

/** Not thread safe: use it from one thread. [maxBytes] limits each body on its own. */
internal class LinkAssembler(
    private val maxBytes: Long = 512L * 1024 * 1024, private val idleMs: Long = 120_000,
    private val now: () -> Long = System::currentTimeMillis, private val onProgress: (String) -> Unit = {},
) {
    private class Pending(val head: JSONObject, val headers: Map<String, String>, val size: Int, var touched: Long) {
        var body = ByteArray(0)
        var received = 0
    }

    private val pending = linkedMapOf<String, Pending>()

    fun drop(id: String) { pending.remove(id) }
    fun clear() = pending.clear()

    /** Returns a whole message, or null while one is still arriving. */
    fun push(frame: LinkFrame): LinkMessage? = when (frame) {
        is LinkFrame.Text -> {
            val head = try { JSONObject(frame.text) } catch (_: JSONException) { throw LinkFrameException("Frame is not JSON.", null) }
            val id = (head.opt("id") as? String)?.takeIf(uuidPattern::matches) ?: throw LinkFrameException("Frame has no valid id.", null)
            accept(id) {
                when (head.opt("t")) {
                    "req", "res" -> open(id, head)
                    "end" -> finish(id)
                    else -> fail("Unknown frame type.")
                }
            }
        }
        is LinkFrame.Binary -> {
            if (frame.bytes.size < idBytes) throw LinkFrameException("Binary frame is too short.", null)
            val id = LinkFrames.idOf(frame.bytes)
            accept(id) { append(id, frame.bytes) }
        }
    }

    private fun fail(message: String): Nothing = throw IllegalStateException(message)

    private fun accept(id: String, action: () -> LinkMessage?): LinkMessage? = try {
        action()
    } catch (error: IllegalStateException) {
        drop(id)
        throw LinkFrameException(error.message.orEmpty(), id)
    }

    private fun headerMap(value: Any?): Map<String, String> {
        val headers = value as? JSONObject ?: fail("Bad frame headers.")
        return headers.keys().asSequence().associateWith { name ->
            when (val item = headers.get(name)) {
                is String -> item
                is JSONArray -> (0 until item.length()).joinToString(", ") { item.opt(it) as? String ?: fail("Bad frame headers.") }
                else -> fail("Bad frame headers.")
            }
        }
    }

    private fun open(id: String, head: JSONObject): LinkMessage? {
        if (id in pending) fail("This frame id is already in use.")
        val headers = headerMap(head.opt("headers"))
        if (head.opt("t") == "req") {
            if ((head.opt("method") as? String)?.let(methodPattern::matches) != true) fail("Bad frame method.")
            if ((head.opt("path") as? String)?.startsWith("/") != true) fail("Bad frame path.")
        } else if ((head.opt("status") as? Int)?.let { it in 100..599 } != true) fail("Bad frame status.")
        val size = (head.opt("size") as? Number)?.takeIf { it is Int || it is Long }?.toLong() ?: fail("Bad frame size.")
        if (size < 0 || size > maxBytes) fail("Bad or oversize frame size.")
        if (pending.size >= maxPending) evictStalest()
        pending[id] = Pending(head, headers, size.toInt(), now())
        onProgress(id)
        return null
    }

    private fun evictStalest() {
        val stalest = pending.entries.minBy { it.value.touched }
        if (now() - stalest.value.touched <= idleMs) fail("Too many unfinished messages.")
        drop(stalest.key)
    }

    private fun append(id: String, frame: ByteArray): LinkMessage? {
        val entry = pending[id] ?: fail("Chunk for an unknown id.")
        val length = frame.size - idBytes
        if (length == 0) fail("Empty chunk.")
        val received = entry.received + length
        if (length > LinkFrames.chunk || received > entry.size) fail("Chunk overruns its limit.")
        // The buffer grows with the data that arrives, not with the declared size.
        if (received > entry.body.size) entry.body = entry.body.copyOf(minOf(entry.size, maxOf(received, entry.body.size * 2)))
        frame.copyInto(entry.body, entry.received, idBytes)
        entry.received = received
        entry.touched = now()
        onProgress(id)
        return null
    }

    private fun finish(id: String): LinkMessage {
        val entry = pending[id] ?: fail("End for an unknown id.")
        if (entry.received != entry.size) fail("Message ended early.")
        drop(id)
        val head = entry.head
        val request = head.getString("t") == "req"
        return LinkMessage(head.getString("t"), id, if (request) head.getString("method") else null,
            if (request) head.getString("path") else null, if (request) 0 else head.getInt("status"), entry.headers, entry.body.copyOf(entry.size))
    }
}
