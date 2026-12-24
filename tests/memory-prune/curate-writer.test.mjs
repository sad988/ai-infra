// Tests cho writer PATCH (memory-prune/hindsight-memories.mjs#createMemoryWriter) với server GIẢ.
// Chốt bank, chốt body (chỉ state và reason), lỗi server, cascade observation.
// Nội dung ký ức là BỊA. Không gọi mạng thật.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createMemoryWriter,
  createMemoryReader,
  buildCurationBody,
  BankNotAllowedError,
  CurationRequestError,
  HindsightError,
  BankNotFoundError,
} from "../../memory-prune/hindsight-memories.mjs";
import { makeFakeMemoryHindsight } from "./fake-hindsight-memories.mjs";

function mem(id, type, extra = {}) {
  return { id, type, text: `Nội dung giả ${id}`, context: `ngữ cảnh ${id}`, state: "valid", ...extra };
}

function fixture() {
  return [
    mem("w1", "world"),
    mem("w2", "world"),
    mem("w3", "world"),
    mem("e1", "experience"),
    mem("o1", "observation", { source_memory_ids: ["w1", "w2"] }),
    mem("o2", "observation", { source_memory_ids: ["w3"] }),
  ];
}

function setup(opts = {}, memories = fixture()) {
  const fake = makeFakeMemoryHindsight({ banks: { "tci-pe": { memories }, "tci-clm": { memories: [] } }, ...opts });
  const writer = createMemoryWriter({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
  const reader = createMemoryReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
  return { fake, writer, reader };
}

const find = (fake, bank, id) => fake.state.banks[bank].memories.find((m) => m.id === id);

describe("REQ-1 writer: chốt bank trước mọi request", () => {
  it("bank ngoài tập bị từ chối, 0 request", async () => {
    const bad = ["memory", "tci-rattle", "ai-infra", "TCI-PE", "mem5-thu-", "mem5-thu-../x", "tci-pe/../memory", "", "tmp-mem3-x"];
    for (const bank of bad) {
      const { fake, writer } = setup();
      await assert.rejects(
        () => writer.curateMemory(bank, "w1", { state: "invalidated", reason: "mem5:test" }),
        BankNotAllowedError,
        `bank ${bank}`,
      );
      assert.equal(fake.state.requests.length, 0, `có request cho bank ${JSON.stringify(bank)}`);
    }
  });

  it("bank được phép (tci-pe, tci-clm, mem5-thu-<hậu tố>) đi tới server", async () => {
    const { fake, writer } = setup({}, fixture());
    fake.state.banks["mem5-thu-a1b2"] = { memories: [mem("x1", "world")] };
    await writer.curateMemory("tci-pe", "w1", { state: "invalidated", reason: "mem5:t" });
    await writer.curateMemory("mem5-thu-a1b2", "x1", { state: "invalidated", reason: "mem5:t" });
    assert.equal(fake.state.requests.filter((r) => r.method === "PATCH").length, 2);
  });

  it("memory_id không an toàn bị từ chối trước mọi request", async () => {
    for (const id of ["", "  ", ".", "..", null, undefined, 42]) {
      const { fake, writer } = setup();
      await assert.rejects(
        () => writer.curateMemory("tci-pe", id, { state: "invalidated", reason: "mem5:t" }),
        CurationRequestError,
        `id ${JSON.stringify(id)}`,
      );
      assert.equal(fake.state.requests.length, 0);
    }
  });
});

describe("REQ-1 writer: chốt body (đúng state và reason)", () => {
  it("body PATCH chỉ có đúng hai khoá state và reason, không có text", async () => {
    const seen = [];
    const { fake } = setup();
    const spy = async (url, init) => {
      seen.push(JSON.parse(init.body));
      return fake.fetchImpl(url, init);
    };
    const w = createMemoryWriter({ baseUrl: "http://fake.local", fetchImpl: spy });
    await w.curateMemory("tci-pe", "w1", { state: "invalidated", reason: "mem5:abc" });
    await w.curateMemory("tci-pe", "w2", { state: "valid", reason: "mem5:abc:khoi-phuc" });
    assert.equal(seen.length, 2);
    for (const body of seen) assert.deepEqual(Object.keys(body).sort(), ["reason", "state"]);
    assert.ok(fake.state.requests.filter((r) => r.method === "PATCH").every((r) => Object.keys(r.body).sort().join() === "reason,state"));
  });

  it("buildCurationBody từ chối state lạ, reason rỗng/không phải chuỗi, và khoá thừa không lọt qua", () => {
    assert.throws(() => buildCurationBody({ state: "deleted", reason: "x" }), CurationRequestError);
    assert.throws(() => buildCurationBody({ state: "invalidated", reason: "" }), CurationRequestError);
    assert.throws(() => buildCurationBody({ state: "invalidated", reason: "   " }), CurationRequestError);
    assert.throws(() => buildCurationBody({ state: "invalidated", reason: 5 }), CurationRequestError);
    assert.throws(() => buildCurationBody({ state: undefined, reason: "x" }), CurationRequestError);
    assert.deepEqual(buildCurationBody({ state: "valid", reason: "r", text: "bị bỏ" }), { state: "valid", reason: "r" });
  });

  it("writer không gửi PATCH cho state ngoài invalidated/valid, 0 request", async () => {
    const { fake, writer } = setup();
    await assert.rejects(() => writer.curateMemory("tci-pe", "w1", { state: "invalidated", reason: "" }), CurationRequestError);
    assert.equal(fake.state.requests.length, 0);
  });

  it("writer chỉ lộ đúng một hàm ghi (curateMemory), không có DELETE/POST/PUT", async () => {
    const { writer } = setup();
    assert.deepEqual(Object.keys(writer).sort(), ["curateMemory"]);
  });
});

describe("tắt và khôi phục fact, cascade observation", () => {
  it("tắt fact: state, invalidation_reason, invalidated_at được ghi; trả bản ghi đúng", async () => {
    const { fake, writer } = setup();
    const rec = await writer.curateMemory("tci-pe", "e1", { state: "invalidated", reason: "mem5:r1" });
    assert.equal(rec.state, "invalidated");
    assert.equal(find(fake, "tci-pe", "e1").invalidation_reason, "mem5:r1");
    assert.ok(find(fake, "tci-pe", "e1").invalidated_at);
  });

  it("khôi phục fact: về valid, xoá lý do và thời điểm tắt", async () => {
    const { fake, writer } = setup();
    await writer.curateMemory("tci-pe", "e1", { state: "invalidated", reason: "mem5:r1" });
    const rec = await writer.curateMemory("tci-pe", "e1", { state: "valid", reason: "mem5:r1:khoi-phuc" });
    assert.equal(rec.state, "valid");
    assert.equal(find(fake, "tci-pe", "e1").invalidation_reason, null);
    assert.equal(find(fake, "tci-pe", "e1").invalidated_at, null);
  });

  it("PATCH observation bị server từ chối (422), không đổi gì", async () => {
    const { fake, writer } = setup();
    await assert.rejects(
      () => writer.curateMemory("tci-pe", "o1", { state: "invalidated", reason: "mem5:t" }),
      (err) => err instanceof HindsightError && err.status === 422,
    );
    assert.equal(find(fake, "tci-pe", "o1").state, "valid");
  });

  it("derived=cut: tắt w1 chỉ bỏ w1 khỏi o1 (còn w2, vẫn valid); tắt w3 làm o2 hết nguồn và bị tắt", async () => {
    const { fake, writer } = setup({ derived: "cut" });
    await writer.curateMemory("tci-pe", "w1", { state: "invalidated", reason: "mem5:t" });
    assert.deepEqual(find(fake, "tci-pe", "o1").source_memory_ids, ["w2"]);
    assert.equal(find(fake, "tci-pe", "o1").state, "valid");
    await writer.curateMemory("tci-pe", "w3", { state: "invalidated", reason: "mem5:t" });
    assert.equal(find(fake, "tci-pe", "o2").state, "invalidated");
    assert.equal(find(fake, "tci-pe", "o2").invalidation_reason, "cascade:w3");
  });

  it("derived=regenerate: tắt w1 tắt o1 và sinh o1~r<n> valid với nguồn còn lại", async () => {
    const { fake, writer } = setup({ derived: "regenerate", regenerateText: () => "Ngày 01/02/2026, quan sát giả mới." });
    await writer.curateMemory("tci-pe", "w1", { state: "invalidated", reason: "mem5:t" });
    assert.equal(find(fake, "tci-pe", "o1").state, "invalidated");
    const regen = fake.state.banks["tci-pe"].memories.find((m) => m.id.startsWith("o1~r"));
    assert.ok(regen, "phải sinh observation mới");
    assert.equal(regen.state, "valid");
    assert.equal(regen.type, "observation");
    assert.deepEqual(regen.source_memory_ids, ["w2"]);
    assert.equal(regen.text, "Ngày 01/02/2026, quan sát giả mới.");
  });

  it("khôi phục fact không tự khôi phục observation đã bị cắt", async () => {
    const { fake, writer } = setup({ derived: "cut" });
    await writer.curateMemory("tci-pe", "w3", { state: "invalidated", reason: "mem5:t" });
    await writer.curateMemory("tci-pe", "w3", { state: "valid", reason: "mem5:t:khoi-phuc" });
    assert.equal(find(fake, "tci-pe", "o2").state, "invalidated");
  });
});

describe("lỗi mạng và server: không đoán kết quả", () => {
  it("throw trước khi xử lý: HindsightError, dữ liệu không đổi", async () => {
    const { fake, writer } = setup();
    fake.queueFault({ id: "e1", kind: "throw" });
    await assert.rejects(() => writer.curateMemory("tci-pe", "e1", { state: "invalidated", reason: "mem5:t" }), (err) => err instanceof HindsightError && /lỗi mạng/.test(err.message));
    assert.equal(find(fake, "tci-pe", "e1").state, "valid");
  });

  it("5xx trước khi xử lý: HindsightError có status, dữ liệu không đổi", async () => {
    const { fake, writer } = setup();
    fake.queueFault({ kind: "5xx", status: 503 });
    await assert.rejects(() => writer.curateMemory("tci-pe", "e1", { state: "invalidated", reason: "mem5:t" }), (err) => err instanceof HindsightError && err.status === 503);
    assert.equal(find(fake, "tci-pe", "e1").state, "valid");
    assert.equal(fake.pendingFaults(), 0);
  });

  it("thành công nhưng mất phản hồi: dữ liệu ĐÃ đổi, writer báo lỗi mạng", async () => {
    const { fake, writer } = setup();
    fake.queueFault({ id: "e1", kind: "lost" });
    await assert.rejects(() => writer.curateMemory("tci-pe", "e1", { state: "invalidated", reason: "mem5:t" }), HindsightError);
    assert.equal(find(fake, "tci-pe", "e1").state, "invalidated");
  });

  it("hàng đợi lỗi khớp đúng id, không lấy nhầm PATCH khác", async () => {
    const { fake, writer } = setup();
    fake.queueFault({ id: "w2", kind: "5xx" });
    await writer.curateMemory("tci-pe", "e1", { state: "invalidated", reason: "mem5:t" });
    assert.equal(find(fake, "tci-pe", "e1").state, "invalidated");
    assert.equal(fake.pendingFaults(), 1);
  });

  it("bank không tồn tại trên server: BankNotFoundError", async () => {
    const { writer } = setup();
    await assert.rejects(() => writer.curateMemory("mem5-thu-khongco", "w1", { state: "invalidated", reason: "mem5:t" }), BankNotFoundError);
  });

  it("memory không tồn tại: HindsightError 404", async () => {
    const { writer } = setup();
    await assert.rejects(() => writer.curateMemory("tci-pe", "khong-co", { state: "invalidated", reason: "mem5:t" }), (err) => err instanceof HindsightError && err.status === 404);
  });

  it("server chỉ đọc (writable:false) trả 405: báo lỗi, không đổi", async () => {
    const { fake, writer } = setup({ writable: false });
    await assert.rejects(() => writer.curateMemory("tci-pe", "e1", { state: "invalidated", reason: "mem5:t" }), (err) => err instanceof HindsightError && err.status === 405);
    assert.equal(find(fake, "tci-pe", "e1").state, "valid");
  });

  it("response có id khác hoặc state khác yêu cầu: báo lỗi, không tin", async () => {
    const wrongId = createMemoryWriter({
      baseUrl: "http://fake.local",
      fetchImpl: async () => new Response(JSON.stringify({ id: "e9", type: "experience", state: "invalidated" }), { status: 200 }),
    });
    await assert.rejects(() => wrongId.curateMemory("tci-pe", "e1", { state: "invalidated", reason: "mem5:t" }), (err) => err instanceof HindsightError && /trả id e9/.test(err.message));
    const wrongState = createMemoryWriter({
      baseUrl: "http://fake.local",
      fetchImpl: async () => new Response(JSON.stringify({ id: "e1", type: "experience", state: "valid" }), { status: 200 }),
    });
    await assert.rejects(() => wrongState.curateMemory("tci-pe", "e1", { state: "invalidated", reason: "mem5:t" }), (err) => err instanceof HindsightError && /state sau khi ghi/.test(err.message));
  });
});

describe("hook đổi dữ liệu giữa các request", () => {
  it("hook được gọi trước mỗi request và có thể đổi dữ liệu", async () => {
    const calls = [];
    const { fake, writer } = setup({
      hook: (info, st) => {
        calls.push(info.method);
        if (info.method === "PATCH" && info.id === "w2") {
          st.banks["tci-pe"].memories.find((m) => m.id === "e1").text = "Nội dung đã đổi";
        }
      },
    });
    await writer.curateMemory("tci-pe", "w1", { state: "invalidated", reason: "mem5:t" });
    await writer.curateMemory("tci-pe", "w2", { state: "invalidated", reason: "mem5:t" });
    assert.deepEqual(calls, ["PATCH", "PATCH"]);
    assert.equal(find(fake, "tci-pe", "e1").text, "Nội dung đã đổi");
  });

  it("reader vẫn đọc được mục vừa bị tắt với state=invalidated", async () => {
    const { writer, reader } = setup();
    await writer.curateMemory("tci-pe", "e1", { state: "invalidated", reason: "mem5:t" });
    const got = await reader.getMemory("tci-pe", "e1");
    assert.equal(got.state, "invalidated");
    assert.equal(got.invalidation_reason, "mem5:t");
  });
});
