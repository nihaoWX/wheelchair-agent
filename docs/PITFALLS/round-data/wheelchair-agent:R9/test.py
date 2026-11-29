#!/usr/bin/env python3
"""R9 evidence: the panel test resolves host packages through the current wca profile first.

Black box: inspects the fixture source, scans tests for stale host-profile paths, and (when the
host has the real packages and the core artifact) runs tests/test-panel.mjs end to end.
rc=0 means every runnable family passed; environment gaps print SKIP with the reason.
"""
import re
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[4]
PANEL = ROOT / "tests" / "test-panel.mjs"
HOME = Path.home()
FAILED = []


def check(family, probe):
    try:
        probe()
    except AssertionError as error:
        FAILED.append(family)
        print(f"FAIL {family}: {error}")
    else:
        print(f"PASS {family}")


def candidate_order():
    text = PANEL.read_text(encoding="utf-8")
    match = re.search(r"function realPackage\(name\) \{(.*?)\n\}", text, re.S)
    assert match, "tests/test-panel.mjs no longer defines realPackage()"
    body = match.group(1)
    order = re.findall(r"join\(home, '\.dsh', 'profiles', '([^']+)', 'node_modules', name\)", body)
    assert order[:3] == ["wca", "superagent", "wheelchair-agent"], order
    assert "dsh-tui" in order, order
    first = re.search(r"const candidates = \[\s*\n\s*(join\([^\n]+)", body)
    assert first and "'wca'" in first.group(1), "the wca candidate is not first"
    assert "join(home, 'opt', 'dsh-plugins', name)" in body, "the opt/dsh-plugins fallback is gone"
    assert re.search(r"assert\.ok\(target, `the test needs the real package", text), "the readable missing-package assertion is gone"


def no_stale_host_fixture_paths():
    allowed = {PANEL, ROOT / "tests" / "test-profiles.mjs", ROOT / "tests" / "test-install.sh"}
    offenders = []
    for path in sorted((ROOT / "tests").iterdir()):
        if path.suffix not in {".mjs", ".sh"} or path in allowed:
            continue
        text = path.read_text(encoding="utf-8", errors="replace")
        if "profiles', 'superagent'" in text or "profiles/superagent" in text:
            offenders.append(path.relative_to(ROOT).as_posix())
    assert not offenders, f"stale host-profile fixture paths: {offenders}"


def panel_runs_on_this_host():
    artifact = ROOT / "build" / "artifacts" / "wheelchair-agent-core-linux-x64"
    required = [
        (HOME / ".dsh" / "profiles" / "wca" / "node_modules" / "dsh-context"),
        (HOME / ".dsh" / "profiles" / "wca" / "node_modules" / "dsh-superagent"),
        (HOME / ".dsh" / "profiles" / "wca" / "node_modules" / "billion-context"),
        (HOME / ".dsh" / "profiles" / "wca" / "node_modules" / "@mars-sea" / "dsh-commandcode-provider"),
        (HOME / ".dsh" / "profiles" / "dsh-tui" / "node_modules" / "@deepseek-harness-tui"),
    ]
    if not artifact.is_file():
        print("SKIP panel-runs-on-this-host: build/artifacts core missing (run bash build/build-core.sh)")
        return
    if not all(path.exists() for path in required):
        print("SKIP panel-runs-on-this-host: the machine lacks the real dsh packages under profiles/wca + profiles/dsh-tui")
        return
    proc = subprocess.run(
        [shutil.which("node") or "node", "tests/test-panel.mjs"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=240,
    )
    tail = "\n".join(proc.stdout.strip().splitlines()[-5:])
    assert proc.returncode == 0, f"node tests/test-panel.mjs exited {proc.returncode}:\n{tail}\n{proc.stderr.strip()}"
    assert re.search(r"\d+ passed, 0 failed", proc.stdout), f"unexpected panel summary:\n{tail}"


check("panel fixture resolves the wca profile first and keeps the readable assertion", candidate_order)
check("no non-migration test fixture still hardcodes profiles/superagent", no_stale_host_fixture_paths)
check("panel test end to end on this host", panel_runs_on_this_host)
sys.exit(1 if FAILED else 0)
