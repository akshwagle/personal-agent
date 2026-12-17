import Foundation

/*
 * One spoken command, from the wake word to the result: the Swift port of the phone's VoiceFlow.kt. Pure: the
 * listener performs the effects and reports back with events. One rule differs on the Mac: Approve on an external
 * send opens the review in the desktop app instead of approving it.
 */

/// Only `localSafe` can be approved here. `external` and `reviewOnly` are approved on their card in the app.
enum ActionKind: String, Equatable { case localSafe = "local-safe", external, reviewOnly = "review-only" }

enum VoiceAction: String, Equatable { case cancel, approve, review }

enum VoiceState: Equatable {
    case idle
    case listening
    case confirming(String, until: Int)
    case sending(String)
    case running(String)
    /// Before approval there is no task yet, so `taskId` is the command's utterance ID.
    case needsApproval(taskId: String, summary: String, kind: ActionKind, askedAt: Int)
    case done(String, String)
    case failed(String)
}

enum VoiceEvent {
    case wake
    case heard(String, now: Int)
    case nothingHeard
    case cancel
    case tick(now: Int)
    /// The worker has the command.
    case accepted
    case offline
    case needsOk(taskId: String, summary: String, kind: ActionKind, now: Int)
    /// Speech heard after a question.
    case said(String, now: Int)
    /// The notification's Approve button.
    case approve(taskId: String, unlocked: Bool)
    case review(taskId: String)
    case started(taskId: String)
    case finished(taskId: String, line: String?)
    case problem(String)
}

enum VoiceEffect: Equatable {
    case chime
    case startCapture
    /// Shows what was heard for `VoiceFlow.cancelWindowMs` with a Cancel button.
    case showHeard(String)
    case send(String)
    case speak(String)
    case notify(String, [VoiceAction])
    case openReview(String)
    case approve(String)
    /// The owner said no: forget the waiting approval. Nothing ran.
    case drop(String)
}

/// Whether the listener may use the microphone, from its polls of the worker. A worker that stops answering cannot
/// say that the switch or the battery now says no, so a short run of failed polls turns listening off.
struct ListenPolicy {
    static let failureLimit = 3
    private(set) var allowed = false
    private var failures = 0

    /// `listen` is nil when the poll got no answer.
    mutating func polled(_ listen: Bool?) {
        if let listen {
            allowed = listen
            failures = 0
        } else {
            failures += 1
            if failures >= Self.failureLimit { allowed = false }
        }
    }
}

enum VoiceFlow {
    static let cancelWindowMs = 4_000
    static let answerWindowMs = 15_000
    static let yesLine = "Yes?"
    static let sentLine = "On it."
    static let offlineLine = "Your Mac is offline. I'll send it when it's back."
    static let approvalLine = "This needs your OK. Check the notification."
    static let questionLine = "Should I go ahead? Say yes or no."
    static let doneLine = "Done."
    static let failureLine = "That didn't work. I've put the details in Personal Agent."

    private static let yes: Set<String> = ["yes", "yeah", "yep", "yes please", "go ahead", "yes go ahead"]
    private static let no: Set<String> = ["no", "nope", "no thanks", "cancel", "stop"]

    static func normalize(_ text: String) -> String {
        text.lowercased().replacingOccurrences(of: "[^a-z0-9' ]+", with: " ", options: .regularExpression)
            .split(separator: " ").joined(separator: " ")
    }

    static func next(_ state: VoiceState, _ event: VoiceEvent) -> (VoiceState, [VoiceEffect]) {
        let unchanged: (VoiceState, [VoiceEffect]) = (state, [])
        switch event {
        case .wake:
            switch state {
            case .idle, .done, .failed: return (.listening, [.chime, .speak(yesLine), .startCapture])
            default: return unchanged
            }
        case .heard(let text, let now):
            guard state == .listening else { return unchanged }
            return (.confirming(text, until: now + cancelWindowMs), [.showHeard(text)])
        case .nothingHeard:
            return state == .listening ? (.idle, []) : unchanged
        case .cancel:
            if case .confirming = state { return (.idle, []) }
            return state == .listening ? (.idle, []) : unchanged
        case .tick(let now):
            guard case .confirming(let text, let until) = state, now >= until else { return unchanged }
            return (.sending(text), [.send(text)])
        case .accepted:
            if case .sending = state { return (state, [.speak(sentLine)]) }
            return unchanged
        case .offline:
            if case .sending = state { return (.idle, [.speak(offlineLine), .notify(offlineLine, [.cancel])]) }
            return unchanged
        case .needsOk(let taskId, let summary, let kind, let now):
            guard case .sending = state else { return unchanged }
            let asking = VoiceState.needsApproval(taskId: taskId, summary: summary, kind: kind, askedAt: now)
            let notice = VoiceEffect.notify(summary, kind == .reviewOnly ? [.review] : [.approve, .review])
            return (asking, kind == .localSafe ? [.speak(questionLine), notice, .startCapture] : [.speak(approvalLine), notice])
        case .said(let text, let now):
            guard case .needsApproval(let taskId, _, .localSafe, let askedAt) = state, now - askedAt <= answerWindowMs else { return unchanged }
            let word = normalize(text)
            if yes.contains(word) { return (.running(taskId), [.approve(taskId)]) }
            return no.contains(word) ? (.idle, [.drop(taskId)]) : unchanged
        case .approve(let id, let unlocked):
            guard case .needsApproval(let taskId, _, let kind, _) = state, taskId == id, unlocked, kind != .reviewOnly else { return unchanged }
            return kind == .localSafe ? (.running(taskId), [.approve(taskId)]) : (.idle, [.openReview(taskId)])
        case .review(let id):
            guard case .needsApproval(let taskId, _, _, _) = state, taskId == id else { return unchanged }
            return (.idle, [.openReview(taskId)])
        case .started(let taskId):
            switch state {
            case .sending, .running: return (.running(taskId), [])
            default: return unchanged
            }
        case .finished(let taskId, let line):
            switch state {
            case .sending, .running:
                let spoken = line ?? doneLine
                return (.done(taskId, spoken), [.speak(spoken), .notify(spoken, [])])
            default: return unchanged
            }
        case .problem(let reason):
            switch state {
            case .sending, .running: return (.failed(reason), [.speak(failureLine), .notify(reason, [])])
            default: return unchanged
            }
        }
    }
}
