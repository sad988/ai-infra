// hindsight-memories.mjs — MEM-5: lớp truy cập memories của Hindsight.
// Phần đọc: CHỈ GET. Không có PATCH ở đây (writer là phần sau).
//
// Tên trường lấy từ /openapi.json (Hindsight 1.3.2):
//   GET  /v1/default/banks/{bank}/memories/list  ?type&state&limit(<=1000)&offset
//        -> { items, total, limit, offset }; mỗi item có fact_type, state, source_memory_ids...
//   GET  /v1/default/banks/{bank}/memories/{id}  -> có trường `type` (không phải fact_type)
//
// Mọi lời gọi mạng đi qua assertPrunableBank trước: bank ngoài danh sách bị từ chối
// trước khi gửi request nào.

import { HindsightError, BankNotFoundError } from "../memory-migrate/hindsight-errors.mjs";
import { sha256hex } from "../memory-migrate/normalize.mjs";

export { HindsightError, BankNotFoundError };

export const PRUNE_BANKS = Object.freeze(["tci-pe", "tci-clm"]);
export const TEMP_BANK_PREFIX = "mem5-thu-";
export const MEMORY_TYPES = Object.freeze(["world", "experience", "observation"]);
export const LIST_MAX_LIMIT = 1000;

const API_PREFIX = "/v1/default/banks";
const TEMP_SUFFIX_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export class BankNotAllowedError extends Error {
  constructor(bank) {
    super(
      `Bank '${bank}' không được phép: chỉ tci-pe, tci-clm hoặc ${TEMP_BANK_PREFIX}<hậu tố> do công cụ tự tạo`,
    );
    this.name = "BankNotAllowedError";
    this.bank = bank;
  }
}

export function isPrunableBank(bank) {
  if (typeof bank !== "string") return false;
  if (PRUNE_BANKS.includes(bank)) return true;
  return bank.startsWith(TEMP_BANK_PREFIX) && TEMP_SUFFIX_RE.test(bank.slice(TEMP_BANK_PREFIX.length));
}

// Ranh giới bank: mọi bank khác (memory, tci-rattle, ai-infra, tên lạ) bị từ chối.
export function assertPrunableBank(bank) {
  if (!isPrunableBank(bank)) throw new BankNotAllowedError(bank);
  return bank;
}

function strOrNull(v) {
  return typeof v === "string" ? v : null;
}

// Chuẩn hoá một memory từ list (fact_type) hoặc GET (type) về cùng một dạng:
// { id, type, text, context, state, document_id, tags, mentioned_at, updated_at,
//   source_memory_ids, invalidation_reason, invalidated_at }.
// source_memory_ids = null nghĩa là server không trả mảng (không rõ nguồn).
export function normalizeMemoryRecord(raw, { source = "list" } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new HindsightError(`memories ${source}: phần tử không phải object`);
  }
  if (typeof raw.id !== "string" || raw.id === "") {
    throw new HindsightError(`memories ${source}: thiếu id`);
  }
  const hasFactType = raw.fact_type !== undefined && raw.fact_type !== null;
  const hasType = raw.type !== undefined && raw.type !== null;
  if (hasFactType && hasType && raw.fact_type !== raw.type) {
    throw new HindsightError(`memories ${source} ${raw.id}: fact_type và type mâu thuẫn`);
  }
  const type = hasType ? raw.type : hasFactType ? raw.fact_type : null;
  if (!MEMORY_TYPES.includes(type)) {
    throw new HindsightError(`memories ${source} ${raw.id}: type không hợp lệ (${JSON.stringify(type)})`);
  }
  return {
    id: raw.id,
    type,
    text: strOrNull(raw.text),
    context: strOrNull(raw.context),
    state: strOrNull(raw.state),
    document_id: strOrNull(raw.document_id),
    tags: Array.isArray(raw.tags) ? raw.tags : [],
    mentioned_at: strOrNull(raw.mentioned_at),
    updated_at: strOrNull(raw.updated_at),
    source_memory_ids: Array.isArray(raw.source_memory_ids) ? raw.source_memory_ids : null,
    invalidation_reason: strOrNull(raw.invalidation_reason),
    invalidated_at: strOrNull(raw.invalidated_at),
  };
}

function canonStr(v) {
  return v == null ? "" : String(v).normalize("NFC");
}

// Dấu vân tay nội dung: sha256 của JSON chuẩn hoá {text, context, type}.
// Chỉ nội dung và loại ảnh hưởng; id, tags, state, thời gian thì không.
export function memoryFingerprint({ text, context, type }) {
  return sha256hex(
    JSON.stringify({ text: canonStr(text), context: canonStr(context), type: canonStr(type) }),
  );
}

export function createMemoryReader({
  baseUrl = "http://127.0.0.1:8888",
  fetchImpl = globalThis.fetch,
  maxAttempts = 3,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("createMemoryReader: fetchImpl phải là hàm (fetch có sẵn)");
  }
  const root = baseUrl.replace(/\/+$/, "");

  async function get(bank, path) {
    assertPrunableBank(bank);
    const url = `${root}${API_PREFIX}/${encodeURIComponent(bank)}${path}`;
    let res;
    let text;
    try {
      res = await fetchImpl(url, { method: "GET", headers: { accept: "application/json" } });
      text = await res.text();
    } catch (err) {
      throw new HindsightError(`GET ${path}: lỗi mạng`, { bank, url, cause: err });
    }
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const parsed = text ? JSON.parse(text) : null;
        detail = parsed?.detail ?? parsed?.message ?? detail;
      } catch {
        detail = text.slice(0, 200) || detail;
      }
      if (res.status === 404 && typeof detail === "string" && /bank '[^']*' not found/i.test(detail)) {
        throw new BankNotFoundError(bank, { url });
      }
      throw new HindsightError(`GET ${path}: ${typeof detail === "string" ? detail : `HTTP ${res.status}`}`, {
        status: res.status,
        bank,
        url,
      });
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

  async function listPage(bank, { type, state, limit, offset }) {
    const q = new URLSearchParams({ limit: String(limit), offset: String(offset) });
    if (type) q.set("type", type);
    if (state) q.set("state", state);
    const page = await get(bank, `/memories/list?${q}`);
    if (!page || typeof page !== "object" || !Array.isArray(page.items)) {
      throw new HindsightError(`GET memories/list ${bank}: response thiếu mảng 'items'`, { bank });
    }
    if (!Number.isInteger(page.total) || page.total < 0) {
      throw new HindsightError(`GET memories/list ${bank}: 'total' không phải số nguyên không âm`, { bank });
    }
    return page;
  }

  // Một lượt lật trang đầy đủ cho một type. Trả về ký ức đã bỏ trùng và total của trang cuối.
  async function collectOnce(bank, { type, state, limit }) {
    const out = [];
    const seen = new Set();
    let total = 0;
    for (let offset = 0, guard = 0; guard < 100000; guard++) {
      const page = await listPage(bank, { type, state, limit, offset });
      total = page.total;
      const items = page.items;
      if (items.length === 0) break;
      let fresh = 0;
      for (const raw of items) {
        const rec = normalizeMemoryRecord(raw, { source: "list" });
        if (rec.type !== type) {
          throw new HindsightError(`GET memories/list ${bank}: server trả ${rec.id} có type ${rec.type}, yêu cầu ${type}`, { bank });
        }
        if (state && rec.state !== state) {
          throw new HindsightError(`GET memories/list ${bank}: server trả ${rec.id} có state ${rec.state}, yêu cầu ${state}`, { bank });
        }
        if (seen.has(rec.id)) continue;
        seen.add(rec.id);
        out.push(rec);
        fresh++;
      }
      offset += items.length;
      if (offset >= total) break;
      if (fresh === 0) break; // server bỏ qua offset: để lệch đếm bắt lỗi
    }
    return { items: out, total };
  }

  return {
    // Đọc một trang thô (đã kiểm items/total). Dùng cho kiểm thử và gỡ lỗi.
    async listMemoriesPage(bank, { type = null, state = "valid", limit = 100, offset = 0 } = {}) {
      assertPrunableBank(bank);
      return listPage(bank, { type, state, limit: Math.min(Math.max(1, limit), LIST_MAX_LIMIT), offset });
    },

    // Toàn bộ memory của MỘT type với state (mặc định valid), có phân trang, bỏ trùng theo id,
    // đối chiếu số lượng với total. Lệch thì thử lại tới maxAttempts; vẫn lệch -> HindsightError.
    async listAllMemories(bank, { type, state = "valid", pageSize = LIST_MAX_LIMIT } = {}) {
      assertPrunableBank(bank);
      if (!MEMORY_TYPES.includes(type)) {
        throw new HindsightError(`listAllMemories: type không hợp lệ (${JSON.stringify(type)})`);
      }
      const limit = Math.min(Math.max(1, Math.trunc(pageSize)), LIST_MAX_LIMIT);
      let detail = "";
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const { items, total } = await collectOnce(bank, { type, state, limit });
        if (items.length === total) return items;
        detail = `đếm ${items.length} khác total ${total}`;
      }
      throw new HindsightError(
        `GET memories/list ${bank} type=${type} state=${state}: ${detail} sau ${maxAttempts} lần thử`,
        { bank },
      );
    },

    // Toàn bộ memory còn hiệu lực của cả ba type; bỏ trùng giữa các type (trùng là lỗi server).
    async listValidMemories(bank) {
      assertPrunableBank(bank);
      const byId = new Map();
      const counts = {};
      for (const type of MEMORY_TYPES) {
        const items = await this.listAllMemories(bank, { type, state: "valid" });
        counts[type] = items.length;
        for (const it of items) {
          if (byId.has(it.id)) {
            throw new HindsightError(`memories ${bank}: ${it.id} xuất hiện ở hai type`, { bank });
          }
          byId.set(it.id, it);
        }
      }
      return { items: [...byId.values()], counts };
    },

    // Một memory đầy đủ (GET). 404 memory -> HindsightError status 404.
    async getMemory(bank, id) {
      assertPrunableBank(bank);
      if (typeof id !== "string" || id === "") {
        throw new HindsightError("getMemory: thiếu id");
      }
      const raw = await get(bank, `/memories/${encodeURIComponent(id)}`);
      const rec = normalizeMemoryRecord(raw, { source: "get" });
      if (rec.id !== id) {
        throw new HindsightError(`GET memories ${bank}: server trả id ${rec.id}, yêu cầu ${id}`, { bank });
      }
      return rec;
    },
  };
}

// ---------------------------------------------------------------- GHI (PATCH)
// Writer duy nhất của MEM-5: một hàm PATCH, body CHỈ có `state` và `reason`.
// Không bao giờ gửi `text` (không sửa nội dung), không có DELETE/POST/PUT.
// Chốt bank (assertPrunableBank) chạy TRƯỚC mọi lời gọi mạng; chốt body và id
// cũng chạy trước. PATCH không idempotent phía server nên không tự thử lại:
// caller (apply) quyết định gửi lại sau khi đối chiếu trạng thái.
export const CURATION_STATES = Object.freeze(["invalidated", "valid"]);

export class CurationRequestError extends Error {
  constructor(message) {
    super(message);
    this.name = "CurationRequestError";
  }
}

// Body PATCH: đúng hai khoá state/reason. Đây là chốt body duy nhất.
export function buildCurationBody({ state, reason }) {
  if (!CURATION_STATES.includes(state)) {
    throw new CurationRequestError(`state không hợp lệ (${JSON.stringify(state)}): chỉ invalidated hoặc valid`);
  }
  if (typeof reason !== "string" || reason.trim() === "") {
    throw new CurationRequestError("reason phải là chuỗi không rỗng");
  }
  return { state, reason };
}

export function createMemoryWriter({
  baseUrl = "http://127.0.0.1:8888",
  fetchImpl = globalThis.fetch,
} = {}) {
  if (typeof fetchImpl !== "function") {
    throw new Error("createMemoryWriter: fetchImpl phải là hàm (fetch có sẵn)");
  }
  const root = baseUrl.replace(/\/+$/, "");

  return {
    // PATCH /memories/{id} với { state, reason }. Trả MemoryUnitResponse đã kiểm id và state.
    async curateMemory(bank, memoryId, { state, reason } = {}) {
      assertPrunableBank(bank);
      if (typeof memoryId !== "string" || memoryId.trim() === "" || memoryId === "." || memoryId === "..") {
        throw new CurationRequestError(`memory_id không an toàn: ${JSON.stringify(memoryId)}`);
      }
      const body = buildCurationBody({ state, reason });
      const path = `/memories/${encodeURIComponent(memoryId)}`;
      const url = `${root}${API_PREFIX}/${encodeURIComponent(bank)}${path}`;
      let res;
      let text;
      try {
        res = await fetchImpl(url, {
          method: "PATCH",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify(body),
        });
        text = await res.text();
      } catch (err) {
        throw new HindsightError(`PATCH ${path}: lỗi mạng`, { bank, url, cause: err });
      }
      if (!res.ok) {
        let detail = `HTTP ${res.status}`;
        try {
          const parsed = text ? JSON.parse(text) : null;
          detail = parsed?.detail ?? parsed?.message ?? detail;
        } catch {
          detail = text.slice(0, 200) || detail;
        }
        if (res.status === 404 && typeof detail === "string" && /bank '[^']*' not found/i.test(detail)) {
          throw new BankNotFoundError(bank, { url });
        }
        const err = new HindsightError(
          `PATCH ${path}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`,
          { status: res.status, bank, url },
        );
        err.retryAfter = res.headers?.get?.("retry-after") ?? null;
        throw err;
      }
      let parsed;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new HindsightError(`PATCH ${path}: response ${res.status} không phải JSON`, { status: res.status, bank, url });
      }
      const rec = normalizeMemoryRecord(parsed, { source: "patch" });
      if (rec.id !== memoryId) {
        throw new HindsightError(`PATCH ${bank}: server trả id ${rec.id}, yêu cầu ${memoryId}`, { bank });
      }
      if (rec.state !== state) {
        throw new HindsightError(`PATCH ${bank} ${memoryId}: state sau khi ghi là ${rec.state}, yêu cầu ${state}`, { bank });
      }
      return rec;
    },
  };
}
