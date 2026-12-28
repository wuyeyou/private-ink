#!/bin/sh
set -eu
umask 077
cd "$(dirname "$0")"
here=$PWD
sdk=${XDG_CACHE_HOME:-$HOME/.cache}/private-ink-lab
mkdir -p "$sdk"
cd "$sdk"
exec 9>lock
flock -n 9 || exit 1
[ -w /dev/kvm ] && [ -r /dev/kvm ] || exit 1
tool() { nix build --no-link --print-out-paths "nixpkgs#$1"; }
node=$(tool nodejs_24)
export PATH="$node/bin:$sdk/platform-tools:$sdk/emulator:$PATH"
pe=$(tool patchelf)/bin/patchelf
ld=$(tool glibc^out)/lib/ld-linux-x86-64.so.2
export LAB_LIB="$(tool libx11^out)/lib:$(tool stdenv.cc.cc.lib)/lib:$(tool libpulseaudio)/lib"
fetch() {
 file=${1##*/}
 if [ ! -f "$file" ]; then
   curl --retry 3 -fL "$1" -o "$file.part"
   mv "$file.part" "$file"
 fi
 if [ -n "${3:-}" ] && [ -f ".$file.ready" ]; then return; fi
 echo "$2  $file" | sha256sum -c -
 if [ -n "${3:-}" ] && [ ! -f ".$file.ready" ]; then
   unzip -qo "$file" -d "$3"
   touch ".$file.ready"
 fi
}
base=https://dl.google.com/android/repository
fetch "$base/emulator-linux_x64-16970787.zip" a4405349d8a9c52136ab7861e5331dc40e85574bd91cb8889a298a2ff4c52e26 .
fetch "$base/platform-tools_r37.0.3-linux.zip" 214548146cadb2ca3508143d8a1d4be4c59de5bb837253e3ede89ed74cf450d1 .
fetch "$base/sys-img/android/x86_64-35_r02.zip" 6dd7de33e63ef105cf2fabea6badda1dbe7665c96d8908e5f6e1407e63ff4556 system-images/android-35/default
fetch https://github.com/obsidianmd/obsidian-releases/releases/download/v1.16.2/Obsidian-1.16.2.apk aaf65feb8b1b2dc0f7766c24b9e8490a8e45acb654be3b4943b34f83314b534c
for f in platform-tools/adb emulator/crashpad_handler emulator/emulator-check \
    emulator/emulator emulator/qemu/linux-x86_64/qemu-system-x86_64* \
    emulator/qemu-img emulator/mksdcard emulator/bin64/*; do
    if [ -f "$f" ] && "$pe" --print-interpreter "$f" >/dev/null 2>&1; then
        "$pe" --set-interpreter "$ld" "$f"
    fi
done
if [ ! -f launcher/node_modules/obsidian-launcher/package.json ]; then
 npm install --prefix "$sdk/launcher" --no-audit --no-fund obsidian-launcher@3.5.0
fi
cp "$here/profile.mjs" launcher/
export ANDROID_HOME=$sdk ANDROID_SDK_ROOT=$sdk
cd "$here/../.."
npm run package
npm run build:server
INK_LAB_OUT=$(mktemp -d "$sdk/results.XXXXXX")
echo "$INK_LAB_OUT"
INK_LAB_ROOT=$(mktemp -d "$sdk/work.XXXXXX")
export INK_LAB_ROOT INK_LAB_OUT
trap 'rm -rf "$INK_LAB_ROOT"' EXIT
export HOME=$INK_LAB_ROOT ANDROID_AVD_HOME=$INK_LAB_ROOT/avd ANDROID_USER_HOME=$INK_LAB_ROOT/android
export ANDROID_ADB_SERVER_PORT=15037 ADB_SERVER_SOCKET=tcp:localhost:15037 ADB_VENDOR_KEYS=$ANDROID_USER_HOME ANDROID_SERIAL=emulator-5586
export XDG_CONFIG_HOME=$HOME/config XDG_CACHE_HOME=$HOME/cache XDG_DATA_HOME=$HOME/data TMPDIR=$HOME
sh "$here/avd.sh"
unset PYTHONOPTIMIZE
python3 -u "$here/lab.py" "$@"
