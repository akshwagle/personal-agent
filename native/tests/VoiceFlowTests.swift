// The same cases as the phone's VoiceFlowTest.kt. Run with: sh native/build-desktop.sh test
import Foundation

@main
struct VoiceFlowTests {
    nonisolated(unsafe) static var failures = 0

    static func check(_ condition: Bool, _ message: String, line: UInt = #line) {
        if !condition { failures += 1; print("FAIL line \(line): \(message)") }
    }

    static func run(_ start: VoiceState, _ events: VoiceEvent...) -> (VoiceState, [VoiceEffect]) {
        var state = start
        var effects: [VoiceEffect] = []
        for event in events {
            let (next, more) = VoiceFlow.next(state, event)
            state = next
            effects += more
        }
        return (state, effects)
    }

    static func unchanged(_ state: VoiceState, _ event: VoiceEvent) -> Bool {
        let (next, effects) = run(state, event)
        return next == state && effects.isEmpty
    }

    static func asked(_ kind: ActionKind) -> (VoiceState, [VoiceEffect]) {
        VoiceFlow.next(.sending("do it"), .needsOk(taskId: "id-1", summary: "Send it", kind: kind, now: 1_000))
    }

    static func wakeThenSpeechSendsOnceAfterTheCancelWindow() {
        let (woken, first) = run(.idle, .wake)
        check(woken == .listening && first == [.chime, .speak("Yes?"), .startCapture], "wake says Yes? and captures")
        let (confirming, shown) = run(woken, .heard("make a file", now: 10_000))
        check(confirming == .confirming("make a file", until: 14_000) && shown == [.showHeard("make a file")], "shows what was heard")
        check(unchanged(confirming, .tick(now: 13_999)), "nothing before 4 seconds")
        let (sending, effects) = run(confirming, .tick(now: 14_000), .tick(now: 14_001), .heard("again", now: 14_002))
        check(sending == .sending("make a file") && effects == [.send("make a file")], "sends exactly once")
        check(run(sending, .accepted).1 == [.speak("On it.")], "On it.")
    }

    static func cancelDuringTheWindowSendsNothing() {
        let (state, effects) = run(.listening, .heard("send it", now: 0), .cancel, .tick(now: 10_000))
        check(state == .idle && !effects.contains(.send("send it")), "cancelled")
    }

    static func anExternalSendNeverRunsFromHereAndNeverByVoice() {
        let (state, effects) = asked(.external)
        check(effects == [.speak("This needs your OK. Check the notification."), .notify("Send it", [.approve, .review])], "asks by notification")
        for word in ["yes", "yes go ahead", "approve"] { check(unchanged(state, .said(word, now: 2_000)), "voice \(word) ignored") }
        check(unchanged(state, .approve(taskId: "id-1", unlocked: false)), "locked")
        check(unchanged(state, .approve(taskId: "another", unlocked: true)), "another command")
        // On the Mac, Approve on an external send opens the review in the desktop app. Nothing is approved here.
        let (after, opened) = run(state, .approve(taskId: "id-1", unlocked: true), .approve(taskId: "id-1", unlocked: true))
        check(after == .idle && opened == [.openReview("id-1")], "opens the review once")
    }

    static func voiceYesWithin15SecondsApprovesASafeLocalTask() {
        let (state, effects) = asked(.localSafe)
        check(effects.first == .speak("Should I go ahead? Say yes or no.") && effects.contains(.startCapture), "asks aloud")
        check(run(state, .said("Yes.", now: 16_000)).1 == [.approve("id-1")], "yes at 15 s")
        check(unchanged(state, .said("yes", now: 16_001)), "too late")
        check(unchanged(state, .said("yes but not now", now: 2_000)), "not a plain yes")
        let (dropped, drop) = run(state, .said("no", now: 2_000))
        check(dropped == .idle && drop == [.drop("id-1")], "no drops it")
        check(run(state, .approve(taskId: "id-1", unlocked: true)).1 == [.approve("id-1")], "the button approves too")
    }

    static func anActionThatNeedsTheAppOnlyOffersReview() {
        let (state, effects) = asked(.reviewOnly)
        check(effects.last == .notify("Send it", [.review]), "review only")
        check(unchanged(state, .approve(taskId: "id-1", unlocked: true)), "no approve")
        check(unchanged(state, .said("yes", now: 2_000)), "no voice yes")
        let (after, opened) = run(state, .review(taskId: "id-1"))
        check(after == .idle && opened == [.openReview("id-1")], "opens it")
    }

    static func offlineQueuesTheCommandAndSaysSo() {
        let (state, effects) = run(.listening, .heard("remind me", now: 0), .tick(now: 4_000), .offline)
        check(state == .idle && effects.filter { $0 == .send("remind me") }.count == 1, "sent once")
        check(effects.contains(.speak("Your Mac is offline. I'll send it when it's back.")) && !effects.contains(.speak("On it.")), "offline line")
    }

    static func doneSpeaksTheResultAndFailureOneLine() {
        let done = run(.running("t"), .finished(taskId: "t", line: "Saved hello.txt."))
        check(done.0 == .done("t", "Saved hello.txt.") && done.1 == [.speak("Saved hello.txt."), .notify("Saved hello.txt.", [])], "result line")
        check(run(.running("t"), .finished(taskId: "t", line: nil)).0 == .done("t", "Done."), "Done.")
        let (failed, effects) = run(.running("t"), .problem("Access changed."))
        check(failed == .failed("Access changed.") && effects.first == .speak("That didn't work. I've put the details in Personal Agent."), "failure line")
    }

    static func listeningStopsWhenTheWorkerStopsAnswering() {
        var policy = ListenPolicy()
        policy.polled(nil)
        check(!policy.allowed, "off until the worker says to listen")
        policy.polled(true)
        policy.polled(nil)
        policy.polled(nil)
        check(policy.allowed, "a short gap is tolerated")
        policy.polled(nil)
        check(!policy.allowed, "off after three failed polls")
        policy.polled(true)
        check(policy.allowed, "resumes when it answers")
        policy.polled(nil)
        check(policy.allowed, "the count starts again")
        policy.polled(false)
        check(!policy.allowed, "the worker's no")
    }

    static func main() {
        listeningStopsWhenTheWorkerStopsAnswering()
        wakeThenSpeechSendsOnceAfterTheCancelWindow()
        cancelDuringTheWindowSendsNothing()
        anExternalSendNeverRunsFromHereAndNeverByVoice()
        voiceYesWithin15SecondsApprovesASafeLocalTask()
        anActionThatNeedsTheAppOnlyOffersReview()
        offlineQueuesTheCommandAndSaysSo()
        doneSpeaksTheResultAndFailureOneLine()
        if failures > 0 { print("\(failures) failed"); exit(1) }
        print("PASS VoiceFlowTests: 8 cases")
    }
}
