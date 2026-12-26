#!/usr/bin/env python3
# /// script
# requires-python = ">=3.9"
# dependencies = ["qrcode>=7.4,<9", "cryptography>=42"]
# ///
"""Pair a phone with this OpenSSH account. No TCP listener or resident service."""
import argparse
import base64
import contextlib
import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import secrets
import select
import shlex
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import time

TTL = 120
ED25519 = b"\x00\x00\x00\x0bssh-ed25519\x00\x00\x00\x20"
# sshd can only invoke this small relay. It has no key editing logic, takes
# no client-supplied arguments and needs no Python packages or network port.
RELAY = """import os, select, socket, sys
if os.environ.get('SSH_ORIGINAL_COMMAND') != 'argus-pair-v1':
    sys.exit(1)
os.chdir(os.path.dirname(os.path.abspath(__file__)))
with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
    peer.connect(sys.argv[1])
    while True:
        readable, _, _ = select.select([peer, 0], [], [], 125)
        if not readable:
            break
        if peer in readable:
            data = peer.recv(1024)
            if not data:
                break
            sys.stdout.buffer.write(data)
            sys.stdout.buffer.flush()
        if 0 in readable:
            data = os.read(0, 1024)
            if not data:
                break
            peer.sendall(data)
"""


class Cancelled(Exception):
    pass


def public_blob(value):
    raw = base64.b64decode(value, validate=True)
    if (not raw.startswith(ED25519) or len(raw) != len(ED25519) + 32
            or base64.b64encode(raw) != value):
        raise ValueError("需要标准 Ed25519 公钥。")
    return raw


def fingerprint(file):
    parts = file.read_bytes().split()
    if len(parts) < 2 or parts[0] != b"ssh-ed25519":
        raise ValueError("请提供正在使用的 SSH 主机 Ed25519 公钥文件。")
    digest = hashlib.sha256(public_blob(parts[1])).digest()
    return "SHA256:" + base64.b64encode(digest).decode().rstrip("=")


def check_path(path, directory=False):
    st = path.lstat()
    expected = stat.S_ISDIR if directory else stat.S_ISREG
    if (not expected(st.st_mode) or st.st_uid != os.getuid() or st.st_mode & 0o022
            or (not directory and st.st_nlink != 1)):
        raise ValueError("SSH 目录或授权文件的类型、所有者或权限不安全。")
    return st


def session_dir(root, sid):
    if not re.fullmatch(r"[0-9a-f]{32}", sid):
        raise ValueError("配对标识无效。")
    return root / ("argus-pair-" + sid)


def marker(sid):
    return b" argus-pair-temp-" + sid.encode()


def change(root, sid, *, expected=None, add=None, cleanup=False, deadline=None):
    """Replace only our exact temporary record. Preserve unrelated bytes and edits."""
    folder = session_dir(root, sid)
    check_path(root, True)
    target = root / "authorized_keys"
    fd = os.open(root, os.O_RDONLY)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        try:
            mode = check_path(target).st_mode & 0o777
            before = target.read_bytes()
        except FileNotFoundError:
            mode, before = 0o600, b""
        lines = before.splitlines(keepends=True)
        ours = [line for line in lines if line.startswith(b'restrict,expiry-time="')
                and line.rstrip(b"\r\n").endswith(marker(sid))]
        if not cleanup:
            if ours != ([expected] if expected else []):
                raise Cancelled("临时授权已变化，已取消配对。")
            if not folder.is_dir() or time.time() >= deadline:
                raise TimeoutError
        result = b"".join(line for line in lines if line not in ours)
        if add:
            # Prepend so even an unterminated last line survives cancellation.
            result = add + result
        if result == before:
            return
        tmp_fd, tmp_name = tempfile.mkstemp(dir=root, prefix=".argus-keys-")
        try:
            with os.fdopen(tmp_fd, "wb") as temp:
                os.fchmod(temp.fileno(), mode)
                temp.write(result)
                temp.flush()
                os.fsync(temp.fileno())
            if (target.read_bytes() if target.exists() else b"") != before:
                raise Cancelled("授权文件同时被其他程序修改，请重试。")
            if not cleanup and time.time() >= deadline:
                raise TimeoutError
            os.replace(tmp_name, target)
        finally:
            with contextlib.suppress(FileNotFoundError):
                os.unlink(tmp_name)
    finally:
        os.close(fd)


def clean(root, sid):
    folder = session_dir(root, sid)
    for attempt in range(4):
        try:
            change(root, sid, cleanup=True)
            break
        except (Cancelled, OSError):
            if attempt == 3:
                raise
            time.sleep(0.05)
    if folder.is_symlink():
        return
    for name in ("claim", "verify", "relay.py", "expires"):
        (folder / name).unlink(missing_ok=True)
    with contextlib.suppress(FileNotFoundError):
        folder.rmdir()


def clean_expired(root):
    """Recover abandoned sessions if a reboot stopped both processes."""
    for folder in root.glob("argus-pair-*"):
        match = re.fullmatch(r"argus-pair-([a-f0-9]{32})", folder.name)
        if not match:
            continue
        try:
            check_path(folder, True)
            stamp = folder / "expires"
            if check_path(stamp).st_size > 16:
                continue
            expiry = stamp.read_bytes()
            if not expiry.isdigit() or int(expiry) > time.time():
                continue
        except (FileNotFoundError, ValueError):
            continue
        clean(root, match[1])


def watch(root, sid, expiry):
    # No secrets on argv. Parent death (including SIGKILL) closes the pipe.
    end = time.monotonic() + max(0, min(TTL, expiry - time.time()))
    try:
        print("ready", flush=True)
        while time.time() < expiry and time.monotonic() < end:
            if select.select([0], [], [], min(1, max(0, end-time.monotonic())))[0]:
                break
    finally:
        clean(root, sid)


def remaining(end):
    seconds = end - time.monotonic()
    if seconds <= 0:
        raise TimeoutError
    return seconds


def line(peer, end, limit=160):
    data = bytearray()
    while len(data) <= limit:
        peer.settimeout(remaining(end))
        part = peer.recv(1)
        if not part:
            raise Cancelled("手机已断开。")
        if part == b"\n":
            return bytes(data)
        data.extend(part)
    raise Cancelled("配对请求过长。")


def restricted(folder, phase, expiry, blob, sid):
    utc = datetime.datetime.fromtimestamp(expiry, datetime.timezone.utc)
    cmd = "exec " + " ".join(shlex.quote(x) for x in
                             (sys.executable, "-I", str(folder / "relay.py"), phase))
    if any(ord(c) < 32 for c in cmd):
        raise ValueError("无效的程序路径。")
    cmd = cmd.replace("\\", "\\\\").replace('"', '\\"')
    options = f'restrict,expiry-time="{utc:%Y%m%d%H%M%SZ}",command="{cmd}" '
    return options.encode() + b"ssh-ed25519 " + blob + marker(sid) + b"\n"


@contextlib.contextmanager
def listener(folder, phase):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
        # Relative paths work even with macOS's short sockaddr_un.sun_path.
        cwd = os.getcwd()
        try:
            os.chdir(folder)
            server.bind(phase)
        finally:
            os.chdir(cwd)
        server.listen(1)
        yield server


def accept(server, end, previous=None):
    if previous is not None:
        ready = select.select([server, previous], [], [], remaining(end))[0]
        if previous in ready:
            raise Cancelled("设备验证已中断。")
        if not ready:
            raise TimeoutError
    server.settimeout(remaining(end))
    peer, _ = server.accept()
    server.close()
    return peer


def confirm(peer, end, code):
    print("\n手机和电脑应同时显示  " + code, flush=True)
    print("仅在两端一致且是你自己的手机时输入 yes 并回车。其他输入将取消。", flush=True)
    ready = select.select([peer, sys.stdin], [], [], remaining(end))[0]
    if not ready:
        raise TimeoutError
    if peer in ready or sys.stdin.readline().strip().lower() != "yes":
        raise Cancelled("配对已取消。")


def show(ticket):
    import qrcode
    qr = qrcode.QRCode(border=4, error_correction=qrcode.constants.ERROR_CORRECT_M)
    qr.add_data(json.dumps(ticket, separators=(",", ":")))
    qr.make()
    width = len(qr.get_matrix())
    if os.get_terminal_size().columns <= width:
        raise Cancelled(f"请将终端扩大到至少 {width+1} 列后重试。")
    print("在 Argus 的「连接」页面扫码。两分钟内有效，请勿分享。按 Ctrl+C 取消。")
    qr.print_ascii(tty=True)
    sys.stdout.flush()


def pair(root, host, port, user, pin, display=show, ttl=TTL):
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    if not (re.fullmatch(r"[a-zA-Z0-9_.:][a-zA-Z0-9_.:-]{0,252}", host)
            and re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,63}", user)
            and 1 <= port <= 65535):
        raise ValueError("请检查主机地址、端口和用户名。")
    if root != Path.home() / ".ssh":
        raise ValueError("只允许在当前用户的 SSH 目录配对。")
    root.mkdir(mode=0o700, exist_ok=True)
    check_path(root, True)
    clean_expired(root)
    sid = secrets.token_hex(16)
    folder = session_dir(root, sid)
    expiry = int(time.time()) + ttl
    end = time.monotonic() + (expiry - time.time())
    seed = secrets.token_bytes(32)
    temp = Ed25519PrivateKey.from_private_bytes(seed)
    blob = base64.b64encode(ED25519 + temp.public_key().public_bytes(Encoding.Raw, PublicFormat.Raw))
    guard = subprocess.Popen([sys.executable, "-I", str(Path(__file__).resolve()),
                              "--watch", sid, str(expiry)], stdin=subprocess.PIPE,
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        if not select.select([guard.stdout], [], [], min(5, remaining(end)))[0] or guard.stdout.readline() != b"ready\n":
            raise Cancelled("无法启动清理进程。")
        folder.mkdir(mode=0o700)
        (folder / "expires").write_text(str(expiry), encoding="ascii")
        (folder / "relay.py").write_text(RELAY, encoding="utf-8")
        entry = restricted(folder, "claim", expiry, blob, sid)
        with listener(folder, "claim") as server:
            change(root, sid, add=entry, deadline=expiry)
            display(dict(v="argus-ssh-1", h=host, p=port, u=user, f=pin, id=sid, t=expiry,
                         k=base64.b64encode(seed).decode()))
            with accept(server, end) as peer:
                # Consume the QR before parsing or confirming the submitted public key.
                change(root, sid, expected=entry, deadline=expiry)
                phone = line(peer, end)
                public_blob(phone)
                if phone == blob:
                    raise Cancelled("设备密钥不可复用临时凭据。")
                digest = hashlib.sha256(b"argus-pair-v1:" + sid.encode() + b":" + phone).hexdigest()
                code = "-".join(digest[i:i+4].upper() for i in (0, 4, 8))
                confirm(peer, end, code)
                pending = restricted(folder, "verify", expiry, phone, sid)
                with listener(folder, "verify") as verifier:
                    change(root, sid, add=pending, deadline=expiry)
                    peer.sendall(b"VERIFY\n")
                    # A separate SSH public-key login proves possession. Its
                    # forced command can only contact this second local socket.
                    with accept(verifier, end, peer) as verified:
                        if line(verified, end) != b"PROVE":
                            raise Cancelled("新密钥验证失败。")
                        verified.sendall(b"SAVE\n")
                        if line(verified, end) != b"SAVED":
                            raise Cancelled("手机未保存密钥。")
                        final = b"ssh-ed25519 " + phone + b" argus-device-" + sid.encode() + b"\n"
                        change(root, sid, add=final, expected=pending, deadline=expiry)
                        with contextlib.suppress(OSError):
                            verified.sendall(b"DONE\n")
        print("配对成功。设备标识 argus-device-" + sid, flush=True)
    finally:
        guard.stdin.close()
        try:
            clean(root, sid)
        finally:
            guard.stdout.close()
            guard.wait(timeout=5)


def main():
    os.umask(0o077)
    root = Path.home() / ".ssh"
    if len(sys.argv) == 4 and sys.argv[1] == "--watch":
        watch(root, sys.argv[2], int(sys.argv[3]))
        return
    parser = argparse.ArgumentParser(description="在当前 SSH 账号上配对 Argus")
    parser.add_argument("host", help="手机可达的主机名或 IP")
    parser.add_argument("--port", type=int, default=22)
    parser.add_argument("--host-key", type=Path, default=Path("/etc/ssh/ssh_host_ed25519_key.pub"))
    args = parser.parse_args()
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise Cancelled("请在交互式终端运行，二维码不可重定向。")
    def stop(*_):
        raise Cancelled("配对已取消。")
    for sig in (signal.SIGTERM, signal.SIGHUP):
        signal.signal(sig, stop)
    user = pwd.getpwuid(os.getuid()).pw_name
    print(f"为 {user}@{args.host} 的 SSH 账号添加手机登录密钥，端口 {args.port}。")
    pair(root, args.host, args.port, user, fingerprint(args.host_key))


if __name__ == "__main__":
    try:
        main()
    except (TimeoutError, socket.timeout):
        sys.exit("配对超时，正在清理临时授权。")
    except KeyboardInterrupt:
        sys.exit("配对已取消。")
    except ImportError:
        sys.exit("请通过 uv run scripts/argus_pair.py 主机地址 运行，或安装 qrcode 和 cryptography。")
    except (OSError, ValueError, Cancelled) as exc:
        sys.exit(f"配对未完成。{exc}")
