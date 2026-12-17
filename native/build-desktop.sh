#!/bin/sh
set -eu
umask 077

# `build-desktop.sh test` compiles and runs the listener's rule tests. Nothing is installed.
if [ "$#" -eq 1 ] && [ "$1" = test ]; then
    source_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
    scratch=$(/usr/bin/mktemp -d)
    trap '/bin/rm -rf "$scratch"' EXIT
    /usr/bin/swiftc -parse-as-library -target "$(/usr/bin/uname -m)-apple-macosx15.2" -module-cache-path "$scratch/cache" \
        "$source_dir/VoiceFlow.swift" "$source_dir/tests/VoiceFlowTests.swift" -o "$scratch/VoiceFlowTests"
    "$scratch/VoiceFlowTests"
    exit
fi

if [ "$#" -gt 1 ] || { [ "${AGENT_DESKTOP_FIXTURE:-0}" = 1 ] && [ "$#" -ne 1 ]; }; then
    printf '%s\n' 'Use build-desktop.sh [output-directory]. Fixtures require a dedicated output directory.' >&2
    exit 1
fi

source_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
destination=${1:-$HOME/Applications}
/bin/mkdir -p "$destination"
destination=$(CDPATH='' cd -- "$destination" && pwd)
staging=$(/usr/bin/mktemp -d "$destination/.personal-agent-desktop.XXXXXX")
trap '/bin/rm -rf "$staging"' EXIT

bundle_id=local.personal-agent.desktop
bundle_name='Personal Agent.app'
set -- "$source_dir/DesktopApp.swift" "$source_dir/DesktopEndpoint.swift" "$source_dir/WakeListener.swift"
if [ "${AGENT_DESKTOP_FIXTURE:-0}" = 1 ]; then
    bundle_id=local.personal-agent.desktop-fixture
    bundle_name='Personal Agent Fixture.app'
    set -- -D DESKTOP_FIXTURE "$@" "$source_dir/DesktopAppFixture.swift"
fi
candidate="$staging/$bundle_name"
app="$destination/$bundle_name"
if [ -e "$app" ] || [ -L "$app" ]; then
    printf '%s\n' "An app already exists at $app. Build into another directory to check the replacement first." >&2
    exit 1
fi
listener="$destination/Personal Agent Listener.app"
if [ "$bundle_id" = local.personal-agent.desktop ] && { [ -e "$listener" ] || [ -L "$listener" ]; }; then
    printf '%s\n' "An app already exists at $listener. Build into another directory to check the replacement first." >&2
    exit 1
fi
/bin/mkdir -p "$candidate/Contents/MacOS"
/bin/cp "$source_dir/DesktopInfo.plist" "$candidate/Contents/Info.plist"
if [ "$bundle_id" != local.personal-agent.desktop ]; then
    /usr/libexec/PlistBuddy -c "Set :CFBundleIdentifier $bundle_id" "$candidate/Contents/Info.plist"
    /usr/libexec/PlistBuddy -c 'Set :CFBundleName Personal Agent Fixture' "$candidate/Contents/Info.plist"
    /usr/libexec/PlistBuddy -c 'Set :CFBundleDisplayName Personal Agent Fixture' "$candidate/Contents/Info.plist"
fi
# The lid-closed helper travels inside the signed app, so the release checksum covers what install.sh runs.
resources="$candidate/Contents/Resources"
/bin/mkdir -p "$resources/scripts" "$resources/src" "$resources/native/power-helper"
/bin/cp "$source_dir/../scripts/power-helper.mjs" "$resources/scripts/"
/bin/cp "$source_dir/../src/away.js" "$source_dir/../src/stay-awake-policy.js" "$resources/src/"
/bin/cp "$source_dir/power-helper/personal-agent-power.sh" "$source_dir/power-helper/local.personal-agent.power.plist" "$resources/native/power-helper/"
printf '%s\n' '{"type":"module"}' > "$resources/package.json"
/usr/bin/swiftc -O -parse-as-library -target "$(/usr/bin/uname -m)-apple-macosx15.2" \
    -module-cache-path "$staging/.swift-cache" "$@" -o "$candidate/Contents/MacOS/PersonalAgent"
/usr/bin/codesign --force --sign - "$candidate" >&2
/usr/bin/codesign --verify --strict "$candidate"
/bin/mv -n "$candidate" "$app"
if [ -e "$candidate" ]; then
    printf '%s\n' 'Another build has already installed the app.' >&2
    exit 1
fi
printf '%s\n' "$app"

# "Hey Baby" with the app closed. scripts/agent-service.mjs listener-install starts it; building does not.
# AGENT_LISTENER_DEBUG=1 adds the typed stand-in for the microphone, which release builds do not contain.
if [ "$bundle_id" = local.personal-agent.desktop ]; then
    set -- "$source_dir/Listener/ListenerApp.swift" "$source_dir/VoiceFlow.swift" "$source_dir/WakeListener.swift"
    if [ "${AGENT_LISTENER_DEBUG:-0}" = 1 ]; then set -- -D LISTENER_DEBUG "$@"; fi
    candidate="$staging/Personal Agent Listener.app"
    /bin/mkdir -p "$candidate/Contents/MacOS"
    /bin/cp "$source_dir/Listener/Info.plist" "$candidate/Contents/Info.plist"
    /usr/bin/swiftc -O -parse-as-library -target "$(/usr/bin/uname -m)-apple-macosx15.2" \
        -module-cache-path "$staging/.swift-cache" "$@" -o "$candidate/Contents/MacOS/PersonalAgentListener"
    /usr/bin/codesign --force --sign - "$candidate" >&2
    /usr/bin/codesign --verify --strict "$candidate"
    /bin/mv -n "$candidate" "$listener"
    printf '%s\n' "$listener"
fi
