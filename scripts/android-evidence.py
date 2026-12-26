"""Validate runner-local Maestro JUnit output. Never publish raw fixture data."""
import json
import io
import os
import sys
import zipfile
from pathlib import Path
from xml.etree import ElementTree

FLOWS = ("phase2-android", "recovery-capture", "recovery-offline", "recovery-reconnect")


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
elif __name__ == "__main__" and len(sys.argv) == 1:
    directory = Path(os.environ["RUNNER_TEMP"])
    for flow in FLOWS:
        validate(directory / (flow + ".xml"))
    result = {
        "sha": os.environ["GITHUB_SHA"],
        "run": int(os.environ["GITHUB_RUN_ID"]),
        "attempt": int(os.environ["GITHUB_RUN_ATTEMPT"]),
        "passed": FLOWS,
    }
    with (directory / "android-evidence.json").open("x", encoding="utf8") as output:
        json.dump(result, output)
