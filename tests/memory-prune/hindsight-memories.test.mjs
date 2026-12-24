// Tests cho memory-prune/hindsight-memories.mjs (phần đọc) với server GIẢ.
// Nội dung ký ức là BỊA. Không gọi mạng thật.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createMemoryReader,
  normalizeMemoryRecord,
  memoryFingerprint,
  assertPrunableBank,
  isPrunableBank,
  BankNotAllowedError,
  HindsightError,
  BankNotFoundError,
  LIST_MAX_LIMIT,
} from "../../memory-prune/hindsight-memories.mjs";
import { makeFakeMemoryHindsight } from "./fake-hindsight-memories.mjs";

function mem(id, type, extra = {}) {
  return {
    id,
    type,
    text: `Nội dung giả ${id}`,
    context: `ngữ cảnh giả ${id}`,
    state: "valid",
    mentioned_at: `2026-12-0${(Number(id.replace(/\D/g, "")) % 9) + 1}T00:00:00+00:00`,
    ...extra,
  };
}

function fixtureMemories() {
  const out = [];
  for (let i = 1; i <= 5; i++) out.push(mem(`w${i}`, "world"));
  for (let i = 1; i <= 3; i++) out.push(mem(`e${i}`, "experience"));
  out.push(mem("o1", "observation", { source_memory_ids: ["w1", "w2"] }));
  out.push(mem("o2", "observation", { source_memory_ids: ["w3"] }));
  out.push(mem("wx1", "world", { state: "invalidated", invalidation_reason: "thử" }));
  return out;
}

function setup(faults = {}, memories = fixtureMemories()) {
  const fake = makeFakeMemoryHindsight({ banks: { "tci-pe": { memories } }, faults });
  const reader = createMemoryReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
  return { fake, reader };
}

describe("REQ-1 reader chỉ GET và giới hạn bank", () => {
  it("chỉ phát GET cho toàn bộ luồng đọc", async () => {
    const { fake, reader } = setup();
    await reader.listValidMemories("tci-pe");
    await reader.getMemory("tci-pe", "w1");
    assert.ok(fake.state.requests.length > 0);
    assert.ok(fake.state.requests.every((r) => r.method === "GET"), JSON.stringify(fake.state.requests));
  });

  it("liệt kê theo type và state=valid, limit tối đa 1000", async () => {
    const { fake, reader } = setup();
    await reader.listAllMemories("tci-pe", { type: "world", pageSize: 5000 });
    const lists = fake.state.requests.filter((r) => r.path.includes("/memories/list"));
    assert.ok(lists.length >= 1);
    for (const r of lists) {
      assert.match(r.path, /type=world/);
      assert.match(r.path, /state=valid/);
      assert.match(r.path, new RegExp(`limit=${LIST_MAX_LIMIT}(&|$)`));
    }
  });

  it("phân trang đủ mọi trang khi pageSize nhỏ", async () => {
    const { fake, reader } = setup();
    const items = await reader.listAllMemories("tci-pe", { type: "world", pageSize: 2 });
    assert.deepEqual(items.map((x) => x.id).sort(), ["w1", "w2", "w3", "w4", "w5"]);
    const offsets = fake.state.requests
      .filter((r) => r.path.includes("/memories/list"))
      .map((r) => Number(new URL("http://x" + r.path).searchParams.get("offset")));
    assert.deepEqual(offsets, [0, 2, 4]);
  });

  it("bỏ trùng theo id khi trang lặp lại item", async () => {
    const { reader } = setup({ overlap: true });
    const items = await reader.listAllMemories("tci-pe", { type: "world", pageSize: 2 });
    assert.equal(items.length, 5);
    assert.equal(new Set(items.map((x) => x.id)).size, 5);
  });

  it("lệch total thoáng qua: thử lại và thành công", async () => {
    const { reader } = setup({ totalDrift: { times: 1, delta: 1 } });
    const items = await reader.listAllMemories("tci-pe", { type: "world" });
    assert.equal(items.length, 5);
  });

  it("lệch total vĩnh viễn: báo lỗi sau khi thử lại", async () => {
    const { reader } = setup({ totalExtra: 1 });
    await assert.rejects(
      () => reader.listAllMemories("tci-pe", { type: "world" }),
      (err) => {
        assert.ok(err instanceof HindsightError);
        assert.match(err.message, /khác total/);
        assert.match(err.message, /sau 3 lần thử/);
        return true;
      },
    );
  });

  it("thiếu mảng items: báo lỗi, không trả rỗng", async () => {
    const { reader } = setup({ missingItems: 99 });
    await assert.rejects(
      () => reader.listAllMemories("tci-pe", { type: "world" }),
      (err) => err instanceof HindsightError && /'items'/.test(err.message),
    );
  });

  it("body list không phải JSON: báo lỗi, không trả null", async () => {
    const { reader } = setup({ badJsonList: 99 });
    await assert.rejects(
      () => reader.listAllMemories("tci-pe", { type: "world" }),
      (err) => err instanceof HindsightError && /không phải JSON/.test(err.message),
    );
  });

  it("HTTP 503 khi list: báo lỗi có status", async () => {
    const { reader } = setup({ http503List: 99 });
    await assert.rejects(
      () => reader.listAllMemories("tci-pe", { type: "world" }),
      (err) => err instanceof HindsightError && err.status === 503,
    );
  });

  it("server bỏ qua state: báo lỗi vì có memory không còn hiệu lực", async () => {
    const { reader } = setup({ ignoreState: true });
    await assert.rejects(
      () => reader.listAllMemories("tci-pe", { type: "world" }),
      (err) => err instanceof HindsightError && /state invalidated/.test(err.message),
    );
  });

  it("bank không tồn tại: BankNotFoundError", async () => {
    const { reader } = setup();
    await assert.rejects(
      () => reader.listAllMemories("tci-clm", { type: "world" }),
      (err) => err instanceof BankNotFoundError && err.status === 404,
    );
  });

  it("bank ngoài danh sách bị từ chối trước mọi request", async () => {
    const bad = ["memory", "tci-rattle", "ai-infra", "TCI-PE", "mem5-thu-", "mem5-thu-../x", "tci-pe/../memory", ""];
    for (const bank of bad) {
      const { fake, reader } = setup();
      await assert.rejects(() => reader.listAllMemories(bank, { type: "world" }), BankNotAllowedError);
      await assert.rejects(() => reader.listValidMemories(bank), BankNotAllowedError);
      await assert.rejects(() => reader.getMemory(bank, "w1"), BankNotAllowedError);
      assert.equal(fake.state.requests.length, 0, `có request cho bank ${bank}`);
    }
  });

  it("chấp nhận tci-pe, tci-clm và mem5-thu-<hậu tố>", () => {
    for (const bank of ["tci-pe", "tci-clm", "mem5-thu-a1b2c3", "mem5-thu-x"]) {
      assert.equal(isPrunableBank(bank), true, bank);
      assert.equal(assertPrunableBank(bank), bank);
    }
    for (const bank of ["memory", "tci-rattle", "ai-infra", "mem5-thu-"]) {
      assert.equal(isPrunableBank(bank), false, bank);
    }
  });
});

describe("đọc đầy đủ và GET một mục", () => {
  it("listValidMemories: chỉ lấy valid, đếm theo type, không lẫn invalidated", async () => {
    const { reader } = setup();
    const { items, counts } = await reader.listValidMemories("tci-pe");
    assert.deepEqual(counts, { world: 5, experience: 3, observation: 2 });
    assert.equal(items.length, 10);
    assert.ok(!items.some((x) => x.id === "wx1"));
    assert.ok(items.every((x) => x.state === "valid"));
  });

  it("observation giữ source_memory_ids; fact có mảng rỗng", async () => {
    const { reader } = setup();
    const { items } = await reader.listValidMemories("tci-pe");
    const o1 = items.find((x) => x.id === "o1");
    assert.deepEqual(o1.source_memory_ids, ["w1", "w2"]);
    assert.deepEqual(items.find((x) => x.id === "w1").source_memory_ids, []);
  });

  it("getMemory đọc trường type và chuẩn hoá giống bản list", async () => {
    const { reader } = setup();
    const got = await reader.getMemory("tci-pe", "e2");
    assert.equal(got.type, "experience");
    assert.equal(got.text, "Nội dung giả e2");
    const { items } = await reader.listValidMemories("tci-pe");
    const fromList = items.find((x) => x.id === "e2");
    assert.equal(memoryFingerprint(got), memoryFingerprint(fromList));
  });

  it("getMemory memory không có: HindsightError status 404", async () => {
    const { reader } = setup();
    await assert.rejects(
      () => reader.getMemory("tci-pe", "khong-co"),
      (err) => err instanceof HindsightError && err.status === 404,
    );
  });

  it("getMemory body không phải JSON: báo lỗi", async () => {
    const { reader } = setup({ badJsonGet: true });
    await assert.rejects(
      () => reader.getMemory("tci-pe", "w1"),
      (err) => err instanceof HindsightError && /không phải JSON/.test(err.message),
    );
  });
});

describe("chuẩn hoá và dấu vân tay", () => {
  it("normalizeMemoryRecord: fact_type (list) và type (GET) cho cùng kết quả", () => {
    const a = normalizeMemoryRecord({ id: "x", fact_type: "world", text: "t", context: "c" }, { source: "list" });
    const b = normalizeMemoryRecord({ id: "x", type: "world", text: "t", context: "c" }, { source: "get" });
    assert.deepEqual(a, b);
  });

  it("normalizeMemoryRecord: từ chối id thiếu, type lạ, hai trường mâu thuẫn", () => {
    assert.throws(() => normalizeMemoryRecord({ fact_type: "world" }), HindsightError);
    assert.throws(() => normalizeMemoryRecord({ id: "x", fact_type: "lạ" }), HindsightError);
    assert.throws(() => normalizeMemoryRecord({ id: "x" }), HindsightError);
    assert.throws(() => normalizeMemoryRecord({ id: "x", fact_type: "world", type: "experience" }), HindsightError);
    assert.throws(() => normalizeMemoryRecord(null), HindsightError);
  });

  it("source_memory_ids thiếu thì là null (không rõ nguồn), không thành []", () => {
    const r = normalizeMemoryRecord({ id: "x", type: "observation" });
    assert.equal(r.source_memory_ids, null);
  });

  it("fingerprint: ổn định, đổi khi text/context/type đổi", () => {
    const base = { text: "Nội dung giả", context: "ngữ cảnh", type: "world" };
    const h = memoryFingerprint(base);
    assert.equal(h, memoryFingerprint({ ...base }));
    assert.match(h, /^[0-9a-f]{64}$/);
    assert.notEqual(h, memoryFingerprint({ ...base, text: "Nội dung khác" }));
    assert.notEqual(h, memoryFingerprint({ ...base, context: "khác" }));
    assert.notEqual(h, memoryFingerprint({ ...base, type: "experience" }));
  });

  it("fingerprint: không phụ thuộc id, tags, state, thời gian; null tương đương chuỗi rỗng", () => {
    const h = memoryFingerprint({ text: "a", context: null, type: "world" });
    assert.equal(h, memoryFingerprint({ text: "a", context: "", type: "world" }));
    const r1 = normalizeMemoryRecord({ id: "p", type: "world", text: "a", tags: ["x"], state: "valid", mentioned_at: "2026-01-01" });
    const r2 = normalizeMemoryRecord({ id: "q", type: "world", text: "a", tags: [], state: "invalidated", mentioned_at: "2026-02-02" });
    assert.equal(memoryFingerprint(r1), memoryFingerprint(r2));
  });

  it("fingerprint: NFC và NFD của cùng chữ tiếng Việt cho cùng dấu vân tay", () => {
    const nfc = "Quyết định";
    const nfd = nfc.normalize("NFD");
    assert.notEqual(nfc, nfd);
    assert.equal(
      memoryFingerprint({ text: nfc, context: null, type: "world" }),
      memoryFingerprint({ text: nfd, context: null, type: "world" }),
    );
  });
});
