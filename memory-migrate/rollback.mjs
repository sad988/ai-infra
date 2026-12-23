// rollback.mjs — quay lại một đợt migration MEM-3.
// Document "mang dấu của đợt" = document_id bắt đầu 'mem3-' VÀ
// document_metadata.migration === <migration> (đúng định nghĩa FP-5).
// Mặc định CHỈ liệt kê; --apply mới xoá, và chỉ xoá đúng các document đó ở
// các bank đích — không đụng bank nguồn, không đụng document khác.
// Bank được tạo mới bởi đợt migrate vẫn còn (có thể rỗng) — đó là quyết định
// của người dùng, công cụ không xoá bank.

import { DOCUMENT_ID_PREFIX, WRITABLE_BANKS, SOURCE_BANK } from "./hindsight-writer.mjs";

export const DEFAULT_TARGET_BANKS = WRITABLE_BANKS;

// doc: document tóm tắt hoặc đầy đủ; migration: id đợt.
export function isMigrationDoc(doc, migration) {
  return (
    typeof doc?.id === "string" &&
    doc.id.startsWith(DOCUMENT_ID_PREFIX) &&
    doc?.document_metadata != null &&
    typeof doc.document_metadata === "object" &&
    doc.document_metadata.migration === migration
  );
}

// bankDocsByBank: { bank: [doc summaries] } — lọc document mang dấu đợt.
export function listMigrationDocs(bankDocsByBank, migration) {
  const found = [];
  for (const [bank, docs] of Object.entries(bankDocsByBank ?? {})) {
    for (const d of docs ?? []) {
      if (isMigrationDoc(d, migration)) {
        found.push({ bank, documentId: d.id });
      }
    }
  }
  return found;
}

// Quét các bank đích (mặc định 3 bank thật; có thể truyền bank tạm
// tmp-mem3-* để kiểm tra), loại bank nguồn khỏi danh sách quét.
// apply=false -> chỉ liệt kê (0 DELETE). apply=true -> xoá từng document
// mang dấu; document_id đã qua chốt 'mem3-' của writer nên không thể va
// route khác. Lỗi từng mục được gom vào errors, không ném giữa chừng.
export async function rollbackMigration({
  migration,
  banks = DEFAULT_TARGET_BANKS,
  sourceBank = SOURCE_BANK,
  reader,
  writer,
  apply = false,
  log = () => {},
} = {}) {
  if (typeof migration !== "string" || migration.trim() === "") {
    throw new Error("rollbackMigration: thiếu migration");
  }
  if (!reader || typeof reader.listAllDocuments !== "function") {
    throw new Error("rollbackMigration: cần reader.listAllDocuments");
  }
  const scanBanks = (banks ?? DEFAULT_TARGET_BANKS).filter((b) => b !== sourceBank);

  const bankDocs = {};
  for (const bank of scanBanks) {
    // Bank đích 404 = rỗng (chưa từng ghi); lỗi khác vẫn ném để dừng.
    try {
      bankDocs[bank] = await reader.listAllDocuments(bank);
    } catch (err) {
      if (err?.status === 404) {
        bankDocs[bank] = [];
        log(`bank '${bank}' chưa tồn tại — coi như rỗng`);
        continue;
      }
      throw err;
    }
  }
  const found = listMigrationDocs(bankDocs, migration);
  const result = { migration, found, deleted: [], errors: [], applied: apply };

  if (!apply) {
    log(`chạy thử: ${found.length} document mang dấu migration '${migration}' (thêm --apply để xoá)`);
    return result;
  }
  if (!writer || typeof writer.deleteDocument !== "function") {
    throw new Error("rollbackMigration --apply: cần writer.deleteDocument");
  }
  for (const { bank, documentId } of found) {
    try {
      await writer.deleteDocument(bank, documentId);
      result.deleted.push({ bank, documentId });
      log(`đã xoá ${bank}/${documentId}`);
    } catch (err) {
      result.errors.push({ bank, documentId, reason: err.message });
      log(`lỗi xoá ${bank}/${documentId}: ${err.message}`);
    }
  }
  return result;
}
