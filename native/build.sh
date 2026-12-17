#!/bin/sh
set -eu
umask 077

if [ "$#" -gt 1 ]; then
    printf '%s\n' 'Use build.sh [output-directory].' >&2
    exit 1
fi

source_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
destination=${1:-${AGENT_DATA_DIR:-$HOME/.personal-agent}/native}
/bin/mkdir -p "$destination"
destination=$(CDPATH='' cd -- "$destination" && pwd)
app="$destination/Personal Agent Bridge.app"
executable="$app/Contents/MacOS/PersonalAgentBridge"
/bin/mkdir -p "$app/Contents/MacOS"
candidate=$(/usr/bin/mktemp "$app/Contents/MacOS/.PersonalAgentBridge.XXXXXX")
trap '/bin/rm -f "$candidate"' EXIT
/usr/bin/swiftc -parse-as-library -target "$(/usr/bin/uname -m)-apple-macosx15.2" -module-cache-path "$destination/.swift-cache" \
    "$source_dir/PersonalAgentBridge.swift" "$source_dir/MenuBar.swift" \
    "$source_dir/ScreenSelection.swift" "$source_dir/RegionGeometry.swift" "$source_dir/VoiceCapture.swift" -o "$candidate"
/bin/chmod 700 "$candidate"
/bin/cp "$source_dir/Info.plist" "$app/Contents/Info.plist"
/bin/mv -f "$candidate" "$executable"
/usr/bin/codesign --force --sign - "$app" >&2
printf '%s\n' "$executable"
