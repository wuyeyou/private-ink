import base64
import json

from client import PHONE, ROOT, adb, capture, read, settings_viewport, wait
from client import android as a
from client import desktop as d


def blank_pdf():
    data = b"%PDF-1.4\n"
    offsets = []
    for i, body in enumerate(
        [
            b"/Type /Catalog /Pages 2 0 R",
            b"/Type /Pages /Kids [3 0 R] /Count 1",
            b"/Type /Page /Parent 2 0 R /MediaBox [0 0 100 100] /Resources << >>",
        ],
        1,
    ):
        offsets.append(len(data))
        data += f"{i} 0 obj\n<< ".encode() + body + b" >>\nendobj\n"
    xref = len(data)
    data += b"xref\n0 4\n0000000000 65535 f \n"
    for pos in offsets:
        data += f"{pos:010d} 00000 n \n".encode()
    return (
        data
        + f"trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    )


def sync(c):
    state = c("sync")
    assert not any(state[k] for k in ("running", "pending", "error")), (
        c.side,
        state["badge"],
    )
    return state


def equal(expected):
    left, right = sync(d), sync(a)
    assert left["files"] == right["files"] == sorted(expected), (
        left["files"],
        right["files"],
    )
    assert left["ids"] == right["ids"]
    for path, content in expected.items():
        mobile, desktop = read("A", path), read("D", path)
        if mobile != content or desktop != content:
            # A second independent read distinguishes ADB stdout problems from
            # divergent vaults. Never convert an observed mismatch into a pass.
            check = ROOT / "check.bin"
            adb("pull", PHONE + "/" + path, str(check))
            raise AssertionError(path, {
                "android_matches": mobile == content,
                "desktop_matches": desktop == content,
                "pull_matches": check.read_bytes() == content,
                "lengths": (len(mobile), len(desktop), len(content)),
            })
    print("verified", sorted(expected))
    return left["ids"]


def verify_transfer(marker, path, expected):
    # This is a test of one new encrypted object per barrier, without dedup.
    mark = json.loads((ROOT / marker).read_text())
    (ROOT / marker).unlink()
    obj = d("object", path, mark["size"])
    print(marker, "plain", len(expected), "cipher", obj["size"], "prefix", mark["size"],
          "revision", obj["revision"], "versions", obj["versions"])
    assert 0 < mark["size"] <= obj["size"]
    assert obj["prefix"] == mark["prefix"] and obj["size"] == len(expected) + 42
    assert obj["versions"] == 1


def exercise(start, stop, element, smoke, upgrade):
    name = "Cross.md"
    first = b"# Private Ink\n\nLinux to Android\n"
    second = first + b"\nAndroid to Linux\n"

    element("去配对", False)
    capture("welcome")
    element("去配对")

    element("配对密钥", False)
    capture("pair")
    a("close")
    desk = d("bind")
    d("write", name, first.decode())
    sync(d)
    phone = a("bind")
    assert (
        desk["vault"]
        and desk["vault"] == phone["vault"]
        and desk["device"] != phone["device"]
    )
    fid = equal({name: first})[name]
    assert fid
    a("write", name, second.decode())
    sync(a)
    expected = {name: second}
    assert equal(expected)[name] == fid
    for c in (a, d):
        c("close")
        c("show", name)
        capture("android" if c == a else "desktop", c.side)
    if smoke:
        return
    more(start, stop, element, expected, name, fid, upgrade)


def more(start, stop, element, expected, name, fid, upgrade):
    def saved():
        try:
            raw = json.loads(
                read("A", ".obsidian/plugins/private-ink/sync-local-v1.json")
            )
            return read("A", name) == expected[new] and any(
                row.get("hash") and row.get("id") == fid and not row["broken"]
                for row in json.loads(raw["payload"])["rows"]
            )
        except ValueError:
            return False

    offline = ROOT / "offline"
    new = "Folder/Moved.md"
    offline.touch()
    expected[new] = expected.pop(name) + b"\nOffline Android\n"
    a("write", name, expected[new].decode())
    wait(saved)
    prior = a("status") if upgrade else None
    stop()
    target = upgrade() if upgrade else None
    d("move", name, new)
    sync(d)
    offline.unlink()
    start()
    current = a("status")
    if prior:
        assert current["version"] == target and prior["version"] != target
        assert all(current[k] == prior[k] for k in ("device", "vault"))
        print("Android upgrade", prior["version"], target)
    sync(a)
    assert equal(expected)[new] == fid
    assert a("history", fid) >= 3
    print("restart + move + history OK")
    expected["pixel.png"] = base64.b64decode(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII="
    )
    expected["test.pdf"] = blank_pdf()
    for path in ("pixel.png", "test.pdf"):
        a("binary", path, base64.b64encode(expected[path]).decode())
    sync(a)
    equal(expected)
    # Force a partial update while unchanged encrypted entries remain.
    pulls = ROOT / "pulls"
    prior_pulls = pulls.read_text()
    before_stats = a("stats")
    expected[new] += b"verified delta\n"
    d("write", new, expected[new].decode())
    sync(d)
    assert equal(expected)[new] == fid
    assert pulls.read_text() == prior_pulls + "D"
    stats = a("stats")
    assert stats["applied"] == before_stats["applied"] + 1
    assert stats["delta"] == before_stats["delta"] + 1 and not stats["invalid"]
    print("Android received encrypted delta OK")
    d("delete", "test.pdf")
    del expected["test.pdf"]
    equal(expected)
    old = a("status")
    for _ in range(3):
        assert a("reload")
        cur = a("status")
        assert all(cur[k] == old[k] for k in ("device", "vault"))
    assert a("stats")["applied"] >= stats["applied"]
    print("reload OK")
    commits = ROOT / "commits"
    before = commits.stat().st_size
    (ROOT / "reload").touch()
    expected["Reload.md"] = b"must survive reload"
    a("write", "Reload.md", expected["Reload.md"].decode())
    assert read("A", "Reload.md") == expected["Reload.md"], "before reload upload"
    a("start")
    wait((ROOT / "blocked").exists, 20)
    assert a("handover")
    (ROOT / "reload").unlink()
    assert a("status")["device"] == old["device"]
    assert commits.stat().st_size == before
    sync(a)
    equal(expected)
    print("Android commit POSTs", commits.stat().st_size - before)
    assert commits.stat().st_size == before + 1
    assert a("history", a("status")["ids"]["Reload.md"]) == 1
    verify_transfer("blocked", "Reload.md", expected["Reload.md"])
    print("reload during upload OK")
    (ROOT / "pause").touch()
    expected["Upload.md"] = b"upload interrupted\n" * 500
    a("write", "Upload.md", expected["Upload.md"].decode())
    assert read("A", "Upload.md") == expected["Upload.md"], "before interrupted upload"
    a("start")
    wait((ROOT / "partial").exists, 20)
    stop()
    assert read("A", "Upload.md") == expected["Upload.md"], "after force-stop"
    (ROOT / "pause").unlink()
    start()
    a("status")
    assert read("A", "Upload.md") == expected["Upload.md"], "after restart before manual sync"
    sync(a)
    equal(expected)
    verify_transfer("partial", "Upload.md", expected["Upload.md"])
    print("partial upload recovered")
    before = commits.stat().st_size
    expected["Retry.md"] = b"commit result unknown"
    (ROOT / "commit").touch()
    a("write", "Retry.md", expected["Retry.md"].decode())
    a("start")
    wait((ROOT / "held").exists, 20)
    sync(d)
    assert read("D", "Retry.md") == expected["Retry.md"]
    stop()
    offline.touch()
    (ROOT / "commit").unlink()
    start()
    a("status")
    state = a("sync")
    print("pending", state["pending"], state["badge"])
    assert state["pending"] and state["badge"] == "pending"
    a("settings")

    element("等待恢复上次同步，请联网后重试", False)
    capture("pending")
    a("close")
    offline.unlink()
    sync(a)
    equal(expected)
    print("Android commit POSTs", commits.stat().st_size - before)
    assert commits.stat().st_size == before + 1
    assert a("history", a("status")["ids"]["Retry.md"]) == 1
    print("pending recovered")
    path = "Merge.md"
    d("write", path, "first\nmiddle\nlast\n")
    sync(d)
    sync(a)
    d("write", path, "Alice\nmiddle\nlast\n")
    a("write", path, "first\nmiddle\nBob\n")
    sync(d)
    sync(a)
    expected[path] = b"Alice\nmiddle\nBob\n"
    equal(expected)
    d("write", path, "Alice\nAAA\nBob\n")
    a("write", path, "Alice\nBBB\nBob\n")
    sync(d)
    result = sync(a)
    copies = set(result["files"]) - set(expected)
    assert len(copies) == 1
    assert " (conflict " in next(iter(copies))
    expected[copies.pop()] = b"Alice\nBBB\nBob\n"
    expected[path] = b"Alice\nAAA\nBob\n"
    equal(expected)
    print("merge + conflict OK")
    a("write", path, "survives delete")
    d("delete", path)
    sync(d)
    sync(a)
    expected[path] = b"survives delete"
    equal(expected)
    a("auto", True)
    offline.touch()
    a("write", "Auto.md", "offline")
    d("write", "Other.md", "online")
    sync(d)
    offline.unlink()
    wait(lambda: read("A", "Other.md") == b"online", 100)
    wait(lambda: "Auto.md" in a("status")["ids"], 60)
    a("auto", False)
    expected.update({"Auto.md": b"offline", "Other.md": b"online"})
    equal(expected)
    print("automatic recovery OK")
    def check_stats(client):
        info = client("diagnostics")
        print("diagnostics", client.side, info)
        assert info["width"] > 0 and info["overflow"] <= 1 and info["rows"] >= 7
        capture("diagnostics-" + client.side, client.side, "settings")
        cleared = client("reset-stats")
        assert not any(cleared[k] for k in ("applied", "bytes", "delta", "full"))
        client("close")

    with settings_viewport():
        check_stats(d)
    check_stats(a)
    for page, label in [
        ("sync-history", "同步历史"),
        ("deleted-files", "已删除的文件"),
    ]:
        assert a("command", page)
        element(label, False)
        capture(page)
        a("close")
    a("settings")
    element("仓库管理", False)
    element("同步完成，有 1 个冲突副本待处理", False)
    capture("conflict")
    capture("settings")
    element("仓库管理")
    element("刷新列表", False)
    capture("vaults")
