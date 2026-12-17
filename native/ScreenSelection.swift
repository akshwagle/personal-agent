import AppKit
import CoreGraphics
import ScreenCaptureKit
import UniformTypeIdentifiers

@MainActor
func nativeNotice(_ title: String, _ detail: String) {
    NSApp.activate()
    let alert = NSAlert()
    alert.messageText = title
    alert.informativeText = detail
    alert.runModal()
}

@MainActor
final class ScreenSelection: NSObject, SCContentSharingPickerObserver {
    private let picker = SCContentSharingPicker.shared
    private var windowPickerActive = false
    private var overlay: NSWindow?
    private var capturing = false

    func beginWindowSelection() {
        guard canStartSelection() else { return }
        var configuration = SCContentSharingPickerConfiguration()
        configuration.allowedPickerModes = [.singleWindow]
        configuration.allowsChangingSelectedContent = false
        if let id = Bundle.main.bundleIdentifier { configuration.excludedBundleIDs = [id] }
        picker.defaultConfiguration = configuration
        windowPickerActive = true
        picker.add(self)
        picker.isActive = true
        picker.present()
    }

    func beginRegionSelection() {
        guard canStartSelection() else { return }
        let pointer = NSEvent.mouseLocation
        guard let display = NSScreen.screens.first(where: { $0.frame.contains(pointer) }),
              let number = display.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber else {
            nativeNotice("No screen selected", "Move the pointer to the display you want to use and try again.")
            return
        }
        let displayID = number.uint32Value
        let geometry = CGDisplayBounds(displayID)
        guard geometry.size == display.frame.size else {
            nativeNotice("Screen geometry is unavailable", "Choose a window or try another display.")
            return
        }
        let selection = RegionOverlay(frame: CGRect(origin: .zero, size: display.frame.size)) { [weak self] gesture in
            self?.finishRegionSelection(gesture, displayID: displayID, originalGeometry: geometry)
        }
        let window = SelectionWindow(contentRect: display.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.isOpaque = false
        window.backgroundColor = .clear
        window.level = .statusBar
        window.contentView = selection
        window.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        overlay = window
        window.makeKeyAndOrderFront(nil)
        window.makeFirstResponder(selection)
        NSApp.activate()
    }

    private func canStartSelection() -> Bool {
        guard !windowPickerActive, overlay == nil, !capturing else { return false }
        guard CGPreflightScreenCaptureAccess() else {
            nativeNotice("Screen Recording permission required", "Choose Screen Recording access from the Personal Agent menu, then select a window or region.")
            return false
        }
        return true
    }

    private func finishRegionSelection(_ gesture: (CGPoint, CGPoint)?, displayID: CGDirectDisplayID, originalGeometry: CGRect) {
        overlay?.orderOut(nil)
        overlay = nil
        guard let (start, end) = gesture, let region = captureRegion(from: start, to: end, display: originalGeometry) else { return }
        capturing = true
        Task {
            // Let the window server remove the selection overlay before sampling its region.
            try? await Task.sleep(for: .milliseconds(150))
            guard CGDisplayIsActive(displayID) != 0, CGDisplayBounds(displayID) == originalGeometry else {
                capturing = false
                nativeNotice("The display changed", "Select the region again on the current display.")
                return
            }
            await capture { try await SCScreenshotManager.captureImage(in: region) }
        }
    }

    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didCancelFor stream: SCStream?) {
        Task { @MainActor in closePicker() }
    }

    nonisolated func contentSharingPickerStartDidFailWithError(_ error: Error) {
        Task { @MainActor in
            closePicker()
            nativeNotice("Could not start the window picker", "Check Screen Recording permission and try again.")
        }
    }

    nonisolated func contentSharingPicker(_ picker: SCContentSharingPicker, didUpdateWith filter: SCContentFilter, for stream: SCStream?) {
        Task { @MainActor in
            guard windowPickerActive else { return }
            closePicker()
            guard stream == nil, filter.style == .window, filter.includedWindows.count == 1 else {
                nativeNotice("A single window is required", "Choose a window in the macOS picker.")
                return
            }
            let configuration = SCStreamConfiguration()
            let size = filter.contentRect.size
            guard size.width.isFinite, size.height.isFinite, size.width > 0, size.height > 0 else { return }
            let scale = min(1, 1920 / max(size.width, size.height))
            configuration.width = max(2, Int(size.width * scale))
            configuration.height = max(2, Int(size.height * scale))
            configuration.showsCursor = false
            configuration.capturesAudio = false
            configuration.captureMicrophone = false
            configuration.includeChildWindows = false
            capturing = true
            await capture { try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: configuration) }
        }
    }

    private func closePicker() {
        guard windowPickerActive else { return }
        windowPickerActive = false
        picker.remove(self)
        picker.isActive = false
    }

    private func capture(_ action: () async throws -> CGImage) async {
        defer { capturing = false }
        guard CGPreflightScreenCaptureAccess() else {
            nativeNotice("Screen Recording permission required", "Allow access and select the content again.")
            return
        }
        do {
            let image = try await action()
            showPreview(image)
        } catch {
            nativeNotice("Capture unavailable", "Make sure the content is still visible and Screen Recording is allowed.")
        }
    }

    private func showPreview(_ image: CGImage) {
        NSApp.activate()
        let alert = NSAlert()
        alert.messageText = "Review selected capture"
        alert.informativeText = "Save this image to attach it to a task."
        alert.addButton(withTitle: "Save PNG…")
        alert.addButton(withTitle: "Discard")
        let view = NSImageView(frame: NSRect(x: 0, y: 0, width: 480, height: 280))
        view.image = NSImage(cgImage: image, size: .zero)
        view.imageScaling = .scaleProportionallyDown
        view.setAccessibilityLabel("Selected screenshot preview")
        alert.accessoryView = view
        guard alert.runModal() == .alertFirstButtonReturn else { return }
        let save = NSSavePanel()
        save.allowedContentTypes = [.png]
        save.nameFieldStringValue = "personal-agent-capture.png"
        guard save.runModal() == .OK, let url = save.url else { return }
        do {
            guard let png = NSBitmapImageRep(cgImage: image).representation(using: .png, properties: [:]) else {
                nativeNotice("Could not create PNG", "Select content and try again.")
                return
            }
            try png.write(to: url, options: .atomic)
        } catch {
            nativeNotice("Could not save PNG", "Choose a writable folder and try again.")
        }
    }
}

private final class SelectionWindow: NSWindow {
    override var canBecomeKey: Bool { true }
}

private final class RegionOverlay: NSView {
    private let complete: ((CGPoint, CGPoint)?) -> Void
    private var start: CGPoint?
    private var end: CGPoint?

    init(frame: NSRect, complete: @escaping ((CGPoint, CGPoint)?) -> Void) {
        self.complete = complete
        super.init(frame: frame)
    }

    required init?(coder: NSCoder) { nil }
    override var acceptsFirstResponder: Bool { true }

    override func draw(_ dirtyRect: NSRect) {
        NSColor.black.withAlphaComponent(0.28).setFill()
        bounds.fill()
        if let start, let end {
            let box = NSRect(x: min(start.x, end.x), y: min(start.y, end.y), width: abs(start.x - end.x), height: abs(start.y - end.y))
            NSColor.white.setStroke()
            let border = NSBezierPath(rect: box)
            border.lineWidth = 2
            border.stroke()
        } else {
            let text = NSAttributedString(string: "Drag to select a region. Press Esc to cancel.", attributes: [
                .font: NSFont.systemFont(ofSize: 18, weight: .semibold), .foregroundColor: NSColor.white,
            ])
            text.draw(at: NSPoint(x: bounds.midX - text.size().width / 2, y: bounds.midY))
        }
    }

    override func mouseDown(with event: NSEvent) {
        start = convert(event.locationInWindow, from: nil)
        end = start
        needsDisplay = true
    }

    override func mouseDragged(with event: NSEvent) {
        end = convert(event.locationInWindow, from: nil)
        needsDisplay = true
    }

    override func mouseUp(with event: NSEvent) {
        guard let start else { return }
        complete((start, convert(event.locationInWindow, from: nil)))
    }

    override func cancelOperation(_ sender: Any?) { complete(nil) }
}
