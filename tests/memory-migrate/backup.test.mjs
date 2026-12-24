// Tests cho memory-migrate/backup.mjs — docker GIẢ (spawnImpl), git THẬT
// trên repo/worktree tạm. Không đụng container, không đọc .env/backup/ thật.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import {
  backupDatabase,
  backupDirFromCommonDir,
  defaultBackupDir,
} from "../../memory-migrate/backup.mjs";

const execFileP = promisify(execFile);

// ---------------------------------------------------------------- docker giả
// Trả child giả: stdout/stderr/stdin là PassThrough, 'close' phát sau khi
// stream kết thúc. Nhận diện vai trò qua chuỗi lệnh sh -c cuối cùng.
function makeSpawn(behavior = {}) {
  const calls = [];
  const verifyInputs = [];
  const spawnImpl = (cmd, args, opts) => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.killed = false;
    child.kill = () => { child.killed = true; return true; };
    calls.push({ cmd, args, opts, child });
    const shell = String(args.at(-1) ?? "");
    const isDump = shell.includes("pg_dump");
    const isVerify = shell.includes("pg_restore");

    if (isDump) {
      queueMicrotask(() => {
        const code = behavior.dumpCode ?? 0;
        if (code === 0) child.stdout.end(behavior.dumpBytes ?? Buffer.from("FAKE-DUMP"));
        else child.stderr.end(behavior.dumpErr ?? "pg_dump failed");
        child.emit("close", code);
      });
    } else if (isVerify) {
      const chunks = [];
      child.stdin.on("data", (c) => chunks.push(c));
      child.stdin.on("end", () => {
        verifyInputs.push(Buffer.concat(chunks));
        const code = behavior.verifyCode ?? 0;
        if (code === 0) child.stdout.end("OK\n");
        else child.stderr.end(behavior.verifyErr ?? "pg_restore failed");
        child.emit("close", code);
      });
    } else {
      queueMicrotask(() => child.emit("close", 0));
    }
    return child;
  };
  return { spawnImpl, calls, verifyInputs };
}

// ---------------------------------------------------------------- git thật
async function git(cwd, ...args) {
  return execFileP("git", args, { cwd });
}

describe("backupDirFromCommonDir", () => {
  it("checkout chính /.git -> backup/db của checkout đó", () => {
    assert.equal(
      backupDirFromCommonDir("/home/u/ai-infra/.git"),
      join("/home/u/ai-infra", "backup", "db"),
    );
    assert.equal(backupDirFromCommonDir("/home/u/ai-infra/.git/"), join("/home/u/ai-infra", "backup", "db"));
  });

  it("git common dir không tên .git -> ném lỗi yêu cầu --backup-dir", () => {
    for (const bad of ["/repo/.git/worktrees/wt1", "/srv/bare.git", ""]) {
      assert.throws(() => backupDirFromCommonDir(bad), /--backup-dir/);
    }
  });
});

describe("defaultBackupDir với git worktree tạm", () => {
  let tmp;
  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "mem3-backup-git-"));
  });
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it("trỏ về backup/db của CHECKOUT CHÍNH dù chạy trong worktree", async () => {
    const main = join(tmp, "main");
    await mkdir(main);
    await git(main, "init", "-b", "main");
    await git(main, "config", "user.email", "test@example.com");
    await git(main, "config", "user.name", "test");
    await writeFile(join(main, "f.txt"), "x");
    await git(main, "add", ".");
    await git(main, "commit", "-m", "init");
    const wt = join(tmp, "wt");
    await git(main, "worktree", "add", wt, "-b", "wt-branch");

    const expected = join(main, "backup", "db");
    assert.equal(await defaultBackupDir({ cwd: wt }), expected);
    assert.equal(await defaultBackupDir({ cwd: main }), expected);
  });
});

describe("backupDatabase với docker giả", () => {
  let tmp;
  beforeEach(async () => {
    tmp = await mkdtemp(join(tmpdir(), "mem3-backup-"));
  });
  afterEach(async () => {
    await rm(tmp, { recursive: true, force: true });
  });

  it("ghi file tạm -> pg_restore --list đạt -> đổi tên; in đường dẫn tuyệt đối", async () => {
    const { spawnImpl, calls, verifyInputs } = makeSpawn();
    const logs = [];
    const file = await backupDatabase({
      backupDir: tmp,
      migration: "mem3-test",
      now: new Date("2026-12-23T01:02:03.456Z"),
      spawnImpl,
      log: (m) => logs.push(m),
    });

    // Tên cuối: không còn .tmp-, đúng prefix + migration + stamp.
    assert.ok(file.startsWith(resolve(tmp)));
    assert.ok(file.endsWith(".dump"));
    assert.ok(!file.includes(".tmp-"));
    assert.ok(file.includes("hindsight-pre-mem3-mem3-test-"));
    assert.equal(await readFile(file, "utf8"), "FAKE-DUMP");

    // Hai lệnh docker exec: pg_dump (không -i) rồi verify (có -i, pg_restore).
    assert.equal(calls.length, 2);
    const dump = calls[0];
    const verify = calls[1];
    assert.equal(dump.cmd, "docker");
    assert.ok(dump.args.includes("exec"));
    assert.ok(!dump.args.includes("-i"));
    const dumpShell = String(dump.args.at(-1));
    assert.ok(dumpShell.includes("pg_dump -Fc"));
    // Biến môi trường được mở rộng TRONG container — chuỗi literal $POSTGRES_*.
    assert.ok(dumpShell.includes('"$POSTGRES_USER"'));
    assert.ok(dumpShell.includes('"$POSTGRES_DB"'));
    assert.ok(verify.args.includes("-i"));
    assert.ok(String(verify.args.at(-1)).includes("pg_restore --list"));
    // Verify nhận đúng bytes của dump.
    assert.equal(verifyInputs.length, 1);
    assert.equal(verifyInputs[0].toString(), "FAKE-DUMP");
    // Log in đường dẫn tuyệt đối trước khi ghi.
    assert.ok(logs.some((m) => m.includes(resolve(tmp))));
  });

  it("pg_dump lỗi -> ném, không để lại file tạm hay file cuối", async () => {
    const { spawnImpl, calls } = makeSpawn({ dumpCode: 3, dumpErr: "boom" });
    await assert.rejects(
      backupDatabase({ backupDir: tmp, migration: "m1", spawnImpl }),
      /pg_dump thất bại \(code 3\)/,
    );
    assert.equal(calls.length, 1); // không chạy verify
    assert.deepEqual(await readdir(tmp), []);
  });

  it("pg_restore --list lỗi -> ném, xoá file tạm, KHÔNG có dump cuối", async () => {
    const { spawnImpl } = makeSpawn({ verifyCode: 2, verifyErr: "bad archive" });
    await assert.rejects(
      backupDatabase({ backupDir: tmp, migration: "m1", spawnImpl }),
      /pg_restore --list thất bại \(code 2\)/,
    );
    const left = await readdir(tmp);
    assert.deepEqual(left.filter((f) => f.endsWith(".dump") || f.includes(".tmp-")), []);
  });

  it("thiếu backupDir -> ném trước khi gọi docker", async () => {
    const { spawnImpl, calls } = makeSpawn();
    await assert.rejects(backupDatabase({ migration: "m1", spawnImpl }), /backupDir/);
    assert.equal(calls.length, 0);
  });

  it("write stream lỗi (đường dẫn file là thư mục) -> kill pg_dump, không treo", async () => {
    const now = new Date("2026-12-23T01:02:03.456Z");
    const stamp = now.toISOString().replace(/[:.]/g, "-");
    const dir = resolve(tmp);
    // Tạo THƯ MỤC đúng tại đường dẫn file tạm -> createWriteStream báo EISDIR.
    const tmpPath = join(dir, `hindsight-pre-mem3-m1-${stamp}.dump.tmp-${process.pid}`);
    await mkdir(tmpPath, { recursive: true });
    const { spawnImpl, calls } = makeSpawn({ dumpBytes: Buffer.alloc(1024 * 1024) });
    await assert.rejects(
      backupDatabase({ backupDir: tmp, migration: "m1", now, spawnImpl }),
      /không ghi được file dump/,
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].child.killed, true); // tiến trình con bị dừng
  });

  it("container thoát sớm khi đang ghi stdin (tiến trình thật) -> báo lỗi, dọn file tạm", async () => {
    const { spawn: realSpawn } = await import("node:child_process");
    const spawnImpl = (cmd, args) => {
      const shell = String(args.at(-1) ?? "");
      if (shell.includes("pg_dump")) {
        const child = new EventEmitter();
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.stdin = new PassThrough();
        child.kill = () => true;
        // Dump 5 MB để stdin verify chắc chắn tràn nếu container không đọc.
        queueMicrotask(() => {
          child.stdout.end(Buffer.alloc(5 * 1024 * 1024, 1));
          child.emit("close", 0);
        });
        return child;
      }
      // Verify: tiến trình THẬT thoát ngay code 1, không đọc stdin.
      return realSpawn("sh", ["-c", "exit 1"], { stdio: ["pipe", "pipe", "pipe"] });
    };
    await assert.rejects(
      backupDatabase({ backupDir: tmp, migration: "m1", spawnImpl }),
      /pg_restore --list thất bại|ghi stdin/,
    );
    const left = await readdir(tmp);
    assert.deepEqual(left.filter((f) => f.endsWith(".dump") || f.includes(".tmp-")), []);
  });
});
