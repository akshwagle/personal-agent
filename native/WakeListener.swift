import AppKit
import AVFoundation
import Speech

/// On-device "Hey Baby" listener. Audio buffers go straight to Apple's on-device recognizer and are never stored.
@MainActor
final class WakeListener {
    enum State: Equatable {
        case off
        case paused
        case listening
        case heard
        case working
        /// Still turned on, but the microphone or recognizer failed and a retry is scheduled.
        case retrying(String)
        case unavailable(String)

        /// The value passed to the dashboard's `window.personalAgentWake(state)`.
        var pageValue: String {
            switch self {
            case .listening: "listening"
            case .heard: "heard"
            case .working: "working"
            case .off, .paused, .retrying, .unavailable: "off"
            }
        }
    }

    private enum Phase {
        case waiting
        case capturing(wokeAt: ContinuousClock.Instant, changedAt: ContinuousClock.Instant, command: String, session: UInt)
        case cooling(since: ContinuousClock.Instant)
    }

    /// Thread-safe hand-off from the real-time audio tap to the current recognition request.
    private final class AudioSink: @unchecked Sendable {
        private let lock = NSLock()
        private var request: SFSpeechAudioBufferRecognitionRequest?

        func use(_ next: SFSpeechAudioBufferRecognitionRequest?) {
            lock.lock()
            request = next
            lock.unlock()
        }

        func append(_ buffer: AVAudioPCMBuffer) {
            lock.lock()
            let current = request
            lock.unlock()
            current?.append(buffer)
        }
    }

    var onCommand: (@MainActor (String, UUID) -> Void)?
    var onState: (@MainActor (State) -> Void)?
    /// Only the wake phrase was heard, followed by a pause. The background listener answers "Yes?".
    var onEmptyWake: (@MainActor () -> Void)?
    /// A capture ended without any words.
    var onNothing: (@MainActor () -> Void)?
    private var prompted = false
    private var muted = false
    private(set) var state: State = .off {
        didSet { if state != oldValue { onState?(state) } }
    }

    private static let wakePhrase = try! NSRegularExpression(
        pattern: #"\b(?:hey|hay|hi|hei)\s*[,.!]?\s*(?:baby|babe|bebi|beby|bebe)\b"#, options: [.caseInsensitive])
    private static let quietWindow: Duration = .milliseconds(1400)
    private static let commandLimit: Duration = .seconds(12)
    private static let emptyCommandGrace: Duration = .seconds(6)
    private static let sessionLifetime: Duration = .seconds(55)
    private static let coolingLimit: Duration = .seconds(20)

    private let clock = ContinuousClock()
    private let sink = AudioSink()
    private var engine: AVAudioEngine?
    private var recognizer: SFSpeechRecognizer?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var task: SFSpeechRecognitionTask?
    private var session: UInt = 0
    private var sessionStarted: ContinuousClock.Instant?
    private var phase: Phase = .waiting
    private var ticker: Timer?
    private var retry: Task<Void, Never>?
    private var backoff: Duration = .seconds(1)
    private var enabled = false
    private var suspended = false
    private var configurationObserver: NSObjectProtocol?

    var isEnabled: Bool { enabled }

    /// Turns listening on. Requests Microphone and Speech Recognition access the first time. Returns false when unavailable.
    @discardableResult
    func enable() async -> Bool {
        enabled = true
        guard await Self.authorize() else {
            enabled = false
            stopAudio()
            state = .unavailable("Allow Microphone and Speech Recognition for Personal Agent in System Settings › Privacy & Security.")
            return false
        }
        guard enabled else { return false }
        guard let recognizer = Self.onDeviceRecognizer() else {
            enabled = false
            stopAudio()
            state = .unavailable("On-device speech isn't available. Turn on Dictation for English in System Settings › Keyboard.")
            return false
        }
        self.recognizer = recognizer
        if !suspended { startAudio() } else { state = .paused }
        return enabled && !isUnavailable
    }

    func disable() {
        enabled = false
        stopAudio()
        state = .off
    }

    /// Releases the microphone while a modal panel or sheet is open, then resumes.
    func setSuspended(_ value: Bool) {
        guard suspended != value else { return }
        suspended = value
        guard enabled else { return }
        if value {
            stopAudio()
            state = .paused
        } else {
            startAudio()
        }
    }

    /// The dashboard finished handling a command; go back to listening.
    func commandHandled() {
        if enabled, !suspended, engine != nil, case .cooling = phase {
            phase = .waiting
            // A fresh session drops anything heard while the command ran, so it cannot fire late.
            beginSession()
        }
    }

    /// Takes the next words as the command, without the wake phrase: after "Yes?" or a question.
    func capture() {
        guard enabled, !suspended, engine != nil else { return }
        endSession()
        // The stale session number makes the next session's whole transcript the command.
        phase = .capturing(wokeAt: clock.now, changedAt: clock.now, command: "", session: session)
        prompted = true
        state = .heard
        beginSession()
    }

    /// Drops what the microphone hears while this Mac is speaking, so it never hears itself.
    func mute() {
        muted = true
        endSession()
    }

    func unmute() {
        guard muted else { return }
        muted = false
        if enabled, !suspended, engine != nil { beginSession() }
    }

    #if DESKTOP_FIXTURE
    /// Delivers a synthetic command through the same callback the microphone path uses.
    func fixtureDeliver(_ text: String, utteranceId: UUID) {
        onCommand?(text, utteranceId)
    }
    #endif

    private var isUnavailable: Bool {
        if case .unavailable = state { return true }
        return false
    }

    // MARK: Authorization and recognizer

    private static func authorize() async -> Bool {
        switch AVCaptureDevice.authorizationStatus(for: .audio) {
        case .authorized: break
        case .notDetermined: guard await AVCaptureDevice.requestAccess(for: .audio) else { return false }
        default: return false
        }
        switch SFSpeechRecognizer.authorizationStatus() {
        case .authorized: return true
        case .notDetermined: return await requestSpeech() == .authorized
        default: return false
        }
    }

    private nonisolated static func requestSpeech() async -> SFSpeechRecognizerAuthorizationStatus {
        await withCheckedContinuation { continuation in
            SFSpeechRecognizer.requestAuthorization { status in continuation.resume(returning: status) }
        }
    }

    private static func onDeviceRecognizer() -> SFSpeechRecognizer? {
        for locale in [Locale(identifier: "en-IN"), Locale.current, Locale(identifier: "en-US")] {
            if let candidate = SFSpeechRecognizer(locale: locale), candidate.supportsOnDeviceRecognition { return candidate }
        }
        return nil
    }

    // MARK: Audio engine

    private func startAudio() {
        guard enabled, !suspended, engine == nil, recognizer != nil else { return }
        let engine = AVAudioEngine()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            // Turn off fully so a later sheet ending cannot reopen the microphone while the toggle shows off.
            enabled = false
            state = .unavailable("No microphone input is available.")
            return
        }
        input.installTap(onBus: 0, bufferSize: 2048, format: format, block: Self.tap(into: sink))
        engine.prepare()
        do {
            try engine.start()
        } catch {
            input.removeTap(onBus: 0)
            state = .retrying("The microphone didn't start. Retrying…")
            scheduleRetry()
            return
        }
        self.engine = engine
        // Both callbacks are delivered on the main run loop.
        configurationObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { self?.restartAudio() }
        }
        ticker = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
        beginSession()
    }

    private nonisolated static func tap(into sink: AudioSink) -> AVAudioNodeTapBlock {
        { buffer, _ in sink.append(buffer) }
    }

    private func stopAudio() {
        retry?.cancel()
        retry = nil
        ticker?.invalidate()
        ticker = nil
        if let configurationObserver { NotificationCenter.default.removeObserver(configurationObserver) }
        configurationObserver = nil
        endSession()
        if let engine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
        }
        engine = nil
        phase = .waiting
    }

    private func restartAudio() {
        guard enabled, !suspended else { return }
        stopAudio()
        startAudio()
    }

    // MARK: Recognition sessions

    private func beginSession() {
        guard !muted else { return }
        guard enabled, !suspended, engine != nil, let recognizer, recognizer.isAvailable else {
            if enabled, !suspended {
                if case .waiting = phase { state = .retrying("Speech recognition isn't ready. Retrying…") }
                scheduleRetry()
            }
            return
        }
        endSession()
        let current = session
        let request = SFSpeechAudioBufferRecognitionRequest()
        request.requiresOnDeviceRecognition = true
        request.shouldReportPartialResults = true
        request.taskHint = .dictation
        request.addsPunctuation = false
        self.request = request
        sink.use(request)
        sessionStarted = clock.now
        task = recognizer.recognitionTask(with: request, resultHandler: Self.results(for: self, session: current))
        switch phase {
        case .cooling, .capturing: break
        case .waiting: state = .listening
        }
    }

    private nonisolated static func results(for owner: WakeListener, session: UInt) -> (SFSpeechRecognitionResult?, (any Error)?) -> Void {
        { [weak owner] result, error in
            guard let owner else { return }
            let text = result?.bestTranscription.formattedString
            let isFinal = result?.isFinal ?? false
            let failed = error != nil
            Task { @MainActor in owner.received(text: text, isFinal: isFinal, failed: failed, session: session) }
        }
    }

    /// Ends the current request. Bumping the counter makes late callbacks from it stale.
    private func endSession() {
        session &+= 1
        sink.use(nil)
        request?.endAudio()
        task?.cancel()
        request = nil
        task = nil
        sessionStarted = nil
    }

    private func received(text: String?, isFinal: Bool, failed: Bool, session current: UInt) {
        guard current == session, enabled, !suspended else { return }
        if let text, !text.isEmpty {
            backoff = .seconds(1)
            handle(transcript: text, session: current)
        }
        if failed {
            let pending = pendingCommand
            let lasted = sessionStarted.map { $0.duration(to: clock.now) } ?? .zero
            endSession()
            if let pending { deliver(pending) }
            if lasted >= .seconds(2) {
                // A session that ran for a while usually ended on silence; listen again at once so no gap opens.
                backoff = .seconds(1)
                beginSession()
            } else {
                if case .waiting = phase { state = .retrying("Speech recognition stopped. Retrying…") }
                scheduleRetry()
            }
        } else if isFinal {
            if let pending = pendingCommand { deliver(pending) }
            // Keep listening; a capture without a command yet continues in the next session.
            beginSession()
        }
    }

    private var pendingCommand: String? {
        if case .capturing(_, _, let command, _) = phase, !command.isEmpty { return command }
        return nil
    }

    private func handle(transcript: String, session current: UInt) {
        let trim = CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters)
        let now = clock.now
        switch phase {
        case .capturing(let wokeAt, let changedAt, let previous, let wakeSession) where wakeSession != current:
            // The wake phrase was heard in an earlier session; this whole transcript is the command.
            let command = transcript.trimmingCharacters(in: trim)
            phase = .capturing(wokeAt: wokeAt, changedAt: command == previous ? changedAt : now, command: command, session: wakeSession)
            return
        case .cooling:
            return
        default:
            break
        }
        let range = NSRange(transcript.startIndex..., in: transcript)
        guard let match = Self.wakePhrase.firstMatch(in: transcript, range: range),
              let end = Range(match.range, in: transcript)?.upperBound else { return }
        let command = transcript[end...].trimmingCharacters(in: trim)
        switch phase {
        case .waiting:
            phase = .capturing(wokeAt: now, changedAt: now, command: command, session: current)
            prompted = false
            state = .heard
            NSSound(named: "Tink")?.play()
        case .capturing(let wokeAt, let changedAt, let previous, let wakeSession):
            phase = .capturing(wokeAt: wokeAt, changedAt: command == previous ? changedAt : now, command: command, session: wakeSession)
        case .cooling:
            break
        }
    }

    private func tick() {
        guard enabled, !suspended, !muted, engine != nil else { return }
        let now = clock.now
        switch phase {
        case .capturing(let wokeAt, let changedAt, let command, _):
            let elapsed = wokeAt.duration(to: now)
            if command.isEmpty {
                if elapsed >= Self.quietWindow + Self.emptyCommandGrace {
                    phase = .waiting
                    state = .listening
                    beginSession()
                    onNothing?()
                } else if elapsed >= Self.quietWindow, !prompted, let onEmptyWake {
                    prompted = true
                    onEmptyWake()
                }
            } else if changedAt.duration(to: now) >= Self.quietWindow || elapsed >= Self.commandLimit {
                deliver(command)
                beginSession()
            }
        case .waiting:
            if let sessionStarted, sessionStarted.duration(to: now) >= Self.sessionLifetime { beginSession() }
        case .cooling(let since):
            // Recover if the dashboard never reports back.
            if since.duration(to: now) >= Self.coolingLimit {
                phase = .waiting
                beginSession()
            }
        }
    }

    /// Hands one command to the app. The caller starts a fresh session so the phrase does not match again.
    private func deliver(_ command: String) {
        phase = .cooling(since: clock.now)
        state = .working
        NSSound(named: "Pop")?.play()
        onCommand?(String(command.prefix(3000)), UUID())
    }

    private func scheduleRetry() {
        guard enabled, !suspended, retry == nil else { return }
        let delay = backoff
        backoff = min(backoff * 2, .seconds(30))
        retry = Task { @MainActor [weak self] in
            try? await Task.sleep(for: delay)
            guard !Task.isCancelled, let self else { return }
            self.retry = nil
            if self.engine == nil { self.startAudio() } else { self.beginSession() }
        }
    }
}
