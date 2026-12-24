// sample.mjs — MEM-5: lấy mẫu ngẫu nhiên có seed để gán nhãn lại (không nhãn, không phân loại).
//
// - Chỉ dùng ký ức còn hiệu lực (valid) lấy từ GET.
// - Danh sách được sắp theo (bank, id) trước khi rút, nên kết quả không phụ thuộc thứ tự server trả.
// - PRNG mulberry32 + Fisher–Yates rút không hoàn lại: cùng seed và cùng quần thể -> cùng mẫu;
//   không lặp mục.
// - --assume-applied <plan>: loại các mục mà kế hoạch đã duyệt sẽ vô hiệu hoá (fact bị tắt và
//   observation bị cắt hoàn toàn). Kế hoạch phải nguyên vẹn (mã toàn vẹn khớp).
// - File văn bản giữ dạng mẫu cũ: "N. <bank> <wor|exp|obs> | <nội dung>", KHÔNG có nhãn.
//   File JSON chỉ có id, loại, dấu vân tay; không có nội dung.

import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { keyOf, computeRemoval, verifyPlanIntegrity, PLAN_SCHEMA } from "./plan.mjs";
import { memoryFingerprint } from "./hindsight-memories.mjs";
import { writeFilesAtomic } from "./report.mjs";

export const SAMPLE_SCHEMA = "mem5-sample/1";
export const DEFAULT_SAMPLE_SIZE = 100;
export const KIND_CODE = Object.freeze({ world: "wor", experience: "exp", observation: "obs" });

export class SampleError extends Error {
  constructor(message) {
    super(message);
    this.name = "SampleError";
  }
}

// Seed: số nguyên không âm tới 2^32−1.
export function parseSeed(raw) {
  const s = String(raw ?? "");
  if (!/^\d+$/.test(s)) throw new SampleError(`seed phải là số nguyên không âm: ${JSON.stringify(raw)}`);
  const n = Number(s);
  if (!Number.isSafeInteger(n) || n > 0xffffffff) throw new SampleError(`seed vượt 2^32−1: ${s}`);
  return n;
}

// PRNG mulberry32: trả hàm sinh số thực trong [0, 1). Thuần, xác định theo seed.
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function byKey(a, b) {
  const ka = keyOf(a.bank, a.id);
  const kb = keyOf(b.bank, b.id);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

// Rút `size` mục không hoàn lại từ `items`. Không phụ thuộc thứ tự đầu vào.
export function drawSample(items, { seed, size = DEFAULT_SAMPLE_SIZE } = {}) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new SampleError("drawSample: seed không hợp lệ");
  if (!Number.isInteger(size) || size <= 0) throw new SampleError("drawSample: cỡ mẫu phải là số nguyên dương");
  const sorted = [...items].sort(byKey);
  const keys = new Set(sorted.map((i) => keyOf(i.bank, i.id)));
  if (keys.size !== sorted.length) throw new SampleError("quần thể có khoá (bank, id) trùng");
  if (sorted.length < size) {
    throw new SampleError(`chỉ có ${sorted.length} ký ức còn hiệu lực đủ điều kiện, cần ${size}`);
  }
  const rng = mulberry32(seed);
  const arr = sorted.slice();
  for (let i = 0; i < size; i++) {
    const j = i + Math.floor(rng() * (arr.length - i));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr.slice(0, size);
}

// Tập khoá mà kế hoạch đã duyệt sẽ loại khỏi trạng thái valid. Kiểm toàn vẹn trước.
export function removedKeysFromPlan(plan) {
  if (!plan || plan.schema !== PLAN_SCHEMA) throw new SampleError(`kế hoạch không đúng schema ${PLAN_SCHEMA}`);
  if (!verifyPlanIntegrity(plan)) {
    throw new SampleError("kế hoạch hỏng hoặc đã bị sửa: mã toàn vẹn không khớp, không dùng để loại mục");
  }
  return computeRemoval(plan.items).removed;
}

export function flatText(text) {
  return String(text ?? "").replace(/\s+/g, " ").trim();
}

// Dạng mẫu cũ: "N. <bank> <loại> | <nội dung>", không nhãn.
export function renderSampleText(picked) {
  return picked
    .map((m, idx) => `${idx + 1}. ${m.bank} ${KIND_CODE[m.type]} | ${flatText(m.text)}`)
    .join("\n") + "\n";
}

// Đọc ký ức valid của các bank (chỉ GET), gom thành quần thể.
export async function collectPool({ reader, banks }) {
  const pool = [];
  const counts = {};
  for (const bank of banks) {
    const { items, counts: c } = await reader.listValidMemories(bank);
    counts[bank] = c;
    for (const m of items) pool.push({ bank, id: m.id, type: m.type, text: m.text });
  }
  return { pool, counts };
}

// Lệnh lấy mẫu đầy đủ: đọc (GET), loại mục theo kế hoạch đã duyệt (tuỳ chọn), rút mẫu, ghi file.
export async function runSample({
  reader,
  banks,
  seed,
  size = DEFAULT_SAMPLE_SIZE,
  assumePlan = null,
  outDir,
  stamp,
  createdAt,
}) {
  const { pool, counts } = await collectPool({ reader, banks });
  const removed = assumePlan ? removedKeysFromPlan(assumePlan) : new Set();
  const poolKeys = new Set(pool.map((m) => keyOf(m.bank, m.id)));
  const removedInPool = [...removed].filter((k) => poolKeys.has(k)).length;
  const eligible = pool.filter((m) => !removed.has(keyOf(m.bank, m.id)));
  const picked = drawSample(eligible, { seed, size });

  const json = {
    schema: SAMPLE_SCHEMA,
    seed,
    size,
    prng: "mulberry32",
    created_at: createdAt,
    banks,
    population: {
      valid_total: pool.length,
      valid_by_bank: counts,
      removed_by_plan: removedInPool,
      eligible: eligible.length,
    },
    assume_applied: assumePlan ? { batch: assumePlan.batch, plan_schema: assumePlan.schema } : null,
    items: picked.map((m, idx) => ({
      n: idx + 1,
      bank: m.bank,
      id: m.id,
      type: m.type,
      fingerprint: memoryFingerprint(m),
    })),
  };

  await mkdir(outDir, { recursive: true });
  const base = `sample-seed-${seed}-${stamp}`;
  const txtPath = join(outDir, `${base}.txt`);
  const jsonPath = join(outDir, `${base}.json`);
  await writeFilesAtomic([
    { path: txtPath, content: renderSampleText(picked) },
    { path: jsonPath, content: `${JSON.stringify(json, null, 2)}\n` },
  ]);
  return { txtPath, jsonPath, json, picked };
}
