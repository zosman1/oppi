#!/usr/bin/env python3
"""Put the current extension/oppi.ts into oppi.patch (as hlb/data/oppi.ts).

usage: python3 integrations/hlb/sync.py [--check]     --check: change nothing, exit 1 if they differ
"""
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
PATCH, SOURCE = HERE / "oppi.patch", HERE.parents[1] / "extension" / "oppi.ts"
START = "diff --git a/hlb/data/oppi.ts b/hlb/data/oppi.ts\n"


def section(source: str) -> str:
    assert source.endswith("\n") and "\r" not in source
    lines = source.split("\n")[:-1]
    blob = subprocess.run(["git", "hash-object", "--stdin"], input=source.encode(), capture_output=True, check=True)
    return (f"{START}new file mode 100644\nindex 0000000..{blob.stdout.decode()[:7]}\n--- /dev/null\n+++ b/hlb/data/oppi.ts\n"
            f"@@ -0,0 +1,{len(lines)} @@\n" + "".join(f"+{line}\n" for line in lines))


patch = PATCH.read_bytes().decode()
start = patch.index(START)
end = patch.index("\ndiff --git ", start) + 1
updated = patch[:start] + section(SOURCE.read_bytes().decode()) + patch[end:]
if updated == patch:
    print("oppi.patch is up to date")
elif "--check" in sys.argv[1:]:
    sys.exit("integrations/hlb/oppi.patch holds an old extension/oppi.ts: run python3 integrations/hlb/sync.py")
else:
    PATCH.write_bytes(updated.encode())
    print("updated oppi.patch")
