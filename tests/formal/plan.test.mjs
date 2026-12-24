// Tests cho planActions + adapters + target index (plan.mjs) — dữ liệu bịa.
import { describe, it, expect } from "vitest";
import {
  documentToSource,
  operationToSource,
  buildRetainItem,
  contentShaForDedup,
  indexTargetBank,
  buildTargetIndex,
  planActions,
  validateDecisions,
  checkTargetDuplicate,
} from "../../memory-migrate/plan.mjs";
import { sha256hex } from "../../memory-migrate/normalize.mjs";

function mkItem(over = {}) {
  return {
    key: "doc:x",
    kind: "document",
    sourceId: "x",
    target: "tci-clm",
    confidence: "cao",
    documentId: "mem3-doc-x",
    contentSha: "sha-n",
    rawContentSha: "sha-r",
    recoveredOpId: null,
    sourceKey: "mig|memory|x",
    buildOk: true,
    ...over,
  };
}

describe("adapters", () => {
  it("documentToSource giữ content/context/tags/metadata và event_date", () => {
    const s = documentToSource({
      id: "d1", original_text: "noi dung", created_at: "2026-01-01T00:00:00+00:00",
      retain_params: { context: "ctx", event_date: "2025-01-01" },
      document_metadata: { a: "b" }, tags: ["T1"],
    });
    expect(s).toMatchObject({
      kind: "document", key: "doc:d1", sourceId: "d1", content: "noi dung",
      context: "ctx", eventDatePresent: true, eventDateRaw: "2025-01-01",
      createdAt: "2026-01-01T00:00:00+00:00",
    });
    expect(s.metadata).toEqual({ a: "b" });
  });

  it("operationToSource đọc payload contents[0] và đánh dấu số lượng", () => {
    const s = operationToSource({
      id: "op1", operation_id: "op1", created_at: "2026-01-01T00:00:00+00:00",
      task_payload: { contents: [{ content: "c", context: "x", tags: ["t"], event_date: null, metadata: { m: "1" } }] },
    });
    expect(s).toMatchObject({
      kind: "operation", key: "op:op1", sourceId: "op1", operationId: "op1",
      content: "c", context: "x", payloadItemCount: 1, eventDatePresent: true, eventDateRaw: null,
    });
    expect(s.metadata).toEqual({ m: "1" });
  });
});

describe("indexTargetBank / buildTargetIndex", () => {
  it("gom docIds, contentShas, metaShas, recoveredOps, sourceKeys", () => {
    const idx = indexTargetBank([
      { id: "mem3-doc-a", original_text: "  Xin   chào \n", document_metadata: { migration: "m1", source_bank: "memory", source_id: "a", source_content_sha256: "rs", recovered_from_operation: "op9" } },
      { id: "other", original_text: "xyz" },
    ]);
    expect(idx.docIds.has("mem3-doc-a")).toBe(true);
    expect(idx.contentShas.has(contentShaForDedup("Xin chào"))).toBe(true);
    expect(idx.metaShas.has("rs")).toBe(true);
    expect(idx.recoveredOps.has("op9")).toBe(true);
    expect(idx.sourceKeys.has("m1|memory|a")).toBe(true);
  });

  it("buildTargetIndex ghi bank chứa documentId để phát hiện xung đột", () => {
    const idx = buildTargetIndex({
      "tci-clm": [{ id: "mem3-doc-a" }],
      "tci-pe": [{ id: "mem3-doc-b" }],
    });
    expect(idx.docBank.get("mem3-doc-a")).toBe("tci-clm");
    expect(idx.docBank.get("mem3-doc-b")).toBe("tci-pe");
  });
});

describe("planActions", () => {
  it("cao -> transfer khi đích chưa có", () => {
    const [a] = planActions([mkItem()], {});
    expect(a.action).toBe("transfer");
    expect(a.target).toBe("tci-clm");
  });

  it("vua/thap không chỉ định -> stay, không transfer", () => {
    for (const conf of ["vua", "thap"]) {
      const [a] = planActions([mkItem({ confidence: conf, target: conf === "vua" ? "tci-pe" : null })], {});
      expect(a.action).toBe("stay");
    }
  });

  it("decision gán bank -> transfer dù confidence vua", () => {
    const [a] = planActions([mkItem({ confidence: "vua", target: null })], { decisions: { "doc:x": "tci-pe" } });
    expect(a.action).toBe("transfer");
    expect(a.target).toBe("tci-pe");
  });

  it("decision keep -> keep kể cả khi cao", () => {
    const [a] = planActions([mkItem()], { decisions: { "doc:x": "keep" } });
    expect(a.action).toBe("keep");
  });

  it("document_id đã có ở đích -> skip", () => {
    const index = buildTargetIndex({ "tci-clm": [{ id: "mem3-doc-x" }] });
    const [a] = planActions([mkItem()], { index });
    expect(a.action).toBe("skip");
    expect(a.reason).toContain("document_id");
  });

  it("nội dung chuẩn hoá trùng -> skip", () => {
    const content = "  Nội   dung \n bịa ";
    const index = buildTargetIndex({ "tci-clm": [{ id: "other", original_text: content }] });
    const [a] = planActions([mkItem({ contentSha: contentShaForDedup(content) })], { index });
    expect(a.action).toBe("skip");
    expect(a.reason).toContain("nội dung");
  });

  it("recovered_from_operation trùng -> skip (chỉ op)", () => {
    const index = buildTargetIndex({
      "tci-clm": [{ id: "z", document_metadata: { recovered_from_operation: "op-1" } }],
    });
    const [a] = planActions([mkItem({ kind: "operation", recoveredOpId: "op-1" })], { index });
    expect(a.action).toBe("skip");
    // document thường có cùng recoveredOpId thì không áp skip này
    const [b] = planActions([mkItem({ kind: "document", recoveredOpId: "op-1" })], { index });
    expect(b.action).toBe("transfer");
  });

  it("sourceKey cùng migration đã migrate -> skip", () => {
    const index = buildTargetIndex({
      "tci-clm": [{ id: "z", document_metadata: { migration: "mig", source_bank: "memory", source_id: "x" } }],
    });
    const [a] = planActions([mkItem({ sourceKey: "mig|memory|x" })], { index });
    expect(a.action).toBe("skip");
  });

  it("document_id ở bank đích KHÁC -> conflict, không ghi", () => {
    const index = buildTargetIndex({ "tci-pe": [{ id: "mem3-doc-x" }] });
    const [a] = planActions([mkItem({ target: "tci-clm" })], { index });
    expect(a.action).toBe("conflict");
  });

  it("buildOk=false -> stay với lý do", () => {
    const [a] = planActions([mkItem({ buildOk: false, buildError: "created_at hỏng" })], {});
    expect(a.action).toBe("stay");
    expect(a.reason).toContain("created_at");
  });
});

describe("validateDecisions", () => {
  const keys = new Set(["doc:a", "op:b"]);

  it("chấp nhận bank đích và keep cho khoá tồn tại", () => {
    expect(() => validateDecisions({ "doc:a": "tci-clm", "op:b": "keep" }, keys)).not.toThrow();
    expect(() => validateDecisions({}, keys)).not.toThrow();
    expect(() => validateDecisions(undefined, keys)).not.toThrow();
  });

  it("từ chối giá trị không hợp lệ ('Keep', 'TCI-CLM', số, null)", () => {
    for (const bad of ["Keep", "keep ", "TCI-CLM", "memory", 1, null, true, ["tci-clm"]]) {
      expect(() => validateDecisions({ "doc:a": bad }, keys)).toThrow(/không hợp lệ/);
    }
  });

  it("từ chối khoá sai dạng và khoá trỏ mục không tồn tại", () => {
    expect(() => validateDecisions({ "doc:a": "keep", "xyz": "keep" }, keys)).toThrow(/doc:<id>/);
    expect(() => validateDecisions({ "doc:khong-co": "tci-pe" }, keys)).toThrow(/không có trong nguồn/);
    // không truyền itemKeys -> chỉ kiểm dạng + giá trị
    expect(() => validateDecisions({ "doc:bất-kỳ": "ade" })).not.toThrow();
  });
});

describe("checkTargetDuplicate", () => {
  it("skip khi document_id đã có ở đích, conflict khi ở bank khác", () => {
    const index = buildTargetIndex({
      "tci-clm": [{ id: "mem3-doc-x" }],
      "tci-pe": [{ id: "mem3-doc-y" }],
    });
    expect(checkTargetDuplicate({ target: "tci-clm", documentId: "mem3-doc-x" }, index))
      .toMatchObject({ action: "skip" });
    expect(checkTargetDuplicate({ target: "tci-clm", documentId: "mem3-doc-y" }, index))
      .toMatchObject({ action: "conflict" });
    expect(checkTargetDuplicate({ target: "tci-clm", documentId: "mem3-doc-z" }, index)).toBeNull();
    expect(checkTargetDuplicate({ target: "tci-clm" }, index)).toBeNull();
  });
});
