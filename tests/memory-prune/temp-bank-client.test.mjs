// Kiểm thử đơn vị cho chốt assertTempBank của client kiểm chứng trực tiếp. Không gọi mạng thật.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assertTempBank, createTempBankClient, TempBankRefusedError, newTempBankName } from "./temp-bank-client.mjs";

const BAD = ["tci-pe", "tci-clm", "memory", "tci-rattle", "ai-infra", "mem5-thu", "mem5-thu-", "", "mem5-thu-ABCDEF123456", "mem5-thu-0123", "mem5-thu-0123456789ab/../tci-pe", " mem5-thu-0123456789ab"];

function stubFetch() {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init?.method, body: init?.body });
    return { ok: true, status: 200, text: async () => JSON.stringify({ items: [], total: 0, results: [], banks: [] }) };
  };
  return { calls, fetchImpl };
}

describe("assertTempBank", () => {
  it("nhận đúng mem5-thu-<12 hex>", () => {
    assert.equal(assertTempBank("mem5-thu-0123456789ab"), "mem5-thu-0123456789ab");
  });

  for (const bad of BAD) {
    it(`từ chối ${JSON.stringify(bad)}`, () => {
      assert.throws(() => assertTempBank(bad), TempBankRefusedError);
    });
  }

  it("từ chối giá trị không phải chuỗi", () => {
    for (const v of [null, undefined, 42, {}, ["mem5-thu-0123456789ab"]]) {
      assert.throws(() => assertTempBank(v), TempBankRefusedError);
    }
  });

  it("newTempBankName sinh tên qua randomBytes và luôn qua chốt", () => {
    const name = newTempBankName((n) => Buffer.alloc(n, 0xab));
    assert.equal(name, "mem5-thu-abababababab");
    assert.equal(assertTempBank(name), name);
  });
});

describe("mọi phương thức có bank đều gọi chốt trước khi có request", () => {
  it("không phát request nào cho bank bị từ chối", async () => {
    for (const bank of BAD) {
      const { calls, fetchImpl } = stubFetch();
      const c = createTempBankClient({ baseUrl: "http://fake.local", fetchImpl });
      const actions = [
        () => c.createBank(bank),
        () => c.retain(bank, [{ content: "x" }]),
        () => c.consolidate(bank),
        () => c.listMemories(bank, "observation"),
        () => c.recall(bank, "q"),
        () => c.deleteTempBank(bank),
        () => c.getMemory(bank, "mem-id"),
      ];
      for (const act of actions) {
        await assert.rejects(act, TempBankRefusedError);
      }
      assert.equal(calls.length, 0, `có request cho ${JSON.stringify(bank)}`);
    }
  });

  it("bank hợp lệ: chỉ GET/PUT/POST/DELETE đúng đường dẫn, không PATCH", async () => {
    const bank = "mem5-thu-0123456789ab";
    const { calls, fetchImpl } = stubFetch();
    const c = createTempBankClient({ baseUrl: "http://fake.local/", fetchImpl });
    await c.createBank(bank);
    await c.retain(bank, [{ content: "Nội dung bịa", document_id: "d1" }]);
    await c.consolidate(bank);
    await c.recall(bank, "bịa");
    await c.deleteTempBank(bank);
    const methods = new Set(calls.map((x) => x.method));
    assert.deepEqual([...methods].sort(), ["DELETE", "POST", "PUT"]);
    assert.ok(calls.every((x) => x.url.includes(`/v1/default/banks/${bank}`)), JSON.stringify(calls));
    const retainBody = JSON.parse(calls.find((x) => x.url.endsWith("/memories")).body);
    assert.deepEqual(Object.keys(retainBody).sort(), ["async", "items"]);
    assert.equal(retainBody.async, false);
  });

  it("listMemories gửi type và state=valid", async () => {
    const { calls, fetchImpl } = stubFetch();
    const c = createTempBankClient({ baseUrl: "http://fake.local", fetchImpl });
    await c.listMemories("mem5-thu-0123456789ab", "observation");
    assert.match(calls[0].url, /type=observation/);
    assert.match(calls[0].url, /state=valid/);
  });
});
