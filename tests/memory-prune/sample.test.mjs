// Tests cho memory-prune/sample.mjs (REQ-9): lặp lại theo seed, không lặp mục, chỉ valid,
// --assume-applied loại đúng mục, file không có nhãn, CLI chỉ GET. Nội dung BỊA.
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  parseSeed,
  mulberry32,
  drawSample,
  removedKeysFromPlan,
  renderSampleText,
  runSample,
  SampleError,
  SAMPLE_SCHEMA,
} from "../../memory-prune/sample.mjs";
import { buildPlan, keyOf } from "../../memory-prune/plan.mjs";
import { normalizeMemoryRecord, createMemoryReader } from "../../memory-prune/hindsight-memories.mjs";
import { RULESET_VERSION, RULESET_HASH } from "../../memory-prune/classify.mjs";
import { main } from "../../memory-prune.mjs";
import { makeFakeMemoryHindsight } from "./fake-hindsight-memories.mjs";

const TAM = "Ngày 02/02/2026, mục giả đang chờ xác nhận.";
const BEN = "Quy ước giả: không được đổi tên trường mẫu.";
const BEN_OBS = "Cột mẫu giả có kiểu chuỗi cố định.";

// Quần thể bịa: n mục trên mỗi bank, một ít mục invalidated để kiểm tra "chỉ valid".
function makeMemories(prefix, n) {
  const out = [];
  for (let i = 0; i < n; i++) {
    const type = i % 4 === 3 ? "observation" : i % 2 ? "world" : "experience";
    const text = i % 3 === 0 ? TAM : i % 3 === 1 ? BEN : BEN_OBS;
    out.push({ id: `${prefix}-${String(i).padStart(4, "0")}`, type, text, state: "valid" });
  }
  out.push({ id: `${prefix}-invalid-1`, type: "world", text: TAM, state: "invalidated" });
  out.push({ id: `${prefix}-invalid-2`, type: "experience", text: BEN, state: "invalidated" });
  return out;
}

function pool(n = 60) {
  const items = [];
  for (const bank of ["tci-pe", "tci-clm"]) {
    for (const m of makeMemories(bank, n)) {
      if (m.state !== "valid") continue;
      items.push({ bank, id: m.id, type: m.type, text: m.text });
    }
  }
  return items;
}

describe("PRNG và seed (REQ-9)", () => {
  it("parseSeed nhận số nguyên không âm tới 2^32−1, từ chối phần còn lại", () => {
    assert.equal(parseSeed("0"), 0);
    assert.equal(parseSeed("4294967295"), 4294967295);
    for (const bad of ["-1", "1.5", "abc", "", "4294967296", undefined]) {
      assert.throws(() => parseSeed(bad), SampleError, String(bad));
    }
  });

  it("mulberry32 cùng seed cho cùng dãy; seed khác cho dãy khác; giá trị trong [0,1)", () => {
    const a = mulberry32(42);
    const b = mulberry32(42);
    const c = mulberry32(43);
    const va = Array.from({ length: 50 }, () => a());
    const vb = Array.from({ length: 50 }, () => b());
    const vc = Array.from({ length: 50 }, () => c());
    assert.deepEqual(va, vb);
    assert.notDeepEqual(va, vc);
    assert.ok(va.every((x) => x >= 0 && x < 1));
  });
});

describe("drawSample: lặp lại và không lặp", () => {
  it("cùng seed, cùng quần thể -> cùng mẫu, đúng thứ tự", () => {
    const p = pool(60);
    const s1 = drawSample(p, { seed: 7, size: 30 });
    const s2 = drawSample(p, { seed: 7, size: 30 });
    assert.deepEqual(s1.map((m) => keyOf(m.bank, m.id)), s2.map((m) => keyOf(m.bank, m.id)));
  });

  it("không phụ thuộc thứ tự đầu vào: đảo ngược quần thể vẫn cho cùng mẫu", () => {
    const p = pool(60);
    const s1 = drawSample(p, { seed: 11, size: 40 });
    const s2 = drawSample([...p].reverse(), { seed: 11, size: 40 });
    assert.deepEqual(s1.map((m) => keyOf(m.bank, m.id)), s2.map((m) => keyOf(m.bank, m.id)));
  });

  it("khác seed cho mẫu khác (seed 1 và 2 trên 200 mục)", () => {
    const p = pool(100);
    const k1 = drawSample(p, { seed: 1, size: 100 }).map((m) => keyOf(m.bank, m.id));
    const k2 = drawSample(p, { seed: 2, size: 100 }).map((m) => keyOf(m.bank, m.id));
    assert.notDeepEqual(k1, k2);
  });

  it("không lặp mục và đúng cỡ", () => {
    const p = pool(60);
    for (const seed of [0, 1, 99, 4294967295]) {
      const s = drawSample(p, { seed, size: 100 });
      assert.equal(s.length, 100);
      assert.equal(new Set(s.map((m) => keyOf(m.bank, m.id))).size, 100);
      const pk = new Set(p.map((m) => keyOf(m.bank, m.id)));
      assert.ok(s.every((m) => pk.has(keyOf(m.bank, m.id))));
    }
  });

  it("quần thể nhỏ hơn cỡ mẫu thì ném lỗi, không trả mẫu thiếu", () => {
    assert.throws(() => drawSample(pool(3), { seed: 1, size: 100 }), SampleError);
  });

  it("quần thể có khoá trùng thì từ chối", () => {
    const p = pool(3);
    assert.throws(() => drawSample([...p, p[0]], { seed: 1, size: 2 }), SampleError);
  });

  it("mẫu bằng cả quần thể: tập đầu ra đúng bằng tập đầu vào", () => {
    const p = pool(5);
    const s = drawSample(p, { seed: 3, size: p.length });
    assert.deepEqual(
      s.map((m) => keyOf(m.bank, m.id)).sort(),
      p.map((m) => keyOf(m.bank, m.id)).sort(),
    );
  });
});

describe("--assume-applied: loại đúng mục đã duyệt", () => {
  // Kế hoạch bịa: f-tam-a tắt (observation tam dẫn xuất) -> loại f-tam-a và o-tam-a.
  function planWith() {
    const memories = [
      normalizeMemoryRecord({ id: "f-tam-a", type: "world", text: TAM, state: "valid" }),
      normalizeMemoryRecord({ id: "o-tam-a", type: "observation", text: TAM, state: "valid", source_memory_ids: ["f-tam-a"] }),
      normalizeMemoryRecord({ id: "f-ben-b", type: "world", text: BEN, state: "valid" }),
      normalizeMemoryRecord({ id: "o-ben-b", type: "observation", text: BEN_OBS, state: "valid", source_memory_ids: ["f-ben-b"] }),
    ];
    return buildPlan({
      banks: [{ bank: "tci-pe", memories }],
      ruleset: { version: RULESET_VERSION, hash: RULESET_HASH },
      batch: "mem5-test",
      createdAt: "t",
    });
  }

  it("khoá bị loại đúng: tập loại = fact bị tắt + observation bị cắt hoàn toàn", () => {
    const plan = planWith();
    const removed = removedKeysFromPlan(plan);
    assert.deepEqual([...removed].sort(), ["tci-pe/f-tam-a", "tci-pe/o-tam-a"]);
  });

  it("drawSample với quần thể đã trừ tập loại không chứa mục nào trong tập loại", () => {
    const plan = planWith();
    const removed = removedKeysFromPlan(plan);
    const population = [
      { bank: "tci-pe", id: "f-tam-a", type: "world", text: TAM },
      { bank: "tci-pe", id: "o-tam-a", type: "observation", text: TAM },
      { bank: "tci-pe", id: "f-ben-b", type: "world", text: BEN },
      { bank: "tci-pe", id: "o-ben-b", type: "observation", text: BEN_OBS },
    ].filter((m) => !removed.has(keyOf(m.bank, m.id)));
    const s = drawSample(population, { seed: 5, size: 2 });
    assert.deepEqual(s.map((m) => m.id).sort(), ["f-ben-b", "o-ben-b"]);
  });

  it("kế hoạch bị sửa tay: từ chối, không dùng để loại mục", () => {
    const plan = planWith();
    const tampered = JSON.parse(JSON.stringify(plan));
    tampered.items.find((i) => i.id === "f-ben-b").action = "invalidate";
    assert.throws(() => removedKeysFromPlan(tampered), /mã toàn vẹn/);
  });

  it("kế hoạch sai schema: từ chối", () => {
    assert.throws(() => removedKeysFromPlan({ schema: "khac/1" }), SampleError);
  });
});

describe("dạng file văn bản và JSON", () => {
  it("dòng có dạng 'N. bank loại | nội dung', không có nhãn", () => {
    const txt = renderSampleText([
      { bank: "tci-pe", type: "observation", text: "Dòng\ngiả   có khoảng trắng." },
      { bank: "tci-clm", type: "world", text: TAM },
      { bank: "tci-clm", type: "experience", text: BEN },
    ]);
    const lines = txt.trimEnd().split("\n");
    assert.equal(lines[0], "1. tci-pe obs | Dòng giả có khoảng trắng.");
    assert.match(lines[1], /^2\. tci-clm wor \| /);
    assert.match(lines[2], /^3\. tci-clm exp \| /);
    for (const l of lines) assert.ok(!/\b(tam|ben|khong-chac)\s*$/.test(l));
  });
});

describe("runSample: ghi file, GET-only, không nhãn", () => {
  let dir;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  function fakeFor(banks = ["tci-pe", "tci-clm"], n = 60) {
    const data = {};
    for (const b of banks) data[b] = { memories: makeMemories(b, n) };
    return makeFakeMemoryHindsight({ banks: data });
  }

  it("ghi .txt và .json; JSON không có nội dung hay nhãn; chỉ GET", async () => {
    dir = await mkdtemp(join(tmpdir(), "mem5-sample-"));
    const fake = fakeFor();
    const reader = createMemoryReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
    const r = await runSample({
      reader,
      banks: ["tci-pe", "tci-clm"],
      seed: 9,
      size: 100,
      outDir: dir,
      stamp: "S1",
      createdAt: "t",
    });
    const txt = await readFile(r.txtPath, "utf8");
    const jsonText = await readFile(r.jsonPath, "utf8");
    assert.equal(txt.trimEnd().split("\n").length, 100);
    assert.ok(!jsonText.includes(TAM));
    const json = JSON.parse(jsonText);
    assert.equal(json.schema, SAMPLE_SCHEMA);
    assert.equal(json.items.length, 100);
    assert.ok(json.items.every((i) => !("label" in i) && !("text" in i)));
    assert.ok(json.items.every((i) => /^[0-9a-f]{64}$/.test(i.fingerprint)));
    assert.equal(json.population.valid_total, 120);
    assert.ok(fake.state.requests.every((q) => q.method === "GET"));
  });

  it("cùng seed và cùng server: hai lần cho cùng danh sách id", async () => {
    dir = await mkdtemp(join(tmpdir(), "mem5-sample-"));
    const run = async (stamp) => {
      const fake = fakeFor();
      const reader = createMemoryReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
      const r = await runSample({ reader, banks: ["tci-pe", "tci-clm"], seed: 21, outDir: dir, stamp, createdAt: "t" });
      return r.json.items.map((i) => `${i.bank}/${i.id}`);
    };
    const a = await run("A");
    const b = await run("B");
    assert.deepEqual(a, b);
  });

  it("mục invalidated không bao giờ được rút", async () => {
    dir = await mkdtemp(join(tmpdir(), "mem5-sample-"));
    const fake = fakeFor(["tci-pe"], 60);
    const reader = createMemoryReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
    const r = await runSample({ reader, banks: ["tci-pe"], seed: 4, size: 60, outDir: dir, stamp: "C", createdAt: "t" });
    assert.ok(!r.json.items.some((i) => i.id.includes("invalid")));
    assert.equal(r.json.population.valid_total, 60);
  });

  it("CLI: sample --seed, --assume-applied, không lặp, chỉ GET, ghi đúng hai file", async () => {
    dir = await mkdtemp(join(tmpdir(), "mem5-sample-"));
    const fake = fakeFor(["tci-pe", "tci-clm"], 60);
    const out = { w: "", write(s) { this.w += s; } };
    const err = { w: "", write(s) { this.w += s; } };
    const code = await main(["sample", "--seed", "77", "--size", "50", "--banks", "tci-pe", "--out-dir", dir], {
      fetchImpl: fake.fetchImpl,
      stdout: out,
      stderr: err,
      now: () => new Date("2026-12-24T04:00:00.000Z"),
    });
    assert.equal(code, 0, err.w);
    const names = (await readdir(dir)).sort();
    assert.equal(names.length, 2);
    assert.ok(names.every((n) => n.startsWith("sample-seed-77-")));
    assert.ok(fake.state.requests.every((q) => q.method === "GET"));
    assert.ok(fake.state.requests.every((q) => q.path.includes("/banks/tci-pe/")));
    assert.match(out.w, /Chỉ GET/);
  });

  it("CLI: thiếu --seed, seed sai, size sai, --decisions -> exit 2 không gọi mạng", async () => {
    const fake = fakeFor();
    const sink = { w: "", write(s) { this.w += s; } };
    const cases = [
      ["sample"],
      ["sample", "--seed", "-3"],
      ["sample", "--seed", "1", "--size", "0"],
      ["sample", "--seed", "1", "--decisions", "x.json"],
    ];
    for (const argv of cases) {
      assert.equal(await main(argv, { fetchImpl: fake.fetchImpl, stdout: sink, stderr: sink }), 2, argv.join(" "));
    }
    assert.equal(fake.state.requests.length, 0);
  });

  it("CLI: --seed không đi kèm sample bị từ chối (chạy thử)", async () => {
    const fake = fakeFor();
    const sink = { w: "", write(s) { this.w += s; } };
    assert.equal(await main(["--seed", "1"], { fetchImpl: fake.fetchImpl, stdout: sink, stderr: sink }), 2);
    assert.equal(fake.state.requests.length, 0);
  });

  it("CLI: --assume-applied với kế hoạch sửa tay -> exit 2", async () => {
    dir = await mkdtemp(join(tmpdir(), "mem5-sample-"));
    const planPath = join(dir, "plan.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(planPath, JSON.stringify({ schema: "mem5-plan/1", items: [], integrity: { algo: "sha256", value: "0" } }));
    const fake = fakeFor(["tci-pe"], 10);
    const sink = { w: "", write(s) { this.w += s; } };
    const code = await main(["sample", "--seed", "1", "--size", "5", "--banks", "tci-pe", "--assume-applied", planPath, "--out-dir", dir], {
      fetchImpl: fake.fetchImpl,
      stdout: sink,
      stderr: sink,
    });
    assert.equal(code, 2);
    assert.match(sink.w, /mã toàn vẹn/);
  });
});
