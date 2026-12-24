// Tests cho memory-prune/restore.mjs và lệnh restore của CLI. Server GIẢ, nhật ký và khoá tạm.
// Nội dung ký ức là BỊA. Không PATCH thật.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile, readFile, appendFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPlan, parseDecisions } from "../../memory-prune/plan.mjs";
import { RULESET_VERSION, RULESET_HASH } from "../../memory-prune/classify.mjs";
import { createMemoryReader, createMemoryWriter } from "../../memory-prune/hindsight-memories.mjs";
import { runApply, reasonFor } from "../../memory-prune/apply.mjs";
import { runRestore, parseOnly, RestoreRefusedError, restoreReasonFor, RESTORE_STATUS } from "../../memory-prune/restore.mjs";
import { acquireLock, LockBusyError } from "../../memory-prune/lock.mjs";
import { readJournal } from "../../memory-prune/journal.mjs";
import { makeFakeMemoryHindsight } from "./fake-hindsight-memories.mjs";
import { main } from "../../memory-prune.mjs";

const BATCH = "mem5-2026-12-24T03-00-00-000Z";
const BANK = "tci-pe";
const TAM = "Ngày 02/02/2026, mục giả đang chờ xác nhận.";
const BEN = "Quy ước giả: không được đổi tên trường mẫu.";
const OBS = "Ngày 03/02/2026, quan sát giả đang dở.";

let dir;
let n = 0;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "mem5-restore-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});
const paths = () => {
  const d = join(dir, `r-${++n}`);
  return { lockPath: join(d, "lock"), journalPath: join(d, `journal-${BATCH}.jsonl`), planPath: join(d, "plan.json") };
};

function memories() {
  return [
    { id: "w1", type: "world", text: TAM, context: "c1", state: "valid" },
    { id: "w2", type: "world", text: TAM, context: "c2", state: "valid" },
    { id: "w3", type: "world", text: TAM, context: "c3", state: "valid" },
    { id: "e1", type: "experience", text: BEN, context: null, state: "valid" },
    { id: "oT1", type: "observation", text: OBS, state: "valid", source_memory_ids: ["w1"] },
    { id: "oT2", type: "observation", text: OBS, state: "valid", source_memory_ids: ["w2"] },
    { id: "oT3", type: "observation", text: OBS, state: "valid", source_memory_ids: ["w3"] },
  ];
}

// Server giả + kế hoạch thật + một lần áp dụng đầy đủ (nhật ký thật).
async function appliedScenario({ mem = memories() } = {}) {
  const fake = makeFakeMemoryHindsight({ banks: { [BANK]: { memories: mem } } });
  const reader = createMemoryReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
  const writer = createMemoryWriter({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
  const { items } = await reader.listValidMemories(BANK);
  const plan = buildPlan({
    banks: [{ bank: BANK, memories: items }],
    decisions: parseDecisions({}),
    ruleset: { version: RULESET_VERSION, hash: RULESET_HASH },
    batch: BATCH,
    createdAt: "2026-12-24T03:00:00.000Z",
  });
  const p = paths();
  await runApply({ plan, reader, writer, backup: async () => "/b", yes: true, lockPath: p.lockPath, journalPath: p.journalPath });
  return { fake, reader, writer, plan, ...p };
}

const mem = (fake, id) => fake.state.banks[BANK].memories.find((m) => m.id === id);
const states = (fake) => Object.fromEntries(fake.state.banks[BANK].memories.map((m) => [m.id, m.state]));
const patches = (fake) => fake.state.requests.filter((r) => r.method === "PATCH");

async function writeJournal(path, lines) {
  const { mkdir } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
}

describe("cú pháp --only", () => {
  it("nhận <bank>/<id> hợp lệ", () => {
    assert.deepEqual(parseOnly("tci-pe/w1"), { bank: "tci-pe", id: "w1" });
    assert.deepEqual(parseOnly("mem5-thu-ab12/x"), { bank: "mem5-thu-ab12", id: "x" });
  });

  it("từ chối id trần, bank lạ, thiếu id, id '.' '..', nhiều dấu '/'", () => {
    for (const bad of ["w1", "memory/w1", "tci-rattle/w1", "tci-pe/", "/w1", "tci-pe/.", "tci-pe/..", "tci-pe/a/b", "", "tci-pe"]) {
      assert.throws(() => parseOnly(bad), RestoreRefusedError, `phải từ chối '${bad}'`);
    }
  });
});

describe("chạy thử (mặc định): chỉ liệt kê, không ghi, không ghi nhật ký", () => {
  it("liệt kê mọi mục đã tắt của đợt; 0 PATCH; nhật ký không đổi", async () => {
    const s = await appliedScenario();
    const before = await readFile(s.journalPath, "utf8");
    const r = await runRestore({ journalPath: s.journalPath, reader: s.reader, writer: s.writer, lockPath: s.lockPath });
    assert.equal(r.batch, BATCH);
    assert.equal(r.items.filter((i) => i.action === "restore").length, 3);
    assert.equal(patches(s.fake).length, 3, "chỉ có 3 PATCH của lần áp dụng trước");
    assert.equal(await readFile(s.journalPath, "utf8"), before);
  });

  it("chạy thử vẫn được khi khoá đang bị giữ (không cần khoá)", async () => {
    const s = await appliedScenario();
    const holder = await acquireLock({ lockPath: s.lockPath });
    const r = await runRestore({ journalPath: s.journalPath, reader: s.reader, writer: s.writer, lockPath: s.lockPath });
    assert.ok(r.items.length > 0);
    await holder.release();
  });
});

describe("khôi phục cả đợt và --only", () => {
  it("cả đợt: mọi mục của nhật ký về valid, ngoài nhật ký không bị đụng, ghi nhật ký restored", async () => {
    const s = await appliedScenario();
    const r = await runRestore({ journalPath: s.journalPath, apply: true, reader: s.reader, writer: s.writer, lockPath: s.lockPath });
    assert.equal(r.status, RESTORE_STATUS.OK);
    assert.equal(r.restored.length, 3);
    const st = states(s.fake);
    for (const id of ["w1", "w2", "w3"]) assert.equal(st[id], "valid");
    assert.equal(st.e1, "valid");
    assert.equal(mem(s.fake, "w1").invalidation_reason, null);
    const restorePatches = patches(s.fake).slice(3);
    for (const p of restorePatches) {
      assert.deepEqual(Object.keys(p.body).sort(), ["reason", "state"]);
      assert.equal(p.body.state, "valid");
      assert.equal(p.body.reason, restoreReasonFor(BATCH));
    }
    const { entries } = await readJournal(s.journalPath);
    assert.equal(entries.filter((e) => e.type === "restored").length, 3);
  });

  it("--only nhiều lần: chỉ những mục được chỉ định về valid", async () => {
    const s = await appliedScenario();
    const r = await runRestore({
      journalPath: s.journalPath, only: ["tci-pe/w1", "tci-pe/w3"], apply: true, reader: s.reader, writer: s.writer, lockPath: s.lockPath,
    });
    assert.deepEqual(r.restored, ["tci-pe/w1", "tci-pe/w3"]);
    const st = states(s.fake);
    assert.equal(st.w1, "valid");
    assert.equal(st.w3, "valid");
    assert.equal(st.w2, "invalidated");
  });

  it("--only trỏ mục ngoài nhật ký: từ chối trước mọi PATCH", async () => {
    const s = await appliedScenario();
    const before = patches(s.fake).length;
    await assert.rejects(
      () => runRestore({ journalPath: s.journalPath, only: ["tci-pe/w1", "tci-pe/khong-co-trong-nhat-ky"], apply: true, reader: s.reader, writer: s.writer, lockPath: s.lockPath }),
      (err) => err instanceof RestoreRefusedError && /không có trong nhật ký/.test(err.problems[0]),
    );
    assert.equal(patches(s.fake).length, before);
    assert.equal(states(s.fake).w1, "invalidated", "không được khôi phục w1 khi lựa chọn có lỗi");
  });

  it("--only trỏ mục bị tắt bởi lý do khác: từ chối, 0 PATCH", async () => {
    const s = await appliedScenario();
    Object.assign(mem(s.fake, "w2"), { state: "invalidated", invalidation_reason: "tay: người khác tắt" });
    const before = patches(s.fake).length;
    await assert.rejects(
      () => runRestore({ journalPath: s.journalPath, only: ["tci-pe/w1", "tci-pe/w2"], apply: true, reader: s.reader, writer: s.writer, lockPath: s.lockPath }),
      (err) => err instanceof RestoreRefusedError && /lý do khác/.test(err.problems[0]),
    );
    assert.equal(patches(s.fake).length, before);
  });

  it("cả đợt: mục bị tắt bởi lý do khác KHÔNG bị đụng; các mục còn lại vẫn khôi phục", async () => {
    const s = await appliedScenario();
    Object.assign(mem(s.fake, "w2"), { state: "invalidated", invalidation_reason: "tay: người khác tắt" });
    const r = await runRestore({ journalPath: s.journalPath, apply: true, reader: s.reader, writer: s.writer, lockPath: s.lockPath });
    assert.equal(r.status, RESTORE_STATUS.OK);
    const st = mem(s.fake, "w2");
    assert.equal(st.state, "invalidated");
    assert.equal(st.invalidation_reason, "tay: người khác tắt");
    assert.equal(states(s.fake).w1, "valid");
    assert.ok(!patches(s.fake).some((p) => p.path.includes("/w2")) || patches(s.fake).filter((p) => p.path.includes("/w2")).length === 1, "w2 chỉ có PATCH của lần áp dụng");
  });

  it("mục đã mất trên server: bỏ qua, báo, không lỗi", async () => {
    const s = await appliedScenario();
    const arr = s.fake.state.banks[BANK].memories;
    arr.splice(arr.findIndex((m) => m.id === "w3"), 1);
    const r = await runRestore({ journalPath: s.journalPath, apply: true, reader: s.reader, writer: s.writer, lockPath: s.lockPath });
    assert.equal(r.status, RESTORE_STATUS.OK);
    assert.ok(r.items.some((i) => i.id === "w3" && /đã mất/.test(i.why)));
  });
});

describe("nhật ký không đầy đủ", () => {
  it("intent chưa có done: khôi phục theo trạng thái server (đã tắt thì khôi phục, chưa tắt thì bỏ qua)", async () => {
    const s = await appliedScenario();
    // Nhật ký chỉ có intent cho w1 và w2, không có done. w1 đã tắt trên server; w2 vẫn valid.
    Object.assign(mem(s.fake, "w2"), { state: "valid", invalidation_reason: null });
    await writeJournal(s.journalPath, [
      { type: "intent", bank: BANK, id: "w1", reason: reasonFor(BATCH), state: "invalidated" },
      { type: "intent", bank: BANK, id: "w2", reason: reasonFor(BATCH), state: "invalidated" },
    ]);
    const r = await runRestore({ journalPath: s.journalPath, apply: true, reader: s.reader, writer: s.writer, lockPath: s.lockPath });
    assert.deepEqual(r.restored, ["tci-pe/w1"]);
    assert.equal(states(s.fake).w1, "valid");
    assert.equal(states(s.fake).w2, "valid");
  });

  it("nhật ký có nhiều mã đợt: từ chối", async () => {
    const s = await appliedScenario();
    await appendFile(s.journalPath, JSON.stringify({ type: "intent", bank: BANK, id: "w2", reason: "mem5:mem5-khac" }) + "\n");
    await assert.rejects(() => runRestore({ journalPath: s.journalPath, reader: s.reader, writer: s.writer, lockPath: s.lockPath }), RestoreRefusedError);
  });

  it("nhật ký không có intent nào: không xác định được đợt, từ chối", async () => {
    const s = await appliedScenario();
    await writeJournal(s.journalPath, [{ type: "done", bank: BANK, id: "w1" }]);
    await assert.rejects(() => runRestore({ journalPath: s.journalPath, reader: s.reader, writer: s.writer, lockPath: s.lockPath }), RestoreRefusedError);
  });

  it("dòng cuối nhật ký hỏng (tiến trình chết giữa chừng): bỏ qua và báo số dòng", async () => {
    const s = await appliedScenario();
    await appendFile(s.journalPath, '{"type":"inte');
    const r = await runRestore({ journalPath: s.journalPath, reader: s.reader, writer: s.writer, lockPath: s.lockPath });
    assert.equal(r.malformedLines, 1);
    assert.equal(r.items.filter((i) => i.action === "restore").length, 3);
  });

  it("dòng restore của chính lượt trước không làm nhầm mã đợt", async () => {
    const s = await appliedScenario();
    await runRestore({ journalPath: s.journalPath, only: ["tci-pe/w1"], apply: true, reader: s.reader, writer: s.writer, lockPath: s.lockPath });
    const r = await runRestore({ journalPath: s.journalPath, reader: s.reader, writer: s.writer, lockPath: s.lockPath });
    assert.equal(r.batch, BATCH);
  });
});

describe("chạy lại, lỗi và khoá", () => {
  it("chạy lại sau khi xong: 0 PATCH", async () => {
    const s = await appliedScenario();
    await runRestore({ journalPath: s.journalPath, apply: true, reader: s.reader, writer: s.writer, lockPath: s.lockPath });
    const before = patches(s.fake).length;
    const r = await runRestore({ journalPath: s.journalPath, apply: true, reader: s.reader, writer: s.writer, lockPath: s.lockPath });
    assert.deepEqual(r.restored, []);
    assert.equal(patches(s.fake).length, before);
  });

  it("lỗi 5xx giữa chừng: dừng 'interrupted'; chạy lại đến trạng thái cuối giống chạy trọn", async () => {
    const s = await appliedScenario();
    s.fake.queueFault({ id: "w2", kind: "5xx" });
    const r1 = await runRestore({ journalPath: s.journalPath, apply: true, reader: s.reader, writer: s.writer, lockPath: s.lockPath });
    assert.equal(r1.status, RESTORE_STATUS.INTERRUPTED);
    assert.deepEqual(r1.restored, ["tci-pe/w1"]);
    const r2 = await runRestore({ journalPath: s.journalPath, apply: true, reader: s.reader, writer: s.writer, lockPath: s.lockPath });
    assert.equal(r2.status, RESTORE_STATUS.OK);
    assert.equal(states(s.fake).w2, "valid");
    assert.equal(states(s.fake).w3, "valid");
  });

  it("mất phản hồi sau PATCH khôi phục: coi là xong, không lỗi", async () => {
    const s = await appliedScenario();
    s.fake.queueFault({ id: "w1", kind: "lost" });
    const r = await runRestore({ journalPath: s.journalPath, apply: true, reader: s.reader, writer: s.writer, lockPath: s.lockPath });
    assert.equal(r.status, RESTORE_STATUS.OK);
    assert.equal(states(s.fake).w1, "valid");
  });

  it("restore --apply khi khoá đang bị giữ: LockBusyError, 0 request", async () => {
    const s = await appliedScenario();
    const holder = await acquireLock({ lockPath: s.lockPath });
    const before = s.fake.state.requests.length;
    await assert.rejects(() => runRestore({ journalPath: s.journalPath, apply: true, reader: s.reader, writer: s.writer, lockPath: s.lockPath }), LockBusyError);
    assert.equal(s.fake.state.requests.length, before);
    await holder.release();
  });

  it("khoá được nhả sau khi khôi phục xong và sau khi bị ngắt", async () => {
    const s = await appliedScenario();
    s.fake.queueFault({ id: "w1", kind: "5xx" });
    await runRestore({ journalPath: s.journalPath, apply: true, reader: s.reader, writer: s.writer, lockPath: s.lockPath });
    await (await acquireLock({ lockPath: s.lockPath })).release();
  });
});

describe("CLI restore và cờ", () => {
  async function withState(fn) {
    const prev = process.env.XDG_STATE_HOME;
    process.env.XDG_STATE_HOME = join(dir, `state-${++n}`);
    try {
      return await fn();
    } finally {
      if (prev === undefined) delete process.env.XDG_STATE_HOME;
      else process.env.XDG_STATE_HOME = prev;
    }
  }
  const sink = () => {
    const out = [];
    return { out, write: (s) => out.push(String(s)), text: () => out.join("") };
  };

  it("restore không có --journal: mã 2, 0 request", async () => {
    const fake = makeFakeMemoryHindsight({ banks: {} });
    const o = sink(), e = sink();
    assert.equal(await main(["restore"], { fetchImpl: fake.fetchImpl, stdout: o, stderr: e }), 2);
    assert.equal(fake.state.requests.length, 0);
  });

  it("restore --only sai cú pháp: mã 2, 0 request", async () => {
    const s = await appliedScenario();
    const before = s.fake.state.requests.length;
    const o = sink(), e = sink();
    const code = await main(["restore", "--journal", s.journalPath, "--only", "w1"], { fetchImpl: s.fake.fetchImpl, stdout: o, stderr: e });
    assert.equal(code, 2);
    assert.equal(s.fake.state.requests.length, before);
  });

  it("restore chạy thử qua CLI: mã 0, liệt kê, không PATCH", async () => {
    const s = await appliedScenario();
    const o = sink(), e = sink();
    const code = await main(["restore", "--journal", s.journalPath], { fetchImpl: s.fake.fetchImpl, stdout: o, stderr: e });
    assert.equal(code, 0, e.text());
    assert.match(o.text(), /Chạy thử: không ghi gì/);
    assert.equal(patches(s.fake).length, 3);
  });

  it("restore --apply qua CLI: khôi phục cả đợt, mã 0; chạy lại mã 0 và 0 PATCH", async () => {
    await withState(async () => {
      const s = await appliedScenario();
      const o = sink(), e = sink();
      const code = await main(["restore", "--journal", s.journalPath, "--apply"], { fetchImpl: s.fake.fetchImpl, stdout: o, stderr: e });
      assert.equal(code, 0, e.text());
      const before = patches(s.fake).length;
      const code2 = await main(["restore", "--journal", s.journalPath, "--apply"], { fetchImpl: s.fake.fetchImpl, stdout: sink(), stderr: sink() });
      assert.equal(code2, 0);
      assert.equal(patches(s.fake).length, before);
    });
  });

  it("restore --apply qua CLI khi khoá bị giữ: mã 2, 0 request", async () => {
    await withState(async () => {
      const s = await appliedScenario();
      const { join: j } = await import("node:path");
      const holder = await acquireLock({ lockPath: (await import("../../memory-prune/lock.mjs")).defaultLockPath() });
      const before = s.fake.state.requests.length;
      const e = sink();
      const code = await main(["restore", "--journal", s.journalPath, "--apply"], { fetchImpl: s.fake.fetchImpl, stdout: sink(), stderr: e });
      assert.equal(code, 2);
      assert.equal(s.fake.state.requests.length, before);
      await holder.release();
      void j;
    });
  });

  it("--apply không có --plan, --plan không có --apply, --yes không có --apply: mã 2", async () => {
    const fake = makeFakeMemoryHindsight({ banks: {} });
    const cases = [["--apply"], ["--plan", "p.json"], ["--yes"], ["--apply", "--plan", "p.json", "--only", "tci-pe/w1"], ["restore", "--journal", "j", "--plan", "p"]];
    for (const argv of cases) {
      assert.equal(await main(argv, { fetchImpl: fake.fetchImpl, stdout: sink(), stderr: sink() }), 2, JSON.stringify(argv));
    }
    assert.equal(fake.state.requests.length, 0);
  });

  it("--apply với kế hoạch thiếu --yes: mã 2, 0 PATCH, không sao lưu", async () => {
    await withState(async () => {
      const s = await appliedScenario();
      // Kế hoạch mới trên một server sạch để có mục cần tắt.
      const fake = makeFakeMemoryHindsight({ banks: { [BANK]: { memories: memories() } } });
      const reader = createMemoryReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
      const { items } = await reader.listValidMemories(BANK);
      const plan = buildPlan({
        banks: [{ bank: BANK, memories: items }], decisions: parseDecisions({}),
        ruleset: { version: RULESET_VERSION, hash: RULESET_HASH }, batch: "mem5-2026-12-24T04-00-00-000Z", createdAt: "2026-12-24T04:00:00.000Z",
      });
      const planPath = join(dir, `plan-${++n}.json`);
      await writeFile(planPath, JSON.stringify(plan));
      const e = sink();
      const code = await main(["--apply", "--plan", planPath], { fetchImpl: fake.fetchImpl, stdout: sink(), stderr: e, cwd: dir });
      assert.equal(code, 2);
      assert.match(e.text(), /thiếu --yes/);
      assert.equal(patches(fake).length, 0);
      void s;
    });
  });
});
