package local.personalagent.android

import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.util.Base64

/** Written by scripts/link-vectors.mjs from the code the Mac runs. */
internal object LinkVectors {
    val json = JSONObject(File("../../../tests/fixtures/link-vectors.json").readText())
    val key: ByteArray = Base64.getUrlDecoder().decode(json.getString("key"))
    val pairId: String = json.getString("pairId")

    fun list(name: String): List<JSONObject> = json.getJSONArray(name).objects()
    fun JSONArray.objects(): List<JSONObject> = (0 until length()).map(::getJSONObject)
    fun bytes(base64: String): ByteArray = Base64.getDecoder().decode(base64)
    fun frame(value: JSONObject): LinkFrame =
        if (value.has("text")) LinkFrame.Text(value.getString("text")) else LinkFrame.Binary(bytes(value.getString("binary")))
}
