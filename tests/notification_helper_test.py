import contextlib
import io
import json
import runpy
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

SOURCE = Path(__file__).resolve().parents[1] / "modules/argus-ssh/rust/src/session"
RUNNER = (SOURCE / "notify_hook.py").read_text()
SETUP = runpy.run_path(str(SOURCE / "notify_setup.py"), init_globals={"HOOK_SOURCE": RUNNER})
HOOK = runpy.run_path(str(SOURCE / "notify_hook.py"))
KEY = "example_test_key_123"
OTHER = {"hooks": [{"type": "command", "command": "other"}]}


class Settings(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.file = self.home / "hooks.json"
        self.file.write_text(json.dumps({"hooks": {"Stop": [OTHER]}, "data": 3}))
        self.cfg = self.home / "argus-notify/settings.json"
        self.calls = []

    def op(self, action, key=KEY, ok=True):
        def fake(data, kind):
            self.calls.append((data, kind))
            return ok
        return SETUP["configure"](self.home, {"action": action, "key": key, "service": "bark"}, fake)

    def test_round_trip(self):
        self.assertEqual(self.op("status"), "off")
        self.assertEqual(self.op("enable"), "installed")
        self.assertEqual(self.op("enable"), "installed")
        self.assertEqual(self.op("enable", "second-key"), "occupied")
        self.assertEqual(self.op("status"), "bark")
        self.assertEqual(self.op("topic"), "invalid")
        self.assertEqual(self.op("test"), "sent")
        self.assertNotIn(KEY, self.file.read_text())
        self.assertEqual(self.cfg.stat().st_mode & 0o777, 0o600)
        doc = json.loads(self.file.read_text())
        self.assertEqual(len(doc["hooks"]["Stop"]), 2)
        self.assertTrue(doc["hooks"]["PermissionRequest"][0]["hooks"][0]["async"])
        self.assertEqual(self.op("disable"), "off")
        self.assertEqual(json.loads(self.file.read_text()), {"hooks": {"Stop": [OTHER]}, "data": 3})
        self.assertFalse(self.cfg.exists())
        self.assertEqual(len(self.calls), 3)

    def test_failure_preserves_existing_file(self):
        before = self.file.read_bytes()
        self.assertEqual(self.op("enable", ok=False), "delivery")
        self.assertEqual(self.file.read_bytes(), before)
        self.assertFalse(self.cfg.exists())
        self.file.unlink()
        self.file.symlink_to(self.home / "missing")
        self.assertEqual(self.op("enable"), "conflict")
        self.assertTrue(self.file.is_symlink())

    def test_hook_never_leaks_context_or_makes_approval_decisions(self):
        self.op("enable")
        for service in ("ntfy", "bark"):
            self.cfg.write_text(json.dumps({"service": service, "key": KEY}))
            for kind in ("PermissionRequest", "Stop", "SubagentStop", "Test"):
                event = {"hook_event_name": kind, "last_assistant_message": "sensitive",
                         "tool_input": {"command": "private-command"}, "cwd": "private-path"}
                stdout = io.StringIO()
                with patch("sys.stdin", io.StringIO(json.dumps(event))), contextlib.redirect_stdout(stdout), \
                        patch("urllib.request.build_opener") as opener:
                    opener.return_value.open.side_effect = OSError("no network allowed")
                    runpy.run_path(str(self.cfg.with_name("notify.py")), run_name="__main__")
                self.assertEqual(json.loads(stdout.getvalue()), {})
                if kind in ("SubagentStop", "Test"):
                    opener.assert_not_called()
                    continue
                req = opener.return_value.open.call_args.args[0]
                self.assertEqual(req.get_method(), "POST")
                self.assertEqual(req.host, "ntfy.sh" if service == "ntfy" else "api.day.app")
                for secret in ("sensitive", "private-command", "private-path"):
                    self.assertNotIn(secret, str(req.data) + req.full_url)
                if service == "bark":
                    self.assertEqual(json.loads(req.data)["device_key"], KEY)

    def test_does_not_claim_or_remove_unknown_configuration(self):
        self.cfg.parent.mkdir(mode=0o700)
        self.cfg.write_text('{"service":"another-app"}')
        for action in ("status", "enable", "disable"):
            self.assertEqual(self.op(action), "conflict")
        self.assertEqual(self.cfg.read_text(), '{"service":"another-app"}')
        self.assertEqual(self.calls, [])

    def test_invalid_topic_never_reaches_network(self):
        with self.assertRaises(ValueError):
            HOOK["request_for"]({"service": "ntfy", "key": "../redirect"}, "Test")


if __name__ == "__main__":
    unittest.main()
