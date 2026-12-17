import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation

private let hotkeySignature: OSType = 0x50414754
private let desktopBundleID = "local.personal-agent.desktop"
private let defaultDashboardPort: UInt16 = 4100

@MainActor
final class MenuBar: NSObject, NSApplicationDelegate {
    private let port: UInt16
    private let dashboard: URL
    private let check: Bool
    private var statusItem: NSStatusItem?
    private var eventHandler: EventHandlerRef?
    private var hotkey: EventHotKeyRef?
    private let selection = ScreenSelection()
    private let voice = VoiceCapture()

    init(port: UInt16, check: Bool = false) {
        self.port = port
        dashboard = URL(string: "http://127.0.0.1:\(port)/")!
        self.check = check
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        item.button?.title = "Personal Agent"
        item.button?.setAccessibilityLabel("Personal Agent")
        let hotkeyAvailable = registerHotkey()
        let menu = NSMenu()
        menu.addItem(action(hotkeyAvailable ? "Open Dashboard (⌃⌥P)" : "Open Dashboard", #selector(openDashboard)))
        if !hotkeyAvailable {
            let unavailable = NSMenuItem(title: "⌃⌥P is unavailable", action: nil, keyEquivalent: "")
            unavailable.isEnabled = false
            menu.addItem(unavailable)
        }
        menu.addItem(.separator())
        menu.addItem(action("Choose Window…", #selector(chooseWindow)))
        menu.addItem(action("Select Screen Region…", #selector(selectRegion)))
        menu.addItem(action("Screen Recording Access…", #selector(requestScreenRecording)))
        menu.addItem(action("Accessibility Access…", #selector(requestAccessibility)))
        menu.addItem(action("Push to Talk…", #selector(pushToTalk)))
        menu.addItem(.separator())
        menu.addItem(action("Quit Personal Agent Bridge", #selector(quit), key: "q"))
        item.menu = menu
        statusItem = item
        if check {
            let menuVisible = item.button?.window?.isVisible == true && item.menu?.items.first?.action == #selector(openDashboard)
            emitNativeResult(["action": "menu-bar-check", "hotkeyRegistered": hotkeyAvailable, "menuVisible": menuVisible])
            DispatchQueue.main.async { NSApp.terminate(nil) }
        }
    }

    func applicationWillTerminate(_ notification: Notification) {
        if let hotkey { UnregisterEventHotKey(hotkey) }
        if let eventHandler { RemoveEventHandler(eventHandler) }
        if let statusItem { NSStatusBar.system.removeStatusItem(statusItem) }
    }

    @objc fileprivate func openDashboard() {
        let workspace = NSWorkspace.shared
        guard port == defaultDashboardPort, installedPortMatches(), let app = desktopApplication(in: workspace) else {
            _ = workspace.open(dashboard)
            return
        }
        let configuration = NSWorkspace.OpenConfiguration()
        configuration.arguments = ["--port", String(port)]
        configuration.activates = true
        configuration.allowsRunningApplicationSubstitution = false
        let fallback = dashboard
        workspace.openApplication(at: app, configuration: configuration) { application, error in
            if application == nil || error != nil {
                DispatchQueue.main.async { _ = NSWorkspace.shared.open(fallback) }
            }
        }
    }

    private func installedPortMatches() -> Bool {
        let home = FileManager.default.homeDirectoryForCurrentUser
        let plist = home.appendingPathComponent("Library/LaunchAgents/local.personal-agent.worker.plist")
        let descriptor = open(plist.path, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)
        guard descriptor >= 0 else { return errno == ENOENT }
        let file = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        var info = stat()
        guard fstat(descriptor, &info) == 0, (info.st_mode & S_IFMT) == S_IFREG, info.st_uid == getuid(),
              info.st_mode & 0o022 == 0, info.st_size > 0, info.st_size <= 65_536,
              let bytes = try? file.read(upToCount: 65_537), bytes.count <= 65_536,
              let service = try? PropertyListSerialization.propertyList(from: bytes, format: nil) as? [String: Any],
              service["Label"] as? String == "local.personal-agent.worker",
              let variables = service["EnvironmentVariables"] as? [String: String],
              let installedPort = variables["AGENT_PORT"].flatMap(UInt16.init) else { return false }
        return port == installedPort
    }

    private func desktopApplication(in workspace: NSWorkspace) -> URL? {
        let known = [FileManager.default.homeDirectoryForCurrentUser.appendingPathComponent("Applications/Personal Agent.app"),
                     URL(fileURLWithPath: "/Applications/Personal Agent.app", isDirectory: true)]
        func isDesktopApp(_ url: URL) -> Bool {
            guard url.isFileURL, url.pathExtension == "app", let bundle = Bundle(url: url), bundle.bundleIdentifier == desktopBundleID,
                  let executable = bundle.executableURL else { return false }
            return FileManager.default.isExecutableFile(atPath: executable.path)
        }
        if let installed = known.first(where: isDesktopApp) { return installed }
        return workspace.urlForApplication(withBundleIdentifier: desktopBundleID).flatMap { isDesktopApp($0) ? $0 : nil }
    }

    @objc private func quit() {
        NSApp.terminate(nil)
    }

    @objc private func chooseWindow() { selection.beginWindowSelection() }
    @objc private func selectRegion() { selection.beginRegionSelection() }
    @objc private func pushToTalk() { voice.show() }

    @objc private func requestScreenRecording() {
        if CGPreflightScreenCaptureAccess() || CGRequestScreenCaptureAccess() {
            nativeNotice("Screen Recording is available", "Choose a window or region from the Personal Agent menu.")
        } else {
            nativeNotice("Screen Recording is off", "You can enable it in System Settings under Privacy & Security.")
        }
    }

    @objc private func requestAccessibility() {
        let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
        if AXIsProcessTrustedWithOptions(options) {
            nativeNotice("Accessibility is available", "You can revoke this access in System Settings under Privacy & Security.")
        } else {
            nativeNotice("Accessibility is off", "You can enable it in System Settings under Privacy & Security.")
        }
    }

    private func action(_ title: String, _ selector: Selector, key: String = "") -> NSMenuItem {
        let item = NSMenuItem(title: title, action: selector, keyEquivalent: key)
        item.target = self
        return item
    }

    private func registerHotkey() -> Bool {
        var trigger = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
        let installed = InstallEventHandler(GetApplicationEventTarget(), { _, event, context in
            guard let event, let context else { return OSStatus(eventNotHandledErr) }
            var pressed = EventHotKeyID()
            let read = GetEventParameter(event, OSType(kEventParamDirectObject), OSType(typeEventHotKeyID), nil,
                                         MemoryLayout<EventHotKeyID>.size, nil, &pressed)
            guard read == noErr, pressed.signature == hotkeySignature, pressed.id == 1 else {
                return OSStatus(eventNotHandledErr)
            }
            let bridge = Unmanaged<MenuBar>.fromOpaque(context).takeUnretainedValue()
            DispatchQueue.main.async { bridge.openDashboard() }
            return noErr
        }, 1, &trigger, Unmanaged.passUnretained(self).toOpaque(), &eventHandler)
        guard installed == noErr else { return false }
        return RegisterEventHotKey(UInt32(kVK_ANSI_P), UInt32(controlKey | optionKey), EventHotKeyID(signature: hotkeySignature, id: 1),
                                   GetApplicationEventTarget(), 0, &hotkey) == noErr
    }
}
