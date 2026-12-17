import AppKit
import WebKit

@MainActor
enum DesktopAppFixture {
    private static let fixtureId = "local.personal-agent.desktop-fixture"
    private static let projectName = "Desktop fixture project"

    private struct Input: Decodable {
        let name: String
        let content: String
        let prompt: String
    }

    private struct Report: Encodable {
        let bundleId: String
        let pid = ProcessInfo.processInfo.processIdentifier
        var steps: [String] = []
        var taskId: String?
        var failure: String?
        var diagnostic: String?
    }

    private struct FixtureError: Error {}

    static func start(app: DesktopAppDelegate) -> Bool {
        let args = CommandLine.arguments
        guard Bundle.main.bundleIdentifier == fixtureId,
              let pathIndex = args.firstIndex(of: "--fixture-dir"), args.indices.contains(pathIndex + 1),
              let portIndex = args.firstIndex(of: "--port"), args.indices.contains(portIndex + 1),
              let port = UInt16(args[portIndex + 1]), port >= 1024 else { return false }
        let path = args[pathIndex + 1]
        let directory = URL(fileURLWithPath: path, isDirectory: true).standardizedFileURL
        let files = FileManager.default
        guard path.hasPrefix("/"), directory.lastPathComponent.hasPrefix("personal-agent-desktop-"),
              directory.resolvingSymlinksInPath().path == directory.path,
              let attributes = try? files.attributesOfItem(atPath: path), attributes[.type] as? FileAttributeType == .typeDirectory,
              let permissions = attributes[.posixPermissions] as? NSNumber, permissions.intValue & 0o077 == 0,
              (attributes[.ownerAccountID] as? NSNumber)?.uint32Value == getuid() else { return false }
        let result = directory.appendingPathComponent("observations.json")
        let stop = directory.appendingPathComponent("stop-fixture")
        Task {
            var report = Report(bundleId: fixtureId)
            var stage = "setup"
            func save() throws {
                try JSONEncoder().encode(report).write(to: result, options: .atomic)
            }
            func observed(_ name: String) throws {
                report.steps.append(name)
                try save()
            }
            let watchdog = Task {
                while !Task.isCancelled {
                    try await Task.sleep(for: .milliseconds(100))
                    if files.fileExists(atPath: stop.path) { NSApp.terminate(nil) }
                }
            }
            defer { watchdog.cancel(); NSApp.terminate(nil) }
            do {
                try save()
                let input = try JSONDecoder().decode(Input.self, from: Data(contentsOf: directory.appendingPathComponent("input.json")))
                guard input.name == "desktop-check.json", input.content.utf8.count < 1024, input.prompt.utf8.count < 128 else { throw FixtureError() }
                let destination = directory.appendingPathComponent(input.name)
                let exportNames = [input.name, "personal-agent-project.json", "personal-agent-memory.json"]
                app.downloadDestination = { name in
                    guard exportNames.contains(name) else { return nil }
                    let target = directory.appendingPathComponent(name)
                    return files.fileExists(atPath: target.path) ? nil : target
                }
                stage = "worker-pin"
                let rejected = directory.appendingPathComponent("untrusted-endpoint-checked")
                try await wait { files.fileExists(atPath: rejected.path) }
                guard !app.isConnected, app.webView.isHidden else { throw FixtureError() }
                app.beforeDashboardLoad = {
                    app.beforeDashboardLoad = nil
                    let healthy = directory.appendingPathComponent("pinned-health-checked")
                    try? Data().write(to: healthy, options: .atomic)
                    let next = directory.appendingPathComponent("continue-navigation")
                    try? await wait { files.fileExists(atPath: next.path) }
                }
                app.didRejectNavigationTrust = {
                    let rejected = directory.appendingPathComponent("navigation-pin-rejected")
                    try? Data().write(to: rejected, options: .atomic)
                }
                try observed("worker-pin")
                var leftFirstDashboardBlank = false
                app.beforeDashboardReadiness = {
                    app.beforeDashboardReadiness = nil
                    let removed = try? await app.webView.evaluateJavaScript("""
                        (() => {
                          const layout = document.getElementById('dashboard-layout');
                          if (!layout) return false;
                          layout.remove();
                          return true;
                        })()
                        """)
                    leftFirstDashboardBlank = removed as? Bool == true && !app.isConnected
                }
                stage = "launch"
                try await wait {
                    guard let origin = fixtureOrigin(app) else { return false }
                    guard app.window.isVisible, app.window.windowNumber > 0, app.isConnected, !app.webView.isHidden,
                          app.webView.url?.absoluteString == origin + "/" else { return false }
                    return (try? await app.webView.evaluateJavaScript("Boolean(document.querySelector('#today-date')?.dateTime && !document.querySelector('#dashboard-layout')?.hidden)")) as? Bool == true
                }
                guard leftFirstDashboardBlank, let origin = fixtureOrigin(app) else { throw FixtureError() }
                try observed("launch")

                stage = "wake-command"
                try await verifyWakeCommand(app: app, origin: origin)
                try observed("wake-command")

                stage = "pinned-file-chooser"
                let selected = directory.appendingPathComponent("input.json")
                app.chooseOpenFiles = { [selected] }
                guard await app.openFiles(allowsMultipleSelection: false) == [selected] else { throw FixtureError() }
                app.chooseOpenFiles = nil
                try observed("open-file")

                stage = "submit-dashboard-form"
                let submitted = try await app.webView.callAsyncJavaScript(
                    """
                    if (location.origin !== origin || location.pathname !== "/" || location.search) return false;
                    const get = id => document.getElementById(id);
                    const value = (id, next, event) => {
                        const field = get(id);
                        field.value = next;
                        field.dispatchEvent(new Event(event, { bubbles: true }));
                    };
                    value("task-mode", "workspace", "change");
                    if (get("runner").querySelector('[value="local"]').disabled) return false;
                    value("runner", "local", "change");
                    value("prompt", prompt, "input");
                    value("file-path", name, "input");
                    value("file-content", content, "input");
                    value("file-check", "json", "change");
                    get("workspace-grant").checked = true;
                    const submit = get("composer-submit");
                    if (submit.disabled || get("allow-external").checked || !submit.form.reportValidity()) return false;
                    submit.form.requestSubmit(submit);
                    return true;
                    """, arguments: ["origin": origin, "name": input.name, "content": input.content, "prompt": input.prompt],
                    contentWorld: .page)
                guard submitted as? Bool == true else { throw FixtureError() }

                stage = "task-navigation"
                try await wait {
                    guard let url = app.webView.url, url.absoluteString.hasPrefix(origin + "/?task="),
                          let id = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first?.value,
                          UUID(uuidString: id) != nil else { return false }
                    report.taskId = id
                    return true
                }
                guard let taskId = report.taskId else { throw FixtureError() }
                try observed("task")

                stage = "rendered-receipt"
                try await verifyReceipt(app: app, taskId: taskId, input: input)
                try observed("receipt")

                stage = "download"
                try await clickDownload(app: app, origin: origin, path: "/api/tasks/\(taskId)/file?name=\(input.name)", label: input.name)
                try await wait { (try? Data(contentsOf: destination)) == Data(input.content.utf8) }
                try observed("download")

                stage = "export-project"
                let projectId = try await createProject(app: app, origin: origin)
                try await clickDownload(app: app, origin: origin, path: "/api/projects/\(projectId)/export", label: "Export revisions")
                try await wait {
                    export(directory, "personal-agent-project.json")?["projectId"] as? String == projectId
                }

                stage = "export-memory"
                try await clickDownload(app: app, origin: origin, path: "/api/learning/export", label: "Export memory")
                try await wait { export(directory, "personal-agent-memory.json")?["version"] as? Int == 1 }
                try observed("exports")

                stage = "offline"
                let stopped = directory.appendingPathComponent("service-stopped")
                app.chooseOpenFiles = {
                    let picker = directory.appendingPathComponent("chooser-awaiting-selection")
                    try? Data().write(to: picker, options: .atomic)
                    try? await wait { files.fileExists(atPath: stopped.path) }
                    return [selected]
                }
                guard await app.openFiles(allowsMultipleSelection: false) == nil else { throw FixtureError() }
                app.chooseOpenFiles = nil
                try await wait { files.fileExists(atPath: stopped.path) && !app.isConnected && app.webView.isHidden }
                try observed("offline")

                stage = "reconnect"
                let restarted = directory.appendingPathComponent("service-restarted")
                try await wait { files.fileExists(atPath: restarted.path) }
                app.openDashboard()
                try await verifyReceipt(app: app, taskId: taskId, input: input)
                try observed("reconnect")
            } catch {
                report.failure = stage
                let state = try? await app.webView.evaluateJavaScript("""
                    JSON.stringify({ ready: document.readyState, hidden: document.hidden,
                        state: document.querySelector('#task-state')?.dataset.state ?? null,
                        checks: document.querySelector('#task-checks')?.childElementCount ?? null,
                        composerError: Boolean(document.querySelector('#composer-error')?.textContent),
                        dashboardError: Boolean(document.querySelector('#dashboard-error')?.textContent) })
                    """) as? String
                report.diagnostic = "AppKit connected: \(app.isConnected). Error code: \((error as NSError).code). Dashboard: \(state ?? "unavailable")"
                try? save()
            }
        }
        return true
    }

    /// Sends a synthetic "Hey Baby" command through the listener's callback and checks the page received the exact text.
    private static func verifyWakeCommand(app: DesktopAppDelegate, origin: String) async throws {
        let recorder = try await app.webView.callAsyncJavaScript(
            """
            if (location.origin !== origin || location.pathname !== "/") return false;
            window.__fixtureWakeOriginal = window.personalAgentVoice;
            window.__fixtureWake = null;
            window.personalAgentVoice = (text, meta) => {
                window.__fixtureWake = { text, source: meta?.source ?? null, utteranceId: meta?.utteranceId ?? null, calls: (window.__fixtureWake?.calls ?? 0) + 1 };
                return Promise.resolve({ status: "started", summary: "Fixture voice command" });
            };
            return true;
            """, arguments: ["origin": origin], contentWorld: .page)
        guard recorder as? Bool == true else { throw FixtureError() }
        // Quotes, markup, a backslash and non-ASCII text must arrive unchanged.
        let spoken = #"make a file "notes.txt" saying </script><b>hi</b> \ ✓ done"#
        let utterance = UUID()
        app.wakeListener.fixtureDeliver(spoken, utteranceId: utterance)
        try await wait {
            let seen = try? await app.webView.callAsyncJavaScript(
                """
                const seen = window.__fixtureWake;
                return Boolean(seen && seen.calls === 1 && seen.text === expected && seen.source === "mac-wake" && seen.utteranceId === utteranceId);
                """, arguments: ["expected": spoken, "utteranceId": utterance.uuidString.lowercased()], contentWorld: .page)
            return seen as? Bool == true
        }
        _ = try await app.webView.callAsyncJavaScript(
            """
            window.personalAgentVoice = window.__fixtureWakeOriginal;
            delete window.__fixtureWakeOriginal;
            delete window.__fixtureWake;
            return true;
            """, contentWorld: .page)
    }

    private static func wait(_ ready: () async -> Bool) async throws {
        let clock = ContinuousClock()
        let deadline = clock.now.advanced(by: .seconds(18))
        repeat {
            if await ready() { return }
            try await clock.sleep(for: .milliseconds(100))
        } while clock.now < deadline
        throw FixtureError()
    }

    private static func fixtureOrigin(_ app: DesktopAppDelegate) -> String? {
        guard let url = app.authenticatedOrigin, url.scheme == "https", url.host == "127.0.0.1", let port = url.port else { return nil }
        return "https://127.0.0.1:\(port)"
    }

    private static func verifyReceipt(app: DesktopAppDelegate, taskId: String, input: Input) async throws {
        var reconnected = false
        try await wait {
            guard app.isConnected, !app.webView.isHidden, let origin = fixtureOrigin(app) else { return false }
            let reading = (try? await app.webView.callAsyncJavaScript(
                """
                if (location.origin !== origin || new URL(location.href).searchParams.get("task") !== taskId) return null;
                const labels = [...document.querySelectorAll("#task-checks > li")].map(row => row.textContent);
                if (document.querySelector("#task-state")?.dataset.state === "completed" &&
                    document.querySelector("#task-title")?.textContent === prompt &&
                    labels.includes("Passed · JSON syntax") && labels.includes("Passed · Saved file matches the approved content") &&
                    !document.querySelector("#dashboard-error")?.textContent) return "rendered";
                if (canReconnect && document.hidden) {
                    const response = await fetch("/api/tasks/" + encodeURIComponent(taskId), { cache: "no-store" });
                    if (response.ok && (await response.json()).result?.verified === true) return "saved-in-background";
                }
                return null;
                """, arguments: ["origin": origin, "taskId": taskId, "prompt": input.prompt, "canReconnect": !reconnected],
                contentWorld: .page)) as? String
            if reading == "saved-in-background" {
                // A window behind other apps can be hidden to WebKit and not receive the dashboard poll.
                reconnected = true
                app.openDashboard()
            }
            return reading == "rendered"
        }
    }

    private static func createProject(app: DesktopAppDelegate, origin: String) async throws -> String {
        let submitted = try await app.webView.callAsyncJavaScript(
            """
            if (location.origin !== origin) return false;
            const name = document.querySelector("#project-name");
            const submit = document.querySelector("#save-project");
            if (!submit?.form || !name || submit.disabled) return false;
            name.value = projectName;
            submit.form.requestSubmit(submit);
            return true;
            """, arguments: ["origin": origin, "projectName": projectName], contentWorld: .page)
        guard submitted as? Bool == true else { throw FixtureError() }
        var projectId: String?
        try await wait {
            let value = try? await app.webView.callAsyncJavaScript(
                """
                if (location.origin !== origin || document.querySelector("#project-name")?.value !== projectName) return null;
                return document.querySelector("#project-profile-select")?.value || null;
                """, arguments: ["origin": origin, "projectName": projectName], contentWorld: .page)
            projectId = value as? String
            return projectId.flatMap(UUID.init(uuidString:)) != nil
        }
        guard let projectId else { throw FixtureError() }
        return projectId
    }

    private static func export(_ directory: URL, _ name: String) -> [String: Any]? {
        guard let data = try? Data(contentsOf: directory.appendingPathComponent(name)) else { return nil }
        return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
    }

    private static func clickDownload(app: DesktopAppDelegate, origin: String, path: String, label: String) async throws {
        let activated = try await app.webView.callAsyncJavaScript(
            """
            if (location.origin !== origin) return false;
            const link = [...document.querySelectorAll("a[download]")].find(a => a.href === origin + path && a.textContent === label);
            if (!link) return false;
            link.click();
            return true;
            """, arguments: ["origin": origin, "path": path, "label": label], contentWorld: .page)
        guard activated as? Bool == true else { throw FixtureError() }
    }
}
