"""Isolated encrypted transfers, one boot per matrix, no changes to sync stores."""
from client import ROOT, read, wait
from client import android as a
from client import desktop as d
from scenarios import equal, sync, verify_transfer


def exercise_reliability(start, stop):
    for c in (d, a):
        c("close")
        c("bind")
    print("versions", a("status")["version"], d("status")["version"])
    expected = {}
    for i in range(4):
        detailed = i % 2 == 1
        for barrier, marker in [("pause", "partial"), ("reload", "blocked")]:
            path = f"{barrier}{i}.md"
            body = ("upload interrupted\n" * 500 if barrier == "pause" else "must survive reload")
            # Unique body prevents deduplication across trials, with original byte count.
            body = str(i) + body[1:]
            expected[path] = body.encode()
            before = a("status")
            commits = ROOT / "commits"
            n = commits.stat().st_size if commits.exists() else 0
            (ROOT / barrier).touch()
            a("write" if detailed else "unchecked-write", path, body)
            if detailed:
                assert read("A", path) == expected[path], "before upload"
            a("start")
            wait((ROOT / marker).exists, 20)
            if barrier == "pause":
                stop()
                if detailed:
                    assert read("A", path) == expected[path], "after stop"
                (ROOT / barrier).unlink()
                start()
            else:
                assert a("handover")
                (ROOT / barrier).unlink()
            current = a("status")
            assert current["device"] == before["device"] and not current["pending"]
            assert (commits.stat().st_size if commits.exists() else 0) == n
            if detailed:
                assert read("A", path) == expected[path], "before resume"
            sync(a)
            ids = equal(expected)
            assert ids[path] and commits.stat().st_size == n + 1
            verify_transfer(marker, path, expected[path])
            print(i, barrier, "detailed" if detailed else "minimal", "OK")
        path = f"Merge{i}.md"
        d("write", path, "first\nmiddle\nlast\n")
        sync(d)
        fid = sync(a)["ids"][path]
        d("write", path, "Alice\nmiddle\nlast\n")
        a("write" if detailed else "unchecked-write", path, "first\nmiddle\nBob\n")
        if detailed:
            assert read("A", path) == b"first\nmiddle\nBob\n"
        sync(d)
        sync(a)
        expected[path] = b"Alice\nmiddle\nBob\n"
        assert equal(expected)[path] == fid
        assert a("history", fid) == 3
        print(i, "merge OK")
    for body in ("", "not empty", ""):
        a("write", "Blank.md", body)
        expected["Blank.md"] = body.encode()
        assert read("A", "Blank.md") == body.encode()
        sync(a)
        ids = equal(expected)
    assert d("history", ids["Blank.md"]) == 3
