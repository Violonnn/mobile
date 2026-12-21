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
      -e PIN="$PHASE2_TEST_PIN" -e REPORT_ID="$PHASE2_REPORT_ID" \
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
exit 1
