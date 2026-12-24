// collect.mjs — đọc bank nguồn và bank đích, dựng plan items (có IO).
// Dùng chung cho chạy thử và --apply: --apply dựng lại y hệt rồi đối chiếu
// sha256 với file kế hoạch đã duyệt.

import {
  documentToSource,
  operationToSource,
  buildRetainItem,
  contentShaForDedup,
  buildTargetIndex,
} from "./plan.mjs";
import { TARGET_BANKS } from "./classify.mjs";
import { sha256hex, stableDocumentId } from "./normalize.mjs";

export { TARGET_BANKS };

// Đọc toàn bộ mục của bank nguồn: documents + failed retain operations.
// Trả { documents: [source], operations: [source], invalidOps: [{key,reason}] }.
export async function collectSourceItems(reader, sourceBank, { log = () => {} } = {}) {
  const docSummaries = await reader.listAllDocuments(sourceBank);
  const documents = [];
  for (const s of docSummaries) {
    const full = await reader.getDocument(sourceBank, s.id);
    documents.push(documentToSource(full));
  }

  const ops = await reader.listAllOperations(sourceBank, { status: "failed", type: "retain" });
  const operations = [];
  const invalidOps = [];
  for (const o of ops) {
    const full = await reader.getOperation(sourceBank, o.id, { includePayload: true });
    if (full?.status === "not_found") {
      invalidOps.push({ key: `op:${o.id}`, reason: "operation không còn tồn tại (not_found)" });
      continue;
    }
    const src = operationToSource(full);
    if (src.payloadItemCount !== 1) {
      invalidOps.push({ key: src.key, reason: `payload có ${src.payloadItemCount} contents, cần đúng 1` });
      continue;
    }
    operations.push(src);
  }
  log(`nguồn ${sourceBank}: ${documents.length} document, ${operations.length} op retain lỗi (${invalidOps.length} op không hợp lệ)`);
  return { documents, operations, invalidOps };
}

// Dựng plan items từ sources + phân loại + decisions + buildRetainItem.
// classifyFn: (source) => {target, confidence, reasons, evidence}
// Trả { items, invalid } — items cho planActions; invalid: mục không dựng được.
export function buildPlanItems({ documents = [], operations = [], invalidOps = [], classifyFn, decisions = {}, migration, sourceBank }) {
  const items = [];
  const invalid = [...invalidOps];

  const push = (src) => {
    const cls = classifyFn(src);
    const dec = decisions?.[src.key];
    let built;
    try {
      built = buildRetainItem(src, { migration, sourceBank });
    } catch (err) {
      // sourceId/migration/sourceBank thiếu -> mục invalid, không làm hỏng plan
      // (invalid.push nằm ở nhánh !built.ok bên dưới, tránh ghi trùng)
      built = { ok: false, warnings: [err.message] };
    }
    const documentId = stableDocumentId(src.kind, src.sourceId);
    items.push({
      key: src.key,
      kind: src.kind,
      sourceId: src.sourceId,
      operationId: src.operationId ?? null,
      target: cls.target,
      confidence: cls.confidence,
      reasons: cls.reasons,
      evidence: cls.evidence,
      decision: dec ?? null,
      documentId,
      contentSha: contentShaForDedup(src.content),
      rawContentSha: sha256hex(String(src.content ?? "")),
      recoveredOpId: src.kind === "operation" ? (src.operationId ?? src.sourceId) : null,
      sourceKey: `${migration}|${sourceBank}|${src.sourceId}`,
      buildOk: built.ok,
      buildError: built.ok ? null : (built.warnings ?? []).join("; "),
      timestamp: built.ok ? built.item.timestamp : null,
      item: built.ok ? built.item : null,
      warnings: built.warnings ?? [],
    });
    if (!built.ok) {
      invalid.push({ key: src.key, reason: `không dựng được bản ghi: ${(built.warnings ?? []).join("; ")}` });
    }
  };

  for (const s of documents) push(s);
  for (const s of operations) push(s);
  return { items, invalid };
}

// Đọc ba bank đích; bank 404 -> rỗng + cờ sẽ-tạo. Trả
// { bankDocs: {bank:[fullDoc]}, missingBanks: [bank], index }.
export async function collectTargetBanks(reader, { banks = TARGET_BANKS, log = () => {} } = {}) {
  const bankDocs = {};
  const missingBanks = [];
  for (const bank of banks) {
    let exists = false;
    try {
      exists = await reader.bankExists(bank);
    } catch (err) {
      throw new Error(`bank đích '${bank}' lỗi khi kiểm tra: ${err.message}`);
    }
    if (!exists) {
      missingBanks.push(bank);
      bankDocs[bank] = [];
      log(`bank đích '${bank}': chưa tồn tại (404) — sẽ được tạo khi --apply`);
      continue;
    }
    const summaries = await reader.listAllDocuments(bank);
    const docs = [];
    for (const s of summaries) docs.push(await reader.getDocument(bank, s.id));
    bankDocs[bank] = docs;
    log(`bank đích '${bank}': ${docs.length} document`);
  }
  return { bankDocs, missingBanks, index: buildTargetIndex(bankDocs) };
}
