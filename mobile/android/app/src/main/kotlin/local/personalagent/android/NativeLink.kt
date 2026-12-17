package local.personalagent.android

import android.content.Context
import android.util.Log
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Semaphore
import kotlinx.coroutines.sync.withPermit
import kotlinx.coroutines.withContext
import kotlinx.coroutines.withTimeoutOrNull
import okhttp3.Call
import okhttp3.Callback
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONException
import org.json.JSONObject
import org.webrtc.DataChannel
import org.webrtc.IceCandidate
import org.webrtc.MediaConstraints
import org.webrtc.MediaStream
import org.webrtc.PeerConnection
import org.webrtc.PeerConnectionFactory
import org.webrtc.SdpObserver
import org.webrtc.SessionDescription
import java.io.IOException
import java.nio.ByteBuffer
import java.security.SecureRandom
import java.util.Base64
import java.util.UUID
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import kotlin.coroutines.resume

internal enum class LinkState { Offline, Connecting, Connected }

internal class LinkResponse(val status: Int, val headers: Map<String, String>, val body: ByteArray)

/** The Mac could not be reached or its answer was lost. The request may or may not have arrived. */
internal class LinkException : IOException("Your Mac did not respond.")

private const val connectWaitMs = 5_000L
private const val attemptMs = 20_000L
private const val requestMs = 130_000L
private const val graceMs = 4_000L
private const val probeMs = 5_000L
private const val highWater = 1024L * 1024
private const val backoffMin = 1_000L
private const val backoffMax = 60_000L
private const val stableMs = 10_000L
private const val stun = "stun:stun.cloudflare.com:3478"

/**
 * The phone's side of the direct encrypted link, the Kotlin twin of createPhoneLink in public/mobile/direct-link.js:
 * same room protocol, frames, sealing and counters. The app page and the Hey Baby service share this one link, because
 * the room holds only one phone. All state lives on one thread.
 */
internal class NativeLink(context: Context, private val vault: PairingVault) {
    private val thread = Executors.newSingleThreadExecutor { Thread(it, "pa-link") }.asCoroutineDispatcher()
    private val scope = CoroutineScope(SupervisorJob() + thread)
    private val app = context.applicationContext
    private val http by lazy { OkHttpClient.Builder().pingInterval(30, TimeUnit.SECONDS).followRedirects(false).build() }
    private val factory by lazy {
        PeerConnectionFactory.initialize(PeerConnectionFactory.InitializationOptions.builder(app).createInitializationOptions())
        PeerConnectionFactory.builder().createPeerConnectionFactory()
    }
    private val current = MutableStateFlow(LinkState.Offline)
    val state: StateFlow<LinkState> = current
    private val peerContact = MutableStateFlow<PeerContact?>(null)
    val reachabilityChanges: Flow<LinkState> = combine(state, peerContact) { value, _ -> value }
    /** The Mac's one-time device code, for the page that is pairing. */
    @Volatile var onPairCode: (ActivePairing, String) -> Unit = { _, _ -> }

    private class Pending { val answer = CompletableDeferred<LinkResponse>(); var heard = 0L }
    private data class PeerContact(val pairing: ActivePairing, val observedAt: Long)

    fun peerSeenAt(): Long? = peerContact.value?.takeIf { vault.isCurrent(it.pairing) }?.observedAt

    private inner class Attempt(val pairing: ActivePairing) {
        val link get() = pairing.link
        val session: String = Base64.getUrlEncoder().withoutPadding().encodeToString(ByteArray(16).also(SecureRandom()::nextBytes))
        var socket: WebSocket? = null
        var peer: PeerConnection? = null
        var channel: DataChannel? = null
        var open = false
        var done = false
        var offered = false
        var remoteSet = false
        var openedAt = 0L
        var heard = 0L
        var grace: Job? = null
        val localEarly = mutableListOf<JSONObject>()
        val remoteEarly = mutableListOf<IceCandidate>()
        val pending = mutableMapOf<String, Pending>()
        val assembler = LinkAssembler(onProgress = { id -> pending[id]?.let { it.heard++ } })
    }

    private var attempt: Attempt? = null
    private var retry: Job? = null
    private var backoff = backoffMin
    private var holders = 0
    private var closed = false
    private val slots = Semaphore(16)

    /** While anyone holds the link it reconnects by itself. */
    fun retain() { scope.launch { holders++; connect() } }
    fun release() { scope.launch { if (holders > 0) holders--; if (holders == 0) { retry?.cancel(); retry = null } } }

    /** The saved pairing changed: nothing more goes over the old connection. */
    fun reset() {
        scope.launch {
            peerContact.value = null
            backoff = backoffMin
            attempt?.let(::drop)
            if (holders > 0) { retry?.cancel(); retry = null; connect() }
        }
    }

    fun close() {
        scope.launch {
            closed = true
            peerContact.value = null
            retry?.cancel()
            attempt?.let(::drop)
        }
    }

    /** The app came to the front: replace a connection that no longer delivers. */
    fun check() {
        scope.launch {
            val open = attempt?.takeIf { it.open } ?: return@launch connect()
            val heard = open.heard
            sendFrames(open, LinkFrames.encodeRequest(UUID.randomUUID().toString(), "GET", "/api/ping", emptyMap(), ByteArray(0)))
            delay(probeMs)
            if (open.heard == heard && attempt === open) { backoff = backoffMin; drop(open); connect() }
        }
    }

    /** [timeout] is the longest silence for this request, not a total. */
    suspend fun request(method: String, path: String, body: ByteArray?, headers: Map<String, String> = emptyMap(),
        timeout: Long = requestMs, connectWait: Long = connectWaitMs, sendIf: () -> Boolean = { true }): LinkResponse {
        // A waiting request may already carry a token for this Mac. Never send it on a later pairing.
        val requested = vault.activePairing() ?: throw LinkException()
        return withContext(thread) {
            slots.withPermit {
                if (closed || !vault.isCurrent(requested) || !sendIf()) throw LinkException()
                attempt?.takeUnless { vault.isCurrent(it.pairing) }?.let(::drop)
                if (attempt?.open != true) {
                    connect()
                    withTimeoutOrNull(connectWait) { current.first { it == LinkState.Connected } } ?: throw LinkException()
                }
                val live = attempt?.takeIf { it.open && it.pairing.generation == requested.generation && vault.isCurrent(requested) }
                    ?: throw LinkException()
                val id = UUID.randomUUID().toString()
                val waiting = Pending()
                live.pending[id] = waiting
                try {
                    // Sent whole even when the caller gives up, so the Mac never holds half a message.
                    scope.launch {
                        if (sendIf()) sendFrames(live, LinkFrames.encodeRequest(id, method, path, headers, body ?: ByteArray(0)))
                        else waiting.answer.completeExceptionally(LinkException())
                    }
                    var heard = -1L
                    var answer: LinkResponse? = null
                    while (answer == null) {
                        answer = withTimeoutOrNull(timeout) { waiting.answer.await() }
                        if (answer != null) {
                            if (!vault.isCurrent(requested)) throw LinkException()
                            break
                        }
                        if (waiting.heard == heard || waiting.heard == 0L) { check(); throw LinkException() }
                        heard = waiting.heard
                    }
                    answer!!
                } finally {
                    live.pending.remove(id)
                    live.assembler.drop(id)
                }
            }
        }
    }

    private fun connect() {
        if (closed || attempt != null) return
        val pairing = vault.activePairing() ?: return
        val link = pairing.link
        retry?.cancel()
        retry = null
        val next = Attempt(pairing)
        attempt = next
        current.value = LinkState.Connecting
        Log.i("PA-LINK", "connecting")
        scope.launch { delay(attemptMs); if (!next.open) drop(next) }
        val request = try {
            Request.Builder().url("${link.signalUrl}/v1/room/${link.pairId}?side=phone")
                .header("Sec-WebSocket-Protocol", "pa.v1, bearer.${link.token}").build()
        } catch (_: IllegalArgumentException) { return drop(next) }
        next.socket = http.newWebSocket(request, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = on(next) {
                // Before the offer, so a Mac that is pairing has the key for it.
                next.link.hello?.let { webSocket.send(JSONObject().put("c", 0).put("s", it).toString()) }
                Log.i("PA-LINK", "room joined")
                offer(next)
            }
            override fun onMessage(webSocket: WebSocket, text: String) = on(next) { signal(next, text) }
            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                scope.launch {
                    if (code == 4000) backoff = backoffMax // Another app holds the phone side; do not fight it at full speed.
                    if (!next.open) drop(next)
                }
            }
            // Only the kind of failure: addresses and headers stay out of the log.
            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                Log.i("PA-LINK", "room unavailable: ${t.javaClass.simpleName} ${response?.code ?: ""}")
                scope.launch { if (!next.open) drop(next) }
            }
        })
    }

    /** Runs callbacks from other threads here, and only for the attempt still in progress. */
    private fun on(from: Attempt, action: suspend () -> Unit) {
        scope.launch {
            if (attempt !== from || from.done) return@launch
            try { action() } catch (cancelled: CancellationException) { throw cancelled } catch (error: Exception) {
                Log.w("PA-LINK", "attempt failed: ${error.javaClass.simpleName}")
                drop(from)
            }
        }
    }

    private suspend fun iceServers(link: LinkSecrets): List<PeerConnection.IceServer> {
        val fallback = listOf(PeerConnection.IceServer.builder(stun).createIceServer())
        val request = Request.Builder().url("${link.signalUrl}/v1/turn/${link.pairId}").header("Authorization", "Bearer ${link.token}")
            .post(ByteArray(0).toRequestBody()).build()
        val text = withTimeoutOrNull(probeMs) {
            suspendCancellableCoroutine<String?> { waiting ->
                val call = http.newCall(request)
                waiting.invokeOnCancellation { call.cancel() }
                call.enqueue(object : Callback {
                    override fun onFailure(call: Call, e: IOException) = waiting.resume(null)
                    override fun onResponse(call: Call, response: Response) = waiting.resume(response.use {
                        try { if (it.isSuccessful) it.body?.string() else null } catch (_: IOException) { null }
                    })
                })
            }
        } ?: return fallback
        return try {
            val list = JSONObject(text).getJSONArray("iceServers")
            (0 until list.length()).mapNotNull { index ->
                val server = list.getJSONObject(index)
                val urls = when (val value = server.opt("urls")) {
                    is String -> listOf(value)
                    is org.json.JSONArray -> (0 until value.length()).map(value::getString)
                    else -> return@mapNotNull null
                }
                PeerConnection.IceServer.builder(urls).setUsername(server.optString("username")).setPassword(server.optString("credential")).createIceServer()
            }
        } catch (_: JSONException) { fallback } catch (_: IllegalArgumentException) { fallback }
    }

    private suspend fun offer(a: Attempt) {
        val servers = iceServers(a.link)
        if (attempt !== a || a.done) return
        val configuration = PeerConnection.RTCConfiguration(servers).apply { sdpSemantics = PeerConnection.SdpSemantics.UNIFIED_PLAN }
        val peer = factory.createPeerConnection(configuration, object : PeerConnection.Observer {
            override fun onIceCandidate(candidate: IceCandidate) = on(a) {
                val detail = JSONObject().put("type", "ice").put("session", a.session).put("candidate", candidate.sdp).put("mid", candidate.sdpMid)
                if (a.offered) send(a, detail) else a.localEarly.add(detail)
            }
            override fun onConnectionChange(newState: PeerConnection.PeerConnectionState) {
                scope.launch {
                    when (newState) {
                        PeerConnection.PeerConnectionState.FAILED, PeerConnection.PeerConnectionState.CLOSED -> drop(a)
                        // A network change can leave the path here for good, with no close event on the channel.
                        PeerConnection.PeerConnectionState.DISCONNECTED -> if (a.open && a.grace == null) {
                            a.grace = scope.launch { delay(graceMs); if (attempt === a) { backoff = backoffMin; drop(a); connect() } }
                        }
                        PeerConnection.PeerConnectionState.CONNECTED -> { a.grace?.cancel(); a.grace = null }
                        else -> {}
                    }
                }
            }
            override fun onSignalingChange(state: PeerConnection.SignalingState?) {}
            override fun onIceConnectionChange(state: PeerConnection.IceConnectionState?) {}
            override fun onIceConnectionReceivingChange(receiving: Boolean) {}
            override fun onIceGatheringChange(state: PeerConnection.IceGatheringState?) {}
            override fun onIceCandidatesRemoved(candidates: Array<out IceCandidate>?) {}
            override fun onAddStream(stream: MediaStream?) {}
            override fun onRemoveStream(stream: MediaStream?) {}
            override fun onDataChannel(channel: DataChannel?) {}
            override fun onRenegotiationNeeded() {}
        }) ?: return drop(a)
        a.peer = peer
        // Ordered and reliable (the defaults): frames carry no sequence numbers.
        val channel = peer.createDataChannel("pa", DataChannel.Init())
        a.channel = channel
        channel.registerObserver(object : DataChannel.Observer {
            override fun onBufferedAmountChange(previous: Long) {}
            override fun onStateChange() {
                scope.launch {
                    if (a.done) return@launch
                    when (channel.state()) {
                        DataChannel.State.OPEN -> opened(a)
                        DataChannel.State.CLOSED -> drop(a)
                        else -> {}
                    }
                }
            }
            override fun onMessage(buffer: DataChannel.Buffer) {
                val bytes = ByteArray(buffer.data.remaining()).also(buffer.data::get)
                val frame = if (buffer.binary) LinkFrame.Binary(bytes) else LinkFrame.Text(String(bytes))
                scope.launch { receive(a, frame) }
            }
        })
        val description = suspendCancellableCoroutine<SessionDescription?> { waiting ->
            peer.createOffer(object : SdpResult() {
                override fun onCreateSuccess(description: SessionDescription) = waiting.resume(description)
                override fun onCreateFailure(error: String?) = waiting.resume(null)
            }, MediaConstraints())
        } ?: return drop(a)
        if (attempt !== a || a.done || !apply { peer.setLocalDescription(it, description) }) return drop(a)
        send(a, JSONObject().put("type", "offer").put("session", a.session).put("sdp", description.description))
        a.offered = true
        Log.i("PA-LINK", "offer sent")
        a.localEarly.forEach { send(a, it) }
        a.localEarly.clear()
    }

    private open class SdpResult : SdpObserver {
        override fun onCreateSuccess(description: SessionDescription) {}
        override fun onSetSuccess() {}
        override fun onCreateFailure(error: String?) {}
        override fun onSetFailure(error: String?) {}
    }

    private suspend fun apply(set: (SdpObserver) -> Unit): Boolean = suspendCancellableCoroutine { waiting ->
        set(object : SdpResult() {
            override fun onSetSuccess() = waiting.resume(true)
            override fun onSetFailure(error: String?) = waiting.resume(false)
        })
    }

    /** The counter is saved before the message leaves, so a restart can never reuse one. */
    private fun send(a: Attempt, detail: JSONObject) {
        val socket = a.socket ?: return
        val counter = vault.reserveSendCounter(a.pairing, System.currentTimeMillis()) ?: return drop(a)
        val sealed = LinkSeal.seal(a.link.key, detail.toString(), a.link.pairId, "to-laptop", counter)
        if (!vault.isCurrent(a.pairing)) return drop(a)
        socket.send(JSONObject().put("c", counter).put("s", sealed).toString())
    }

    private suspend fun signal(a: Attempt, text: String) {
        val envelope = try { JSONObject(text) } catch (_: JSONException) { return }
        val counter = (envelope.opt("c") as? Number)?.toLong() ?: return
        val sealed = envelope.opt("s") as? String ?: return
        val last = vault.counters(a.pairing) ?: return drop(a)
        val plain = LinkSeal.accept(a.link.key, sealed, a.link.pairId, "to-phone", counter, last.recv) ?: return
        if (!vault.saveReceivedCounter(a.pairing, counter)) return drop(a)
        val detail = try { JSONObject(plain) } catch (_: JSONException) { return }
        if (detail.opt("type") == "pair") {
            (detail.opt("code") as? String)?.let { onPairCode(a.pairing, it) }
            return
        }
        // Anything for another session is left over from an earlier attempt.
        val peer = a.peer ?: return
        if (detail.opt("session") != a.session) return
        when (detail.opt("type")) {
            "answer" -> if (!a.remoteSet) {
                val answer = SessionDescription(SessionDescription.Type.ANSWER, detail.optString("sdp"))
                if (!apply { peer.setRemoteDescription(it, answer) }) return drop(a)
                if (attempt !== a || a.done || !vault.isCurrent(a.pairing)) return
                peerContact.value = PeerContact(a.pairing, System.currentTimeMillis())
                a.remoteSet = true
                Log.i("PA-LINK", "answer received")
                a.remoteEarly.forEach(peer::addIceCandidate)
                a.remoteEarly.clear()
            }
            "ice" -> {
                val candidate = IceCandidate(detail.opt("mid") as? String ?: return, 0, detail.opt("candidate") as? String ?: return)
                if (a.remoteSet) peer.addIceCandidate(candidate) else if (a.remoteEarly.size < 64) a.remoteEarly.add(candidate)
            }
        }
    }

    private fun opened(a: Attempt) {
        if (attempt !== a || a.open) return
        if (!vault.isCurrent(a.pairing)) return drop(a)
        a.open = true
        a.openedAt = System.currentTimeMillis()
        if (a.link.hello != null) vault.clearHello(a.pairing)
        // Signaling is only needed to connect.
        a.socket?.close(1000, null)
        a.socket = null
        current.value = LinkState.Connected
        Log.i("PA-LINK", "connected")
    }

    private fun receive(a: Attempt, frame: LinkFrame) {
        if (a.done) return
        if (!vault.isCurrent(a.pairing)) return drop(a)
        a.heard++
        val message = try {
            a.assembler.push(frame)
        } catch (error: LinkFrameException) {
            val id = error.id ?: return drop(a)
            a.pending[id]?.answer?.completeExceptionally(LinkException())
            return
        } ?: return
        if (message.kind == "res") a.pending[message.id]?.answer?.complete(LinkResponse(message.status, message.headers, message.body))
    }

    private suspend fun sendFrames(a: Attempt, frames: Sequence<LinkFrame>) {
        for (frame in frames) {
            while (!a.done && (a.channel?.bufferedAmount() ?: 0) > highWater) delay(25)
            if (!vault.isCurrent(a.pairing)) return drop(a)
            val channel = a.channel
            val sent = !a.done && channel != null && channel.send(when (frame) {
                is LinkFrame.Text -> DataChannel.Buffer(ByteBuffer.wrap(frame.text.toByteArray()), false)
                is LinkFrame.Binary -> DataChannel.Buffer(ByteBuffer.wrap(frame.bytes), true)
            })
            if (!sent) return drop(a)
        }
    }

    /** Ends an attempt or a connection. Waiting requests fail, and a new attempt follows after a pause. */
    private fun drop(a: Attempt) {
        if (a.done) return
        a.done = true
        Log.i("PA-LINK", if (a.open) "disconnected" else "attempt ended")
        a.grace?.cancel()
        a.pending.values.forEach { it.answer.completeExceptionally(LinkException()) }
        a.pending.clear()
        a.assembler.clear()
        a.socket?.cancel()
        a.socket = null
        a.channel?.let { it.unregisterObserver(); it.close(); it.dispose() }
        a.channel = null
        a.peer?.dispose()
        a.peer = null
        if (attempt !== a) return
        attempt = null
        if (a.open && System.currentTimeMillis() - a.openedAt > stableMs) backoff = backoffMin
        current.value = LinkState.Offline
        if (closed || holders == 0 || retry != null) return
        val pause = backoff
        backoff = minOf(backoff * 2, backoffMax)
        retry = scope.launch { delay(pause); retry = null; connect() }
    }

    companion object {
        @Volatile private var shared: NativeLink? = null

        /** The one link of this process, shared by the app and the service. */
        fun of(context: Context): NativeLink = shared ?: synchronized(this) {
            shared ?: NativeLink(context.applicationContext, PairingVault.of(context)).also { shared = it }
        }
    }
}
