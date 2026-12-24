// journal.mjs — nhật ký JSONL của một đợt áp dụng/khôi phục (MEM-5).
// Chỉ thêm dòng; mỗi dòng được fsync trước khi trả. Nhật ký KHÔNG chứa nội dung ký ức:
// chỉ bank, id, dấu vân tay, lý do, và danh sách vấn đề (id + mô tả).
// Khi chạy lại, trạng thái trên server là nguồn sự thật; nhật ký để truy vết.
//
// Loại dòng: intent (trước PATCH), done (sau PATCH thành công hoặc đã xong trên server),
//            drift (dừng đợt), observation-moi (observation nhãn tam mới), restored (khôi phục).

import { open, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";

export const JOURNAL_TYPES = Object.freeze(["intent", "done", "drift", "observation-moi", "restored"]);

export async function openJournal(path) {
  if (typeof path !== "string" || path.trim() === "") throw new Error("openJournal: thiếu đường dẫn");
  await mkdir(dirname(path), { recursive: true });
  return {
    path,
    async append(record) {
      if (!JOURNAL_TYPES.includes(record?.type)) throw new Error(`journal: loại dòng không hợp lệ ${record?.type}`);
      const line = JSON.stringify({ at: new Date().toISOString(), ...record }) + "\n";
      const fh = await open(path, "a");
      try {
        await fh.writeFile(line);
        await fh.sync();
      } finally {
        await fh.close();
      }
    },
  };
}

// Đọc nhật ký; dòng hỏng (thường là dòng cuối sau khi tiến trình chết) được bỏ qua và đếm.
export async function readJournal(path) {
  const raw = await readFile(path, "utf8");
  const entries = [];
  let malformed = 0;
  for (const line of raw.split("\n")) {
    if (line.trim() === "") continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      malformed += 1;
    }
  }
  return { entries, malformed };
}

// Đường dẫn nhật ký mặc định: cạnh file kế hoạch.
export function defaultJournalPath(planPath, batch) {
  return `${dirname(planPath)}/journal-${batch}.jsonl`;
}
