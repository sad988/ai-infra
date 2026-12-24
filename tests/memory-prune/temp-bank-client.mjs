// temp-bank-client.mjs — client NỘI BỘ chỉ dùng cho kiểm chứng trực tiếp (live-temp-bank.mjs).
//
// Ranh giới: chỉ bank có tên mem5-thu-<12 ký tự hex> do script tự sinh. Mọi phương thức
// có tham số bank đều gọi assertTempBank TRƯỚC khi dựng URL, nên bank thật (tci-pe, tci-clm),
// memory, tci-rattle, ai-infra, tên rỗng hay mem5-thu không có hậu tố đều bị từ chối trước
// khi có request nào. Không có DELETE nào nhắm vào bank khác ngoài deleteTempBank (đã qua chốt).
// Không có PATCH, không có đường sửa/tắt ký ức: client này không cần và không có.
//
// Tên trường lấy từ /openapi.json (Hindsight 1.3.2):
//   PUT    /v1/default/banks/{bank}                    body CreateBankRequest (name, ...)
//   DELETE /v1/default/banks/{bank}                    -> DeleteResponse { success }
//   GET    /v1/default/banks?limit&offset              -> BankListResponse { banks, total, limit, offset }
//   POST   /v1/default/banks/{bank}/memories           body RetainRequest { items[{content, timestamp, document_id, tags, context}], async, operation_id }
//   GET    /v1/default/banks/{bank}/memories/list      ?type&state&limit&offset -> ListMemoryUnitsResponse
//   POST   /v1/default/banks/{bank}/memories/recall    body RecallRequest { query, types, budget, max_tokens } -> RecallResponse { results[{id,text,type,...}] }
//   GET    /v1/default/banks/{bank}/memories/{id}      -> MemoryUnitResponse { id, type, text, state, invalidation_reason, source_memory_ids }
//   POST   /v1/default/banks/{bank}/consolidate        -> ConsolidationResponse { operation_id, deduplicated }

import { HindsightError } from "../../memory-migrate/hindsight-errors.mjs";

export const TEMP_BANK_RE = /^mem5-thu-[0-9a-f]{12}$/;
const API = "/v1/default/banks";

export class TempBankRefusedError extends Error {
  constructor(bank) {
    super(`Từ chối bank ${JSON.stringify(bank)}: chỉ mem5-thu-<12 ký tự hex> do script tự sinh`);
    this.name = "TempBankRefusedError";
    this.bank = bank;
  }
}

// Chốt duy nhất cho mọi lời gọi có bank. Trả về bank nếu hợp lệ.
export function assertTempBank(bank) {
  if (typeof bank !== "string" || !TEMP_BANK_RE.test(bank)) {
    throw new TempBankRefusedError(bank);
  }
  return bank;
}

// Tạo tên bank ngẫu nhiên đúng dạng; nhận randomBytes để test có thể cố định.
export function newTempBankName(randomBytesImpl) {
  return `mem5-thu-${randomBytesImpl(6).toString("hex")}`;
}

export function createTempBankClient({ baseUrl = "http://127.0.0.1:8888", fetchImpl = globalThis.fetch } = {}) {
  if (typeof fetchImpl !== "function") throw new Error("createTempBankClient: thiếu fetchImpl");
  const root = baseUrl.replace(/\/+$/, "");

  async function call(method, path, body) {
    const url = `${root}${path}`;
    let res;
    let text;
    try {
      res = await fetchImpl(url, {
        method,
        headers: { accept: "application/json", ...(body !== undefined ? { "content-type": "application/json" } : {}) },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      text = await res.text();
    } catch (err) {
      throw new HindsightError(`${method} ${path}: lỗi mạng`, { url, cause: err });
    }
    if (!res.ok) {
      let detail = text.slice(0, 200) || `HTTP ${res.status}`;
      try {
        const parsed = JSON.parse(text);
        detail = parsed?.detail ?? parsed?.message ?? detail;
      } catch {
        /* giữ nguyên đoạn text */
      }
      throw new HindsightError(`${method} ${path}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`, {
        status: res.status,
        url,
      });
    }
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      throw new HindsightError(`${method} ${path}: response không phải JSON`, { status: res.status, url });
    }
  }

  return {
    async createBank(bank) {
      assertTempBank(bank);
      const r = await call("PUT", `${API}/${encodeURIComponent(bank)}`, { name: bank });
      return r;
    },

    async retain(bank, items) {
      assertTempBank(bank);
      if (!Array.isArray(items) || items.length === 0) throw new Error("retain: cần ít nhất một item");
      return call("POST", `${API}/${encodeURIComponent(bank)}/memories`, { items, async: false });
    },

    async consolidate(bank) {
      assertTempBank(bank);
      return call("POST", `${API}/${encodeURIComponent(bank)}/consolidate`, null);
    },

    // Liệt kê MỌI mục valid của một type (lật trang, bỏ trùng theo id, đối chiếu total).
    async listMemories(bank, type) {
      assertTempBank(bank);
      const out = new Map();
      let total = null;
      for (let offset = 0, guard = 0; guard < 1000; guard++) {
        const q = new URLSearchParams({ type, state: "valid", limit: "100", offset: String(offset) });
        const page = await call("GET", `${API}/${encodeURIComponent(bank)}/memories/list?${q}`);
        if (!page || !Array.isArray(page.items) || !Number.isInteger(page.total)) {
          throw new HindsightError(`GET memories/list ${bank}: thiếu items/total`, { bank });
        }
        total = page.total;
        for (const it of page.items) out.set(it.id, it);
        if (page.items.length === 0) break;
        offset += page.items.length;
        if (offset >= total) break;
      }
      if (total !== null && out.size !== total) {
        throw new HindsightError(`GET memories/list ${bank} type=${type}: đếm ${out.size} khác total ${total}`, { bank });
      }
      return [...out.values()];
    },

    async recall(bank, query, { types = ["world", "experience", "observation"], maxTokens = 2048 } = {}) {
      assertTempBank(bank);
      const r = await call("POST", `${API}/${encodeURIComponent(bank)}/memories/recall`, {
        query,
        types,
        budget: "low",
        max_tokens: maxTokens,
      });
      if (!r || !Array.isArray(r.results)) throw new HindsightError(`recall ${bank}: thiếu results`, { bank });
      return r.results;
    },

    // GET một memory (đọc, không sửa). Trả nguyên object server; caller đọc state, invalidation_reason.
    async getMemory(bank, id) {
      assertTempBank(bank);
      if (typeof id !== "string" || id === "" || id.includes("/")) throw new Error("getMemory: id không hợp lệ");
      return call("GET", `${API}/${encodeURIComponent(bank)}/memories/${encodeURIComponent(id)}`);
    },

    async deleteTempBank(bank) {
      assertTempBank(bank);
      return call("DELETE", `${API}/${encodeURIComponent(bank)}`);
    },

    // Danh sách bank (không tham số bank: chỉ đọc tên, dùng để xác nhận bank tạm đã biến mất).
    async listBankNames() {
      const names = [];
      for (let offset = 0, guard = 0; guard < 1000; guard++) {
        const page = await call("GET", `${API}?limit=100&offset=${offset}`);
        if (!page || !Array.isArray(page.banks) || !Number.isInteger(page.total)) {
          throw new HindsightError("GET banks: thiếu banks/total");
        }
        for (const b of page.banks) names.push(typeof b === "string" ? b : b.bank_id ?? b.id ?? b.name);
        if (page.banks.length === 0) break;
        offset += page.banks.length;
        if (offset >= page.total) break;
      }
      return names;
    },
  };
}
