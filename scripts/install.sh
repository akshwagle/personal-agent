#!/bin/sh
# Installs Personal Agent on macOS from a GitHub release, after checking its checksum.
#   curl -fsSL https://raw.githubusercontent.com/akshwagle/personal-agent/main/scripts/install.sh | PA_REPO=akshwagle/personal-agent sh
# The app is not notarised (that needs a paid Apple account), so this script removes the download flag only after the
# checksum matches. Read this file first if you want to see what it does.
set -eu
umask 077

repo=${PA_REPO:-}
case $repo in
    */*) ;;
    *) printf '%s\n' 'Set PA_REPO to the GitHub repository, for example PA_REPO=owner/personal-agent.' >&2; exit 1 ;;
esac
case $(uname -s) in
    Darwin) ;;
    *) printf '%s\n' 'This installer is for macOS. Windows is not supported yet. On Android, scan the QR code shown in the Mac app.' >&2; exit 1 ;;
esac

work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
api="https://api.github.com/repos/$repo/releases/latest"
release=$(curl -fsSL "$api")
asset=$(printf '%s' "$release" | grep -o '"browser_download_url": *"[^"]*PersonalAgent-mac[^"]*\.zip"' | head -1 | sed 's/.*"\(https[^"]*\)"/\1/')
sums=$(printf '%s' "$release" | grep -o '"browser_download_url": *"[^"]*SHA256SUMS"' | head -1 | sed 's/.*"\(https[^"]*\)"/\1/')
[ -n "$asset" ] && [ -n "$sums" ] || { printf '%s\n' 'The latest release has no Mac download or checksum file.' >&2; exit 1; }

name=$(basename "$asset")
curl -fsSL "$asset" -o "$work/$name"
curl -fsSL "$sums" -o "$work/SHA256SUMS"
expected=$(grep " $name\$" "$work/SHA256SUMS" | awk '{print $1}')
actual=$(shasum -a 256 "$work/$name" | awk '{print $1}')
[ -n "$expected" ] && [ "$expected" = "$actual" ] || { printf '%s\n' 'The download does not match its checksum. Nothing was installed.' >&2; exit 1; }

destination=$HOME/Applications
mkdir -p "$destination"
if [ -e "$destination/Personal Agent.app" ]; then
    backup="$HOME/.personal-agent-app-rollback"
    mkdir -p "$backup"
    mv "$destination/Personal Agent.app" "$backup/Personal Agent.$(date +%Y%m%d%H%M%S).app"
fi
ditto -x -k "$work/$name" "$destination"
xattr -dr com.apple.quarantine "$destination/Personal Agent.app" 2>/dev/null || true
printf '%s\n' "Installed to $destination/Personal Agent.app. Open it to show the QR code for your phone."

# One question, asked on the terminal because stdin is the download when this runs through curl.
helper="$destination/Personal Agent.app/Contents/Resources/scripts/power-helper.mjs"
if [ -f "$helper" ] && { : </dev/tty; } 2>/dev/null; then
    printf '%s ' 'Let Personal Agent keep this Mac working with the lid closed while it is charging or above a battery level you choose? macOS will ask for your password once. [y/N]' >/dev/tty
    read -r answer </dev/tty || answer=
    case $answer in
        [yY]|[yY][eE][sS])
            if command -v node >/dev/null 2>&1 && node "$helper" install >/dev/null; then
                printf '%s\n' 'The Mac will keep working with the lid closed. Change the battery level in Connections.'
            else
                printf '%s\n' 'That was not turned on. Nothing else changed.'
            fi ;;
    esac
fi
