// plan.mjs — MEM-5: lập kế hoạch vô hiệu hoá. Thuần tính toán: không IO, không mạng.
//
// Quy tắc (khớp FP-1 trong formal/):
//   - Chỉ fact (world/experience) bị vô hiệu hoá. Observation không bao giờ là 'invalidate'.
//   - Chốt observation: fact chỉ bị tắt khi MỌI observation dẫn xuất từ nó có nhãn tam.
//   - Quyết định người dùng:
//       giu                    -> giữ, luôn thắng
//       tat                    -> tắt nếu qua chốt; không qua -> blocked
//       tat-ke-ca-observation  -> tắt, vượt chốt; plan ghi các observation không phải tam sẽ bị cắt
//   - Không quyết định: tam + qua chốt -> invalidate; tam + chưa qua -> blocked; còn lại -> keep.
//
// Kế hoạch không chứa nội dung ký ức. Mã toàn vẹn là sha256 của JSON chuẩn hoá (khoá sắp xếp)
// toàn bộ kế hoạch, trừ trường integrity; sửa tay mọi trường khác đều bị phát hiện.

import { classifyMemory, LABELS } from "./classify.mjs";
import { assertPrunableBank, isPrunableBank, memoryFingerprint } from "./hindsight-memories.mjs";
import { sha256hex } from "../memory-migrate/normalize.mjs";

export const PLAN_SCHEMA = "mem5-plan/1";
export const DECISION_VALUES = Object.freeze(["giu", "tat", "tat-ke-ca-observation"]);
export const ACTION = Object.freeze({ INVALIDATE: "invalidate", BLOCKED: "blocked", KEEP: "keep" });

export class PlanError extends Error {
  constructor(message, problems = []) {
    super(message);
    this.name = "PlanError";
    this.problems = problems;
  }
}

export class DecisionError extends PlanError {
  constructor(problems) {
    super(`file quyết định có ${problems.length} lỗi`, problems);
    this.name = "DecisionError";
  }
}

export function keyOf(bank, id) {
  return `${bank}/${id}`;
}

// JSON chuẩn hoá: khoá sắp xếp, bỏ undefined. Dùng cho mã toàn vẹn.
export function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
}

// Hàm hành động thuần, khớp FP-1.
export function planAction({ kind, label, decision, ok }) {
  if (kind !== "fact") return ACTION.KEEP;
  if (decision === "giu") return ACTION.KEEP;
  if (decision === "tat-ke-ca-observation") return ACTION.INVALIDATE;
  if (ok && (label === LABELS.TAM || decision === "tat")) return ACTION.INVALIDATE;
  if (decision === "tat" || label === LABELS.TAM) return ACTION.BLOCKED; // ở đây ok = false
  return ACTION.KEEP;
}

// Đọc file quyết định đã parse JSON. Khoá: "<bank>/<memory_id>". Gom mọi lỗi rồi mới ném.
export function parseDecisions(raw) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new DecisionError([`file quyết định phải là object JSON {"<bank>/<id>": "<giá trị>"}`]);
  }
  const problems = [];
  const out = new Map();
  for (const [key, value] of Object.entries(raw)) {
    const slash = key.indexOf("/");
    if (slash <= 0 || slash === key.length - 1) {
      problems.push(`khoá sai dạng (cần <bank>/<memory_id>): ${key}`);
      continue;
    }
    const bank = key.slice(0, slash);
    if (!isPrunableBank(bank)) {
      problems.push(`bank không được phép trong khoá: ${key}`);
      continue;
    }
    if (!DECISION_VALUES.includes(value)) {
      problems.push(`giá trị không hợp lệ cho ${key}: ${JSON.stringify(value)} (chỉ ${DECISION_VALUES.join(", ")})`);
      continue;
    }
    out.set(key, value);
  }
  if (problems.length > 0) throw new DecisionError(problems);
  return out;
}

// banks: [{ bank, memories }] với memories là bản ghi đã chuẩn hoá (normalizeMemoryRecord).
// decisions: Map<"bank/id", giá trị> (từ parseDecisions).
export function buildPlan({ banks, decisions = new Map(), ruleset, batch, createdAt }) {
  if (!Array.isArray(banks) || banks.length === 0) throw new PlanError("buildPlan: cần ít nhất một bank");
  if (!batch || !ruleset?.version || !ruleset?.hash) throw new PlanError("buildPlan: thiếu batch hoặc ruleset");

  const problems = [];
  const seenBanks = new Set();
  const items = [];
  const perBank = {};

  for (const { bank, memories } of banks) {
    assertPrunableBank(bank);
    if (seenBanks.has(bank)) throw new PlanError(`bank trùng trong kế hoạch: ${bank}`);
    seenBanks.add(bank);

    const byId = new Map();
    for (const m of memories) {
      if (byId.has(m.id)) {
        problems.push(`${bank}: trùng id ${m.id}`);
        continue;
      }
      byId.set(m.id, m);
    }

    const cls = new Map();
    const fp = new Map();
    for (const m of byId.values()) {
      cls.set(m.id, classifyMemory(m));
      fp.set(m.id, memoryFingerprint(m));
    }

    // Chỉ mục ngược: fact id -> observation phụ thuộc.
    const dependents = new Map();
    const sourcesOf = new Map();
    for (const m of byId.values()) {
      if (m.type !== "observation") continue;
      if (!Array.isArray(m.source_memory_ids)) {
        problems.push(`${bank}/${m.id}: observation thiếu source_memory_ids, không xác định được chốt`);
        continue;
      }
      const srcs = [...new Set(m.source_memory_ids)];
      sourcesOf.set(m.id, srcs);
      for (const s of srcs) {
        const src = byId.get(s);
        if (!src || src.type === "observation") continue;
        if (!dependents.has(s)) dependents.set(s, []);
        dependents.get(s).push(m.id);
      }
    }

    // Kiểm tra quyết định thuộc bank này.
    for (const [key, value] of decisions) {
      if (!key.startsWith(`${bank}/`)) continue;
      const id = key.slice(bank.length + 1);
      const m = byId.get(id);
      if (!m) {
        problems.push(`${key}: không có ký ức valid trong bank ${bank}`);
      } else if (m.type === "observation") {
        problems.push(`${key}: trỏ observation, bị từ chối (quyết định chỉ áp cho world/experience)`);
      }
    }

    const sorted = [...byId.values()].sort((a, b) =>
      a.type === b.type ? (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : a.type < b.type ? -1 : 1,
    );
    for (const m of sorted) {
      const key = keyOf(bank, m.id);
      const c = cls.get(m.id);
      const base = {
        bank,
        id: m.id,
        type: m.type,
        fingerprint: fp.get(m.id),
        label: c.label,
        tam_rules: c.tam,
        ben_rules: c.ben,
      };
      if (m.type === "observation") {
        items.push({
          ...base,
          action: ACTION.KEEP,
          decision: null,
          ok_gate: null,
          sources: sourcesOf.get(m.id) ?? [],
          dependents: [],
          approved_observations: [],
          reason: "observation là dẫn xuất, không bao giờ bị tắt trực tiếp",
        });
        continue;
      }
      const decision = decisions.get(key) ?? null;
      const deps = (dependents.get(m.id) ?? []).sort().map((oid) => ({
        id: oid,
        fingerprint: fp.get(oid),
        label: cls.get(oid).label,
      }));
      const ok = deps.every((d) => d.label === LABELS.TAM);
      const action = planAction({ kind: "fact", label: c.label, decision, ok });
      const approved =
        decision === "tat-ke-ca-observation" ? deps.filter((d) => d.label !== LABELS.TAM) : [];
      items.push({
        ...base,
        action,
        decision,
        ok_gate: ok,
        sources: [],
        dependents: deps,
        approved_observations: approved,
        reason: explain({ label: c.label, decision, ok, action, deps }),
      });
    }
  }

  for (const key of decisions.keys()) {
    const bank = key.slice(0, key.indexOf("/"));
    if (!seenBanks.has(bank)) problems.push(`${key}: bank không thuộc lần chạy này`);
  }
  if (problems.length > 0) throw new PlanError(`không lập được kế hoạch: ${problems.length} lỗi`, problems);

  for (const bank of seenBanks) perBank[bank] = summarizeBank(items.filter((it) => it.bank === bank));

  const plan = {
    schema: PLAN_SCHEMA,
    batch,
    created_at: createdAt,
    ruleset: { version: ruleset.version, hash: ruleset.hash },
    banks: [...seenBanks],
    summary: {
      valid_total: items.length,
      per_bank: perBank,
      removal: removalCounts(computeRemoval(items)),
    },
    items,
  };
  plan.integrity = integrityOf(plan);
  return plan;
}

function explain({ label, decision, ok, action, deps }) {
  const nonTam = deps.filter((d) => d.label !== LABELS.TAM).length;
  if (decision === "giu") return "người dùng giữ lại";
  if (decision === "tat-ke-ca-observation") {
    return `người dùng tắt, vượt chốt: ${nonTam} observation không phải tam sẽ bị cắt`;
  }
  if (action === ACTION.BLOCKED) {
    return decision === "tat"
      ? `người dùng yêu cầu tắt nhưng còn ${nonTam} observation không phải tam (chốt)`
      : `nhãn tam nhưng còn ${nonTam} observation không phải tam (chốt); cần quyết định`;
  }
  if (action === ACTION.INVALIDATE) {
    return decision === "tat" ? "người dùng yêu cầu tắt, qua chốt" : "nhãn tam, mọi observation dẫn xuất là tam";
  }
  return label === LABELS.KHONG_CHAC ? "không chắc chắn, giữ lại" : "không phải tạm, giữ lại";
}

function summarizeBank(items) {
  const out = {
    valid: items.length,
    by_type: { world: 0, experience: 0, observation: 0 },
    labels: { tam: 0, ben: 0, "khong-chac": 0 },
    fact_actions: { invalidate: 0, blocked: 0, keep: 0 },
  };
  for (const it of items) {
    out.by_type[it.type] = (out.by_type[it.type] ?? 0) + 1;
    out.labels[it.label] += 1;
    if (it.type !== "observation") out.fact_actions[it.action] += 1;
  }
  return out;
}

// Tập ký ức bị loại khỏi trạng thái valid sau áp dụng:
// fact được invalidate, và observation có mọi nguồn bị tắt (cắt hoàn toàn).
// Observation có một phần nguồn bị tắt: chỉ đếm vào "partial" (vẫn valid).
export function computeRemoval(items) {
  const invalidated = new Set();
  for (const it of items) {
    if (it.type !== "observation" && it.action === ACTION.INVALIDATE) invalidated.add(keyOf(it.bank, it.id));
  }
  const cutObs = [];
  let partial = 0;
  for (const it of items) {
    if (it.type !== "observation" || it.sources.length === 0) continue;
    const hit = it.sources.filter((s) => invalidated.has(keyOf(it.bank, s))).length;
    if (hit === 0) continue;
    if (hit === it.sources.length) cutObs.push(it);
    else partial += 1;
  }
  const removed = new Set(invalidated);
  for (const o of cutObs) removed.add(keyOf(o.bank, o.id));
  return {
    invalidatedFacts: invalidated,
    cutObservations: cutObs,
    partialObservations: partial,
    removed,
    rLo: removed.size,
    rHi: removed.size + partial,
  };
}

function removalCounts(r) {
  return {
    invalidated_facts: r.invalidatedFacts.size,
    observations_cut_all: r.cutObservations.length,
    observations_cut_partial: r.partialObservations,
    r_lo: r.rLo,
    r_hi: r.rHi,
  };
}

export function integrityOf(plan) {
  const { integrity: _ignored, ...body } = plan;
  return { algo: "sha256", value: sha256hex(stableStringify(body)) };
}

export function verifyPlanIntegrity(plan) {
  if (!plan || typeof plan !== "object" || !plan.integrity) return false;
  return integrityOf(plan).value === plan.integrity.value;
}
