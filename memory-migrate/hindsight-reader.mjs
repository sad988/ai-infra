// hindsight-reader.mjs — lớp đọc Hindsight, CHỈ GET.
// Phân biệt bank thiếu (404 "Bank 'x' not found") với lỗi khác; mọi response
// 2xx bắt buộc là JSON (body rỗng/không parse được -> HindsightError, không
// trả null giả). Operation thiếu do Hindsight trả HTTP 200 status
// "not_found" — caller tự xử lý, reader không ném.

import { HindsightError, BankNotFoundError } from "./hindsight-errors.mjs";

export { HindsightError, BankNotFoundError };

const API_PREFIX = "/v1/default/banks";

function isBankNotFoundBody(status, detail) {
  return status === 404 && typeof detail === "string" && /bank '[^']*' not found/i.test(detail);
}

export function createReader({
  baseUrl = "http://127.0.0.1:8888",
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("createReader: fetchImpl phải là hàm (fetch có sẵn)");
  }
  const root = baseUrl.replace(/\/+$/, "");

  async function get(bank, path) {
    const url = `${root}${API_PREFIX}/${encodeURIComponent(bank)}${path}`;
    let res;
    let text;
    try {
      res = await fetchImpl(url, { method: "GET", headers: { accept: "application/json" } });
      text = await res.text();
    } catch (err) {
      throw new HindsightError(`GET ${path}: lỗi mạng`, { url, cause: err });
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
      throw new HindsightError(`GET ${path}: ${detail}`, { status: res.status, bank, url });
    }
    try {
      return JSON.parse(text);
    } catch {
      throw new HindsightError(`GET ${path}: response ${res.status} không phải JSON`, {
        status: res.status,
        bank,
        url,
      });
    }
  }

  return {
    // Document đầy đủ (có original_text, retain_params, document_metadata, tags).
    // 404 document -> HindsightError status 404 (không phải BankNotFoundError
    // trừ khi detail là "Bank ... not found").
    async getDocument(bank, id) {
      return get(bank, `/documents/${encodeURIComponent(id)}`);
    },

    // Một trang document tóm tắt (không original_text).
    async listDocuments(bank, { limit = 100, offset = 0 } = {}) {
      return get(bank, `/documents?limit=${limit}&offset=${offset}`);
    },

    // Toàn bộ document tóm tắt: lật trang tới khi hết hoặc đủ `total`
    // (chỉ tin total khi là số nguyên không âm và không phải ước lượng).
    async listAllDocuments(bank, { pageSize = 100 } = {}) {
      const out = [];
      const seen = new Set();
      for (let offset = 0, guard = 0; guard < 10000; offset += pageSize, guard++) {
        const page = await this.listDocuments(bank, { limit: pageSize, offset });
        const items = Array.isArray(page?.items) ? page.items : null;
        if (!items) {
          throw new HindsightError(`GET documents ${bank}: response thiếu mảng 'items'`, { bank });
        }
        let fresh = 0;
        for (const d of items) {
          const id = d?.id;
          if (id != null) {
            if (seen.has(id)) continue;
            seen.add(id);
          }
          out.push(d);
          fresh++;
        }
        if (items.length === 0 || fresh === 0) break;
        const total = page.total;
        if (Number.isInteger(total) && total >= 0 && page.total_is_estimate !== true && out.length >= total) break;
      }
      return out;
    },

    // Bank tồn tại? 404 "Bank not found" -> false; lỗi khác vẫn ném.
    async bankExists(bank) {
      try {
        await this.listDocuments(bank, { limit: 1, offset: 0 });
        return true;
      } catch (err) {
        if (err instanceof BankNotFoundError) return false;
        throw err;
      }
    },

    // Một trang operation (tóm tắt, không task_payload).
    async listOperations(bank, { status, type, limit = 100, offset = 0 } = {}) {
      const q = new URLSearchParams({ limit: String(limit), offset: String(offset) });
      if (status) q.set("status", status);
      if (type) q.set("type", type);
      const page = await get(bank, `/operations?${q}`);
      if (!Array.isArray(page?.operations)) {
        throw new HindsightError(`GET operations ${bank}: response thiếu mảng 'operations'`, { bank });
      }
      return page;
    },

    // Toàn bộ operation khớp bộ lọc; luôn lọc lại operation_type ở client
    // để không phụ thuộc tham số `type` của server.
    async listAllOperations(bank, { status = "failed", type = null, pageSize = 100 } = {}) {
      const out = [];
      const seen = new Set();
      for (let offset = 0, guard = 0; guard < 10000; offset += pageSize, guard++) {
        const page = await this.listOperations(bank, { status, type, limit: pageSize, offset });
        const items = page.operations;
        let fresh = 0;
        for (const o of items) {
          const id = o?.id;
          if (id != null) {
            if (seen.has(id)) continue;
            seen.add(id);
          }
          out.push(o);
          fresh++;
        }
        if (items.length === 0 || fresh === 0) break;
        const total = page.total;
        if (Number.isInteger(total) && total >= 0 && page.total_is_estimate !== true && out.length >= total) break;
      }
      return type ? out.filter((o) => (o.operation_type ?? o.task_type) === type) : out;
    },

    // Operation đầy đủ; includePayload=true để đọc task_payload.contents.
    // Operation thiếu -> HTTP 200 { status: "not_found" }, trả nguyên, không ném.
    async getOperation(bank, id, { includePayload = false } = {}) {
      return get(bank, `/operations/${encodeURIComponent(id)}${includePayload ? "?include_payload=true" : ""}`);
    },
  };
}
