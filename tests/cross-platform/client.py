"""Control only our two disposable vaults. Never send commands to a default ADB device."""

import contextlib
import json
import os
import secrets
import subprocess
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = Path(os.environ["INK_LAB_ROOT"])
PHONE = "/sdcard/Documents/InkLab"
DESK = ROOT / "Desktop"
MAIL = ".obsidian/plugins/ink-lab/"
OUT = Path(os.environ.get("INK_LAB_OUT", ROOT))
SERIAL = "emulator-5586"


def adb(*args, timeout=20):
    return subprocess.check_output(
        ["adb", "-s", SERIAL, *args], timeout=timeout, stderr=subprocess.DEVNULL
    )


def wait(fn, seconds=45):
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        result = fn()
        if result:
            return result
        time.sleep(0.25)
    raise TimeoutError(fn.__name__)


def read(side, path):
    if side == "A":
        return adb("exec-out", "cat", PHONE + "/" + path)
    return (DESK / path).read_bytes()


def desktop_port():
    return (ROOT / "host/.config/obsidian/DevToolsActivePort").read_text().splitlines()[0]


@contextlib.contextmanager
def settings_viewport():
    # Obsidian 1.16.2 renders Linux settings in a separate about:blank window.
    desktop("settings")
    with subprocess.Popen(["node", HERE / "capture.mjs", desktop_port(), "--viewport", "settings"]) as child:
        try:
            yield
        finally:
            child.terminate()


def capture(name, side="A", target="main"):
    dest = OUT / (name + ".png")
    if side == "A":
        dest.write_bytes(adb("exec-out", "screencap", "-p"))
    else:
        subprocess.run(
            ["node", HERE / "capture.mjs", desktop_port(), dest, target], check=True, timeout=15
        )
    assert dest.read_bytes().startswith(b"\x89PNG")


class Client:
    def __init__(self, side):
        self.side = side
        self.boot = None

    def __call__(self, op, *args):
        with (OUT / "steps.log").open("a") as log:
            print(round(time.monotonic(), 2), self.side, op, file=log)
        token = secrets.token_hex(6)
        req = json.dumps({"op": op, "args": args, "id": token, "boot": self.boot})
        if self.side == "A":
            local = ROOT / "send.json"
            local.write_text(req)
            adb("push", str(local), PHONE + "/" + MAIL + "request.json")
        else:
            (DESK / MAIL / "request.json").write_text(req)

        def response():
            try:
                r = json.loads(read(self.side, MAIL + "response.json"))
                return r if r.get("id") == token else None
            except (ValueError, FileNotFoundError):
                return None

        r = wait(response)
        self.boot = r["boot"]
        if "error" in r:
            raise RuntimeError(self.side, op, r["error"])
        return r.get("data")


desktop, android = Client("D"), Client("A")
