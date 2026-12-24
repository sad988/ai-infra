// fake-hindsight.mjs — server Hindsight giả cho test (node:http, không phụ thuộc).
// Mô phỏng các hành vi đã đo/trên OpenAPI của Hindsight 1.3.2:
//  - bank thiếu  -> GET .../banks/<b>/... trả 404 {"detail":"Bank '<b>' not found"}
//  - operation thiếu -> GET .../operations/<id> trả HTTP 200 {status:"not_found", ...null}
//  - list documents KHÔNG trả original_text; list operations KHÔNG trả task_payload
//  - phân trang limit/offset; query status=failed&type=retain lọc operation
//  - POST /memories {items, async, operation_id}: operation_id trùng -> trả op cũ,
//    không tạo việc mới; item.document_id trở thành id document mới (completed
//    ngay, hoặc 'pending'/'failed' theo writeBehavior của bank)
//  - PUT /banks/{bank} tạo bank; DELETE /documents/{id} xoá
//  - mọi request (mọi method) được ghi vào `requests`.
// Fixture dùng nội dung BỊA — không đưa nội dung ký ức thật vào git.
//
// Cờ mỗi bank (tuỳ chọn):
//   errors:      { documents|operations|memories|"*": {status, body, once?} }
//   badJson / missingItems / missingOperations / noTotal / totalLie /
//   estimateTotal / dupDocs  (xem phần list)
//   writeBehavior: { opStatus: 'completed'|'pending'|'failed',
//                    failPosts: n }  — opStatus mặc định 'completed'

import http from "node:http";

const API = "/v1/default/banks";

function json(res, status, body, headers = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(payload), ...headers });
  res.end(payload);
}

function docSummary(bank, doc) {
  const { original_text, ...rest } = doc;
  return {
    id: doc.id,
    bank_id: bank,
    content_hash: doc.content_hash ?? null,
    created_at: doc.created_at ?? null,
    updated_at: doc.updated_at ?? doc.created_at ?? null,
    text_length: typeof original_text === "string" ? original_text.length : 0,
    memory_unit_count: doc.memory_unit_count ?? null,
    retain_params: doc.retain_params ?? null,
    document_metadata: doc.document_metadata ?? null,
    tags: doc.tags ?? [],
    matched_fields: [],
    ...rest,
  };
}

function opSummary(op) {
  const { task_payload, ...rest } = op;
  return rest;
}

function paginate(items, url) {
  const limit = Math.max(1, parseInt(url.searchParams.get("limit") ?? "100", 10) || 100);
  const offset = Math.max(0, parseInt(url.searchParams.get("offset") ?? "0", 10) || 0);
  return { limit, offset, slice: items.slice(offset, offset + limit) };
}

const NOT_FOUND_OP = {
  operation_id: null, status: "not_found", operation_type: null, id: null, task_type: null,
  mental_model_id: null, created_at: null, updated_at: null, started_at: null,
  completed_at: null, error_message: null, retry_count: null, next_retry_at: null,
  progress: null, result_metadata: null, details: null, child_operations: null,
  task_payload: null,
};

function applyListFlags(bankData, body, key, realTotal) {
  if (bankData.noTotal) delete body.total;
  else if (Number.isInteger(bankData.totalLie)) body.total = bankData.totalLie;
  else body.total = realTotal;
  if (bankData.estimateTotal) body.total_is_estimate = true;
  if (bankData[`missing${key === "items" ? "Items" : "Operations"}`]) {
    delete body[key];
    delete body.total;
  }
  return body;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = "";
    req.on("data", (c) => { data += c; });
    req.on("end", () => {
      try { resolve(data ? JSON.parse(data) : {}); } catch (e) { reject(e); }
    });
    req.on("error", reject);
  });
}

let docSeq = 0;

// fixtures: { banks: { <bank>: { documents: {id: doc}, operations: {id: op}, ...cờ } } }
export async function startFakeHindsight(fixtures = {}) {
  const banks = fixtures.banks ?? {};
  const requests = [];

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://fake.local");
    requests.push({ method: req.method, path: url.pathname + url.search, body: req.method === "GET" ? null : await readBody(req).catch(() => null) });

    const m = url.pathname.match(new RegExp(`^${API}(/.*)?$`));
    if (!m) return json(res, 404, { detail: "not found" });
    const rest = m[1] ?? "";

    // GET /v1/default/banks
    if (rest === "" || rest === "/" && req.method === "GET") {
      const list = Object.keys(banks).sort().map((bank_id) => ({ bank_id, name: bank_id }));
      return json(res, 200, { banks: list, total: list.length, limit: 100, offset: 0 });
    }

    const seg = rest.split("/").filter(Boolean); // [bank, collection?, id?]
    const bank = decodeURIComponent(seg[0] ?? "");
    const bankData = banks[bank];
    const collection = seg[1];
    const docId = seg[2] ? decodeURIComponent(seg[2]) : null;

    // PUT /banks/{bank} — tạo bank (idempotent-ish: ghi đè cấu trúc rỗng nếu chưa có)
    if (req.method === "PUT" && collection == null) {
      if (!banks[bank]) banks[bank] = { documents: {}, operations: {} };
      return json(res, 200, { bank_id: bank });
    }

    // Bank thiếu -> 404 cho mọi method còn lại
    if (!bankData) {
      if (req.method === "GET") return json(res, 404, { detail: `Bank '${bank}' not found` });
      return json(res, 404, { detail: `Bank '${bank}' not found` });
    }

    // Cờ lỗi theo collection
    const errKey = collection === "memories" ? "memories" : collection;
    const err = bankData.errors?.[errKey] ?? bankData.errors?.["*"];
    if (err) {
      if (err.once !== undefined && err.once-- <= 0) {
        // het luot loi
      } else {
        return json(res, err.status ?? 500, err.body ?? { detail: "fake error" }, err.headers ?? {});
      }
    }

    // POST /memories — retain
    if (req.method === "POST" && collection === "memories") {
      const body = requests[requests.length - 1].body ?? {};
      const items = body.items ?? [];
      const opId = body.operation_id ?? `op-${Date.now()}-${docSeq++}`;
      bankData.operations ??= {};
      // operation_id trùng -> trả op cũ, không tạo việc mới
      if (bankData.operations[opId]) {
        const old = bankData.operations[opId];
        return json(res, 200, { success: true, bank_id: bank, items_count: old.items_count ?? items.length, async: true, operation_id: opId });
      }
      const wb = bankData.writeBehavior ?? {};
      const status = wb.opStatus ?? "completed";
      const now = new Date().toISOString();
      const docIds = [];
      if (status === "completed") {
        bankData.documents ??= {};
        for (const it of items) {
          const id = it.document_id ?? `doc-auto-${docSeq++}`;
          bankData.documents[id] = {
            id,
            original_text: typeof it.content === "string" ? it.content : JSON.stringify(it.content),
            content_hash: `hash-${id}`,
            created_at: now,
            retain_params: {
              ...(it.context ? { context: it.context } : {}),
              // event_date: timestamp gửi lên; 'unset'/thiếu -> null để
              // confirmDocument của apply.mjs so khớp được.
              event_date: it.timestamp === "unset" ? null : (it.timestamp ?? null),
            },
            document_metadata: it.metadata ?? null,
            tags: it.tags ?? [],
            memory_unit_count: 1,
          };
          docIds.push(id);
        }
      }
      bankData.operations[opId] = {
        id: opId, operation_id: opId, operation_type: "retain", task_type: "retain",
        items_count: items.length, status,
        created_at: now, updated_at: now,
        error_message: status === "failed" ? "fake retain failed" : null,
        retry_count: 0, next_retry_at: null, progress: null,
        result_metadata: status === "completed" ? { document_ids: docIds } : null,
        task_payload: null,
      };
      return json(res, 200, { success: true, bank_id: bank, items_count: items.length, async: true, operation_id: opId });
    }

    // DELETE /documents/{id}
    if (req.method === "DELETE" && collection === "documents" && docId) {
      const docs = bankData.documents ?? {};
      if (!docs[docId]) return json(res, 404, { detail: `Document '${docId}' not found` });
      delete docs[docId];
      return json(res, 200, { success: true });
    }

    if (req.method !== "GET") {
      return json(res, 501, { detail: `fake-hindsight: ${req.method} ${url.pathname} chưa hỗ trợ` });
    }

    if (collection === "documents") {
      if (bankData.badJson) {
        res.writeHead(200, { "content-type": "text/html" });
        return res.end("<html>không phải json</html>");
      }
      const docs = bankData.documents ?? {};
      if (!docId) {
        const sorted = Object.values(docs).sort((a, b) =>
          String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")) || String(a.id).localeCompare(String(b.id)));
        const { limit, offset, slice } = paginate(sorted, url);
        let page = slice.map((d) => docSummary(bank, d));
        if (bankData.dupDocs && offset > 0 && page.length > 0) {
          page = [...page, docSummary(bank, sorted[0])];
        }
        return json(res, 200, applyListFlags(bankData,
          { items: page, limit, offset, total_is_estimate: false, next_cursor: null },
          "items", sorted.length));
      }
      const doc = docs[docId];
      if (!doc) return json(res, 404, { detail: `Document '${docId}' not found` });
      return json(res, 200, { ...docSummary(bank, doc), original_text: doc.original_text ?? "" });
    }

    if (collection === "operations") {
      const ops = bankData.operations ?? {};
      if (!docId) {
        let list = Object.values(ops);
        const status = url.searchParams.get("status");
        const type = url.searchParams.get("type");
        if (status) list = list.filter((o) => o.status === status);
        if (type) list = list.filter((o) => (o.operation_type ?? o.task_type) === type);
        list = list.sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")) || String(a.id).localeCompare(String(b.id)));
        const { limit, offset, slice } = paginate(list, url);
        return json(res, 200, applyListFlags(bankData,
          { bank_id: bank, operations: slice.map(opSummary), limit, offset },
          "operations", list.length));
      }
      const op = ops[docId];
      if (!op) {
        return json(res, 200, { ...NOT_FOUND_OP, operation_id: docId, id: docId });
      }
      const includePayload = url.searchParams.get("include_payload") === "true";
      const out = opSummary(op);
      out.task_payload = includePayload ? (op.task_payload ?? null) : null;
      return json(res, 200, out);
    }

    return json(res, 404, { detail: "not found" });
  });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    getRequests: (method) => requests.filter((r) => !method || r.method === method),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
