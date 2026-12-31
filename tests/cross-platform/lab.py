"""Disposable, local-only NixOS integration test."""

import contextlib
import json
import os
import re
import secrets
import shutil
import signal
import socket
import subprocess as sp
import sys
import time
import xml.etree.ElementTree as ET
import zipfile
from pathlib import Path

from client import DESK, HERE, OUT, PHONE, ROOT, adb, capture, wait
from client import android as a
from client import desktop as d

sdk = Path(os.environ["ANDROID_HOME"])
package = "md.obsidian"
children = []
host_only = "--host-io" in sys.argv
previous = os.environ.get("INK_LAB_UPGRADE_FROM")
version = json.loads(Path("manifest.json").read_text())["version"]


def stage_plugin(target):
    if not re.fullmatch(r"\d+\.\d+\.\d+", target):
        raise ValueError("Expected a local numeric release version")
    with zipfile.ZipFile(f"dist/private-ink-{target}.zip") as z:
        for name in ("main.js", "manifest.json", "styles.css"):
            z.extract("private-ink/" + name, ROOT / "stage/.obsidian/plugins")


def launch(name, command, **env):
    with (ROOT / name).open("wb") as log:
        child = sp.Popen(
            command,
            stdout=log,
            stderr=log,
            start_new_session=True,
            env={**os.environ, **env},
        )
    children.append(child)
    return child


def element(label, tap=True):
    def locate():
        try:
            adb("shell", "rm -f /sdcard/ui.xml; uiautomator dump /sdcard/ui.xml")
            tree = ET.fromstring(adb("exec-out", "cat", "/sdcard/ui.xml"))
        except (ET.ParseError, sp.SubprocessError):
            return
        # On a busy host the API 35 emulator can show system dialogs at boot.
        if label == "Create a vault" and any(
            el.get("text") == "System UI isn't responding" for el in tree.iter("node")
        ):
            for el in tree.iter("node"):
                if el.get("text") == "Wait":
                    x, y, r, b = map(int, re.findall(r"\d+", el.get("bounds")))
                    adb("shell", "input", "tap", str((x + r) // 2), str((y + b) // 2))
                    return
        if label == "Create a vault" and any(
            el.get("text") == "Bluetooth keeps stopping" for el in tree.iter("node")
        ):
            adb("shell", "input", "keyevent", "BACK")
            return
        # A force-stop just after vault creation can leave the recovery screen.
        # Only reopen the exact disposable vault, then wait for the trust prompt.
        if label == "Trust author and enable plugins":
            nodes = {el.get("text"): el for el in tree.iter("node")}
            if "InkLab" in nodes and "Open vault" in nodes and label not in nodes and any(
                "didn't finish opening" in (text or "") for text in nodes
            ):
                x, y, r, b = map(int, re.findall(r"\d+", nodes["Open vault"].get("bounds")))
                adb("shell", "input", "tap", str((x + r) // 2), str((y + b) // 2))
                return
        for el in tree.iter("node"):
            if label in [el.get(k) for k in ("text", "content-desc", "class")]:
                return map(int, re.findall(r"\d+", el.get("bounds")))

    print("UI", label)
    x, y, r, b = wait(locate, 35)
    if tap:
        adb("shell", "input", "tap", str((x + r) // 2), str((y + b) // 2))


def start():
    a.boot = None
    adb("shell", "am", "start", "-n", "md.obsidian/.MainActivity")


def stop():
    adb("shell", "am", "force-stop", package)


def setup():
    for port in (5586, 5587, 15037, 19725, 19726):
        with socket.socket() as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("127.0.0.1", port))
    sp.run(["adb", "start-server"], check=True)
    launch(
        "boot.log",
        [
            "emulator",
            "@ink",
            "-port",
            "5586",
            "-no-window",
            "-no-audio",
            "-no-boot-anim",
            "-no-snapshot",
            "-no-metrics",
            "-gpu",
            "swiftshader_indirect",
            "-accel",
            "on",
            "-camera-back",
            "none",
            "-camera-front",
            "none",
            "-feature",
            "-Vulkan",
        ],
        LD_LIBRARY_PATH=os.environ["LAB_LIB"],
    )
    server = ["node", "dist/ink.cjs"]
    os.environ.pop("INK_URL", None)
    os.environ.update(INK_DIR=str(ROOT / "db"), INK_PORT="19725")
    key = sp.check_output(server + ["init"], text=True).strip()
    assert len(key) == 43
    launch("server.log", server + ["serve"])
    launch("proxy.log", ["node", HERE / "proxy.mjs"])
    conf = ROOT / "stage/.obsidian"
    plugins = conf / "plugins"
    probe = plugins / "ink-lab"
    probe.mkdir(parents=True)
    if not host_only:
        stage_plugin(version)
        (plugins / "private-ink/data.json").write_text('{"autoSync":false}')
    (conf / "community-plugins.json").write_text(json.dumps(["ink-lab"] if host_only else ["private-ink", "ink-lab"]))
    (probe / "manifest.json").write_text(
        json.dumps(
            {
                "id": "ink-lab",
                "name": "Ink Lab",
                "version": "1.0.0",
                "minAppVersion": "1.13.0",
                "author": "Test",
                "description": "Temporary test harness",
            }
        )
    )
    (probe / "config.json").write_text(
        json.dumps(
            {
                "key": key,
                "password": secrets.token_hex(24),
                "origin": "http://127.0.0.1:19725",
            }
        )
    )
    (probe / "request.json").write_text("{}")
    shutil.copy(HERE / "probe.js.in", probe / "main.js")
    shutil.copytree(conf.parent, DESK)
    host = ROOT / "host"
    profile = host / ".config/obsidian"
    profile.parent.mkdir(parents=True)
    app = Path(shutil.which("obsidian")).resolve().parent / "resources/obsidian.asar"
    temp = sp.check_output(
        ["node", sdk / "launcher/profile.mjs", DESK, app, "1.16.2"], text=True
    ).strip()
    shutil.copytree(temp, profile)
    launch(
        "desktop.log",
        [
            "obsidian",
            "--user-data-dir=" + str(profile),
            "--remote-debugging-port=0",
            "--ozone-platform=headless",
            "--disable-gpu",
        ],
        HOME=str(host),
        XDG_CONFIG_HOME=str(profile.parent),
    )
    adb("wait-for-device", timeout=100)
    wait(lambda: adb("shell", "getprop", "sys.boot_completed").strip() == b"1", 120)
    assert adb("shell", "getprop", "ro.boot.qemu.avd_name").strip() == b"ink"
    assert b"Success" in adb("install", str(sdk / "Obsidian-1.16.2.apk"), timeout=90)
    adb("reverse", "tcp:19725", "tcp:19726")
    adb("shell", "appops", "set", package, "MANAGE_EXTERNAL_STORAGE", "allow")
    start()
    element("Create a vault")
    element("Continue without sync")
    element("android.widget.EditText")
    adb("shell", "input", "text", "InkLab")
    adb("shell", "input", "keyevent", "BACK")
    element("Create a vault")
    element("USE THIS FOLDER")
    element("ALLOW")
    wait(
        lambda: (
            b"ready"
            in adb(
                "shell",
                f"test -f {PHONE}/Welcome.md && test -f {PHONE}/.obsidian/workspace-mobile.json && echo ready || true",
            )
        )
    )
    stop()
    adb("shell", "rm", PHONE + "/Welcome.md")
    if previous:
        stage_plugin(previous)
    adb("push", str(conf), PHONE + "/")
    start()
    element("Trust author and enable plugins")
    if host_only:
        return
    for c in (d, a):
        state = c("status")
        assert state["version"] == (previous if previous and c == a else version) and state["mobile"] == (c == a)
    # The headless default is only 200x150. Keep the screenshot viewport
    # active while measuring layout, including between captures.
    port = (profile / "DevToolsActivePort").read_text().splitlines()[0]
    launch("viewport.log", ["node", HERE / "capture.mjs", port, "--viewport"])
    print("hosts ready")


def run():
    if previous and (host_only or "--reliability" in sys.argv):
        raise ValueError("Use a single version for reliability tests")
    setup()
    if host_only:
        failures = []
        for i in range(4):
            failures.extend(a("host-io", i))
        print("Vault.create / modify / createBinary: 600 each. Mismatches", failures)
        assert not failures, "host write mismatch"
        return
    if "--reliability" in sys.argv:
        from reliability import exercise_reliability
        exercise_reliability(start, stop)
        return
    from scenarios import exercise

    def upgrade():
        stage_plugin(version)
        for name in ("main.js", "manifest.json", "styles.css"):
            path = ".obsidian/plugins/private-ink/" + name
            adb("push", str(ROOT / "stage" / path), PHONE + "/" + path)
        return version

    exercise(start, stop, element, "--smoke" in sys.argv, upgrade if previous else None)
    for child in children:
        if child.poll() is None:
            print(
                child.args[0],
                re.search(r"VmRSS:.*", Path(f"/proc/{child.pid}/status").read_text())[
                    0
                ],
            )
    sp.run(["du", "-sh", ROOT], check=False)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, lambda *_: sys.exit(1))
    t = time.monotonic()
    try:
        run()
        (OUT / "result.txt").write_text("PASS\n")
    except Exception as exc:
        (OUT / "result.txt").write_text("FAIL " + type(exc).__name__ + "\n")
        if children:
            with contextlib.suppress(Exception):
                capture("failure")
        raise
    finally:
        if children:
            with contextlib.suppress(Exception):
                adb("emu", "kill", timeout=4)
            with contextlib.suppress(sp.SubprocessError):
                sp.run(["adb", "kill-server"], timeout=10, check=False)
        for child in reversed(children):
            if child.poll() is None:
                os.killpg(child.pid, signal.SIGTERM)
                try:
                    child.wait(10)
                except sp.TimeoutExpired:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()
        print("elapsed", round(time.monotonic() - t, 1))
