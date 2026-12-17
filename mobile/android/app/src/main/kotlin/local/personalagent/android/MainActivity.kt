package local.personalagent.android

import android.Manifest
import android.app.Activity
import android.app.AlertDialog
import android.app.KeyguardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.Typeface
import android.net.Uri
import android.net.http.SslError
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.provider.Settings
import android.text.InputType
import android.view.Gravity
import android.view.View
import android.view.WindowInsets
import android.view.inputmethod.InputMethodManager
import android.webkit.CookieManager
import android.webkit.RenderProcessGoneDetail
import android.webkit.SslErrorHandler
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebStorage
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.Button
import android.widget.EditText
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ProgressBar
import android.widget.TextView
import android.widget.Toast
import android.window.OnBackInvokedDispatcher
import com.google.mlkit.vision.barcode.common.Barcode
import com.google.mlkit.vision.codescanner.GmsBarcodeScannerOptions
import com.google.mlkit.vision.codescanner.GmsBarcodeScanning
import androidx.webkit.WebStorageCompat
import androidx.webkit.WebViewAssetLoader
import androidx.webkit.WebViewFeature
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.io.File
import java.util.UUID

private const val wakePermissionsRequest = 8203
private const val voiceLifetimeMs = 120_000L
private const val voiceReviewRetryMs = 4_000L
private const val pairingResultWaitMs = 30_000L
private const val phonePickerCodeKey = "nextPhoneFilePickerCode"

private data class VoiceCommand(val text: String, val utteranceId: String, val heardAt: Long, val receivedAt: Long)
private class VoiceReviewDelivery(val review: VoiceReview)
private class PendingPairing(val code: String, val signal: String, val id: String = UUID.randomUUID().toString())

class MainActivity : Activity() {
    private val night by lazy { (resources.configuration.uiMode and Configuration.UI_MODE_NIGHT_MASK) == Configuration.UI_MODE_NIGHT_YES }
    // Warm paper and ink, matching the paired pages. Clay is only used for the primary button on those pages.
    private val themeBackground by lazy { if (night) Color.rgb(38, 38, 36) else Color.rgb(250, 249, 245) }
    private val surface by lazy { if (night) Color.rgb(48, 48, 46) else Color.WHITE }
    private val ink by lazy { if (night) Color.rgb(250, 249, 245) else Color.rgb(20, 20, 19) }
    private val muted by lazy { if (night) Color.rgb(194, 192, 182) else Color.rgb(94, 93, 89) }
    private val accent by lazy { if (night) Color.rgb(232, 150, 122) else Color.rgb(154, 69, 39) }
    private val preferences by lazy { getSharedPreferences("connection", MODE_PRIVATE) }
    private val handler = Handler(Looper.getMainLooper())
    private val push by lazy { AgentPushBridge(this) }
    private val linkBridge by lazy { AgentLinkBridge(this) }
    private val files by lazy { AgentFiles(this) }
    private val pairingVault by lazy { PairingVault.of(this) }
    private lateinit var phoneFilePicker: PhoneFilePicker
    private val device by lazy {
        AgentDeviceBridge(this, ::enableWake, ::disableWake, ::showConnection, wakeStatus = {
            JSONObject().put("enabled", WakeWordService.enabled(this)).put("listening", WakeWordService.enabled(this) && WakeState.state !in setOf("off", "resting"))
                .put("microphone", WakeWordService.canListen(this))
        }, pageState = ::applyPageState, noteAvailable = { running && loaded && pendingPairing == null && !isFinishing && !isDestroyed })
    }
    private lateinit var status: TextView
    private lateinit var content: FrameLayout
    private lateinit var empty: LinearLayout
    private lateinit var emptyTitle: TextView
    private lateinit var emptyDetails: TextView
    private lateinit var mainAction: Button
    private lateinit var secondAction: Button
    private lateinit var wakeButton: Button
    private var pendingVoice: VoiceCommand? = null
    private var voiceAttempts = 0
    private var preferredVoiceReview: String? = null
    private var voiceReviewDelivery: VoiceReviewDelivery? = null
    private var pushedWakeState: Pair<WebView, String>? = null
    private val wakeListener: (String) -> Unit = { pushWakeState() }
    /** The paired signal server's origin, or null before the first pairing code. Not a secret. */
    private var signals = SignalChoice(null)
    private val signal get() = signals.current
    /** A pairing code waiting for the page to load. Kept in memory only. */
    private var pendingPairing: PendingPairing? = null
    private var pairingView: WebView? = null
    /** Shared text waiting for the page to load. Kept in memory only. */
    private var pendingShare: String? = null
    /** A tile or widget tap waiting for the page to load. */
    private var pendingAsk = false
    private var browser: WebView? = null
    private var selectedTab = AgentTab.COMMAND
    private var loaded = false
    private lateinit var spinner: ProgressBar
    private var running = false

    private val refreshStatus = object : Runnable {
        override fun run() {
            if (!running) return
            inspectPage()
            // The page reports changes itself; this slow check only covers a page that could not report.
            handler.postDelayed(this, 15_000)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false)
        // Private task data appears only after the owner unlocks the phone.
        if (Build.VERSION.SDK_INT >= 27) setShowWhenLocked(false)
        if (Build.VERSION.SDK_INT >= 33) {
            onBackInvokedDispatcher.registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, ::navigateBack)
        }
        WebView.setWebContentsDebuggingEnabled(false)
        signals = SignalChoice(savedSignal())
        phoneFilePicker = PhoneFilePicker(this, savedInstanceState?.getInt(phonePickerCodeKey) ?: 0) { view ->
            if (!loaded || pendingPairing != null || signal == null || browser !== view ||
                view.url?.let(AgentOrigin::permitsPage) != true || pairingVault.device() == null) null
            else pairingVault.voiceBindingGeneration()
        }
        // Earlier versions loaded the page from the Mac's address and kept copies of it.
        if (preferences.contains("origin")) {
            preferences.edit().remove("origin").apply()
            File(filesDir, "shell").deleteRecursively()
        }
        selectedTab = AgentTab.entries.firstOrNull { it.route == savedInstanceState?.getString("tab") } ?: AgentTab.COMMAND
        createInterface()
        takeVoiceCommand(intent)
        val event = takeInboxEvent(this)
        val review = takeReviewTask(this)
        val restored = AgentOrigin.detail(savedInstanceState?.getString("detail"), pairingVault.device()?.deviceId,
            savedInstanceState?.getString("detailDevice"))
        val voiceReview = preferredVoiceReview != null || (signal != null && VoiceRunner.pendingReview(this) != null)
        if (signal == null) showSetup()
        else if (review != null) connect(AgentTab.TASKS, task = review)
        else if (event == null && pendingVoice == null && !voiceReview && restored != null) connectDetail(restored)
        else connect(if (event != null) AgentTab.INBOX else if (pendingVoice != null || voiceReview) AgentTab.COMMAND else selectedTab, event)
        if (savedInstanceState == null) takePairingLink(intent)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("tab", selectedTab.route)
        val device = pairingVault.device()?.deviceId
        AgentOrigin.detail(browser?.url, device, device)?.let {
            outState.putString("detail", it)
            outState.putString("detailDevice", device)
        }
        outState.putInt(phonePickerCodeKey, phoneFilePicker.nextCode)
    }

    override fun onResume() {
        super.onResume()
        linkBridge.resume()
        WakeState.appInFront = true
        VoiceRunner.resume(this)
        running = true
        handler.removeCallbacks(refreshStatus)
        handler.post(refreshStatus)
        browser?.onResume()
        WakeState.listen(wakeListener)
        if (WakeWordService.enabled(this) && WakeState.state == "off" && !WakeWordService.start(this) && !WakeWordService.canListen(this)) {
            // The microphone permission was revoked, so Hey Baby cannot run until it is turned on again.
            WakeWordService.setEnabled(this, false)
            Toast.makeText(this, "Hey Baby is off because the microphone isn't allowed.", Toast.LENGTH_LONG).show()
        }
        updateWakeButton()
        takeShare()
        takeAsk()
        // Hey Baby is switched on in Settings. A build from 2026-12-07 turned it on by itself; undo that once so the
        // always-on speech model does not run unless the owner chose it.
        if (preferences.getBoolean("wakeAutoAsked", false) && !preferences.getBoolean("wakeAutoUndone", false)) {
            preferences.edit().putBoolean("wakeAutoUndone", true).apply()
            if (WakeWordService.enabled(this)) disableWake()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        if (takePairingLink(intent)) return
        if (takeVoiceCommand(intent)) {
            if (signal == null) return
            val view = browser
            if (view == null || !loaded) connect(AgentTab.COMMAND)
            else {
                deliverVoiceReview(view)
                deliverVoice(view)
            }
            return
        }
        takeReviewTask(this)?.let { return connect(AgentTab.TASKS, task = it) }
        takeInboxEvent(this)?.let { connect(AgentTab.INBOX, it) }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == wakePermissionsRequest) {
            if (WakeWordService.canListen(this) && WakeWordService.start(this)) {
                announceWake()
            } else {
                WakeWordService.setEnabled(this, false)
                Toast.makeText(this, "Allow the microphone to use Hey Baby.", Toast.LENGTH_LONG).show()
            }
            updateWakeButton()
            return
        }
        push.permissionResult(requestCode)
    }

    @Suppress("DEPRECATION")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        if (!phoneFilePicker.result(requestCode, resultCode, data) && !files.result(requestCode, resultCode, data)) {
            super.onActivityResult(requestCode, resultCode, data)
        }
    }

    override fun onPause() {
        running = false
        WakeState.remove(wakeListener)
        handler.removeCallbacks(refreshStatus)
        browser?.onPause()
        WakeState.appInFront = false
        linkBridge.pause()
        super.onPause()
    }

    override fun onDestroy() {
        linkBridge.close()
        destroyBrowser()
        super.onDestroy()
    }

    @Deprecated("Uses predictive back on Android 13 and later")
    override fun onBackPressed() = navigateBack()

    /** The page closes its drawer or steps back first; the app closes only when the page has nothing to undo. */
    private fun navigateBack() {
        val view = browser
        if (!loaded || view == null || view.url?.let(AgentOrigin::permitsPage) != true) return finish()
        view.evaluateJavascript("window.personalAgentBack?.() === true") { handled ->
            if (handled != "true" && browser === view) finish()
        }
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    private fun createInterface() {
        val root = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setBackgroundColor(themeBackground) }
        root.setOnApplyWindowInsetsListener { view, insets ->
            val bars = if (Build.VERSION.SDK_INT >= 30) insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.displayCutout() or WindowInsets.Type.ime()) else null
            @Suppress("DEPRECATION")
            view.setPadding(bars?.left ?: insets.systemWindowInsetLeft, bars?.top ?: insets.systemWindowInsetTop,
                bars?.right ?: insets.systemWindowInsetRight, bars?.bottom ?: insets.systemWindowInsetBottom)
            // Used up here, so the page's safe-area padding does not leave the same gap a second time.
            @Suppress("DEPRECATION")
            if (Build.VERSION.SDK_INT >= 30) WindowInsets.CONSUMED else insets.consumeSystemWindowInsets()
        }
        // No top bar: connection state and Hey Baby are not shown here. Problems appear as full-screen messages instead,
        // and Hey Baby, voice and connection controls live in Settings.
        status = TextView(this)
        wakeButton = Button(this)

        content = FrameLayout(this)
        root.addView(content, LinearLayout.LayoutParams(-1, 0, 1f))
        empty = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_HORIZONTAL
            setPadding(dp(28), dp(24), dp(28), dp(24))
        }
        emptyTitle = TextView(this).apply { textSize = 24f; setTextColor(ink); setTypeface(null, Typeface.BOLD); gravity = Gravity.CENTER }
        emptyDetails = TextView(this).apply { textSize = 16f; setTextColor(muted); gravity = Gravity.CENTER; setPadding(0, dp(12), 0, dp(16)) }
        mainAction = nativeButton("", {})
        secondAction = nativeButton("Paste code", ::pasteCode)
        spinner = ProgressBar(this).apply {
            isIndeterminate = true
            indeterminateTintList = android.content.res.ColorStateList.valueOf(accent)
            visibility = View.GONE
        }
        empty.addView(spinner, LinearLayout.LayoutParams(dp(32), dp(32)))
        empty.addView(emptyTitle)
        empty.addView(emptyDetails)
        empty.addView(mainAction)
        empty.addView(secondAction)
        content.addView(empty, FrameLayout.LayoutParams(-1, -2, Gravity.CENTER))

        setContentView(root)
        root.requestApplyInsets()
    }

    private fun nativeButton(label: String, action: () -> Unit): Button = Button(this).apply {
        text = label
        isAllCaps = false
        minWidth = 0
        minimumWidth = 0
        minHeight = dp(48)
        setPadding(dp(10), dp(8), dp(10), dp(8))
        textSize = 14f
        setTextColor(accent)
        setOnClickListener { action() }
    }

    private fun setStatus(text: String) {
        if (status.text.toString() != text) status.text = text
    }

    private fun showEmpty(title: String, details: String, button: String, action: () -> Unit) {
        browser?.visibility = View.INVISIBLE
        empty.visibility = View.VISIBLE
        emptyTitle.text = title
        emptyDetails.text = details
        mainAction.text = button
        mainAction.setOnClickListener { action() }
        secondAction.visibility = View.GONE
        spinner.visibility = View.GONE
        emptyTitle.visibility = View.VISIBLE
        emptyDetails.visibility = View.VISIBLE
        mainAction.visibility = View.VISIBLE
    }

    /** Opening the app shows plain paper while the page loads. The message appears only if the Mac does not answer in time. */
    private fun showLoading() {
        browser?.visibility = View.INVISIBLE
        empty.visibility = View.VISIBLE
        spinner.visibility = View.VISIBLE
        emptyTitle.visibility = View.GONE
        emptyDetails.visibility = View.GONE
        mainAction.visibility = View.GONE
        secondAction.visibility = View.GONE
    }

    private fun showSetup() {
        setStatus("Connection needed")
        showEmpty("Connect to your Mac", "On your Mac, open Personal Agent, then Connections and Phone away from home, and choose Show pairing code.",
            "Scan code", ::scanCode)
        secondAction.visibility = View.VISIBLE
    }

    private fun showConnection() {
        if (signal == null) return showSetup()
        AlertDialog.Builder(this).setTitle("Mac connection").setMessage("This phone talks to your Mac over a direct encrypted link.")
            .setPositiveButton("Scan new code") { _, _ -> scanCode() }
            .setNeutralButton("Paste code") { _, _ -> pasteCode() }
            .setNegativeButton("Forget this phone") { _, _ -> confirmForget() }
            .show()
    }

    /** Google's code scanner: it needs no camera permission and returns only what the owner scanned. */
    private fun scanCode() {
        val options = GmsBarcodeScannerOptions.Builder().setBarcodeFormats(Barcode.FORMAT_QR_CODE).build()
        GmsBarcodeScanning.getClient(this, options).startScan()
            .addOnSuccessListener { usePairingCode(it.rawValue.orEmpty()) }
            .addOnFailureListener { Toast.makeText(this, "The scanner is not ready. Paste the code instead.", Toast.LENGTH_LONG).show() }
    }

    private fun pasteCode() {
        val entry = EditText(this).apply {
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            isSingleLine = true
            hint = "pa2://pair?…"
            contentDescription = "Pairing code"
            importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO
        }
        val spacing = FrameLayout(this).apply {
            setPadding(dp(24), dp(8), dp(24), 0)
            addView(entry, FrameLayout.LayoutParams(-1, -2))
        }
        AlertDialog.Builder(this).setTitle("Paste pairing code").setView(spacing).setNegativeButton("Cancel", null)
            .setPositiveButton("Connect") { _, _ -> usePairingCode(entry.text.toString()) }.show()
    }

    /** Any app or web page can open a pa2 link, so one is used only after the owner agrees. */
    private fun takePairingLink(source: Intent?): Boolean {
        if (source?.action != Intent.ACTION_VIEW || source.data?.scheme != "pa2") return false
        val code = source.dataString.orEmpty()
        setIntent(Intent(source).setAction(Intent.ACTION_MAIN).setData(null))
        val server = PairingCode.signalOrigin(code)
        if (server == null) {
            usePairingCode(code) // Says that the code cannot be used.
            return true
        }
        AlertDialog.Builder(this).setTitle("Connect to this Mac?")
            .setMessage(PairingCode.confirmation(server, replacing = signals.saved != null))
            .setNegativeButton("Cancel", null).setPositiveButton("Connect") { _, _ -> usePairingCode(code) }.show()
        return true
    }

    private fun usePairingCode(code: String) {
        if (pendingPairing != null) {
            Toast.makeText(this, "Wait while Personal Agent checks the current pairing code.", Toast.LENGTH_SHORT).show()
            return
        }
        val next = PairingCode.signalOrigin(code)
        if (next == null) {
            Toast.makeText(this, "That is not a current pairing code. Show a new one on your Mac.", Toast.LENGTH_LONG).show()
            return
        }
        val pending = PendingPairing(code.trim(), next)
        pendingPairing = pending
        phoneFilePicker.cancel()
        handler.postDelayed({
            if (!isFinishing && !isDestroyed && pendingPairing === pending) {
                finishPairing(pending, "Personal Agent could not confirm the pairing. Check your Mac connection.")
            }
        }, pairingResultWaitMs)
        val view = browser
        if (loaded && view != null) deliverCode(view)
        else {
            // The first pairing needs a shell. An existing page stays on its saved policy until native confirmation.
            if (signal == null) signals.offer(next)
            connect(AgentTab.COMMAND)
        }
    }

    private fun deliverCode(view: WebView) {
        val pending = pendingPairing ?: return
        if (pairingView === view) return
        pairingView = view
        readPairingResult(view, pending, start = true)
    }

    private fun readPairingResult(view: WebView, pending: PendingPairing, start: Boolean) {
        if (browser !== view || pendingPairing !== pending) return
        val id = JSONObject.quote(pending.id)
        val name = if (start) "personalAgentPair" else "personalAgentPairResult"
        val arguments = if (start) "${JSONObject.quote(pending.code)}, $id" else id
        view.evaluateJavascript("(() => typeof window.$name === 'function' ? window.$name($arguments) : null)()") { result ->
            if (browser !== view || pendingPairing !== pending) return@evaluateJavascript
            if (result == "null" || result == "\"pending\"") {
                handler.postDelayed({ readPairingResult(view, pending, start = start && result == "null") }, 120)
            } else finishPairing(pending, result)
        }
    }

    private fun savedSignal(): String? = linkBridge.savedSignal()
        ?: if (linkBridge.usesNativeSelection()) null else preferences.getString("signal", null)

    private fun finishPairing(pending: PendingPairing, result: String) {
        if (pendingPairing !== pending) return
        pendingPairing = null
        pairingView = null
        if (result == "\"ok\"" && linkBridge.savedSignal() == pending.signal) {
            val reload = signal != pending.signal
            signals.offer(pending.signal)
            signals.answer(result)
            preferences.edit().remove("signal").apply()
            discardDeferredCommands()
            if (reload) connect(selectedTab)
            return
        }
        val message = if (result == "\"ok\"") "Personal Agent could not confirm the saved pairing." else result.trim('"')
        Toast.makeText(this, message, Toast.LENGTH_LONG).show()
        val saved = savedSignal()
        val reload = signal != saved || !loaded
        signals = SignalChoice(saved)
        if (reload) {
            destroyBrowser()
            connect(selectedTab)
        } else inspectPage()
    }

    private fun discardDeferredCommands() {
        phoneFilePicker.cancel()
        pendingVoice = null
        voiceAttempts = 0
        preferredVoiceReview = null
        voiceReviewDelivery = null
        pendingShare = null
        pendingAsk = false
    }

    /** Text from the share sheet. It goes no further than the composer, and nowhere before this phone is paired. */
    private fun takeShare() {
        val text = SharedText.take() ?: return
        if (signal == null) {
            Toast.makeText(this, "Pair this phone with your Mac first.", Toast.LENGTH_LONG).show()
            return
        }
        pendingShare = text
        browser?.let { if (loaded) deliverShare(it) }
    }

    private fun deliverShare(view: WebView) {
        val text = pendingShare ?: return
        view.evaluateJavascript("(() => typeof window.personalAgentShare === 'function' ? window.personalAgentShare(${JSONObject.quote(text)}) : null)()") { result ->
            if (browser !== view || result == "null" || pendingShare != text) return@evaluateJavascript // The page is not ready.
            pendingShare = null
            if (result.trim('"') != "ok") Toast.makeText(this, result.trim('"'), Toast.LENGTH_LONG).show()
        }
    }

    private fun takeAsk() {
        if (!AskRequest.take() || signal == null) return
        pendingAsk = true
        browser?.let { if (loaded) deliverAsk(it) }
    }

    /** Opens Command. With Hey Baby listening it hears one command, as if woken; otherwise the keyboard opens. */
    private fun deliverAsk(view: WebView) {
        if (!pendingAsk) return
        view.evaluateJavascript("(() => typeof window.personalAgentAsk === 'function' ? window.personalAgentAsk() : null)()") { result ->
            if (browser !== view || result == "null" || !pendingAsk) return@evaluateJavascript // The page is not ready.
            pendingAsk = false
            if (result.trim('"') != "ok") return@evaluateJavascript // The page shows pairing.
            if (AskRequest.microphone(WakeWordService.enabled(this), WakeState.state)) WakeWordService.listenNow(this)
            else {
                view.requestFocus()
                getSystemService(InputMethodManager::class.java)?.showSoftInput(view, InputMethodManager.SHOW_IMPLICIT)
            }
        }
    }

    private fun confirmForget() {
        AlertDialog.Builder(this).setTitle("Forget pairing on this phone?")
            .setMessage("This clears local pairing and saved drafts. Revoke the device on your Mac to end its server access.")
            .setNegativeButton("Cancel", null).setPositiveButton("Forget pairing") { _, _ ->
                clearPairing(::showSetup)
            }.show()
    }

    private fun clearPairing(done: () -> Unit) {
        if (!linkBridge.forget()) {
            Toast.makeText(this, "Personal Agent could not clear this pairing. Try again.", Toast.LENGTH_LONG).show()
            return
        }
        signals.clear()
        pendingPairing = null
        discardDeferredCommands()
        preferences.edit().remove("signal").apply()
        push.disable()
        files.clear()
        browser?.clearCache(true)
        destroyBrowser()
        setStatus("Clearing pairing…")
        showEmpty("Clearing this phone", "Personal Agent is clearing paired access and saved drafts from this app.", "Connection settings", ::showConnection)
        mainAction.isEnabled = false
        val finishClear = {
            mainAction.isEnabled = true
            if (!isFinishing && !isDestroyed) done()
        }
        val storage = WebStorage.getInstance()
        if (WebViewFeature.isFeatureSupported(WebViewFeature.DELETE_BROWSING_DATA)) {
            WebStorageCompat.deleteBrowsingData(storage, finishClear)
        } else {
            storage.deleteAllData()
            CookieManager.getInstance().removeAllCookies { finishClear() }
        }
    }

    private fun destroyBrowser() {
        loaded = false
        pairingView = null
        voiceReviewDelivery = null
        phoneFilePicker.cancel()
        val view = browser ?: return
        browser = null
        push.close(view)
        content.removeView(view)
        view.stopLoading()
        view.destroy()
    }

    private var openedAt = 0L

    /** Page opening timings, for debug builds or when the "paTrace" preference is on. */
    private fun trace(text: String) {
        if (BuildConfig.DEBUG || preferences.getBoolean("paTrace", false)) {
            android.util.Log.i("PA-OPEN", "+${android.os.SystemClock.elapsedRealtime() - openedAt}ms $text")
        }
    }

    private fun refused(status: Int, reason: String) =
        WebResourceResponse("text/plain", "UTF-8", status, reason, emptyMap(), ByteArrayInputStream(ByteArray(0)))

    /** The page files shipped inside this app, so it opens at once with or without the Mac. Nothing here reaches a network. */
    private val pages by lazy {
        WebViewAssetLoader.Builder().addPathHandler("/") { path -> page(path) }.build()
    }

    private fun page(path: String): WebResourceResponse {
        val (name, type) = PhonePages.file(path) ?: return refused(404, "Not Found")
        val headers = mapOf("Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff", "Referrer-Policy" to "no-referrer",
            "Content-Security-Policy" to PhonePages.policy(signal))
        trace("shell $name")
        return try {
            WebResourceResponse(type, "utf-8", 200, "OK", headers, assets.open("phone-shell/$name"))
        } catch (_: java.io.IOException) { refused(404, "Not Found") }
    }

    private fun connect(tab: AgentTab, event: String? = null, task: String? = null) {
        if (signal == null) return showSetup()
        selectedTab = tab
        destroyBrowser()
        setStatus("Connecting…")
        // The app lands on its own screen at once: paper now, the page as soon as it paints.
        empty.visibility = View.GONE
        openedAt = android.os.SystemClock.elapsedRealtime()
        trace("connect ${tab.route}")
        val view = createBrowser()
        browser = view
        view.postDelayed({
            if (browser === view && !loaded) {
                showEmpty("Still opening", "The app page is taking longer than usual.", "Connection settings", ::showConnection)
            }
        }, 25_000)
        content.addView(view, 0, FrameLayout.LayoutParams(-1, -1))
        view.visibility = View.VISIBLE
        view.loadUrl(task?.let(AgentOrigin::task) ?: event?.let(AgentOrigin::event) ?: AgentOrigin.page(tab))
    }

    private fun connectDetail(url: String) {
        val id = url.substringAfter('=')
        if (url == AgentOrigin.task(id)) connect(AgentTab.TASKS, task = id) else connect(AgentTab.INBOX, event = id)
    }

    private fun createBrowser(): WebView = WebView(this).apply {
        setBackgroundColor(themeBackground)
        with(settings) {
            javaScriptEnabled = true
            domStorageEnabled = true
            textZoom = DevicePlugins.textZoom(resources.configuration.fontScale)
            allowFileAccess = false
            allowContentAccess = false
            javaScriptCanOpenWindowsAutomatically = false
            setSupportMultipleWindows(false)
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setSupportZoom(true)
            builtInZoomControls = true
            displayZoomControls = false
            mediaPlaybackRequiresUserGesture = true
            safeBrowsingEnabled = true
        }
        val view = this
        CookieManager.getInstance().apply {
            setAcceptCookie(false)
            setAcceptThirdPartyCookies(view, false)
        }
        webViewClient = privateWebClient()
        webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(view: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean =
                params.mode == FileChooserParams.MODE_OPEN && !params.isCaptureEnabled && phoneFilePicker.open(view, callback)
        }
        push.bind(view, AgentOrigin) { browser === view && view.url?.let(AgentOrigin::permitsPage) == true }
        files.bind(view, AgentOrigin) { browser === view && view.url?.let(AgentOrigin::permitsPage) == true }
        device.bind(view, AgentOrigin) { browser === view && view.url?.let(AgentOrigin::permitsPage) == true }
        linkBridge.bind(view, AgentOrigin) { browser === view && view.url?.let(AgentOrigin::permitsPage) == true }
        setDownloadListener { _, _, _, _, _ ->
            Toast.makeText(this@MainActivity, "This file could not be saved on this phone.", Toast.LENGTH_LONG).show()
        }
    }

    private fun privateWebClient() = object : WebViewClient() {
        override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean {
            val candidate = request.url.toString()
            if (request.isForMainFrame && AgentOrigin.permitsPage(candidate)) return false
            if (request.isForMainFrame && request.hasGesture() && !AgentOrigin.isSameOrigin(candidate)) confirmBrowser(candidate)
            return true
        }

        override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? {
            val candidate = request.url.toString()
            if (AgentOrigin.isSameOrigin(candidate)) {
                if (request.isForMainFrame && !AgentOrigin.permitsPage(candidate)) return refused(403, "Blocked")
                return pages.shouldInterceptRequest(request.url) ?: refused(403, "Blocked")
            }
            // The page's only other web request is for connection details from the paired signal server.
            val server = httpsUri(candidate)
            if (!request.isForMainFrame && server != null && signal == "https://${server.host.lowercase()}" +
                (if (server.effectivePort == 443) "" else ":${server.effectivePort}")) return null
            return refused(403, "Blocked")
        }

        override fun onPageStarted(view: WebView, url: String, favicon: android.graphics.Bitmap?) {
            trace("page started")
            if (browser !== view) return
            voiceReviewDelivery = null
            phoneFilePicker.cancel()
            if (!AgentOrigin.permitsPage(url)) {
                view.stopLoading()
                unavailable("This page is outside the app.")
            }
        }

        override fun onPageCommitVisible(view: WebView, url: String) { trace("page visible") }

        override fun onPageFinished(view: WebView, url: String) {
            trace("page finished")
            if (browser !== view || !AgentOrigin.permitsPage(url)) return
            inspectPage(allowOpen = true)
        }

        override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
            trace("error ${error.errorCode} ${request.url.path} main=${request.isForMainFrame}")
            if (browser === view && request.isForMainFrame) unavailable("The app page could not open.")
        }

        override fun onReceivedHttpError(view: WebView, request: WebResourceRequest, response: WebResourceResponse) {
            if (browser === view && request.isForMainFrame) unavailable("The app page could not open. Reinstall Personal Agent.")
        }

        override fun onReceivedSslError(view: WebView, decision: SslErrorHandler, error: SslError) {
            decision.cancel()
            if (browser === view) unavailable("The secure connection was refused.")
        }

        override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
            if (browser === view) {
                destroyBrowser()
                unavailable("The Android browser component stopped. Reconnect to restore the mobile app.")
            }
            return true
        }
    }

    private fun unavailable(details: String) {
        loaded = false
        phoneFilePicker.cancel()
        setStatus("Mac unreachable")
        showEmpty("Unable to connect", details, "Reconnect") { connect(selectedTab) }
    }

    /** Applies a state the page reported through the device bridge: the current screen and pending voice work. */
    private fun applyPageState(state: String, route: String) {
        val view = browser ?: return
        if (!loaded) return
        AgentTab.entries.firstOrNull { it.route == route }?.let { selectedTab = it }
        deliverVoiceReview(view)
        if (state == "online" && pendingPairing == null) {
            pushWakeState()
            deliverVoice(view)
        }
    }

    private fun inspectPage(allowOpen: Boolean = false) {
        val view = browser ?: return
        if ((!loaded && !allowOpen) || view.url?.let(AgentOrigin::permitsPage) != true) return
        view.evaluateJavascript("""
            (() => {
              const panel = document.getElementById('connection');
              if (!panel || typeof window.personalAgentBack !== 'function') return '';
              const params = new URLSearchParams(location.search);
              const route = params.has('task') ? 'today' : params.has('event') ? 'inbox' : params.get('view') || 'command';
              return [panel.dataset.state || '', panel.textContent, route].join('|');
            })()
        """.trimIndent()) { response ->
            if (browser !== view) return@evaluateJavascript
            val parts = response.trim('"').split('|', limit = 3)
            if (parts.size != 3) {
                if (allowOpen && !loaded) unavailable("The app page could not open.")
                return@evaluateJavascript
            }
            loaded = true
            empty.visibility = View.GONE
            view.visibility = View.VISIBLE
            setStatus(when (parts[0]) {
                "online" -> "Connected"
                "offline" -> if (parts[1] == "Worker unavailable") "Worker unavailable" else "Mac unreachable"
                "muted" -> "Pairing required"
                else -> "Connecting…"
            })
            AgentTab.entries.firstOrNull { it.route == parts[2] }?.let { selectedTab = it }
            deliverCode(view)
            if (pendingPairing != null) return@evaluateJavascript
            deliverShare(view)
            deliverAsk(view)
            deliverVoiceReview(view)
            if (parts[0] == "online") {
                pushWakeState()
                deliverVoice(view)
            }
        }
    }

    /** The notification only carries the ID. The vault retains the words until the app accepts the review. */
    private fun takeVoiceReview(source: Intent): Boolean {
        val id = source.data?.takeIf { it.scheme == voiceScheme && it.host == "review" }?.pathSegments?.singleOrNull()
        setIntent(Intent(source).setAction(Intent.ACTION_MAIN).setData(null))
        if (id == null || !WakePhrase.validUtterance(id) || !VoiceRunner.of(this).openReview(id)) return false
        preferredVoiceReview = id
        voiceReviewDelivery = null
        dismissKeyguard()
        return true
    }

    private fun dismissKeyguard() {
        getSystemService(KeyguardManager::class.java)?.let { keyguard ->
            if (keyguard.isKeyguardLocked) keyguard.requestDismissKeyguard(this, null)
        }
    }

    /** Accepts a voice command only from this app's own wake-word service, proven by its in-process token. */
    private fun takeVoiceCommand(source: Intent?): Boolean {
        if (source?.action == voiceReviewAction) return takeVoiceReview(source)
        if (source?.action != voiceCommandAction) return false
        setIntent(Intent(source).setAction(Intent.ACTION_MAIN))
        val text = WakePhrase.command(source.getStringExtra(voiceTextExtra))
        val utteranceId = source.getStringExtra(voiceUtteranceExtra)
        val heardAt = source.getLongExtra(voiceHeardAtExtra, 0L)
        val now = System.currentTimeMillis()
        if (source.getStringExtra(voiceTokenExtra) != WakeState.token || text == null || !WakePhrase.validUtterance(utteranceId) ||
            heardAt <= 0L || now - heardAt > voiceLifetimeMs) {
            Toast.makeText(this, "That voice command expired. Say “Hey Baby” again.", Toast.LENGTH_SHORT).show()
            return false
        }
        if (text.length > WakePhrase.maxCommand) {
            if (!VoiceRunner.of(this).stageReview(utteranceId!!, text, heardAt)) {
                val reason = if (text.length > maxVoiceReviewLength) "Say a shorter command." else "Personal Agent could not save the draft."
                Toast.makeText(this, reason, Toast.LENGTH_LONG).show()
                return false
            }
            preferredVoiceReview = utteranceId
            voiceReviewDelivery = null
        } else {
            pendingVoice = VoiceCommand(text, utteranceId!!, heardAt, now)
        }
        voiceAttempts = 0
        dismissKeyguard()
        return true
    }

    private fun deliverVoice(view: WebView) {
        val voice = pendingVoice ?: return
        if (System.currentTimeMillis() - voice.receivedAt > voiceLifetimeMs) {
            pendingVoice = null
            Toast.makeText(this, "That voice command expired. Say “Hey Baby” again.", Toast.LENGTH_SHORT).show()
            return
        }
        val meta = JSONObject().put("source", "android-wake").put("utteranceId", voice.utteranceId).put("heardAt", voice.heardAt)
        val script = "(() => { if (typeof window.personalAgentVoice !== 'function') return 'missing'; " +
            "window.personalAgentVoice(${JSONObject.quote(voice.text)}, $meta); return 'sent'; })()"
        view.evaluateJavascript(script) { result ->
            if (browser !== view || pendingVoice !== voice) return@evaluateJavascript
            if (result.trim('"') == "sent") pendingVoice = null
            else if (++voiceAttempts >= 8) {
                pendingVoice = null
                Toast.makeText(this, "Update Personal Agent on your Mac to use Hey Baby.", Toast.LENGTH_LONG).show()
            }
        }
    }

    private fun deliverVoiceReview(view: WebView) {
        if (!running || !loaded || pendingPairing != null || browser !== view || voiceReviewDelivery != null ||
            view.url?.let(AgentOrigin::permitsPage) != true) return
        val review = VoiceRunner.pendingReview(this, preferredVoiceReview) ?: return
        val runner = VoiceRunner.of(this)
        val delivery = VoiceReviewDelivery(review)
        voiceReviewDelivery = delivery
        val meta = JSONObject().put("source", "android-wake").put("utteranceId", review.id).put("deviceId", review.deviceId)
            .put("heardAt", review.saidAt).put("saidAt", review.saidAt).put("timeZone", review.timeZone).put("review", true)
            .put("open", review.id == preferredVoiceReview)
        val script = "(() => typeof window.personalAgentVoiceReview === 'function' ? " +
            "window.personalAgentVoiceReview(${JSONObject.quote(review.text)}, $meta) : null)()"
        // The renderer can stop without invoking the callback. Keep the same draft available for the next page.
        handler.postDelayed({
            if (voiceReviewDelivery === delivery) {
                voiceReviewDelivery = null
                deliverVoiceReview(view)
            }
        }, voiceReviewRetryMs)
        view.evaluateJavascript(script) { result ->
            if (voiceReviewDelivery !== delivery || browser !== view || !loaded || pendingPairing != null ||
                view.url?.let(AgentOrigin::permitsPage) != true || result != "\"accepted\"") return@evaluateJavascript
            if (!runner.acknowledgeReview(delivery.review)) return@evaluateJavascript
            voiceReviewDelivery = null
            if (preferredVoiceReview == review.id) preferredVoiceReview = null
            deliverVoiceReview(view)
        }
    }

    private fun pushWakeState() {
        updateWakeButton()
        val view = browser ?: return
        if (!loaded || view.url?.let(AgentOrigin::permitsPage) != true) return
        val state = WakeState.state
        if (pushedWakeState?.first === view && pushedWakeState?.second == state) return
        pushedWakeState = view to state
        view.evaluateJavascript("(() => { if (typeof window.personalAgentWake === 'function') window.personalAgentWake(${JSONObject.quote(state)}); return true; })()", null)
    }

    private fun updateWakeButton() {
        if (!::wakeButton.isInitialized) return
        val on = WakeWordService.enabled(this)
        // The saved setting alone can say on while the service has stopped, so the label follows the live state too.
        val listening = on && WakeState.state !in setOf("off", "resting")
        wakeButton.text = when { listening -> "Hey Baby · On"; on -> "Hey Baby · Not listening"; else -> "Hey Baby" }
        wakeButton.contentDescription = when {
            listening -> "Hey Baby is on. Open voice settings."
            on -> "Hey Baby is turned on but not listening. Open voice settings."
            else -> "Hey Baby is off. Open voice settings."
        }
    }

    private fun showWakeSettings() {
        val on = WakeWordService.enabled(this)
        val overlay = Settings.canDrawOverlays(this)
        val message = buildString {
            append("Say “Hey Baby”, wait for the beep, then say your command. Personal Agent runs safe commands right away and asks before anything that sends, posts or shares.\n\n")
            append("Privacy: the wake phrase is detected offline on this phone and no audio is saved. The command after the beep uses your phone’s speech recognition service, which may process it online.\n\n")
            append("Android shows a “Listening” notification while Hey Baby is on. Open Personal Agent after restarting the phone to resume listening.\n\n")
            append(if (overlay) "Display over other apps is allowed, so commands open Personal Agent directly."
                else "Allow “Display over other apps” so commands open Personal Agent directly. Otherwise tap the command notification.")
        }
        AlertDialog.Builder(this).setTitle(if (on) "Hey Baby is on" else "Hey Baby").setMessage(message)
            .setPositiveButton(if (on) "Turn off" else "Turn on") { _, _ -> if (on) disableWake() else enableWake() }
            .setNeutralButton("Display over other apps") { _, _ ->
                try { startActivity(Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:$packageName"))) }
                catch (_: android.content.ActivityNotFoundException) { Toast.makeText(this, "Open Android Settings to allow this.", Toast.LENGTH_LONG).show() }
            }
            .setNegativeButton("Close", null)
            .show()
    }

    private fun enableWake() {
        WakeWordService.setEnabled(this, true)
        val needed = buildList {
            if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) add(Manifest.permission.RECORD_AUDIO)
            if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                add(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
        if (needed.isNotEmpty()) requestPermissions(needed.toTypedArray(), wakePermissionsRequest)
        else if (WakeWordService.start(this)) announceWake()
        else {
            WakeWordService.setEnabled(this, false)
            Toast.makeText(this, "Hey Baby couldn't start. Try again.", Toast.LENGTH_LONG).show()
        }
        updateWakeButton()
    }

    private fun announceWake() {
        Toast.makeText(this, if (WakeWordService.mayListen(this)) "Hey Baby is listening." else "Hey Baby will listen once the battery allows.",
            Toast.LENGTH_SHORT).show()
        askUnrestrictedBattery()
    }

    /** Some phones stop background services. Asked once; the owner changes the setting, not the app. */
    private fun askUnrestrictedBattery() {
        if (preferences.getBoolean("batteryAsked", false) ||
            getSystemService(PowerManager::class.java)?.isIgnoringBatteryOptimizations(packageName) != false) return
        preferences.edit().putBoolean("batteryAsked", true).apply()
        AlertDialog.Builder(this).setTitle("Keep Hey Baby running")
            .setMessage("So your phone does not stop it with the app closed, open Battery and choose Unrestricted.")
            .setNegativeButton("Not now", null)
            .setPositiveButton("Open settings") { _, _ ->
                startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", packageName, null)))
            }.show()
    }

    private fun disableWake() {
        WakeWordService.setEnabled(this, false)
        WakeWordService.stop(this)
        updateWakeButton()
    }

    private fun confirmBrowser(url: String) {
        val candidate = httpsUri(url) ?: return
        AlertDialog.Builder(this).setTitle("Open in browser?").setMessage(candidate.host)
            .setNegativeButton("Cancel", null).setPositiveButton("Open") { _, _ ->
                val browserIntent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).addCategory(Intent.CATEGORY_BROWSABLE)
                try { startActivity(browserIntent) } catch (_: android.content.ActivityNotFoundException) {
                    Toast.makeText(this, "No browser is available.", Toast.LENGTH_SHORT).show()
                }
            }.show()
    }
}
