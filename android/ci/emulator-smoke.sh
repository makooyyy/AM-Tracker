#!/usr/bin/env bash
set -euo pipefail
apk="$1"
image="system-images;android-35;google_apis;x86_64"
sdkmanager "emulator" "platform-tools" "$image"
printf 'no\n' | avdmanager create avd --force --name tracker --package "$image"
sudo chmod a+rw /dev/kvm
"$ANDROID_HOME/emulator/emulator" -avd tracker -no-window -no-snapshot -no-audio -gpu swiftshader_indirect > /tmp/tracker-emulator.log 2>&1 &
emulator_pid=$!
node android/ci/https-proxy.cjs &
proxy_pid=$!
cleanup() {
  status=$?
  if [[ $status != 0 ]]; then
    tail -60 /tmp/tracker-emulator.log
    adb shell uiautomator dump /sdcard/am.xml >/dev/null 2>&1 || true
    adb shell cat /sdcard/am.xml 2>/dev/null | sed 's/></>\n</g' | head -40 || true
    adb logcat -d -s AndroidRuntime chromium | tail -70 || true
  fi
  kill "$emulator_pid" "$proxy_pid" 2>/dev/null || true
}
trap cleanup EXIT
timeout 240 adb wait-for-device
timeout 240 bash -c 'until [[ "$(adb shell getprop sys.boot_completed | tr -d "\r")" == 1 ]]; do sleep 3; done'
# Use runner DNS for the test without intercepting the TLS session.
adb reverse tcp:8888 tcp:8888
adb shell settings put global http_proxy 127.0.0.1:8888
adb install -r "$apk"
adb shell input keyevent 82
for size in 720x1280 1080x2340; do
  adb shell am force-stop com.amtracker.app.debug
  adb shell wm size "$size"
  adb shell am start -W -n com.amtracker.app.debug/com.amtracker.app.MainActivity
  socket=""
  for _ in {1..15}; do
    socket=$(adb shell cat /proc/net/unix | sed -n 's/.*@\(webview_devtools_remote_[0-9]*\).*/\1/p' | tail -1)
    [[ -z "$socket" ]] || break
    sleep 2
  done
  [[ -n "$socket" ]]
  adb forward tcp:9222 "localabstract:$socket"
  node android/ci/webview-smoke.cjs
  adb shell input keyevent 4
  adb shell uiautomator dump /sdcard/am.xml >/dev/null
  adb shell cat /sdcard/am.xml > /tmp/am.xml
  if grep -q 'Версия Android и обновления' /tmp/am.xml; then
    echo 'Back did not close Android settings' >&2
    exit 1
  fi
done
