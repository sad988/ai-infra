// Tests cho memory-prune/lock.mjs: khoá độc quyền, khoá của pid đã chết, release an toàn.
// Thư mục khoá tạm; không đụng ~/.local/state thật.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, utimes, mkdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireLock, LockBusyError, defaultLockPath, isPidAlive } from "../../memory-prune/lock.mjs";

let dir;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "mem5-lock-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

function lockFile(name) {
  return join(dir, name, "lock");
}

// pid của một tiến trình đã thoát: chắc chắn không còn sống.
function deadPid() {
  const r = spawnSync(process.execPath, ["-e", ""]);
  return r.pid;
}

describe("khoá độc quyền", () => {
  it("lấy được khoá, ghi pid; lần thứ hai bị từ chối (LockBusyError)", async () => {
    const p = lockFile("a");
    const first = await acquireLock({ lockPath: p });
    const raw = JSON.parse(await readFile(p, "utf8"));
    assert.equal(raw.pid, process.pid);
    await assert.rejects(() => acquireLock({ lockPath: p }), (err) => {
      assert.ok(err instanceof LockBusyError);
      assert.equal(err.holder.pid, process.pid);
      return true;
    });
    await first.release();
  });

  it("release xoá khoá; lấy lại được sau đó", async () => {
    const p = lockFile("b");
    const h = await acquireLock({ lockPath: p });
    await h.release();
    await assert.rejects(() => readFile(p, "utf8"), { code: "ENOENT" });
    const again = await acquireLock({ lockPath: p });
    await again.release();
  });

  it("nhiều lấy khoá song song: đúng một thành công", async () => {
    const p = lockFile("c");
    const results = await Promise.allSettled(Array.from({ length: 8 }, () => acquireLock({ lockPath: p })));
    const ok = results.filter((r) => r.status === "fulfilled");
    const busy = results.filter((r) => r.status === "rejected");
    assert.equal(ok.length, 1);
    assert.equal(busy.length, 7);
    for (const r of busy) assert.ok(r.reason instanceof LockBusyError, String(r.reason));
    await ok[0].value.release();
  });

  it("release không xoá khoá đã được tiến trình khác ghi đè", async () => {
    const p = lockFile("d");
    const h = await acquireLock({ lockPath: p });
    await writeFile(p, JSON.stringify({ pid: 1, host: "x", startedAt: "2026-12-24T00:00:00Z" }));
    await h.release();
    const raw = JSON.parse(await readFile(p, "utf8"));
    assert.equal(raw.pid, 1);
    await rm(p, { force: true });
  });
});

describe("khoá cũ", () => {
  it("khoá của pid đã chết được thay", async () => {
    const p = lockFile("e");
    const dead = deadPid();
    assert.equal(isPidAlive(dead), false);
    await mkdir(join(dir, "e"), { recursive: true });
    await writeFile(p, JSON.stringify({ pid: dead, host: "x", startedAt: "2026-12-01T00:00:00Z" }));
    const h = await acquireLock({ lockPath: p });
    assert.equal(JSON.parse(await readFile(p, "utf8")).pid, process.pid);
    await h.release();
  });

  it("khoá của pid đang sống (kể cả pid 1) không bị thay", async () => {
    const p = lockFile("f");
    await mkdir(join(dir, "f"), { recursive: true });
    await writeFile(p, JSON.stringify({ pid: process.pid, host: "x", startedAt: "2026-12-01T00:00:00Z" }));
    await assert.rejects(() => acquireLock({ lockPath: p }), LockBusyError);
  });

  it("file hỏng: báo bận khi còn mới, thay khi đã quá hạn", async () => {
    const p = lockFile("g");
    await mkdir(join(dir, "g"), { recursive: true });
    await writeFile(p, "{ không phải json");
    const now = Date.now();
    await assert.rejects(() => acquireLock({ lockPath: p, now: () => now }), LockBusyError);
    const h = await acquireLock({ lockPath: p, now: () => now + 120_000 });
    await h.release();
  });

  it("file hỏng đã cũ theo mtime thật: thay được", async () => {
    const p = lockFile("h");
    await mkdir(join(dir, "h"), { recursive: true });
    await writeFile(p, "");
    const old = new Date(Date.now() - 3_600_000);
    await utimes(p, old, old);
    const h = await acquireLock({ lockPath: p });
    await h.release();
  });
});

describe("đường dẫn khoá mặc định", () => {
  it("dùng XDG_STATE_HOME nếu có, không thì ~/.local/state", () => {
    assert.equal(defaultLockPath({ env: { XDG_STATE_HOME: "/tmp/xs" }, home: "/h" }), "/tmp/xs/memory-prune/lock");
    assert.equal(defaultLockPath({ env: {}, home: "/h" }), "/h/.local/state/memory-prune/lock");
    assert.equal(defaultLockPath({ env: { XDG_STATE_HOME: "  " }, home: "/h" }), "/h/.local/state/memory-prune/lock");
  });
});
