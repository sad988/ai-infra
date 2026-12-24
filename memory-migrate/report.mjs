// report.mjs — ghi plan JSON (không chứa nội dung) và báo cáo Markdown.

import { writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { effectiveTarget } from "./plan.mjs";

// Plan JSON: đủ để --apply duyệt lại, KHÔNG chứa nội dung ký ức.
export function buildPlanJson({ migration, sourceBank, adeRunsDir, decisionsFile, items, actions, invalid, warnings, missingBanks, decisions = {} }) {
  const byKey = new Map(actions.map((a) => [a.key, a]));
  return {
    migration,
    source_bank: sourceBank,
    ade_runs_dir: adeRunsDir ?? null,
    decisions_file: decisionsFile ?? null,
    target_banks_missing: missingBanks ?? [],
    warnings: warnings ?? [],
    items: items.map((it) => {
      const a = byKey.get(it.key) ?? {};
      return {
        key: it.key,
        kind: it.kind,
        source_id: it.sourceId,
        target: effectiveTarget(it, decisions) ?? it.target,
        confidence: it.confidence,
        reasons: it.reasons ?? [],
        decision: it.decision ?? null,
        document_id: it.documentId,
        content_sha256: it.contentSha,
        source_content_sha256: it.rawContentSha,
        timestamp: it.timestamp,
        warnings: it.warnings ?? [],
        action: a.action ?? "stay",
        reason: a.reason ?? null,
      };
    }),
    invalid: invalid ?? [],
  };
}

function excerpt(text, n = 80) {
  const s = String(text ?? "").replace(/\s+/g, " ").trim();
  return s.length > n ? `${s.slice(0, n)}…` : s;
}

// rows: plan items đã trộn action + content (chỉ để hiển thị trong báo cáo,
// báo cáo nằm trong .artifacts/ không vào git).
export function renderMarkdown({ migration, sourceBank, rows, invalid, warnings, missingBanks, counts }) {
  const lines = [];
  lines.push(`# MEM-3 báo cáo chạy thử — bank \`${sourceBank}\` → ${counts.targets.join(", ")}`);
  lines.push("");
  lines.push(`- Migration: \`${migration}\``);
  lines.push(`- Bank đích chưa tồn tại (sẽ tạo khi --apply): ${missingBanks.length ? missingBanks.map((b) => `\`${b}\``).join(", ") : "không"}`);
  lines.push(`- Tổng: ${counts.total} mục — transfer ${counts.transfer}, skip ${counts.skip}, keep ${counts.keep}, stay ${counts.stay}, conflict ${counts.conflict}, invalid ${invalid.length}`);
  lines.push("");
  if (warnings?.length) {
    lines.push("## Cảnh báo");
    for (const w of warnings) lines.push(`- ${w}`);
    lines.push("");
  }

  const uncertain = rows.filter((r) => ["stay", "conflict", "invalid"].includes(r.action) || r.action === "skip");
  const certain = rows.filter((r) => !uncertain.includes(r));

  const reasonText = (r) => {
    const cls = (r.reasons ?? []).filter(Boolean).join("; ");
    const warns = (r.warnings ?? []).filter(Boolean).map((w) => `cảnh báo: ${w}`);
    return [cls || r.reason || "", ...warns].filter(Boolean).join("; ");
  };

  lines.push("## Mục chắc chắn (cao / được chỉ định) — sẽ chuyển khi --apply");
  lines.push("");
  lines.push("| key | loại | đích | confidence | action | lý do | trích nội dung |");
  lines.push("|---|---|---|---|---|---|---|");
  for (const r of certain) {
    lines.push(`| ${r.key} | ${r.kind} | ${r.target ?? "—"} | ${r.confidence ?? "—"} | ${r.action} | ${reasonText(r)} | ${excerpt(r.content)} |`);
  }
  lines.push("");

  lines.push("## Mục không chắc chắn / cần người quyết (ở lại `memory`)");
  lines.push("");
  lines.push("| key | loại | phân loại | action | lý do | trích nội dung |");
  lines.push("|---|---|---|---|---|---|");
  for (const r of uncertain) {
    const cls = `${r.target ?? "—"}/${r.confidence}`;
    lines.push(`| ${r.key} | ${r.kind} | ${cls} | ${r.action} | ${reasonText(r)} | ${excerpt(r.content)} |`);
  }
  for (const inv of invalid) {
    lines.push(`| ${inv.key} | — | — | invalid | ${inv.reason} | — |`);
  }
  lines.push("");
  lines.push("> Để chuyển mục không chắc: thêm vào file `--decisions` dạng `{ \"doc:<id>\": \"tci-clm\" }` hoặc `{ \"op:<id>\": \"keep\" }` rồi chạy lại.");
  lines.push("");
  return lines.join("\n");
}

export async function writePlanAndReport(outDir, { planJson, markdown, stamp }) {
  await mkdir(outDir, { recursive: true });
  const planPath = join(outDir, `plan-${stamp}.json`);
  const reportPath = join(outDir, `report-${stamp}.md`);
  await writeFile(planPath, JSON.stringify(planJson, null, 2) + "\n", "utf8");
  await writeFile(reportPath, markdown, "utf8");
  return { planPath, reportPath };
}
