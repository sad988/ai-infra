// hindsight-writer.mjs — lớp GHI Hindsight. CHỈ được tạo khi có --apply.
// Chỉ nhận ba bank đích tci-clm|tci-pe|ade (và bank tạm tmp-mem3-* phục vụ
// kiểm tra); luôn từ chối bank nguồn và mọi bank khác (assertWritableBank).
// Mọi đường ghi (retain/createBank/deleteDocument) và cả getOperation đều
// đi qua cùng một chốt assertAllowed -> không đường nào lọt bank nguồn.

import { HindsightError, BankNotFoundError } from "./hindsight-errors.mjs";

export { HindsightError, BankNotFoundError };

export class WritableBankError extends Error {
  constructor(bank) {
    super(`bank '${bank}' không được phép ghi`);
    this.name = "WritableBankError";
    this.bank = bank;
  }
}

// document_id do migration sinh ra luôn có tiền tố 'mem3-'; id khác (kể cả
// '.', '..', rỗng, 'undefined') bị chặn TRƯỚC khi build URL để không va vào
// route DELETE /banks/{bank} hay /documents/ của API.
export class UnsafeDocumentIdError extends Error {
  constructor(documentId) {
    super(`document_id không an toàn cho rollback: ${JSON.stringify(documentId)}`);
    this.name = "UnsafeDocumentIdError";
    this.documentId = documentId;
  }
}

export const WRITABLE_BANKS = Object.freeze(["tci-clm", "tci-pe", "ade"]);
export const TEMP_BANK_PREFIX = "tmp-mem3-";
export const SOURCE_BANK = "memory";
export const DOCUMENT_ID_PREFIX = "mem3-";

// Bank tạm cho test phải bắt đầu bằng 'tmp-mem3-' (ràng buộc MEM-3).
export function isWritableBank(bank) {
  return (
    WRITABLE_BANKS.includes(bank) ||
    (typeof bank === "string" && bank.startsWith(TEMP_BANK_PREFIX))
  );
}

// sourceBank: bank nguồn của đợt migrate — bị từ chối kể cả khi nó trùng một
// bank đích (ví dụ --source-bank tci-clm khi kiểm tra trên bank tạm).
export function assertWritableBank(bank, sourceBank = null) {
  if (sourceBank && bank === sourceBank) {
    throw new WritableBankError(`${bank} (bank nguồn của đợt migrate)`);
  }
  if (!isWritableBank(bank)) {
    throw new WritableBankError(bank);
  }
  return bank;
}

function assertSafeOperationId(id) {
  if (typeof id !== "string" || id.trim() === "" || id === "." || id === "..") {
    throw new UnsafeDocumentIdError(id);
  }
  return id;
}

function assertSafeDocumentId(documentId) {
  if (typeof documentId !== "string" || !documentId.startsWith(DOCUMENT_ID_PREFIX)) {
    throw new UnsafeDocumentIdError(documentId);
  }
  return documentId;
}

const API_PREFIX = "/v1/default/banks";

function isBankNotFoundBody(status, detail) {
  return status === 404 && typeof detail === "string" && /bank '[^']*' not found/i.test(detail);
}

export function createWriter({
  baseUrl = "http://127.0.0.1:8888",
  fetchImpl = globalThis.fetch,
  sourceBank = SOURCE_BANK,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("createWriter: fetchImpl phải là hàm (fetch có sẵn)");
  }
  const root = baseUrl.replace(/\/+$/, "");
  const assertAllowed = (bank) => assertWritableBank(bank, sourceBank);

  async function send(bank, method, path, body) {
    assertAllowed(bank);
    const url = `${root}${API_PREFIX}/${encodeURIComponent(bank)}${path}`;
    let res;
    let text;
    try {
      res = await fetchImpl(url, {
        method,
        headers: { "content-type": "application/json", accept: "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      // Đọc body trong CÙNG nhánh try: mất kết nối giữa chừng (POST đã được
      // server nhận nhưng response rớt) phải thành HindsightError để apply
      // gửi lại cùng operation_id, không phải TypeError thô.
      text = await res.text();
    } catch (err) {
      if (err instanceof HindsightError) throw err;
      throw new HindsightError(`${method} ${path}: lỗi mạng`, { url, cause: err });
    }
    if (!res.ok) {
      let parsed = null;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = { detail: text.slice(0, 200) };
      }
      const detail = parsed?.detail ?? parsed?.message ?? `HTTP ${res.status}`;
      if (isBankNotFoundBody(res.status, detail)) {
        throw new BankNotFoundError(bank, { url });
      }
      const err = new HindsightError(`${method} ${path}: ${detail}`, {
        status: res.status,
        bank,
        url,
      });
      err.body = parsed;
      err.retryAfter = res.headers?.get?.("retry-after") ?? null;
      throw err;
    }
    // 2xx bắt buộc là JSON: body rỗng/không parse được nghĩa là response bất
    // thường — không được coi retain/getOperation là thành công.
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new HindsightError(`${method} ${path}: response ${res.status} không phải JSON`, {
        status: res.status,
        bank,
        url,
      });
    }
    return parsed;
  }

  return {
    // POST /memories async với operation_id do caller cấp (idempotent theo bank).
    async retain(bank, items, { operationId } = {}) {
      return send(bank, "POST", "/memories", {
        items,
        async: true,
        ...(operationId ? { operation_id: operationId } : {}),
      });
    },

    // PUT /banks/{bank} — tạo bank đích khi chưa có (404 = rỗng).
    async createBank(bank, config = {}) {
      return send(bank, "PUT", "", config);
    },

    // GET operation — đọc trạng thái sau khi retain async; operation thiếu trả
    // HTTP 200 { status: "not_found" } nên trả nguyên, không ném.
    async getOperation(bank, id) {
      // Chốt bank TRƯỚC chốt id: bank cấm không bao giờ được gọi mạng.
      assertAllowed(bank);
      assertSafeOperationId(id);
      return send(bank, "GET", `/operations/${encodeURIComponent(id)}`, undefined);
    },

    // DELETE document — chỉ dùng bởi rollback --apply; chỉ nhận id mem3-*.
    async deleteDocument(bank, documentId) {
      assertAllowed(bank);
      assertSafeDocumentId(documentId);
      return send(bank, "DELETE", `/documents/${encodeURIComponent(documentId)}`);
    },
  };
}
