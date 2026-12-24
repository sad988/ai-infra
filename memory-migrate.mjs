#!/usr/bin/env node
// memory-migrate.mjs — MEM-3: đưa ký ức bank `memory` về đúng bank dự án.
//
//   node memory-migrate.mjs                 # CHẠY THỬ (mặc định): chỉ GET,
//                                           # in bảng phân loại + ghi plan/report
//   node memory-migrate.mjs --apply --plan <file>   # ghi theo kế hoạch đã duyệt
//   node memory-migrate.mjs rollback --migration <id> [--apply]
//
// Cờ: --base-url --source-bank --ade-runs-dir --decisions --out-dir
//     --migration --max-pending --backup-dir --target-prefix --skip-backup --yes
//
// --target-prefix <p>: bank đích hiệu lực = <p><bank> (ví dụ
// 'tmp-mem3-test-' -> tmp-mem3-test-tci-clm) để diễn tập --apply an toàn.
// --skip-backup: chỉ chấp nhận khi MỌI bank đích hiệu lực bắt đầu 'tmp-mem3-'.
// Mã thoát: 0 thành công, 1 có mục lỗi/còn pending, 2 lỗi sử dụng/hệ thống.

import { parseArgs } from "node:util";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createReader, BankNotFoundError } from "./memory-migrate/hindsight-reader.mjs";
import { createWriter, isWritableBank, TEMP_BANK_PREFIX } from "./memory-migrate/hindsight-writer.mjs";
import { loadRunIndex, classifyItem, TARGET_BANKS } from "./memory-migrate/classify.mjs";
import { collectSourceItems, collectTargetBanks, buildPlanItems } from "./memory-migrate/collect.mjs";
import { planActions, effectiveTarget, validateDecisions } from "./memory-migrate/plan.mjs";
import { buildPlanJson, renderMarkdown, writePlanAndReport } from "./memory-migrate/report.mjs";
import { applyPlan } from "./memory-migrate/apply.mjs";
import { backupDatabase, defaultBackupDir } from "./memory-migrate/backup.mjs";
import { rollbackMigration } from "./memory-migrate/rollback.mjs";

const USAGE = `memory-migrate — MEM-3 đưa ký ức bank memory về đúng bank dự án

  (mặc định)                 chạy thử: phân loại + ghi plan-*.json & report-*.md
  --apply --plan <file>      áp dụng kế hoạch (bắt buộc sao lưu trước)
  rollback --migration <id>  liệt kê document của đợt; thêm --apply để xoá

Tuỳ chọn:
  --base-url <url>        mặc định http://127.0.0.1:8888
  --source-bank <bank>    mặc định memory
  --ade-runs-dir <dir>    mặc định ~/.paseo/ade-runs
  --decisions <file>      JSON {"doc:<id>":"tci-clm"|"keep","op:<id>":...}
  --out-dir <dir>         mặc định .artifacts/mem3
  --migration <id>        mặc định mem3-<thời điểm>
  --max-pending <1-4>     cửa sổ operation chờ (mặc định 4)
  --backup-dir <dir>      mặc định <git-common>/../backup/db
  --target-prefix <p>     bank đích = <p><bank> (diễn tập bằng tmp-mem3-*)
  --skip-backup           bỏ qua sao lưu — CHỈ khi mọi đích là tmp-mem3-*
  --yes                   bỏ qua xác nhận --apply
`;

function parse(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      "base-url": { type: "string" },
      "source-bank": { type: "string" },
      "ade-runs-dir": { type: "string" },
      decisions: { type: "string" },
      "out-dir": { type: "string" },
      migration: { type: "string" },
      apply: { type: "boolean", default: false },
      plan: { type: "string" },
      rollback: { type: "boolean", default: false },
      "max-pending": { type: "string" },
      "backup-dir": { type: "string" },
      "target-prefix": { type: "string" },
      "skip-backup": { type: "boolean", default: false },
      yes: { type: "boolean", default: false },
      help: { type: "boolean", default: false },
    },
  });
  return { values, positionals };
}

function newMigrationId() {
  return `mem3-${new Date().toISOString().replace(/[-:]/g, "").replace(/\..+/, "Z")}`;
}

async function loadDecisions(path) {
  if (!path) return {};
  const data = JSON.parse(await readFile(path, "utf8"));
  if (data == null || typeof data !== "object" || Array.isArray(data)) {
    throw new Error(`--decisions phải là object JSON, nhận: ${typeof data}`);
  }
  return data;
}

// Xác nhận --apply khi có terminal; môi trường không TTY (script/CI) đi tiếp
// nhưng in cảnh báo — --yes là cách xác nhận rõ ràng.
async function confirmApply(migration, transfers) {
  if (!process.stdin.isTTY) {
    console.error(`cảnh báo: không có terminal — ghi ${transfers.length} document của migration '${migration}' mà không xác nhận tương tác (dùng --yes để xác nhận rõ ràng)`);
    return;
  }
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  const answer = await new Promise((resolve) => {
    rl.question(`Ghi ${transfers.length} document (migration '${migration}')? Gõ 'apply' để tiếp tục: `, resolve);
  });
  rl.close();
  if (answer.trim() !== "apply") throw new Error("đã huỷ --apply");
}

// ---------------------------------------------------------------------------

async function buildContext(opts) {
  const reader = createReader({ baseUrl: opts["base-url"] });
  const runIndex = await loadRunIndex(opts["ade-runs-dir"]);
  for (const w of runIndex.warnings) console.error(`cảnh báo ade-runs: ${w}`);
  const classifyFn = (src) => classifyItem(src, runIndex);
  return { reader, runIndex, classifyFn };
}

// Bank đích hiệu lực: --target-prefix viết lại tên bank (diễn tập tmp-mem3-*).
function writeBankFor(bank, prefix) {
  return prefix ? `${prefix}${bank}` : bank;
}

function parseMaxPending(opts) {
  const raw = opts["max-pending"] ?? "4";
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1 || n > 4) {
    throw new Error(`--max-pending phải là số nguyên trong khoảng 1..4, nhận '${raw}'`);
  }
  return n;
}

async function cmdPlan(opts) {
  const sourceBank = opts["source-bank"];
  const migration = opts.migration ?? newMigrationId();
  const { reader, runIndex, classifyFn } = await buildContext(opts);
  const decisions = await loadDecisions(opts.decisions);

  // Bank nguồn 404 -> dừng (không phải bank rỗng).
  if (!(await reader.bankExists(sourceBank))) {
    throw new BankNotFoundError(sourceBank);
  }

  const { documents, operations, invalidOps } = await collectSourceItems(reader, sourceBank, {
    log: (m) => console.error(m),
  });
  const { items, invalid } = buildPlanItems({
    documents, operations, invalidOps,
    classifyFn, decisions, migration, sourceBank,
  });
  // Từ chối decisions sai giá trị/khoá lạ thay vì bỏ qua âm thầm.
  validateDecisions(decisions, new Set([...items.map((i) => i.key), ...invalid.map((i) => i.key)]));
  const { bankDocs, missingBanks, index } = await collectTargetBanks(reader, {
    log: (m) => console.error(m),
  });

  const actions = planActions(items, { decisions, index });
  const actionByKey = new Map(actions.map((a) => [a.key, a]));
  // map key -> source để lấy content trích báo cáo
  const srcMap = new Map();
  for (const s of documents) srcMap.set(`doc:${s.sourceId}`, s);
  for (const s of operations) srcMap.set(`op:${s.sourceId}`, s);

  const rows = items.map((it) => {
    const a = actionByKey.get(it.key) ?? {};
    const src = srcMap.get(it.key);
    return {
      key: it.key, kind: it.kind, target: effectiveTarget(it, decisions), confidence: it.confidence,
      decision: it.decision, documentId: it.documentId,
      action: a.action ?? "stay", reason: a.reason ?? null,
      content: src?.content ?? "", timestamp: it.timestamp,
      reasons: it.reasons, warnings: it.warnings ?? [],
    };
  });
  for (const inv of invalid) rows.push({ key: inv.key, kind: "?", action: "invalid", reason: inv.reason, content: "" });

  const counts = {
    total: rows.length,
    transfer: rows.filter((r) => r.action === "transfer").length,
    skip: rows.filter((r) => r.action === "skip").length,
    keep: rows.filter((r) => r.action === "keep").length,
    stay: rows.filter((r) => r.action === "stay").length,
    conflict: rows.filter((r) => r.action === "conflict").length,
    targets: TARGET_BANKS,
  };

  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const planJson = buildPlanJson({
    migration, sourceBank,
    adeRunsDir: opts["ade-runs-dir"], decisionsFile: opts.decisions ?? null,
    items, actions, invalid,
    warnings: runIndex.warnings, missingBanks, decisions,
  });
  const markdown = renderMarkdown({
    migration, sourceBank, rows, invalid,
    warnings: runIndex.warnings, missingBanks, counts,
  });
  const outDir = opts["out-dir"];
  const { planPath, reportPath } = await writePlanAndReport(outDir, { planJson, markdown, stamp });

  // Bảng tóm tắt ra stdout — một dòng cho MỌI document và op retain lỗi
  console.log(`\n=== MEM-3 chạy thử — migration ${migration} ===`);
  console.log(`Nguồn: ${sourceBank} — ${documents.length} document + ${operations.length} op retain lỗi`);
  for (const b of TARGET_BANKS) {
    const n = bankDocs[b]?.length ?? 0;
    console.log(`Đích ${b}: ${missingBanks.includes(b) ? "chưa tồn tại (sẽ tạo)" : `${n} document`}`);
  }
  console.log(`Hành động: transfer=${counts.transfer} skip=${counts.skip} keep=${counts.keep} stay=${counts.stay} conflict=${counts.conflict} invalid=${invalid.length}`);
  console.log("");
  console.log("key".padEnd(46) + "loại".padEnd(10) + "đích".padEnd(9) + "conf".padEnd(5) + "action".padEnd(9) + "lý do");
  for (const r of rows) {
    const warns = (r.warnings ?? []).filter(Boolean).map((w) => `cảnh báo: ${w}`);
    const reason = [...(r.reasons ?? []).filter(Boolean), ...warns].join("; ") || r.reason || "";
    console.log(
      String(r.key).padEnd(46) +
      String(r.kind ?? "?").padEnd(10) +
      String(r.target ?? "—").padEnd(9) +
      String(r.confidence ?? "—").padEnd(5) +
      String(r.action).padEnd(9) +
      reason,
    );
  }
  console.log("");
  console.log(`\nPlan:   ${planPath}`);
  console.log(`Report: ${reportPath}`);
  console.log(`\nĐể áp dụng (sau khi duyệt plan):`);
  console.log(`  node memory-migrate.mjs --apply --plan ${planPath}`);
  return 0;
}

async function cmdApply(opts) {
  if (!opts.plan) throw new Error("--apply bắt buộc có --plan <file>");
  const plan = JSON.parse(await readFile(opts.plan, "utf8"));
  if (!plan?.migration || !Array.isArray(plan.items)) {
    throw new Error("file plan không hợp lệ (thiếu migration/items)");
  }
  const migration = plan.migration;
  const sourceBank = plan.source_bank ?? opts["source-bank"];
  const maxPending = parseMaxPending(opts);
  const prefix = opts["target-prefix"] ?? "";

  const { reader, runIndex, classifyFn } = await buildContext(opts);
  const decisions = await loadDecisions(opts.decisions ?? plan.decisions_file ?? undefined);

  // 1. Dựng lại plan từ nguồn, chỉ giữ mục 'transfer' có sha khớp.
  if (!(await reader.bankExists(sourceBank))) throw new BankNotFoundError(sourceBank);
  const { documents, operations, invalidOps } = await collectSourceItems(reader, sourceBank, { log: (m) => console.error(m) });
  const { items } = buildPlanItems({
    documents, operations, invalidOps, classifyFn, decisions, migration, sourceBank,
  });
  validateDecisions(decisions, new Set(items.map((i) => i.key)));
  const byKey = new Map(items.map((i) => [i.key, i]));

  const approved = plan.items.filter((p) => p.action === "transfer");
  const transfers = [];
  const skippedPlan = [];
  for (const p of approved) {
    const it = byKey.get(p.key);
    if (!it || !it.item) { skippedPlan.push({ key: p.key, reason: "không dựng lại được bản ghi" }); continue; }
    // decisions 'keep' thêm sau khi lập plan vẫn được tôn trọng: không ghi.
    if (decisions[p.key] === "keep") { skippedPlan.push({ key: p.key, reason: "decisions='keep' — người dùng quyết giữ lại" }); continue; }
    if (it.documentId !== p.document_id || it.contentSha !== p.content_sha256 || it.rawContentSha !== p.source_content_sha256) {
      skippedPlan.push({ key: p.key, reason: "sha256/document_id đã đổi so với plan — bỏ qua" });
      continue;
    }
    const effTarget = effectiveTarget(it, decisions);
    if (effTarget !== p.target) { skippedPlan.push({ key: p.key, reason: `đích đổi ${p.target} -> ${effTarget}` }); continue; }
    transfers.push({
      key: p.key,
      target: writeBankFor(effTarget, prefix),
      documentId: p.document_id,
      item: it.item,
      confidence: it.confidence,
      decision: it.decision ?? null,
    });
  }
  for (const s of skippedPlan) console.error(`bỏ qua ${s.key}: ${s.reason}`);
  console.error(`${transfers.length}/${approved.length} mục transfer được duyệt sẽ ghi.`);

  // Bank đích hiệu lực phải là bank được phép ghi (3 bank thật hoặc tmp-mem3-*).
  for (const t of transfers) {
    if (!isWritableBank(t.target)) {
      throw new Error(`bank đích '${t.target}' không được phép ghi (chỉ tci-clm|tci-pe|ade|tmp-mem3-*)`);
    }
  }

  // --skip-backup chỉ cho bank tạm tmp-mem3-* — mọi bank đích hiệu lực phải
  // bắt đầu prefix đó, nếu không vẫn bắt buộc sao lưu.
  const writeBanks = [...new Set(transfers.map((t) => t.target))];
  const allTemp = writeBanks.length > 0 && writeBanks.every((b) => b.startsWith(TEMP_BANK_PREFIX));
  if (opts["skip-backup"] && !allTemp) {
    throw new Error("--skip-backup chỉ chấp nhận khi MỌI bank đích là tmp-mem3-*");
  }

  if (transfers.length === 0) {
    console.error("không có mục nào được duyệt để ghi — thoát.");
    return 0;
  }

  if (!opts.yes) await confirmApply(migration, transfers);

  // 2. Sao lưu TRƯỚC POST đầu tiên (trừ khi --skip-backup hợp lệ).
  if (!opts["skip-backup"]) {
    const backupDir = opts["backup-dir"] ?? await defaultBackupDir();
    console.error(`Sao lưu database vào ${backupDir} ...`);
    const dumpPath = await backupDatabase({ backupDir, migration, log: (m) => console.error(m) });
    console.error(`Đã sao lưu: ${dumpPath}`);
    console.error(`Quay lại: xoá các document có id bắt đầu 'mem3-' và metadata.migration='${migration}' ở các bank đích (rollback --migration ${migration} [--target-prefix ${prefix || ""}] --apply), hoặc khôi phục dump (phương án cuối).`);
  } else {
    console.error("--skip-backup: bỏ qua sao lưu (mọi đích là bank tạm tmp-mem3-*)");
  }

  const writer = createWriter({ baseUrl: opts["base-url"], sourceBank });
  const ensureBank = async (bank) => {
    if (await reader.bankExists(bank)) return;
    console.error(`tạo bank đích '${bank}' ...`);
    await writer.createBank(bank, {});
  };

  // Chỉ mục bank đích NGAY TRƯỚC apply — applyPlan tự sàng lọc trùng lần
  // nữa (document_id/nội dung/recovered_from_operation) để chặn ghi đè khi
  // một migration khác đã ghi cùng document_id.
  const { index: targetIndex } = await collectTargetBanks(reader, { banks: writeBanks, log: (m) => console.error(m) });

  const result = await applyPlan({
    transfers, migration, writer, reader,
    sourceBank, maxPending, targetIndex,
    ensureBank,
    log: (m) => console.error(m),
  });

  // 3. Báo số lượng hai bên.
  const countDocs = async (bank) => {
    try {
      const page = await reader.listDocuments(bank, { limit: 1, offset: 0 });
      return page?.total ?? null;
    } catch { return null; }
  };
  const srcCount = await countDocs(sourceBank);
  console.log(`\n=== Kết quả apply migration ${migration} ===`);
  console.log(`bank nguồn '${sourceBank}': ${srcCount ?? "?"} document (giữ nguyên)`);
  for (const b of writeBanks) console.log(`bank đích '${b}': ${await countDocs(b) ?? "?"} document`);
  console.log(`done=${result.done.length} already=${result.alreadyDone.length} errors=${result.errors.length} pending=${result.stillPending.length}${result.stoppedEarly ? " (dừng sớm: 3 lỗi liên tiếp)" : ""}`);
  for (const e of result.errors) console.error(`  lỗi ${e.key}: ${e.reason}`);
  for (const k of result.stillPending) console.error(`  còn pending ${k}`);
  return result.errors.length || result.stillPending.length ? 1 : 0;
}

async function cmdRollback(opts) {
  if (!opts.migration) throw new Error("rollback cần --migration <id>");
  const prefix = opts["target-prefix"] ?? "";
  const banks = TARGET_BANKS.map((b) => writeBankFor(b, prefix));
  const { reader } = await buildContext(opts);
  const writer = opts.apply
    ? createWriter({ baseUrl: opts["base-url"], sourceBank: opts["source-bank"] })
    : null;
  const result = await rollbackMigration({
    migration: opts.migration,
    banks,
    sourceBank: opts["source-bank"],
    reader,
    writer,
    apply: !!opts.apply,
    log: (m) => console.error(m),
  });
  console.log(`Document mang dấu migration '${opts.migration}': ${result.found.length}`);
  for (const m of result.found) console.log(`  ${m.bank}: ${m.documentId}`);
  if (!opts.apply) {
    console.log("(chạy thử — thêm --apply để xoá)");
    return 0;
  }
  console.log(`đã xoá ${result.deleted.length} document`);
  for (const e of result.errors) console.error(`  lỗi xoá ${e.bank}/${e.documentId}: ${e.reason}`);
  return result.errors.length ? 1 : 0;
}

async function main() {
  const { values: opts, positionals } = parse(process.argv.slice(2));
  if (opts.help) { console.log(USAGE); return 0; }
  opts["base-url"] ??= "http://127.0.0.1:8888";
  opts["source-bank"] ??= "memory";
  opts["ade-runs-dir"] ??= join(homedir(), ".paseo", "ade-runs");
  opts["out-dir"] ??= join(process.cwd(), ".artifacts", "mem3");

  // Lệnh positional: không đối số -> chạy thử; 'rollback' -> rollback;
  // mọi positional khác -> lỗi. Cờ --rollback tương đương 'rollback'.
  const cmd = positionals[0];
  if (positionals.length > 1 || (cmd && cmd !== "rollback")) {
    throw new Error(`lệnh không biết: ${positionals.join(" ")}\n${USAGE}`);
  }
  if (cmd === "rollback" || opts.rollback) return cmdRollback(opts);
  if (opts.apply) return cmdApply(opts);
  return cmdPlan(opts);
}

main().then((code) => process.exit(code ?? 0)).catch((err) => {
  console.error(`lỗi: ${err.message}`);
  process.exit(2);
});
