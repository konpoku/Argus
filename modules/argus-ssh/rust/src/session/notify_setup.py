"""Run only through the Argus SSH channel. HOOK_SOURCE is a bundled constant."""
import fcntl
import json
import os
import re
import shlex
import sys
import tempfile
from pathlib import Path

EVENTS = ("Stop", "PermissionRequest")
OWNER = "argus-notify-v1"


def unique_keys(pairs):
    obj = dict(pairs)
    if len(obj) != len(pairs):
        raise ValueError("duplicate JSON keys")
    return obj


def atomic(path, data):
    fd, temp = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as file:
            file.write(data)
        os.replace(temp, path)
    finally:
        if os.path.exists(temp):
            os.unlink(temp)


def encoded(value):
    return (json.dumps(value, ensure_ascii=False, indent=2) + "\n").encode()


def configure(home, args, sender):
    action = args["action"]
    if action not in ("status", "enable", "disable", "test", "topic"):
        return "invalid"
    folder = home / "argus-notify"
    target, config, runner = home / "hooks.json", folder / "settings.json", folder / "notify.py"
    if any(p.is_symlink() for p in [folder, target, config, runner]):
        return "conflict"
    if folder.exists() and (folder.stat().st_uid != os.getuid() or folder.stat().st_mode & 0o077):
        return "conflict"
    if not config.exists() and action in ("status", "test"):
        return "off"
    if action == "enable":
        folder.mkdir(mode=0o700, exist_ok=True)
    if not folder.exists():
        return "off"
    # Lock the directory, not hooks.json, which is replaced atomically.
    fd = os.open(str(folder), os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        before = target.read_bytes() if target.exists() else None
        doc = json.loads(before, object_pairs_hook=unique_keys) if before is not None else {}
        hooks = doc.setdefault("hooks", {})
        if not isinstance(hooks, dict) or any(not isinstance(hooks.get(e, []), list) for e in EVENTS):
            return "invalid"
        existing = json.loads(config.read_bytes()) if config.exists() else None
        if config.exists() and (not isinstance(existing, dict) or existing.get("owner") != OWNER):
            return "conflict"
        command = shlex.quote(sys.executable) + " -I " + shlex.quote(str(runner))
        if existing and action != "enable":
            command = existing["command"]
        entry = {"hooks": [{"type": "command", "command": command, "async": True, "timeout": 10}]}
        installed = all(entry in hooks.get(event, []) for event in EVENTS)
        if action == "status":
            if not installed or not runner.exists() or not existing or runner.read_bytes() != HOOK_SOURCE.encode():
                return "partial"
            return existing["service"] if existing["service"] in ("ntfy", "bark") else "invalid"
        if action == "topic":
            if existing and existing["service"] == "ntfy" and re.fullmatch(r"argus-[a-f0-9]{32}", existing["key"]):
                return "topic:" + existing["key"]
            return "invalid"
        if action == "test":
            try:
                return "sent" if existing and sender(existing, "Test") else "delivery"
            except (OSError, ValueError):
                return "delivery"
        if action == "enable":
            settings = {"service": args["service"], "key": args["key"],
                        "owner": OWNER, "command": command}
            if existing is not None and existing != settings:
                return "occupied"
            if runner.exists() and (not existing or runner.read_bytes() != HOOK_SOURCE.encode()):
                return "conflict"
            for event in EVENTS:
                groups = hooks.setdefault(event, [])
                if entry not in groups:
                    groups.append(entry)
            try:
                if not sender(settings, "Test"):
                    return "delivery"
            except (OSError, ValueError):
                return "delivery"
        else:
            if not existing:
                return "off"
            for event in EVENTS:
                groups = hooks.get(event, [])
                if entry in groups:
                    groups.remove(entry)
                    if not groups:
                        del hooks[event]
        if (target.read_bytes() if target.exists() else None) != before:
            return "conflict"
        if action == "enable":
            atomic(runner, HOOK_SOURCE.encode())
            atomic(config, encoded(settings))
        if before is not None or action == "enable":
            atomic(target, encoded(doc))
        if action == "disable":
            if config.exists():
                config.unlink()
            if runner.exists() and runner.read_bytes() == HOOK_SOURCE.encode():
                runner.unlink()
            return "off"
        return "installed"
    finally:
        os.close(fd)


def main():
    args = json.load(sys.stdin)
    home = Path(os.environ.get("CODEX_HOME") or Path.home() / ".codex")
    if not home.is_absolute() or not home.is_dir() or home.resolve() != Path(args["home"]).resolve():
        return "home"
    try:
        return configure(home, args, publish)
    except (ValueError, KeyError, TypeError, AttributeError):
        return "invalid"
    except OSError:
        return "io"


if __name__ == "__main__":
    try:
        print("ARGUS_NOTIFY " + main())
    except Exception:
        print("ARGUS_NOTIFY io")
