// report.mjs — MEM-5: ước tính tỷ lệ tạm sau áp dụng và báo cáo Markdown.
// Thuần tính toán trừ defaultOutDir (chạy git) và writeFilesAtomic (ghi file).
// Báo cáo có trích đoạn nội dung; kế hoạch thì không.
// Mọi con số chỉ là ƯỚC LƯỢNG. Con số nghiệm thu là lần gán nhãn lại mẫu 100 sau áp dụng.

import { execFile } from "node:child_process";
import { writeFile, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { computeRemoval, keyOf } from "./plan.mjs";
import { LABELS } from "./classify.mjs";

const execFileP = promisify(execFile);

export const BASELINE_PCT_DEFAULT = 38;
export const SAMPLE_SIZE = 100;
export const EXCERPT_MAX = 160;

// Theo mốc: max(0, t − r) / (n − r) với t = b·N (số tạm trước áp dụng, ước lượng từ mốc).
// Giả định mọi mục bị bỏ (r) đều là tạm thật. Trả null nếu mẫu số không dương.
export function estimateRemainingRatio({ n, transient, removed }) {
  const denom = n - removed;
  if (!(denom > 0)) return null;
  return Math.max(0, transient - removed) / denom;
}

// Theo bộ phân loại: cận dưới = tam còn lại / mẫu số; cận trên = (tam + khong-chac) / mẫu số.
export function classifierBounds({ tamRemaining, khongChacRemaining, denom }) {
  if (!(denom > 0)) return null;
  return {
    lower: tamRemaining / denom,
    upper: (tamRemaining + khongChacRemaining) / denom,
  };
}

// Nửa khoảng tin cậy 95% (điểm phần trăm) của một tỷ lệ p đo trên n mẫu, xấp xỉ chuẩn.
export function sampleMarginPp({ p, n }) {
  return 100 * 1.96 * Math.sqrt((p * (1 - p)) / n);
}

// Tính toàn bộ ước tính từ kế hoạch (không cần nội dung).
export function estimates(plan, { baselinePct = BASELINE_PCT_DEFAULT } = {}) {
  if (!Number.isFinite(baselinePct) || baselinePct < 0 || baselinePct > 100) {
    throw new RangeError("baselinePct phải trong [0, 100]");
  }
  const b = baselinePct / 100;
  const n = plan.items.length;
  const removal = computeRemoval(plan.items);
  const rLo = removal.rLo;
  const rHi = removal.rHi;

  // Nhãn còn lại sau áp dụng (những mục không nằm trong tập bị bỏ; observation một phần vẫn còn).
  let tamRem = 0;
  let kcRem = 0;
  for (const it of plan.items) {
    if (removal.removed.has(keyOf(it.bank, it.id))) continue;
    if (it.label === LABELS.TAM) tamRem += 1;
    else if (it.label === LABELS.KHONG_CHAC) kcRem += 1;
  }
  const denom = n - rLo;
  const baselineT = b * n;
  return {
    baseline_pct: baselinePct,
    n_valid: n,
    r_lo: rLo,
    r_hi: rHi,
    remaining_valid: denom,
    by_baseline: {
      at_r_lo: estimateRemainingRatio({ n, transient: baselineT, removed: rLo }),
      at_r_hi: estimateRemainingRatio({ n, transient: baselineT, removed: rHi }),
    },
    by_classifier: classifierBounds({ tamRemaining: tamRem, khongChacRemaining: kcRem, denom }),
    tam_remaining: tamRem,
    khong_chac_remaining: kcRem,
    sample_margin_pp: sampleMarginPp({ p: b, n: SAMPLE_SIZE }),
  };
}

// Phương pháp tính được ghi vào báo cáo để người đọc kiểm lại.
export const FORMULAS = Object.freeze([
  "Theo mốc: tỷ lệ = max(0, b·N − R) / (N − R), với b = mốc/100, N = số ký ức valid hiện tại, R = R_lo hoặc R_hi. Giả định mọi mục bị bỏ là tạm thật.",
  "Theo bộ phân loại: cận dưới = (số tam còn lại) / (N − R_lo); cận trên = (số tam + khong-chac còn lại) / (N − R_lo). Mẫu số là số còn valid sau áp dụng.",
  "R_lo = số fact bị tắt + số observation có mọi nguồn bị tắt; R_hi = R_lo + số observation có một phần nguồn bị tắt.",
]);

// Đường dẫn mặc định: .artifacts/mem5 của checkout chính (cha của git common dir).
export async function defaultOutDir({ cwd = process.cwd(), execFileAsync = execFileP } = {}) {
  const { stdout } = await execFileAsync(
    "git",
    ["rev-parse", "--path-format=absolute", "--git-common-dir"],
    { cwd },
  );
  return join(dirname(stdout.trim()), ".artifacts", "mem5");
}

// Ghi nhiều file theo kiểu tất cả-hoặc-không: nếu một file lỗi, xoá các file đã ghi trước đó.
// Không để lại kế hoạch mồ côi khi báo cáo không ghi được.
export async function writeFilesAtomic(entries) {
  const written = [];
  try {
    for (const { path, content } of entries) {
      await writeFile(path, content, { flag: "wx" });
      written.push(path);
    }
  } catch (err) {
    for (const p of written) await unlink(p).catch(() => {});
    throw err;
  }
  return written;
}

const pct = (x) => (x === null ? "không tính được" : `${(x * 100).toFixed(1)}%`);

export function excerpt(text, max = EXCERPT_MAX) {
  if (typeof text !== "string" || text === "") return "(không có nội dung)";
  const flat = text.replace(/\s+/g, " ").trim();
  const cut = flat.length > max ? `${flat.slice(0, max)}…` : flat;
  return cut.replace(/\|/g, "\\|");
}

// texts: Map<"bank/id", nội dung> — chỉ có trong bộ nhớ, không ghi vào kế hoạch.
export function renderReport({ plan, texts = new Map(), baselinePct = BASELINE_PCT_DEFAULT }) {
  const est = estimates(plan, { baselinePct });
  const lines = [];
  const push = (...xs) => lines.push(...xs);
  const items = plan.items;
  const facts = items.filter((i) => i.type !== "observation");
  const removal = computeRemoval(items);
  const cutKeys = new Set(removal.cutObservations.map((o) => keyOf(o.bank, o.id)));
  const textOf = (bank, id) => excerpt(texts.get(keyOf(bank, id)));

  push(
    `# MEM-5 — báo cáo chạy thử (chỉ GET)`,
    ``,
    `- Đợt: \`${plan.batch}\``,
    `- Bộ luật: \`${plan.ruleset.version}\`, băm \`${plan.ruleset.hash}\``,
    `- Bank: ${plan.banks.map((b) => `\`${b}\``).join(", ")}`,
    `- Lệnh này KHÔNG ghi gì lên Hindsight. Mọi thay đổi do người dùng duyệt kế hoạch và chạy sau.`,
    ``,
    `## 1. Số lượng`,
    ``,
    `| Bank | Valid | world | experience | observation | tam | ben | khong-chac | invalidate | blocked | keep (fact) |`,
    `|---|---|---|---|---|---|---|---|---|---|---|`,
  );
  for (const bank of plan.banks) {
    const s = plan.summary.per_bank[bank];
    push(
      `| \`${bank}\` | ${s.valid} | ${s.by_type.world} | ${s.by_type.experience} | ${s.by_type.observation} | ${s.labels.tam} | ${s.labels.ben} | ${s.labels["khong-chac"]} | ${s.fact_actions.invalidate} | ${s.fact_actions.blocked} | ${s.fact_actions.keep} |`,
    );
  }
  push(
    ``,
    `Nhãn tính trên tất cả ký ức valid (kể cả observation). Hành động tính trên fact.`,
    ``,
    `R_lo = ${est.r_lo}, R_hi = ${est.r_hi} (fact bị tắt ${removal.invalidatedFacts.size}; observation bị cắt hoàn toàn ${removal.cutObservations.length}; observation cắt một phần ${removal.partialObservations}).`,
    ``,
    `## 2. Ước tính tỷ lệ tạm sau áp dụng`,
    ``,
    `Mốc ${est.baseline_pct}% (N = ${est.n_valid}, mẫu số còn lại ${est.remaining_valid}):`,
    ``,
    `- Theo mốc, tại R_lo: **${pct(est.by_baseline.at_r_lo)}**`,
    `- Theo mốc, tại R_hi: **${pct(est.by_baseline.at_r_hi)}**`,
    est.by_classifier
      ? `- Theo bộ phân loại: cận dưới **${pct(est.by_classifier.lower)}**, cận trên **${pct(est.by_classifier.upper)}** (tam còn lại ${est.tam_remaining}, khong-chac còn lại ${est.khong_chac_remaining}).`
      : `- Theo bộ phân loại: không tính được (mẫu số không dương).`,
    ``,
    `Phương pháp:`,
    ...FORMULAS.map((f) => `- ${f}`),
    ``,
    `Cỡ mẫu: mốc ${est.baseline_pct}% đo trên ${SAMPLE_SIZE} mục, nửa khoảng tin cậy 95% xấp xỉ ±${est.sample_margin_pp.toFixed(1)} điểm phần trăm. Mọi con số trên chỉ là ước lượng. Con số nghiệm thu là lần gán nhãn lại mẫu ${SAMPLE_SIZE} sau khi áp dụng.`,
    ``,
  );

  // 3. Mục sẽ bị tắt: mọi fact invalidate, kèm luật tạm khớp, trích đoạn và observation phụ thuộc.
  const toInvalidate = facts.filter((i) => i.action === "invalidate");
  push(`## 3. Mục sẽ bị tắt (invalidate) — ${toInvalidate.length} fact`, ``);
  if (toInvalidate.length === 0) push(`Không có.`, ``);
  for (const it of toInvalidate) {
    const key = keyOf(it.bank, it.id);
    const rules = it.tam_rules.length ? it.tam_rules.join(", ") : `(quyết định người dùng: ${it.decision})`;
    push(
      `### \`${key}\` — ${it.type}, nhãn ${it.label}`,
      ``,
      `- Luật tạm khớp: ${rules}`,
      `- Lý do: ${it.reason}`,
      `- Trích đoạn: ${textOf(it.bank, it.id)}`,
    );
    if (it.dependents.length === 0) {
      push(`- Observation dẫn xuất: không có`, ``);
      continue;
    }
    push(`- Observation dẫn xuất (${it.dependents.length}):`);
    for (const d of it.dependents) {
      const dKey = keyOf(it.bank, d.id);
      const status = cutKeys.has(dKey) ? "cắt hoàn toàn" : "cắt một phần";
      push(`  - \`${dKey}\` — nhãn ${d.label}, ${status}. Trích đoạn: ${textOf(it.bank, d.id)}`);
    }
    push(``);
  }

  // 4. Mục bị chặn: fact cần quyết định, kèm observation không phải tam và trích đoạn của chúng.
  const blocked = facts.filter((i) => i.action === "blocked");
  push(`## 4. Mục bị chặn (blocked) — cần quyết định (${blocked.length})`, ``);
  if (blocked.length === 0) push(`Không có.`, ``);
  for (const it of blocked) {
    const nonTam = it.dependents.filter((d) => d.label !== LABELS.TAM);
    push(
      `### \`${keyOf(it.bank, it.id)}\` — nhãn ${it.label}`,
      ``,
      `- Lý do: ${it.reason}`,
      `- Trích đoạn: ${textOf(it.bank, it.id)}`,
    );
    if (nonTam.length === 0) {
      push(`- Observation không phải tam: không`, ``);
      continue;
    }
    push(`- Observation không phải tam (chọn \`tat-ke-ca-observation\` để vượt chốt, hoặc \`giu\`):`);
    for (const d of nonTam) {
      push(`  - \`${keyOf(it.bank, d.id)}\` (${d.label}). Trích đoạn: ${textOf(it.bank, d.id)}`);
    }
    push(``);
  }

  // 5. Observation không phải tam đã được duyệt sẽ bị cắt.
  push(`## 5. Observation không phải tam sẽ bị cắt (duyệt đích danh)`, ``);
  const approved = facts.flatMap((f) => f.approved_observations.map((o) => ({ fact: f, obs: o })));
  if (approved.length === 0) push(`Không có. Mọi observation dẫn xuất từ mục bị tắt đều là tam.`, ``);
  for (const { fact, obs } of approved) {
    push(
      `- \`${keyOf(fact.bank, obs.id)}\` (nhãn ${obs.label}, dấu vân tay \`${obs.fingerprint.slice(0, 12)}\`) — từ \`${keyOf(fact.bank, fact.id)}\`. Trích đoạn: ${textOf(fact.bank, obs.id)}`,
    );
  }
  push(``);

  push(`## 6. Mục không chắc chắn (khong-chac) — trích đoạn`, ``);
  const uncertain = items.filter((i) => i.label === LABELS.KHONG_CHAC);
  if (uncertain.length === 0) push(`Không có.`, ``);
  for (const it of uncertain) {
    push(`- \`${keyOf(it.bank, it.id)}\` (${it.type}, hành động ${it.action}). Trích đoạn: ${textOf(it.bank, it.id)}`);
  }
  push(``);

  push(`## 7. Ghi chú`, ``);
  push(
    `- Không gọi LLM, không gọi dịch vụ ngoài. Phân loại theo bộ luật cố định, chỉ đọc nội dung.`,
    `- Kế hoạch JSON (cùng thư mục) không chứa nội dung ký ức; báo cáo này có trích đoạn nên nằm trong \`.artifacts/\`, không vào git.`,
    ``,
  );
  return { markdown: lines.join("\n"), estimates: est };
}
