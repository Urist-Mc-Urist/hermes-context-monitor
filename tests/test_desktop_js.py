"""Desktop UI harness gate.

Copies desktop/plugin.js into tests/js/ (where the stub node_modules live)
and runs the node harness. Also checks the source contract: ES2019 floor and
the allowed import surface.
"""

import re
import shutil
import subprocess
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
JS_DIR = ROOT / "tests" / "js"
NODE = shutil.which("node") or "node"
ALLOWED_IMPORTS = {"react", "react/jsx-runtime", "@hermes/plugin-sdk"}


def _source():
    return (ROOT / "desktop" / "plugin.js").read_text(encoding="utf-8")


def test_source_import_surface():
    specs = re.findall(r'from "([^"]+)"', _source())
    assert specs, "no imports found"
    for spec in specs:
        assert spec in ALLOWED_IMPORTS, "disallowed import: %s" % spec


def test_source_es2019_floor():
    source = _source()
    assert "?." not in source, "optional chaining found"
    assert "??" not in source, "nullish coalescing found"


def test_harness_green():
    target = JS_DIR / "plugin.js"
    target.write_text(_source(), encoding="utf-8")
    try:
        proc = subprocess.run(
            [NODE, str(JS_DIR / "run.mjs")],
            cwd=str(ROOT), capture_output=True, text=True, timeout=60)
    finally:
        target.unlink(missing_ok=True)
    assert proc.returncode == 0, proc.stdout + proc.stderr
    assert re.search(r"^OK \d+$", proc.stdout.strip(), re.MULTILINE), proc.stdout + proc.stderr