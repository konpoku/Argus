"""Isolated end of the pairing integration tests. Never touches a real SSH profile."""
import json
import os
from pathlib import Path
import runpy
import sys
import tempfile

if __name__ == "__main__":
    home = Path(sys.argv[1]).resolve()
    if not home.name.startswith("argus-pair-test-") or home.parent not in (
            Path(tempfile.gettempdir()).resolve(), Path("/tmp").resolve()):
        raise SystemExit("expected temporary test home")
    os.environ["HOME"] = str(home)
    api = runpy.run_path("scripts/argus_pair.py")
    try:
        api["pair"](home / ".ssh", "127.0.0.1", int(sys.argv[2]), "dev", sys.argv[3],
                    display=lambda payload: print(json.dumps(payload), flush=True),
                    ttl=int(sys.argv[4]))
    except (api["Cancelled"], TimeoutError, ValueError, OSError):
        sys.exit(1)
