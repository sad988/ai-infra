// fake-hindsight-memories.mjs — server Hindsight GIẢ cho memories (fetchImpl in-memory).
// Mô phỏng:
//   GET   /memories/list  (type, state, limit<=1000, offset, total)
//   GET   /memories/{id}  (trường `type`)
//   PATCH /memories/{id}  body { state, reason }  (chỉ world/experience; observation -> 422)
// Mọi request được ghi vào state.requests (kèm body đã parse với PATCH).
// Nội dung ký ức là BỊA. Không gọi mạng.
//
// faults (tuỳ chọn, cho GET):
//   totalDrift: { times, delta }  // n lượt list đầu có total lệch delta
//   totalExtra: n                 // total luôn lớn hơn số item thật n (lệch vĩnh viễn)
//   overlap: true                 // mỗi trang (trừ trang đầu) lặp lại 1 item của trang trước
//   missingItems: n               // n lượt list đầu thiếu mảng items
//   badJsonList: n                // n lượt list đầu trả body không phải JSON
//   http503List: n                // n lượt list đầu trả 503
//   ignoreState: true             // server bỏ qua tham số state
//   badJsonGet: true              // GET một memory trả body không phải JSON
//
// Hàng đợi lỗi cho PATCH: fake.queueFault({ id?, kind, status? }) — mỗi entry khớp PATCH
// đầu tiên (theo id nếu có) rồi bị tiêu. kind:
//   "throw" : lỗi mạng TRƯỚC khi xử lý (không đổi gì)
//   "5xx"   : HTTP status (mặc định 503) TRƯỚC khi xử lý (không đổi gì)
//   "lost"  : xử lý và ĐỔI DỮ LIỆU, nhưng response bị mất (fetch ném lỗi)
//
// derived (sau khi TẮT một fact, observation dẫn xuất từ nó):
//   "cut"        : bỏ id khỏi source_memory_ids; nếu hết nguồn thì observation bị tắt (reason cascade:<id>)
//   "regenerate" : observation có nguồn bị tắt bị tắt; nếu còn nguồn valid thì sinh observation MỚI
//                  id `<cũ>~r<n>`, text = regenerateText(cũ) (mặc định giữ nguyên text cũ).
//
// hook(info, state): gọi trước khi xử lý MỖI request (info = {method, bank, id, body}).
//   Test dùng để đổi dữ liệu giữa hai request (mô phỏng consolidation hoặc sửa tay).
//
// writable: false -> PATCH trả 405 (kiểm tra đường đọc thuần).

export function jsonRes(body, status = 200) {
  return new Response(typeof body === "string" ? body : JSON.stringify(body), {
    status,
    headers: { "content-type": typeof body === "string" ? "text/plain" : "application/json" },
  });
}

const DEFAULT_TIME = "2026-12-01T00:00:00+00:00";

function toListItem(m) {
  return {
    id: m.id,
    text: m.text,
    context: m.context ?? null,
    fact_type: m.type,
    state: m.state,
    document_id: m.document_id ?? null,
    tags: m.tags ?? [],
    mentioned_at: m.mentioned_at ?? DEFAULT_TIME,
    updated_at: m.updated_at ?? DEFAULT_TIME,
    source_memory_ids: m.source_memory_ids ?? [],
    invalidation_reason: m.invalidation_reason ?? null,
    invalidated_at: m.invalidated_at ?? null,
  };
}

function toGetBody(m) {
  return {
    id: m.id,
    text: m.text,
    context: m.context ?? null,
    type: m.type,
    state: m.state,
    document_id: m.document_id ?? null,
    tags: m.tags ?? [],
    mentioned_at: m.mentioned_at ?? DEFAULT_TIME,
    updated_at: m.updated_at ?? DEFAULT_TIME,
    source_memory_ids: m.source_memory_ids ?? [],
    invalidation_reason: m.invalidation_reason ?? null,
    invalidated_at: m.invalidated_at ?? null,
  };
}

const CURATION_KEYS = ["reason", "state"];
const CURATION_STATES = ["invalidated", "valid"];

// banks: { "tci-pe": { memories: [{ id, type, text, context?, state?, source_memory_ids?, ... }] } }
export function makeFakeMemoryHindsight({
  banks = {},
  faults = {},
  writable = true,
  derived = "cut",
  regenerateText = (o) => o.text,
  hook = null,
} = {}) {
  if (derived !== "cut" && derived !== "regenerate") {
    throw new Error(`fake: derived không hợp lệ (${derived})`);
  }
  const state = {
    banks: {},
    requests: [],
    listCalls: 0,
    // Mỗi PATCH đã có hiệu lực (đổi dữ liệu) — để test kiểm "mỗi mục tối đa một PATCH hiệu lực".
    applied: [],
    // Các observation bị cắt/sinh lại do cascade, để test đối chiếu.
    cascades: [],
  };
  for (const [name, cfg] of Object.entries(banks)) {
    state.banks[name] = {
      memories: (cfg.memories ?? []).map((m) => ({ state: "valid", ...m })),
    };
  }
  let listCallN = 0;
  const queue = [];
  let regenN = 0;

  function nowIso() {
    return new Date().toISOString();
  }

  function handleList(b, u) {
    listCallN++;
    state.listCalls++;
    if (listCallN <= (faults.http503List ?? 0)) {
      return jsonRes({ detail: "Service Unavailable" }, 503);
    }
    if (listCallN <= (faults.badJsonList ?? 0)) {
      return jsonRes("<html>không phải JSON</html>", 200);
    }
    const type = u.searchParams.get("type");
    const st = u.searchParams.get("state");
    const limit = Math.min(Number(u.searchParams.get("limit") ?? 100), 1000);
    const offset = Number(u.searchParams.get("offset") ?? 0);

    const filtered = b.memories
      .filter((m) => !type || m.type === type)
      .filter((m) => faults.ignoreState || !st || m.state === st)
      .sort((x, y) => {
        const dx = x.mentioned_at ?? "";
        const dy = y.mentioned_at ?? "";
        if (dx !== dy) return dx < dy ? 1 : -1;
        return x.id < y.id ? -1 : x.id > y.id ? 1 : 0;
      });

    let total = filtered.length + (faults.totalExtra ?? 0);
    const drift = faults.totalDrift;
    if (drift && listCallN <= drift.times) total += drift.delta;

    const start = faults.overlap && offset > 0 ? offset - 1 : offset;
    const pageItems = filtered.slice(start, start + limit).map(toListItem);

    if (listCallN <= (faults.missingItems ?? 0)) {
      return jsonRes({ total, limit, offset }, 200);
    }
    return jsonRes({ items: pageItems, total, limit, offset }, 200);
  }

  function takeFault(id) {
    const idx = queue.findIndex((f) => f.id == null || f.id === id);
    if (idx < 0) return null;
    return queue.splice(idx, 1)[0];
  }

  // Tắt/khôi phục một fact đã kiểm tra; cascade theo `derived`.
  function applyCuration(b, mem, { state: next, reason }) {
    if (next === "valid") {
      mem.state = "valid";
      mem.invalidation_reason = null;
      mem.invalidated_at = null;
      return;
    }
    mem.state = "invalidated";
    mem.invalidation_reason = reason;
    mem.invalidated_at = nowIso();
    const dependents = b.memories.filter(
      (o) => o.type === "observation" && o.state === "valid" && (o.source_memory_ids ?? []).includes(mem.id),
    );
    for (const o of dependents) {
      if (derived === "cut") {
        o.source_memory_ids = o.source_memory_ids.filter((s) => s !== mem.id);
        if (o.source_memory_ids.length === 0) {
          o.state = "invalidated";
          o.invalidation_reason = `cascade:${mem.id}`;
          o.invalidated_at = nowIso();
        }
        state.cascades.push({ observation: o.id, mode: "cut", by: mem.id, remaining: [...o.source_memory_ids] });
      } else {
        const remaining = o.source_memory_ids.filter((s) => {
          const src = b.memories.find((x) => x.id === s);
          return s !== mem.id && src && src.state === "valid";
        });
        o.state = "invalidated";
        o.invalidation_reason = `cascade:${mem.id}`;
        o.invalidated_at = nowIso();
        let newId = null;
        if (remaining.length > 0) {
          regenN++;
          newId = `${o.id}~r${regenN}`;
          b.memories.push({
            id: newId,
            type: "observation",
            text: regenerateText(o),
            context: o.context ?? null,
            state: "valid",
            source_memory_ids: remaining,
            mentioned_at: o.mentioned_at,
          });
        }
        state.cascades.push({ observation: o.id, mode: "regenerate", by: mem.id, replacedBy: newId });
      }
    }
  }

  function handlePatch(bank, b, id, u, bodyRaw) {
    if (!writable) return jsonRes({ detail: "fake: bank chỉ đọc" }, 405);
    let body;
    try {
      body = JSON.parse(bodyRaw ?? "");
    } catch {
      return jsonRes({ detail: "fake: body không phải JSON" }, 422);
    }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return jsonRes({ detail: "fake: body phải là object" }, 422);
    }
    const keys = Object.keys(body).sort();
    if (keys.some((k) => !CURATION_KEYS.includes(k))) {
      return jsonRes({ detail: `fake: trường không được phép: ${keys.filter((k) => !CURATION_KEYS.includes(k)).join(",")}` }, 422);
    }
    if (!CURATION_STATES.includes(body.state)) {
      return jsonRes({ detail: "fake: state phải là invalidated hoặc valid" }, 422);
    }
    const mem = b.memories.find((x) => x.id === id);
    if (!mem) return jsonRes({ detail: `Memory '${id}' not found` }, 404);
    if (mem.type === "observation") {
      return jsonRes({ detail: "fake: observation là dẫn xuất, không sửa được" }, 422);
    }
    const before = { state: mem.state, reason: mem.invalidation_reason };
    applyCuration(b, mem, { state: body.state, reason: body.reason ?? null });
    state.applied.push({ bank, id, state: body.state, reason: body.reason ?? null, before });
    return jsonRes(toGetBody(mem), 200);
  }

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    const m = u.pathname.match(/^\/v1\/default\/banks\/([^/]+)(\/.*)?$/);
    const bank = m ? decodeURIComponent(m[1]) : null;
    const rest = m ? (m[2] ?? "") : "";
    const g = rest.match(/^\/memories\/(.+)$/);
    const id = g && !rest.startsWith("/memories/list") ? decodeURIComponent(g[1]) : null;
    let body = null;
    if (method === "PATCH" && typeof init.body === "string") {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = init.body;
      }
    }
    state.requests.push({ method, path: u.pathname + u.search, ...(method === "PATCH" ? { body } : {}) });
    if (typeof hook === "function") hook({ method, bank, id, body }, state);

    if (!m) return jsonRes({ detail: "not found" }, 404);
    const b = state.banks[bank];

    if (method === "PATCH") {
      const fault = takeFault(id);
      if (fault?.kind === "throw") throw new TypeError("fetch failed (fake: throw)");
      if (fault?.kind === "5xx") return jsonRes({ detail: "fake: lỗi máy chủ" }, fault.status ?? 503);
      if (!b) return jsonRes({ detail: `Bank '${bank}' not found` }, 404);
      const res = handlePatch(bank, b, id, u, typeof init.body === "string" ? init.body : null);
      if (fault?.kind === "lost") {
        // Đã đổi dữ liệu nhưng response không về tới client.
        throw new TypeError("socket hang up (fake: lost response)");
      }
      return res;
    }

    if (method !== "GET") {
      return jsonRes({ detail: `fake: phương thức ${method} không hỗ trợ` }, 405);
    }
    if (!b) return jsonRes({ detail: `Bank '${bank}' not found` }, 404);

    if (rest === "/memories/list") return handleList(b, u);

    if (id !== null) {
      if (faults.badJsonGet) return jsonRes("<html>không phải JSON</html>", 200);
      const mem = b.memories.find((x) => x.id === id);
      if (!mem) return jsonRes({ detail: `Memory '${id}' not found` }, 404);
      return jsonRes(toGetBody(mem), 200);
    }
    return jsonRes({ detail: "not found" }, 404);
  };

  return {
    fetchImpl,
    state,
    queueFault(entry) {
      if (!["throw", "5xx", "lost"].includes(entry?.kind)) {
        throw new Error(`queueFault: kind không hợp lệ (${entry?.kind})`);
      }
      queue.push({ id: entry.id ?? null, kind: entry.kind, status: entry.status });
    },
    pendingFaults() {
      return queue.length;
    },
  };
}
