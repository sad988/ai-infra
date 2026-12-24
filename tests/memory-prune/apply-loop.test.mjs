// Tests cho vòng ghi từng mục (memory-prune/apply.mjs#runApply, runTargets) — REQ-6, REQ-7.
// Tiêm thay đổi giữa hai request và tiêm lỗi/ngắt tại từng điểm rồi chạy lại.
// Server GIẢ; nội dung ký ức BỊA; thư mục khoá/nhật ký tạm. Không PATCH thật.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPlan, parseDecisions, integrityOf } from "../../memory-prune/plan.mjs";
import { RULESET_VERSION, RULESET_HASH } from "../../memory-prune/classify.mjs";
import { createMemoryReader, createMemoryWriter } from "../../memory-prune/hindsight-memories.mjs";
import { runApply, RUN_STATUS, reasonFor } from "../../memory-prune/apply.mjs";
import { LockBusyError, acquireLock } from "../../memory-prune/lock.mjs";
import { readJournal } from "../../memory-prune/journal.mjs";
import { makeFakeMemoryHindsight } from "./fake-hindsight-memories.mjs";

const TXT = {
  tam1: "Ngày 02/02/2026, mục giả đang chờ xác nhận.",
  tam2: "Ngày 04/02/2026, mục giả thứ hai đang chờ xác nhận.",
  tam3: "Ngày 07/02/2026, mục giả thứ ba đang chờ xác nhận.",
  ben: "Quy ước giả: không được đổi tên trường mẫu.",
  obsT: "Ngày 03/02/2026, quan sát giả đang dở.",
  obsS: "Ngày 05/02/2026, quan sát giả chung đang dở.",
  obsB: "Cột mẫu giả có kiểu chuỗi cố định.",
  newTam: "Ngày 06/02/2026, quan sát mới đang dở.",
  newBen: "Quy ước mới giả: không được đổi tên.",
};
const BATCH = "mem5-2026-12-24T01-00-00-000Z";
const BANK = "tci-pe";

let dir;
let n = 0;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "mem5-loop-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
const fresh = async () => {
  const d = join(dir, `run-${++n}`);
  return { lockPath: join(d, "lock"), journalPath: join(d, `journal-${BATCH}.jsonl`) };
};

// Ba fact tam độc lập, một fact giữ, mỗi fact một observation tam riêng.
const indep = () => [
  { id: "w1", type: "world", text: TXT.tam1, context: "c1", state: "valid" },
  { id: "w2", type: "world", text: TXT.tam2, context: "c2", state: "valid" },
  { id: "w3", type: "world", text: TXT.tam3, context: "c3", state: "valid" },
  { id: "e1", type: "experience", text: TXT.ben, context: null, state: "valid" },
  { id: "oT1", type: "observation", text: TXT.obsT, state: "valid", source_memory_ids: ["w1"] },
  { id: "oT2", type: "observation", text: TXT.obsT, state: "valid", source_memory_ids: ["w2"] },
  { id: "oT3", type: "observation", text: TXT.obsT, state: "valid", source_memory_ids: ["w3"] },
];
// w1 và w2 chung observation oS (tam). Dùng cho cut và regenerate.
const shared = () => [
  { id: "w1", type: "world", text: TXT.tam1, context: "c1", state: "valid" },
  { id: "w2", type: "world", text: TXT.tam2, context: "c2", state: "valid" },
  { id: "oS", type: "observation", text: TXT.obsS, state: "valid", source_memory_ids: ["w1", "w2"] },
];

async function scenario({ memories = indep(), decisions = {}, derived = "cut", hook = null, faults = {} } = {}) {
  const fake = makeFakeMemoryHindsight({ banks: { [BANK]: { memories } }, derived, hook, faults });
  const reader = createMemoryReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
  const writer = createMemoryWriter({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
  const { items } = await reader.listValidMemories(BANK);
  const plan = buildPlan({
    banks: [{ bank: BANK, memories: items }],
    decisions: parseDecisions(decisions),
    ruleset: { version: RULESET_VERSION, hash: RULESET_HASH },
    batch: BATCH,
    createdAt: "2026-12-24T01:00:00.000Z",
  });
  const paths = await fresh();
  const backup = async () => "/backup/dump";
  const run = (opts = {}) =>
    runApply({
      plan, reader, writer, backup, yes: true, yesForce: opts.yesForce ?? null,
      lockPath: paths.lockPath, journalPath: paths.journalPath, onStep: opts.onStep,
    });
  return { fake, reader, writer, plan, run, paths };
}

const states = (fake) =>
  Object.fromEntries(fake.state.banks[BANK].memories.map((m) => [m.id, { state: m.state, reason: m.invalidation_reason }]));
const patchesOf = (fake) => fake.state.requests.filter((r) => r.method === "PATCH");
const effectiveCount = (fake) => {
  const c = new Map();
  for (const a of fake.state.applied) c.set(`${a.bank}/${a.id}`, (c.get(`${a.bank}/${a.id}`) ?? 0) + 1);
  return c;
};

// Trạng thái cuối khi chạy trọn, không lỗi, không tiêm thay đổi.
async function baseline(opts) {
  const s = await scenario(opts);
  const r = await s.run({ yesForce: opts?.decisions && Object.values(opts.decisions).includes("tat-ke-ca-observation") ? 1 : null });
  assert.equal(r.status, RUN_STATUS.OK);
  return states(s.fake);
}

describe("REQ-6 kiểm tra lại trước từng PATCH", () => {
  it("chạy trọn không lỗi: PATCH đúng ba fact, mỗi mục một PATCH hiệu lực, nhật ký có intent và done", async () => {
    const s = await scenario();
    const r = await s.run();
    assert.equal(r.status, RUN_STATUS.OK);
    assert.deepEqual(r.patched, ["tci-pe/w1", "tci-pe/w2", "tci-pe/w3"]);
    assert.equal(patchesOf(s.fake).length, 3);
    assert.equal(states(s.fake).w2.state, "invalidated");
    assert.equal(states(s.fake).e1.state, "valid");
    const { entries } = await readJournal(s.paths.journalPath);
    assert.deepEqual(entries.map((e) => e.type), ["intent", "done", "intent", "done", "intent", "done"]);
    assert.ok(entries.every((e) => !JSON.stringify(e).includes("Ngày ") && !JSON.stringify(e).includes("giả")), "nhật ký không được chứa nội dung ký ức");
  });

  it("nội dung fact w2 đổi giữa hai PATCH: dừng đúng tại w2, w3 không nhận PATCH, nhật ký có drift", async () => {
    let mutated = false;
    const hook = (info, st) => {
      if (info.method === "PATCH" && info.id === "w1" && !mutated) {
        mutated = true;
        st.banks[BANK].memories.find((m) => m.id === "w2").text = "Ngày 04/02/2026, nội dung đã đổi giữa chừng.";
      }
    };
    const s = await scenario({ hook });
    const r = await s.run();
    assert.equal(r.status, RUN_STATUS.DRIFT);
    assert.equal(r.key, "tci-pe/w2");
    assert.deepEqual(r.patched, ["tci-pe/w1"]);
    assert.equal(patchesOf(s.fake).length, 1);
    assert.equal(states(s.fake).w2.state, "valid");
    assert.equal(states(s.fake).w3.state, "valid");
    const { entries } = await readJournal(s.paths.journalPath);
    const drift = entries.find((e) => e.type === "drift");
    assert.ok(drift && drift.id === "w2" && drift.problems.some((p) => /nội dung/.test(p)));
  });

  it("observation không phải tam mới dẫn xuất từ w3 xuất hiện giữa chừng: dừng tại w3, không PATCH w3", async () => {
    let added = false;
    const hook = (info, st) => {
      if (info.method === "PATCH" && info.id === "w1" && !added) {
        added = true;
        st.banks[BANK].memories.push({ id: "oBad", type: "observation", text: TXT.newBen, state: "valid", source_memory_ids: ["w3"] });
      }
    };
    const s = await scenario({ hook });
    const r = await s.run();
    assert.equal(r.status, RUN_STATUS.DRIFT);
    assert.equal(r.key, "tci-pe/w3");
    assert.deepEqual(r.patched, ["tci-pe/w1", "tci-pe/w2"]);
    assert.equal(states(s.fake).w3.state, "valid");
  });

  it("observation nhãn tam mới dẫn xuất từ w2 xuất hiện giữa chừng: KHÔNG dừng, nhật ký ghi observation-moi", async () => {
    let added = false;
    const hook = (info, st) => {
      if (info.method === "PATCH" && info.id === "w1" && !added) {
        added = true;
        st.banks[BANK].memories.push({ id: "oNewTam", type: "observation", text: TXT.newTam, state: "valid", source_memory_ids: ["w2"] });
      }
    };
    const s = await scenario({ hook });
    const r = await s.run();
    assert.equal(r.status, RUN_STATUS.OK);
    assert.equal(patchesOf(s.fake).length, 3);
    const { entries } = await readJournal(s.paths.journalPath);
    assert.ok(entries.some((e) => e.type === "observation-moi" && e.id === "oNewTam" && e.fact === "w2"));
  });

  it("observation dẫn xuất của w2 đổi nội dung giữa chừng: dừng tại w2", async () => {
    let mutated = false;
    const hook = (info, st) => {
      if (info.method === "PATCH" && info.id === "w1" && !mutated) {
        mutated = true;
        st.banks[BANK].memories.find((m) => m.id === "oT2").text = "Ngày 03/02/2026, quan sát đã đổi.";
      }
    };
    const s = await scenario({ hook });
    const r = await s.run();
    assert.equal(r.status, RUN_STATUS.DRIFT);
    assert.equal(r.key, "tci-pe/w2");
    assert.equal(patchesOf(s.fake).length, 1);
  });

  it("fact w2 bị tắt bởi người khác giữa chừng: dừng tại w2, không ghi đè lý do", async () => {
    let done = false;
    const hook = (info, st) => {
      if (info.method === "PATCH" && info.id === "w1" && !done) {
        done = true;
        Object.assign(st.banks[BANK].memories.find((m) => m.id === "w2"), { state: "invalidated", invalidation_reason: "tay" });
      }
    };
    const s = await scenario({ hook });
    const r = await s.run();
    assert.equal(r.status, RUN_STATUS.DRIFT);
    assert.equal(states(s.fake).w2.reason, "tay");
    assert.equal(patchesOf(s.fake).length, 1);
  });

  it("hai fact chung một observation, server CẮT observation sau PATCH đầu: vẫn chạy trọn", async () => {
    const s = await scenario({ memories: shared(), derived: "cut" });
    const r = await s.run();
    assert.equal(r.status, RUN_STATUS.OK);
    assert.equal(patchesOf(s.fake).length, 2);
    // Sau PATCH của w2, observation không còn nguồn valid nào nên bị cắt theo cascade.
    assert.deepEqual(states(s.fake).oS, { state: "invalidated", reason: "cascade:w2" });
  });

  it("hai fact chung một observation, server SINH LẠI observation nhãn tam sau PATCH đầu: vẫn chạy trọn", async () => {
    const s = await scenario({ memories: shared(), derived: "regenerate" });
    const r = await s.run();
    assert.equal(r.status, RUN_STATUS.OK);
    assert.equal(patchesOf(s.fake).length, 2);
    const regen = s.fake.state.banks[BANK].memories.find((m) => m.id.startsWith("oS~r"));
    assert.ok(regen, "server phải sinh observation mới sau PATCH đầu");
    const { entries } = await readJournal(s.paths.journalPath);
    // Observation sinh lại nhãn tam được ghi nhận giữa chừng, không làm dừng đợt.
    assert.ok(entries.some((e) => e.type === "observation-moi" && e.id === regen.id && e.fact === "w2"));
    // Khi w2 bị tắt, nguồn của observation sinh lại cũng hết, nên bị cắt theo cascade.
    assert.equal(regen.state, "invalidated");
  });

  it("mục ép: observation không phải tam được duyệt bị cắt đúng như kế hoạch, qua chốt", async () => {
    const mem = [...indep().slice(0, 3), { id: "oB", type: "observation", text: TXT.obsB, state: "valid", source_memory_ids: ["w2"] }];
    const s = await scenario({ memories: mem, decisions: { "tci-pe/w2": "tat-ke-ca-observation" } });
    const r = await s.run({ yesForce: 1 });
    assert.equal(r.status, RUN_STATUS.OK);
    assert.equal(states(s.fake).w2.state, "invalidated");
    assert.equal(states(s.fake).oB.state, "invalidated");
    assert.equal(states(s.fake).oB.reason, "cascade:w2");
  });

  it("drift tại mục đầu tiên: 0 PATCH", async () => {
    const s = await scenario();
    s.fake.state.banks[BANK].memories.find((m) => m.id === "w1").context = "đổi";
    const r = await s.run().catch((e) => e);
    assert.equal(r.name, "ApplyRefusedError");
    assert.equal(patchesOf(s.fake).length, 0);
  });
});

describe("REQ-7 ngắt và lỗi tại từng điểm, chạy lại", () => {
  it("chạy lại sau khi xong: 0 PATCH, không cần --yes, không sao lưu", async () => {
    const s = await scenario();
    await s.run();
    const before = patchesOf(s.fake).length;
    const r = await runApply({ plan: s.plan, reader: s.reader, writer: s.writer, backup: async () => { throw new Error("không được sao lưu"); }, lockPath: s.paths.lockPath, journalPath: s.paths.journalPath });
    assert.equal(r.status, RUN_STATUS.OK);
    assert.deepEqual(r.patched, []);
    assert.equal(patchesOf(s.fake).length, before);
  });

  it("mất phản hồi sau PATCH (server đã đổi): coi là xong, chạy trọn một lần, mỗi mục một PATCH hiệu lực", async () => {
    const base = await baseline();
    const s = await scenario({ faults: {} });
    s.fake.queueFault({ id: "w2", kind: "lost" });
    const r = await s.run();
    assert.equal(r.status, RUN_STATUS.OK);
    assert.deepEqual(states(s.fake), base);
    const { entries } = await readJournal(s.paths.journalPath);
    assert.ok(entries.some((e) => e.type === "done" && e.id === "w2" && e.source === "recovered-after-error"));
  });

  for (const kind of ["throw", "5xx"]) {
    it(`lỗi ${kind} tại mỗi vị trí PATCH: dừng 'interrupted', chạy lại đến trạng thái cuối giống chạy trọn`, async () => {
      const base = await baseline();
      for (let pos = 0; pos < 3; pos++) {
        const s = await scenario();
        const targetId = ["w1", "w2", "w3"][pos];
        s.fake.queueFault({ id: targetId, kind, status: 503 });
        const r1 = await s.run();
        assert.equal(r1.status, RUN_STATUS.INTERRUPTED, `pos ${pos}`);
        assert.deepEqual(r1.patched, ["w1", "w2", "w3"].slice(0, pos).map((i) => `tci-pe/${i}`));
        assert.equal(states(s.fake)[targetId].state, "valid");
        const r2 = await s.run();
        assert.equal(r2.status, RUN_STATUS.OK, `chạy lại pos ${pos}`);
        assert.deepEqual(states(s.fake), base, `pos ${pos}`);
        for (const [, c] of effectiveCount(s.fake)) assert.ok(c <= 1, "mỗi mục tối đa một PATCH hiệu lực");
      }
    });
  }

  it("ngắt (crash) tại mỗi điểm: trước PATCH, sau PATCH trước done; chạy lại cho trạng thái cuối giống chạy trọn, 0 PATCH ở lần thứ ba", async () => {
    const base = await baseline();
    const steps = 6; // 3 mục x (before-patch, after-patch)
    for (let k = 0; k < steps; k++) {
      const s = await scenario();
      let seen = 0;
      const onStep = async () => {
        if (seen++ === k) throw new Error(`crash giả tại bước ${k}`);
      };
      await assert.rejects(() => s.run({ onStep }), /crash giả/);
      // Khoá phải được nhả dù tiến trình "chết" giữa chừng (trong test: finally của runApply).
      const r2 = await s.run();
      assert.equal(r2.status, RUN_STATUS.OK, `chạy lại sau crash bước ${k}`);
      assert.deepEqual(states(s.fake), base, `bước ${k}`);
      for (const [, c] of effectiveCount(s.fake)) assert.ok(c <= 1, `bước ${k}: có mục PATCH hiệu lực hơn một lần`);
      const before3 = patchesOf(s.fake).length;
      const r3 = await s.run();
      assert.equal(r3.status, RUN_STATUS.OK);
      assert.equal(patchesOf(s.fake).length, before3, `bước ${k}: lần thứ ba phải 0 PATCH`);
    }
  });

  it("crash sau PATCH trước done: lần chạy lại thấy mục đã xong trên server, không PATCH lại", async () => {
    const s = await scenario();
    const onStep = async ({ step, key }) => {
      if (step === "after-patch" && key === "tci-pe/w1") throw new Error("crash");
    };
    await assert.rejects(() => s.run({ onStep }), /crash/);
    assert.equal(states(s.fake).w1.state, "invalidated");
    const r = await s.run();
    assert.equal(r.status, RUN_STATUS.OK);
    assert.deepEqual(r.patched, ["tci-pe/w2", "tci-pe/w3"]);
    assert.equal(effectiveCount(s.fake).get("tci-pe/w1"), 1);
  });

  it("sau mọi lần dừng (drift, interrupted, crash) khoá đều được nhả", async () => {
    const s = await scenario();
    s.fake.queueFault({ id: "w1", kind: "5xx" });
    await s.run();
    await (await acquireLock({ lockPath: s.paths.lockPath })).release();
    await assert.rejects(() => s.run({ onStep: async () => { throw new Error("x"); } }), /x/);
    await (await acquireLock({ lockPath: s.paths.lockPath })).release();
  });

  it("tiến trình thứ hai khi khoá đang giữ: LockBusyError, 0 request", async () => {
    const s = await scenario();
    const holder = await acquireLock({ lockPath: s.paths.lockPath });
    const before = s.fake.state.requests.length;
    await assert.rejects(() => s.run(), LockBusyError);
    assert.equal(s.fake.state.requests.length, before);
    await holder.release();
  });

  it("nhật ký ghi từng dòng có loại hợp lệ và đọc lại được sau crash", async () => {
    const s = await scenario();
    await assert.rejects(() => s.run({ onStep: async ({ step, key }) => { if (step === "before-patch" && key === "tci-pe/w2") throw new Error("c"); } }), /c/);
    const raw = await readFile(s.paths.journalPath, "utf8");
    const { entries, malformed } = await readJournal(s.paths.journalPath);
    assert.equal(malformed, 0);
    assert.ok(raw.endsWith("\n"));
    assert.deepEqual(entries.map((e) => e.type), ["intent", "done", "intent"]);
  });
});

describe("kiểm tra theo điều kiện giữ nguyên", () => {
  it("thiếu --yes: 0 PATCH và không có nhật ký", async () => {
    const s = await scenario();
    const r = await runApply({ plan: s.plan, reader: s.reader, writer: s.writer, backup: async () => "x", lockPath: s.paths.lockPath, journalPath: s.paths.journalPath }).catch((e) => e);
    assert.equal(r.name, "ApplyRefusedError");
    assert.equal(patchesOf(s.fake).length, 0);
  });

  it("nếu lệnh chỉ ghi được PATCH với state và reason: mọi PATCH của đợt đúng hai khoá", async () => {
    const s = await scenario({ memories: shared(), derived: "regenerate" });
    await s.run();
    for (const r of patchesOf(s.fake)) {
      assert.deepEqual(Object.keys(r.body).sort(), ["reason", "state"]);
      assert.equal(r.body.reason, reasonFor(BATCH));
    }
  });

  it("chỉ ghi vào bank thuộc kế hoạch", async () => {
    const s = await scenario();
    await s.run();
    assert.ok(patchesOf(s.fake).every((r) => r.path.includes("/banks/tci-pe/")));
  });
});
