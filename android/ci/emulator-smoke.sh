#!/usr/bin/env bash
set -euo pipefail
apk="$1"
image="system-images;android-35;google_apis;x86_64"
sdkmanager "emulator" "platform-tools" "$image"
printf 'no\n' | avdmanager create avd --force --name tracker --package "$image"
sudo chmod a+rw /dev/kvm
"$ANDROID_HOME/emulator/emulator" -avd tracker -no-window -no-snapshot -no-audio -gpu swiftshader_indirect > /tmp/tracker-emulator.log 2>&1 &
emulator_pid=$!
trap 'kill "$emulator_pid" 2>/dev/null || true' EXIT
timeout 240 adb wait-for-device
timeout 240 bash -c 'until [[ "$(adb shell getprop sys.boot_completed | tr -d "\r")" == 1 ]]; do sleep 3; done'
adb install -r "$apk"
adb shell am start -W -n com.amtracker.app.debug/com.amtracker.app.MainActivity
adb shell input keyevent 82
for _ in {1..15}; do
  adb shell uiautomator dump /sdcard/am.xml >/dev/null
  adb pull /sdcard/am.xml /tmp/am.xml >/dev/null
  if grep -Eq 'Библиотека|Забрать награду' /tmp/am.xml; then break; fi
  sleep 2
done
grep -Eq 'Библиотека|Забрать награду' /tmp/am.xml
if grep -q 'Забрать награду' /tmp/am.xml; then adb shell input keyevent 4; sleep 1; fi
adb shell input keyevent 4
adb shell uiautomator dump /sdcard/am.xml >/dev/null
adb pull /sdcard/am.xml /tmp/am.xml >/dev/null
grep -Eq 'Закрыть AM Tracker|Библиотека' /tmp/am.xml
