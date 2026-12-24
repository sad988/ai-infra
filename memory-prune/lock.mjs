// lock.mjs — khoá chống chạy song song cho --apply và restore --apply (MEM-5).
//
// File khoá: ${XDG_STATE_HOME:-~/.local/state}/memory-prune/lock (ngoài mọi repo).
// Tạo ĐỘC QUYỀN (flag 'wx'); nội dung: JSON {pid, host, startedAt}.
// Khoá của tiến trình đã chết (pid không còn tồn tại) được coi là cũ và thay.
// File hỏng/rỗng: coi là cũ chỉ khi quá STALE_UNPARSEABLE_MS (tiến trình có thể đang
// ghi dở), còn lại báo bận.
// Không lấy được khoá -> LockBusyError (CLI thoát mã 2, không gọi mạng).

import { open, readFile, rm, stat, mkdir } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";

export const STALE_UNPARSEABLE_MS = 30_000;

export class LockBusyError extends Error {
  constructor(lockPath, holder = null) {
    const who = holder ? `pid ${holder.pid} từ ${holder.startedAt}` : "không rõ";
    super(`memory-prune đang bị khoá bởi tiến trình khác (${who}): ${lockPath}`);
    this.name = "LockBusyError";
    this.lockPath = lockPath;
    this.holder = holder;
  }
}

export function defaultLockPath({ env = process.env, home = homedir() } = {}) {
  const base = env.XDG_STATE_HOME && env.XDG_STATE_HOME.trim() !== "" ? env.XDG_STATE_HOME : join(home, ".local", "state");
  return join(base, "memory-prune", "lock");
}

// true nếu pid còn tồn tại. EPERM nghĩa là còn tồn tại nhưng thuộc người khác.
export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

async function readHolder(lockPath) {
  let raw;
  try {
    raw = await readFile(lockPath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return { gone: true };
    throw err;
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && Number.isInteger(parsed.pid)) return { holder: parsed };
  } catch {
    // rơi xuống nhánh không đọc được
  }
  return { unparseable: true };
}

async function isStale(lockPath, now) {
  const h = await readHolder(lockPath);
  if (h.gone) return { stale: true, gone: true };
  if (h.holder) {
    return { stale: !isPidAlive(h.holder.pid), holder: h.holder };
  }
  const st = await stat(lockPath).catch(() => null);
  if (!st) return { stale: true, gone: true };
  return { stale: now() - st.mtimeMs > STALE_UNPARSEABLE_MS, holder: null };
}

// Lấy khoá. Trả { lockPath, release() }. release chỉ xoá file nếu vẫn là của mình.
export async function acquireLock({
  lockPath = defaultLockPath(),
  pid = process.pid,
  host = hostname(),
  now = () => Date.now(),
  clock = () => new Date(),
  maxAttempts = 3,
} = {}) {
  await mkdir(dirname(lockPath), { recursive: true });
  const payload = JSON.stringify({ pid, host, startedAt: clock().toISOString() }) + "\n";

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let fh;
    try {
      fh = await open(lockPath, "wx");
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const s = await isStale(lockPath, now);
      if (s.gone) continue; // vừa được nhả: thử lại
      if (!s.stale) throw new LockBusyError(lockPath, s.holder);
      // Cũ: xoá rồi thử lại. Nếu tiến trình khác vừa lấy khoá mới, wx sẽ thất bại và ta báo bận.
      await rm(lockPath, { force: true });
      continue;
    }
    try {
      await fh.writeFile(payload);
      await fh.sync();
    } finally {
      await fh.close();
    }
    let released = false;
    return {
      lockPath,
      async release() {
        if (released) return;
        released = true;
        try {
          const cur = JSON.parse(await readFile(lockPath, "utf8"));
          if (cur && cur.pid === pid) await rm(lockPath, { force: true });
        } catch {
          // file đã mất hoặc không còn là của mình: không xoá
        }
      },
    };
  }
  const s = await isStale(lockPath, now);
  throw new LockBusyError(lockPath, s.holder ?? null);
}
