// apply.mjs — MEM-5, áp dụng kế hoạch: PHẦN 1 (trước mọi PATCH).
//
// Thứ tự cố định (prepareApply):
//   1. khoá (lock.mjs)                          — bận thì dừng, không gọi mạng
//   2. toàn vẹn + bộ luật (verifyPlanForApply)  — không gọi mạng; sửa tay / bộ luật khác thì dừng
//   3. kiểm tra trước toàn bộ (preflightPlan)   — GET; nội dung, nhãn, bị tắt bởi lý do khác,
//                                                 chốt observation trên dữ liệu hiện tại
//   4. xác nhận (checkConfirmation)             — --yes; mục ép cần --yes-force <số mục ép>
//   5. sao lưu (backup)                         — chỉ khi có mục cần ghi và có bank thật
// Trả về handle khoá; caller phải release(). Không có PATCH nào ở phần này.
// Vòng ghi và nhật ký thuộc phần sau.
//
// Chốt observation (khớp FP-1/FP-2): fact chỉ được tắt khi MỌI observation valid đang dẫn xuất
// từ nó có nhãn tam. Mục ép (tat-ke-ca-observation) chỉ vượt chốt với đúng tập observation
// không phải tam đã được duyệt trong kế hoạch (id + dấu vân tay).
//
// Trạng thái "đã làm bởi đợt này": fact đang invalidated với lý do `mem5:<mã đợt>` được coi là
// đã xong (chạy lại không PATCH lại). Observation mất khỏi danh sách valid chỉ được chấp nhận
// khi một nguồn của nó là fact đã xong của đợt này (cắt/sinh lại do chính đợt tạo ra).

import { ACTION, PLAN_SCHEMA, planAction, verifyPlanIntegrity } from "./plan.mjs";
import { RULESET_HASH, RULESET_VERSION, classifyMemory, LABELS } from "./classify.mjs";
import {
  isPrunableBank,
  memoryFingerprint,
  TEMP_BANK_PREFIX,
  HindsightError,
} from "./hindsight-memories.mjs";
import { acquireLock } from "./lock.mjs";
import { openJournal } from "./journal.mjs";
import { backupDatabase, defaultBackupDir } from "../memory-migrate/backup.mjs";

export const BACKUP_PREFIX = "hindsight-pre-mem5-";
const TYPES = ["world", "experience", "observation"];
const FP_RE = /^[0-9a-f]{64}$/;

export class ApplyRefusedError extends Error {
  constructor(stage, problems) {
    super(`áp dụng bị từ chối ở bước '${stage}': ${problems.length} vấn đề`);
    this.name = "ApplyRefusedError";
    this.stage = stage;
    this.problems = problems;
  }
}

function refuse(stage, problems) {
  throw new ApplyRefusedError(stage, problems);
}

export const reasonFor = (batch) => `mem5:${batch}`;

// 2. Toàn vẹn, schema, bộ luật, cấu trúc mục. Không gọi mạng.
export function verifyPlanForApply(plan) {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
    refuse("toan-ven", ["kế hoạch không phải object JSON"]);
  }
  const p = [];
  if (plan.schema !== PLAN_SCHEMA) p.push(`schema không đúng: ${JSON.stringify(plan.schema)}`);
  if (!verifyPlanIntegrity(plan)) p.push("mã toàn vẹn không khớp: kế hoạch bị sửa tay hoặc hỏng, hãy lập lại");
  if (plan.ruleset?.version !== RULESET_VERSION) {
    p.push(`phiên bản bộ luật ${JSON.stringify(plan.ruleset?.version)} khác ${RULESET_VERSION}`);
  }
  if (plan.ruleset?.hash !== RULESET_HASH) p.push("mã băm bộ luật khác bộ luật hiện tại: hãy lập lại kế hoạch");
  if (typeof plan.batch !== "string" || !/^mem5-/.test(plan.batch)) p.push("mã đợt không hợp lệ");
  if (!Array.isArray(plan.banks) || plan.banks.length === 0) {
    p.push("thiếu danh sách bank");
  } else {
    for (const b of plan.banks) if (!isPrunableBank(b)) p.push(`bank không được phép: ${JSON.stringify(b)}`);
  }
  if (!Array.isArray(plan.items)) p.push("thiếu mảng items");
  if (p.length > 0) refuse("toan-ven", p);

  const bankSet = new Set(plan.banks);
  const seen = new Set();
  for (const it of plan.items) {
    const where = `${it?.bank}/${it?.id}`;
    if (!bankSet.has(it?.bank)) {
      p.push(`${where}: bank không thuộc kế hoạch`);
      continue;
    }
    if (typeof it.id !== "string" || it.id === "") p.push(`${where}: thiếu id`);
    if (seen.has(where)) p.push(`${where}: trùng mục`);
    seen.add(where);
    if (!TYPES.includes(it.type)) p.push(`${where}: type không hợp lệ`);
    if (typeof it.fingerprint !== "string" || !FP_RE.test(it.fingerprint)) p.push(`${where}: dấu vân tay sai dạng`);
    if (!Object.values(ACTION).includes(it.action)) {
      p.push(`${where}: hành động không hợp lệ`);
      continue;
    }
    if (it.type === "observation") {
      if (it.action !== ACTION.KEEP) p.push(`${where}: observation không được có hành động ${it.action}`);
      if (!Array.isArray(it.sources)) p.push(`${where}: observation thiếu danh sách nguồn`);
      continue;
    }
    if (!Array.isArray(it.dependents)) {
      p.push(`${where}: thiếu danh sách observation phụ thuộc`);
      continue;
    }
    const allTam = it.dependents.every((d) => d.label === LABELS.TAM);
    if (it.ok_gate !== allTam) p.push(`${where}: cờ chốt ${it.ok_gate} không khớp danh sách observation`);
    const recomputed = planAction({ kind: "fact", label: it.label, decision: it.decision ?? null, ok: it.ok_gate === true });
    if (recomputed !== it.action) p.push(`${where}: hành động ${it.action} không khớp luật (${recomputed})`);
    if (it.decision === "tat-ke-ca-observation") {
      const want = it.dependents
        .filter((d) => d.label !== LABELS.TAM)
        .map((d) => `${d.id}|${d.fingerprint}`)
        .sort();
      const got = (it.approved_observations ?? []).map((d) => `${d.id}|${d.fingerprint}`).sort();
      if (want.length !== got.length || want.some((x, i) => x !== got[i])) {
        p.push(`${where}: tập observation ép không khớp với danh sách phụ thuộc`);
      }
    }
  }
  if (p.length > 0) refuse("toan-ven", p);
  return { batch: plan.batch, banks: plan.banks, items: plan.items };
}

export function identityProblems(item, cur, where) {
  const out = [];
  if (cur.type !== item.type) out.push(`${where}: đổi loại ${item.type} -> ${cur.type}`);
  if (memoryFingerprint(cur) !== item.fingerprint) {
    out.push(`${where}: nội dung (text/context/loại) đã đổi so với lúc lập kế hoạch`);
  }
  const label = classifyMemory(cur).label;
  if (label !== item.label) out.push(`${where}: nhãn ${item.label} -> ${label}`);
  return out;
}

// Kiểm tra cổng của MỘT fact cần tắt, trên dữ liệu hiện tại. Trả { problems, newTam }.
// liveObs: observation valid của bank (đã chuẩn hoá); liveObsById: map toàn bộ observation valid.
export function gateOf({ fact, liveObs, liveObsById, obsPlanById, done, bank }) {
  const problems = [];
  const newTam = [];
  const where = `${bank}/${fact.id}`;
  const dependentsNow = liveObs.filter((o) => (o.source_memory_ids ?? []).includes(fact.id));
  const nowIds = new Set(dependentsNow.map((o) => o.id));
  const planIds = new Set(fact.dependents.map((d) => d.id));

  for (const d of fact.dependents) {
    const where2 = `${bank}/${d.id}`;
    if (nowIds.has(d.id)) {
      const cur = liveObsById.get(d.id);
      if (memoryFingerprint(cur) !== d.fingerprint) problems.push(`${where}: observation ${where2} đã đổi nội dung`);
      if (classifyMemory(cur).label !== d.label) problems.push(`${where}: observation ${where2} đổi nhãn`);
      continue;
    }
    if (liveObsById.has(d.id)) {
      problems.push(`${where}: observation ${where2} không còn dẫn xuất từ mục này`);
      continue;
    }
    const planObs = obsPlanById.get(d.id);
    const cutByBatch = planObs && planObs.sources.some((s) => done.has(s));
    if (!cutByBatch) problems.push(`${where}: observation ${where2} đã mất, không do đợt này cắt`);
  }
  for (const o of dependentsNow) {
    if (planIds.has(o.id)) continue;
    const label = classifyMemory(o).label;
    if (label === LABELS.TAM) newTam.push(o.id);
    else problems.push(`${where}: observation mới ${bank}/${o.id} không phải tam, chốt không qua`);
  }
  return { problems, newTam };
}

// 3. Kiểm tra trước toàn bộ. GET only. Trả { targets, doneFacts, newObservations }.
export async function preflightPlan({ plan, reader }) {
  const problems = [];
  const targets = [];
  const doneFacts = [];
  const newObservations = [];
  const reason = reasonFor(plan.batch);

  for (const bank of plan.banks) {
    const { items: live } = await reader.listValidMemories(bank);
    const liveById = new Map(live.map((m) => [m.id, m]));
    const liveObs = live.filter((m) => m.type === "observation");
    const liveObsById = new Map(liveObs.map((m) => [m.id, m]));
    if (liveObs.some((o) => o.source_memory_ids === null)) {
      problems.push(`${bank}: có observation không rõ nguồn (source_memory_ids), không xác định được chốt`);
    }
    const mine = plan.items.filter((i) => i.bank === bank);
    const facts = mine.filter((i) => i.type !== "observation");
    const obsPlan = mine.filter((i) => i.type === "observation");
    const obsPlanById = new Map(obsPlan.map((o) => [o.id, o]));

    // Fact: còn valid và khớp, hoặc đã xong của đợt này, còn lại là drift.
    const done = new Set();
    const validFacts = new Set();
    for (const f of facts) {
      const where = `${bank}/${f.id}`;
      const cur = liveById.get(f.id);
      if (cur) {
        const ids = identityProblems(f, cur, where);
        problems.push(...ids);
        if (ids.length === 0) validFacts.add(f.id);
        continue;
      }
      let rec;
      try {
        rec = await reader.getMemory(bank, f.id);
      } catch (err) {
        if (err instanceof HindsightError && err.status === 404) {
          problems.push(`${where}: đã bị xoá`);
          continue;
        }
        throw err;
      }
      if (rec.state === "invalidated" && rec.invalidation_reason === reason) {
        if (f.action !== ACTION.INVALIDATE) {
          problems.push(`${where}: bị tắt bởi đợt này nhưng kế hoạch không tắt mục này`);
        } else {
          done.add(f.id);
          doneFacts.push(where);
        }
        continue;
      }
      problems.push(
        `${where}: không còn valid (state ${rec.state}, lý do ${JSON.stringify(rec.invalidation_reason)})`,
      );
    }

    // Observation trong kế hoạch: còn valid và khớp, hoặc mất do chính đợt này cắt.
    for (const o of obsPlan) {
      const where = `${bank}/${o.id}`;
      const cur = liveById.get(o.id);
      if (cur) {
        problems.push(...identityProblems(o, cur, where));
        continue;
      }
      if (!o.sources.some((s) => done.has(s))) {
        problems.push(`${where}: observation trong kế hoạch đã mất, không do đợt này cắt`);
      }
    }

    // Chốt observation cho từng fact cần tắt, trên dữ liệu hiện tại.
    for (const f of facts) {
      if (f.action !== ACTION.INVALIDATE || done.has(f.id) || !validFacts.has(f.id)) continue;
      const g = gateOf({ fact: f, liveObs, liveObsById, obsPlanById, done, bank });
      problems.push(...g.problems);
      for (const id of g.newTam) newObservations.push(`${bank}/${id}`);
      targets.push({
        bank,
        id: f.id,
        type: f.type,
        fingerprint: f.fingerprint,
        forced: f.decision === "tat-ke-ca-observation",
      });
    }
  }
  if (problems.length > 0) refuse("kiem-tra-truoc", problems);
  return { targets, doneFacts, newObservations };
}

// 4. Xác nhận. --yes cho mọi đợt có mục cần ghi; --yes-force <N> khi có mục ép, N = số mục ép cần tắt.
export function checkConfirmation({ targets, yes = false, yesForce = null }) {
  const problems = [];
  const forced = targets.filter((t) => t.forced).length;
  if (targets.length > 0 && !yes) {
    problems.push(`thiếu --yes: đợt có ${targets.length} mục cần tắt, cần xác nhận rõ ràng`);
  }
  if ((forced > 0 || yesForce !== null) && yesForce !== forced) {
    problems.push(
      `mục ép cần tắt là ${forced}: cần --yes-force ${forced}` +
        (yesForce !== null ? ` (đang truyền ${yesForce})` : ""),
    );
  }
  if (problems.length > 0) refuse("xac-nhan", problems);
  return { forced };
}

export function allTempBanks(banks) {
  return banks.every((b) => typeof b === "string" && b.startsWith(TEMP_BANK_PREFIX));
}

// Sao lưu thật: pg_dump trong container, tiền tố riêng của MEM-5, cùng thư mục backup/db của checkout chính.
export function makeDefaultBackup({ cwd = process.cwd(), execFileAsync, log = () => {}, container } = {}) {
  return async ({ batch }) => {
    const backupDir = await defaultBackupDir({ cwd, execFileAsync });
    return backupDatabase({ backupDir, migration: batch, prefix: BACKUP_PREFIX, log, ...(container ? { container } : {}) });
  };
}

// Chạy bước 1–5. Ném ApplyRefusedError / LockBusyError / HindsightError; mọi lỗi đều nhả khoá.
// Thành công trả { lock, batch, banks, targets, doneFacts, newObservations, forced, backupPath }.
export async function prepareApply({
  plan,
  reader,
  backup,
  yes = false,
  yesForce = null,
  lockPath,
  pid = process.pid,
}) {
  if (typeof backup !== "function") throw new Error("prepareApply: thiếu hàm backup");
  const lock = await acquireLock({ lockPath, pid });
  try {
    const v = verifyPlanForApply(plan);
    const pre = await preflightPlan({ plan, reader });
    const conf = checkConfirmation({ targets: pre.targets, yes, yesForce });
    let backupPath = null;
    if (pre.targets.length > 0 && !allTempBanks(v.banks)) {
      try {
        backupPath = await backup({ batch: v.batch, banks: v.banks });
      } catch (err) {
        refuse("sao-luu", [`sao lưu thất bại, không ghi gì: ${err.message}`]);
      }
      if (!backupPath) refuse("sao-luu", ["sao lưu không trả đường dẫn, không ghi gì"]);
    }
    return { lock, batch: v.batch, banks: v.banks, ...pre, forced: conf.forced, backupPath };
  } catch (err) {
    await lock.release();
    throw err;
  }
}

// ---------------------------------------------------------------- PHẦN 2: vòng ghi
// Vòng lặp từng mục (REQ-6, REQ-7). Với MỖI mục theo thứ tự kế hoạch:
//   a. kiểm tra lại: GET fact, list observation valid, chốt trên dữ liệu HIỆN TẠI.
//      - fact đã invalidated với lý do của đợt này -> xong, bỏ qua (chạy lại an toàn);
//      - vấn đề (đổi nội dung, nhãn, bị tắt khác lý do, observation không tam mới...) -> drift, DỪNG;
//      - observation nhãn tam mới -> ghi observation-moi, tiếp tục.
//   b. nhật ký intent, rồi onStep('before-patch') (điểm kiểm thử ngắt).
//   c. PATCH. Lỗi HTTP/mạng: GET lại để biết có đã đổi không. Đã đổi -> coi là xong;
//      chưa đổi -> DỪNG (trạng thái 'interrupted'), chạy lại sẽ làm tiếp.
//   d. onStep('after-patch') rồi nhật ký done.
// Không có mục nào được PATCH sau mục dừng. Không retry trong cùng lần chạy.

export const RUN_STATUS = Object.freeze({ OK: "ok", DRIFT: "drift", INTERRUPTED: "interrupted" });

function obsPlanIndex(plan, bank) {
  const m = new Map();
  for (const it of plan.items) if (it.bank === bank && it.type === "observation") m.set(it.id, it);
  return m;
}

// Kiểm tra lại một fact ngay trước PATCH của nó, trên dữ liệu hiện tại.
async function recheckTarget({ plan, target, reader, doneIds }) {
  const { bank, id } = target;
  const where = `${bank}/${id}`;
  const item = plan.items.find((i) => i.bank === bank && i.id === id);
  let cur;
  try {
    cur = await reader.getMemory(bank, id);
  } catch (err) {
    if (err instanceof HindsightError && err.status === 404) return { problems: [`${where}: đã bị xoá`], newTam: [] };
    throw err;
  }
  if (cur.state === "invalidated") {
    if (cur.invalidation_reason === reasonFor(plan.batch)) return { alreadyDone: true, problems: [], newTam: [] };
    return { problems: [`${where}: không còn valid (state invalidated, lý do ${JSON.stringify(cur.invalidation_reason)})`], newTam: [] };
  }
  const problems = identityProblems(item, cur, where);
  const { items: live } = await reader.listValidMemories(bank);
  const liveObs = live.filter((m) => m.type === "observation");
  const liveObsById = new Map(liveObs.map((m) => [m.id, m]));
  if (liveObs.some((o) => o.source_memory_ids === null)) {
    problems.push(`${bank}: có observation không rõ nguồn, không xác định được chốt`);
  }
  const g = gateOf({ fact: item, liveObs, liveObsById, obsPlanById: obsPlanIndex(plan, bank), done: doneIds, bank });
  return { problems: [...problems, ...g.problems], newTam: g.newTam };
}

// Chạy các mục đã qua prepareApply. handle.targets, handle.doneFacts từ kiểm tra trước.
export async function runTargets({ plan, handle, reader, writer, journal, onStep = async () => {} }) {
  const reason = reasonFor(plan.batch);
  const doneByBank = new Map();
  const doneOf = (bank) => {
    if (!doneByBank.has(bank)) doneByBank.set(bank, new Set());
    return doneByBank.get(bank);
  };
  for (const key of handle.doneFacts) {
    const slash = key.indexOf("/");
    doneOf(key.slice(0, slash)).add(key.slice(slash + 1));
  }
  const patched = [];
  const skipped = [];
  for (let index = 0; index < handle.targets.length; index++) {
    const t = handle.targets[index];
    const key = `${t.bank}/${t.id}`;
    const doneIds = doneOf(t.bank);

    const rc = await recheckTarget({ plan, target: t, reader, doneIds });
    if (rc.alreadyDone) {
      doneIds.add(t.id);
      skipped.push(key);
      await journal.append({ type: "done", bank: t.bank, id: t.id, source: "server" });
      continue;
    }
    if (rc.problems.length > 0) {
      await journal.append({ type: "drift", bank: t.bank, id: t.id, index, problems: rc.problems });
      return { status: RUN_STATUS.DRIFT, patched, skipped, index, problems: rc.problems, key };
    }
    for (const oid of rc.newTam) {
      await journal.append({ type: "observation-moi", bank: t.bank, id: oid, fact: t.id });
    }

    await journal.append({ type: "intent", bank: t.bank, id: t.id, fingerprint: t.fingerprint, reason, state: "invalidated" });
    await onStep({ step: "before-patch", key, index });

    let failure = null;
    try {
      await writer.curateMemory(t.bank, t.id, { state: "invalidated", reason });
    } catch (err) {
      if (!(err instanceof HindsightError)) throw err;
      failure = err;
    }
    if (failure) {
      // Không biết PATCH đã tới server chưa: hỏi lại trạng thái thật.
      let after = null;
      try {
        after = await reader.getMemory(t.bank, t.id);
      } catch (err) {
        if (!(err instanceof HindsightError && err.status === 404)) throw err;
      }
      const applied = after && after.state === "invalidated" && after.invalidation_reason === reason;
      if (!applied) {
        return { status: RUN_STATUS.INTERRUPTED, patched, skipped, index, error: failure.message, key };
      }
    }

    await onStep({ step: "after-patch", key, index });
    doneIds.add(t.id);
    patched.push(key);
    await journal.append({ type: "done", bank: t.bank, id: t.id, source: failure ? "recovered-after-error" : "patch" });
  }
  return { status: RUN_STATUS.OK, patched, skipped, index: null, problems: [], key: null };
}

// Một lần áp dụng đầy đủ: prepareApply (khoá, toàn vẹn, kiểm tra trước, xác nhận, sao lưu) rồi vòng ghi.
// Khoá được nhả trong mọi trường hợp. Ném ApplyRefusedError/LockBusyError khi bị từ chối trước mọi PATCH.
export async function runApply({ plan, reader, writer, backup, yes = false, yesForce = null, lockPath, journalPath, pid, onStep }) {
  if (!journalPath) throw new Error("runApply: thiếu journalPath");
  const handle = await prepareApply({ plan, reader, backup, yes, yesForce, lockPath, pid });
  try {
    const journal = await openJournal(journalPath);
    const result = await runTargets({ plan, handle, reader, writer, journal, onStep });
    return { ...result, batch: handle.batch, backupPath: handle.backupPath, journalPath, planned: handle.targets.length };
  } finally {
    await handle.lock.release();
  }
}
