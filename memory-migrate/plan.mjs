// plan.mjs — dựng bản ghi retain cho bank đích và lập kế hoạch hành động.
// Phần 3: resolveTimestamp (5 trường hợp ngày gốc) + buildRetainItem.
// Thuần hàm, không IO.

import { normalizeTags, sha256hex, stableDocumentId, mergeSourceMetadata } from "./normalize.mjs";

// ---------------------------------------------------------------------------
// Adapter: document/operation thô -> source item chuẩn hoá cho buildRetainItem
// ---------------------------------------------------------------------------

// doc: bản GET /documents/{id} đầy đủ.
export function documentToSource(doc) {
  const rpRaw = doc?.retain_params;
  const rp = rpRaw && typeof rpRaw === "object" ? rpRaw : {};
  const rpIsObject = rpRaw != null && typeof rpRaw === "object";
  return {
    kind: "document",
    key: `doc:${doc.id}`,
    sourceId: doc.id,
    content: doc.original_text ?? "",
    context: rp.context ?? "",
    tags: doc.tags ?? [],
    metadata: doc.document_metadata ?? null,
    eventDatePresent: rpIsObject && "event_date" in rp,
    eventDateRaw: rp.event_date,
    createdAt: doc.created_at ?? null,
  };
}

// op: bản GET /operations/{id}?include_payload=true (status failed, type retain).
// Mỗi op con có đúng 1 phần tử contents; lệch -> needsDecision.
export function operationToSource(op) {
  const payload = op?.task_payload ?? {};
  const contents = Array.isArray(payload.contents) ? payload.contents : [];
  const cRaw = contents[0];
  const c = cRaw && typeof cRaw === "object" ? cRaw : {};
  return {
    kind: "operation",
    key: `op:${op.id}`,
    sourceId: op.id,
    operationId: op.operation_id ?? op.id,
    content: typeof c.content === "string" ? c.content : "",
    context: c.context ?? "",
    tags: c.tags ?? [],
    metadata: c.metadata ?? null,
    eventDatePresent: cRaw != null && typeof cRaw === "object" && "event_date" in cRaw,
    eventDateRaw: c.event_date,
    createdAt: op.created_at ?? null,
    payloadItemCount: contents.length,
  };
}

// ---------------------------------------------------------------------------
// Chỉ mục bank đích để phát hiện trùng (pure)
// ---------------------------------------------------------------------------

// Chuẩn hoá nội dung để so trùng: NFC + trim + gộp khoảng trắng.
export function normalizeContentForDedup(text) {
  return String(text ?? "").normalize("NFC").trim().replace(/\s+/g, " ");
}

export function contentShaForDedup(text) {
  return sha256hex(normalizeContentForDedup(text));
}

// docs: mảng document đầy đủ của MỘT bank đích.
// Trả { docIds, contentShas, metaShas, recoveredOps, sourceKeys }.
export function indexTargetBank(docs) {
  const idx = {
    docIds: new Set(),
    contentShas: new Set(),
    metaShas: new Set(),
    recoveredOps: new Set(),
    sourceKeys: new Set(), // 'migration|source_bank|source_id'
  };
  for (const d of docs ?? []) {
    if (d?.id) idx.docIds.add(d.id);
    if (typeof d?.original_text === "string") idx.contentShas.add(contentShaForDedup(d.original_text));
    const meta = d?.document_metadata;
    if (meta && typeof meta === "object") {
      if (meta.source_content_sha256) idx.metaShas.add(String(meta.source_content_sha256));
      if (meta.recovered_from_operation) idx.recoveredOps.add(String(meta.recovered_from_operation));
      if (meta.migration && meta.source_bank && meta.source_id) {
        idx.sourceKeys.add(`${meta.migration}|${meta.source_bank}|${meta.source_id}`);
      }
    }
  }
  return idx;
}

// Gộp chỉ mục nhiều bank: { banks: {bank: idx}, docBank: Map<docId, bank> }.
export function buildTargetIndex(bankDocsByBank) {
  const banks = {};
  const docBank = new Map();
  for (const [bank, docs] of Object.entries(bankDocsByBank ?? {})) {
    banks[bank] = indexTargetBank(docs);
    for (const d of docs ?? []) {
      if (d?.id && !docBank.has(d.id)) docBank.set(d.id, bank);
    }
  }
  return { banks, docBank };
}

export function emptyTargetIndex() {
  return { banks: {}, docBank: new Map() };
}

// ---------------------------------------------------------------------------
// planActions — quyết định hành động cho từng mục (pure, theo FP-1)
// ---------------------------------------------------------------------------
// items: [{ key, kind, sourceId, target, confidence, documentId,
//           contentSha, rawContentSha, recoveredOpId, sourceKey,
//           buildOk, buildError? }]
// decisions: { "doc:<id>": "tci-clm"|"tci-pe"|"ade"|"keep", "op:<id>": ... }
// index: kết quả buildTargetIndex.
// Trả [{ key, action, target?, documentId?, reason? }]:
//   'transfer' — sẽ ghi; 'skip' — đã có/trùng/xung đột; 'keep' — người dùng
//   giữ lại; 'stay' — không đủ chắc chắn, ở lại bank nguồn.
export const VALID_TARGET_BANKS = new Set(["tci-clm", "tci-pe", "ade"]);
export const VALID_DECISIONS = new Set(["tci-clm", "tci-pe", "ade", "keep"]);

// Kiểm tra file --decisions: giá trị chỉ được là bank đích hoặc 'keep',
// khoá phải dạng 'doc:<id>'/'op:<id>' và trỏ tới mục thật trong plan.
// Ném Error liệt kê mọi lỗi — giá trị lạ ('Keep', 'TCI-CLM'...) bị từ chối
// thay vì bị bỏ qua khiến item 'cao' vẫn transfer.
export function validateDecisions(decisions, itemKeys) {
  const errors = [];
  for (const [k, v] of Object.entries(decisions ?? {})) {
    if (typeof k !== "string" || (!k.startsWith("doc:") && !k.startsWith("op:"))) {
      errors.push(`khoá không đúng dạng doc:<id>/op:<id>: ${JSON.stringify(k)}`);
    } else if (!VALID_DECISIONS.has(v)) {
      errors.push(`giá trị không hợp lệ cho ${k}: ${JSON.stringify(v)} (chỉ nhận tci-clm|tci-pe|ade|keep)`);
    } else if (itemKeys && !itemKeys.has(k)) {
      errors.push(`decisions trỏ mục không có trong nguồn: ${k}`);
    }
  }
  if (errors.length) {
    throw new Error(`--decisions không hợp lệ:\n  ${errors.join("\n  ")}`);
  }
}

// Đích hiệu lực của một item: decision chỉ định bank hợp lệ thắng phân loại.
export function effectiveTarget(item, decisions = {}) {
  const dec = decisions?.[item?.key];
  if (typeof dec === "string" && VALID_TARGET_BANKS.has(dec)) return dec;
  return item?.target ?? null;
}

// Phát hiện trùng/xung đột của một mục với chỉ mục bank đích.
// fields: { target, documentId, contentSha?, rawContentSha?, sourceKey?,
//           recoveredOpId?, kind? } — kind 'operation' mới xét recoveredOpId.
// Trả { action:'conflict'|'skip', reason } hoặc null.
export function checkTargetDuplicate(fields, index = emptyTargetIndex()) {
  const { target, documentId } = fields ?? {};
  if (!target || !documentId) return null;
  const otherBank = index.docBank?.get(documentId);
  if (otherBank && otherBank !== target) {
    return { action: "conflict", reason: `document_id đã có ở bank '${otherBank}'` };
  }
  const tIdx = index.banks?.[target];
  if (!tIdx) return null;
  if (tIdx.docIds.has(documentId)) {
    return { action: "skip", reason: "document_id đã có ở đích" };
  }
  if (fields.sourceKey && tIdx.sourceKeys.has(fields.sourceKey)) {
    return { action: "skip", reason: "đã migrate mục này trong đợt này" };
  }
  if (fields.contentSha && tIdx.contentShas.has(fields.contentSha)) {
    return { action: "skip", reason: "nội dung chuẩn hoá đã có ở đích" };
  }
  if (fields.rawContentSha && tIdx.metaShas.has(fields.rawContentSha)) {
    return { action: "skip", reason: "source_content_sha256 đã có ở đích" };
  }
  if (fields.kind === "operation" && fields.recoveredOpId && tIdx.recoveredOps.has(String(fields.recoveredOpId))) {
    return { action: "skip", reason: "recovered_from_operation đã có ở đích" };
  }
  return null;
}

export function planActions(items, { decisions = {}, index = emptyTargetIndex() } = {}) {
  const VALID_BANKS = VALID_TARGET_BANKS;
  return (items ?? []).map((item) => {
    const dec = decisions?.[item.key];
    if (dec === "keep") {
      return { key: item.key, action: "keep", reason: "người dùng quyết giữ lại" };
    }
    const decidedBank = typeof dec === "string" && VALID_BANKS.has(dec) ? dec : null;
    const eligible = item.confidence === "cao" || decidedBank !== null;
    const target = decidedBank ?? (item.confidence === "cao" ? item.target ?? null : null);
    if (!eligible || !target) {
      return {
        key: item.key,
        action: "stay",
        reason: item.confidence === "cao" ? "không có bank đích hợp lệ" : `độ chắc chắn '${item.confidence}', chưa chỉ định đích`,
      };
    }
    if (item.buildOk === false) {
      return { key: item.key, action: "stay", target, reason: item.buildError ?? "không dựng được bản ghi" };
    }
    const dup = checkTargetDuplicate({
      target, documentId: item.documentId,
      contentSha: item.contentSha, rawContentSha: item.rawContentSha,
      sourceKey: item.sourceKey, recoveredOpId: item.recoveredOpId, kind: item.kind,
    }, index);
    if (dup) {
      return { key: item.key, action: dup.action, target, documentId: item.documentId, reason: dup.reason };
    }
    return { key: item.key, action: "transfer", target, documentId: item.documentId };
  });
}

// ISO 8601 chặt toàn chuỗi: YYYY-MM-DD[Thh:mm[:ss[.fff]]][Z|±hh[:mm]] —
// chỉ 'T' phân cách, timezone tuỳ chọn (±hh, ±hhmm, ±hh:mm đều hợp lệ).
const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt](\d{2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?(?:\s*([zZ]|[+-]\d{2}(?::?\d{2})?))?)?$/;
const TZ_RE = /^([+-])(\d{2})(?::?(\d{2}))?$/;

// Kiểm tra ngày giờ ISO chặt: đủ dạng, ngày tồn tại trên lịch
// (2026-02-30 bị loại), giờ/phút/giây và offset trong phạm vi.
export function isValidIsoDateTime(value) {
  if (typeof value !== "string") return false;
  const m = ISO_RE.exec(value.trim());
  if (!m) return false;
  const [, y, mo, d, hh, mi, ss, tz] = m;
  const year = +y, mon = +mo, day = +d;
  if (mon < 1 || mon > 12 || day < 1) return false;
  const daysInMonth = new Date(Date.UTC(year, mon, 0)).getUTCDate();
  if (day > daysInMonth) return false;
  if (hh !== undefined && (+hh > 23 || +mi > 59 || (ss !== undefined && +ss > 59))) return false;
  if (tz && !/^[zZ]$/.test(tz)) {
    const om = TZ_RE.exec(tz);
    if (!om) return false;
    const oh = +om[2], omi = +(om[3] ?? 0);
    if (oh > 14 || omi > 59 || (oh === 14 && omi > 0)) return false;
  }
  return true;
}

// Có múi giờ: đuôi 'Z'/'z' hoặc offset ±hh[:mm] / ±hhmm / ±hh.
function hasTimezone(s) {
  return /(?:[zZ]|[+-]\d{2}(?::?\d{2})?)\s*$/.test(s.trim());
}

// Năm trường hợp ngày gốc (Architecture Notes):
//  1. event_date hợp lệ -> gửi NGUYÊN chuỗi; hợp lệ nhưng thiếu múi giờ -> cảnh báo.
//  2. khoá event_date có mặt nhưng null -> gửi 'unset'.
//  3. vắng mặt hoặc rỗng -> dùng created_at gốc.
//  4. sai định dạng -> created_at gốc + cảnh báo + source_event_date_raw.
//  5. created_at cũng không hợp lệ -> needsDecision (không bao giờ dùng giờ
//     hiện tại hay bỏ trống timestamp).
// Trả { ok, timestamp?, warnings[], sourceEventDateRaw?, needsDecision? }.
export function resolveTimestamp({ eventDatePresent = false, eventDateRaw = undefined, createdAt = null } = {}) {
  const warnings = [];
  const createdOk = isValidIsoDateTime(createdAt);

  const fallback = () => {
    if (createdOk) {
      if (!hasTimezone(String(createdAt).trim())) {
        warnings.push(`created_at gốc thiếu múi giờ: ${createdAt}`);
      }
      return { ok: true, timestamp: String(createdAt).trim(), warnings };
    }
    return { ok: false, needsDecision: true, warnings: [...warnings, "created_at gốc không hợp lệ, cần người quyết"] };
  };

  if (eventDatePresent) {
    if (eventDateRaw === null) {
      return { ok: true, timestamp: "unset", warnings };
    }
    if (typeof eventDateRaw === "string") {
      const raw = eventDateRaw.trim();
      if (raw !== "") {
        if (isValidIsoDateTime(raw)) {
          if (!hasTimezone(raw)) {
            warnings.push(`event_date hợp lệ nhưng thiếu múi giờ, gửi nguyên chuỗi: ${raw}`);
          }
          return { ok: true, timestamp: raw, warnings };
        }
        warnings.push(`event_date sai định dạng, dùng created_at gốc: ${raw}`);
        const fb = fallback();
        return { ...fb, sourceEventDateRaw: raw };
      }
      // rỗng -> như vắng mặt
    } else {
      // event_date không phải chuỗi (số, object, boolean...) -> sai định dạng
      const rawStr = typeof eventDateRaw === "object" ? JSON.stringify(eventDateRaw) : String(eventDateRaw);
      warnings.push(`event_date không phải chuỗi, dùng created_at gốc: ${rawStr}`);
      const fb = fallback();
      return { ...fb, sourceEventDateRaw: rawStr };
    }
  }
  return fallback();
}

// source: {
//   kind: 'document' | 'operation',
//   sourceId: string,
//   content: string, context?: string, tags?: string[],
//   metadata?: object|null,
//   eventDatePresent?: bool, eventDateRaw?: any,
//   createdAt?: string|null,
//   operationId?: string|null,   // op retain gốc (kind=operation)
// }
// opts: { migration: string, sourceBank: string }
// Trả { ok:true, documentId, item, warnings } | { ok:false, needsDecision?, warnings }.
export function buildRetainItem(source, { migration, sourceBank } = {}) {
  const warnings = [];
  if (typeof migration !== "string" || migration.trim() === "") {
    throw new Error("buildRetainItem: thiếu migration");
  }
  if (typeof sourceBank !== "string" || sourceBank.trim() === "") {
    throw new Error("buildRetainItem: thiếu sourceBank");
  }
  if (typeof source?.sourceId !== "string" || source.sourceId.trim() === "") {
    throw new Error("buildRetainItem: thiếu sourceId");
  }
  const content = source?.content;
  if (typeof content !== "string" || content.trim() === "") {
    return { ok: false, needsDecision: true, warnings: ["nội dung rỗng, cần người quyết"] };
  }

  const ts = resolveTimestamp({
    eventDatePresent: source.eventDatePresent === true,
    eventDateRaw: source.eventDateRaw,
    createdAt: source.createdAt ?? null,
  });
  warnings.push(...ts.warnings);
  if (!ts.ok) return { ok: false, needsDecision: true, warnings };

  const kind = source.kind === "operation" ? "operation" : "document";
  const sourceFields = {
    migration,
    source_bank: sourceBank,
    source_kind: kind,
    source_id: source.sourceId,
    source_timestamp: ts.timestamp,
    source_content_sha256: sha256hex(content),
    ...(kind === "operation"
      ? { recovered_from_operation: source.operationId ?? source.sourceId }
      : {}),
    ...(ts.sourceEventDateRaw !== undefined
      ? { source_event_date_raw: ts.sourceEventDateRaw }
      : {}),
  };

  const item = {
    document_id: stableDocumentId(kind, source.sourceId),
    content,
    context: source.context ?? "",
    tags: normalizeTags(source.tags ?? []),
    timestamp: ts.timestamp,
    metadata: mergeSourceMetadata(source.metadata, sourceFields),
  };
  return { ok: true, documentId: item.document_id, item, warnings };
}
