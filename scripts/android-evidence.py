"""Validate runner-local Maestro JUnit output. Never publish raw fixture data."""
import json
import io
import os
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree

FLOWS = ("phase2-android", "recovery-capture", "recovery-offline", "recovery-reconnect", "recovery-upload-switch")
UPLOAD_SWITCH_STAGES = ("recovery-upload-hold", "recovery-upload-isolation", "recovery-upload-resume", "recovery-upload-receipt")

# Emit fixed checkpoint labels only. Maestro output can contain input values.
RECOVERY_CHECKPOINTS = (
    ("resident-login-phone", "resident sign-in"),
    ("open profile", "resident workspace"),
    ("resident-report-action", "resident report button"),
    ("fixture alpha resident", "confirmed Resident A"),
    ("take a photo", "open camera"),
    ("shutter_button", "take fixture photo"),
    ("done_button", "accept fixture photo"),
    ("view photo", "review captured photo"),
    ("continue to report details", "open report details"),
    ("select incident barangay", "open online barangay list"),
    ("resident-select-barangay", "resident barangay picker button"),
    ("ci device barangay", "online barangay entry"),
    ("prepare a local report", "offline reporting entry"),
    ("inspect photo", "inspect recovered photo"),
    ("close preview", "dismiss photo preview"),
    ("discard from device", "discard recovered photo"),
    ("log out", "resident account switch"),
    ("fixture beta resident", "confirmed Resident B"),
    ("continue to location", "open report location"),
    ("confirm incident location", "confirm fixture location"),
    ("send report", "send fixture report"),
    ("report waiting to send", "waiting for report upload"),
    ("continue using the app", "exit pending delivery screen"),
    ("no contributions yet", "Resident B has no contributions"),
    ("retry sending ci held photo report", "retry Resident A's upload"),
    ("open report: ci held photo report", "find the delivered report in Resident A's contributions"),
)


def diagnose(log_tail):
    last_checkpoint = None
    transport_failure = False
    for line in log_tail.splitlines():
        lower = line.lower()
        for marker, label in RECOVERY_CHECKPOINTS:
            if marker in lower:
                last_checkpoint = label
        if any(marker in lower for marker in (
            "deviceserverdiedexception", "device offline", "connection closed", "channel shutdown"
        )):
            transport_failure = True
    if last_checkpoint:
        print("Last Android recovery checkpoint mentioned: " + last_checkpoint)
    else:
        print("Maestro reported no known Android recovery checkpoint.")
    if transport_failure:
        print("Maestro reported a device transport error.")


RECOVERY_SCREENS = {
    "resident-report-action": "resident report action",
    "Take a photo": "report evidence form",
    "View photo, attachment 1": "captured photo preview action",
    "Back to evidence": "report details form",
    "Loading barangays\u2026": "barangay list is loading",
    "resident-select-barangay": "barangay picker button",
    "Select barangay": "barangay picker",
    "Change barangay": "barangay picker",
    "CI Device Barangay": "seeded barangay",
    "Offline reporting": "offline workspace",
    "Could not check resident access": "access unavailable",
    "Report waiting to send": "waiting for report upload",
    "Continue using the app": "exit pending delivery screen",
    "No contributions yet": "no map contributions",
    "Contributions unavailable": "map contributions unavailable",
    "Resize your contributions": "resident map contributions",
    "Open report: CI held photo report": "delivered fixture report",
}


def diagnose_screen(raw):
    start = raw.find(b"<hierarchy")
    end = raw.find(b"</hierarchy>")
    if start < 0 or end < start:
        raise ValueError("No screen hierarchy")
    screen = ElementTree.fromstring(raw[start:end + len(b"</hierarchy>")])
    labels = {node.get(key, "") for node in screen.iter("node") for key in ("text", "content-desc", "resource-id")}
    labels |= {label.rsplit(":id/", 1)[-1] for label in labels if ":id/" in label}
    visible = sorted({message for label, message in RECOVERY_SCREENS.items() if label in labels})
    print("Visible recovery screen markers: " + (", ".join(visible) or "none"))


def validate(path):
    root = ElementTree.parse(path).getroot()
    cases = list(root.iter("testcase"))
    if len(cases) != 1 or not list(root.iter("testsuite")):
        raise ValueError("Expected one Android flow per report")
    for node in root.iter():
        if node.tag in ("failure", "error", "skipped", "disabled"):
            raise ValueError("Android flow did not pass")
        if node.tag in ("testsuite", "testsuites"):
            if int(node.get("tests", "1")) != 1 or any(
                int(node.get(key, "0")) for key in ("failures", "errors", "skipped", "disabled")
            ):
                raise ValueError("Incomplete Android report")


def read_summary(data):
    # Never extract archive paths or forward arbitrary log files.
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        if archive.namelist() != ["android-evidence.json"]:
            raise ValueError("Unexpected Android archive")
        with archive.open("android-evidence.json") as source:
            payload = source.read(4097)
            if len(payload) > 4096:
                raise ValueError("Oversized Android evidence")
            return json.loads(payload)


if __name__ == "__main__" and sys.argv[1:] == ["--read"]:
    print(json.dumps(read_summary(sys.stdin.buffer.read(65537))))
elif __name__ == "__main__" and sys.argv[1:] == ["--screen"]:
    try:
        diagnose_screen(sys.stdin.buffer.read(262145))
    except (ValueError, ElementTree.ParseError):
        sys.exit(2)
elif __name__ == "__main__" and len(sys.argv) == 3 and sys.argv[1] == "--diagnose" and sys.argv[2] in FLOWS[1:-1] + UPLOAD_SWITCH_STAGES:
    log = Path(os.environ["RUNNER_TEMP"]) / (sys.argv[2] + ".log")
    with log.open("rb") as source:
        source.seek(max(0, log.stat().st_size - 65536))
        diagnose(source.read(65536).decode("utf8", errors="replace"))
elif __name__ == "__main__" and len(sys.argv) == 1:
    directory = Path(os.environ["RUNNER_TEMP"])
    for flow in FLOWS[:-1] + UPLOAD_SWITCH_STAGES:
        validate(directory / (flow + ".xml"))
    if not (directory / "recovery-upload-switch-verified").is_file():
        raise ValueError("Android upload-switch receipt verification is missing")
    result = {
        "sha": os.environ["GITHUB_SHA"],
        "run": int(os.environ["GITHUB_RUN_ID"]),
        "attempt": int(os.environ["GITHUB_RUN_ATTEMPT"]),
        "passed": FLOWS,
    }
    with (directory / "android-evidence.json").open("x", encoding="utf8") as output:
        json.dump(result, output)
