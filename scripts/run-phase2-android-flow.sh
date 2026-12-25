#!/usr/bin/env bash
set -euo pipefail

report="$RUNNER_TEMP/phase2-android.xml"
debug="$RUNNER_TEMP/phase2-maestro"
connection_failure='DeviceServerDiedException|device offline|device .+ not found|UNAVAILABLE: (io exception|Connection closed|Channel shutdown)'

run_flow() {
  timeout 30 adb wait-for-device && adb reverse tcp:54321 tcp:54321 &&
    maestro --device "$ANDROID_SERIAL" test --debug-output="$debug" \
      --format JUNIT --output "$report" \
      -e PHONE_A="$PHASE2_PHONE_A" -e PHONE_B="$PHASE2_PHONE_B" \
      -e PIN="$PHASE2_TEST_PIN" \
      .maestro/phase2-account-switch.yml
}

adb install android/app/build/outputs/apk/release/app-release.apk
if run_flow; then
  exit 0
fi

# Maestro can report a dead device server as an unknown JUnit failure. Confirm
# the transport error in the runner-only logs before retrying the whole flow.
if grep -Fq '<failure>Unknown error</failure>' "$report" &&
   grep -rEq --include='maestro.log' "$connection_failure" "$debug"; then
  echo 'Maestro lost its emulator connection. Retrying once on the same device.'
  rm "$report"
  if run_flow; then
    exit 0
  fi
fi

# Print exception types for diagnosis without uploading raw logs or screenshots.
grep -rhoE --include='maestro.log' '[[:alnum:]_]+(Exception|Error):' "$debug" | sort -u || true
if timeout 15 adb shell uiautomator dump /data/local/tmp/phase2-screen.xml >/dev/null 2>&1; then
  # Report only these fixed synthetic labels and screen states.
  adb shell cat /data/local/tmp/phase2-screen.xml | python3 -c '
import sys
from xml.etree import ElementTree

nodes = ElementTree.parse(sys.stdin).getroot().iter("node")
labels = {node.get(key) for node in nodes for key in ("text", "content-desc", "resource-id")}
for label in ("Settings", "Open profile", "Fixture Beta Resident", "Search reports or places",
              "resident-map", "resident-map-with-report-request", "resident-map-error",
              "Notifications", "Synthetic report update. Open the report map.",
              "Report details", "Resize report details", "Synthetic device fixture",
              "This report is no longer available.", "Sign in to view your report.",
              "Could not open your report. Tap to retry.", "Alpha private evidence"):
    if label in labels:
        print(f"Visible at failure: {label}")
' || true
  adb shell rm /data/local/tmp/phase2-screen.xml || true
fi
exit 1
