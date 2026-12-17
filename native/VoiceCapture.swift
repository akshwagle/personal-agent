import AppKit
import AVFoundation
import Speech

@MainActor
private final class HoldSpeechButton: NSButton {
    var begin: (() -> Void)?
    var end: (() -> Void)?

    override func mouseDown(with event: NSEvent) {
        guard isEnabled else { return }
        begin?()
        super.mouseDown(with: event)
        end?()
    }
}

@MainActor
final class VoiceCapture: NSObject, NSWindowDelegate {
    private let engine = AVAudioEngine()
    private var recognizer: SFSpeechRecognizer?
    private var request: SFSpeechAudioBufferRecognitionRequest?
    private var recognition: SFSpeechRecognitionTask?
    private var deadline: Task<Void, Never>?
    private var window: NSWindow?
    private var recording = false
    private var generation = UUID()
    private let transcript = NSTextField(wrappingLabelWithString: "")
    private let status = NSTextField(wrappingLabelWithString: "")
    private let toggle = NSButton(title: "Start recording", target: nil, action: nil)
    private let copy = NSButton(title: "Copy transcript", target: nil, action: nil)
    private let hold = HoldSpeechButton(title: "Hold to speak", target: nil, action: nil)

    func show() {
        if window == nil { makeWindow() }
        updateControls()
        window?.makeKeyAndOrderFront(nil)
        NSApp.activate()
    }

    private func makeWindow() {
        let panel = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 460, height: 245), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        panel.title = "Personal Agent Push to Talk"
        panel.isReleasedWhenClosed = false
        panel.delegate = self

        let allow = NSButton(title: "Enable on-device speech…", target: self, action: #selector(enableSpeech))
        toggle.target = self
        toggle.action = #selector(toggleRecording)
        copy.target = self
        copy.action = #selector(copyTranscript)
        hold.begin = { [weak self] in self?.startRecording() }
        hold.end = { [weak self] in self?.stopRecording() }
        let actions = NSStackView(views: [hold, toggle, copy])
        actions.orientation = .horizontal
        let description = NSTextField(wrappingLabelWithString: "Speech stays on this Mac. Review the transcript and copy it into Chat when you choose.")
        transcript.setAccessibilityLabel("Transcript")
        transcript.isSelectable = true
        let stack = NSStackView(views: [description, status, allow, actions, transcript])
        stack.orientation = .vertical
        stack.alignment = .leading
        stack.spacing = 12
        stack.translatesAutoresizingMaskIntoConstraints = false
        panel.contentView?.addSubview(stack)
        if let content = panel.contentView {
            NSLayoutConstraint.activate([
                stack.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 20),
                stack.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -20),
                stack.topAnchor.constraint(equalTo: content.topAnchor, constant: 20),
                stack.bottomAnchor.constraint(lessThanOrEqualTo: content.bottomAnchor, constant: -20),
            ])
        }
        panel.center()
        window = panel
    }

    private var authorized: Bool {
        AVCaptureDevice.authorizationStatus(for: .audio) == .authorized && SFSpeechRecognizer.authorizationStatus() == .authorized
    }

    private func updateControls(_ message: String? = nil) {
        recognizer = recognizer ?? SFSpeechRecognizer(locale: Locale.current)
        let local = recognizer?.supportsOnDeviceRecognition == true && recognizer?.isAvailable == true
        hold.isEnabled = authorized && local
        toggle.isEnabled = authorized && local
        toggle.title = recording ? "Stop recording" : "Start recording"
        copy.isEnabled = !recording && !transcript.stringValue.isEmpty
        status.stringValue = message ?? (authorized ? local ? "Ready for on-device speech." : "On-device speech is unavailable for this locale." :
            "Allow Microphone and Speech Recognition in System Settings to use this feature.")
    }

    @objc private func enableSpeech() {
        AVCaptureDevice.requestAccess(for: .audio) { [weak self] granted in
            guard granted else {
                Task { @MainActor in self?.updateControls("Microphone permission is off. You can grant it in System Settings.") }
                return
            }
            SFSpeechRecognizer.requestAuthorization { _ in Task { @MainActor in self?.updateControls() } }
        }
    }

    @objc private func toggleRecording() {
        if recording { stopRecording() } else { startRecording() }
    }

    private func startRecording() {
        guard !recording, authorized, let recognizer, recognizer.supportsOnDeviceRecognition, recognizer.isAvailable else {
            updateControls()
            return
        }
        recognition?.cancel()
        let input = engine.inputNode
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else { updateControls("No microphone input is available."); return }
        let current = UUID()
        generation = current
        transcript.stringValue = ""
        let bufferRequest = SFSpeechAudioBufferRecognitionRequest()
        bufferRequest.requiresOnDeviceRecognition = true
        bufferRequest.shouldReportPartialResults = true
        request = bufferRequest
        input.installTap(onBus: 0, bufferSize: 1024, format: format) { buffer, _ in bufferRequest.append(buffer) }
        recording = true
        recognition = recognizer.recognitionTask(with: bufferRequest) { [weak self] result, error in
            let text = result?.bestTranscription.formattedString
            let hadError = error != nil
            let finished = result?.isFinal == true || hadError
            Task { @MainActor in
                guard let self, self.generation == current else { return }
                if let text { self.transcript.stringValue = String(text.prefix(3000)) }
                if finished { self.stopRecording(message: hadError ? "Local speech recognition ended." : "Recording finished.") }
                else if !self.recording { self.updateControls("Review the transcript before using it.") }
            }
        }
        do {
            engine.prepare()
            try engine.start()
        } catch {
            stopRecording(message: "The microphone could not start.")
            return
        }
        updateControls("Recording on this Mac…")
        deadline = Task { [weak self] in
            do { try await Task.sleep(for: .seconds(20)) } catch { return }
            self?.stopRecording(message: "Recording stopped at the 20-second limit.")
        }
    }

    private func stopRecording(message: String = "Review the transcript before using it.") {
        if recording {
            engine.stop()
            engine.inputNode.removeTap(onBus: 0)
            request?.endAudio()
            request = nil
            recording = false
        }
        deadline?.cancel()
        deadline = nil
        updateControls(message)
    }

    @objc private func copyTranscript() {
        guard !recording, !transcript.stringValue.isEmpty else { return }
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(transcript.stringValue, forType: .string)
        updateControls("Transcript copied. Paste it into Chat when you are ready.")
    }

    func windowWillClose(_ notification: Notification) {
        stopRecording()
        recognition?.cancel()
        recognition = nil
        generation = UUID()
        transcript.stringValue = ""
    }
}
