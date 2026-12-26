"""Exercise cancellation, failed verification, deadlines and orphan clean-up."""
import base64
import json
from pathlib import Path
import runpy
import select
import socket
import subprocess
import sys
import tempfile
import time
import unittest

API = runpy.run_path("scripts/argus_pair.py")
ORIGINAL = b"# existing settings\nssh-ed25519 existing keep-this\n"
PUBLIC = base64.b64encode(API["ED25519"] + bytes(range(32)))


class Pairing(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory(prefix="argus-pair-test-", dir="/tmp")
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        self.root = self.home / ".ssh"
        self.root.mkdir(mode=0o700)
        self.keys = self.root / "authorized_keys"
        self.keys.write_bytes(ORIGINAL)

    def start(self, ttl=12):
        proc = subprocess.Popen([sys.executable, "tests/pair_host.py", str(self.home),
                                 "22", "SHA256:" + "A" * 43, str(ttl)],
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE)
        def close():
            if proc.poll() is None:
                proc.terminate()
            proc.wait(timeout=6)
            proc.stdin.close()
            proc.stdout.close()
        self.addCleanup(close)
        self.assertTrue(select.select([proc.stdout], [], [], 5)[0])
        raw = proc.stdout.readline()
        self.assertTrue(raw, "missing test ticket")
        self.sid = json.loads(raw)["id"]
        self.folder = API["session_dir"](self.root, self.sid)
        self.assertIn(b'restrict,expiry-time="', self.keys.read_bytes())
        self.assertIn(b'command="exec ', self.keys.read_bytes())
        return proc

    def open(self, phase):
        peer = socket.socket(socket.AF_UNIX)
        self.addCleanup(peer.close)
        peer.settimeout(3)
        peer.connect(str(self.folder / phase))
        return peer

    def claim(self, proc, approve=True):
        first = self.open("claim")
        first.sendall(PUBLIC + b"\n")
        self.assertTrue(select.select([proc.stdout], [], [], 3)[0])
        self.assertEqual(self.keys.read_bytes(), ORIGINAL)
        proc.stdin.write(b"yes\n" if approve else b"no\n")
        proc.stdin.flush()
        if approve:
            self.assertEqual(first.recv(7), b"VERIFY\n")
        return first

    def cleaned(self, proc, expected=ORIGINAL):
        self.assertNotEqual(proc.wait(timeout=6), 0)
        for _ in range(100):
            if not self.folder.exists() and self.keys.read_bytes() == expected:
                return
            time.sleep(0.03)
        self.fail("temporary authorization or socket not cleaned")

    def test_no_scan_deadline(self):
        self.cleaned(self.start(2))

    def test_expired_residue_is_removed_on_restart(self):
        sid = "a" * 32
        folder = API["session_dir"](self.root, sid)
        folder.mkdir(mode=0o700)
        expiry = int(time.time()) - 10
        (folder / "expires").write_text(str(expiry))
        entry = API["restricted"](folder, "verify", expiry, PUBLIC, sid)
        device = b"ssh-ed25519 " + PUBLIC + b" argus-device-" + sid.encode() + b"\n"
        keep = device + ORIGINAL.rstrip(b"\n")
        self.keys.write_bytes(entry + keep)
        proc = self.start()
        self.assertFalse(folder.exists())
        self.assertNotIn(entry, self.keys.read_bytes())
        proc.kill()
        self.cleaned(proc, keep)

    def test_timeout_waiting_for_computer_confirmation(self):
        proc = self.start(2)
        self.open("claim").sendall(PUBLIC + b"\n")
        self.assertTrue(select.select([proc.stdout], [], [], 3)[0])
        self.cleaned(proc)

    def test_reject_and_replay(self):
        proc = self.start()
        self.claim(proc, False)
        self.cleaned(proc)
        with self.assertRaises(OSError):
            self.open("claim")

    def test_disconnect_before_confirm(self):
        proc = self.start()
        first = self.open("claim")
        first.sendall(PUBLIC + b"\n")
        first.close()
        self.cleaned(proc)

    def test_bad_key_has_no_options_or_newline_injection(self):
        proc = self.start()
        bad = self.open("claim")
        bad.sendall(b"no-pty " + PUBLIC + b"\nmalformed\n")
        self.cleaned(proc)

    def test_second_login_missing(self):
        proc = self.start()
        self.claim(proc).close()
        self.cleaned(proc)

    def test_storage_failure(self):
        proc = self.start()
        self.claim(proc)
        second = self.open("verify")
        second.sendall(b"PROVE\n")
        self.assertEqual(second.recv(5), b"SAVE\n")
        second.close()
        self.cleaned(proc)

    def test_deadline_after_approval_cleans_verification_entry(self):
        proc = self.start(3)
        self.claim(proc)
        self.cleaned(proc)

    def test_sigkill_and_unrelated_edit(self):
        proc = self.start()
        with self.keys.open("ab") as file:
            file.write(b"# concurrent edit\n")
        proc.kill()
        self.cleaned(proc, ORIGINAL + b"# concurrent edit\n")

    def test_sigkill_after_approval(self):
        proc = self.start()
        self.claim(proc)
        proc.kill()
        self.cleaned(proc)

    def test_two_overlapping_sessions_are_independent(self):
        first = self.start()
        old = self.folder
        second = self.start()
        first.kill()
        first.wait(timeout=4)
        for _ in range(100):
            if not old.exists():
                break
            time.sleep(0.03)
        self.assertFalse(old.exists())
        self.assertEqual(self.keys.read_bytes().count(b"argus-pair-temp-"), 1)
        self.assertIn(self.sid.encode(), self.keys.read_bytes())
        second.kill()
        self.cleaned(second)

    def test_refuses_symlink_and_wrong_marker(self):
        self.keys.unlink()
        target = self.home / "other"
        target.write_bytes(ORIGINAL)
        self.keys.symlink_to(target)
        with self.assertRaises(ValueError):
            API["clean"](self.root, "a" * 32)
        self.assertEqual(target.read_bytes(), ORIGINAL)
        with self.assertRaises(ValueError):
            API["session_dir"](self.root, "../outside")


if __name__ == "__main__":
    unittest.main()
