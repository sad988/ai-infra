#!/usr/bin/python3
"""Test của mem. Chạy: python3 mem/test_mem.py  (không đụng dữ liệu thật)."""
import contextlib
import datetime
import hashlib
import http.server
import importlib.util
import io
import itertools
import json
import multiprocessing
import os
import random
import socket
import sqlite3
import shlex
import subprocess
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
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
    listings, with_total, delay, verbs = None, True, 0, []  # phân trang (mặc định tắt)

    def log_message(self, *a):
        pass

    def out(self, code, body):
        raw = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def do_GET(self):
        cls = type(self)
        cls.verbs.append("GET")
        url = urllib.parse.urlparse(self.path)
        parts = url.path.strip("/").split("/")
        listings = cls.listings
        if listings is not None:  # chế độ phân trang: nhiều bank, có limit/offset/total
            if len(parts) == 3:
                return self.out(200, {"banks": [{"bank_id": b} for b in listings]})
            if parts[3] not in listings:
                return self.out(404, {"detail": "Bank not found"})
            q = urllib.parse.parse_qs(url.query)
            limit, off = int(q.get("limit", ["200"])[0]), int(q.get("offset", ["0"])[0])
            if cls.delay:
                time.sleep(cls.delay)
            body = {"items": listings[parts[3]][off:off + limit]}
            if cls.with_total:
                body["total"] = len(listings[parts[3]])
            return self.out(200, body)
        if len(parts) == 3:
            return self.out(200, {"banks": [{"bank_id": "b"}]})
        if parts[3] != "b":
            return self.out(404, {"detail": "Bank not found"})
        if parts[4] == "documents":
            return self.out(200, {"items": [{"id": i, "created_at": "2030-01-01"} for i in cls.docs]})
        return self.out(200, cls.ops.get(parts[5], {"status": "not_found"}))

    def do_POST(self):
        cls, parts = type(self), self.path.strip("/").split("/")
        cls.verbs.append("POST")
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


def open_fresh(path):
    """Mở kho mới đồng thời với tiến trình khác (kiểm chuyển WAL khi tạo kho)."""
    with mem.Store(path):
        return True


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
    def test_nhieu_tien_trinh_tao_kho_moi_cung_luc(self):
        # Trước đây PRAGMA journal_mode=WAL có thể báo "database is locked" khi kho còn mới.
        for rnd in range(3):
            path = os.path.join(self.t, f"fresh{rnd}", "mem.db")
            with multiprocessing.get_context("spawn").Pool(15) as pool:
                self.assertEqual(pool.map(open_fresh, [path] * 15, chunksize=1), [True] * 15)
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



# --------------------------------------------------------------------------- #
# mem stats: mốc giờ, bộ đọc transcript (không cần kho hay Hindsight)
# --------------------------------------------------------------------------- #
def ts_at(i):
    return f"2026-12-24T04:00:{i:02d}Z"


def utc_epoch(y, mo, d, h, mi, s):
    return int(datetime.datetime(y, mo, d, h, mi, s, tzinfo=datetime.timezone.utc).timestamp())


def tool_use(tid, name, command=None):
    blk = {"type": "tool_use", "name": name, "input": {}}
    if tid is not None:
        blk["id"] = tid
    if command is not None:
        blk["input"] = {"command": command}
    return blk


def tool_result(tid, text, is_error=None):
    blk = {"type": "tool_result", "tool_use_id": tid, "content": text}
    if is_error is not None:
        blk["is_error"] = is_error
    return blk


def rec_assistant(ts, *blocks, cwd=None):
    r = {"type": "assistant", "message": {"content": list(blocks)}}
    if ts is not None:
        r["timestamp"] = ts
    if cwd is not None:
        r["cwd"] = cwd
    return r


def rec_user(ts, *blocks):
    r = {"type": "user", "message": {"content": list(blocks)}}
    if ts is not None:
        r["timestamp"] = ts
    return r


def line(rec):
    return (json.dumps(rec, ensure_ascii=False) + "\n").encode("utf-8")


class ParseWhen(unittest.TestCase):
    def test_ngay_tran_la_0_gio_gio_may(self):
        self.assertEqual(mem.parse_when("2026-12-24"),
                         int(datetime.datetime(2026, 12, 24).timestamp()))

    def test_iso_z_va_do_lech(self):
        want = utc_epoch(2026, 12, 24, 4, 24, 59)
        self.assertEqual(mem.parse_when("2026-12-24T04:24:59Z"), want)
        self.assertEqual(mem.parse_when("2026-12-24T11:24:59+07:00"), want)
        self.assertEqual(mem.parse_when("2026-12-24T04:24:59.123Z"), want)

    def test_iso_thieu_mui_gio_la_gio_may(self):
        self.assertEqual(mem.parse_when("2026-12-24T11:24:59"),
                         int(datetime.datetime(2026, 12, 24, 11, 24, 59).timestamp()))

    def test_sai_dinh_dang_ném_loi(self):
        for bad in ("", "24/12/2026", "2026-13-01", "hôm qua"):
            with self.subTest(bad=bad), self.assertRaises(ValueError):
                mem.parse_when(bad)


class Walker(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="mem-walk-")
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.realpath(self.tmp.name)

    def touch(self, rel):
        path = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            f.write(b"")

    def test_phan_loai_va_bo_journal(self):
        for rel in ("proj/s1.jsonl",
                    "proj/s1/subagents/agent-a.jsonl",
                    "proj/s1/subagents/workflows/wf/agent-b.jsonl",
                    "proj/s1/subagents/workflows/wf/journal.jsonl",
                    "proj/s1/journal.jsonl",
                    "proj/deep/x/y.jsonl",
                    "top.jsonl",
                    "proj/notes.txt"):
            self.touch(rel)
        got = sorted((os.path.relpath(p, self.root), k, sid)
                     for p, k, sid in mem.iter_transcripts(self.root))
        self.assertEqual(got, [
            ("proj/deep/x/y.jsonl", "khong", "proj/deep/x/y.jsonl"),
            ("proj/s1.jsonl", "chinh", "s1"),
            ("proj/s1/subagents/agent-a.jsonl", "phu", "s1/agent-a.jsonl"),
            ("proj/s1/subagents/workflows/wf/agent-b.jsonl", "phu", "s1/agent-b.jsonl"),
            ("top.jsonl", "khong", "top.jsonl"),
        ])


class Scan(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="mem-scan-")
        self.addCleanup(self.tmp.cleanup)
        self.dir = os.path.realpath(self.tmp.name)
        self.n = 0

    def write(self, *chunks):
        self.n += 1
        path = os.path.join(self.dir, f"s{self.n}.jsonl")
        with open(path, "wb") as f:
            for c in chunks:
                f.write(c if isinstance(c, bytes) else line(c))
        return path

    def test_su_kien_co_ban(self):
        path = self.write(
            rec_assistant(ts_at(0), tool_use("e1", "Edit"), cwd="/w/a"),
            rec_assistant(ts_at(1), tool_use("b1", "Bash", "python3 mem/mem.py note decision x")),
            rec_assistant(ts_at(2), tool_use("n1", "mcp__mem__note"), cwd="/w/b"),
            rec_user(ts_at(3), tool_result("n1", "Đã ghi #41.")),
            rec_user(ts_at(4), tool_result("b1", "Đã ghi #42.")),
            {"type": "system", "subtype": "compact_boundary", "timestamp": ts_at(5)},
        )
        got = mem.scan_transcript(path)
        E = [utc_epoch(2026, 12, 24, 4, 0, i) for i in range(6)]
        self.assertEqual(got["events"], [
            ("tool", E[0], "Edit"),
            ("tool", E[1], "Bash"),
            ("note_call", E[1], "cli", "b1"),
            ("tool", E[2], "mcp__mem__note"),
            ("note_call", E[2], "mcp", "n1"),
            ("note_res", E[3], "n1", 41),
            ("note_res", E[4], "b1", 42),
            ("compact", E[5]),
        ])
        self.assertEqual(got["cwd"], "/w/a")
        self.assertEqual(got["bad_lines"], 0)
        self.assertFalse(got["partial"])

    def test_bash_khong_phai_ghi_chu_khong_tinh(self):
        path = self.write(rec_assistant(ts_at(0), tool_use("x", "Bash", "echo mem note")))
        got = mem.scan_transcript(path)
        self.assertEqual([e[0] for e in got["events"]], ["tool"])

    def test_dong_hong_va_dong_cuoi_ghi_do(self):
        good = rec_assistant(ts_at(0), tool_use("e1", "Edit"))
        path = self.write(
            line(good),
            b'{"type":"assistant","message":{"content":[{"type":"tool_use" hong\n',
            b"rac khong phai json\n",
            line(rec_assistant(ts_at(1), tool_use("e2", "Write"))),
            b'{"type":"assistant","timestamp":"2026-12-24T04:00:09Z","message":{"content":[{"type":"tool_use","id":"zz"',
        )
        got = mem.scan_transcript(path)
        self.assertEqual(got["bad_lines"], 2)
        self.assertTrue(got["partial"])
        self.assertEqual([e[2] for e in got["events"]], ["Edit", "Write"])

    def test_id_lap_va_thieu_id(self):
        path = self.write(
            rec_assistant(ts_at(0), tool_use("d1", "Read")),
            rec_assistant(ts_at(1), tool_use("d1", "Read")),       # lặp trong file
            rec_assistant(ts_at(2), tool_use(None, "Grep"), tool_use(None, "Glob")),
        )
        got = mem.scan_transcript(path)
        self.assertEqual(got["dup_tool_ids"], 1)
        self.assertEqual(got["tool_no_id"], 2)
        self.assertEqual([e[2] for e in got["events"]], ["Read", "Grep", "Glob"])

    def test_ban_sao_trong_api_request_blob_khong_sinh_luot(self):
        blob = {"type": "api-request-blob", "timestamp": ts_at(0),
                "message": {"content": [tool_use("x1", "Edit")]}}
        path = self.write(blob, rec_assistant(ts_at(1), tool_use("x1", "Edit")))
        got = mem.scan_transcript(path)
        self.assertEqual(got["events"], [("tool", utc_epoch(2026, 12, 24, 4, 0, 1), "Edit")])

    def test_thieu_timestamp_lay_moc_gan_nhat(self):
        path = self.write(
            rec_assistant(None, tool_use("a", "Read")),            # chưa có mốc nào
            rec_assistant(ts_at(3), tool_use("b", "Read")),
            rec_assistant(None, tool_use("c", "Edit")),            # lấy mốc của bản ghi trước
        )
        got = mem.scan_transcript(path)
        self.assertEqual(got["no_ts"], 1)
        E3 = utc_epoch(2026, 12, 24, 4, 0, 3)
        self.assertEqual(got["events"], [("tool", E3, "Read"), ("tool", E3, "Edit")])

    def test_ket_qua_lap_chuoi_danh_sach_va_loi(self):
        path = self.write(
            rec_assistant(ts_at(0), tool_use("n1", "mcp__mem__note"), tool_use("n2", "mcp__mem__note"),
                          tool_use("n3", "mcp__mem__note")),
            rec_user(ts_at(1), tool_result("n1", [{"type": "text", "text": "Đã ghi #9."}])),
            rec_user(ts_at(2), tool_result("n1", "Đã ghi #10.")),          # lặp, bỏ qua
            rec_user(ts_at(3), tool_result("n2", "Đã ghi #11.", is_error=True)),
            rec_assistant(ts_at(4), tool_result("n3", "Đã ghi #12.")),      # không phải bản ghi user
        )
        got = mem.scan_transcript(path)
        E = [utc_epoch(2026, 12, 24, 4, 0, i) for i in range(5)]
        res = [e for e in got["events"] if e[0] == "note_res"]
        self.assertEqual(res, [("note_res", E[1], "n1", 9), ("note_res", E[3], "n2", None)])
        self.assertEqual([e for e in got["events"] if e[0] == "note_call" and e[3] == "n3"],
                         [("note_call", E[0], "mcp", "n3")])

    def test_ghi_chu_chua_co_ket_qua_van_thay(self):
        path = self.write(rec_assistant(ts_at(0), tool_use("n1", "mcp__mem__note")))
        got = mem.scan_transcript(path)
        self.assertEqual([e[0] for e in got["events"]], ["tool", "note_call"])
        self.assertFalse(got["partial"])

    def test_nen_nhieu_lan_va_cwd_dau_tien(self):
        path = self.write(
            {"type": "system", "subtype": "compact_boundary", "timestamp": ts_at(0), "cwd": "/a"},
            {"type": "system", "subtype": "compact_boundary", "timestamp": ts_at(1), "cwd": "/b"},
        )
        got = mem.scan_transcript(path)
        self.assertEqual([e[0] for e in got["events"]], ["compact", "compact"])
        self.assertEqual(got["cwd"], "/a")

    def test_file_khong_doc_duoc(self):
        got = mem.scan_transcript(os.path.join(self.dir, "khong-co.jsonl"))
        self.assertEqual(got["unreadable"], 1)
        self.assertEqual(got["events"], [])


# --------------------------------------------------------------------------- #
# mem stats, phần 2: số (a) và (b), mốc G3, kho chỉ đọc
# --------------------------------------------------------------------------- #
B = utc_epoch(2026, 12, 24, 4, 0, 0)


def iso(sec):
    return datetime.datetime.fromtimestamp(sec, datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def T(sec, tid, name="Read", command=None):
    return rec_assistant(iso(sec), tool_use(tid, name, command))


def R(sec, tid, text, err=None):
    return rec_user(iso(sec), tool_result(tid, text, err))


def reads(start, n, prefix):
    return [T(start + i, f"{prefix}{i}") for i in range(n)]


class RateAndG3(unittest.TestCase):
    def test_nguong_20_luot(self):
        self.assertEqual(mem.note_rate([(19, True), (20, False), (25, True)]), (1, 2))
        self.assertEqual(mem.note_rate([(19, True)]), (0, 0))
        self.assertEqual(mem.note_rate([(20, True), (3, True)]), (1, 1))

    def test_them_phien_duoi_20_khong_doi_tu_mau_so(self):
        base = [(30, True), (21, False)]
        self.assertEqual(mem.note_rate(base), mem.note_rate([(5, True)] + base))
        self.assertEqual(mem.note_rate(base), mem.note_rate([(5, False)] + base))

    def test_bon_truong_hop_g3(self):
        e = 1000
        # 1. since < E < until: chưa kết luận, dù tỷ lệ thế nào
        self.assertEqual(mem.g3_verdict(500, 2000, e, 0, 5), mem.G3_NOT_YET)
        # 2. since >= E: đạt khi 30% trở lên
        self.assertEqual(mem.g3_verdict(1000, 2000, e, 3, 10), mem.G3_PASS)
        # 3. since >= E, không ai dùng mem: 0% thật, chưa đạt (không phải None)
        self.assertEqual(mem.g3_verdict(1000, 2000, e, 0, 5), mem.G3_FAIL)
        self.assertEqual(mem.g3_verdict(1000, 2000, e, 2, 10), mem.G3_FAIL)
        # 4. until <= E hoặc chưa có E hoặc mẫu số 0: không đo được
        self.assertIsNone(mem.g3_verdict(0, 1000, e, 3, 10))
        self.assertIsNone(mem.g3_verdict(0, 900, e, 3, 10))
        self.assertIsNone(mem.g3_verdict(0, 2000, None, 3, 10))
        self.assertIsNone(mem.g3_verdict(1000, 2000, e, 0, 0))

    def test_nen_gap(self):
        cases = {
            "C T T E": [("measured", 2)],
            "C E T": [("measured", 0)],
            "C E": [("measured", 0)],
            "C T c": [("recompacted", None)],
            "C T C T E": [("recompacted", None), ("measured", 1)],
            "C c T E": [("recompacted", None)],
            "C T T": [("eof", None)],
            "C": [("eof", None)],
            "C T T c": [("recompacted", None)],
        }
        for seq, want in cases.items():
            with self.subTest(seq=seq):
                self.assertEqual(mem.compaction_gaps(seq.split()), want)
        self.assertEqual(mem.compaction_gaps("c T E".split()), [])

    def test_tong_ba_nhom_bang_so_nen_trong_khoang(self):
        rng = random.Random(7)
        for _ in range(500):
            seq = [rng.choice("TEEC c".replace(" ", "")) for _ in range(rng.randint(0, 25))]
            res = mem.compaction_gaps(seq)
            self.assertEqual(len(res), seq.count("C"))
            self.assertEqual(sum(1 for k, _ in res if k in ("measured", "recompacted", "eof")), len(res))
            for kind, n in res:
                self.assertTrue(n is None or n >= 0)

    def test_trung_vi(self):
        self.assertEqual(mem.median([1, 2, 3, 10]), 2.5)
        self.assertEqual(mem.median([5]), 5)
        self.assertEqual(mem.median([3, 1, 2]), 2)
        self.assertIsNone(mem.median([]))


class Measure(unittest.TestCase):
    """Bộ mẫu: mốc E = B+10 (lượt mcp__mem__note đầu tiên của S1)."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix="mem-measure-")
        self.addCleanup(self.tmp.cleanup)
        self.root = os.path.join(os.path.realpath(self.tmp.name), "projects")
        self.kho_path = os.path.join(os.path.realpath(self.tmp.name), "mem.db")
        self.reg = {"projects": [{"name": "proj1", "root": "/w/proj1"}]}
        self.build()

    def session(self, rel, cwd, records):
        path = os.path.join(self.root, rel)
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, "wb") as f:
            for r in records:
                r.setdefault("cwd", cwd)
                f.write(line(r))
        return path

    def build(self):
        P = "/w/proj1"
        self.session("proj/S1.jsonl", P, [T(B + 10, "m1", "mcp__mem__note"), R(B + 11, "m1", "Đã ghi #1.")]
                     + reads(B + 20, 19, "a"))
        self.session("proj/S2.jsonl", P, [T(B + 100, "m2", "mcp__mem__note"), R(B + 101, "m2", "Đã ghi #2.")]
                     + reads(B + 110, 18, "b"))
        self.session("proj/S3.jsonl", "/other", reads(B + 50, 20, "c"))
        self.session("proj/S4.jsonl", P, [T(B + 200, "c1", "Bash", "python3 mem/mem.py note decision x"),
                                          R(B + 201, "c1", "Đã ghi #5.")] + reads(B + 210, 19, "d"))
        self.session("proj/S5.jsonl", P, [T(B + 300, "c2", "Bash", "mem note finding y"),
                                          R(B + 301, "c2", "Đã ghi #6.")] + reads(B + 310, 19, "e"))
        self.session("proj/S6.jsonl", P, [T(B + 400, "u1", "mcp__mem__note")])
        self.session("proj/S1/subagents/a.jsonl", P, reads(B + 600, 20, "f"))
        self.session("proj/S7.jsonl", P, [{"type": "system", "subtype": "compact_boundary", "timestamp": iso(B + 500)}]
                     + reads(B + 501, 3, "g") + [T(B + 504, "x1", "Edit")])
        self.session("proj/S8.jsonl", P,
                     [{"type": "system", "subtype": "compact_boundary", "timestamp": iso(B + 510)},
                      {"type": "system", "subtype": "compact_boundary", "timestamp": iso(B + 511)}]
                     + reads(B + 512, 1, "h"))
        if os.path.exists(self.kho_path):
            os.remove(self.kho_path)
        con = sqlite3.connect(self.kho_path)
        con.executescript(mem.SCHEMA)
        for nid, author, created, proj in [(1, "claude/a", B + 11, "proj1"),
                                           (5, "claude/a", B + 301, "proj1"),
                                           (6, "claude/a", B + 1301, "proj1"),
                                           (99, "claude/b", B + 50, "proj1")]:
            con.execute("INSERT INTO notes(id,thread,project,kind,text,author,root,created) "
                        "VALUES(?,?,?,?,?,?,?,?)", (nid, "t", proj, "finding", "x", author, "/w/proj1", created))
        con.commit()
        con.close()

    def measure(self, since=B, until=B + 3600, project=None, kho=True, now_ts=None):
        conn = mem.open_kho_ro(self.kho_path) if kho else None
        try:
            return mem.measure_claude(self.root, since, until, project=project, kho=conn,
                                      registry=self.reg, now_ts=now_ts)
        finally:
            if conn is not None:
                conn.close()

    def test_ti_le_phien_chinh_va_phu(self):
        m = self.measure()
        self.assertEqual(m["E"], B + 10)
        self.assertEqual(m["a"]["chinh"]["den"], 4)        # S1, S3, S4, S5; S2 chỉ 19 lượt
        self.assertEqual(m["a"]["chinh"]["num"], 2)        # S1 (MCP), S4 (CLI khớp kho)
        self.assertEqual(m["a"]["chinh"]["value"], 0.5)
        self.assertEqual(m["a"]["chinh"]["with_mem"], 1)
        self.assertEqual(m["a"]["phu"], {"num": 0, "den": 1, "value": 0.0, "reason": None,
                                         "with_mem": 0, "opened_before_E": 0})
        self.assertEqual(m["cli_unverified"], 1)           # S5: kho ghi lệch 1000 giây
        self.assertEqual(m["unlinked"]["sessions_calls_without_result"]["value"], 1)  # S6
        self.assertEqual(m["unlinked"]["claude_notes_not_in_transcripts"]["value"], 1)  # ghi chú #99

    def test_g3_bon_truong_hop_tren_du_lieu_mau(self):
        self.assertEqual(self.measure(since=B)["a"]["g3"], mem.G3_NOT_YET)           # E trong khoảng
        self.assertTrue(self.measure(since=B)["a"]["warning"])
        self.assertEqual(self.measure(since=B + 10)["a"]["g3"], mem.G3_PASS)         # 2/4 = 50%
        self.assertIsNone(self.measure(since=B, until=B + 10)["a"]["g3"])            # until <= E
        self.assertIsNone(self.measure(since=B, until=B + 10)["a"]["chinh"]["value"])
        self.assertEqual(self.measure(since=B, until=B + 10)["a"]["chinh"]["reason"],
                         "mem chưa được gắn trong khoảng đo")
        self.assertIsNone(self.measure(since=B + 3000, until=B + 3600)["a"]["g3"])  # không phiên nào đủ 20

    def test_khong_kho_thi_cli_khong_dem_va_so_khong_do_duoc(self):
        m = self.measure(kho=False)
        self.assertEqual(m["a"]["chinh"]["num"], 1)
        self.assertEqual(m["cli_unverified"], 2)           # S4 và S5 đều không đối chiếu được
        self.assertIsNone(m["unlinked"]["claude_notes_not_in_transcripts"]["value"])
        self.assertIsNotNone(m["unlinked"]["claude_notes_not_in_transcripts"]["reason"])

    def test_loc_du_an(self):
        m = self.measure(project="proj1")
        self.assertEqual(m["a"]["chinh"]["den"], 3)        # S3 (cwd khác) bị loại khỏi mẫu số
        self.assertEqual(m["a"]["chinh"]["num"], 2)
        self.assertEqual(m["unlinked"]["sessions_unknown_project"]["value"], 1)

    def test_nen_nhieu_lan_va_du_lieu_nen(self):
        m = self.measure(now_ts=time.time())
        self.assertEqual(m["b"]["chinh"], 3)               # S7: 3 lượt tool rồi sửa file
        self.assertEqual(m["b"]["n"], 1)
        self.assertEqual(m["b"]["tail"]["chinh"]["recompacted"], 1)   # S8: nén tiếp trước khi sửa
        self.assertEqual(m["b"]["tail"]["chinh"]["eof"], 1)           # S8: hết file, không sửa
        self.assertEqual(m["b"]["tail"]["chinh"]["eof_recent"], 1)
        self.assertIsNone(m["b"]["phu"])

    def test_nen_ngoai_khoang_van_chan_phep_dem(self):
        # Nén ngoài khoảng (sau until) chặn phép đếm của nén trong khoảng.
        self.session("proj/S9.jsonl", "/w/proj1",
                     [{"type": "system", "subtype": "compact_boundary", "timestamp": iso(B + 250)}]
                     + reads(B + 251, 2, "p")
                     + [{"type": "system", "subtype": "compact_boundary", "timestamp": iso(B + 310)}]
                     + [T(B + 315, "q", "Edit")])
        m = self.measure(since=B + 200, until=B + 300)
        self.assertEqual(m["b"]["n"], 0)
        self.assertEqual(m["b"]["tail"]["chinh"]["recompacted"], 1)

    def test_file_cu_van_tinh_E(self):
        # E nằm trong file có mtime cũ hơn since vẫn được tìm thấy (không lọc theo mtime).
        path = self.session("proj/OLD.jsonl", "/w/proj1",
                            [T(B + 5, "o1", "mcp__mem__resume")] + reads(B + 6, 20, "o"))
        os.utime(path, (1_600_000_000, 1_600_000_000))
        m = self.measure(since=B + 10, until=B + 3600)
        self.assertEqual(m["E"], B + 5)
        self.assertEqual(m["a"]["g3"], mem.G3_PASS)        # OLD không đủ 20 lượt trong khoảng; 2/4

    def test_sau_E_khong_ai_dung_mem_thi_0_phan_tram_chua_dat(self):
        with tempfile.TemporaryDirectory(prefix="mem-zero-") as d:
            root = os.path.join(d, "projects")
            p = os.path.join(root, "proj", "Z.jsonl")
            os.makedirs(os.path.dirname(p))
            with open(p, "wb") as f:
                for r in [T(B + 5, "zm", "mcp__mem__resume")] + reads(B + 10, 20, "z"):
                    r["cwd"] = "/w/proj1"
                    f.write(line(r))
            os.utime(p, (1_600_000_000, 1_600_000_000))
            m = mem.measure_claude(root, B + 10, B + 3600, kho=None, registry=self.reg)
            self.assertEqual(m["a"]["chinh"]["value"], 0.0)
            self.assertEqual(m["a"]["g3"], mem.G3_FAIL)

    def test_khong_co_mem_nao(self):
        with tempfile.TemporaryDirectory(prefix="mem-none-") as d:
            root = os.path.join(d, "projects")
            p = os.path.join(root, "proj", "N.jsonl")
            os.makedirs(os.path.dirname(p))
            with open(p, "wb") as f:
                for r in reads(B, 25, "n"):
                    f.write(line(r))
            m = mem.measure_claude(root, B, B + 3600, kho=None, registry=self.reg)
            self.assertIsNone(m["E"])
            self.assertIsNone(m["a"]["chinh"]["value"])
            self.assertIsNone(m["a"]["g3"])

    def test_nut_treo_va_kho_chi_doc(self):
        con = mem.open_kho_ro(self.kho_path)
        self.assertIsNotNone(con)
        with self.assertRaises(sqlite3.OperationalError):
            con.execute("DELETE FROM notes")
        con.close()
        missing = os.path.join(self.tmp.name, "khong-co.db")
        self.assertIsNone(mem.open_kho_ro(missing))
        self.assertFalse(os.path.exists(missing))


# --------------------------------------------------------------------------- #
# mem stats, phần 3: (c), (d), đầu ra, mã thoát, chỉ đọc
# --------------------------------------------------------------------------- #
def closed_port():
    s = socket.socket()
    s.bind(("127.0.0.1", 0))
    port = s.getsockname()[1]
    s.close()
    return port


class StatsSafety(unittest.TestCase):
    """Dữ liệu mẫu của Measure, thêm Hindsight giả có phân trang."""

    def setUp(self):
        self.helper = Measure("test_ti_le_phien_chinh_va_phu")
        self.helper.setUp()
        self.addCleanup(self.helper.doCleanups)
        self.reg = dict(self.helper.reg)
        FakeHindsight.docs, FakeHindsight.ops, FakeHindsight.posts = {}, {}, []
        FakeHindsight.listings, FakeHindsight.with_total, FakeHindsight.delay = None, True, 0
        FakeHindsight.verbs = []
        class Quiet(http.server.ThreadingHTTPServer):
            def handle_error(self, *a):  # bỏ qua khi phía kia đã đóng kết nối (kiểm hết giờ)
                pass
        srv = Quiet(("127.0.0.1", 0), FakeHindsight)
        threading.Thread(target=srv.serve_forever, daemon=True).start()
        self.addCleanup(srv.server_close)
        self.addCleanup(srv.shutdown)
        self.reg["hindsight_url"] = f"http://127.0.0.1:{srv.server_port}"
        self.addCleanup(self.reset_fake)

    def reset_fake(self):
        FakeHindsight.listings, FakeHindsight.with_total, FakeHindsight.delay = None, True, 0

    def build(self, **kw):
        h = self.helper
        return mem.build_stats(h.root, kw.pop("since", B), kw.pop("until", B + 3600),
                               registry=self.reg, kho_path=kw.pop("kho_path", h.kho_path),
                               now_ts=kw.pop("now_ts", B + 3600), **kw)

    def docs(self, n, prefix, marker=None, outside_every=1):
        out = []
        for i in range(n):
            d = {"id": f"{prefix}{i}" if i % outside_every == 0 else f"wm:P:chu-de-{i}",
                 "created_at": "2026-12-24T04:30:00"}  # thiếu múi giờ = UTC
            if marker:
                d["content"] = marker
            out.append(d)
        return out

    def test_phan_trang_450_tai_lieu_co_total(self):
        FakeHindsight.listings = {"tci-pe": self.docs(450, "x"), "memory": []}
        rep = self.build()
        self.assertEqual(rep["c"]["outside_docs"]["value"], 450)
        self.assertFalse(rep["c"]["outside_docs"]["at_least"])
        self.assertEqual(rep["c"]["banks"]["tci-pe"]["outside"], 450)
        self.assertEqual(len(rep["c"]["banks"]["tci-pe"]["ids"]), mem.STATS_LIST_CAP)

    def test_phan_trang_khong_total_lat_den_trang_rong(self):
        FakeHindsight.with_total = False
        FakeHindsight.listings = {"tci-pe": self.docs(450, "y"), "memory": []}
        rep = self.build()
        self.assertEqual(rep["c"]["outside_docs"]["value"], 450)

    def test_cham_tran_thi_ghi_it_nhat(self):
        FakeHindsight.listings = {"tci-pe": self.docs(60, "z")}
        old = mem.STATS_HS_PAGE
        mem.STATS_HS_PAGE = 1
        self.addCleanup(setattr, mem, "STATS_HS_PAGE", old)
        rep = self.build()
        self.assertTrue(rep["c"]["outside_docs"]["at_least"])
        self.assertEqual(rep["c"]["outside_docs"]["value"], 50)
        self.assertTrue(rep["c"]["banks"]["tci-pe"]["capped"])

    def test_bank_ngoai_bang_va_ngoai_duong_chinh(self):
        FakeHindsight.listings = {"b1": [{"id": "wm:P:a", "created_at": "2026-12-24T04:30:00"},
                                         {"id": "mem3-doc-1", "created_at": "2026-12-24T04:30:00"},
                                         {"id": "lạc-1", "created_at": "2026-12-24T04:30:00"},
                                         {"id": "cu", "created_at": "2020-01-01T00:00:00"}],
                                  "zzz": [{"id": "lạc-2", "created_at": "2026-12-24T04:31:00"}]}
        self.reg["projects"] = [{"name": "P", "root": "/x", "bank": "b1"}]
        rep = self.build()
        self.assertEqual(rep["c"]["unknown_banks"]["value"], ["zzz"])
        self.assertEqual(rep["c"]["outside_docs"]["value"], 2)   # lạc-1 (b1), lạc-2 (zzz); cũ bị loại
        self.assertEqual(rep["c"]["banks"]["b1"]["ids"], ["lạc-1"])

    def test_het_tong_han_thi_bank_chua_xong_khong_do_duoc(self):
        FakeHindsight.listings = {"tci-pe": self.docs(450, "w")}
        FakeHindsight.delay = 0.3
        rep = self.build(hs_total=0.5)
        self.assertIsNone(rep["c"]["outside_docs"]["value"])
        self.assertIn("tci-pe", rep["c"]["outside_docs"]["reason"])
        self.assertFalse(rep["c"]["banks"]["tci-pe"]["complete"])

    def test_timeout_moi_luot_khong_qua_5_giay(self):
        seen = []
        real = mem.hindsight

        def spy(registry, method, path, body=None, timeout=20):
            seen.append((method, timeout))
            return real(registry, method, path, body, timeout)
        FakeHindsight.listings = {"tci-pe": self.docs(3, "t")}
        mem.hindsight = spy
        self.addCleanup(setattr, mem, "hindsight", real)
        self.build()
        self.assertTrue(seen)
        self.assertTrue(all(m == "GET" and t <= mem.STATS_HS_CALL for m, t in seen))
        self.assertEqual(FakeHindsight.verbs, ["GET"] * len(FakeHindsight.verbs))

    def test_hindsight_tat_thi_khong_do_duoc_va_van_chay(self):
        self.reg["hindsight_url"] = f"http://127.0.0.1:{closed_port()}"
        rep = self.build()
        self.assertIsNone(rep["c"]["outside_docs"]["value"])
        self.assertIsNone(rep["c"]["unknown_banks"]["value"])
        self.assertTrue(rep["c"]["outside_docs"]["reason"])
        self.assertIsNotNone(rep["a"]["chinh"]["value"])        # phần không cần Hindsight vẫn đo

    def test_ghi_chu_mat_va_het_han(self):
        # MCP #2 xác nhận ở B+101 nhưng không có trong kho
        rep = self.build()
        self.assertEqual(rep["c"]["missing_in_store"]["lost"]["value"], 1)
        self.assertEqual(rep["c"]["missing_in_store"]["lost_pairs"][0]["note"], 2)
        self.assertEqual(rep["c"]["missing_in_store"]["expired_unknown"]["value"], 0)
        rep = self.build(now_ts=B + 40 * 86400)                 # quá 14 ngày: không xác định
        self.assertEqual(rep["c"]["missing_in_store"]["lost"]["value"], 0)
        self.assertEqual(rep["c"]["missing_in_store"]["expired_unknown"]["value"], 1)

    def test_muc_chuyen_len_loi(self):
        con = sqlite3.connect(self.helper.kho_path)
        con.execute("INSERT INTO promos(note,project,topic,why,state,created,updated) "
                    "VALUES(1,'P','t','w','failed',?,?)", (B + 50, B + 50))
        con.execute("INSERT INTO promos(note,project,topic,why,state,created,updated) "
                    "VALUES(5,'P','t','w','failed',?,?)", (B - 9999, B - 9999))  # ngoài khoảng
        con.commit()
        con.close()
        rep = self.build()
        self.assertEqual(rep["c"]["failed_promos"]["value"], [1])

    def test_kho_khong_ton_tai_khong_tao_va_khong_do_duoc(self):
        missing = os.path.join(self.helper.tmp.name, "khong-co", "mem.db")
        rep = self.build(kho_path=missing)
        self.assertFalse(os.path.exists(missing))
        self.assertFalse(os.path.exists(os.path.dirname(missing)))
        self.assertIsNone(rep["d"]["value"])
        self.assertIsNone(rep["c"]["failed_promos"]["value"])
        self.assertEqual(rep["a"]["cli_unverified"]["value"], 2)  # đếm được cả khi không có kho
        self.assertIsNone(rep["c"]["missing_in_store"]["lost"]["value"])

    def test_d_theo_agent_va_loai(self):
        con = sqlite3.connect(self.helper.kho_path)
        con.execute("INSERT INTO notes(thread,project,kind,text,author,root,created) "
                    "VALUES('t','P','decision','x','opencode/z','/w',?)", (B + 100,))
        con.execute("INSERT INTO notes(thread,project,kind,text,author,root,created) "
                    "VALUES('t','P','decision','x','opencode/z','/w',?)", (B - 100,))  # ngoài khoảng
        con.commit()
        con.close()
        d = self.build()["d"]["value"]
        self.assertEqual(d["by_agent"], {"claude": 4, "opencode": 1})
        self.assertEqual(d["by_kind"], {"decision": 1, "finding": 4})

    def test_created_at_loi_duoc_dem_rieng(self):
        FakeHindsight.listings = {"b1": [{"id": "lạc-ngày", "created_at": "không phải ngày"},
                                         {"id": "lạc-ok", "created_at": "2026-12-24T04:30:00"}]}
        self.reg["projects"] = [{"name": "P", "root": "/x", "bank": "b1"}]
        rep = self.build()
        self.assertEqual(rep["c"]["bad_date_docs"]["value"], 1)
        self.assertEqual(rep["c"]["outside_docs"]["value"], 1)     # chỉ lạc-ok, có ngày đọc được

    def test_pham_vi_theo_du_an_chi_dem_bank_cua_du_an(self):
        FakeHindsight.listings = {"b1": [{"id": "lạc-1", "created_at": "2026-12-24T04:30:00"}],
                                  "zzz": [{"id": "lạc-2", "created_at": "2026-12-24T04:30:00"}]}
        self.reg["projects"] = [{"name": "P", "root": "/x", "bank": "b1"},
                                {"name": "Q", "root": "/y"}]
        rep = self.build(project="P")
        self.assertEqual(rep["c"]["outside_docs"]["value"], 1)
        self.assertEqual(rep["c"]["hindsight_scope"], "dự án P (bank b1)")
        self.assertEqual(rep["c"]["unknown_banks"]["value"], ["zzz"])  # bank lạ vẫn là toàn bộ
        rep = self.build(project="Q")                                   # dự án không có bank
        self.assertIsNone(rep["c"]["outside_docs"]["value"])
        self.assertIn("không có bank", rep["c"]["outside_docs"]["reason"])

    def test_chuoi_danh_dau_khong_lo_ra_ngoai(self):
        marker = "MARKER-BI-MAT-7731"
        con = sqlite3.connect(self.helper.kho_path)
        con.execute("UPDATE notes SET text=?", (marker,))
        con.commit()
        con.close()
        FakeHindsight.listings = {"tci-pe": [{"id": "lạc", "created_at": "2026-12-24T04:30:00",
                                              "content": marker}]}
        rep = self.build()
        text = mem.render_stats(rep)
        js = json.dumps(rep, ensure_ascii=False)
        self.assertNotIn(marker, text)
        self.assertNotIn(marker, js)


mem.STATS_LIST_CAP = 10


class StatsCommand(unittest.TestCase):
    """Lệnh `mem stats` qua mem.main: văn bản, JSON, mã thoát, chỉ đọc."""

    def setUp(self):
        self.helper = Measure("test_ti_le_phien_chinh_va_phu")
        self.helper.setUp()
        self.addCleanup(self.helper.doCleanups)
        h = self.helper
        self.reg_path = os.path.join(h.tmp.name, "projects.json")
        with open(self.reg_path, "w", encoding="utf-8") as f:
            json.dump({"projects": [{"name": "proj1", "root": "/w/proj1", "bank": "b1"}],
                       "hindsight_url": f"http://127.0.0.1:{closed_port()}"}, f)
        self.env = {"MEM_CLAUDE_PROJECTS": h.root, "MEM_DB": h.kho_path, "MEM_REGISTRY": self.reg_path}
        saved = {k: os.environ.get(k) for k in [*self.env, "MEM_HINDSIGHT_URL"]}
        os.environ.update(self.env)
        os.environ.pop("MEM_HINDSIGHT_URL", None)

        def restore():
            for k, v in saved.items():
                os.environ.pop(k, None) if v is None else os.environ.__setitem__(k, v)
        self.addCleanup(restore)

    def run_cli(self, *args):
        out, err = io.StringIO(), io.StringIO()
        with redirect_stdout(out), contextlib.redirect_stderr(err):
            code = mem.main(["stats", *args])
        return code, out.getvalue(), err.getvalue()

    def test_van_ban_va_json(self):
        code, text, _ = self.run_cli("--since", "2026-12-24T04:00:00Z", "--until", "2026-12-24T05:00:00Z",
                                     "--json")
        self.assertEqual(code, 0)
        rep = json.loads(text)
        self.assertIn("a", rep)
        self.assertIsNotNone(rep["a"]["E"]["value"])
        code, text, _ = self.run_cli("--until", "2099-01-02")
        self.assertEqual(code, 0)
        self.assertIn("(a) Phiên có ghi chú", text)
        self.assertIn("Mốc G4", text)

    def test_2099_khong_do_duoc_va_json_co_reason(self):
        code, text, _ = self.run_cli("--since", "2099-01-01", "--until", "2099-01-02", "--json")
        self.assertEqual(code, 0)
        rep = json.loads(text)
        self.assertIsNone(rep["a"]["chinh"]["value"])
        self.assertIsNone(rep["b"]["median"]["value"])
        self.assertTrue(rep["b"]["median"]["reason"])
        code, text, _ = self.run_cli("--since", "2099-01-01", "--until", "2099-01-02")
        self.assertIn("không đo được", text)

    def test_ma_thoat_2_khi_sai_tham_so(self):
        self.assertEqual(self.run_cli("--since", "24/12/2026")[0], 2)
        self.assertEqual(self.run_cli("--since", "2026-12-25", "--until", "2026-12-24")[0], 2)
        self.assertEqual(self.run_cli("--project", "khong-co")[0], 2)

    def test_ma_thoat_1_khi_bang_du_an_hong(self):
        with open(self.reg_path, "w", encoding="utf-8") as f:
            f.write("{hỏng")
        self.assertEqual(self.run_cli("--until", "2099-01-02")[0], 1)

    def test_chi_doc_kho_transcript_va_khong_post(self):
        h = self.helper

        def digest():
            with open(h.kho_path, "rb") as f:
                db = f.read()
            tree = []
            for dp, dn, fn in os.walk(h.root):
                for name in sorted(fn):
                    p = os.path.join(dp, name)
                    st = os.stat(p)
                    tree.append((p, st.st_size, st.st_mtime_ns))
            con = sqlite3.connect(h.kho_path)
            counts = [con.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0]
                      for t in ("threads", "notes", "promos", "meta")]
            con.close()
            return hashlib.sha256(db).hexdigest(), counts, sorted(tree)
        before = digest()
        code, _, _ = self.run_cli("--until", "2099-01-02", "--json")
        self.assertEqual(code, 0)
        self.assertEqual(digest(), before)

    def test_khong_goi_store_hay_gc(self):
        real = mem.Store.__init__

        def boom(*a, **k):
            raise AssertionError("stats không được mở Store()")
        mem.Store.__init__ = boom
        self.addCleanup(setattr, mem.Store, "__init__", real)
        self.assertEqual(self.run_cli("--until", "2099-01-02")[0], 0)


class ReviewerFixes(unittest.TestCase):
    def test_tool_use_id_khong_phai_chuoi_khong_lam_hong(self):
        d = tempfile.TemporaryDirectory(prefix="mem-rf-")
        self.addCleanup(d.cleanup)
        p = os.path.join(d.name, "x.jsonl")
        with open(p, "wb") as f:
            f.write(line(rec_assistant(ts_at(0), tool_use("n1", "mcp__mem__note"))))
            f.write(line(rec_user(ts_at(1), {"type": "tool_result", "tool_use_id": ["x"], "content": "a"})))
            f.write(line(rec_user(ts_at(2), tool_result("n1", "Đã ghi #3."))))
        got = mem.scan_transcript(p)
        self.assertEqual([e for e in got["events"] if e[0] == "note_res"],
                         [("note_res", utc_epoch(2026, 12, 24, 4, 0, 2), "n1", 3)])

    def test_so_ghi_chu_qua_dai_la_chua_xac_nhan(self):
        self.assertIsNone(mem.note_number("Đã ghi #" + "9" * 5000 + "."))
        self.assertEqual(mem.note_number("Đã ghi #42."), 42)
        d = tempfile.TemporaryDirectory(prefix="mem-rf2-")
        self.addCleanup(d.cleanup)
        p = os.path.join(d.name, "y.jsonl")
        with open(p, "wb") as f:
            f.write(line(rec_assistant(ts_at(0), tool_use("n1", "mcp__mem__note"))))
            f.write(line(rec_user(ts_at(1), tool_result("n1", "Đã ghi #" + "9" * 5000 + "."))))
        got = mem.scan_transcript(p)
        self.assertEqual([e for e in got["events"] if e[0] == "note_res"],
                         [("note_res", utc_epoch(2026, 12, 24, 4, 0, 1), "n1", None)])

    def test_thieu_moc_gio_dem_mot_lan_moi_ban_ghi(self):
        d = tempfile.TemporaryDirectory(prefix="mem-rf3-")
        self.addCleanup(d.cleanup)
        p = os.path.join(d.name, "z.jsonl")
        with open(p, "wb") as f:
            f.write(line(rec_assistant(None, tool_use("a", "Read"), tool_use("b", "Read"))))
            f.write(line(rec_assistant(ts_at(1), tool_use("c", "Read"))))
        got = mem.scan_transcript(p)
        self.assertEqual(got["no_ts"], 1)
        self.assertEqual(len(got["events"]), 1)

    @unittest.skipIf(hasattr(os, "geteuid") and os.geteuid() == 0, "quyền root đọc được mọi thư mục")
    def test_thu_muc_khong_doc_duoc_duoc_dem(self):
        d = tempfile.TemporaryDirectory(prefix="mem-rf4-")
        self.addCleanup(d.cleanup)
        locked = os.path.join(d.name, "khoa")
        os.makedirs(locked)
        os.chmod(locked, 0)
        self.addCleanup(os.chmod, locked, 0o755)
        errors = []
        list(mem.iter_transcripts(d.name, errors))
        self.assertEqual(len(errors), 1)



class ProjectScope(unittest.TestCase):
    """--project: mọi số đếm theo dự án đều phải lọc đúng, kể cả ghi chú và phiên."""

    def setUp(self):
        self.helper = Measure("test_ti_le_phien_chinh_va_phu")
        self.helper.setUp()
        self.addCleanup(self.helper.doCleanups)
        h = self.helper
        con = sqlite3.connect(h.kho_path)
        con.execute("INSERT INTO notes(id,thread,project,kind,text,author,root,created) "
                    "VALUES(100,'t','P2','finding','x','claude/c','/w/p2',?)", (B + 60,))
        con.execute("INSERT INTO notes(thread,project,kind,text,author,root,created) "
                    "VALUES('t','P2','decision','x','opencode/z','/w/p2',?)", (B + 70,))
        con.commit()
        con.close()

    def measure(self, project):
        conn = mem.open_kho_ro(self.helper.kho_path)
        try:
            return mem.measure_claude(self.helper.root, B, B + 3600, project=project, kho=conn,
                                      registry=self.helper.reg, now_ts=B + 3600)
        finally:
            conn.close()

    def test_ghi_chu_claude_chi_dem_trong_du_an(self):
        self.assertEqual(self.measure("proj1")["unlinked"]["claude_notes_not_in_transcripts"]["value"], 1)  # #99
        self.assertEqual(self.measure("P2")["unlinked"]["claude_notes_not_in_transcripts"]["value"], 1)     # #100
        self.assertEqual(self.measure(None)["unlinked"]["claude_notes_not_in_transcripts"]["value"], 2)

    def test_cli_chua_doi_chieu_dem_theo_phien_trong_pham_vi(self):
        self.assertEqual(self.measure(None)["cli_unverified"], 1)   # S5; S4 khớp kho
        self.assertEqual(self.measure("proj1")["cli_unverified"], 1)
        self.assertEqual(self.measure("P2")["cli_unverified"], 0)   # không phiên nào của P2

    def test_ghi_chu_mat_chi_tinh_trong_pham_vi(self):
        h = self.helper
        self.assertEqual(len(self.measure("proj1")["missing_notes"]), 1)   # S2 #2
        self.assertEqual(self.measure("P2")["missing_notes"], [])

    def test_tac_gia_co_ma_phien_van_dem_dung_agent(self):
        con = sqlite3.connect(self.helper.kho_path)
        con.execute("INSERT INTO notes(thread,project,kind,text,author,root,created) "
                    "VALUES('t','proj1','next','x','claude#abcd1234',?,?)", ("/w", B + 80))
        con.execute("INSERT INTO notes(thread,project,kind,text,author,root,created) "
                    "VALUES('t','proj1','next','x','devin/ade/worker#ab12',?,?)", ("/w", B + 81))
        con.commit()
        con.close()
        conn = mem.open_kho_ro(self.helper.kho_path)
        try:
            self.assertEqual(mem.count_notes(conn, B, B + 3600)["by_agent"],
                             {"claude": 6, "devin": 1, "opencode": 1})  # 4 + #100 + claude#
        finally:
            conn.close()

    def test_dem_theo_du_an_o_muc_d_va_khieu_nai(self):
        h = self.helper
        con = sqlite3.connect(h.kho_path)
        con.execute("INSERT INTO promos(note,project,topic,why,state,created,updated) "
                    "VALUES(100,'P2','t','w','failed',?,?)", (B + 50, B + 50))
        con.commit()
        con.close()
        conn = mem.open_kho_ro(h.kho_path)
        try:
            self.assertEqual(mem.count_notes(conn, B, B + 3600, "P2"), {
                "by_agent": {"claude": 1, "opencode": 1}, "by_kind": {"decision": 1, "finding": 1}})
            self.assertEqual(mem.count_notes(conn, B, B + 3600, "proj1")["by_agent"], {"claude": 4})
            self.assertEqual(mem.count_failed_promos(conn, B, B + 3600, "P2"), [1])   # mã mục chuyển lên
            self.assertEqual(mem.count_failed_promos(conn, B, B + 3600, "proj1"), [])
        finally:
            conn.close()

    def test_phien_khong_co_cwd_van_nhan_du_an_tu_ghi_chu_ngoai_khoang(self):
        h = self.helper
        recs = [T(B - 500, "pre", "mcp__mem__note"), R(B - 499, "pre", "Đã ghi #1.")] + reads(B + 700, 20, "w")
        p = os.path.join(h.root, "proj", "NOCWD.jsonl")
        with open(p, "wb") as f:
            for r in recs:
                f.write(line(r))            # không có cwd: không suy được dự án từ thư mục
        self.assertEqual(self.measure("proj1")["a"]["chinh"]["den"], 4)   # S1, S4, S5 + phiên này
        self.assertEqual(self.measure(None)["a"]["chinh"]["den"], 5)      # S1, S3, S4, S5 + phiên này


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
