#!/usr/bin/python3
"""Test của mem. Chạy: python3 mem/test_mem.py  (không đụng dữ liệu thật)."""
import http.server
import importlib.util
import io
import itertools
import json
import multiprocessing
import os
import random
import shlex
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from contextlib import redirect_stdout
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
MEM = os.path.join(HERE, "mem.py")
spec = importlib.util.spec_from_file_location("mem", MEM)
mem = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mem)


def sh(cwd, *args):
    env = {**os.environ, "GIT_CONFIG_GLOBAL": "/dev/null", "GIT_AUTHOR_NAME": "t", "GIT_AUTHOR_EMAIL": "t@t",
           "GIT_COMMITTER_NAME": "t", "GIT_COMMITTER_EMAIL": "t@t"}
    return subprocess.run(["git", "-c", "protocol.file.allow=always", "-c", "init.defaultBranch=main", *args],
                          cwd=cwd, env=env, check=True, capture_output=True, text=True).stdout.strip()


def commit(cwd, name, text="x\n"):
    with open(os.path.join(cwd, name), "a") as f:
        f.write(text)
    sh(cwd, "add", name)
    sh(cwd, "commit", "-qm", name)
    return sh(cwd, "rev-parse", "HEAD")


class FakeHindsight(http.server.BaseHTTPRequestHandler):
    """Đủ hành vi mà mem dựa vào: ghi đè theo document_id, operation, recall."""
    docs, ops, posts, mode = {}, {}, [], "ok"

    def log_message(self, *a):
        pass

    def out(self, code, body):
        raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        cls, parts = type(self), self.path.split("?")[0].strip("/").split("/")
        if len(parts) == 3:
            return self.out(200, {"banks": [{"bank_id": "b"}]})
        if parts[3] != "b":
            return self.out(404, {"detail": "Bank not found"})
        if parts[4] == "documents":
            return self.out(200, {"items": [{"id": i, "created_at": "2030-01-01"} for i in cls.docs]})
        return self.out(200, cls.ops.get(parts[5], {"status": "not_found"}))

    def do_POST(self):
        cls, parts = type(self), self.path.strip("/").split("/")
        body = json.loads(self.rfile.read(int(self.headers["content-length"])))
        if parts[-1] == "recall":
            return self.out(200, {"results": cls.recall_results})
        cls.posts.append((parts[3], body))
        op = body["operation_id"]
        if cls.mode == "fail":
            cls.ops[op] = {"status": "failed", "error_message": "LLM hết hạn mức"}
        else:
            cls.ops[op] = {"status": "completed"}
            for it in body["items"]:
                cls.docs[it["document_id"]] = it
        if cls.mode == "drop":  # máy chủ đã nhận nhưng mất phản hồi
            self.close_connection = True
            return self.connection.close()
        return self.out(200, {"success": True, "operation_id": op})

    recall_results = [
        {"text": "Chọn A vì B", "occurred_start": "2026-12-20T00:00:00Z", "document_id": "wm:P:chu-de"},
        {"text": "Chọn A vì B", "mentioned_at": "2026-12-21T00:00:00Z"},
        {"text": "dài " * 3000, "mentioned_at": "2026-12-21T00:00:00Z"},
        {"text": "Mục sau mục dài", "mentioned_at": "2026-12-22T00:00:00Z"}]


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="mem-test-")
        self.addCleanup(self.tmp.cleanup)
        t = os.path.realpath(self.tmp.name)
        self.t = t
        self.env = {"MEM_DB": f"{t}/state/mem.db", "MEM_REGISTRY": f"{t}/projects.json",
                    "MEM_PASEO_HOME": f"{t}/paseo", "MEM_AGENT": "claude", "CLAUDE_CODE_SESSION_ID": "s1",
                    "GIT_CONFIG_GLOBAL": "/dev/null"}
        self.saved = {k: os.environ.get(k) for k in [*self.env, "PASEO_AGENT_ID", "MEM_HINDSIGHT_URL"]}
        self.addCleanup(self.restore)
        os.environ.pop("PASEO_AGENT_ID", None)
        os.environ.update(self.env)
        # Remote, repo gốc có submodule, và worktree của cả hai nằm ngoài dự án.
        os.makedirs(f"{t}/up")
        for name in ("sub", "root"):
            sh(t, "init", "-q", "--bare", f"up/{name}.git")
        sh(t, "clone", "-q", "up/sub.git", "seed")
        commit(f"{t}/seed", "s.txt")
        sh(f"{t}/seed", "push", "-q", "origin", "HEAD:develop")
        sh(t, "clone", "-q", "up/root.git", "P")
        self.root = f"{t}/P"
        commit(self.root, "a.txt")
        sh(self.root, "submodule", "add", "-q", "-b", "develop", "--name", "api", f"{t}/up/sub.git", "src/api")
        sh(self.root, "commit", "-qm", "sub")
        sh(self.root, "push", "-q", "origin", "HEAD:main")
        sh(self.root, "fetch", "-q")
        self.sub = f"{self.root}/src/api"
        with open(f"{t}/projects.json", "w") as f:
            json.dump({"projects": [
                {"name": "P", "root": self.root, "bank": "b", "graph": self.root,
                 "main": {".": "origin/main", "api": "origin/develop"}},
                {"name": "Pcon", "root": f"{self.root}-con", "bank": "x"}]}, f)

    def restore(self):
        for k, v in self.saved.items():
            os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)

    def ctx(self, cwd=None, client="claude-code"):
        place = mem.Place(cwd or self.root)
        return place, mem.Identity(place, client)

    def agent(self, aid, cwd, provider, status="running", **labels):
        d = f"{self.t}/paseo/agents/{cwd.strip('/').replace('/', '-')}"
        os.makedirs(d, exist_ok=True)
        with open(f"{d}/{aid}.json", "w") as f:
            json.dump({"id": aid, "cwd": cwd, "provider": provider, "lastStatus": status,
                       "labels": {k.replace("_", "/"): v for k, v in labels.items()}}, f)


class Projects(Base):
    def test_worktree_va_submodule(self):
        sh(self.root, "worktree", "add", "-q", f"{self.t}/wt/goc", "-b", "w1")
        sh(self.sub, "worktree", "add", "-q", f"{self.t}/wt/con", "-b", "w2")
        os.makedirs(f"{self.root}/sau/hon")
        os.makedirs(f"{self.root}-con")
        os.makedirs(f"{self.t}/la")
        for cwd, name, repo in ((self.root, "P", "."), (f"{self.root}/sau/hon", "P", "."), (self.sub, "P", "api"),
                                (f"{self.t}/wt/goc", "P", "."), (f"{self.t}/wt/con", "P", "api"),
                                (f"{self.root}-con", "Pcon", ".")):
            p = mem.Place(cwd)
            self.assertEqual((p.name, p.repo), (name, repo), cwd)
        self.assertIsNone(mem.Place(f"{self.t}/la").project)

    def test_thu_muc_da_xoa(self):
        gone = f"{self.t}/gone"
        os.makedirs(gone)
        r = subprocess.run(["sh", "-c", f"cd {gone} && rmdir {gone} && exec {MEM} resume"],
                           capture_output=True, text=True, env={**os.environ, "PWD": gone})
        self.assertEqual(r.returncode, 0, r.stderr)


    def test_dang_ky_du_an(self):
        def reg(*args):
            return subprocess.run([MEM, "register", *args], capture_output=True, text=True)

        def table():
            with open(self.env["MEM_REGISTRY"], encoding="utf-8") as f:
                return json.load(f)
        before = table()
        self.assertIn("đã có", reg(self.sub).stdout)
        self.assertEqual(table(), before)
        # Dự án mới có submodule và một repo lồng không có remote; đăng ký từ worktree của nó.
        new = f"{self.t}/Dự_Án.Mới"
        sh(self.t, "clone", "-q", "--recurse-submodules", "-b", "main", "up/root.git", new)
        sh(new, "remote", "set-head", "origin", "main")
        sh(f"{new}/src/api", "remote", "set-head", "origin", "develop")
        sh(new, "init", "-q", "libs/le")
        os.makedirs(f"{new}/node_modules/x")
        sh(new, "init", "-q", "node_modules/x")
        sh(new, "worktree", "add", "-q", f"{self.t}/wt/moi", "-b", "w3")
        r = reg(f"{self.t}/wt/moi")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("chưa biết nhánh chính của libs/le", r.stdout)
        after = table()
        self.assertEqual(after["projects"][:-1], before["projects"])
        self.assertEqual(after["projects"][-1], {
            "name": "Dự_Án.Mới", "root": new, "bank": "d-n-m-i", "graph": new,
            "main": {".": "origin/main", "api": "origin/develop"}})
        self.assertEqual(mem.Place(f"{self.t}/wt/moi").project["bank"], "d-n-m-i")
        # Trùng bank với dự án khác thì từ chối và không đổi bảng.
        os.makedirs(f"{self.t}/khac/X")
        r = reg(f"{self.t}/khac/X")
        self.assertEqual(r.returncode, 1)
        self.assertIn("đang thuộc dự án Pcon", r.stderr)
        self.assertEqual(table(), after)

    def test_dang_ky_khi_chua_co_bang(self):
        os.environ["MEM_REGISTRY"] = f"{self.t}/moi/projects.json"
        r = subprocess.run([MEM, "register", self.root], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(mem.Place(self.sub).project["bank"], "p")


class Identities(Base):
    A, B = "11111111-aaaa", "22222222-bbbb"

    def test_paseo_va_ade(self):
        self.agent(self.A, self.root, "claude/x")
        os.environ["PASEO_AGENT_ID"] = self.A
        self.assertEqual(self.ctx()[1].thread, f"pa:{self.A}")
        self.agent(self.A, self.root, "claude/x", ade_run="ade-r-1", ade_task="task-2", ade_role="executor")
        w = self.ctx()[1]
        self.assertEqual((w.thread, w.author), ("ade:ade-r-1:task-2", "claude/executor#11111111"))

    def test_opencode_khong_tin_bien_moi_truong(self):
        self.agent(self.A, f"{self.t}/up", "claude/x", ade_run="ade-khac", ade_task="t")
        os.environ.update(PASEO_AGENT_ID=self.A, MEM_AGENT="opencode")
        self.assertEqual(self.ctx()[1].thread, f"dir:{self.root}")
        self.agent(self.B, self.root, "opencode", ade_run="ade-r-1", ade_task="task-2")
        self.assertEqual(self.ctx()[1].thread, "ade:ade-r-1:task-2")
        self.agent("33333333-cccc", self.root, "opencode")  # hai ứng viên: không đoán
        self.assertEqual(self.ctx()[1].thread, f"dir:{self.root}")

    def test_ngoai_paseo(self):
        self.assertEqual(self.ctx()[1].thread, "cc:s1")
        os.environ["MEM_AGENT"] = ""
        self.assertEqual(self.ctx(client=None)[1].thread, f"dir:{self.root}")
        self.assertEqual(self.ctx(client="opencode")[1].agent, "opencode")


class Notes(Base):
    def note(self, s, kind, text, **kw):
        return mem.add_note(s, *self.ctx(kw.pop("cwd", None)), kind, text, **kw)

    def test_ghi_doc_thay_the_va_danh_dau_cu(self):
        with mem.Store() as s:
            a = self.note(s, "next", "Làm bước 1")
            b = self.note(s, "next", "Làm bước 2", supersedes=a)
            self.note(s, "finding", "a.txt có một dòng", files=["a.txt"])
            out = mem.resume(s, *self.ctx())
            self.assertIn(f"[#{b}] Làm bước 2", out)
            self.assertNotIn("bước 1", out)
            self.assertNotIn("⚠", out)
            with open(f"{self.root}/a.txt", "a") as f:
                f.write("thêm\n")
            out = mem.resume(s, *self.ctx())
            self.assertIn("⚠ file đã đổi sau ghi chú: a.txt", out)
            self.assertIn("File đang sửa (git):\n- a.txt", out)
            self.assertEqual(len(s.q("SELECT * FROM notes")), 3)  # không xoá dòng cũ

    def test_dau_vao_xau(self):
        with mem.Store() as s:
            for kind, text, msg in (("xyz", "a", "kind"), ("next", "  ", "trống"), ("next", "đ" * 601, "1202 byte"),
                                    ("finding", "password=Sieu4Mat5Khau", "mật khẩu"),
                                    ("finding", "khoá ghp_" + "a1B2" * 6, "khoá")):
                with self.assertRaisesRegex(mem.MemError, msg):
                    self.note(s, kind, text)
            with self.assertRaisesRegex(mem.MemError, "#99"):
                self.note(s, "next", "a", supersedes=99)
            self.assertEqual(s.one("SELECT COUNT(*) FROM notes")[0], 0)
            self.note(s, "next", "x" * 1200)
            self.note(s, "finding", "Đặt token=ODOO_ERP_SCHEDULER_TOKEN và password=$DB_PASS trong .env")

    def test_khoi_tom_tat_luon_du_nho(self):
        rnd = random.Random(7)
        os.makedirs(f"{self.root}/" + "thu-muc-rat-dai" * 8)
        for i in range(40):
            open(f"{self.root}/file-chua-commit-{i}-{'x' * 60}", "w").close()
        with mem.Store() as s:
            for i in range(120):
                n = rnd.choice([1, 40, 300, 599])
                self.note(s, rnd.choice(mem.KINDS), "".join(rnd.choice("aă đ漢😀\n") for _ in range(n // 2)) + "z",
                          files=["a.txt"] if i % 5 == 0 else None)
                for sec, cap in mem.LIMITS.items():
                    if sec != "task":
                        size = len(mem.resume(s, *self.ctx(), sec).encode())
                        self.assertLessEqual(size, cap, f"{sec} sau {i + 1} ghi chú")
            self.assertIn("mục chưa hiện", mem.resume(s, *self.ctx()))

    def test_thay_luong_truoc_o_cung_thu_muc(self):
        with mem.Store() as s:
            self.note(s, "handoff", "Còn phần B chưa làm")
            os.environ["CLAUDE_CODE_SESSION_ID"] = "s2"
            out = mem.resume(s, *self.ctx())
            self.assertIn("cc:s1", out)
            self.assertIn("Còn phần B chưa làm", out)
            self.assertIn("Còn phần B", mem.resume(s, *self.ctx(), "all", "cc:s1"))
            self.assertNotIn("phần B", mem.resume(s, *self.ctx(self.sub)))  # worktree khác thì không
            os.makedirs(f"{self.root}-con")
            with self.assertRaisesRegex(mem.MemError, "thuộc dự án P"):
                mem.resume(s, *self.ctx(f"{self.root}-con"), "all", "cc:s1")

    def test_task_ade(self):
        os.makedirs(f"{self.t}/paseo/ade-runs")
        with open(f"{self.t}/paseo/ade-runs/ade-r-1.json", "w") as f:
            json.dump({"id": "ade-r-1", "status": "executing", "title": "T", "tasksPlan": [
                {"id": "task-1", "title": "Một", "acceptanceCriteria": ["đạt X"], "description": "ề" * 9000}]}, f)
        with mem.Store() as s:
            out = mem.resume(s, *self.ctx(), "task", "ade:ade-r-1:task-1")
            self.assertIn("- đạt X", out)
            self.assertLessEqual(len(out.encode()), 6144)
            self.assertIn("không thuộc run ADE", mem.resume(s, *self.ctx(), "task"))
            self.assertIn("không thuộc run", mem.resume(s, *self.ctx(), "task", "ade:../../etc:x"))


def hammer(args):
    env, root, who, count = args
    os.environ.update(env, CLAUDE_CODE_SESSION_ID=f"p{who}")
    place = mem.Place(root)
    ident = mem.Identity(place, "claude-code")
    got = []
    for i in range(count):
        with mem.Store() as s:  # mở lại mỗi lần, như nhiều tiến trình ngắn
            got.append(mem.add_note(s, place, ident, "finding", f"p{who}-{i}"))
            mem.gc(s)
    return got


class Concurrency(Base):
    def test_15_tien_trinh_200_ghi_chu(self):
        jobs = [(self.env, self.root, w, 200) for w in range(15)]
        with multiprocessing.get_context("spawn").Pool(15) as pool:
            ids = [i for part in pool.map(hammer, jobs, chunksize=1) for i in part]
        self.assertEqual(len(set(ids)), 3000)
        with mem.Store() as s:
            rows = {r["text"] for r in s.q("SELECT text FROM notes")}
            self.assertEqual(rows, {f"p{w}-{i}" for w in range(15) for i in range(200)})
            self.assertEqual(s.one("PRAGMA integrity_check")[0], "ok")
        self.assertEqual(os.stat(self.env["MEM_DB"]).st_mode & 0o077, 0)


class Expiry(Base):
    def test_don_het_han(self):
        with mem.Store() as s:
            p, w = self.ctx()
            nid = mem.add_note(s, p, w, "decision", "giữ vì đang chờ")
            mem.add_note(s, p, w, "next", "sẽ bị xoá")
            mem.close(s, p, w, "done", "xong", [{"note": nid, "topic": "chu-de", "why": "vì"}])
            old = mem.now() - 15 * mem.DAY
            s.db.execute("UPDATE threads SET closed=?", (old,))
            mem.gc(s, force=True)
            self.assertEqual([r["id"] for r in s.q("SELECT id FROM notes")], [nid])
            s.db.execute("UPDATE promos SET created=?", (mem.now() - 31 * mem.DAY,))
            mem.gc(s, force=True)
            self.assertEqual(s.one("SELECT state FROM promos")[0], "expired")
            self.assertEqual(s.q("SELECT * FROM notes") + s.q("SELECT * FROM threads"), [])
            mem.add_note(s, p, w, "next", "mới")
            s.db.execute("UPDATE threads SET last=?", (mem.now() - 80 * mem.HOUR,))
            self.assertIn("CŨ", mem.resume(s, p, w))
            s.db.execute("UPDATE threads SET last=?", (old,))
            mem.gc(s, force=True)
            self.assertEqual(s.one("SELECT status FROM threads")[0], "closed")
            for d in range(5):
                open(f"{self.t}/state/backup/mem-2026010{d}.db", "w").close()
            mem.gc(s, force=True)
            self.assertEqual(len(os.listdir(f"{self.t}/state/backup")), 3)

    def test_dong_theo_run_ade(self):
        os.makedirs(f"{self.t}/paseo/ade-runs")
        with mem.Store() as s:
            with s.tx():
                s.touch("ade:ade-r-9:t", "P", self.root, "ade-r-9")
            for status, want in (("executing", "open"), ("canceled", "closed")):
                with open(f"{self.t}/paseo/ade-runs/ade-r-9.json", "w") as f:
                    json.dump({"status": status}, f)
                mem.gc(s, force=True)
                self.assertEqual(s.one("SELECT status FROM threads")[0], want)


class Promotion(Base):
    def setUp(self):
        super().setUp()
        FakeHindsight.docs, FakeHindsight.ops, FakeHindsight.posts, FakeHindsight.mode = {}, {}, [], "ok"
        srv = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeHindsight)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        os.environ["MEM_HINDSIGHT_URL"] = f"http://127.0.0.1:{srv.server_port}"
        os.environ["MEM_AGENT"] = ""

    def offer(self, text="Chọn A", topic="chu-de", cwd=None, sid="s1"):
        os.environ["CLAUDE_CODE_SESSION_ID"] = sid
        with mem.Store() as s:
            p, w = self.ctx(cwd)
            nid = mem.add_note(s, p, w, "decision", text)
            mem.close(s, p, w, "done", "xong", [{"note": nid, "topic": topic, "why": "vì B"}])
            return s.one("SELECT id FROM promos WHERE note=?", nid)[0]

    def run_cli(self, *args):
        out = io.StringIO()
        with redirect_stdout(out):
            code = mem.main(["promote", "--wait", "3", *args])
        return code, out.getvalue()

    def state(self, pid):
        with mem.Store() as s:
            r = s.one("SELECT * FROM promos WHERE id=?", pid)
            return mem.merged_state(r, mem.load_registry()["projects"][0])[0]

    def test_gui_va_ghi_de_theo_chu_de(self):
        pid = self.offer()
        self.assertIn("SẴN SÀNG", self.run_cli()[1])
        self.assertIn("BẢN CŨ SẼ BỊ THAY", self.run_cli()[1])
        self.assertEqual(FakeHindsight.posts, [])  # xem thì không ghi
        code, out = self.run_cli("--apply", str(pid))
        self.assertEqual(code, 0, out)
        bank, body = FakeHindsight.posts[0]
        item = body["items"][0]
        self.assertEqual((bank, item["document_id"], item["content"]), ("b", "wm:P:chu-de", "Chọn A\nLý do: vì B"))
        self.assertIn("timestamp", item)
        self.assertEqual(item["metadata"], {"wm": str(pid)})  # Hindsight trích ký ức từ cả metadata
        two = self.offer("Chọn C thay A", sid="s2")
        self.assertEqual(self.run_cli("--apply", str(two))[0], 0)
        self.assertEqual([d["content"] for d in FakeHindsight.docs.values()], ["Chọn C thay A\nLý do: vì B"])
        self.assertEqual(self.run_cli("--apply", str(pid))[0], 1)  # đã xong thì không gửi lại
        self.assertEqual(len(FakeHindsight.posts), 2)

    def test_loi_mat_phan_hoi_va_gioi_han_thu_lai(self):
        pid = self.offer()
        FakeHindsight.mode = "fail"
        for _ in range(mem.MAX_TRIES + 2):
            self.assertEqual(self.run_cli("--apply", str(pid))[0], 1)
        self.assertEqual(len(FakeHindsight.posts), mem.MAX_TRIES)
        self.assertEqual(len({b["operation_id"] for _, b in FakeHindsight.posts}), mem.MAX_TRIES)
        self.assertIn("LLM hết hạn mức", self.run_cli()[1])
        FakeHindsight.mode = "drop"
        two = self.offer("Khác", "chu-de-2", sid="s2")
        self.run_cli("--apply", str(two))
        with mem.Store() as s:
            self.assertEqual(s.one("SELECT state FROM promos WHERE id=?", two)[0], "done")
            self.assertEqual(s.one("SELECT COUNT(*) FROM notes")[0], 2)  # bản gốc còn

    def test_agent_khong_tu_duyet(self):
        pid = self.offer()
        os.environ["MEM_AGENT"] = "claude"
        r = io.StringIO()
        with redirect_stdout(r):
            self.assertEqual(mem.main(["promote", "--apply", str(pid)]), 1)
        self.assertEqual(FakeHindsight.posts, [])

    def test_dieu_kien_da_merge(self):
        wt = f"{self.t}/wt"
        sh(self.root, "worktree", "add", "-q", wt, "-b", "viec")
        open(f"{wt}/moi.txt", "w").close()
        dirty = self.offer("d", "chua-commit", wt, "a")
        self.assertEqual(self.state(dirty), "wait")
        commit(wt, "moi.txt")
        self.assertEqual(self.state(dirty), "wait")          # đã commit, chưa merge
        clean = self.offer("c", "da-commit", wt, "b")
        self.assertEqual(self.run_cli("--apply", str(clean))[0], 1)
        self.assertEqual(FakeHindsight.posts, [])
        commit(self.root, "khac.txt")                          # main đi tiếp rồi rebase nhánh lên
        sh(self.root, "cherry-pick", "viec")
        sh(self.root, "push", "-q", "origin", "HEAD:main")
        self.assertEqual((self.state(clean), self.state(dirty)), ("ok", "ok"))
        commit(wt, "s1.txt")
        commit(wt, "s2.txt")
        squash = self.offer("s", "squash", wt, "c")
        sh(self.root, "merge", "-q", "--squash", "viec")
        sh(self.root, "commit", "-qm", "gop")
        sh(self.root, "push", "-q", "origin", "HEAD:main")
        self.assertEqual(self.state(squash), "wait")
        self.assertEqual(self.run_cli("--apply", str(squash), "--confirm-merged")[0], 0)

    def test_submodule_dung_nhanh_chinh_rieng(self):
        wt = f"{self.t}/wt-sub"
        sh(self.sub, "worktree", "add", "-q", wt, "-b", "viec")
        commit(wt, "x.txt")
        pid = self.offer("x", "trong-sub", wt)
        self.assertEqual(self.state(pid), "wait")
        sh(wt, "push", "-q", "origin", "HEAD:develop")
        sh(self.sub, "worktree", "remove", "--force", wt)      # ADE xoá worktree sau khi xong
        self.assertEqual(self.state(pid), "ok")

    def test_chi_nhan_muc_hop_le(self):
        with mem.Store() as s:
            p, w = self.ctx()
            a = mem.add_note(s, p, w, "next", "n")
            d = mem.add_note(s, p, w, "decision", "d")
            for outcome, item, msg in (
                    ("partial", {"note": d, "topic": "abc", "why": "v"}, "done"),
                    ("done", {"note": a, "topic": "abc", "why": "v"}, "chỉ decision"),
                    ("done", {"note": d, "topic": "Chủ đề", "why": "v"}, "không hợp lệ"),
                    ("done", {"note": d, "topic": "abc", "why": ""}, "trống"),
                    ("done", {"note": 77, "topic": "abc", "why": "v"}, "#77")):
                with self.assertRaisesRegex(mem.MemError, msg):
                    mem.close(s, p, w, outcome, "tt", [item])
            self.assertEqual(s.one("SELECT status FROM threads")[0], "open")  # lỗi thì không đóng

    def test_recall(self):
        out = mem.recall(mem.Place(self.root), "vì sao A")
        self.assertEqual(out.count("Chọn A vì B"), 1)
        self.assertIn("- 2026-12-22 · Mục sau mục dài", out)
        self.assertLessEqual(len(out.encode()), mem.RECALL_BYTES)
        with self.assertRaisesRegex(mem.MemError, "không thuộc dự án"):
            mem.recall(mem.Place(self.t), "x")


class Protocol(Base):
    def talk(self, *msgs):
        r = subprocess.run([MEM, "serve"], cwd=self.root, text=True, capture_output=True, timeout=20,
                           input="\n".join(m if isinstance(m, str) else json.dumps(m) for m in msgs) + "\n")
        self.assertEqual((r.returncode, r.stderr), (0, ""))
        return [json.loads(x) for x in r.stdout.splitlines()]

    def test_hoi_thoai(self):
        def call(i, name, **args):
            return {"jsonrpc": "2.0", "id": i, "method": "tools/call", "params": {"name": name, "arguments": args}}
        r = self.talk({"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": {
                          "protocolVersion": "2025-03-26", "clientInfo": {"name": "claude-code"}}},
                      {"jsonrpc": "2.0", "method": "notifications/initialized"},
                      {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}, "không phải json",
                      call(2, "note", kind="next", text="Việc é"), call(3, "resume"), call(4, "note", kind="next"),
                      call(5, "xoa_het"), {"jsonrpc": "2.0", "id": 6, "method": "resources/list"},
                      call(7, "note", kind="next", text=5))
        by = {m["id"]: m for m in r}
        self.assertEqual(len(r), 9)
        self.assertEqual(by[0]["result"]["protocolVersion"], "2025-03-26")
        self.assertLess(len(json.dumps(by[1]["result"], ensure_ascii=False).encode()), 4096)
        self.assertEqual([t["name"] for t in by[1]["result"]["tools"]], ["resume", "note", "close", "recall"])
        self.assertEqual([t["name"] for t in by[1]["result"]["tools"] if t["annotations"].get("readOnlyHint")],
                         ["resume", "recall"])
        self.assertIn("Việc é", by[3]["result"]["content"][0]["text"])
        for i, bad in ((2, False), (3, False), (4, True), (5, True), (7, True)):
            self.assertEqual(by[i]["result"]["isError"], bad, by[i])
        self.assertEqual(by[6]["error"]["code"], -32601)

    def test_khong_ghi_gi_trong_repo(self):
        subprocess.run([MEM, "note", "next", "a"], cwd=self.root, check=True, capture_output=True)
        self.assertEqual(sh(self.root, "status", "--porcelain"), "")

    def test_kho_hong_thi_bao_loi_khong_sap(self):
        os.makedirs(f"{self.t}/state")
        with open(self.env["MEM_DB"], "w") as f:
            f.write("rác" * 2000)
        r = self.talk({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": "resume"}},
                      {"jsonrpc": "2.0", "id": 2, "method": "ping"})
        self.assertTrue(r[0]["result"]["isError"])
        self.assertEqual(r[1]["result"], {})


class GraphLevel(unittest.TestCase):
    """FP-3: mức đồ thị là hàm thuần của năm cờ, kiểm đủ 32 tổ hợp."""

    def test_fp3_moi_to_hop(self):
        for c, l, i, b, d in itertools.product([False, True], repeat=5):
            got, key = mem.graph_level(c, l, i, b, d), (c, l, i, b, d)
            self.assertEqual(got == "Match", c and l and not b and not d, key)
            self.assertEqual(got == "Error", c and l and b, key)
            self.assertEqual(got == "Estimate", c and not l and not i, key)
            self.assertEqual(got == "Drift", c and l and not b and d, key)
            self.assertEqual(got == "Unknown", (not c) or (c and not l and i), key)
            if not c:
                self.assertEqual(got, "Unknown", key)


class GraphStatus(unittest.TestCase):
    """Phân tích đầu ra porcelain: định dạng từng loại dòng, dòng lạ, mã thoát khớp dòng stale/issue."""

    WS, P = "/ws", "/ws/P"
    OK = (f"workspace\t{WS}\nproject\t{P}\tP\tok\t1700000000\n"
          f"drift\t{P}\tsrc/core\tmain\t0123456789abcdef\t+1/-0 commit\n"
          f"note\t{P}\tignore-changed\n")

    def test_parse_binh_thuong(self):
        r = mem.parse_graph_status(0, self.OK)
        self.assertTrue(r["ok"])
        self.assertEqual(r["workspace"], self.WS)
        self.assertEqual(r["projects"], {self.P})
        self.assertEqual(r["drift"], [(self.P, "src/core", "main", "0123456789abcdef", "+1/-0 commit")])
        self.assertEqual(r["notes"], {self.P: ["ignore-changed"]})

    def test_parse_stale_can_rc1(self):
        r = mem.parse_graph_status(1, f"workspace\t{self.WS}\nproject\t{self.P}\tP\tok\t1\n"
                                      f"stale\t{self.P}\t1700000000\t48\t24\n")
        self.assertTrue(r["ok"])
        self.assertEqual(r["stale"], {self.P: [(48, 24)]})

    def test_parse_sai_ma_thoat(self):
        self.assertFalse(mem.parse_graph_status(0, f"workspace\t{self.WS}\nissue\t{self.P}\tnever-built\n")["ok"])
        self.assertFalse(mem.parse_graph_status(1, self.OK)["ok"])

    def test_parse_dong_la(self):
        head = f"workspace\t{self.WS}\n"
        for text in ("", "project\t/ws/P\tP\tok\t1\n", head + "foo\tbar\n",
                     head + f"drift\t{self.P}\tsrc\tmain\tabc\n",
                     head + f"project\t{self.P}\tP\tok\t1\nworkspace\t{self.WS}\n",
                     head + f"project\t{self.P}\tP\tok\tkhong\n",
                     head + f"project\t\tP\tok\t1\n",
                     head + f"stale\t{self.P}\tx\t48\t24\n",
                     head + f"note\t{self.P}\tx\textra\n", head + "\x00\n"):
            self.assertFalse(mem.parse_graph_status(0, text)["ok"], repr(text))

    def test_script_thieu(self):
        self.assertEqual(mem.graph_status("/nonexistent/graph-refresh.sh")["reason"], "script thiếu")


class GraphDoctor(Base):
    """cmd_doctor với script giả (MEM_GRAPH_REFRESH) và Hindsight giả."""

    PROJ = "project\t{A}\tP\tok\t1700000000"

    def setUp(self):
        super().setUp()
        self.set_project(self.root)
        os.makedirs(f"{self.root}/graphify-out", exist_ok=True)
        self.graph = f"{self.root}/graphify-out/graph.json"
        with open(self.graph, "w") as f:
            f.write("{}")
        self.ws = f"{self.t}/ws"
        os.makedirs(self.ws, exist_ok=True)

    def set_project(self, root):
        with open(f"{self.t}/projects.json", "w") as f:
            json.dump({"projects": [{"name": "P", "root": root, "bank": "b", "graph": root, "main": {}}]}, f)

    def fake(self, text, rc=0, script_body=None):
        """Script giả in `text`, thoát `rc` (hoặc chạy `script_body`); mỗi lần gọi ghi calls.log."""
        d = f"{self.t}/fake"
        os.makedirs(d, exist_ok=True)
        data, calls, script = f"{d}/out.txt", f"{d}/calls.log", f"{d}/graph-refresh.sh"
        with open(data, "w", encoding="utf-8") as f:
            f.write(text)
        body = script_body or f"cat {shlex.quote(data)}\nexit {rc}\n"
        with open(script, "w") as f:
            f.write(f"#!/bin/bash\necho \"$*\" >> {shlex.quote(calls)}\n{body}")
        os.environ["MEM_GRAPH_REFRESH"] = script
        self.addCleanup(os.environ.pop, "MEM_GRAPH_REFRESH", None)
        return calls

    def doctor(self):
        with redirect_stdout(io.StringIO()) as out, mock.patch.object(mem, "hindsight", return_value={"banks": []}):
            rc = mem.main(["doctor"])
        return rc, out.getvalue()

    def rows(self, *extra, abs_path=None):
        """Đầu ra porcelain: workspace là self.t; {A} trong dòng là <abs> của dự án P."""
        a = abs_path or self.root
        lines = [f"workspace\t{self.t}"] + list(extra)
        return "".join(r.replace("{A}", a) + "\n" for r in lines)

    DRIFT = "drift\t{A}\tsrc/api\tmain\tabc123def456\t+1/-0 commit"

    def test_chi_drift_mot_dong_tin(self):
        calls = self.fake(self.rows(self.PROJ, self.DRIFT))
        rc, out = self.doctor()
        self.assertEqual(rc, 0)
        self.assertIn("tin   P: lệch commit ở src/api (+1/-0 commit); dựng lại lúc 3 giờ sáng", out)
        self.assertNotIn("khớp commit", out)
        self.assertIn("Không có vấn đề.", out)
        with open(calls) as f:
            self.assertEqual(f.read().splitlines(), ["status --porcelain"])

    def test_nhieu_repo_gom_mot_dong(self):
        self.fake(self.rows(self.PROJ, self.DRIFT,
                            "drift\t{A}\tsrc/core-api\tmain\tfedcba987654\t+124/-0 commit"))
        rc, out = self.doctor()
        self.assertEqual(rc, 0)
        lines = [ln for ln in out.splitlines() if "lệch commit ở" in ln]
        self.assertEqual(len(lines), 1)
        self.assertIn("src/api (+1/-0 commit), src/core-api (+124/-0 commit)", lines[0])

    def test_stale_la_loi_ten_repo_gio_nguong(self):
        self.fake(self.rows(self.PROJ, self.DRIFT, "stale\t{A}\t1700000000\t48\t24"), rc=1)
        rc, out = self.doctor()
        self.assertEqual(rc, 1)
        self.assertIn("LỖI  P: lệch commit quá ngưỡng ở src/api: 48 giờ, ngưỡng 24 giờ", out)

    def test_issue_never_built_giai_thich(self):
        self.fake(self.rows(self.PROJ, "issue\t{A}\tnever-built"), rc=1)
        rc, out = self.doctor()
        self.assertEqual(rc, 1)
        self.assertIn("LỖI  P: chưa từng dựng (never-built)", out)

    def test_build_error_giai_thich(self):
        self.fake(self.rows(self.PROJ, "issue\t{A}\tbuild-error"), rc=1)
        rc, out = self.doctor()
        self.assertEqual(rc, 1)
        self.assertIn("LỖI  P: lần dựng gần nhất lỗi (build-error)", out)

    def test_note_la_tin(self):
        self.fake(self.rows(self.PROJ, "note\t{A}\tignore-changed"))
        rc, out = self.doctor()
        self.assertEqual(rc, 0)
        self.assertIn("tin   P: .graphifyignore đã đổi", out)
        self.assertIn("đồ thị khớp commit", out)

    def test_note_last_attempt(self):
        self.fake(self.rows(self.PROJ, "note\t{A}\tlast-attempt-skipped"))
        rc, out = self.doctor()
        self.assertEqual(rc, 0)
        self.assertIn("lần dựng gần nhất bị bỏ qua", out)

    def test_khong_lech(self):
        self.fake(self.rows(self.PROJ))
        rc, out = self.doctor()
        self.assertEqual(rc, 0)
        self.assertIn("ổn   P: đồ thị khớp commit, dựng", out)
        self.assertIn("Không có vấn đề.", out)

    def test_trong_workspace_thieu_dong_project(self):
        self.fake(self.rows())
        rc, out = self.doctor()
        self.assertEqual(rc, 0)
        self.assertIn("tin   P: không so được commit của đồ thị: status không thấy dự án", out)
        self.assertNotIn("khớp commit", out)

    def test_abs_khac_thi_khong_khop(self):
        self.fake(self.rows(self.PROJ, abs_path=f"{self.t}/khac/P"))
        rc, out = self.doctor()
        self.assertEqual(rc, 0)
        self.assertIn("không so được commit của đồ thị: status không thấy dự án", out)

    def test_graph_thieu_la_loi_va_bo_qua_doi_chieu(self):
        os.remove(self.graph)
        self.fake(self.rows(self.PROJ))
        rc, out = self.doctor()
        self.assertEqual(rc, 1)
        self.assertIn("LỖI  P: không có đồ thị", out)
        self.assertNotIn("khớp commit", out)
        self.assertNotIn("ổn   P: đồ thị", out)

    def test_ngoai_workspace_co_commit_moi(self):
        os.utime(self.graph, (1000, 1000))  # giờ dựng rất cũ: mọi commit đều mới hơn
        n = int(sh(self.root, "rev-list", "--count", "HEAD"))
        self.fake(f"workspace\t{self.ws}\n")
        rc, out = self.doctor()
        self.assertEqual(rc, 0)
        self.assertIn("tin   P: nằm ngoài workspace, ước lượng theo giờ dựng", out)
        self.assertIn(f"khoảng {n} commit mới hơn đồ thị", out)

    def test_ngoai_workspace_khong_co_commit_moi(self):
        future = int(time.time()) + 3600
        os.utime(self.graph, (future, future))
        self.fake(f"workspace\t{self.ws}\n")
        rc, out = self.doctor()
        self.assertEqual(rc, 0)
        self.assertIn("ổn   P: nằm ngoài workspace, ước lượng theo giờ dựng", out)
        self.assertIn("không có commit nào mới hơn đồ thị", out)

    def test_ngoai_workspace_git_loi(self):
        plain = f"{self.t}/plain"
        os.makedirs(f"{plain}/graphify-out")
        with open(f"{plain}/graphify-out/graph.json", "w") as f:
            f.write("{}")
        self.set_project(plain)
        os.utime(f"{plain}/graphify-out/graph.json", (1000, 1000))
        self.fake(f"workspace\t{self.ws}\n")
        rc, out = self.doctor()
        self.assertEqual(rc, 0)
        self.assertIn("tin   P: nằm ngoài workspace, ước lượng theo giờ dựng", out)
        self.assertIn("không đo được: git không đọc được lịch sử commit", out)

    def test_script_thieu_mot_dong_chung(self):
        os.environ["MEM_GRAPH_REFRESH"] = f"{self.t}/khong-co.sh"
        self.addCleanup(os.environ.pop, "MEM_GRAPH_REFRESH", None)
        rc, out = self.doctor()
        self.assertEqual(rc, 0)
        self.assertIn("tin   không so được commit của đồ thị: script thiếu", out)
        self.assertEqual(out.count("không so được commit của đồ thị"), 1)
        self.assertIn("ổn   P: đồ thị dựng", out)
        self.assertNotIn("khớp commit", out)

    def test_thoat_2(self):
        self.fake(self.rows(self.PROJ), rc=2)
        rc, out = self.doctor()
        self.assertEqual(rc, 0)
        self.assertIn("tin   không so được commit của đồ thị: script thoát 2", out)
        self.assertNotIn("khớp commit", out)

    def test_dong_la(self):
        self.fake(self.rows(self.PROJ, "bí-ẩn\t{A}\tx"))
        rc, out = self.doctor()
        self.assertEqual(rc, 0)
        self.assertIn("không so được commit của đồ thị: dòng lạ trong đầu ra status", out)
        self.assertNotIn("khớp commit", out)

    def test_quay_qua_han_dung_ca_nhom_tien_trinh(self):
        # Con của bash (sleep) giữ ống stdout: nếu chỉ giết bash thì chờ tới 30 giây.
        self.fake("", script_body="sleep 30 &\nwait\n")
        start = time.time()
        with mock.patch.object(mem, "GRAPH_TIMEOUT", 1):
            rc, out = self.doctor()
        self.assertLess(time.time() - start, 10)
        self.assertEqual(rc, 0)
        self.assertIn("không so được commit của đồ thị: quá 1 giây", out)

if __name__ == "__main__":
    start = time.time()
    unittest.main(verbosity=1, exit=False, argv=sys.argv)
    print(f"{time.time() - start:.1f}s")
