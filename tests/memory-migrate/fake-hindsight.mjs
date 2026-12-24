// fake-hindsight.mjs — server Hindsight GIẢ (fetchImpl in-memory) cho test.
// Đủ route cho reader/writer/apply/rollback: PUT bank, GET documents (list phân
// trang + get), POST memories (operation_id idempotent, opStatus/noDocLeft),
// GET operations (autoCompleteAfter), DELETE documents.
// Fixture dùng nội dung BỊA — không đưa nội dung ký ức thật vào git.

export function jsonRes(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

// Document giả từ một retain item: giữ content/context/tags/metadata và
// event_date (timestamp; 'unset' -> null) để confirmDocument so được.
function makeDoc(bank, it) {
  return {
    id: it.document_id,
    bank_id: bank,
    original_text: it.content,
    document_metadata: it.metadata ?? null,
    tags: it.tags ?? [],
    retain_params: {
      ...(it.context ? { context: it.context } : {}),
      event_date: it.timestamp === "unset" ? null : (it.timestamp ?? null),
    },
    created_at: new Date().toISOString(),
  };
}

// banks: { "tci-clm": { opStatus, noDoc, documents:{}, operations:{} }, ... }
// postQueue: hàng đợi {status,body,headers} | {throw:true} | {createThenThrow:true}
// cho POST /memories (ca thật lấy ra trước; op đã tồn tại luôn trả op cũ).
export function makeFakeHindsight({ banks = {}, postQueue = [] } = {}) {
  const state = { banks: {}, requests: [] };
  for (const [name, cfg] of Object.entries(banks)) {
    state.banks[name] = {
      documents: cfg.documents ?? {},
      operations: cfg.operations ?? {},
      opStatus: cfg.opStatus ?? "completed",
      noDocLeft: typeof cfg.noDoc === "number" ? cfg.noDoc : (cfg.noDoc ? Infinity : 0),
    };
  }

  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : null;
    state.requests.push({ method, path: u.pathname + u.search, body });
    const m = u.pathname.match(/^\/v1\/default\/banks\/([^/]+)(\/.*)?$/);
    if (!m) return jsonRes({ detail: "not found" }, 404);
    const bank = decodeURIComponent(m[1]);
    const rest = m[2] ?? "";

    if (method === "PUT" && rest === "") {
      state.banks[bank] ??= { documents: {}, operations: {}, opStatus: "completed", noDocLeft: 0 };
      return jsonRes({ bank_id: bank });
    }
    const b = state.banks[bank];
    if (!b) return jsonRes({ detail: `Bank '${bank}' not found` }, 404);

    if (method === "POST" && rest === "/memories") {
      const items = body.items ?? [];
      const opId = body.operation_id ?? `op-auto-${state.requests.length}`;
      // operation_id trùng -> trả op cũ, không tạo việc mới (idempotent).
      if (b.operations[opId]) {
        return jsonRes({ success: true, bank_id: bank, items_count: 1, async: true, operation_id: opId });
      }
      const queued = postQueue.length ? postQueue.shift() : null;
      if (queued?.throw) throw new Error("mất phản hồi POST");
      if (queued?.createThenThrow) {
        // Server ĐÃ nhận op (pending) nhưng response rớt — ca mất phản hồi.
        b.operations[opId] = {
          operation_id: opId, id: opId, status: "pending",
          created_at: new Date().toISOString(),
        };
        throw new Error("mất phản hồi POST sau khi server nhận");
      }
      if (queued && queued.status && queued.status !== 200) {
        return jsonRes(queued.body ?? { detail: "lỗi" }, queued.status, queued.headers ?? {});
      }
      const status = b.opStatus;
      const skipDoc = status === "completed" && b.noDocLeft > 0;
      if (skipDoc) b.noDocLeft--;
      if (status === "completed" && !skipDoc) {
        for (const it of items) {
          b.documents[it.document_id] = makeDoc(bank, it);
        }
      }
      b.operations[opId] = {
        operation_id: opId, id: opId, status,
        created_at: new Date().toISOString(),
      };
      return jsonRes({ success: true, bank_id: bank, items_count: items.length, async: true, operation_id: opId });
    }

    if (rest === "/documents" && method === "GET") {
      const limit = Math.max(1, parseInt(u.searchParams.get("limit") ?? "100", 10) || 100);
      const offset = Math.max(0, parseInt(u.searchParams.get("offset") ?? "0", 10) || 0);
      const sorted = Object.values(b.documents).sort((x, y) =>
        String(y.created_at ?? "").localeCompare(String(x.created_at ?? "")) || String(x.id).localeCompare(String(y.id)));
      const slice = sorted.slice(offset, offset + limit);
      return jsonRes({
        items: slice.map((d) => {
          const { original_text, ...summary } = d;
          return summary;
        }),
        limit, offset, total: sorted.length, total_is_estimate: false,
      });
    }

    const dm = rest.match(/^\/documents\/([^/]+)$/);
    if (method === "GET" && dm) {
      const id = decodeURIComponent(dm[1]);
      const d = b.documents[id];
      if (!d) return jsonRes({ detail: `Document '${id}' not found` }, 404);
      return jsonRes(d);
    }
    if (method === "DELETE" && dm) {
      delete b.documents[decodeURIComponent(dm[1])];
      return jsonRes({ success: true });
    }

    const om = rest.match(/^\/operations\/([^/]+)$/);
    if (method === "GET" && om) {
      const id = decodeURIComponent(om[1]);
      const op = b.operations[id];
      if (!op) return jsonRes({ operation_id: id, status: "not_found" });
      if (op.autoCompleteAfter != null && op.status !== "completed") {
        op.polls = (op.polls ?? 0) + 1;
        if (op.polls >= op.autoCompleteAfter) {
          op.status = "completed";
          const it = op.docPayload;
          if (it) {
            b.documents[it.document_id] = makeDoc(bank, it);
          }
        }
      }
      return jsonRes(op);
    }

    return jsonRes({ detail: `fake: ${method} ${rest}` }, 501);
  };

  return { fetchImpl, state, requests: state.requests };
}
