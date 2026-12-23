// Tests cho memory-migrate/hindsight-writer.mjs — fetch giả, không mạng thật.
// Phủ: chốt bank đích/nguồn trên MỌI đường ghi, URL+method+body từng đường,
// và ánh xạ lỗi HTTP (404 bank, 503 retry-after, JSON hỏng, lỗi mạng).
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  createWriter,
  assertWritableBank,
  isWritableBank,
  WritableBankError,
  UnsafeDocumentIdError,
  HindsightError,
  BankNotFoundError,
  WRITABLE_BANKS,
  TEMP_BANK_PREFIX,
  SOURCE_BANK,
} from "../../memory-migrate/hindsight-writer.mjs";

function mockFetch(handler = () => jsonRes({ ok: true })) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url, init });
    return handler(url, init);
  };
  return { fetchImpl, calls };
}

function jsonRes(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

const ITEM = { document_id: "mem3-doc-x", content: "nội dung bịa", tags: ["bia"] };

describe("assertWritableBank / isWritableBank", () => {
  it("chấp nhận đúng 3 bank đích và bank tạm tmp-mem3-*", () => {
    for (const b of WRITABLE_BANKS) {
      assert.equal(assertWritableBank(b), b);
      assert.equal(isWritableBank(b), true);
    }
    assert.equal(assertWritableBank("tmp-mem3-abc"), "tmp-mem3-abc");
    assert.equal(TEMP_BANK_PREFIX, "tmp-mem3-");
  });

  it("từ chối bank nguồn, bank lạ và chuỗi rỗng", () => {
    for (const bad of [SOURCE_BANK, "foo", "", "tmp-other-x", "TMP-MEM3-X"]) {
      assert.equal(isWritableBank(bad), false);
      assert.throws(() => assertWritableBank(bad), WritableBankError);
    }
  });

  it("từ chối bank nguồn kể cả khi nó là bank đích hợp lệ", () => {
    assert.throws(() => assertWritableBank("tci-clm", "tci-clm"), WritableBankError);
    assert.throws(() => assertWritableBank("tmp-mem3-a", "tmp-mem3-a"), WritableBankError);
    // bank đích khác sourceBank vẫn được
    assert.equal(assertWritableBank("tci-pe", "tci-clm"), "tci-pe");
  });
});

describe("chốt chặn: không request nào rời đi tới bank bị cấm", () => {
  const attempts = [
    ["retain", (w, b) => w.retain(b, [ITEM], { operationId: "op-1" })],
    ["createBank", (w, b) => w.createBank(b, {})],
    ["getOperation", (w, b) => w.getOperation(b, "op-1")],
    ["deleteDocument", (w, b) => w.deleteDocument(b, "mem3-doc-1")],
  ];

  for (const [name, call] of attempts) {
    it(`${name}: memory và bank lạ bị chặn trước mạng`, async () => {
      const { fetchImpl, calls } = mockFetch();
      const w = createWriter({ baseUrl: "http://fake.local", fetchImpl });
      for (const bad of ["memory", "khong-co-that"]) {
        await assert.rejects(() => call(w, bad), WritableBankError);
      }
      assert.equal(calls.length, 0);
    });
  }

  it("sourceBank là bank đích: mọi đường ghi/đọc của writer đều bị chặn", async () => {
    const { fetchImpl, calls } = mockFetch();
    const w = createWriter({ baseUrl: "http://fake.local", fetchImpl, sourceBank: "tci-clm" });
    for (const [, call] of attempts) {
      await assert.rejects(() => call(w, "tci-clm"), WritableBankError);
    }
    assert.equal(calls.length, 0);
    // bank đích khác vẫn hoạt động bình thường
    const res = await w.getOperation("tci-pe", "op-9");
    assert.deepEqual(res, { ok: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].init.method, "GET");
  });
});

describe("từng đường ghi gọi đúng HTTP", () => {
  it("retain -> POST /v1/default/banks/{bank}/memories, body async+operation_id", async () => {
    const { fetchImpl, calls } = mockFetch(() => jsonRes({ success: true, operation_id: "op-1" }));
    const w = createWriter({ baseUrl: "http://fake.local/", fetchImpl });
    const out = await w.retain("tci-clm", [ITEM], { operationId: "op-1" });
    assert.deepEqual(out, { success: true, operation_id: "op-1" });
    assert.equal(calls.length, 1);
    const { url, init } = calls[0];
    assert.equal(url, "http://fake.local/v1/default/banks/tci-clm/memories");
    assert.equal(init.method, "POST");
    assert.equal(init.headers["content-type"], "application/json");
    const body = JSON.parse(init.body);
    assert.deepEqual(body.items, [ITEM]);
    assert.equal(body.async, true);
    assert.equal(body.operation_id, "op-1");
  });

  it("retain không operationId -> body không có operation_id", async () => {
    const { fetchImpl, calls } = mockFetch(() => jsonRes({ success: true }));
    const w = createWriter({ baseUrl: "http://fake.local", fetchImpl });
    await w.retain("tmp-mem3-test", [ITEM]);
    const body = JSON.parse(calls[0].init.body);
    assert.equal("operation_id" in body, false);
    assert.match(calls[0].url, /\/banks\/tmp-mem3-test\/memories$/);
  });

  it("createBank -> PUT /v1/default/banks/{bank}", async () => {
    const { fetchImpl, calls } = mockFetch(() => jsonRes({ bank_id: "ade" }));
    const w = createWriter({ baseUrl: "http://fake.local", fetchImpl });
    await w.createBank("ade", { embed: true });
    assert.equal(calls[0].init.method, "PUT");
    assert.equal(calls[0].url, "http://fake.local/v1/default/banks/ade");
    assert.deepEqual(JSON.parse(calls[0].init.body), { embed: true });
  });

  it("getOperation -> GET /v1/default/banks/{bank}/operations/{id}", async () => {
    const { fetchImpl, calls } = mockFetch(() => jsonRes({ status: "not_found" }));
    const w = createWriter({ baseUrl: "http://fake.local", fetchImpl });
    const op = await w.getOperation("tci-pe", "op 1");
    assert.deepEqual(op, { status: "not_found" });
    assert.equal(calls[0].init.method, "GET");
    assert.equal(calls[0].url, "http://fake.local/v1/default/banks/tci-pe/operations/op%201");
  });

  it("deleteDocument -> DELETE /v1/default/banks/{bank}/documents/{id}", async () => {
    const { fetchImpl, calls } = mockFetch(() => jsonRes({ success: true }));
    const w = createWriter({ baseUrl: "http://fake.local", fetchImpl });
    await w.deleteDocument("tmp-mem3-x", "mem3-doc-1");
    assert.equal(calls[0].init.method, "DELETE");
    assert.equal(calls[0].url, "http://fake.local/v1/default/banks/tmp-mem3-x/documents/mem3-doc-1");
    assert.equal(calls[0].init.body, undefined);
  });
});

describe("ánh xạ lỗi HTTP", () => {
  it("404 'Bank not found' -> BankNotFoundError status 404", async () => {
    const { fetchImpl } = mockFetch(() => jsonRes({ detail: "Bank 'tci-pe' not found" }, 404));
    const w = createWriter({ baseUrl: "http://fake.local", fetchImpl });
    await assert.rejects(() => w.retain("tci-pe", [ITEM]), (err) => {
      assert.ok(err instanceof BankNotFoundError);
      assert.equal(err.status, 404);
      return true;
    });
  });

  it("503 -> HindsightError status 503, giữ retry-after", async () => {
    const { fetchImpl } = mockFetch(() => jsonRes({ detail: "busy" }, 503, { "retry-after": "2" }));
    const w = createWriter({ baseUrl: "http://fake.local", fetchImpl });
    await assert.rejects(() => w.retain("tci-clm", [ITEM]), (err) => {
      assert.ok(err instanceof HindsightError);
      assert.equal(err.status, 503);
      assert.equal(err.retryAfter, "2");
      return true;
    });
  });

  it("200 với body không phải JSON -> HindsightError (không coi là thành công)", async () => {
    const { fetchImpl } = mockFetch(() => new Response("<html>nope</html>", { status: 200 }));
    const w = createWriter({ baseUrl: "http://fake.local", fetchImpl });
    await assert.rejects(() => w.getOperation("ade", "op-1"), HindsightError);
    await assert.rejects(() => w.retain("ade", [ITEM]), HindsightError);
  });

  it("res.text() ném (mất phản hồi giữa chừng) -> HindsightError, không TypeError thô", async () => {
    const boom = new Error("terminated");
    const fetchImpl = async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => { throw boom; },
    });
    const w = createWriter({ baseUrl: "http://fake.local", fetchImpl });
    await assert.rejects(() => w.retain("tci-clm", [ITEM], { operationId: "op-x" }), (err) => {
      assert.ok(err instanceof HindsightError);
      assert.equal(err.cause, boom);
      return true;
    });
  });

  it("deleteDocument chỉ nhận id mem3-*: chặn '.', '..', rỗng, 'undefined', id thường", async () => {
    const { fetchImpl, calls } = mockFetch();
    const w = createWriter({ baseUrl: "http://fake.local", fetchImpl });
    for (const bad of ["", ".", "..", "undefined", "doc-1", "mem3", "xmem3-a"]) {
      await assert.rejects(() => w.deleteDocument("tci-clm", bad), UnsafeDocumentIdError);
    }
    assert.equal(calls.length, 0);
    // id hợp lệ vẫn đi qua
    await w.deleteDocument("tci-clm", "mem3-doc-a");
    assert.equal(calls.length, 1);
  });

  it("getOperation từ chối id rỗng, '.' và '..' trước khi gọi mạng", async () => {
    const { fetchImpl, calls } = mockFetch();
    const w = createWriter({ baseUrl: "http://fake.local", fetchImpl });
    for (const bad of ["", "  ", ".", ".."]) {
      await assert.rejects(() => w.getOperation("tci-clm", bad), UnsafeDocumentIdError);
    }
    assert.equal(calls.length, 0);
    await w.getOperation("tci-clm", "op-1");
    assert.equal(calls.length, 1);
  });

  it("lỗi mạng -> HindsightError có cause", async () => {
    const cause = new Error("ECONNREFUSED");
    const { fetchImpl } = mockFetch(() => { throw cause; });
    const w = createWriter({ baseUrl: "http://fake.local", fetchImpl });
    await assert.rejects(() => w.createBank("ade", {}), (err) => {
      assert.ok(err instanceof HindsightError);
      assert.equal(err.cause, cause);
      return true;
    });
  });

  it("createWriter từ chối fetchImpl không phải hàm", () => {
    assert.throws(() => createWriter({ fetchImpl: null }), /fetchImpl/);
  });
});
