// normalize.mjs — chuẩn hoá tag, metadata nguồn, document_id ổn định.
// Thuần hàm, không IO (trừ sha256 qua node:crypto).

import { createHash } from "node:crypto";

// Tag: NFC, trim, viết thường, '_' và khoảng trắng -> '-', gộp '-' liền nhau,
// giữ ':', bỏ trùng (giữ thứ tự đầu). Ví dụ: 'TCI_PE'->'tci-pe',
// 'project:TCI_CLM'->'project:tci-clm', 'TSKT'->'tskt', 'q-163'->'q-163'.
export function normalizeTags(tags) {
  if (!Array.isArray(tags)) return [];
  const out = [];
  const seen = new Set();
  for (const raw of tags) {
    if (raw == null) continue;
    const t = String(raw)
      .normalize("NFC")
      .trim()
      .toLowerCase()
      .replace(/[\s_]+/g, "-")
      .replace(/-+/g, "-")
      .replace(/^-|-$/g, "");
    if (!t || seen.has(t)) continue;
    seen.add(t);
    out.push(t);
  }
  return out;
}

export function sha256hex(text) {
  return createHash("sha256").update(String(text), "utf8").digest("hex");
}

// document_id ổn định: mem3-doc-<id gốc> | mem3-op-<id gốc>. Chạy lại cùng
// nguồn -> cùng id -> không sinh bản trùng.
export function stableDocumentId(kind, sourceId) {
  const prefix = kind === "operation" ? "mem3-op-" : "mem3-doc-";
  return `${prefix}${sourceId}`;
}

// Khoá metadata do migration thêm — tất cả giá trị là chuỗi.
export const SOURCE_METADATA_KEYS = Object.freeze([
  "migration",
  "source_bank",
  "source_kind",
  "source_id",
  "source_timestamp",
  "source_content_sha256",
  "recovered_from_operation",
  "source_event_date_raw",
]);

// Gộp metadata gốc với metadata nguồn — API chỉ nhận giá trị chuỗi nên mọi
// giá trị đều ép String (object -> JSON). Khoá gốc trùng tên khoá migration
// -> giữ bản gốc dưới 'orig_<khoá>'.
export function mergeSourceMetadata(originalMeta, sourceFields) {
  const str = (v) => (typeof v === "string" ? v : v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));
  const merged = {};
  if (originalMeta && typeof originalMeta === "object") {
    for (const [k, v] of Object.entries(originalMeta)) merged[k] = str(v);
  }
  // Khoá 'orig_<k>' đã bị metadata gốc chiếm -> tìm đuôi rảnh kế tiếp
  // (orig_<k>_2, orig_<k>_3...) để không mất dữ liệu gốc nào.
  const freeOrigKey = (base) => {
    let k = base;
    for (let i = 2; k in merged; i++) k = `${base}_${i}`;
    return k;
  };
  for (const [key, value] of Object.entries(sourceFields)) {
    if (value === undefined || value === null) continue;
    if (key in merged) merged[freeOrigKey(`orig_${key}`)] = merged[key];
    merged[key] = String(value);
  }
  return merged;
}
