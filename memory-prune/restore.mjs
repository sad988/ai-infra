// restore.mjs — MEM-5: khôi phục theo nhật ký của MỘT đợt (cả đợt hoặc --only <bank>/<id>).
//
// Phạm vi (FP-4): chỉ mục thoả cả ba điều kiện được đổi:
//   1. có trong nhật ký của đợt (dòng intent/done có bank, id);
//   2. đang invalidated;
//   3. lý do tắt đúng mã đợt (`mem5:<batch>`).
// Mục ngoài nhật ký, mục valid, mục bị tắt bởi lý do khác: không bao giờ bị PATCH.
// Mục mất khỏi server (404): bỏ qua và báo.
//
// Trạng thái server là nguồn sự thật: intent không có done (PATCH có thể đã hoặc chưa tới
// server) vẫn được xử lý đúng theo trạng thái hiện tại.
// Không sao lưu: khôi phục chỉ hoàn tác các thay đổi của chính đợt MEM-5.
// Khôi phục KHÔNG khôi phục observation đã bị cắt; observation có thể được sinh lại khác bản cũ.
//
// Chỉ --apply mới giữ khoá và ghi; chạy thử chỉ GET và không ghi nhật ký.

import { readJournal, openJournal } from "./journal.mjs";
import { reasonFor } from "./apply.mjs";
import { acquireLock } from "./lock.mjs";
import { assertPrunableBank, HindsightError } from "./hindsight-memories.mjs";

export const RESTORE_SUFFIX = "khoi-phuc";
export const RESTORE_STATUS = Object.freeze({ OK: "ok", INTERRUPTED: "interrupted" });

export class RestoreRefusedError extends Error {
  constructor(problems) {
    super(`khôi phục bị từ chối: ${problems.length} vấn đề`);
    this.name = "RestoreRefusedError";
    this.problems = problems;
  }
}

export const restoreReasonFor = (batch) => `${reasonFor(batch)}:${RESTORE_SUFFIX}`;

// "<bank>/<memory_id>" -> { bank, id }. Id trần, thiếu bank, bank lạ, id không an toàn: ném lỗi.
export function parseOnly(raw) {
  if (typeof raw !== "string") throw new RestoreRefusedError([`--only không hợp lệ: ${JSON.stringify(raw)}`]);
  const m = raw.match(/^([^/]+)\/([^/]+)$/);
  if (!m) throw new RestoreRefusedError([`--only cần dạng <bank>/<memory_id>, nhận được '${raw}'`]);
  const [, bank, id] = m;
  try {
    assertPrunableBank(bank);
  } catch {
    throw new RestoreRefusedError([`--only: bank không được phép '${bank}'`]);
  }
  if (id.trim() === "" || id === "." || id === "..") throw new RestoreRefusedError([`--only: memory_id không hợp lệ '${id}'`]);
  return { bank, id };
}

// Đọc nhật ký: xác định mã đợt và danh sách mục (bank, id) đã từng được ghi.
export function journalScope(entries) {
  const reasons = new Set();
  const items = [];
  const seen = new Set();
  for (const e of entries) {
    if (e.type !== "intent" && e.type !== "done") continue;
    // Dòng của chính lượt khôi phục (phase restore) không phải dòng áp dụng: bỏ qua khi xác định đợt.
    if (e.phase === "restore") continue;
    if (e.type === "intent" && typeof e.reason === "string") reasons.add(e.reason);
    const key = `${e.bank}/${e.id}`;
    if (!seen.has(key)) {
      seen.add(key);
      items.push({ bank: e.bank, id: e.id });
    }
  }
  if (reasons.size > 1) {
    throw new RestoreRefusedError([`nhật ký có nhiều mã đợt: ${[...reasons].join(", ")}`]);
  }
  let batch = null;
  if (reasons.size === 1) {
    const r = [...reasons][0];
    if (!r.startsWith("mem5:")) throw new RestoreRefusedError([`lý do trong nhật ký không phải mã MEM-5: ${r}`]);
    batch = r.slice("mem5:".length);
  }
  return { batch, items };
}

// Phân loại một mục của nhật ký theo trạng thái hiện tại trên server.
export async function classifyForRestore({ reader, bank, id, batch }) {
  const want = restoreReasonFor(batch);
  let cur;
  try {
    cur = await reader.getMemory(bank, id);
  } catch (err) {
    if (err instanceof HindsightError && err.status === 404) return { bank, id, action: "skip", why: "đã mất trên server" };
    throw err;
  }
  if (cur.state === "valid") return { bank, id, action: "skip", why: "đang valid, không cần khôi phục" };
  if (cur.state !== "invalidated") return { bank, id, action: "skip", why: `state lạ ${cur.state}` };
  if (cur.invalidation_reason === reasonFor(batch)) return { bank, id, action: "restore", why: "tắt bởi đợt này" };
  return {
    bank,
    id,
    action: "other",
    why: `bị tắt bởi lý do khác (${JSON.stringify(cur.invalidation_reason)}), không đụng`,
  };
}

// Chạy khôi phục. apply=false: chỉ liệt kê (GET). apply=true: giữ khoá, PATCH từng mục, ghi nhật ký.
// Mọi kiểm tra phạm vi (--only ngoài nhật ký, mục bị tắt khác lý do) xảy ra TRƯỚC mọi PATCH.
export async function runRestore({ journalPath, only = [], apply = false, reader, writer, lockPath, pid, onStep } = {}) {
  if (!journalPath) throw new RestoreRefusedError(["thiếu --journal"]);
  const selectors = only.map(parseOnly);
  const lock = apply ? await acquireLock({ lockPath, pid }) : null;
  try {
    const { entries, malformed } = await readJournal(journalPath);
    const scope = journalScope(entries);
    if (scope.batch === null) throw new RestoreRefusedError(["nhật ký không có dòng intent nào: không xác định được đợt"]);
    const inScope = new Set(scope.items.map((i) => `${i.bank}/${i.id}`));
    const problems = [];
    for (const s of selectors) {
      if (!inScope.has(`${s.bank}/${s.id}`)) problems.push(`${s.bank}/${s.id}: không có trong nhật ký của đợt ${scope.batch}`);
    }
    if (problems.length > 0) throw new RestoreRefusedError(problems);

    const targets = selectors.length > 0 ? selectors : scope.items;
    const classified = [];
    for (const t of targets) classified.push(await classifyForRestore({ reader, ...t, batch: scope.batch }));
    const blocked = classified.filter((c) => c.action === "other" && selectors.length > 0);
    if (blocked.length > 0) {
      throw new RestoreRefusedError(blocked.map((c) => `${c.bank}/${c.id}: ${c.why}`));
    }

    const result = { batch: scope.batch, malformedLines: malformed, items: classified, restored: [], status: RESTORE_STATUS.OK, error: null };
    if (!apply) return result;

    const journal = await openJournal(journalPath);
    for (const c of classified) {
      if (c.action !== "restore") continue;
      await onStep?.({ step: "before-restore", key: `${c.bank}/${c.id}` });
      await journal.append({ type: "intent", phase: "restore", bank: c.bank, id: c.id, reason: restoreReasonFor(scope.batch), state: "valid" });
      let failure = null;
      try {
        await writer.curateMemory(c.bank, c.id, { state: "valid", reason: restoreReasonFor(scope.batch) });
      } catch (err) {
        if (!(err instanceof HindsightError)) throw err;
        failure = err;
      }
      if (failure) {
        let after = null;
        try {
          after = await reader.getMemory(c.bank, c.id);
        } catch (err) {
          if (!(err instanceof HindsightError && err.status === 404)) throw err;
        }
        if (!(after && after.state === "valid")) {
          result.status = RESTORE_STATUS.INTERRUPTED;
          result.error = `${c.bank}/${c.id}: ${failure.message}`;
          return result;
        }
      }
      await journal.append({ type: "restored", bank: c.bank, id: c.id, source: failure ? "recovered-after-error" : "patch" });
      result.restored.push(`${c.bank}/${c.id}`);
    }
    return result;
  } finally {
    if (lock) await lock.release();
  }
}
