# Hey Baby in the background

Date: 2026-12-08. Status: decided from Android's documentation and an emulator experiment. **Not verified on the owner's Samsung phone.**

## Question

Can the listening service keep the microphone with the app closed, and can it come back by itself?

## What Android documents

Source: https://developer.android.com/develop/background-work/services/fgs/restrictions-bg-start

- Android 14 and later check the microphone permission when a `microphone` foreground service is created. An app in the background does not currently hold it, so creating one from the background throws `SecurityException`.
- "Display over other apps" (`SYSTEM_ALERT_WINDOW`) and turned-off battery optimization are exemptions from the background *start* restriction only. Neither is on the list of while-in-use exemptions, so neither lets an app restart the microphone. From Android 15 the overlay exemption also needs a visible overlay window.
- While-in-use exemptions include a system component starting the service and the owner tapping a notification or widget.
- From Android 15 a `BOOT_COMPLETED` receiver may not start a microphone service.

## Emulator experiment (API 37 emulator, debug fixture build, no overlay grant, no battery exemption)

- Swiped away from recents: the service stayed foreground and the recording stayed "not silenced". A voice command sent with the debug broadcast ran to `Done` with no activity.
- Process killed with `kill -9`: Android restarted the `START_STICKY` service (`restartCount=1`), it was foreground again and `dumpsys audio` showed a new recording, "not silenced".
- Not tested: reboot, force stop, real speech (the emulator has no voice input), speech recognition with the screen off.

## Decision

- Keep the running service alive: `START_STICKY`, `android:stopWithTask="false"`, and ask again in `onTaskRemoved`.
- If Android refuses the restart, or after a reboot, post `Tap to turn Hey Baby back on`. One tap opens the app, which starts the service. The app does not rely on "Display over other apps" for this.
- Ask once for battery usage `Unrestricted`, by opening the app's settings page. The owner changes it.
- Force stop ends everything until the app is opened; Android allows nothing else.

## Still to check on the phone

Owner check (Task 22): swipe away and speak; leave it overnight with `Unrestricted`; reboot and tap the notice; note whether Samsung's battery manager stops it.
