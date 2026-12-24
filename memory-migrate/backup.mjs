// backup.mjs — sao lưu database Hindsight trước khi --apply ghi bất cứ thứ gì.
//   - Tìm checkout chính qua `git rev-parse --path-format=absolute
//     --git-common-dir`; thư mục mặc định là backup/db/ của checkout đó.
//   - pg_dump -Fc chạy TRONG container hindsight-postgres qua `docker exec`;
//     user/db lấy từ biến môi trường có sẵn trong container ($POSTGRES_USER,
//     $POSTGRES_DB) — host không đọc, không in, không truyền env.
//   - Ghi ra file tạm (.tmp-<pid>) rồi đổi tên sang tên cuối CHỈ KHI
//     `pg_restore --list` kiểm chứng đọc được; thất bại thì xoá file tạm,
//     không để lại dump dở.
// Tất cả tiến trình con đều inject được (spawnImpl/execFileAsync) để test
// bằng docker giả; fs dùng thật trên thư mục tạm của test.

import { spawn, execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

export const DEFAULT_CONTAINER = "hindsight-postgres";
export const DUMP_PREFIX = "hindsight-pre-mem3-";

// commonDir: output của `git rev-parse --git-common-dir` (tuyệt đối).
// Chỉ chấp nhận khi basename là '.git' — nghĩa là checkout chính, không phải
// gitdir phụ (worktree admin dir, bare repo tên khác...). Ngược lại ném lỗi
// để caller yêu cầu --backup-dir.
export function backupDirFromCommonDir(commonDir) {
  const base = String(commonDir ?? "").trim().replace(/\/+$/, "");
  if (basename(base) !== ".git") {
    throw new Error(`git common dir '${commonDir}' không tên .git — cần --backup-dir`);
  }
  return join(dirname(base) === "" ? "." : dirname(base), "backup", "db");
}

// Thư mục backup mặc định: backup/db/ trong checkout chính (cha của .git).
// cwd: nơi chạy lệnh (thường là worktree hiện tại).
export async function defaultBackupDir({
  cwd = process.cwd(),
  execFileAsync = execFileP,
} = {}) {
  const { stdout } = await execFileAsync(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd },
  );
  return backupDirFromCommonDir(stdout);
}

function safeNamePart(s) {
  return String(s ?? "").replace(/[^A-Za-z0-9._-]+/g, "_");
}

// Chạy `docker exec <container> sh -c <pg_dump>` và pipe stdout vào file.
// Trả promise resolve khi file đã ghi xong VÀ process exit 0.
// ws lỗi (hết đĩa, không quyền...): PHẢI kill tiến trình con và huỷ stdout,
// nếu không pg_dump tiếp tục ghi vào hư không và công cụ treo.
function dumpToFile({ container, spawnImpl, outPath }) {
  return new Promise((resolvePromise, reject) => {
    const child = spawnImpl(
      "docker",
      [
        "exec", container, "sh", "-c",
        // $POSTGRES_* được shell TRONG container mở rộng; host không thấy giá trị.
        'pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"',
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    const ws = createWriteStream(outPath);
    let stderr = "";
    let exitCode = null;
    let exited = false;
    let finished = false;
    let settled = false;
    const cleanup = () => {
      try { child.kill(); } catch { /* đã thoát */ }
      try { child.stdout?.destroy(); } catch { /* ignore */ }
      try { ws.destroy(); } catch { /* ignore */ }
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      resolvePromise();
    };
    const maybeDone = () => {
      if (!settled && exited && finished && exitCode === 0) succeed();
    };
    child.stderr.on("data", (d) => { stderr += d; });
    child.stdout.pipe(ws);
    child.on("error", (err) => fail(new Error(`pg_dump không chạy được: ${err.message}`)));
    ws.on("error", (err) => fail(new Error(`không ghi được file dump: ${err.message}`)));
    child.stdout.on("error", (err) => fail(new Error(`đọc stdout pg_dump lỗi: ${err.message}`)));
    child.on("close", (code) => {
      exitCode = code;
      exited = true;
      // Lỗi: từ chối ngay, không chờ 'finish' (stdout có thể không kết thúc).
      if (code !== 0) {
        fail(new Error(`pg_dump thất bại (code ${code})${stderr ? `: ${stderr.slice(0, 500)}` : ""}`));
        return;
      }
      maybeDone();
    });
    ws.on("finish", () => { finished = true; maybeDone(); });
  });
}

// Đẩy nội dung file vào container qua stdin, chạy pg_restore --list rồi dọn
// file tạm trong container dù thành công hay thất bại.
// docker exec -i có thể thoát trước khi đọc hết stdin -> 'write EPIPE' trên
// child.stdin; phải bắt lỗi này (và kill tiến trình) thay vì để Node sập.
function dockerExecStdin({ container, spawnImpl, shellCmd, input }) {
  return new Promise((resolvePromise, reject) => {
    const child = spawnImpl(
      "docker",
      ["exec", "-i", container, "sh", "-c", shellCmd],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stderr = "";
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      try { child.kill(); } catch { /* đã thoát */ }
      reject(err);
    };
    child.stdout.resume();
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("error", (err) => fail(new Error(`docker exec không chạy được: ${err.message}`)));
    // EPIPE/stream lỗi khi container đóng stdin sớm: ghi nhận, kill tiến trình,
    // để 'close' (hoặc chính lỗi này) báo thất bại — không để lỗi trần.
    child.stdin.on("error", (err) => {
      fail(new Error(`ghi stdin vào container lỗi (container có thể đã thoát sớm): ${err.message}`));
    });
    child.on("close", (code) => {
      if (settled) return;
      if (code === 0) {
        settled = true;
        return resolvePromise();
      }
      settled = true;
      reject(new Error(`kiểm tra pg_restore --list thất bại (code ${code})${stderr ? `: ${stderr.slice(0, 300)}` : ""}`));
    });
    try {
      child.stdin.end(input);
    } catch (err) {
      fail(new Error(`ghi stdin vào container lỗi: ${err.message}`));
    }
  });
}

async function verifyDump({ container, spawnImpl, filePath, pid = process.pid }) {
  const data = await readFile(filePath);
  const remote = `/tmp/mem3-verify-${pid}.dump`;
  // $$?/$rc trong template literal là ký tự thường ($ không theo sau bởi {).
  const shellCmd =
    `cat > ${remote} && pg_restore --list ${remote} >/dev/null; ` +
    `rc=$?; rm -f ${remote}; exit $rc`;
  await dockerExecStdin({ container, spawnImpl, shellCmd, input: data });
}

// Sao lưu DB -> <backupDir>/hindsight-pre-mem3-<migration>-<stamp>.dump.
// backupDir được resolve thành tuyệt đối và in ra qua `log` trước khi ghi.
// Trả đường dẫn file dump cuối (chỉ tồn tại sau khi pg_restore --list đạt).
export async function backupDatabase({
  backupDir,
  migration,
  container = DEFAULT_CONTAINER,
  now = new Date(),
  spawnImpl = spawn,
  log = () => {},
  prefix = DUMP_PREFIX,
} = {}) {
  if (typeof backupDir !== "string" || backupDir.trim() === "") {
    throw new Error("backupDatabase: thiếu backupDir");
  }
  const dir = resolve(backupDir);
  await mkdir(dir, { recursive: true });
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const finalPath = join(dir, `${prefix}${safeNamePart(migration)}-${stamp}.dump`);
  const tmpPath = `${finalPath}.tmp-${process.pid}`;

  log(`sao lưu database vào ${dir}`);
  try {
    await dumpToFile({ container, spawnImpl, outPath: tmpPath });
    await verifyDump({ container, spawnImpl, filePath: tmpPath });
    await rename(tmpPath, finalPath);
    log(`đã sao lưu và kiểm chứng: ${finalPath}`);
    return finalPath;
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  }
}
