import AppKit
import Darwin
import WebKit

private final class PinnedRequestDelegate: NSObject, URLSessionTaskDelegate {
    let endpoint: DesktopEndpoint

    init(endpoint: DesktopEndpoint) { self.endpoint = endpoint }

    func urlSession(_ session: URLSession, didReceive challenge: URLAuthenticationChallenge,
                    completionHandler: @escaping @Sendable (URLSession.AuthChallengeDisposition, URLCredential?) -> Void) {
        if let credential = endpoint.credential(for: challenge) { completionHandler(.useCredential, credential) }
        else { completionHandler(.cancelAuthenticationChallenge, nil) }
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

@main
struct DesktopApp {
    @MainActor static func main() {
        #if DESKTOP_FIXTURE
        guard let rawPort = option("--port"), let port = validPort(rawPort) else { return }
        let data = directory(option("--fixture-dir"))?.appending(path: "data", directoryHint: .isDirectory)
        #else
        let (port, data) = configuration()
        #endif
        let app = NSApplication.shared
        let delegate = DesktopAppDelegate(port: port, dataDirectory: data)
        app.setActivationPolicy(.regular)
        app.delegate = delegate
        app.run()
    }

    private static func option(_ name: String) -> String? {
        let args = CommandLine.arguments
        guard let index = args.firstIndex(of: name), args.indices.contains(index + 1) else { return nil }
        return args[index + 1]
    }

    private static func validPort(_ raw: String) -> UInt16? {
        guard let port = UInt16(raw), port >= 1024 else { return nil }
        return port
    }

    private static func directory(_ path: String?) -> URL? {
        guard let path, path.hasPrefix("/") else { return nil }
        return URL(fileURLWithPath: path, isDirectory: true).standardizedFileURL
    }

    private static func configuration() -> (UInt16?, URL?) {
        let args = CommandLine.arguments
        if args.contains("--data-dir") {
            guard let rawPort = option("--port"), let port = validPort(rawPort),
                  let data = directory(option("--data-dir")) else { return (nil, nil) }
            return (port, data)
        }
        let home = FileManager.default.homeDirectoryForCurrentUser
        let plist = home.appending(path: "Library/LaunchAgents/local.personal-agent.worker.plist")
        let defaultData = home.appending(path: ".personal-agent", directoryHint: .isDirectory)
        let installed: (UInt16?, URL?)
        var info = stat()
        if lstat(plist.path, &info) == 0 {
            guard let bytes = readOwnedFile(path: plist.path, limit: 65_536, mask: 0o022),
                  let service = try? PropertyListSerialization.propertyList(from: bytes, format: nil) as? [String: Any],
                  service["Label"] as? String == "local.personal-agent.worker",
                  let variables = service["EnvironmentVariables"] as? [String: String],
                  let rawPort = variables["AGENT_PORT"], let port = validPort(rawPort),
                  let data = directory(variables["AGENT_DATA_DIR"]) else { return (nil, nil) }
            installed = (port, data)
        } else {
            guard errno == ENOENT else { return (nil, nil) }
            installed = (4100, defaultData)
        }
        if args.contains("--port") {
            guard let rawPort = option("--port"), validPort(rawPort) == installed.0 else { return (nil, nil) }
        }
        return installed
    }
}

@MainActor
final class DesktopAppDelegate: NSObject, NSApplicationDelegate, WKNavigationDelegate, WKUIDelegate, WKDownloadDelegate {
    private struct Worker: Equatable {
        let endpoint: DesktopEndpoint
        let instance: String
    }

    private struct Document: Equatable {
        let worker: Worker
        let generation: UInt
    }

    private struct OwnerSession {
        let worker: Worker
        let expiresAt: Int64
    }

    private struct SessionReply: Decodable {
        let expiresAt: Int64
    }

    let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 1120, height: 780),
                          styleMask: [.titled, .closable, .miniaturizable, .resizable], backing: .buffered, defer: false)
    let webView: WKWebView
    private(set) var isConnected = false
    var authenticatedOrigin: URL? { worker?.endpoint.origin }
    #if DESKTOP_FIXTURE
    var downloadDestination: ((String) -> URL?)?
    var beforeDashboardLoad: (() async -> Void)?
    var beforeDashboardReadiness: (() async -> Void)?
    var didRejectNavigationTrust: (() -> Void)?
    var chooseOpenFiles: (() async -> [URL]?)?
    #endif
    private let browserPort: UInt16?
    private let dataDirectory: URL?
    private let status = NSTextField(labelWithString: "Connecting to the Mac service…")
    private let offlineTitle = NSTextField(labelWithString: "Connecting to Personal Agent")
    private let offlineHelp = NSTextField(wrappingLabelWithString: "Waiting for the local Mac worker.")
    private let dashboardCover = NSBox()
    let wakeListener = WakeListener()
    private let wakeToggle = NSButton(checkboxWithTitle: "Hey Baby", target: nil, action: nil)
    private let wakeStatus = NSTextField(labelWithString: "")
    private static let wakeDefaultsKey = "wakeWordEnabled"
    private var timer: Timer?
    private var checking = false
    private var reloadRequested = false
    private var retryNavigation = false
    private var lastQuery: String?
    private var lastFragment: String?
    private var worker: Worker?
    private var ownerSession: OwnerSession?
    private var navigation: WKNavigation?
    private var navigationWorker: Worker?
    private var navigationStarted: ContinuousClock.Instant?
    private var navigationFinished = false
    private var generation: UInt = 0
    private var document: Document?
    private var activePanel: NSSavePanel?
    private var downloads: [ObjectIdentifier: Document] = [:]

    init(port: UInt16?, dataDirectory: URL?) {
        browserPort = port
        self.dataDirectory = dataDirectory
        let configuration = WKWebViewConfiguration()
        configuration.websiteDataStore = .nonPersistent()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false
        webView = WKWebView(frame: .zero, configuration: configuration)
        super.init()
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        #if DESKTOP_FIXTURE
        guard DesktopAppFixture.start(app: self) else { NSApp.terminate(nil); return }
        #endif
        setupMenus()
        setupWindow()
        window.center()
        window.makeKeyAndOrderFront(nil)
        NSApp.activate()
        openDashboard()
        timer = Timer.scheduledTimer(timeInterval: 3, target: self, selector: #selector(checkWorker), userInfo: nil, repeats: true)
        configureWakeWord()
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows: Bool) -> Bool {
        window.makeKeyAndOrderFront(nil)
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        timer?.invalidate()
        wakeListener.disable()
    }

    // MARK: Hey Baby

    private func configureWakeWord() {
        wakeListener.onState = { [weak self] state in self?.wakeStateChanged(state) }
        wakeListener.onCommand = { [weak self] text, utteranceId in self?.handleWakeCommand(text, utteranceId: utteranceId) }
        // Release the microphone while a sheet such as a file panel or link prompt is open.
        for (name, suspend) in [(NSWindow.willBeginSheetNotification, true), (NSWindow.didEndSheetNotification, false)] {
            NotificationCenter.default.addObserver(forName: name, object: window, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.wakeListener.setSuspended(suspend) }
            }
        }
        #if !DESKTOP_FIXTURE
        if yieldToBackgroundListener() { return }
        if UserDefaults.standard.bool(forKey: Self.wakeDefaultsKey) {
            wakeToggle.state = .on
            Task { await enableWakeWord() }
        }
        #endif
    }

    /// With the background listener installed it alone listens, so one spoken command is not sent twice. Asked
    /// again on every worker check and before the microphone starts, since it can be installed while this is open.
    @discardableResult
    private func yieldToBackgroundListener() -> Bool {
        #if DESKTOP_FIXTURE
        return false
        #else
        let installed = FileManager.default.fileExists(atPath: FileManager.default.homeDirectoryForCurrentUser
            .appending(path: "Library/LaunchAgents/local.personal-agent.listener.plist").path)
        if installed, wakeToggle.isEnabled {
            wakeToggle.isEnabled = false
            wakeToggle.state = .off
            if wakeListener.isEnabled { wakeListener.disable() }
            wakeStatus.stringValue = "Hey Baby listens in the background. Change it in Settings."
        } else if !installed, !wakeToggle.isEnabled {
            wakeToggle.isEnabled = true
            wakeStatus.stringValue = ""
            if UserDefaults.standard.bool(forKey: Self.wakeDefaultsKey) { Task { await enableWakeWord() } }
        }
        return installed
        #endif
    }

    @objc private func toggleWakeWord() {
        if wakeToggle.state == .on {
            Task { await enableWakeWord() }
        } else {
            UserDefaults.standard.set(false, forKey: Self.wakeDefaultsKey)
            wakeListener.disable()
        }
    }

    private func enableWakeWord() async {
        if yieldToBackgroundListener() { return }
        wakeStatus.stringValue = "Starting…"
        let enabled = await wakeListener.enable()
        wakeToggle.state = enabled ? .on : .off
        UserDefaults.standard.set(enabled, forKey: Self.wakeDefaultsKey)
        wakeStateChanged(wakeListener.state)
    }

    private func wakeStateChanged(_ state: WakeListener.State) {
        switch state {
        case .off: wakeStatus.stringValue = ""
        case .paused: wakeStatus.stringValue = "Paused"
        case .listening: wakeStatus.stringValue = "Listening for “Hey Baby”"
        case .heard: wakeStatus.stringValue = "Listening…"
        case .working: wakeStatus.stringValue = "Working on it…"
        case .retrying(let reason): wakeStatus.stringValue = reason
        case .unavailable(let reason):
            wakeToggle.state = .off
            wakeStatus.stringValue = reason
        }
        pushWakeState(state)
    }

    private func pushWakeState(_ state: WakeListener.State) {
        guard isConnected, let expected = document else { return }
        Task {
            guard document == expected else { return }
            _ = try? await webView.callAsyncJavaScript(
                "if (typeof window.personalAgentWake === 'function') window.personalAgentWake(state); return true;",
                arguments: ["state": state.pageValue], contentWorld: .page)
        }
    }

    /// The single path for spoken commands, used by the microphone listener and the fixture.
    private func handleWakeCommand(_ text: String, utteranceId: UUID) {
        // Installed since the last check: the background listener heard this too and sends it.
        if yieldToBackgroundListener() { return }
        NSApp.activate()
        if window.isMiniaturized { window.deminiaturize(nil) }
        window.makeKeyAndOrderFront(nil)
        guard isConnected, let expected = document, !text.isEmpty else {
            status.stringValue = "Mac service offline. The Hey Baby command was not sent."
            wakeListener.commandHandled()
            return
        }
        Task {
            let result = await deliverVoiceCommand(text, utteranceId: utteranceId, to: expected)
            wakeListener.commandHandled()
            showWakeResult(result)
        }
    }

    private var wakeResultReset: Task<Void, Never>?

    /// Keeps a spoken command's outcome visible for a few seconds before the listening status returns.
    private func showWakeResult(_ message: String) {
        wakeStatus.stringValue = message
        wakeResultReset?.cancel()
        wakeResultReset = Task { [weak self] in
            try? await Task.sleep(for: .seconds(4))
            guard !Task.isCancelled, let self, self.wakeListener.state == .listening else { return }
            self.wakeStatus.stringValue = "Listening for “Hey Baby”"
        }
    }

    private func deliverVoiceCommand(_ text: String, utteranceId: UUID, to expected: Document) async -> String {
        guard await verifiedDocument(expected), let url = webView.url, expected.worker.endpoint.contains(url), url.path == "/" else {
            return "The dashboard isn't ready. Say it again in a moment."
        }
        // WebKit passes the text as a JavaScript argument; it is never spliced into script source.
        let reply = try? await webView.callAsyncJavaScript(
            """
            const voice = window.personalAgentVoice;
            if (typeof voice !== "function") return { status: "unsupported", summary: "" };
            const result = await voice(text, { source: "mac-wake", utteranceId });
            if (!result || typeof result !== "object") return { status: "started", summary: "" };
            return { status: String(result.status ?? ""), summary: String(result.summary ?? "").slice(0, 120) };
            """, arguments: ["text": text, "utteranceId": utteranceId.uuidString.lowercased()], contentWorld: .page)
        guard document == expected, let result = reply as? [String: Any] else { return "Couldn't run that. Try again." }
        let summary = (result["summary"] as? String) ?? ""
        switch result["status"] as? String {
        case "started": return summary.isEmpty ? "Started your command" : "Started: \(summary)"
        case "confirm": return "Review and confirm in the dashboard"
        case "duplicate": return "Already handled on your phone"
        case "unsupported": return "This dashboard doesn't support voice commands yet"
        default: return "Couldn't run that. Try again."
        }
    }

    private func setupWindow() {
        window.title = "Personal Agent"
        window.minSize = NSSize(width: 520, height: 440)
        window.isReleasedWhenClosed = false
        window.setFrameAutosaveName("PersonalAgentWindow")
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.allowsBackForwardNavigationGestures = true

        status.textColor = .secondaryLabelColor
        let reload = NSButton(title: "Reconnect", target: self, action: #selector(openDashboard))
        reload.bezelStyle = .rounded
        wakeToggle.target = self
        wakeToggle.action = #selector(toggleWakeWord)
        wakeToggle.setAccessibilityHelp("Listen on this Mac for “Hey Baby” followed by a spoken command.")
        wakeStatus.textColor = .secondaryLabelColor
        wakeStatus.lineBreakMode = .byTruncatingTail
        wakeStatus.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        let spacer = NSView()
        spacer.setContentHuggingPriority(.defaultLow, for: .horizontal)
        let bar = NSStackView(views: [status, reload, spacer, wakeStatus, wakeToggle])
        bar.spacing = 12
        bar.edgeInsets = NSEdgeInsets(top: 7, left: 16, bottom: 7, right: 16)

        offlineTitle.font = .preferredFont(forTextStyle: .headline)
        offlineHelp.textColor = .secondaryLabelColor
        offlineHelp.alignment = .center
        let offline = NSStackView(views: [offlineTitle, offlineHelp])
        offline.orientation = .vertical
        offline.spacing = 8
        offline.alignment = .centerX
        dashboardCover.boxType = .custom
        dashboardCover.borderWidth = 0
        dashboardCover.titlePosition = .noTitle
        dashboardCover.fillColor = .windowBackgroundColor
        let coverContent = NSView()
        dashboardCover.contentView = coverContent
        coverContent.addSubview(offline)

        let body = NSView()
        let content = NSView()
        for view in [bar, body, webView, dashboardCover, offline] { view.translatesAutoresizingMaskIntoConstraints = false }
        content.addSubview(bar)
        content.addSubview(body)
        body.addSubview(webView)
        body.addSubview(dashboardCover)
        webView.isHidden = true
        webView.setAccessibilityHidden(true)
        NSLayoutConstraint.activate([
            bar.topAnchor.constraint(equalTo: content.topAnchor), bar.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            bar.trailingAnchor.constraint(equalTo: content.trailingAnchor), body.topAnchor.constraint(equalTo: bar.bottomAnchor),
            body.leadingAnchor.constraint(equalTo: content.leadingAnchor), body.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            body.bottomAnchor.constraint(equalTo: content.bottomAnchor), webView.topAnchor.constraint(equalTo: body.topAnchor),
            webView.leadingAnchor.constraint(equalTo: body.leadingAnchor), webView.trailingAnchor.constraint(equalTo: body.trailingAnchor),
            webView.bottomAnchor.constraint(equalTo: body.bottomAnchor),
            dashboardCover.topAnchor.constraint(equalTo: body.topAnchor), dashboardCover.bottomAnchor.constraint(equalTo: body.bottomAnchor),
            dashboardCover.leadingAnchor.constraint(equalTo: body.leadingAnchor), dashboardCover.trailingAnchor.constraint(equalTo: body.trailingAnchor),
            offline.centerXAnchor.constraint(equalTo: coverContent.centerXAnchor), offline.centerYAnchor.constraint(equalTo: coverContent.centerYAnchor),
            offline.widthAnchor.constraint(lessThanOrEqualToConstant: 380),
        ])
        window.contentView = content
    }

    private func setupMenus() {
        let menu = NSMenu()
        let appItem = NSMenuItem()
        let appMenu = NSMenu(title: "Personal Agent")
        appMenu.addItem(withTitle: "About Personal Agent", action: #selector(NSApplication.orderFrontStandardAboutPanel(_:)), keyEquivalent: "")
        appMenu.addItem(.separator())
        appMenu.addItem(withTitle: "Hide Personal Agent", action: #selector(NSApplication.hide(_:)), keyEquivalent: "h")
        appMenu.addItem(withTitle: "Quit Personal Agent", action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q")
        appItem.submenu = appMenu
        menu.addItem(appItem)

        let editItem = NSMenuItem()
        let edit = NSMenu(title: "Edit")
        edit.addItem(withTitle: "Undo", action: Selector(("undo:")), keyEquivalent: "z")
        edit.addItem(withTitle: "Cut", action: #selector(NSText.cut(_:)), keyEquivalent: "x")
        edit.addItem(withTitle: "Copy", action: #selector(NSText.copy(_:)), keyEquivalent: "c")
        edit.addItem(withTitle: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        edit.addItem(withTitle: "Select All", action: #selector(NSText.selectAll(_:)), keyEquivalent: "a")
        editItem.submenu = edit
        menu.addItem(editItem)

        let viewItem = NSMenuItem()
        let view = NSMenu(title: "View")
        view.addItem(withTitle: "Reconnect", action: #selector(openDashboard), keyEquivalent: "r").target = self
        viewItem.submenu = view
        menu.addItem(viewItem)

        let windowItem = NSMenuItem()
        let windows = NSMenu(title: "Window")
        windows.addItem(withTitle: "Minimize", action: #selector(NSWindow.performMiniaturize(_:)), keyEquivalent: "m")
        windows.addItem(withTitle: "Close", action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w")
        windowItem.submenu = windows
        menu.addItem(windowItem)
        NSApp.windowsMenu = windows
        NSApp.mainMenu = menu
    }

    @objc func openDashboard() {
        reloadRequested = true
        checkWorker()
    }

    @objc private func checkWorker() {
        yieldToBackgroundListener()
        if checking { return }
        checking = true
        Task {
            defer { checking = false }
            guard let endpoint = configuredEndpoint(), let verified = await probe(endpoint), configuredEndpoint() == endpoint else {
                showOffline()
                return
            }
            let serviceChanged = worker != verified
            let timedOut = navigationStarted.map { $0.duration(to: .now) >= .seconds(6) } ?? false
            let shouldNavigate = serviceChanged || reloadRequested || retryNavigation || timedOut || (!isConnected && navigationStarted == nil)
            if shouldNavigate {
                rememberPage()
                revokeDocument()
                resetNavigation()
                worker = verified
                showOpeningDashboard(retrying: timedOut)
                reloadRequested = false
                retryNavigation = false
            }
            if !hasOwnerSession(verified, minimumLifetime: 60_000) {
                guard await establishOwnerSession(verified) || hasOwnerSession(verified) else { showOffline(); return }
            }
            if shouldNavigate {
                #if DESKTOP_FIXTURE
                await beforeDashboardLoad?()
                #endif
                guard worker == verified, configuredEndpoint() == endpoint, hasOwnerSession(verified) else { showOffline(); return }
                var page = URLComponents(url: endpoint.origin, resolvingAgainstBaseURL: false)!
                page.percentEncodedQuery = lastQuery
                page.percentEncodedFragment = lastFragment
                guard let url = page.url else { showOffline(); return }
                navigationStarted = .now
                // Keep WebKit in the window while the AppKit cover blocks interaction.
                webView.isHidden = false
                webView.load(URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData))
            } else if navigationFinished, let navigation {
                await revealDashboard(for: navigation)
            }
        }
    }

    private func configuredEndpoint() -> DesktopEndpoint? {
        guard let browserPort, let dataDirectory else { return nil }
        return DesktopEndpoint.load(directory: dataDirectory, browserPort: browserPort)
    }

    private func pinnedSession(_ endpoint: DesktopEndpoint) -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.timeoutIntervalForRequest = 2
        configuration.timeoutIntervalForResource = 3
        configuration.httpShouldSetCookies = false
        configuration.httpCookieStorage = nil
        configuration.urlCredentialStorage = nil
        return URLSession(configuration: configuration, delegate: PinnedRequestDelegate(endpoint: endpoint), delegateQueue: nil)
    }

    private func probe(_ endpoint: DesktopEndpoint) async -> Worker? {
        let session = pinnedSession(endpoint)
        defer { session.finishTasksAndInvalidate() }
        var request = URLRequest(url: endpoint.origin, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = "HEAD"
        guard let response = try? await session.data(for: request).1 as? HTTPURLResponse,
              response.statusCode == 200, response.url == endpoint.origin,
              let instance = instance(from: response) else { return nil }
        return Worker(endpoint: endpoint, instance: instance)
    }

    private func hasOwnerSession(_ expected: Worker, minimumLifetime: Int64 = 0) -> Bool {
        ownerSession?.worker == expected && (ownerSession?.expiresAt ?? 0) > desktopMilliseconds() + minimumLifetime
    }

    private func establishOwnerSession(_ expected: Worker) async -> Bool {
        let endpoint = expected.endpoint
        guard worker == expected, configuredEndpoint() == endpoint, let dataDirectory,
              let credentials = DesktopOwnerCredential.load(directory: dataDirectory),
              let body = credentials.requestBody(for: endpoint) else { return false }
        let session = pinnedSession(endpoint)
        defer { session.finishTasksAndInvalidate() }
        var request = URLRequest(url: endpoint.ownerSessionURL, cachePolicy: .reloadIgnoringLocalCacheData)
        request.httpMethod = "POST"
        request.setValue(endpoint.originString, forHTTPHeaderField: "Origin")
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = body
        guard let (bytes, rawResponse) = try? await session.data(for: request),
              let response = rawResponse as? HTTPURLResponse, response.url == endpoint.ownerSessionURL,
              response.statusCode == 200, response.mimeType == "application/json", instance(from: response) == expected.instance,
              bytes.count <= 128, let reply = try? JSONDecoder().decode(SessionReply.self, from: bytes),
              let cookie = ownerCookie(from: response, endpoint: endpoint),
              worker == expected, configuredEndpoint() == endpoint,
              DesktopOwnerCredential.load(directory: dataDirectory)?.generation == credentials.generation else { return false }
        let now = desktopMilliseconds()
        guard now < reply.expiresAt, reply.expiresAt <= now + 12 * 60 * 60 * 1000 else { return false }

        await webView.configuration.websiteDataStore.httpCookieStore.setCookie(cookie)
        guard worker == expected, configuredEndpoint() == endpoint, desktopMilliseconds() < reply.expiresAt,
              DesktopOwnerCredential.load(directory: dataDirectory)?.generation == credentials.generation else { return false }
        ownerSession = OwnerSession(worker: expected, expiresAt: reply.expiresAt)
        return true
    }

    private func ownerCookie(from response: HTTPURLResponse, endpoint: DesktopEndpoint) -> HTTPCookie? {
        let name = "__Secure-personal_agent_desktop_session"
        guard let header = response.value(forHTTPHeaderField: "Set-Cookie") else { return nil }
        let fields = header.split(separator: ";", omittingEmptySubsequences: false).map { $0.trimmingCharacters(in: .whitespaces) }
        let prefix = name + "="
        guard fields.count == 5, fields[0].hasPrefix(prefix),
              Set(fields.dropFirst()) == ["Path=/", "HttpOnly", "SameSite=Strict", "Secure"] else { return nil }
        let value = String(fields[0].dropFirst(prefix.count))
        guard isDesktopSecret(value),
              let cookie = HTTPCookie.cookies(withResponseHeaderFields: ["Set-Cookie": header], for: endpoint.origin).first,
              cookie.name == name, cookie.value == value, cookie.isSecure, cookie.isHTTPOnly,
              cookie.domain == "127.0.0.1", cookie.path == "/", cookie.sameSitePolicy?.rawValue == "strict" else { return nil }
        return cookie
    }

    private func revokeDocument() {
        isConnected = false
        document = nil
        dashboardCover.isHidden = false
        webView.setAccessibilityHidden(true)
        if let responder = window.firstResponder as? NSView, responder.isDescendant(of: webView) {
            window.makeFirstResponder(nil)
        }
        if let activePanel, activePanel.sheetParent == window { window.endSheet(activePanel, returnCode: .cancel) }
        activePanel = nil
    }

    private func resetNavigation() {
        navigation = nil
        navigationWorker = nil
        navigationStarted = nil
        navigationFinished = false
        if webView.isLoading { webView.stopLoading() }
    }

    private func showOpeningDashboard(retrying: Bool = false) {
        status.stringValue = "Opening the Mac dashboard…"
        offlineTitle.stringValue = "Opening Personal Agent"
        offlineHelp.stringValue = retrying ? "The dashboard is taking longer than expected. Reconnecting…" : "Waiting for the dashboard to finish loading."
    }

    private func showOffline() {
        rememberPage()
        revokeDocument()
        worker = nil
        ownerSession = nil
        resetNavigation()
        webView.isHidden = true
        retryNavigation = true
        status.stringValue = "Mac service offline"
        offlineTitle.stringValue = "Personal Agent is offline"
        offlineHelp.stringValue = "Start the local worker and reconnect. Your saved tasks will reappear when the service is available."
    }

    private func sameOrigin(_ url: URL) -> Bool {
        worker?.endpoint.contains(url) == true
    }

    private func rememberPage() {
        if let document, let url = webView.url, document.worker.endpoint.contains(url), url.path == "/",
           let page = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            lastQuery = page.percentEncodedQuery
            lastFragment = page.percentEncodedFragment
        }
    }

    private func verifiedDocument(_ expected: Document) async -> Bool {
        let endpoint = expected.worker.endpoint
        guard expected == document, hasOwnerSession(expected.worker) else { return false }
        guard configuredEndpoint() == endpoint, await probe(endpoint) == expected.worker,
              configuredEndpoint() == endpoint, hasOwnerSession(expected.worker) else {
            if document == expected { showOffline() }
            return false
        }
        return document == expected
    }

    private func instance(from response: HTTPURLResponse) -> String? {
        guard response.value(forHTTPHeaderField: "X-Personal-Agent-Dashboard") == "1",
              let instance = response.value(forHTTPHeaderField: "X-Personal-Agent-Instance"),
              instance.range(of: "^[a-f0-9]{32}$", options: .regularExpression) != nil else { return nil }
        return instance
    }

    private func dashboardDownload(_ url: URL) -> Bool {
        guard sameOrigin(url) else { return false }
        return url.path == "/api/learning/export" ||
            url.path.range(of: #"^/api/(tasks/[a-f0-9-]{36}/(file|brief)|projects/[a-f0-9-]{36}/export)$"#, options: .regularExpression) != nil
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction) async -> WKNavigationActionPolicy {
        guard let target = action.request.url, action.sourceFrame.isMainFrame else { return .cancel }
        if let worker, hasOwnerSession(worker), worker.endpoint.contains(target), action.request.httpMethod == "GET" {
            if document != nil, dashboardDownload(target), action.navigationType == .linkActivated || action.shouldPerformDownload { return .download }
            if target.path == "/" {
                if action.targetFrame == nil { webView.load(action.request); return .cancel }
                return action.targetFrame?.isMainFrame == true ? .allow : .cancel
            }
        }
        if document != nil, action.navigationType == .linkActivated, action.targetFrame?.isMainFrame != false,
           target.scheme == "https", let host = target.host, target.user == nil, target.password == nil {
            let alert = NSAlert()
            alert.messageText = "Open in your browser?"
            alert.informativeText = host
            alert.addButton(withTitle: "Open Link")
            alert.addButton(withTitle: "Cancel")
            alert.beginSheetModal(for: window) { response in
                if response == .alertFirstButtonReturn { NSWorkspace.shared.open(target) }
            }
        }
        return .cancel
    }

    func webView(_ webView: WKWebView, decidePolicyFor response: WKNavigationResponse) async -> WKNavigationResponsePolicy {
        guard response.isForMainFrame, navigation != nil, let worker, hasOwnerSession(worker),
              let url = response.response.url, worker.endpoint.contains(url),
              let http = response.response as? HTTPURLResponse, http.statusCode == 200,
              url.path == "/", instance(from: http) == worker.instance, response.canShowMIMEType else {
            if response.isForMainFrame { showOffline() }
            return .cancel
        }
        navigationWorker = worker
        return .allow
    }

    func webView(_ webView: WKWebView, respondTo challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        if let credential = worker?.endpoint.credential(for: challenge) { return (.useCredential, credential) }
        #if DESKTOP_FIXTURE
        if challenge.protectionSpace.authenticationMethod == NSURLAuthenticationMethodServerTrust { didRejectNavigationTrust?() }
        #endif
        showOffline()
        return (.cancelAuthenticationChallenge, nil)
    }

    func webView(_ webView: WKWebView, runOpenPanelWith parameters: WKOpenPanelParameters, initiatedByFrame frame: WKFrameInfo) async -> [URL]? {
        guard frame.isMainFrame, let url = frame.request.url, sameOrigin(url), url.path == "/" else { return nil }
        return await openFiles(allowsMultipleSelection: parameters.allowsMultipleSelection)
    }

    func openFiles(allowsMultipleSelection: Bool) async -> [URL]? {
        guard let document, activePanel == nil, await verifiedDocument(document), activePanel == nil else { return nil }
        #if DESKTOP_FIXTURE
        if let chooseOpenFiles {
            guard let files = await chooseOpenFiles(), await verifiedDocument(document) else { return nil }
            return files
        }
        #endif
        let panel = NSOpenPanel()
        panel.canChooseDirectories = false
        panel.canChooseFiles = true
        panel.allowsMultipleSelection = allowsMultipleSelection
        activePanel = panel
        let result = await panel.beginSheetModal(for: window)
        if activePanel === panel { activePanel = nil }
        guard result == .OK, await verifiedDocument(document) else { return nil }
        return panel.urls
    }

    func webView(_ webView: WKWebView, didStartProvisionalNavigation navigation: WKNavigation!) {
        revokeDocument()
        self.navigation = navigation
        navigationWorker = nil
        if navigationStarted == nil { showOpeningDashboard() }
        navigationStarted = .now
        navigationFinished = false
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        guard let navigation, self.navigation === navigation else { return }
        Task {
            #if DESKTOP_FIXTURE
            await beforeDashboardReadiness?()
            #endif
            guard self.navigation === navigation else { return }
            navigationFinished = true
            await revealDashboard(for: navigation)
        }
    }

    private func revealDashboard(for expected: WKNavigation) async {
        guard navigation === expected, navigationFinished, let candidate = navigationWorker,
              candidate == worker, hasOwnerSession(candidate), let url = webView.url,
              candidate.endpoint.contains(url), url.path == "/" else { return }
        let ready = try? await webView.evaluateJavaScript("""
            (() => {
              const layout = document.getElementById('dashboard-layout');
              const date = document.getElementById('today-date');
              if (document.readyState !== 'complete' || !layout || layout.hidden || layout.inert || !date?.dateTime) return false;
              const style = getComputedStyle(layout);
              const bounds = layout.getBoundingClientRect();
              return style.display !== 'none' && style.visibility === 'visible' && bounds.width > 0 && bounds.height > 0;
            })()
            """)
        guard ready as? Bool == true, navigation === expected, navigationWorker == candidate, worker == candidate,
              hasOwnerSession(candidate), configuredEndpoint() == candidate.endpoint, webView.url == url else { return }
        resetNavigation()
        generation &+= 1
        document = Document(worker: candidate, generation: generation)
        rememberPage()
        isConnected = true
        webView.setAccessibilityHidden(false)
        dashboardCover.isHidden = true
        status.stringValue = "Mac service connected"
        if wakeListener.isEnabled { pushWakeState(wakeListener.state) }
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
        if self.navigation === navigation { showOffline() }
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) {
        if self.navigation === navigation { showOffline() }
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { showOffline() }

    func webView(_ webView: WKWebView, navigationAction: WKNavigationAction, didBecome download: WKDownload) {
        if let document, let url = navigationAction.request.url, dashboardDownload(url) { downloads[ObjectIdentifier(download)] = document }
        download.delegate = self
    }

    func download(_ download: WKDownload, respondTo challenge: URLAuthenticationChallenge) async -> (URLSession.AuthChallengeDisposition, URLCredential?) {
        guard let authorization = downloads[ObjectIdentifier(download)], authorization == document, hasOwnerSession(authorization.worker),
              let credential = authorization.worker.endpoint.credential(for: challenge) else { return (.cancelAuthenticationChallenge, nil) }
        return (.useCredential, credential)
    }

    func download(_ download: WKDownload, willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest) async -> WKDownload.RedirectPolicy {
        return .cancel
    }

    func download(_ download: WKDownload, decideDestinationUsing response: URLResponse, suggestedFilename: String) async -> URL? {
        guard let authorization = downloads[ObjectIdentifier(download)], authorization == document, hasOwnerSession(authorization.worker),
              let url = response.url, dashboardDownload(url), let http = response as? HTTPURLResponse, http.statusCode == 200,
              instance(from: http) == authorization.worker.instance,
              http.value(forHTTPHeaderField: "Content-Disposition")?.lowercased().hasPrefix("attachment;") == true else { return nil }
        let validName = !suggestedFilename.isEmpty && !suggestedFilename.hasPrefix(".") && suggestedFilename.utf8.count <= 240 &&
            suggestedFilename.rangeOfCharacter(from: CharacterSet(charactersIn: "/\\:").union(.controlCharacters)) == nil
        let name = validName ? suggestedFilename : "personal-agent-download.txt"
        #if DESKTOP_FIXTURE
        if let downloadDestination { return downloadDestination(name) }
        #endif
        guard activePanel == nil else { return nil }
        let panel = NSSavePanel()
        panel.nameFieldStringValue = name
        panel.canCreateDirectories = true
        activePanel = panel
        let result = await panel.beginSheetModal(for: window)
        if activePanel === panel { activePanel = nil }
        guard result == .OK, await verifiedDocument(authorization) else { return nil }
        return panel.url
    }

    func downloadDidFinish(_ download: WKDownload) {
        if downloads.removeValue(forKey: ObjectIdentifier(download)) == document, isConnected { status.stringValue = "File saved" }
    }

    func download(_ download: WKDownload, didFailWithError error: any Error, resumeData: Data?) {
        if downloads.removeValue(forKey: ObjectIdentifier(download)) == document, isConnected { status.stringValue = "File could not be saved" }
    }
}
