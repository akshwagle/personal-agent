package local.personalagent.android

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test
import java.util.Base64

class LinkSealTest {
    private val key = LinkVectors.key
    private val pairId = LinkVectors.pairId

    @Test fun `open every vector sealed by the Node code and seal the same bytes`() {
        for (vector in LinkVectors.list("sealed")) {
            val direction = vector.getString("direction")
            val counter = vector.getLong("counter")
            val sealed = vector.getString("sealed")
            assertEquals(vector.getString("payload"), LinkSeal.open(key, sealed, pairId, direction, counter))
            val iv = Base64.getUrlDecoder().decode(sealed).copyOfRange(0, 12)
            assertEquals(sealed, LinkSeal.seal(key, vector.getString("payload"), pairId, direction, counter, iv))
        }
    }

    @Test fun `reject the tampered vectors`() {
        for (vector in LinkVectors.list("rejected")) {
            assertThrows(vector.getString("name"), Exception::class.java) {
                LinkSeal.open(key, vector.getString("sealed"), pairId, vector.getString("direction"), vector.getLong("counter"))
            }
        }
    }

    @Test fun `reject the replayed vectors`() {
        val sealed = LinkVectors.list("sealed")
        // The two vectors the Mac sends the phone, in the order the fixture replays them.
        var last = 0L
        for (step in LinkVectors.list("replay")) {
            val vector = sealed[step.getInt("index")]
            val opened = LinkSeal.accept(key, vector.getString("sealed"), pairId, vector.getString("direction"), vector.getLong("counter"), last)
            assertEquals(step.getBoolean("accept"), opened != null)
            if (opened != null) last = vector.getLong("counter")
        }
    }
}
