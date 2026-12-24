// apply.mjs — áp dụng kế hoạch đã duyệt: operation_id uuid5 ổn định,
// cửa sổ tối đa 4 operation chưa kết thúc (kể cả operation dở của lần chạy
// trước VÀ mục đang backoff chờ gửi lại — giữ chỗ đến khi biết kết quả),
// retry 503 theo Retry-After/backoff, dừng sau 3 MỤC lỗi hẳn liên tiếp
// (vẫn theo dõi nốt operation đang chờ). Thuần logic + inject
// writer/reader/sleep/nowFn để test nhanh bằng server giả.
//
// Trước khi gửi BẤT KỲ retain nào: quét toàn bộ operation_id đã biết
// (attempt 1,2,...) để tìm operation còn dang dở — chạy lại không sinh
// bản trùng, operation pending/processing được theo dõi tiếp.

import { createHash } from "node:crypto";
import { checkTargetDuplicate, contentShaForDedup, VALID_TARGET_BANKS } from "./plan.mjs";

// uuid5 (RFC 4122) với namespace DNS cố định.
const DNS_NAMESPACE = "6ba7b8109dad11d180b400c04fd430c8";

export function uuid5(name, namespaceHex = DNS_NAMESPACE) {
  const ns = Buffer.from(namespaceHex.replace(/-/g, ""), "hex");
  const hash = createHash("sha1").update(ns).update(String(name), "utf8").digest();
  const b = Buffer.from(hash.subarray(0, 16));
  b[6] = (b[6] & 0x0f) | 0x50;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = b.toString("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export function operationIdFor(migration, bank, documentId, attempt) {
  return uuid5(`${migration}|${bank}|${documentId}|${attempt}`);
}

const IN_FLIGHT = new Set(["pending", "processing"]);

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

// Retry-After: số giây không âm HOẶC HTTP-date hợp lệ; trần 60s; rỗng, âm,
// không parse được -> backoff 5,10,20,40,60,60... (attempt = số lần gửi đã
// thử của operation hiện tại, bắt đầu từ 1). `now` inject được để test.
export function retryAfterMs(err, attempt = 1, now = Date.now()) {
  const ra = err?.headers?.["retry-after"] ?? err?.retryAfter;
  if (ra != null && String(ra).trim() !== "") {
    const secs = Number(ra);
    if (Number.isFinite(secs) && secs >= 0) return Math.min(secs * 1000, 60000);
    // HTTP-date luôn chứa chữ (weekday/tháng); "-5" parse được như năm nhưng
    // không phải HTTP-date -> rơi về backoff.
    if (/[a-z]/i.test(String(ra))) {
      const t = Date.parse(ra);
      if (Number.isFinite(t)) return Math.min(Math.max(t - now, 0), 60000);
    }
  }
  return Math.min(5000 * 2 ** Math.max(0, attempt - 1), 60000);
}

// Chỉ 404 mới là "document chưa có"; mọi lỗi khác (500, mạng...) ném ra để
// không gửi trùng do đọc nhầm trạng thái.
async function getDocumentOrNull(reader, bank, documentId) {
  try {
    return await reader.getDocument(bank, documentId);
  } catch (err) {
    if (err?.status === 404) return null;
    throw err;
  }
}

function eventDateOf(doc) {
  return doc?.retain_params?.event_date ?? null;
}

// So khớp thời điểm: 'unset' <-> null; còn lại so theo instant (chịu được
// server chuẩn hoá ISO), fallback so chuỗi.
function sameInstant(a, b) {
  if (a == null && b == null) return true;
  if (a == null || b == null) return false;
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isFinite(ta) && Number.isFinite(tb)) return ta === tb;
  return String(a) === String(b);
}

function sameTagSet(a, b) {
  const sa = new Set(a ?? []);
  const sb = new Set(b ?? []);
  return sa.size === sb.size && [...sa].every((x) => sb.has(x));
}

// Xác nhận document ở bank đích sau khi operation completed: phải tồn tại và
// khớp nội dung, ngày gốc (event_date; 'unset' tương ứng null), tập tag và
// MỌI khoá metadata đã gửi — đây là dấu để rollback --migration tìm lại đúng
// đợt và để recall không nhận bản ghi lệch.
async function confirmDocument(reader, bank, documentId, item) {
  const doc = await getDocumentOrNull(reader, bank, documentId);
  if (!doc) return null;
  const problems = [];
  if (typeof item?.content === "string" && doc?.original_text !== item.content) {
    problems.push("original_text khác nội dung đã gửi");
  }
  const expectedDate = item?.timestamp === "unset" ? null : (item?.timestamp ?? null);
  const actualDate = eventDateOf(doc);
  if (!sameInstant(expectedDate, actualDate)) {
    problems.push(`event_date: gửi ${JSON.stringify(expectedDate)} nhận ${JSON.stringify(actualDate)}`);
  }
  if (!sameTagSet(item?.tags ?? [], doc?.tags ?? [])) {
    problems.push(`tags: gửi ${JSON.stringify(item?.tags ?? [])} nhận ${JSON.stringify(doc?.tags ?? [])}`);
  }
  const sentMeta = item?.metadata ?? {};
  const gotMeta = doc?.document_metadata ?? {};
  for (const [k, v] of Object.entries(sentMeta)) {
    if (gotMeta[k] !== v) {
      problems.push(`metadata.${k}: gửi ${JSON.stringify(v)} nhận ${JSON.stringify(gotMeta[k])}`);
    }
  }
  if (problems.length) {
    const err = new Error(`document ${documentId} ở ${bank} không khớp: ${problems.join("; ")}`);
    err.name = "DocumentConfirmError";
    throw err;
  }
  return doc;
}

async function countDocuments(reader, bank) {
  try {
    const page = await reader.listDocuments(bank, { limit: 1, offset: 0 });
    if (Number.isInteger(page?.total) && page.total >= 0) return page.total;
    return Array.isArray(page?.items) ? page.items.length : null;
  } catch {
    return null;
  }
}

// Trường so trùng cho checkTargetDuplicate, suy ra từ transfer + item retain.
function dupFieldsFor(t) {
  const meta = t.item?.metadata ?? {};
  const mig = meta.migration, sb = meta.source_bank, sid = meta.source_id;
  return {
    target: t.target,
    documentId: t.documentId ?? t.item?.document_id,
    contentSha: contentShaForDedup(t.item?.content),
    rawContentSha: meta.source_content_sha256 ?? null,
    sourceKey: mig && sb && sid ? `${mig}|${sb}|${sid}` : null,
    recoveredOpId: meta.recovered_from_operation ?? null,
    kind: meta.source_kind === "operation" ? "operation" : "document",
  };
}

// transfers: [{key, target, documentId, item}] — item là payload retain.
// Trả { done, alreadyDone, errors, stillPending, stoppedEarly, total, summary }.
export async function applyPlan({
  transfers,
  migration,
  writer,
  reader,
  sourceBank = null,
  maxPending = 4,
  maxRounds = 600,
  maxRunAttempts = 3,
  targetIndex = null,
  ensureBank = async () => {},
  sleepFn = sleep,
  pollMs = 2000,
  maxSendFails = 5,
  nowFn = () => Date.now(),
  log = () => {},
}) {
  if (!Number.isInteger(maxPending) || maxPending < 1 || maxPending > 4) {
    throw new Error(`maxPending phải là số nguyên trong khoảng 1..4, nhận ${maxPending}`);
  }
  const items = transfers.map((t) => ({
    ...t, status: "queued", sendFails: 0,
    opId: null, attempt: 0, resolution: null,
    submittedOpIds: new Set(), // operation_id ĐÃ gửi trong lần chạy này
  }));
  const inFlight = new Map(); // key -> item (op đã biết, đang pending/processing)
  const results = { done: [], alreadyDone: [], errors: [], stillPending: [] };
  let consecutiveItemErrors = 0;
  let stoppedEarly = false;

  // Chỉ mục lỗi HẲN của một mục mới đếm vào "3 lỗi liên tiếp" — một operation
  // failed/cancelled hay completed-thiếu-doc chỉ là lần thử lại, không phải
  // lỗi mục (mục vẫn còn trong stillPending cho tới khi hết cách thử).
  const markItemError = (t, reason) => {
    if (t.status === "error") return;
    t.status = "error";
    results.errors.push({ key: t.key, reason });
    consecutiveItemErrors++;
    if (consecutiveItemErrors >= 3) stoppedEarly = true;
  };
  const resetErrorStreak = () => { consecutiveItemErrors = 0; };

  // Trạng thái chiếm chỗ cửa sổ: inflight (op đang chờ) + backoff (đang ngủ
  // chờ gửi lại) + retry (đã thức, chờ lượt gửi lại) — giữ chỗ đến khi biết
  // kết quả, không nhường slot cho mục khác.
  const SLOT_STATUSES = new Set(["inflight", "backoff", "retry"]);
  const occupied = () => items.filter((t) => SLOT_STATUSES.has(t.status)).length;

  // ---- Bước 0: chốt chặn TRƯỚC mọi request ghi (kể cả tạo bank)
  // (a) FP-1: mục không chắc chắn và chưa có quyết định bank đích của người
  //     dùng -> từ chối, không bao giờ POST.
  // (b) FP-2/FP-4/FP-5: sàng lọc trùng với chỉ mục bank đích chụp NGAY TRƯỚC
  //     apply — document_id đã có (kể cả của migration khác -> xung đột, vì
  //     rollback sẽ xoá nhầm), nội dung chuẩn hoá đã có, source_content_sha256
  //     hoặc recovered_from_operation đã có -> bỏ qua, không ghi đè.
  for (const t of items) {
    // 'keep' của người dùng luôn thắng: kể cả mục 'cao' cũng không được POST.
    if (t.decision === "keep") {
      t.status = "done";
      results.alreadyDone.push(t.key);
      resetErrorStreak();
      continue;
    }
    const eligible = t.confidence === "cao" || VALID_TARGET_BANKS.has(t.decision);
    if (!eligible) {
      markItemError(t, `mục không chắc chắn (confidence='${t.confidence ?? "?"}') và chưa có quyết định bank đích — từ chối gửi`);
      continue;
    }
    if (!targetIndex) continue;
    const dup = checkTargetDuplicate(dupFieldsFor(t), targetIndex);
    if (!dup) continue;
    if (dup.action === "conflict") {
      markItemError(t, `xung đột: ${dup.reason}`);
    } else {
      t.status = "done";
      results.alreadyDone.push(t.key);
      resetErrorStreak();
    }
  }

  // Chỉ tạo bank cho mục còn cần ghi.
  const banks = [...new Set(items.filter((t) => t.status === "queued").map((t) => t.target))];
  for (const bank of banks) await ensureBank(bank);

  // Tìm lần thử kế tiếp cho một mục.
  // 'submit' -> attempt not_found đầu tiên; 'track' -> op pending/processing;
  // 'done' -> completed và document đã xác nhận ở đích; ngược lại -> lần thử sau.
  async function resolveAttempt(t) {
    for (let a = 1; a <= 100; a++) {
      const opId = operationIdFor(migration, t.target, t.documentId, a);
      const op = await writer.getOperation(t.target, opId);
      const st = op?.status;
      if (st === "not_found" || st == null) return { opId, attempt: a, state: "submit" };
      if (IN_FLIGHT.has(st)) return { opId, attempt: a, state: "track", op };
      if (st === "completed") {
        const doc = await confirmDocument(reader, t.target, t.documentId, t.item);
        if (doc) return { opId, attempt: a, state: "done" };
        continue; // completed nhưng document thiếu/lệch -> lần thử kế
      }
      // failed/cancelled/khác -> lần thử kế tiếp
    }
    return { opId: null, attempt: 100, state: "exhausted" };
  }

  // Áp kết quả resolveAttempt vào trạng thái item.
  function settleResolution(t, r) {
    if (r.state === "done") {
      t.status = "done";
      results.alreadyDone.push(t.key);
      resetErrorStreak();
    } else if (r.state === "track") {
      t.status = "inflight";
      t.opId = r.opId;
      t.attempt = r.attempt;
      inFlight.set(t.key, t);
    } else if (r.state === "exhausted") {
      markItemError(t, "quá 100 lần thử");
    } else {
      // submit: giữ queued, ghi resolution để vòng lặp gửi mà không phải
      // tra lại operation (đã biết not_found).
      t.resolution = { opId: r.opId, attempt: r.attempt, state: "submit" };
    }
  }

  // failed/cancelled/completed-thiếu-doc -> quay về queued để thử attempt kế;
  // KHÔNG tính lỗi mục (chưa hết cách thử).
  function requeueForNextAttempt(t) {
    t.status = "queued";
    t.sendFails = 0;
    t.resolution = null;
  }

  async function refreshInFlight() {
    for (const [key, t] of [...inFlight]) {
      let op;
      try {
        op = await writer.getOperation(t.target, t.opId);
      } catch (err) {
        log(`cảnh báo: không đọc được operation ${t.opId}: ${err.message}`);
        continue;
      }
      const st = op?.status;
      if (IN_FLIGHT.has(st)) continue;
      inFlight.delete(key);
      if (st === "completed") {
        let doc;
        try {
          doc = await confirmDocument(reader, t.target, t.documentId, t.item);
        } catch (err) {
          // DocumentConfirmError (document lệch) hoặc lỗi đọc: lỗi hẳn của mục.
          markItemError(t, `xác nhận document thất bại: ${err.message}`);
          if (stoppedEarly) break;
          continue;
        }
        if (doc) {
          t.status = "done";
          results.done.push(t.key);
          resetErrorStreak();
          continue;
        }
        // completed nhưng không có document -> attempt kế (không tính lỗi)
        requeueForNextAttempt(t);
        continue;
      }
      // failed/cancelled/khác -> attempt kế (không tính lỗi mục)
      log(`operation ${t.opId} (${t.key}) trạng thái '${st}' -> thử attempt kế`);
      requeueForNextAttempt(t);
    }
  }

  // Sau stoppedEarly không gửi thêm, nhưng mục 'retry' vẫn giữ chỗ cửa sổ.
  // Tra operation của nó: đang pending/processing -> chuyển sang 'inflight'
  // để vòng poll theo dõi nốt; not_found/terminal/lỗi đọc -> nhả chỗ về
  // 'queued' (vẫn nằm trong stillPending, lượt --apply sau resolve lại).
  async function settleRetriesAfterStop() {
    for (const t of items) {
      if (t.status !== "retry") continue;
      const opId = t.resolution?.opId;
      const attempt = t.resolution?.attempt;
      t.resolution = null;
      if (!opId) { t.status = "queued"; continue; }
      let op = null;
      try {
        op = await writer.getOperation(t.target, opId);
      } catch (err) {
        log(`cảnh báo: không tra được operation ${opId} sau dừng sớm: ${err.message}`);
      }
      if (op && IN_FLIGHT.has(op?.status)) {
        t.status = "inflight";
        t.opId = opId;
        t.attempt = attempt;
        inFlight.set(t.key, t);
      } else {
        t.status = "queued";
      }
    }
  }

  // ---- Bước 1: quét toàn bộ operation_id đã biết TRƯỚC khi gửi retain nào
  for (const t of items) {
    if (stoppedEarly || t.status !== "queued") continue;
    let r;
    try {
      r = await resolveAttempt(t);
    } catch (err) {
      markItemError(t, err?.name === "DocumentConfirmError" ? err.message : `tra operation lỗi: ${err.message}`);
      continue;
    }
    settleResolution(t, r);
  }

  // ---- Bước 2: vòng lặp gửi + poll
  let rounds = 0;
  while (rounds++ < maxRounds) {
    // 1. nạp cửa sổ (tối đa maxPending operation chưa kết thúc + backoff/retry)
    for (const t of items) {
      if (stoppedEarly) break;
      if (t.status !== "queued" && t.status !== "retry") continue;
      // Mục 'retry' đã giữ 1 chỗ — chỉ chặn khi các mục KHÁC lấp đầy cửa sổ.
      const others = occupied() - (SLOT_STATUSES.has(t.status) ? 1 : 0);
      if (others >= maxPending) continue;
      let r = t.resolution;
      if (!r) {
        try {
          r = await resolveAttempt(t);
        } catch (err) {
          markItemError(t, err?.name === "DocumentConfirmError" ? err.message : `tra operation lỗi: ${err.message}`);
          continue;
        }
        t.resolution = null;
      }
      if (r.state === "done") {
        t.status = "done";
        results.alreadyDone.push(t.key);
        resetErrorStreak();
        continue;
      }
      if (r.state === "exhausted") {
        markItemError(t, "quá 100 lần thử");
        continue;
      }
      if (r.state === "track") {
        t.status = "inflight";
        t.opId = r.opId;
        t.attempt = r.attempt;
        inFlight.set(t.key, t);
        continue;
      }
      // submit — chỉ operation_id MỚI tính vào maxRunAttempts; gửi lại cùng
      // operation_id (mất phản hồi/503) không tiêu tốn lần thử mới.
      const isNewOp = !t.submittedOpIds.has(r.opId);
      if (isNewOp && t.submittedOpIds.size >= maxRunAttempts) {
        markItemError(t, `quá ${maxRunAttempts} operation trong một lần chạy`);
        continue;
      }
      if (isNewOp) t.submittedOpIds.add(r.opId);
      t.sendFails++;
      try {
        await writer.retain(t.target, [t.item], { operationId: r.opId });
        t.status = "inflight";
        t.opId = r.opId;
        t.attempt = r.attempt;
        t.resolution = null;
        inFlight.set(t.key, t);
      } catch (err) {
        t.opId = r.opId;
        t.attempt = r.attempt;
        const is503 = err?.status === 503;
        if (t.sendFails > maxSendFails) {
          markItemError(t, `${is503 ? "503" : "lỗi"} quá ${maxSendFails} lần gửi: ${err.message}`);
          continue;
        }
        // Giữ chỗ cửa sổ từ lúc POST lỗi đến khi gửi lại xong: server có thể
        // ĐÃ nhận POST dù response rớt, nên mục không được nhường slot.
        const delay = retryAfterMs(err, t.sendFails, nowFn());
        t.status = "backoff";
        try {
          await sleepFn(delay);
        } finally {
          // Thức dậy ở trạng thái 'retry' — VẪN chiếm chỗ cho tới khi POST
          // gửi lại có kết quả. Gửi lại CÙNG operation_id (idempotent).
          if (t.status === "backoff") {
            t.status = "retry";
            t.resolution = { opId: r.opId, attempt: r.attempt, state: "submit" };
          }
        }
      }
    }

    await refreshInFlight();
    if (stoppedEarly) await settleRetriesAfterStop();

    const pendingLeft = items.filter((t) => !["done", "error"].includes(t.status)).length;
    if (pendingLeft === 0) break;
    if (stoppedEarly && occupied() === 0) break;
    await sleepFn(pollMs);
  }

  for (const t of items) {
    if (!["done", "error"].includes(t.status)) results.stillPending.push(t.key);
  }
  if (results.stillPending.length && rounds >= maxRounds) {
    log(`cảnh báo: quá ${maxRounds} vòng poll, ${results.stillPending.length} mục còn pending — chạy lại --apply để tiếp tục (idempotent)`);
  }

  // ---- Tổng kết (REQ-5): số document hai bên + đã chuyển/bỏ qua/lỗi/còn lại
  const summary = {
    migration,
    sourceBank,
    sourceCount: sourceBank ? await countDocuments(reader, sourceBank) : null,
    targetCounts: {},
    transferred: results.done.length,
    skipped: results.alreadyDone.length,
    errors: results.errors.length,
    remaining: results.stillPending.length,
  };
  const targetBanks = [...new Set(items.map((t) => t.target))];
  for (const bank of targetBanks) summary.targetCounts[bank] = await countDocuments(reader, bank);
  log(`=== Tổng kết apply migration ${migration} ===`);
  if (sourceBank) log(`bank nguồn '${sourceBank}': ${summary.sourceCount ?? "?"} document (giữ nguyên)`);
  for (const [bank, n] of Object.entries(summary.targetCounts)) {
    log(`bank đích '${bank}': ${n ?? "?"} document`);
  }
  log(`đã chuyển=${summary.transferred} bỏ qua=${summary.skipped} lỗi=${summary.errors} còn lại=${summary.remaining}${stoppedEarly ? " (dừng sớm: 3 mục lỗi liên tiếp)" : ""}`);

  return { ...results, stoppedEarly, total: items.length, summary };
}
