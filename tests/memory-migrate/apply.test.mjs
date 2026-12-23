// Tests cho memory-migrate/apply.mjs — server Hindsight GIẢ (fetchImpl in-memory)
// dùng chung cho createReader + createWriter. Không mạng thật, không docker.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createReader } from "../../memory-migrate/hindsight-reader.mjs";
import { createWriter } from "../../memory-migrate/hindsight-writer.mjs";
import { applyPlan, operationIdFor, retryAfterMs, uuid5 } from "../../memory-migrate/apply.mjs";
import { buildTargetIndex } from "../../memory-migrate/plan.mjs";
import { makeFakeHindsight } from "./fake-hindsight.mjs";

const MIGRATION = "mem3-test";

function itemFor(id, target = "tci-clm", over = {}, transferOver = {}) {
  return {
    key: `doc:${id}`,
    target,
    documentId: `mem3-doc-${id}`,
    confidence: "cao",
    decision: null,
    ...transferOver,
    item: {
      document_id: `mem3-doc-${id}`,
      content: `nội dung bịa ${id}`,
      context: `ctx ${id}`,
      tags: [`tag-${id}`],
      timestamp: "2025-01-01T00:00:00Z",
      metadata: { migration: MIGRATION, source_bank: "memory", source_id: id, source_kind: "document" },
      ...over,
    },
  };
}

function setup(fake, { sourceBank = "memory" } = {}) {
  const writer = createWriter({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl, sourceBank });
  const reader = createReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
  return { writer, reader };
}

const fast = { sleepFn: () => Promise.resolve(), pollMs: 1, log: () => {} };
const posts = (fake) => fake.requests.filter((r) => r.method === "POST");
const gets = (fake, part) => fake.requests.filter((r) => r.method === "GET" && r.path.includes(part));
const pendingOps = (fake, bank) =>
  Object.values(fake.state.banks[bank].operations).filter((o) => ["pending", "processing"].includes(o.status)).length;

describe("operationIdFor / uuid5", () => {
  it("uuid5 đúng dạng và ổn định; operationIdFor phân biệt attempt", () => {
    const id = uuid5("mem3-test|tci-clm|mem3-doc-a|1");
    assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    assert.equal(operationIdFor(MIGRATION, "tci-clm", "mem3-doc-a", 1), id);
    assert.notEqual(operationIdFor(MIGRATION, "tci-clm", "mem3-doc-a", 1), operationIdFor(MIGRATION, "tci-clm", "mem3-doc-a", 2));
    assert.notEqual(operationIdFor(MIGRATION, "tci-clm", "mem3-doc-a", 1), operationIdFor(MIGRATION, "tci-pe", "mem3-doc-a", 1));
  });
});

describe("retryAfterMs", () => {
  it("Retry-After số giây, HTTP-date, backoff mặc định, trần 60s", () => {
    assert.equal(retryAfterMs({ retryAfter: "2" }, 1), 2000);
    assert.equal(retryAfterMs({ retryAfter: "999" }, 1), 60000);
    assert.equal(retryAfterMs({}, 1), 5000);
    assert.equal(retryAfterMs({}, 2), 10000);
    assert.equal(retryAfterMs({}, 3), 20000);
    assert.equal(retryAfterMs({}, 4), 40000);
    assert.equal(retryAfterMs({}, 5), 60000);
    const future = new Date(Date.now() + 3000).toUTCString();
    const ms = retryAfterMs({ retryAfter: future }, 1);
    assert.ok(ms > 0 && ms <= 3000);
    assert.equal(retryAfterMs({ retryAfter: "không phải ngày" }, 1), 5000);
  });

  it("Retry-After rỗng/âm/không hợp lệ -> backoff; HTTP-date dùng `now` inject", () => {
    for (const bad of ["", "   ", "-5", "abc", null]) {
      assert.equal(retryAfterMs({ retryAfter: bad }, 1), 5000, `retryAfter=${JSON.stringify(bad)}`);
    }
    const now = Date.parse("2025-06-01T00:00:00Z");
    const later = new Date(now + 3000).toUTCString();
    assert.equal(retryAfterMs({ retryAfter: later }, 1, now), 3000);
    const past = new Date(now - 5000).toUTCString();
    assert.equal(retryAfterMs({ retryAfter: past }, 1, now), 0); // ngày quá khứ -> chờ 0, không âm
  });
});

describe("applyPlan", () => {
  it("ghi retain async -> operation completed -> GET document xác nhận; chạy lại 0 POST; in tổng kết", async () => {
    const fake = makeFakeHindsight({
      banks: {
        "tci-clm": {},
        memory: { documents: { s1: { id: "s1" }, s2: { id: "s2" }, s3: { id: "s3" } } },
      },
    });
    const { writer, reader } = setup(fake);
    const transfers = [itemFor("a"), itemFor("b")];
    const logs = [];
    const r1 = await applyPlan({
      transfers, migration: MIGRATION, writer, reader, sourceBank: "memory",
      maxRounds: 50, sleepFn: fast.sleepFn, pollMs: fast.pollMs, log: (m) => logs.push(m),
    });
    assert.deepEqual(r1.done.sort(), ["doc:a", "doc:b"]);
    assert.equal(r1.errors.length, 0);
    assert.equal(posts(fake).length, 2);
    assert.equal(r1.summary.transferred, 2);
    assert.equal(r1.summary.skipped, 0);
    assert.equal(r1.summary.errors, 0);
    assert.equal(r1.summary.remaining, 0);
    assert.equal(r1.summary.sourceCount, 3);
    assert.equal(r1.summary.targetCounts["tci-clm"], 2);
    assert.ok(logs.some((l) => l.includes("Tổng kết")));
    assert.ok(logs.some((l) => l.includes("đã chuyển=2") && l.includes("bỏ qua=0") && l.includes("lỗi=0") && l.includes("còn lại=0")));

    // Document ở đích có đủ dấu nguồn
    const doc = fake.state.banks["tci-clm"].documents["mem3-doc-a"];
    assert.equal(doc.original_text, "nội dung bịa a");
    assert.equal(doc.document_metadata.migration, MIGRATION);
    assert.deepEqual(doc.tags, ["tag-a"]);
    // Đã GET document để xác nhận sau khi completed
    assert.ok(gets(fake, "/documents/mem3-doc-a").length >= 1);
    // REQ-5: không một request ghi nào tới bank nguồn 'memory'
    assert.equal(fake.requests.filter((r) => r.method !== "GET" && r.path.includes("/banks/memory/")).length, 0);

    const before = posts(fake).length;
    const r2 = await applyPlan({ transfers, migration: MIGRATION, writer, reader, maxRounds: 50, ...fast });
    assert.deepEqual(r2.alreadyDone.sort(), ["doc:a", "doc:b"]);
    assert.equal(r2.done.length, 0);
    assert.equal(r2.summary.skipped, 2);
    assert.equal(posts(fake).length, before); // chạy lại không POST trùng
  });

  it("timestamp 'unset' -> event_date null vẫn xác nhận đúng", async () => {
    const fake = makeFakeHindsight({ banks: { "tci-clm": {} } });
    const { writer, reader } = setup(fake);
    const t = itemFor("unset", "tci-clm", { timestamp: "unset" });
    const r = await applyPlan({ transfers: [t], migration: MIGRATION, writer, reader, maxRounds: 50, ...fast });
    assert.deepEqual(r.done, ["doc:unset"]);
    assert.equal(fake.state.banks["tci-clm"].documents["mem3-doc-unset"].retain_params.event_date, null);
  });

  it("document đích lệch ngày/tag/metadata -> lỗi xác nhận, KHÔNG báo done", async () => {
    const fake = makeFakeHindsight({ banks: { "tci-clm": {} } });
    const { writer, reader } = setup(fake);
    const t = itemFor("bad");
    const opId = operationIdFor(MIGRATION, "tci-clm", "mem3-doc-bad", 1);
    // Op completed nhưng document sai: ngày khác, tag khác, thiếu metadata nguồn.
    fake.state.banks["tci-clm"].operations[opId] = {
      operation_id: opId, id: opId, status: "completed",
      created_at: new Date().toISOString(),
    };
    fake.state.banks["tci-clm"].documents["mem3-doc-bad"] = {
      id: "mem3-doc-bad", original_text: t.item.content,
      tags: ["tag-sai"],
      retain_params: { event_date: "2020-01-01T00:00:00Z" },
      document_metadata: { migration: "migration-khac" },
      created_at: new Date().toISOString(),
    };
    const r = await applyPlan({ transfers: [t], migration: MIGRATION, writer, reader, maxRounds: 20, ...fast });
    assert.equal(r.done.length, 0);
    assert.equal(r.alreadyDone.length, 0);
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0].key, "doc:bad");
    assert.match(r.errors[0].reason, /event_date/);
    assert.match(r.errors[0].reason, /tags/);
    assert.match(r.errors[0].reason, /metadata\.migration/);
    assert.equal(posts(fake).length, 0); // không gửi trùng mù
  });

  it("operation pending từ lần trước được theo dõi, KHÔNG gửi retain mới", async () => {
    const fake = makeFakeHindsight({ banks: { "tci-clm": {} } });
    const { writer, reader } = setup(fake);
    const t = itemFor("pre");
    const opId = operationIdFor(MIGRATION, "tci-clm", "mem3-doc-pre", 1);
    // Seed op attempt-1 đang pending, tự completed sau 2 lần GET kèm doc.
    fake.state.banks["tci-clm"].operations[opId] = {
      operation_id: opId, id: opId, status: "pending",
      autoCompleteAfter: 2, docPayload: t.item,
      created_at: new Date().toISOString(),
    };
    const result = await applyPlan({ transfers: [t], migration: MIGRATION, writer, reader, maxRounds: 50, ...fast });
    assert.deepEqual(result.done, ["doc:pre"]);
    assert.equal(posts(fake).length, 0); // không POST nào
    assert.ok(gets(fake, `/operations/${opId}`).length >= 2);
  });

  it("cửa sổ tối đa 4 operation chờ, kể cả operation dở có sẵn", async () => {
    const fake = makeFakeHindsight({ banks: { "tci-clm": { opStatus: "pending" } } });
    const { writer, reader } = setup(fake);
    // 1 op dở có sẵn + 5 mục mới = 6 pending, nhưng chỉ 4 được gửi/theo dõi.
    const pre = itemFor("pre");
    const preOp = operationIdFor(MIGRATION, "tci-clm", "mem3-doc-pre", 1);
    fake.state.banks["tci-clm"].operations[preOp] = {
      operation_id: preOp, id: preOp, status: "processing",
      created_at: new Date().toISOString(),
    };
    const transfers = [pre, ...["n1", "n2", "n3", "n4", "n5"].map((id) => itemFor(id))];
    const result = await applyPlan({ transfers, migration: MIGRATION, writer, reader, maxRounds: 8, ...fast });
    // pre đang processing -> track; chỉ 3 mục mới được gửi (4 - 1 slot).
    assert.equal(posts(fake).length, 3);
    const sentOpIds = posts(fake).map((r) => r.body.operation_id);
    assert.ok(!sentOpIds.includes(preOp));
    assert.equal(pendingOps(fake, "tci-clm"), 4);
    assert.equal(result.stillPending.length, 6);
    assert.equal(result.done.length, 0);
  });

  it("khởi động với đúng 4 operation dở -> không gửi thêm nào", async () => {
    const fake = makeFakeHindsight({ banks: { "tci-clm": {} } });
    const { writer, reader } = setup(fake);
    const transfers = ["p1", "p2", "p3", "p4", "n1", "n2"].map((id) => itemFor(id));
    for (const id of ["p1", "p2", "p3", "p4"]) {
      const opId = operationIdFor(MIGRATION, "tci-clm", `mem3-doc-${id}`, 1);
      fake.state.banks["tci-clm"].operations[opId] = {
        operation_id: opId, id: opId, status: "pending",
        created_at: new Date().toISOString(),
      };
    }
    const result = await applyPlan({ transfers, migration: MIGRATION, writer, reader, maxRounds: 8, ...fast });
    assert.equal(posts(fake).length, 0);
    assert.equal(pendingOps(fake, "tci-clm"), 4);
    assert.equal(result.stillPending.length, 6);
  });

  it("mất phản hồi SAU KHI server nhận op -> giữ chỗ cửa sổ, không vượt 4 op chờ", async () => {
    const fake = makeFakeHindsight({
      banks: { "tci-clm": { opStatus: "pending" } },
      postQueue: [{ createThenThrow: true }, { createThenThrow: true }],
    });
    const { writer, reader } = setup(fake);
    const transfers = ["a", "b", "c", "d", "e", "f"].map((id) => itemFor(id));
    const result = await applyPlan({ transfers, migration: MIGRATION, writer, reader, maxRounds: 15, ...fast });
    // Server chỉ thấy 4 op pending (a,b giữ chỗ trong backoff rồi gửi lại cùng
    // opId; c,d lấp 2 slot còn lại; e,f chưa được gửi).
    assert.equal(pendingOps(fake, "tci-clm"), 4);
    // 6 POST: a,b mỗi cái 2 lần (createThenThrow + resubmit cùng opId), c,d 1 lần.
    assert.equal(posts(fake).length, 6);
    const counts = {};
    for (const r of posts(fake)) counts[r.body.operation_id] = (counts[r.body.operation_id] ?? 0) + 1;
    // Đúng 2 operation_id được gửi 2 lần (a,b — gửi lại cùng opId), 2 id 1 lần.
    assert.deepEqual(Object.values(counts).sort(), [1, 1, 2, 2]);
    assert.equal(result.done.length, 0);
    assert.equal(result.stillPending.length, 6);
  });

  it("maxPending ngoài 1..4 bị từ chối", async () => {
    const fake = makeFakeHindsight({ banks: { "tci-clm": {} } });
    const { writer, reader } = setup(fake);
    for (const bad of [0, 5, -1, 2.5]) {
      await assert.rejects(
        applyPlan({ transfers: [itemFor("x")], migration: MIGRATION, writer, reader, maxPending: bad, maxRounds: 5, ...fast }),
        /maxPending/,
      );
    }
  });

  it("503 với Retry-After: chờ theo header rồi gửi lại CÙNG operation_id", async () => {
    const fake = makeFakeHindsight({
      banks: { "tci-clm": {} },
      postQueue: [{ status: 503, body: { detail: "busy" }, headers: { "retry-after": "0" } }],
    });
    const { writer, reader } = setup(fake);
    const sleeps = [];
    const result = await applyPlan({
      transfers: [itemFor("s")], migration: MIGRATION, writer, reader,
      maxRounds: 50, sleepFn: (ms) => { sleeps.push(ms); return Promise.resolve(); }, pollMs: 1, log: () => {},
    });
    assert.deepEqual(result.done, ["doc:s"]);
    const postBodies = posts(fake).map((r) => r.body);
    assert.equal(postBodies.length, 2);
    assert.equal(postBodies[0].operation_id, postBodies[1].operation_id); // cùng opId
    assert.ok(sleeps.includes(0)); // Retry-After: 0 -> chờ 0ms
  });

  it("503 liên tục -> đúng 6 lần gửi cùng operation_id rồi mục lỗi (tham số mặc định)", async () => {
    const fake = makeFakeHindsight({
      banks: { "tci-clm": {} },
      // Luôn 503 -> mọi POST đều thất bại.
      postQueue: Array.from({ length: 50 }, () => ({ status: 503, body: { detail: "busy" }, headers: { "retry-after": "0" } })),
    });
    const { writer, reader } = setup(fake);
    // maxRunAttempts/maxSendFails đều mặc định: 1 lần gửi + 5 gửi lại = 6 POST.
    const result = await applyPlan({
      transfers: [itemFor("e")], migration: MIGRATION, writer, reader, maxRounds: 200, ...fast,
    });
    assert.equal(posts(fake).length, 6);
    const ids = new Set(posts(fake).map((r) => r.body.operation_id));
    assert.equal(ids.size, 1); // cả 6 lần cùng operation_id
    assert.equal(result.done.length, 0);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].key, "doc:e");
    assert.equal(result.stoppedEarly, false); // chỉ 1 mục lỗi
  });

  it("3 mục lỗi hẳn liên tiếp -> stoppedEarly, dừng gửi mục mới", async () => {
    const fake = makeFakeHindsight({
      banks: { "tci-clm": {} },
      postQueue: Array.from({ length: 200 }, () => ({ status: 503, body: { detail: "busy" }, headers: { "retry-after": "0" } })),
    });
    const { writer, reader } = setup(fake);
    const transfers = ["e1", "e2", "e3", "e4", "e5"].map((id) => itemFor(id));
    const result = await applyPlan({ transfers, migration: MIGRATION, writer, reader, maxRounds: 300, ...fast });
    assert.equal(result.stoppedEarly, true);
    assert.ok(result.errors.length >= 3);
    // Không lặp vô hạn: mỗi mục lỗi nhiều nhất 6 POST.
    assert.ok(posts(fake).length <= transfers.length * 6);
  });

  it("operation failed -> thử attempt kế; lỗi hẳn chỉ tính MỘT lần vào errors", async () => {
    const fake = makeFakeHindsight({ banks: { "tci-clm": { opStatus: "failed" } } });
    const { writer, reader } = setup(fake);
    // opStatus failed: mọi attempt đều failed -> sau 3 operation mới (mặc định)
    // mục lỗi hẳn đúng 1 lần, không phải 3 lần.
    const result = await applyPlan({
      transfers: [itemFor("f")], migration: MIGRATION, writer, reader, maxRounds: 100, ...fast,
    });
    assert.equal(result.done.length, 0);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].key, "doc:f");
    const ids = posts(fake).map((r) => r.body.operation_id);
    assert.equal(ids.length, 3); // 3 operation_id khác nhau (attempt 1,2,3)
    assert.equal(new Set(ids).size, 3);
  });

  it("completed nhưng KHÔNG có document -> gửi lại bằng attempt kế", async () => {
    // noDoc: 1 -> op completed đầu tiên không tạo doc; attempt 2 tạo doc.
    const fake = makeFakeHindsight({ banks: { "tci-clm": { noDoc: 1 } } });
    const { writer, reader } = setup(fake);
    const result = await applyPlan({ transfers: [itemFor("nd")], migration: MIGRATION, writer, reader, maxRounds: 50, ...fast });
    assert.deepEqual(result.done, ["doc:nd"]);
    const ids = posts(fake).map((r) => r.body.operation_id);
    assert.ok(ids.length >= 2);
    assert.notEqual(ids[0], ids[1]); // attempt mới -> operation_id mới
  });

  it("FP-1: mục không chắc chắn và chưa có quyết định -> từ chối, 0 POST", async () => {
    const fake = makeFakeHindsight({ banks: { "tci-clm": {}, "tci-pe": {} } });
    const { writer, reader } = setup(fake);
    const transfers = [
      itemFor("unc", "tci-clm", {}, { confidence: "vua", decision: null }),
      itemFor("unc2", "tci-clm", {}, { confidence: "thap", decision: null }),
      itemFor("dec", "tci-pe", {}, { confidence: "vua", decision: "tci-pe" }), // có quyết định -> được gửi
    ];
    const r = await applyPlan({ transfers, migration: MIGRATION, writer, reader, maxRounds: 50, ...fast });
    assert.equal(posts(fake).length, 1); // chỉ mục có decision
    assert.equal(posts(fake)[0].path.includes("/banks/tci-pe/"), true);
    assert.deepEqual(r.errors.map((e) => e.key).sort(), ["doc:unc", "doc:unc2"]);
    assert.match(r.errors[0].reason, /không chắc chắn/);
    assert.deepEqual(r.done, ["doc:dec"]);
  });

  it("targetIndex: document_id đã có ở đích -> bỏ qua, KHÔNG ghi đè", async () => {
    const fake = makeFakeHindsight({
      banks: {
        "tci-clm": {
          documents: {
            "mem3-doc-dup": {
              id: "mem3-doc-dup", original_text: "bản của đợt khác",
              document_metadata: { migration: "mig-khac" }, tags: [],
              retain_params: {}, created_at: "2024-01-01T00:00:00Z",
            },
          },
        },
      },
    });
    const { writer, reader } = setup(fake);
    const targetIndex = buildTargetIndex({
      "tci-clm": Object.values(fake.state.banks["tci-clm"].documents),
    });
    const t = itemFor("dup");
    const r = await applyPlan({
      transfers: [t], migration: MIGRATION, writer, reader,
      targetIndex, maxRounds: 20, ...fast,
    });
    assert.equal(posts(fake).length, 0);
    assert.deepEqual(r.alreadyDone, ["doc:dup"]);
    // Document cũ giữ nguyên stamp migration khác — rollback đợt này không đụng
    const doc = fake.state.banks["tci-clm"].documents["mem3-doc-dup"];
    assert.equal(doc.original_text, "bản của đợt khác");
    assert.equal(doc.document_metadata.migration, "mig-khac");
  });

  it("targetIndex: document_id trùng ở BANK ĐÍCH KHÁC -> xung đột, báo lỗi", async () => {
    const fake = makeFakeHindsight({ banks: { "tci-clm": {}, "tci-pe": {} } });
    const { writer, reader } = setup(fake);
    // document_id của mục đã tồn tại ở tci-pe, mục muốn ghi sang tci-clm.
    fake.state.banks["tci-pe"].documents["mem3-doc-clash"] = {
      id: "mem3-doc-clash", original_text: "đã có ở tci-pe",
      document_metadata: { migration: "mig-khac" }, tags: [],
      retain_params: {}, created_at: "2024-01-01T00:00:00Z",
    };
    const targetIndex = buildTargetIndex({
      "tci-clm": [],
      "tci-pe": Object.values(fake.state.banks["tci-pe"].documents),
    });
    const t = itemFor("clash", "tci-clm");
    const r = await applyPlan({
      transfers: [t], migration: MIGRATION, writer, reader,
      targetIndex, maxRounds: 20, ...fast,
    });
    assert.equal(posts(fake).length, 0);
    assert.equal(r.errors.length, 1);
    assert.equal(r.errors[0].key, "doc:clash");
    assert.match(r.errors[0].reason, /xung đột/);
    assert.equal(r.stoppedEarly, false); // 1 lỗi chưa đủ dừng
  });

  it("targetIndex: nội dung chuẩn hoá đã có dưới id khác -> bỏ qua", async () => {
    const fake = makeFakeHindsight({ banks: { "tci-clm": {} } });
    const { writer, reader } = setup(fake);
    const t = itemFor("same");
    // Cùng nội dung (khác khoảng trắng) đã có dưới document_id khác.
    fake.state.banks["tci-clm"].documents["mem3-doc-khac"] = {
      id: "mem3-doc-khac", original_text: "  nội dung bịa   same \n",
      document_metadata: { migration: "mig-khac" }, tags: [],
      retain_params: {}, created_at: "2024-01-01T00:00:00Z",
    };
    const targetIndex = buildTargetIndex({
      "tci-clm": Object.values(fake.state.banks["tci-clm"].documents),
    });
    const r = await applyPlan({
      transfers: [t], migration: MIGRATION, writer, reader,
      targetIndex, maxRounds: 20, ...fast,
    });
    assert.equal(posts(fake).length, 0);
    assert.deepEqual(r.alreadyDone, ["doc:same"]);
  });

  it("stoppedEarly: mục 'retry' được tra operation — not_found thì nhả chỗ, vòng lặp thoát sớm", async () => {
    const fake = makeFakeHindsight({
      banks: { "tci-clm": {} },
      // 4 mục cùng 503 mãi -> 3 mục lỗi hẳn -> stoppedEarly; mục còn lại đang retry.
      postQueue: Array.from({ length: 100 }, () => ({ status: 503, body: { detail: "busy" }, headers: { "retry-after": "0" } })),
    });
    const { writer, reader } = setup(fake);
    const transfers = ["r1", "r2", "r3", "r4"].map((id) => itemFor(id));
    let polls = 0;
    const r = await applyPlan({
      transfers, migration: MIGRATION, writer, reader,
      maxRounds: 600, sleepFn: () => { polls++; return Promise.resolve(); }, pollMs: 1, log: () => {},
    });
    assert.equal(r.stoppedEarly, true);
    assert.ok(r.errors.length >= 3);
    // Mục retry có op not_found -> nhả chỗ -> vòng lặp thoát ngay, KHÔNG chạy
    // đủ 600 vòng (~20 phút) như trước.
    assert.ok(polls < 100, `vòng poll quá nhiều: ${polls}`);
    assert.ok(r.stillPending.length >= 1);
  });
});
