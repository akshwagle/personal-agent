package local.personalagent.android

import local.personalagent.android.LinkVectors.objects
import org.json.JSONObject
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Test

class LinkFramesTest {
    @Test fun `decode every vector message from the Node encoder, interleaved`() {
        val assembler = LinkAssembler()
        val vectors = LinkVectors.list("messages")
        val queues = vectors.map { it.getJSONArray("frames").objects().toMutableList() }
        val done = mutableMapOf<String, LinkMessage>()
        while (queues.any { it.isNotEmpty() }) {
            for (queue in queues) {
                val next = queue.removeFirstOrNull() ?: continue
                assembler.push(LinkVectors.frame(next))?.let { done[it.id] = it }
            }
        }
        for (vector in vectors) {
            val message = done.getValue(vector.getString("id"))
            assertEquals(vector.getString("kind"), message.kind)
            assertArrayEquals(LinkVectors.bytes(vector.getString("body")), message.body)
            if (message.kind == "res") assertEquals(vector.getInt("status"), message.status)
            else {
                assertEquals(vector.getString("method"), message.method)
                assertEquals(vector.getString("path"), message.path)
            }
        }
    }

    @Test fun `encode requests the way the Mac reads them`() {
        val vector = LinkVectors.list("messages").first { it.getString("kind") == "req" }
        val frames = LinkFrames.encodeRequest(vector.getString("id"), vector.getString("method"), vector.getString("path"),
            mapOf("content-type" to "application/json"), LinkVectors.bytes(vector.getString("body"))).toList()
        val expected = vector.getJSONArray("frames").objects().map(LinkVectors::frame)
        assertEquals(expected.size, frames.size)
        frames.zip(expected).forEach { (actual, wanted) ->
            if (wanted is LinkFrame.Text) assertEquals(JSONObject(wanted.text).toString(), JSONObject((actual as LinkFrame.Text).text).toString())
            else assertArrayEquals((wanted as LinkFrame.Binary).bytes, (actual as LinkFrame.Binary).bytes)
        }
    }

    @Test fun `large bodies are cut into 16 KiB chunks`() {
        val body = ByteArray(LinkFrames.chunk * 2 + 1) { it.toByte() }
        val frames = LinkFrames.encodeRequest("11111111-2222-3333-4444-555555555555", "POST", "/api/x", emptyMap(), body).toList()
        assertEquals(listOf(16 + LinkFrames.chunk, 16 + LinkFrames.chunk, 17), frames.filterIsInstance<LinkFrame.Binary>().map { it.bytes.size })
        assertThrows(IllegalArgumentException::class.java) { LinkFrames.encodeRequest("nope", "GET", "/api/x", emptyMap(), ByteArray(0)).toList() }
        assertThrows(IllegalArgumentException::class.java) {
            LinkFrames.encodeRequest("11111111-2222-3333-4444-555555555555", "GET", "x", emptyMap(), ByteArray(0)).toList()
        }
    }

    @Test fun `reject every bad frame vector`() {
        for (vector in LinkVectors.list("badFrames")) {
            val assembler = LinkAssembler()
            val frames = vector.getJSONArray("frames").objects().map(LinkVectors::frame)
            frames.dropLast(1).forEach { assertNull(vector.getString("name"), assembler.push(it)) }
            assertThrows(vector.getString("name"), LinkFrameException::class.java) { assembler.push(frames.last()) }
        }
    }
}
