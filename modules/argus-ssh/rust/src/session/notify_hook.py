"""Argus Codex notification hook. No transcript, command or machine data leaves the host."""
import json
import re
import sys
from pathlib import Path
from urllib.request import HTTPRedirectHandler, Request, build_opener

MESSAGES = {
    "Stop": "Codex 本轮已结束，打开 Argus 查看结果。",
    "PermissionRequest": "Codex 请求审批，请在 Argus 中核对。",
    "Test": "测试通知已送达。请在 Codex 中检查通知钩子的授权状态。",
}


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def request_for(settings, kind):
    service, key = settings["service"], settings["key"]
    if not isinstance(key, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,64}", key):
        raise ValueError("invalid key")
    body = MESSAGES[kind]
    if service == "ntfy":
        return Request("https://ntfy.sh/" + key, data=body.encode(),
                       headers={"Title": "Argus",
                                "Content-Type": "text/plain; charset=utf-8"})
    if service == "bark":
        data = json.dumps({"device_key": key, "title": "Argus", "body": body, "group": "Argus"}).encode()
        return Request("https://api.day.app/push", data=data, headers={"Content-Type": "application/json"})
    raise ValueError("invalid provider")


def publish(settings, kind):
    request = request_for(settings, kind)
    with build_opener(NoRedirect()).open(request, timeout=6) as response:
        data = json.loads(response.read(8192))
        if settings["service"] == "bark":
            return data.get("code") == 200
        return data.get("event") == "message" and bool(data.get("id"))


def run():
    try:
        kind = json.load(sys.stdin).get("hook_event_name")
        if kind in ("PermissionRequest", "Stop"):
            cfg = Path(__file__).with_name("settings.json")
            if cfg.is_file():
                publish(json.loads(cfg.read_text(encoding="utf-8")), kind)
    except Exception:
        # Never print a URL, token, hook input or approval decision.
        pass
    print("{}")


if __name__ == "__main__":
    run()
