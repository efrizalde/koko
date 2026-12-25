"""Count leaf measurements for deeply nested columns against the pinned taffy.

Compiles nested-columns-test.rs against the taffy rlib update.sh just built,
the same way markdown-document-test.py uses the pinned parser. A cache that
evicts one of the two answers a column is measured with makes the count
double per nesting level instead of staying flat.
"""
from pathlib import Path
import os
import subprocess

root = Path(__file__).resolve().parent
# A cross build (update.sh with KOKO_GPUIX_TARGET) keeps its dependencies under the target triple;
# the test is built for that target too, and an x86_64 one runs under Rosetta.
host = subprocess.run(["rustc", "+1.97.1", "-vV"], capture_output=True, text=True, check=True).stdout.split("host: ")[1].split()[0]
target = os.environ.get("KOKO_GPUIX_TARGET", host)
cross = [] if target == host else ["--target", target]
deps = root / ("build/target/release/deps" if not cross else f"build/target/{target}/release/deps")
# Newest rlib: a reused target dir can hold one from an older pin.
rlib = max(deps.glob("libtaffy-*.rlib"), key=lambda p: p.stat().st_mtime)
output = root / ("build/nested-columns-tests" + os.environ.get("KOKO_EXE_SUFFIX", ""))
subprocess.run([
    "rustc", "+1.97.1", "--edition=2021", "--test", str(root / "nested-columns-test.rs"),
    "--extern", "taffy=" + str(rlib), "-L", "dependency=" + str(deps),
    *cross, "-o", str(output),
], check=True)
subprocess.run([str(output)], check=True)
