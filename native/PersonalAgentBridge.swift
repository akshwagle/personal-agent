import AppKit
import ApplicationServices
import AVFoundation
import CoreGraphics
import Darwin
import Foundation
import Speech

func emitNativeResult(_ value: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: value, options: [.sortedKeys]) else {
        exit(EXIT_FAILURE)
    }
    FileHandle.standardOutput.write(data + Data([0x0a]))
}

func failNativeAction(_ message: String) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(EXIT_FAILURE)
}

private func microphoneStatus() -> String {
    switch AVCaptureDevice.authorizationStatus(for: .audio) {
    case .authorized: return "granted"
    case .denied: return "denied"
    case .notDetermined: return "not-determined"
    case .restricted: return "restricted"
    @unknown default: return "unknown"
    }
}

private func speechRecognitionStatus() -> String {
    switch SFSpeechRecognizer.authorizationStatus() {
    case .authorized: return "granted"
    case .denied: return "denied"
    case .notDetermined: return "not-determined"
    case .restricted: return "restricted"
    @unknown default: return "unknown"
    }
}

private func displayAvailable() -> Bool {
    var count: UInt32 = 0
    return CGGetActiveDisplayList(0, nil, &count) == .success && count > 0
}

@MainActor
private func verifyDemoPasteboard() {
    let pasteboard = NSPasteboard.withUniqueName()
    let fixture = "Personal Agent native bridge fixture"
    pasteboard.clearContents()
    let verified = pasteboard.setString(fixture, forType: .string) && pasteboard.string(forType: .string) == fixture
    pasteboard.releaseGlobally()
    guard verified else { failNativeAction("AppKit could not verify the private pasteboard fixture.") }
    emitNativeResult(["action": "verify-demo-pasteboard", "verified": true, "scope": "private-pasteboard"])
}

@MainActor
private final class Demo: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private let title = "Personal Agent Demo"
    private var window: NSWindow?
    private var verified = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        guard NSScreen.main != nil else { failNativeAction("No macOS display is available.") }
        let demo = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: 420, height: 160),
            styleMask: [.titled, .closable],
            backing: .buffered,
            defer: false
        )
        demo.title = title
        demo.isReleasedWhenClosed = false
        demo.delegate = self
        let label = NSTextField(wrappingLabelWithString: "Personal Agent opened this demo window. It closes automatically.")
        label.alignment = .center
        label.translatesAutoresizingMaskIntoConstraints = false
        demo.contentView?.addSubview(label)
        if let content = demo.contentView {
            NSLayoutConstraint.activate([
                label.leadingAnchor.constraint(equalTo: content.leadingAnchor, constant: 24),
                label.trailingAnchor.constraint(equalTo: content.trailingAnchor, constant: -24),
                label.centerYAnchor.constraint(equalTo: content.centerYAnchor),
            ])
        }
        window = demo
        demo.center()
        demo.makeKeyAndOrderFront(nil)
        NSApp.activate()
        DispatchQueue.main.async { self.verify() }
    }

    private func verify() {
        guard let window, window.isVisible, window.windowNumber > 0, window.title == title else {
            failNativeAction("AppKit could not verify the demo window.")
        }
        verified = true
        emitNativeResult(["action": "open-demo-window", "verified": true, "windowNumber": window.windowNumber, "title": title])
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) { self.window?.close() }
    }

    func windowWillClose(_ notification: Notification) {
        guard verified else { failNativeAction("The demo window closed before verification.") }
        NSApp.terminate(nil)
    }
}

@main
private enum PersonalAgentBridge {
    @MainActor
    private static func run(makeDelegate: () -> NSApplicationDelegate) {
        guard displayAvailable() else { failNativeAction("No macOS display is available to the bridge.") }
        let application = NSApplication.shared
        guard application.setActivationPolicy(.accessory) else { failNativeAction("Could not start the macOS accessory session.") }
        let delegate = makeDelegate()
        application.delegate = delegate
        withExtendedLifetime(delegate) { application.run() }
    }

    @MainActor
    static func main() {
        switch Array(CommandLine.arguments.dropFirst()) {
        case ["status"]:
            emitNativeResult([
                "schema": "personal-agent.native-status/v1",
                "platform": "macos",
                "capabilities": [
                    "openDemoWindow": true,
                    "verifyDemoPasteboard": true,
                    "menuBar": true,
                    "displayAvailable": displayAvailable(),
                ],
                "permissions": [
                    "accessibility": AXIsProcessTrusted() ? "granted" : "unavailable",
                    "screenRecording": CGPreflightScreenCaptureAccess() ? "granted" : "unavailable",
                    "microphone": microphoneStatus(),
                    "speechRecognition": speechRecognitionStatus(),
                ],
            ])
        case ["open-demo-window"]:
            run { Demo() }
        case ["verify-demo-pasteboard"]:
            verifyDemoPasteboard()
        case ["menu-bar"]:
            run { MenuBar(port: 4100) }
        case ["menu-bar-check"]:
            run { MenuBar(port: 4100, check: true) }
        case let arguments where arguments.count == 2 && arguments[0] == "menu-bar":
            guard let port = UInt16(arguments[1]), port >= 1024, String(port) == arguments[1] else {
                failNativeAction("Use a local dashboard port between 1024 and 65535.")
            }
            run { MenuBar(port: port) }
        default:
            failNativeAction("Use status, open-demo-window, verify-demo-pasteboard, or menu-bar [port].")
        }
    }
}
