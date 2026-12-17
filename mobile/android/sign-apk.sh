#!/bin/sh
set -eu
umask 077

project_dir=$(CDPATH='' cd -- "$(dirname -- "$0")" && pwd)
sdk=${ANDROID_HOME:-${ANDROID_SDK_ROOT:-"$HOME/Library/Android/sdk"}}
build_tools="$sdk/build-tools/36.0.0"
source_apk="$project_dir/app/build/outputs/apk/release/app-release-unsigned.apk"
signed_apk="$project_dir/app/build/outputs/apk/release/personal-agent.apk"
signing_dir=${AGENT_ANDROID_SIGNING_DIR:-"$HOME/.personal-agent/android-signing"}
key_store="$signing_dir/personal-agent.p12"
key_pass="$signing_dir/release-password"

# keystore.properties makes Gradle sign the release itself: nothing is left to sign here.
gradle_signed="$project_dir/app/build/outputs/apk/release/app-release.apk"
if [ ! -f "$source_apk" ] && [ -f "$gradle_signed" ]; then
    cp "$gradle_signed" "$signed_apk"
    printf '%s\n' "$signed_apk"
    exit 0
fi
if [ ! -f "$source_apk" ]; then
    printf '%s\n' 'Run ./gradlew assembleRelease before signing.' >&2
    exit 1
fi
case "$signing_dir" in
    /*) ;;
    *) printf '%s\n' 'Use an absolute private signing directory.' >&2; exit 1 ;;
esac
check_path() {
    local checked=$1
    while [ "$checked" != '/' ] && [ -n "$checked" ]; do
        if [ -L "$checked" ]; then
            printf '%s\n' 'The signing path must not use symbolic links.' >&2
            exit 1
        fi
        checked=$(dirname "$checked")
    done
}
check_mode() {
    local item=$1 mode=$2 permissions
    permissions=$(stat -f '%u %Lp' "$item" 2>/dev/null || stat -c '%u %a' "$item")
    if [ "$permissions" != "$(id -u) $mode" ]; then
        printf '%s\n' 'Signing state must be owned by the current user and have owner-only permissions.' >&2
        exit 1
    fi
}
check_path "$signing_dir"
mkdir -p -m 700 "$signing_dir"
check_mode "$signing_dir" 700
for file in "$key_store" "$key_pass"; do
    check_path "$file"
    if [ -e "$file" ]; then
        if [ ! -f "$file" ]; then printf '%s\n' 'Signing state must use private regular files.' >&2; exit 1; fi
        check_mode "$file" 600
    fi
done
signing_lock="$signing_dir/.signing-lock"
if ! mkdir "$signing_lock"; then
    printf '%s\n' 'Another signing run is active or left a signing lock.' >&2
    exit 1
fi
key_setup=''
apk_stage=''
cleanup() {
    if [ -n "$key_setup" ]; then rm -rf "$key_setup"; fi
    if [ -n "$apk_stage" ]; then rm -rf "$apk_stage"; fi
    rmdir "$signing_lock"
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

if [ ! -e "$key_store" ] && [ ! -e "$key_pass" ]; then
    key_setup=$(mktemp -d "$signing_dir/.setup.XXXXXXXX")
    openssl rand -hex 32 > "$key_setup/release-password"
    keytool -genkeypair -v -storetype PKCS12 -keystore "$key_setup/personal-agent.p12" -alias personal-agent \
        -storepass:file "$key_setup/release-password" -keypass:file "$key_setup/release-password" -keyalg RSA -keysize 3072 \
        -validity 3650 -dname 'CN=Personal Agent Private Release' >/dev/null 2>&1
    mv "$key_setup/personal-agent.p12" "$key_store"
    mv "$key_setup/release-password" "$key_pass"
fi

if [ ! -r "$key_store" ] || [ ! -r "$key_pass" ]; then
    printf '%s\n' 'Restore the existing Personal Agent signing files before signing.' >&2
    exit 1
fi

apk_stage=$(mktemp -d "$project_dir/app/build/outputs/apk/release/.signing.XXXXXXXX")
"$build_tools/zipalign" -P 16 -f 4 "$source_apk" "$apk_stage/aligned.apk"
"$build_tools/apksigner" sign --ks "$key_store" --ks-key-alias personal-agent \
    --ks-pass "file:$key_pass" --out "$apk_stage/personal-agent.apk" "$apk_stage/aligned.apk"
"$build_tools/apksigner" verify --verbose "$apk_stage/personal-agent.apk"
mv "$apk_stage/personal-agent.apk" "$signed_apk"
printf 'Signed APK %s\n' "$signed_apk"
