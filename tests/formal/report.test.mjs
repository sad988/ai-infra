// Tests cho memory-migrate/report.mjs — cảnh báo timestamp (event_date thiếu
// múi giờ / sai định dạng) phải hiện trong plan JSON và báo cáo Markdown,
// không bị nuốt (review MEM-3 part 2).
import { describe, it, expect } from "vitest";
import { buildPlanJson, renderMarkdown } from "../../memory-migrate/report.mjs";
import { buildPlanItems } from "../../memory-migrate/collect.mjs";
import { documentToSource } from "../../memory-migrate/plan.mjs";
import { planActions } from "../../memory-migrate/plan.mjs";
import { effectiveTarget } from "../../memory-migrate/plan.mjs";

const OPTS = { migration: "mem3-test", sourceBank: "memory" };

function docWith(eventDateRaw, hasEventDate = true, createdAt = "2024-01-02T03:04:05Z") {
   // Fixture nội dung bịa.
  return {
    id: "doc-1",
    original_text: "Noi dung bia ve TCI_PE phan quyen.",
    tags: ["tci_pe"],
    document_metadata: {},
    retain_params: hasEventDate ? { event_date: eventDateRaw, context: "ctx" } : { context: "ctx" },
    created_at: createdAt,
  };
}

function classifyHigh() {
  return { target: "tci-pe", confidence: "cao", reasons: ["[mạnh] tag 'tci-pe'"], evidence: {} };
}

function rowsFor(srcDoc) {
  const src = documentToSource(srcDoc);
  const { items } = buildPlanItems({
    documents: [src], operations: [], invalidOps: [],
    classifyFn: classifyHigh, decisions: {}, ...OPTS,
  });
  const actions = planActions(items, { decisions: {}, index: { banks: {}, docBank: new Map() } });
  const byKey = new Map(actions.map((a) => [a.key, a]));
  return items.map((it) => ({
    key: it.key, kind: it.kind, target: effectiveTarget(it, {}), confidence: it.confidence,
    decision: it.decision, documentId: it.documentId,
    action: byKey.get(it.key)?.action ?? "stay", reason: byKey.get(it.key)?.reason ?? null,
    content: src.content, timestamp: it.timestamp,
    reasons: it.reasons, warnings: it.warnings ?? [],
  }));
}

describe("cảnh báo timestamp lộ ra plan JSON + report", () => {
  it("event_date hợp lệ nhưng thiếu múi giờ -> timestamp gửi nguyên + warning hiện", () => {
    const src = documentToSource(docWith("2024-05-06T07:08:09"));
    const { items } = buildPlanItems({
      documents: [src], operations: [], invalidOps: [],
      classifyFn: classifyHigh, decisions: {}, ...OPTS,
    });
    expect(items[0].timestamp).toBe("2024-05-06T07:08:09");
    expect(items[0].warnings.some((w) => w.includes("thiếu múi giờ"))).toBe(true);

    const plan = buildPlanJson({
      migration: OPTS.migration, sourceBank: OPTS.sourceBank,
      items, actions: planActions(items, {}), invalid: [], warnings: [], missingBanks: [], decisions: {},
    });
    expect(plan.items[0].warnings.some((w) => w.includes("thiếu múi giờ"))).toBe(true);

    const md = renderMarkdown({
      migration: OPTS.migration, sourceBank: OPTS.sourceBank,
      rows: rowsFor(docWith("2024-05-06T07:08:09")), invalid: [],
      warnings: [], missingBanks: [], counts: { total: 1, targets: ["tci-pe"] },
    });
    expect(md).toContain("cảnh báo: event_date hợp lệ nhưng thiếu múi giờ");
  });

  it("event_date sai định dạng -> timestamp=created_at + warning + source_event_date_raw", () => {
    const src = documentToSource(docWith("khong-phai-ngay"));
    const { items } = buildPlanItems({
      documents: [src], operations: [], invalidOps: [],
      classifyFn: classifyHigh, decisions: {}, ...OPTS,
    });
    expect(items[0].timestamp).toBe("2024-01-02T03:04:05Z");
    expect(items[0].warnings.some((w) => w.includes("sai định dạng"))).toBe(true);
    expect(items[0].item.metadata.source_event_date_raw).toBe("khong-phai-ngay");
  });

  it("event_date vắng mặt -> dùng created_at, không warning", () => {
    const { items } = buildPlanItems({
      documents: [documentToSource(docWith(undefined, false))],
      operations: [], invalidOps: [],
      classifyFn: classifyHigh, decisions: {}, ...OPTS,
    });
    expect(items[0].timestamp).toBe("2024-01-02T03:04:05Z");
    expect(items[0].warnings).toEqual([]);
  });
});
