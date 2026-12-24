// Tests cho memory-migrate/normalize.mjs + plan.mjs (resolveTimestamp,
// buildRetainItem). Fixture là nội dung bịa.
import { describe, it, expect } from "vitest";
import {
  normalizeTags,
  stableDocumentId,
  mergeSourceMetadata,
  sha256hex,
} from "../../memory-migrate/normalize.mjs";
import { resolveTimestamp, buildRetainItem, isValidIsoDateTime } from "../../memory-migrate/plan.mjs";

describe("normalizeTags", () => {
  it("gộp hoa thường, _ và khoảng trắng, giữ ':' và '-', bỏ trùng", () => {
    expect(normalizeTags(["ade", "ADE", "TCI_PE", "tci_pe", "tci-pe", "tskt", "TSKT", "e2e", "E2E", "q-163", "Q-163", "project:tci-clm", "project:TCI_CLM"])).toEqual([
      "ade", "tci-pe", "tskt", "e2e", "q-163", "project:tci-clm",
    ]);
  });

  it("gộp '-' liền nhau, trim, bỏ phần tử rỗng/null", () => {
    expect(normalizeTags(["  Foo__Bar  ", "--baz--", "", null, "foo-bar"])).toEqual(["foo-bar", "baz"]);
  });

  it("không phải mảng -> []", () => {
    expect(normalizeTags(null)).toEqual([]);
    expect(normalizeTags("ade")).toEqual([]);
  });
});

describe("stableDocumentId", () => {
  it("ổn định theo kind + id gốc", () => {
    expect(stableDocumentId("document", "abc")).toBe("mem3-doc-abc");
    expect(stableDocumentId("operation", "op1")).toBe("mem3-op-op1");
    expect(stableDocumentId("document", "abc")).toBe(stableDocumentId("document", "abc"));
  });
});

describe("mergeSourceMetadata", () => {
  it("thêm metadata nguồn dạng chuỗi, giữ metadata gốc (ép string vì API chỉ nhận chuỗi)", () => {
    const m = mergeSourceMetadata({ foo: "bar", n: 3 }, { migration: "mig1", source_id: "x" });
    expect(m).toEqual({ foo: "bar", n: "3", migration: "mig1", source_id: "x" });
  });

  it("khoá gốc trùng tên -> bản gốc giữ dưới orig_", () => {
    const m = mergeSourceMetadata({ migration: "cu", source_id: "goc" }, { migration: "mig1", source_id: "x" });
    expect(m.orig_migration).toBe("cu");
    expect(m.migration).toBe("mig1");
    expect(m.orig_source_id).toBe("goc");
    expect(m.source_id).toBe("x");
  });

  it("orig_<k> đã bị metadata gốc chiếm -> chọn khoá rảnh, không mất dữ liệu", () => {
    const m = mergeSourceMetadata(
      { migration: "a", orig_migration: "b", orig_migration_2: "c" },
      { migration: "mig1" },
    );
    // cả ba giá trị gốc đều còn: 'a' phải chuyển sang khoá rảnh
    const values = Object.values(m);
    expect(values).toContain("a");
    expect(values).toContain("b");
    expect(values).toContain("c");
    expect(m.migration).toBe("mig1");
    // 'b' và 'c' giữ nguyên khoá gốc
    expect(m.orig_migration).toBe("b");
    expect(m.orig_migration_2).toBe("c");
    // 'a' nằm ở orig_migration_3 (orig_migration và _2 đã bận)
    expect(m.orig_migration_3).toBe("a");
  });
});

describe("resolveTimestamp — 5 trường hợp", () => {
  it("1. event_date hợp lệ -> gửi nguyên chuỗi", () => {
    const r = resolveTimestamp({ eventDatePresent: true, eventDateRaw: "2026-12-23T11:40:00+07:00", createdAt: "2026-01-01T00:00:00+00:00" });
    expect(r).toMatchObject({ ok: true, timestamp: "2026-12-23T11:40:00+07:00" });
    expect(r.warnings).toEqual([]);
  });

  it("1b. event_date hợp lệ nhưng thiếu múi giờ -> gửi nguyên + cảnh báo", () => {
    const r = resolveTimestamp({ eventDatePresent: true, eventDateRaw: "2026-12-23T11:40:00", createdAt: "2026-01-01T00:00:00+00:00" });
    expect(r.ok).toBe(true);
    expect(r.timestamp).toBe("2026-12-23T11:40:00");
    expect(r.warnings.some((w) => w.includes("múi giờ"))).toBe(true);
  });

  it("2. event_date null -> 'unset'", () => {
    const r = resolveTimestamp({ eventDatePresent: true, eventDateRaw: null, createdAt: "2026-01-01T00:00:00+00:00" });
    expect(r).toMatchObject({ ok: true, timestamp: "unset" });
  });

  it("3. vắng mặt/rỗng -> created_at gốc", () => {
    expect(resolveTimestamp({ eventDatePresent: false, createdAt: "2026-01-02T03:04:05+00:00" }).timestamp).toBe("2026-01-02T03:04:05+00:00");
    expect(resolveTimestamp({ eventDatePresent: true, eventDateRaw: "  ", createdAt: "2026-01-02T03:04:05+00:00" }).timestamp).toBe("2026-01-02T03:04:05+00:00");
  });

  it("4. event_date sai định dạng -> created_at + cảnh báo + source_event_date_raw", () => {
    const r = resolveTimestamp({ eventDatePresent: true, eventDateRaw: "hom-qua-kho-hieu", createdAt: "2026-01-02T03:04:05+00:00" });
    expect(r.ok).toBe(true);
    expect(r.timestamp).toBe("2026-01-02T03:04:05+00:00");
    expect(r.sourceEventDateRaw).toBe("hom-qua-kho-hieu");
    expect(r.warnings.some((w) => w.includes("sai định dạng"))).toBe(true);
  });

  it("5. created_at cũng không hợp lệ -> needsDecision, KHÔNG dùng giờ hiện tại", () => {
    const r = resolveTimestamp({ eventDatePresent: false, createdAt: "không phải ngày" });
    expect(r.ok).toBe(false);
    expect(r.needsDecision).toBe(true);
    expect(r.timestamp).toBeUndefined();
  });

  it("5b. event_date sai + created_at sai -> needsDecision", () => {
    const r = resolveTimestamp({ eventDatePresent: true, eventDateRaw: "xxx", createdAt: "yyy" });
    expect(r.ok).toBe(false);
    expect(r.needsDecision).toBe(true);
  });

  it("4b. event_date không phải chuỗi (số/object/false) -> created_at + cảnh báo + raw dạng chuỗi", () => {
    for (const [raw, expected] of [[123, "123"], [false, "false"], [{ d: 1 }, '{"d":1}']]) {
      const r = resolveTimestamp({ eventDatePresent: true, eventDateRaw: raw, createdAt: "2026-01-02T03:04:05+00:00" });
      expect(r.ok).toBe(true);
      expect(r.timestamp).toBe("2026-01-02T03:04:05+00:00");
      expect(r.sourceEventDateRaw).toBe(expected);
      expect(r.warnings.some((w) => w.includes("không phải chuỗi"))).toBe(true);
    }
  });

  it("event_date ngày không tồn tại trên lịch (2026-02-30) -> coi như sai định dạng", () => {
    const r = resolveTimestamp({ eventDatePresent: true, eventDateRaw: "2026-02-30T10:00:00Z", createdAt: "2026-01-02T03:04:05+00:00" });
    expect(r.timestamp).toBe("2026-01-02T03:04:05+00:00");
    expect(r.sourceEventDateRaw).toBe("2026-02-30T10:00:00Z");
  });
});

describe("isValidIsoDateTime", () => {
  it("nhận ISO, từ chối rác", () => {
    expect(isValidIsoDateTime("2026-12-23T11:40:00+07:00")).toBe(true);
    expect(isValidIsoDateTime("2026-12-23")).toBe(true);
    expect(isValidIsoDateTime("unset")).toBe(false);
    expect(isValidIsoDateTime("2026-13-45T99:99")).toBe(false);
    expect(isValidIsoDateTime(123)).toBe(false);
  });

  it("từ chối ngày không tồn tại và đuôi rác; nhận offset ±hh", () => {
    // ngày ảo trên lịch — Date.parse của JS từng 'chấp nhận' lenient
    expect(isValidIsoDateTime("2026-02-30T10:00:00Z")).toBe(false);
    expect(isValidIsoDateTime("2026-04-31")).toBe(false);
    expect(isValidIsoDateTime("2025-02-29")).toBe(false); // 2025 không nhuận
    expect(isValidIsoDateTime("2024-02-29")).toBe(true);  // 2024 nhuận
    // rác đuôi chuỗi
    expect(isValidIsoDateTime("2026-12-23 (rac)")).toBe(false);
    expect(isValidIsoDateTime("2026-12-23 11:40 PM")).toBe(false);
    expect(isValidIsoDateTime("2026-12-23T10:00:00Z trailing")).toBe(false);
    // offset ±hh hợp lệ (trước bị từ chối)
    expect(isValidIsoDateTime("2026-12-23T10:00:00+07")).toBe(true);
    expect(isValidIsoDateTime("2026-12-23T10:00:00-05")).toBe(true);
    expect(isValidIsoDateTime("2026-12-23T10:00:00+0700")).toBe(true);
    expect(isValidIsoDateTime("2026-12-23T10:00:00+07:30")).toBe(true);
    // offset quá giới hạn
    expect(isValidIsoDateTime("2026-12-23T10:00:00+15")).toBe(false);
    expect(isValidIsoDateTime("2026-12-23T10:00:00+14:01")).toBe(false);
    // created_at thực tế của Hindsight: micro-giây + offset
    expect(isValidIsoDateTime("2026-12-19T10:22:14.227910+00:00")).toBe(true);
    expect(isValidIsoDateTime("2026-12-23T09:05:57.062Z")).toBe(true);
    // ngày giờ không tz vẫn hợp lệ (cảnh báo múi giờ xử lý riêng)
    expect(isValidIsoDateTime("2026-12-23T11:40:00")).toBe(true);
  });
});

describe("buildRetainItem", () => {
  const base = {
    kind: "document",
    sourceId: "doc-1",
    content: "nội dung bịa để test",
    context: "ctx bịa",
    tags: ["TSKT", "project:TCI_CLM"],
    metadata: { ghi_chu: "goc" },
    eventDatePresent: false,
    createdAt: "2026-01-02T03:04:05+00:00",
  };

  it("giữ nguyên content/context, chuẩn hoá tag, thêm metadata nguồn chuỗi", () => {
    const r = buildRetainItem(base, { migration: "mig-1", sourceBank: "memory" });
    expect(r.ok).toBe(true);
    expect(r.documentId).toBe("mem3-doc-doc-1");
    expect(r.item.content).toBe(base.content);
    expect(r.item.context).toBe("ctx bịa");
    expect(r.item.tags).toEqual(["tskt", "project:tci-clm"]);
    expect(r.item.timestamp).toBe("2026-01-02T03:04:05+00:00");
    expect(r.item.metadata).toMatchObject({
      ghi_chu: "goc",
      migration: "mig-1",
      source_bank: "memory",
      source_kind: "document",
      source_id: "doc-1",
      source_timestamp: "2026-01-02T03:04:05+00:00",
    });
    expect(typeof r.item.metadata.source_content_sha256).toBe("string");
    expect(r.item.metadata.source_content_sha256).toBe(sha256hex(base.content));
    expect(r.item.metadata.recovered_from_operation).toBeUndefined();
  });

  it("operation: document_id mem3-op-, metadata có recovered_from_operation", () => {
    const r = buildRetainItem(
      { ...base, kind: "operation", sourceId: "op-9", operationId: "op-9", metadata: null },
      { migration: "mig-1", sourceBank: "memory" },
    );
    expect(r.documentId).toBe("mem3-op-op-9");
    expect(r.item.metadata.recovered_from_operation).toBe("op-9");
    expect(r.item.metadata.source_kind).toBe("operation");
  });

  it("metadata gốc trùng khoá migration -> orig_", () => {
    const r = buildRetainItem(
      { ...base, metadata: { migration: "cu", source_bank: "x" } },
      { migration: "mig-1", sourceBank: "memory" },
    );
    expect(r.item.metadata.orig_migration).toBe("cu");
    expect(r.item.metadata.orig_source_bank).toBe("x");
    expect(r.item.metadata.migration).toBe("mig-1");
  });

  it("event_date hợp lệ -> timestamp là event_date, không phải created_at", () => {
    const r = buildRetainItem(
      { ...base, eventDatePresent: true, eventDateRaw: "2025-05-05T10:00:00+00:00" },
      { migration: "m", sourceBank: "memory" },
    );
    expect(r.item.timestamp).toBe("2025-05-05T10:00:00+00:00");
  });

  it("event_date null -> timestamp 'unset'", () => {
    const r = buildRetainItem(
      { ...base, eventDatePresent: true, eventDateRaw: null },
      { migration: "m", sourceBank: "memory" },
    );
    expect(r.item.timestamp).toBe("unset");
  });

  it("event_date sai -> timestamp created_at + source_event_date_raw", () => {
    const r = buildRetainItem(
      { ...base, eventDatePresent: true, eventDateRaw: "rac" },
      { migration: "m", sourceBank: "memory" },
    );
    expect(r.item.timestamp).toBe("2026-01-02T03:04:05+00:00");
    expect(r.item.metadata.source_event_date_raw).toBe("rac");
  });

  it("created_at hỏng -> ok:false needsDecision, không dùng giờ hiện tại", () => {
    const r = buildRetainItem({ ...base, createdAt: "khong-phai-ngay" }, { migration: "m", sourceBank: "memory" });
    expect(r.ok).toBe(false);
    expect(r.needsDecision).toBe(true);
    expect(r.item).toBeUndefined();
  });

  it("nội dung rỗng -> needsDecision", () => {
    const r = buildRetainItem({ ...base, content: "   " }, { migration: "m", sourceBank: "memory" });
    expect(r.ok).toBe(false);
    expect(r.needsDecision).toBe(true);
  });

  it("thiếu sourceId / migration / sourceBank -> ném lỗi (không sinh document_id 'undefined')", () => {
    expect(() => buildRetainItem({ ...base, sourceId: undefined }, { migration: "m", sourceBank: "memory" })).toThrow(/sourceId/);
    expect(() => buildRetainItem({ ...base, sourceId: "" }, { migration: "m", sourceBank: "memory" })).toThrow(/sourceId/);
    expect(() => buildRetainItem({ ...base, sourceId: "  " }, { migration: "m", sourceBank: "memory" })).toThrow(/sourceId/);
    expect(() => buildRetainItem(base, { migration: "", sourceBank: "memory" })).toThrow(/migration/);
    expect(() => buildRetainItem(base, { migration: "m", sourceBank: null })).toThrow(/sourceBank/);
    expect(() => buildRetainItem(base)).toThrow();
  });

  it("event_date không phải chuỗi -> timestamp created_at + source_event_date_raw", () => {
    const r = buildRetainItem(
      { ...base, eventDatePresent: true, eventDateRaw: 1728000000 },
      { migration: "m", sourceBank: "memory" },
    );
    expect(r.item.timestamp).toBe("2026-01-02T03:04:05+00:00");
    expect(r.item.metadata.source_event_date_raw).toBe("1728000000");
  });
});
