#!/usr/bin/env node
// memory-prune.mjs — MEM-5: lọc từng ký ức tạm trong bank tci-pe và tci-clm.
//
//   node memory-prune.mjs                       # CHẠY THỬ (mặc định, chỉ GET)
//   node memory-prune.mjs --banks tci-pe        # chỉ một bank
//   node memory-prune.mjs --decisions quyet.json
//   node memory-prune.mjs --apply --plan <plan.json> [--journal <file>] --yes [--yes-force <N>]
//   node memory-prune.mjs restore --journal <journal.jsonl> [--only <bank>/<id>]... [--apply]
//   node memory-prune.mjs sample --seed <n>
//
// Chạy thử ghi plan-<đợt>.json và report-<đợt>.md vào thư mục xuất (mặc định .artifacts/mem5/
// của checkout chính). Không ghi gì lên Hindsight.
// --apply chỉ nhận kế hoạch đã duyệt; khoá, kiểm tra toàn vẹn và trước, xác nhận, sao lưu, rồi PATCH
// từng mục có kiểm tra lại. restore mặc định chỉ liệt kê; --apply mới khôi phục.
// Mã thoát: 0 thành công, 2 lỗi sử dụng/hệ thống/từ chối/drift/bị ngắt.

import { parseArgs } from "node:util";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  createMemoryReader,
  isPrunableBank,
  PRUNE_BANKS,
} from "./memory-prune/hindsight-memories.mjs";
import { RULESET_VERSION, RULESET_HASH } from "./memory-prune/classify.mjs";
import { buildPlan, parseDecisions, computeRemoval, PlanError, DecisionError, keyOf } from "./memory-prune/plan.mjs";
import { renderReport, defaultOutDir, writeFilesAtomic, BASELINE_PCT_DEFAULT } from "./memory-prune/report.mjs";
import { runSample, parseSeed, DEFAULT_SAMPLE_SIZE, SampleError } from "./memory-prune/sample.mjs";
import { HindsightError, createMemoryWriter, BankNotFoundError } from "./memory-prune/hindsight-memories.mjs";
import { runApply, makeDefaultBackup, ApplyRefusedError, RUN_STATUS } from "./memory-prune/apply.mjs";
import { runRestore, RestoreRefusedError, RESTORE_STATUS } from "./memory-prune/restore.mjs";
import { defaultLockPath, LockBusyError } from "./memory-prune/lock.mjs";
import { defaultJournalPath } from "./memory-prune/journal.mjs";

const USAGE = `Cách dùng:
  node memory-prune.mjs [--banks tci-pe] [--banks tci-clm] [--decisions <file>]
                        [--out-dir <thư mục>] [--baseline-pct 38] [--base-url <url>]
  node memory-prune.mjs --apply --plan <plan.json> [--journal <file>] [--yes] [--yes-force <N>]
  node memory-prune.mjs restore --journal <file> [--only <bank>/<id>]... [--apply]
  node memory-prune.mjs sample --seed <n> [--size 100] [--banks ...] [--assume-applied <plan>]
Chạy thử mặc định: chỉ GET, ghi plan và report, không ghi Hindsight.
`;

const pct = (x) => (x === null ? "không tính được" : `${(x * 100).toFixed(1)}%`);

// Tổ hợp cờ: mỗi chế độ chỉ nhận đúng các cờ của nó, để không ghi nhầm khi gõ sai.
export function checkFlagCombination({ values, sub }) {
  const has = (k) => values[k] !== undefined && values[k] !== false && !(Array.isArray(values[k]) && values[k].length === 0);
  if (sub === "restore") {
    if (!has("journal")) return "restore cần --journal <file>";
    if (has("plan")) return "--plan không dùng với restore";
    if (has("decisions") || has("out-dir") || has("banks") || has("yes") || has("yes-force")) {
      return "restore chỉ nhận --journal, --only, --apply, --base-url";
    }
    return null;
  }
  if (has("only")) return "--only chỉ dùng với restore";
  if (values.apply) {
    if (!has("plan")) return "--apply cần --plan <file kế hoạch đã duyệt>";
    if (has("decisions") || has("out-dir") || has("banks") || has("seed") || has("size") || has("assume-applied")) {
      return "--apply không nhận --decisions, --out-dir, --banks (kế hoạch đã chứa quyết định và bank)";
    }
    return null;
  }
  if (has("plan")) return "--plan chỉ dùng với --apply";
  if (has("yes") || has("yes-force")) return "--yes và --yes-force chỉ dùng với --apply";
  if (has("journal")) return "--journal chỉ dùng với --apply hoặc restore";
  return null;
}

async function runApplyCommand({ values, deps }) {
  const { fetchImpl, stdout, stderr, cwd, execFileAsync } = deps;
  const planPath = values.plan;
  let plan;
  try {
    plan = JSON.parse(await readFile(planPath, "utf8"));
  } catch (err) {
    stderr.write(`không đọc được kế hoạch ${planPath}: ${err.message}\n`);
    return 2;
  }
  let yesForce = null;
  if (values["yes-force"] !== undefined) {
    yesForce = Number(values["yes-force"]);
    if (!Number.isInteger(yesForce) || yesForce < 0) {
      stderr.write(`--yes-force phải là số nguyên không âm\n`);
      return 2;
    }
  }
  const baseUrl = values["base-url"] ?? "http://127.0.0.1:8888";
  const reader = createMemoryReader({ baseUrl, fetchImpl });
  const writer = createMemoryWriter({ baseUrl, fetchImpl });
  const batchName = typeof plan?.batch === "string" ? plan.batch : "khong-ro";
  const journalPath = values.journal ?? defaultJournalPath(planPath, batchName);
  const backup = makeDefaultBackup({ cwd, execFileAsync, log: (m) => stdout.write(`${m}\n`) });
  try {
    const r = await runApply({
      plan, reader, writer, backup,
      yes: values.yes === true, yesForce,
      lockPath: defaultLockPath(), journalPath,
    });
    stdout.write(
      [
        `Đợt ${r.batch}: đã PATCH ${r.patched.length} mục, bỏ qua ${r.skipped.length} mục đã xong`,
        r.backupPath ? `Sao lưu: ${r.backupPath}` : `Không sao lưu (không có mục cần ghi hoặc chỉ có bank tạm)`,
        `Nhật ký: ${journalPath}`,
        r.newObservations?.length ? `Observation nhãn tam mới ghi nhận: ${r.newObservations.length}` : null,
        ``,
      ].filter((x) => x !== null).join("\n"),
    );
    if (r.status === RUN_STATUS.OK) return 0;
    const why = r.status === RUN_STATUS.DRIFT ? `dừng vì thay đổi tại ${r.key}: ${r.problems.join("; ")}` : `bị ngắt tại ${r.key}: ${r.error}`;
    stderr.write(`áp dụng dừng (${r.status}): ${why}\nChạy lại đúng lệnh này sau khi kiểm tra để làm tiếp.\n`);
    return 2;
  } catch (err) {
    if (err instanceof ApplyRefusedError) {
      stderr.write(`áp dụng bị từ chối (${err.stage}), không ghi gì:\n${err.problems.map((p) => `  - ${p}`).join("\n")}\n`);
      return 2;
    }
    if (err instanceof LockBusyError) {
      stderr.write(`${err.message}\n`);
      return 2;
    }
    if (err instanceof HindsightError || err instanceof BankNotFoundError) {
      stderr.write(`áp dụng thất bại (${err.name}): ${err.message}\n`);
      return 2;
    }
    throw err;
  }
}

async function runRestoreCommand({ values, deps }) {
  const { fetchImpl, stdout, stderr } = deps;
  const baseUrl = values["base-url"] ?? "http://127.0.0.1:8888";
  const reader = createMemoryReader({ baseUrl, fetchImpl });
  const writer = createMemoryWriter({ baseUrl, fetchImpl });
  const apply = values.apply === true;
  try {
    const r = await runRestore({
      journalPath: values.journal,
      only: values.only ?? [],
      apply,
      reader,
      writer,
      lockPath: defaultLockPath(),
    });
    const lines = [`Đợt ${r.batch}: ${r.items.length} mục được chọn${r.malformedLines ? ` (bỏ qua ${r.malformedLines} dòng nhật ký hỏng)` : ""}`];
    for (const it of r.items) lines.push(`  ${it.bank}/${it.id}: ${it.action === "restore" ? "khôi phục" : it.action === "other" ? "KHÔNG ĐỤNG" : "bỏ qua"} — ${it.why}`);
    if (apply) {
      lines.push(`Đã khôi phục ${r.restored.length} mục`);
    } else {
      lines.push(`Chạy thử: không ghi gì. Thêm --apply để khôi phục ${r.items.filter((i) => i.action === "restore").length} mục.`);
    }
    stdout.write(`${lines.join("\n")}\n`);
    if (r.status === RESTORE_STATUS.OK) return 0;
    stderr.write(`khôi phục bị ngắt: ${r.error}. Chạy lại đúng lệnh để làm tiếp.\n`);
    return 2;
  } catch (err) {
    if (err instanceof RestoreRefusedError) {
      stderr.write(`khôi phục bị từ chối, không ghi gì:\n${err.problems.map((p) => `  - ${p}`).join("\n")}\n`);
      return 2;
    }
    if (err instanceof LockBusyError) {
      stderr.write(`${err.message}\n`);
      return 2;
    }
    if (err instanceof HindsightError || err instanceof BankNotFoundError) {
      stderr.write(`khôi phục thất bại (${err.name}): ${err.message}\n`);
      return 2;
    }
    if (err?.code === "ENOENT") {
      stderr.write(`không tìm thấy nhật ký: ${values.journal}\n`);
      return 2;
    }
    throw err;
  }
}

// Lệnh sample: rút mẫu có seed để gán nhãn lại. Chỉ GET.
async function runSampleCommand({ values, banks, deps }) {
  const { fetchImpl, stdout, stderr, now, cwd, execFileAsync } = deps;
  if (values.seed === undefined) {
    stderr.write(`lệnh sample cần --seed <n>\n`);
    return 2;
  }
  if (values.decisions !== undefined) {
    stderr.write(`--decisions không dùng với lệnh sample\n`);
    return 2;
  }
  let seed;
  try {
    seed = parseSeed(values.seed);
  } catch (err) {
    stderr.write(`${err.message}\n`);
    return 2;
  }
  const size = values.size === undefined ? DEFAULT_SAMPLE_SIZE : Number(values.size);
  if (!Number.isInteger(size) || size <= 0 || size > 10000) {
    stderr.write(`--size phải là số nguyên trong [1, 10000]\n`);
    return 2;
  }
  let assumePlan = null;
  if (values["assume-applied"]) {
    try {
      assumePlan = JSON.parse(await readFile(values["assume-applied"], "utf8"));
    } catch (err) {
      stderr.write(`không đọc được --assume-applied: ${err.message}\n`);
      return 2;
    }
  }
  const baseUrl = values["base-url"] ?? "http://127.0.0.1:8888";
  const reader = createMemoryReader({ baseUrl, fetchImpl });
  let outDir;
  try {
    outDir = values["out-dir"] ?? (await defaultOutDir({ cwd, execFileAsync }));
  } catch (err) {
    stderr.write(`không xác định được thư mục xuất (${err.message}); dùng --out-dir\n`);
    return 2;
  }
  const t = now();
  const stamp = t.toISOString().replace(/[:.]/g, "-");
  try {
    const r = await runSample({
      reader,
      banks,
      seed,
      size,
      assumePlan,
      outDir,
      stamp,
      createdAt: t.toISOString(),
    });
    const pop = r.json.population;
    stdout.write(
      [
        `Mẫu seed ${seed}, ${r.picked.length} ký ức trên ${pop.valid_total} ký ức valid (${banks.join(", ")})`,
        assumePlan
          ? `Đã loại ${pop.removed_by_plan} mục theo kế hoạch ${assumePlan.batch}; còn đủ điều kiện ${pop.eligible}`
          : `Không loại mục nào (không có --assume-applied); đủ điều kiện ${pop.eligible}`,
        `Đã ghi: ${r.txtPath}`,
        `        ${r.jsonPath}`,
        `File văn bản không có nhãn. Chỉ GET: không có ghi nào lên Hindsight.`,
        ``,
      ].join("\n"),
    );
    return 0;
  } catch (err) {
    if (err instanceof SampleError || err instanceof HindsightError || err?.name === "BankNotFoundError") {
      stderr.write(`lấy mẫu thất bại (${err.name}): ${err.message}\n`);
      return 2;
    }
    throw err;
  }
}

export async function main(argv, deps = {}) {
  const {
    fetchImpl = globalThis.fetch,
    stdout = process.stdout,
    stderr = process.stderr,
    now = () => new Date(),
    cwd = process.cwd(),
    execFileAsync,
  } = deps;

  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        "base-url": { type: "string" },
        banks: { type: "string", multiple: true },
        decisions: { type: "string" },
        "out-dir": { type: "string" },
        "baseline-pct": { type: "string" },
        seed: { type: "string" },
        size: { type: "string" },
        "assume-applied": { type: "string" },
        apply: { type: "boolean" },
        plan: { type: "string" },
        journal: { type: "string" },
        yes: { type: "boolean" },
        "yes-force": { type: "string" },
        only: { type: "string", multiple: true },
        help: { type: "boolean", short: "h" },
      },
    });
  } catch (err) {
    stderr.write(`lỗi tham số: ${err.message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    stdout.write(USAGE);
    return 0;
  }
  if (positionals.length > 1) {
    stderr.write(`quá nhiều tham số vị trí: ${positionals.join(" ")}\n${USAGE}`);
    return 2;
  }
  const sub = positionals[0];
  if (sub !== undefined && sub !== "sample" && sub !== "restore") {
    stderr.write(`lệnh '${sub}' không tồn tại; chỉ có chạy thử mặc định, sample, restore và --apply\n`);
    return 2;
  }
  const flagErr = checkFlagCombination({ values, sub });
  if (flagErr) {
    stderr.write(`${flagErr}\n${USAGE}`);
    return 2;
  }
  if (sub === "restore") {
    return runRestoreCommand({ values, deps: { fetchImpl, stdout, stderr } });
  }
  if (values.apply) {
    return runApplyCommand({ values, deps: { fetchImpl, stdout, stderr, cwd, execFileAsync } });
  }
  const sampleOnly = values.seed !== undefined || values.size !== undefined || values["assume-applied"] !== undefined;
  if (sub !== "sample" && sampleOnly) {
    stderr.write(`--seed, --size, --assume-applied chỉ dùng với lệnh sample\n`);
    return 2;
  }

  const banks = [...new Set(values.banks ?? [...PRUNE_BANKS])];
  const badBanks = banks.filter((b) => !isPrunableBank(b));
  if (badBanks.length > 0) {
    stderr.write(`bank không được phép: ${badBanks.join(", ")} (chỉ tci-pe, tci-clm, mem5-thu-<hậu tố>)\n`);
    return 2;
  }

  if (sub === "sample") {
    return runSampleCommand({
      values,
      banks,
      deps: { fetchImpl, stdout, stderr, now, cwd, execFileAsync },
    });
  }

  const baselinePct = values["baseline-pct"] === undefined ? BASELINE_PCT_DEFAULT : Number(values["baseline-pct"]);
  if (!Number.isFinite(baselinePct) || baselinePct < 0 || baselinePct > 100) {
    stderr.write(`--baseline-pct phải là số trong [0, 100]\n`);
    return 2;
  }

  const baseUrl = values["base-url"] ?? "http://127.0.0.1:8888";
  const reader = createMemoryReader({ baseUrl, fetchImpl });

  let decisions = new Map();
  try {
    if (values.decisions) {
      const raw = JSON.parse(await readFile(values.decisions, "utf8"));
      decisions = parseDecisions(raw);
    }
  } catch (err) {
    if (err instanceof DecisionError) {
      stderr.write(`file quyết định sai:\n${err.problems.map((p) => `  - ${p}`).join("\n")}\n`);
    } else {
      stderr.write(`không đọc được --decisions: ${err.message}\n`);
    }
    return 2;
  }

  // Chỉ GET: listValidMemories (không có ghi nào trong đường đi này).
  const perBank = [];
  const texts = new Map();
  try {
    for (const bank of banks) {
      const { items } = await reader.listValidMemories(bank);
      perBank.push({ bank, memories: items });
      for (const m of items) texts.set(keyOf(bank, m.id), m.text);
    }
  } catch (err) {
    stderr.write(`đọc Hindsight thất bại (${err.name}): ${err.message}\n`);
    return 2;
  }

  const t = now();
  const stamp = t.toISOString().replace(/[:.]/g, "-");
  const batch = `mem5-${stamp}`;
  let plan;
  try {
    plan = buildPlan({
      banks: perBank,
      decisions,
      ruleset: { version: RULESET_VERSION, hash: RULESET_HASH },
      batch,
      createdAt: t.toISOString(),
    });
  } catch (err) {
    if (err instanceof PlanError) {
      stderr.write(`không lập được kế hoạch: ${err.message}\n${(err.problems ?? []).map((p) => `  - ${p}`).join("\n")}\n`);
      return 2;
    }
    throw err;
  }

  let outDir;
  try {
    outDir = values["out-dir"] ?? (await defaultOutDir({ cwd, execFileAsync }));
  } catch (err) {
    stderr.write(`không xác định được thư mục xuất (${err.message}); dùng --out-dir\n`);
    return 2;
  }

  const { markdown, estimates } = renderReport({ plan, texts, baselinePct });
  await mkdir(outDir, { recursive: true });
  const planPath = join(outDir, `plan-${stamp}.json`);
  const reportPath = join(outDir, `report-${stamp}.md`);
  try {
    await writeFilesAtomic([
      { path: planPath, content: `${JSON.stringify(plan, null, 2)}\n` },
      { path: reportPath, content: `${markdown}\n` },
    ]);
  } catch (err) {
    stderr.write(`không ghi được kế hoạch và báo cáo (${err.message}); đã xoá phần đã ghi\n`);
    return 2;
  }

  const removal = computeRemoval(plan.items);
  const s = plan.summary;
  const cutNonTam = removal.cutObservations.filter((o) => o.label !== "tam").length;
  const facts = plan.items.filter((i) => i.type !== "observation");
  const count = (arr, f) => arr.filter(f).length;
  stdout.write(
    [
      `Đợt ${batch}: ${s.valid_total} ký ức valid (${banks.join(", ")})`,
      `Nhóm (tất cả ký ức): tam ${count(plan.items, (i) => i.label === "tam")}, ben ${count(plan.items, (i) => i.label === "ben")}, khong-chac ${count(plan.items, (i) => i.label === "khong-chac")}`,
      `Hành động trên fact (${facts.length}): invalidate ${count(facts, (i) => i.action === "invalidate")}, blocked ${count(facts, (i) => i.action === "blocked")}, keep ${count(facts, (i) => i.action === "keep")}`,
      `Mục bị chặn cần quyết định: ${count(facts, (i) => i.action === "blocked")} (xem báo cáo)`,
      `Observation bị cắt hoàn toàn: ${removal.cutObservations.length} (không phải tam: ${cutNonTam}); cắt một phần: ${removal.partialObservations}`,
      `R_lo = ${estimates.r_lo}, R_hi = ${estimates.r_hi}`,
      `Ước tính tỷ lệ tạm sau áp dụng (mốc ${baselinePct}%): tại R_lo ${pct(estimates.by_baseline.at_r_lo)}, tại R_hi ${pct(estimates.by_baseline.at_r_hi)}`,
      estimates.by_classifier
        ? `Theo bộ phân loại: cận dưới ${pct(estimates.by_classifier.lower)}, cận trên ${pct(estimates.by_classifier.upper)}`
        : `Theo bộ phân loại: không tính được`,
      `Ước lượng, cỡ mẫu 100, ±${estimates.sample_margin_pp.toFixed(1)} điểm phần trăm. Con số nghiệm thu là lần gán nhãn lại sau áp dụng.`,
      `Đã ghi: ${planPath}`,
      `        ${reportPath}`,
      `Chỉ GET: không có ghi nào lên Hindsight.`,
      ``,
    ].join("\n"),
  );
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`lỗi: ${err?.message ?? err}\n`);
      process.exit(2);
    },
  );
}
