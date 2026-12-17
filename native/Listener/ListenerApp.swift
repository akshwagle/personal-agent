// "Hey Baby" with the desktop app closed. No window and no Dock icon: it listens on-device, hands what it heard to the
// worker's voice routes (src/voice-route.js), speaks, and asks by notification. The rules are in VoiceFlow.swift.
import AppKit
import AVFoundation
import UserNotifications

@main
struct ListenerApp {
    @MainActor static func main() {
        let args = CommandLine.arguments
        guard let index = args.firstIndex(of: "--port"), args.indices.contains(index + 1),
              let port = UInt16(args[index + 1]), port >= 1024 else {
            FileHandle.standardError.write(Data("Use PersonalAgentListener --port <dashboard port>.\n".utf8))
            exit(64)
        }
        var headless = false
        #if LISTENER_DEBUG
        headless = args.contains("--headless")
        #endif
        let app = NSApplication.shared
        let listener = Listener(port: port, headless: headless)
        app.setActivationPolicy(.accessory)
        app.delegate = listener
        withExtendedLifetime(listener) { app.run() }
    }
}

private struct Offline: Error {}

/// The worker's voice routes on loopback, with the listener's own token. Nothing here is logged.
@MainActor
private final class Worker {
    private let port: UInt16
    private var token: String?
    private let session: URLSession

    init(port: UInt16) {
        self.port = port
        let configuration = URLSessionConfiguration.ephemeral
        configuration.connectionProxyDictionary = [:]
        configuration.timeoutIntervalForRequest = 40
        session = URLSession(configuration: configuration)
    }

    private static func readToken() -> String? {
        #if LISTENER_DEBUG
        if let value = ProcessInfo.processInfo.environment["PA_LISTENER_TOKEN"] { return value }
        #endif
        let process = Process()
        let output = Pipe()
        process.executableURL = URL(fileURLWithPath: "/usr/bin/security")
        process.arguments = ["find-generic-password", "-a", "voice-listener", "-s", "personal-agent", "-w"]
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        guard (try? process.run()) != nil else { return nil }
        let data = output.fileHandleForReading.readDataToEndOfFile()
        process.waitUntilExit()
        guard process.terminationStatus == 0 else { return nil }
        return String(data: data, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    /// Throws `Offline` when the worker cannot be reached or its answer is lost.
    func call(_ path: String, _ body: [String: Any]? = nil) async throws -> (Int, [String: Any]) {
        if token == nil { token = Self.readToken() }
        var request = URLRequest(url: URL(string: "http://127.0.0.1:\(port)\(path)")!)
        // A hung worker must not hold the microphone on while a status poll waits.
        if path == "/api/voice/status" { request.timeoutInterval = 10 }
        request.setValue("Bearer " + (token ?? ""), forHTTPHeaderField: "Authorization")
        if let body {
            request.httpMethod = "POST"
            request.setValue("application/json", forHTTPHeaderField: "Content-Type")
            request.httpBody = try JSONSerialization.data(withJSONObject: body)
        }
        guard let (data, response) = try? await session.data(for: request), let status = (response as? HTTPURLResponse)?.statusCode,
              status < 500 else { throw Offline() }
        if status == 401 { token = nil } // Reinstalling makes a new token.
        return (status, (try? JSONSerialization.jsonObject(with: data) as? [String: Any]) ?? [:])
    }
}

private final class Job {
    let id = UUID().uuidString.lowercased()
    let heardAt = Int(Date().timeIntervalSince1970 * 1000)
    let text: String
    var state: VoiceState
    var detail = ""
    var digest = ""
    var cancelled = false

    init(_ text: String) {
        self.text = text
        state = .sending(text)
    }
}

@MainActor
final class Listener: NSObject, NSApplicationDelegate, @preconcurrency UNUserNotificationCenterDelegate, AVSpeechSynthesizerDelegate {
    private let wake = WakeListener()
    private let worker: Worker
    private let headless: Bool
    private let voice = AVSpeechSynthesizer()
    private var afterSpeech: [ObjectIdentifier: () -> Void] = [:]
    private var speaking = 0
    private var front: VoiceState = .idle
    private var jobs: [String: Job] = [:]
    private var answering: Job?
    private var policy = ListenPolicy()

    init(port: UInt16, headless: Bool) {
        worker = Worker(port: port)
        self.headless = headless
        super.init()
    }

    private static var now: Int { Int(Date().timeIntervalSince1970 * 1000) }

    private var locked: Bool {
        // `headless` exists only in debug builds, where a typed utterance is checked on a Mac nobody is using.
        !headless && (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool ?? false
    }

    /// State names only, never what was said.
    private func log(_ line: String) {
        FileHandle.standardError.write(Data("PA-LISTENER \(line)\n".utf8))
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        voice.delegate = self
        wake.onCommand = { [weak self] text, _ in self?.command(text) }
        wake.onEmptyWake = { [weak self] in self?.emptyWake() }
        wake.onNothing = { [weak self] in
            self?.answering = nil
            self?.apply(front: .nothingHeard)
        }
        wake.onState = { [weak self] state in
            if case .unavailable(let reason) = state { self?.log(reason) }
        }
        if !headless { prepareNotifications() }
        NotificationCenter.default.addObserver(forName: .NSProcessInfoPowerStateDidChange, object: nil, queue: .main) { [weak self] _ in
            MainActor.assumeIsolated { _ = Task { await self?.refresh() } }
        }
        Task {
            while true {
                await refresh()
                try? await Task.sleep(for: .seconds(15))
            }
        }
        #if LISTENER_DEBUG
        watchDebugUtterance()
        #endif
    }

    /// Listens only when the Settings switch and the Mac's battery policy allow it, and never in Low Power Mode.
    private func refresh() async {
        let answer = try? await worker.call("/api/voice/status")
        policy.polled(answer.map { status, body in status == 200 && body["listen"] as? Bool == true })
        let listen = policy.allowed && !ProcessInfo.processInfo.isLowPowerModeEnabled
        if headless { return }
        if listen, !wake.isEnabled { await wake.enable() }
        if !listen, wake.isEnabled {
            wake.disable()
            // A yes/no or a "Yes?" that was waiting for words is over.
            answering = nil
            if front == .listening { front = .idle }
        }
    }

    // MARK: From the wake word to the end of the cancel window

    private func emptyWake() {
        guard answering == nil, !locked else { return }
        let (next, effects) = VoiceFlow.next(front, .wake)
        front = next
        for case .speak(let line) in effects {
            say(line) { [weak self] in
                if self?.front == .listening { self?.wake.capture() }
            }
        }
    }

    private func command(_ text: String) {
        if let job = answering {
            answering = nil
            wake.commandHandled()
            if !locked { apply(job, .said(text, now: Self.now)) }
            return
        }
        // Hands-free only while the screen is unlocked, as on the phone.
        guard !locked else {
            log("Locked")
            return wake.commandHandled()
        }
        if front == .idle { front = .listening }
        let (next, effects) = VoiceFlow.next(front, .heard(text, now: Self.now))
        front = next
        guard effects.contains(.showHeard(text)), case .confirming(_, let until) = next else { return wake.commandHandled() }
        notify("heard", "Heard: “\(text.prefix(80))”", "Sending in 4 seconds.", [.cancel])
        Task {
            try? await Task.sleep(for: .milliseconds(VoiceFlow.cancelWindowMs))
            // A cancelled or newer command has its own timer.
            guard front == next else { return }
            let (sent, more) = VoiceFlow.next(front, .tick(now: until))
            front = sent
            for case .send(let words) in more { submit(words) }
        }
    }

    private func apply(front event: VoiceEvent) {
        front = VoiceFlow.next(front, event).0
    }

    private func submit(_ text: String) {
        dismiss("heard")
        front = .idle
        wake.commandHandled()
        let job = Job(text)
        jobs[job.id] = job
        log("Sending")
        Task { await process(job) }
    }

    // MARK: Talking to the worker

    /// Tries until the worker answers. Every request names the same utterance, which runs at most once.
    private func send(_ job: Job, _ path: String, _ body: [String: Any]?) async -> (Int, [String: Any])? {
        for attempt in 0..<360 {
            if job.cancelled { return nil }
            if let answer = try? await worker.call(path, body) { return answer }
            if attempt == 0, case .sending = job.state { apply(job, .offline) }
            try? await Task.sleep(for: .seconds(10))
        }
        return nil
    }

    private func process(_ job: Job) async {
        guard let (status, result) = await send(job, "/api/voice/command",
            ["utteranceId": job.id, "text": job.text, "heardAt": job.heardAt, "device": "mac"]) else { return end(job) }
        // After the offline line, "On it." is not said again.
        let waited = job.state == .idle
        job.state = .sending(job.text)
        if status != 200 { return fail(job, result["error"] as? String) }
        if result["duplicateOf"] != nil {
            notify(job.id, "Already handled", "Your phone took this one.", [])
            log("Duplicate")
            return end(job)
        }
        guard var (code, view) = await send(job, "/api/voice/preview", ["utteranceId": job.id]) else { return end(job) }
        // A restarted worker has forgotten the command. The same utterance is sent again and gets the same answer.
        if code == 409 {
            guard await send(job, "/api/voice/command",
                      ["utteranceId": job.id, "text": job.text, "heardAt": job.heardAt, "device": "mac"]) != nil,
                  let again = await send(job, "/api/voice/preview", ["utteranceId": job.id]) else { return end(job) }
            (code, view) = again
        }
        // A worker that dropped in between left the job idle; it is still being sent.
        let delayed = waited || job.state == .idle
        job.state = .sending(job.text)
        if code != 200 { return fail(job, view["error"] as? String) }
        if let task = view["taskId"] as? String { return await follow(job, task) }
        guard let kind = (view["kind"] as? String).flatMap(ActionKind.init), let title = view["title"] as? String else {
            return fail(job, nil)
        }
        job.detail = view["text"] as? String ?? ""
        job.digest = view["digest"] as? String ?? ""
        if !delayed { apply(job, .accepted) }
        // A safe command the owner said is its own approval; the worker still checks the pinned digest.
        if kind == .localSafe, view["auto"] as? Bool == true { return await approve(job) }
        apply(job, .needsOk(taskId: job.id, summary: title, kind: kind, now: Self.now))
    }

    private func approve(_ job: Job) async {
        job.state = .running(job.id)
        dismiss(job.id)
        guard let (status, receipt) = await send(job, "/api/voice/approve", ["utteranceId": job.id, "digest": job.digest]) else { return end(job) }
        guard status == 200, let task = receipt["taskId"] as? String else { return fail(job, receipt["error"] as? String) }
        await follow(job, task)
    }

    private func follow(_ job: Job, _ taskId: String) async {
        job.state = .running(taskId)
        log("Running")
        for _ in 0..<450 {
            guard let (status, task) = await send(job, "/api/voice/tasks/" + taskId, nil) else { return end(job) }
            if status != 200 { return fail(job, task["error"] as? String) }
            switch task["state"] as? String {
            case "completed":
                apply(job, .finished(taskId: taskId, line: task["text"] as? String))
                return end(job)
            case "failed", "cancelled": return fail(job, "Open Personal Agent for the details.")
            case "blocked":
                if task["needsOk"] as? Bool == true {
                    say(VoiceFlow.approvalLine)
                    notify(job.id, "Your decision is needed", String(job.text.prefix(120)), [.review])
                    return
                }
                return fail(job, "Open Personal Agent for the details.")
            default: try? await Task.sleep(for: .seconds(2))
            }
        }
        notify(job.id, "Still working", "Open Personal Agent to follow it.", [])
        end(job)
    }

    private func fail(_ job: Job, _ reason: String?) {
        apply(job, .problem(reason.map { String($0.prefix(200)) } ?? "Your Mac did not accept this command."))
        end(job)
    }

    private func end(_ job: Job) {
        jobs[job.id] = nil
    }

    // MARK: Effects

    private func apply(_ job: Job, _ event: VoiceEvent) {
        let (next, effects) = VoiceFlow.next(job.state, event)
        if next != job.state { log(String(describing: next).prefix { $0 != "(" }.description) }
        job.state = next
        for effect in effects {
            switch effect {
            case .speak(let line):
                // A result can hold private text, so a locked Mac only says that it is done.
                var spoken = line
                if case .done = next, locked { spoken = VoiceFlow.doneLine }
                say(spoken, then: effects.contains(.startCapture) ? { [weak self] in self?.ask(job) } : nil)
            case .notify(let title, let actions):
                var body = String(job.text.prefix(120))
                if case .needsApproval = next { body = job.detail }
                if case .failed = next { body = VoiceFlow.failureLine }
                notify(job.id, title, body, actions, digest: job.digest)
            case .approve:
                Task { await approve(job) }
            case .openReview:
                Task { await review(job) }
            case .drop:
                dismiss(job.id)
                end(job)
            default:
                break
            }
        }
    }

    private func ask(_ job: Job) {
        guard !locked, case .needsApproval = job.state, wake.isEnabled else { return }
        answering = job
        wake.capture()
    }

    /// Opens the desktop app on the command's card, which never runs by itself, or on the task it already has.
    private func review(_ job: Job) async {
        dismiss(job.id)
        guard let (status, _) = try? await worker.call("/api/voice/review", ["utteranceId": job.id]), status == 200 else {
            // A task that already exists must not be said again.
            var advice = "Open Personal Agent and say it again."
            if case .running = job.state { advice = "Open Personal Agent to decide on this task." }
            notify(job.id, VoiceFlow.failureLine, advice, [])
            return end(job)
        }
        if !headless, let app = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "local.personal-agent.desktop") {
            _ = try? await NSWorkspace.shared.openApplication(at: app, configuration: NSWorkspace.OpenConfiguration())
        }
        end(job)
    }

    private func say(_ line: String, then: (() -> Void)? = nil) {
        if headless {
            log("say: " + line)
            then?()
            return
        }
        let utterance = AVSpeechUtterance(string: line)
        if let then { afterSpeech[ObjectIdentifier(utterance)] = then }
        speaking += 1
        wake.mute()
        voice.speak(utterance)
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) {
        finished(ObjectIdentifier(utterance))
    }

    nonisolated func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) {
        finished(ObjectIdentifier(utterance))
    }

    private nonisolated func finished(_ id: ObjectIdentifier) {
        Task { @MainActor in
            speaking = max(0, speaking - 1)
            if speaking == 0 { wake.unmute() }
            afterSpeech.removeValue(forKey: id)?()
        }
    }

    // MARK: Notifications

    private func prepareNotifications() {
        let center = UNUserNotificationCenter.current()
        center.delegate = self
        let approve = UNNotificationAction(identifier: "approve", title: "Approve", options: [.authenticationRequired])
        let review = UNNotificationAction(identifier: "review", title: "Review", options: [.foreground])
        let cancel = UNNotificationAction(identifier: "cancel", title: "Cancel", options: [])
        center.setNotificationCategories([
            UNNotificationCategory(identifier: "approve,review", actions: [approve, review], intentIdentifiers: []),
            UNNotificationCategory(identifier: "review", actions: [review], intentIdentifiers: []),
            UNNotificationCategory(identifier: "cancel", actions: [cancel], intentIdentifiers: []),
        ])
        center.requestAuthorization(options: [.alert]) { _, _ in }
    }

    private func notify(_ id: String, _ title: String, _ body: String, _ actions: [VoiceAction], digest: String = "") {
        if headless { return log("notice: \(actions.map(\.rawValue).joined(separator: ","))") }
        let content = UNMutableNotificationContent()
        content.title = title
        content.body = body
        content.categoryIdentifier = actions.map(\.rawValue).joined(separator: ",")
        content.userInfo = ["id": id, "digest": digest]
        UNUserNotificationCenter.current().add(UNNotificationRequest(identifier: id, content: content, trigger: nil))
    }

    private func dismiss(_ id: String) {
        if headless { return }
        UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [id])
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async
        -> UNNotificationPresentationOptions { [.banner, .list] }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        let content = response.notification.request.content
        let id = content.userInfo["id"] as? String ?? ""
        if id == "heard" {
            if response.actionIdentifier == "cancel" {
                apply(front: .cancel)
                wake.commandHandled()
            }
            return
        }
        guard let job = jobs[id] else { return }
        switch response.actionIdentifier {
        case "approve":
            // Only the exact review that was shown can be approved.
            if content.userInfo["digest"] as? String == job.digest { apply(job, .approve(taskId: id, unlocked: !locked)) }
        case "review", UNNotificationDefaultActionIdentifier:
            if case .needsApproval = job.state { apply(job, .review(taskId: id)) } else if content.categoryIdentifier == "review" { await review(job) }
        case "cancel":
            // Cancel on a command still waiting for the worker.
            job.cancelled = true
            end(job)
        default:
            break
        }
    }

    #if LISTENER_DEBUG
    /// Debug builds only: `defaults write local.personalagent.listener DebugUtterance "…"` stands in for the microphone.
    private func watchDebugUtterance() {
        let defaults = UserDefaults(suiteName: "local.personalagent.listener")
        Task {
            var taken: String?
            while true {
                let text = defaults?.string(forKey: "DebugUtterance")
                if let text, text != taken {
                    defaults?.removeObject(forKey: "DebugUtterance")
                    command(text)
                }
                taken = text
                try? await Task.sleep(for: .seconds(1))
            }
        }
    }
    #endif
}
