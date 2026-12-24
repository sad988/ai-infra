// Tests cho memory-prune/apply.mjs PHẦN 1: khoá → toàn vẹn → kiểm tra trước → xác nhận → sao lưu.
// Server GIẢ, thư mục khoá tạm, sao lưu giả. Nội dung ký ức là BỊA.
// Mọi ca từ chối phải cho 0 PATCH; ca lỗi toàn vẹn cho 0 request.
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { buildPlan, parseDecisions, integrityOf } from "../../memory-prune/plan.mjs";
import { RULESET_VERSION, RULESET_HASH } from "../../memory-prune/classify.mjs";
import { createMemoryReader } from "../../memory-prune/hindsight-memories.mjs";
import { prepareApply, ApplyRefusedError, verifyPlanForApply, preflightPlan } from "../../memory-prune/apply.mjs";
import { LockBusyError, acquireLock } from "../../memory-prune/lock.mjs";
import { backupDatabase } from "../../memory-migrate/backup.mjs";
import { makeFakeMemoryHindsight } from "./fake-hindsight-memories.mjs";

const TXT = {
  w1: "Ngày 02/02/2026, mục giả đang chờ xác nhận.",
  w2: "Ngày 04/02/2026, mục giả thứ hai đang chờ xác nhận.",
  e1: "Quy ước giả: không được đổi tên trường mẫu.",
  oT1: "Ngày 03/02/2026, quan sát giả đang dở.",
  oS: "Ngày 05/02/2026, quan sát giả chung đang dở.",
  oB: "Cột mẫu giả có kiểu chuỗi cố định.",
  newTam: "Ngày 06/02/2026, quan sát mới đang dở.",
  newBen: "Quy ước mới giả: không được đổi tên.",
};

const BATCH = "mem5-2026-12-24T00-00-00-000Z";
let dir;
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "mem5-apply-"));
});
after(async () => {
  await rm(dir, { recursive: true, force: true });
});

let caseN = 0;
const lockPathFor = () => join(dir, `case-${++caseN}`, "lock");

function fixture() {
  return [
    { id: "w1", type: "world", text: TXT.w1, context: "ngữ cảnh w1", state: "valid" },
    { id: "w2", type: "world", text: TXT.w2, context: "ngữ cảnh w2", state: "valid" },
    { id: "e1", type: "experience", text: TXT.e1, context: null, state: "valid" },
    { id: "oT1", type: "observation", text: TXT.oT1, state: "valid", source_memory_ids: ["w1"] },
    { id: "oS", type: "observation", text: TXT.oS, state: "valid", source_memory_ids: ["w1", "w2"] },
    { id: "oB", type: "observation", text: TXT.oB, state: "valid", source_memory_ids: ["w2"] },
  ];
}

// Dựng server giả + kế hoạch thật từ server (đúng đường đi của lệnh chạy thử).
async function build({ decisions = {}, memories = fixture(), bank = "tci-pe", faults = {}, derived = "cut" } = {}) {
  const fake = makeFakeMemoryHindsight({ banks: { [bank]: { memories } }, faults, derived });
  const reader = createMemoryReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
  const { items } = await reader.listValidMemories(bank);
  const plan = buildPlan({
    banks: [{ bank, memories: items }],
    decisions: parseDecisions(decisions),
    ruleset: { version: RULESET_VERSION, hash: RULESET_HASH },
    batch: BATCH,
    createdAt: "2026-12-24T00:00:00.000Z",
  });
  return { fake, reader, plan, bank };
}

// Kế hoạch đã sửa; integrity tính lại (recompute=true) hoặc để nguyên (sửa tay).
function tamper(plan, fn, { recompute = true } = {}) {
  const p = structuredClone(plan);
  fn(p);
  if (recompute) p.integrity = integrityOf(p);
  return p;
}

const patches = (fake) => fake.state.requests.filter((r) => r.method === "PATCH").length;
const itemOf = (plan, id) => plan.items.find((i) => i.id === id);

function recorder() {
  const calls = [];
  const backup = async ({ batch }) => {
    calls.push(batch);
    return `/backup/hindsight-pre-mem5-${batch}.dump`;
  };
  return { calls, backup };
}

async function expectRefused(promise, stage) {
  await assert.rejects(promise, (err) => {
    assert.ok(err instanceof ApplyRefusedError, `không phải ApplyRefusedError: ${err?.name} ${err?.message}`);
    if (stage) assert.equal(err.stage, stage, `sai bước: ${err.stage} (${err.problems.join(" | ")})`);
    assert.ok(err.problems.length > 0);
    return true;
  });
}

async function lockFree(lockPath) {
  const h = await acquireLock({ lockPath });
  await h.release();
  return true;
}

describe("bước 1: khoá", () => {
  it("khoá đang bị tiến trình khác giữ: LockBusyError, 0 request, không sao lưu", async () => {
    const { fake, reader, plan } = await build({ decisions: {} });
    const lockPath = lockPathFor();
    const other = await acquireLock({ lockPath });
    const rec = recorder();
    const before = fake.state.requests.length;
    await assert.rejects(
      () => prepareApply({ plan, reader, backup: rec.backup, yes: true, lockPath }),
      LockBusyError,
    );
    assert.equal(fake.state.requests.length, before);
    assert.equal(rec.calls.length, 0);
    await other.release();
  });
});

describe("bước 2: toàn vẹn và bộ luật (0 request)", () => {
  it("sửa một ký tự của trường bất kỳ (không cập nhật integrity): từ chối, 0 request", async () => {
    const { fake, reader, plan } = await build({});
    const bad = tamper(plan, (p) => { p.items.find((i) => i.id === "w1").reason += "x"; }, { recompute: false });
    const rec = recorder();
    const lockPath = lockPathFor();
    const before = fake.state.requests.length;
    await expectRefused(prepareApply({ plan: bad, reader, backup: rec.backup, yes: true, lockPath }), "toan-ven");
    assert.equal(fake.state.requests.length, before);
    assert.equal(rec.calls.length, 0);
    assert.ok(await lockFree(lockPath), "khoá phải được nhả sau khi từ chối");
  });

  it("sửa nhãn rồi tính lại integrity (kế hoạch 'hợp lệ' về mã): vẫn bị bắt bởi kiểm tra luật, 0 request", async () => {
    const { fake, reader, plan } = await build({});
    const bad = tamper(plan, (p) => { p.items.find((i) => i.id === "w1").label = "ben"; });
    const before = fake.state.requests.length;
    await expectRefused(prepareApply({ plan: bad, reader, backup: recorder().backup, yes: true, lockPath: lockPathFor() }), "toan-ven");
    assert.equal(fake.state.requests.length, before);
  });

  it("mã băm bộ luật khác (tính lại integrity): từ chối, 0 request", async () => {
    const { fake, reader, plan } = await build({});
    const bad = tamper(plan, (p) => { p.ruleset.hash = "0".repeat(64); });
    const before = fake.state.requests.length;
    await expectRefused(prepareApply({ plan: bad, reader, backup: recorder().backup, yes: true, lockPath: lockPathFor() }), "toan-ven");
    assert.equal(fake.state.requests.length, before);
  });

  it("phiên bản bộ luật khác: từ chối, 0 request", async () => {
    const { fake, reader, plan } = await build({});
    const bad = tamper(plan, (p) => { p.ruleset.version = "0.0.0"; });
    const before = fake.state.requests.length;
    await expectRefused(prepareApply({ plan: bad, reader, backup: recorder().backup, yes: true, lockPath: lockPathFor() }), "toan-ven");
    assert.equal(fake.state.requests.length, before);
  });

  it("schema lạ, thiếu items, bank không được phép trong kế hoạch: từ chối, 0 request", async () => {
    const { fake, reader, plan } = await build({});
    const cases = [
      tamper(plan, (p) => { p.schema = "khac/9"; }),
      tamper(plan, (p) => { delete p.items; }),
      tamper(plan, (p) => { p.banks = ["memory"]; }),
      tamper(plan, (p) => { p.banks = [...p.banks, "tci-rattle"]; }),
    ];
    const before = fake.state.requests.length;
    for (const bad of cases) {
      await expectRefused(prepareApply({ plan: bad, reader, backup: recorder().backup, yes: true, lockPath: lockPathFor() }), "toan-ven");
    }
    assert.equal(fake.state.requests.length, before);
  });

  it("observation có hành động tắt, fact có cờ chốt sai, hành động không khớp luật: từ chối, 0 request", async () => {
    const { fake, reader, plan } = await build({});
    const cases = [
      tamper(plan, (p) => { p.items.find((i) => i.id === "oT1").action = "invalidate"; }),
      tamper(plan, (p) => { p.items.find((i) => i.id === "w1").ok_gate = false; }),
      tamper(plan, (p) => { p.items.find((i) => i.id === "e1").action = "invalidate"; }),
    ];
    const before = fake.state.requests.length;
    for (const bad of cases) {
      await expectRefused(prepareApply({ plan: bad, reader, backup: recorder().backup, yes: true, lockPath: lockPathFor() }), "toan-ven");
    }
    assert.equal(fake.state.requests.length, before);
  });

  it("mục ép có tập observation đã duyệt bị sửa: từ chối, 0 request", async () => {
    const { fake, reader, plan } = await build({ decisions: { "tci-pe/w2": "tat-ke-ca-observation" } });
    const bad = tamper(plan, (p) => { p.items.find((i) => i.id === "w2").approved_observations = []; });
    const before = fake.state.requests.length;
    await expectRefused(prepareApply({ plan: bad, reader, backup: recorder().backup, yes: true, yesForce: 1, lockPath: lockPathFor() }), "toan-ven");
    assert.equal(fake.state.requests.length, before);
  });

  it("verifyPlanForApply không gọi mạng và chấp nhận kế hoạch nguyên vẹn", async () => {
    const { plan } = await build({});
    const v = verifyPlanForApply(plan);
    assert.equal(v.batch, BATCH);
    assert.deepEqual(v.banks, ["tci-pe"]);
  });
});

describe("bước 3: kiểm tra trước toàn bộ (GET only, 0 PATCH)", () => {
  it("kế hoạch khớp hoàn toàn: có một mục cần tắt, không PATCH, không sao lưu trước xác nhận", async () => {
    const { fake, reader, plan } = await build({});
    const rec = recorder();
    const h = await prepareApply({ plan, reader, backup: rec.backup, yes: true, lockPath: lockPathFor() });
    try {
      assert.deepEqual(h.targets.map((t) => `${t.bank}/${t.id}`), ["tci-pe/w1"]);
      assert.equal(h.forced, 0);
      assert.equal(patches(fake), 0);
      assert.deepEqual(rec.calls, [BATCH]);
      assert.match(h.backupPath, /hindsight-pre-mem5-/);
      assert.ok(fake.state.requests.every((r) => r.method === "GET"));
    } finally {
      await h.lock.release();
    }
  });

  it("nội dung (text) của fact đổi sau lúc lập kế hoạch: từ chối, 0 PATCH, không sao lưu", async () => {
    const { fake, reader, plan } = await build({});
    fake.state.banks["tci-pe"].memories.find((m) => m.id === "w1").text = "Ngày 02/02/2026, nội dung đã sửa.";
    const rec = recorder();
    await expectRefused(prepareApply({ plan, reader, backup: rec.backup, yes: true, lockPath: lockPathFor() }), "kiem-tra-truoc");
    assert.equal(patches(fake), 0);
    assert.equal(rec.calls.length, 0);
  });

  it("context đổi: từ chối, 0 PATCH", async () => {
    const { fake, reader, plan } = await build({});
    fake.state.banks["tci-pe"].memories.find((m) => m.id === "w1").context = "ngữ cảnh khác";
    await expectRefused(prepareApply({ plan, reader, backup: recorder().backup, yes: true, lockPath: lockPathFor() }), "kiem-tra-truoc");
    assert.equal(patches(fake), 0);
  });

  it("loại đổi (world -> experience): từ chối, 0 PATCH", async () => {
    const { fake, reader, plan } = await build({});
    fake.state.banks["tci-pe"].memories.find((m) => m.id === "w1").type = "experience";
    await expectRefused(prepareApply({ plan, reader, backup: recorder().backup, yes: true, lockPath: lockPathFor() }), "kiem-tra-truoc");
    assert.equal(patches(fake), 0);
  });

  it("fact bị xoá: từ chối, 0 PATCH", async () => {
    const { fake, reader, plan } = await build({});
    const arr = fake.state.banks["tci-pe"].memories;
    arr.splice(arr.findIndex((m) => m.id === "w1"), 1);
    await expectRefused(prepareApply({ plan, reader, backup: recorder().backup, yes: true, lockPath: lockPathFor() }), "kiem-tra-truoc");
    assert.equal(patches(fake), 0);
  });

  it("fact bị tắt bởi lý do khác: từ chối, 0 PATCH", async () => {
    const { fake, reader, plan } = await build({});
    Object.assign(fake.state.banks["tci-pe"].memories.find((m) => m.id === "w1"), {
      state: "invalidated",
      invalidation_reason: "tay: người khác tắt",
    });
    await expectRefused(prepareApply({ plan, reader, backup: recorder().backup, yes: true, lockPath: lockPathFor() }), "kiem-tra-truoc");
    assert.equal(patches(fake), 0);
  });

  it("observation dẫn xuất đổi nội dung sau kế hoạch: từ chối, 0 PATCH", async () => {
    const { fake, reader, plan } = await build({});
    fake.state.banks["tci-pe"].memories.find((m) => m.id === "oT1").text = "Ngày 03/02/2026, quan sát đã sửa.";
    await expectRefused(prepareApply({ plan, reader, backup: recorder().backup, yes: true, lockPath: lockPathFor() }), "kiem-tra-truoc");
    assert.equal(patches(fake), 0);
  });

  it("observation dẫn xuất mất mà không do đợt này cắt: từ chối, 0 PATCH", async () => {
    const { fake, reader, plan } = await build({});
    const arr = fake.state.banks["tci-pe"].memories;
    arr.splice(arr.findIndex((m) => m.id === "oT1"), 1);
    await expectRefused(prepareApply({ plan, reader, backup: recorder().backup, yes: true, lockPath: lockPathFor() }), "kiem-tra-truoc");
    assert.equal(patches(fake), 0);
  });

  it("observation mới KHÔNG phải tam dẫn xuất từ fact cần tắt: chốt không qua, từ chối, 0 PATCH", async () => {
    const { fake, reader, plan } = await build({});
    fake.state.banks["tci-pe"].memories.push({
      id: "oNew", type: "observation", text: TXT.newBen, state: "valid", source_memory_ids: ["w1"],
    });
    await expectRefused(prepareApply({ plan, reader, backup: recorder().backup, yes: true, lockPath: lockPathFor() }), "kiem-tra-truoc");
    assert.equal(patches(fake), 0);
  });

  it("observation mới nhãn tam dẫn xuất từ fact cần tắt: không chặn, ghi nhận trong kết quả", async () => {
    const { fake, reader, plan } = await build({});
    fake.state.banks["tci-pe"].memories.push({
      id: "oNewTam", type: "observation", text: TXT.newTam, state: "valid", source_memory_ids: ["w1"],
    });
    const h = await prepareApply({ plan, reader, backup: recorder().backup, yes: true, lockPath: lockPathFor() });
    try {
      assert.deepEqual(h.newObservations, ["tci-pe/oNewTam"]);
      assert.equal(patches(fake), 0);
    } finally {
      await h.lock.release();
    }
  });

  it("observation không rõ nguồn (source_memory_ids = null): không xác định được chốt, từ chối", async () => {
    const { fake, reader, plan } = await build({});
    const mem = fake.state.banks["tci-pe"].memories.find((m) => m.id === "oT1");
    mem.source_memory_ids = null;
    await expectRefused(prepareApply({ plan, reader, backup: recorder().backup, yes: true, lockPath: lockPathFor() }), "kiem-tra-truoc");
    assert.equal(patches(fake), 0);
  });

  it("observation chung của hai fact bị cắt ngoài đợt (oS mất, không có nguồn nào đã xong): từ chối", async () => {
    const { fake, reader, plan } = await build({});
    const arr = fake.state.banks["tci-pe"].memories;
    arr.splice(arr.findIndex((m) => m.id === "oS"), 1);
    await expectRefused(prepareApply({ plan, reader, backup: recorder().backup, yes: true, lockPath: lockPathFor() }), "kiem-tra-truoc");
    assert.equal(patches(fake), 0);
  });

  it("chạy lại sau đợt dở: fact đã tắt bởi đợt này được coi là xong, observation cắt do đợt đó được chấp nhận, không PATCH", async () => {
    const { fake, reader, plan } = await build({ decisions: { "tci-pe/w2": "tat-ke-ca-observation" }, derived: "regenerate" });
    // Đợt đã tắt w1 (cắt oT1, sinh lại oS thành oS~r1 nhãn tam với nguồn còn lại w2)
    Object.assign(fake.state.banks["tci-pe"].memories.find((m) => m.id === "w1"), {
      state: "invalidated", invalidation_reason: `mem5:${BATCH}`,
    });
    Object.assign(fake.state.banks["tci-pe"].memories.find((m) => m.id === "oT1"), {
      state: "invalidated", invalidation_reason: "cascade:w1",
    });
    Object.assign(fake.state.banks["tci-pe"].memories.find((m) => m.id === "oS"), {
      state: "invalidated", invalidation_reason: "cascade:w1",
    });
    fake.state.banks["tci-pe"].memories.push({
      id: "oS~r1", type: "observation", text: TXT.oS, state: "valid", source_memory_ids: ["w2"],
    });
    const h = await prepareApply({ plan, reader, backup: recorder().backup, yes: true, yesForce: 1, lockPath: lockPathFor() });
    try {
      assert.deepEqual(h.doneFacts, ["tci-pe/w1"]);
      assert.deepEqual(h.targets.map((t) => t.id), ["w2"]);
      assert.equal(h.forced, 1);
      assert.equal(patches(fake), 0);
    } finally {
      await h.lock.release();
    }
  });

  it("fact đã tắt bởi đợt này nhưng kế hoạch không tắt nó: từ chối", async () => {
    const { fake, reader, plan } = await build({ decisions: { "tci-pe/e1": "giu" } });
    Object.assign(fake.state.banks["tci-pe"].memories.find((m) => m.id === "e1"), {
      state: "invalidated", invalidation_reason: `mem5:${BATCH}`,
    });
    await expectRefused(prepareApply({ plan, reader, backup: recorder().backup, yes: true, lockPath: lockPathFor() }), "kiem-tra-truoc");
    assert.equal(patches(fake), 0);
  });

  it("chạy lại khi mọi mục đã xong: không cần --yes, không sao lưu, 0 PATCH", async () => {
    const { fake, reader, plan } = await build({});
    Object.assign(fake.state.banks["tci-pe"].memories.find((m) => m.id === "w1"), {
      state: "invalidated", invalidation_reason: `mem5:${BATCH}`,
    });
    const rec = recorder();
    const h = await prepareApply({ plan, reader, backup: rec.backup, lockPath: lockPathFor() });
    try {
      assert.deepEqual(h.targets, []);
      assert.equal(rec.calls.length, 0);
      assert.equal(patches(fake), 0);
    } finally {
      await h.lock.release();
    }
  });

  it("preflightPlan chỉ gọi GET", async () => {
    const { fake, reader, plan } = await build({});
    await preflightPlan({ plan, reader });
    assert.ok(fake.state.requests.every((r) => r.method === "GET"));
  });
});

describe("bước 4: xác nhận thường và mạnh", () => {
  it("thiếu --yes khi có mục cần tắt: từ chối, 0 PATCH, không sao lưu", async () => {
    const { fake, reader, plan } = await build({});
    const rec = recorder();
    await expectRefused(prepareApply({ plan, reader, backup: rec.backup, lockPath: lockPathFor() }), "xac-nhan");
    assert.equal(patches(fake), 0);
    assert.equal(rec.calls.length, 0);
  });

  it("mục ép thiếu --yes-force: từ chối, 0 PATCH", async () => {
    const { fake, reader, plan } = await build({ decisions: { "tci-pe/w2": "tat-ke-ca-observation" } });
    const rec = recorder();
    await expectRefused(prepareApply({ plan, reader, backup: rec.backup, yes: true, lockPath: lockPathFor() }), "xac-nhan");
    assert.equal(patches(fake), 0);
    assert.equal(rec.calls.length, 0);
  });

  it("--yes-force sai số: từ chối, 0 PATCH", async () => {
    const { fake, reader, plan } = await build({ decisions: { "tci-pe/w2": "tat-ke-ca-observation" } });
    for (const n of [0, 2]) {
      await expectRefused(prepareApply({ plan, reader, backup: recorder().backup, yes: true, yesForce: n, lockPath: lockPathFor() }), "xac-nhan");
    }
    assert.equal(patches(fake), 0);
  });

  it("--yes-force truyền khi không có mục ép: từ chối", async () => {
    const { fake, reader, plan } = await build({});
    await expectRefused(prepareApply({ plan, reader, backup: recorder().backup, yes: true, yesForce: 1, lockPath: lockPathFor() }), "xac-nhan");
    assert.equal(patches(fake), 0);
  });

  it("đủ --yes và --yes-force đúng số: qua, nhận đúng mục ép", async () => {
    const { fake, reader, plan } = await build({ decisions: { "tci-pe/w2": "tat-ke-ca-observation" } });
    const rec = recorder();
    const h = await prepareApply({ plan, reader, backup: rec.backup, yes: true, yesForce: 1, lockPath: lockPathFor() });
    try {
      assert.equal(h.forced, 1);
      assert.deepEqual(h.targets.map((t) => t.id).sort(), ["w1", "w2"]);
      assert.equal(rec.calls.length, 1);
      assert.equal(patches(fake), 0);
    } finally {
      await h.lock.release();
    }
  });

  it("mục ép: observation không phải tam được duyệt bị đổi nội dung: từ chối, 0 PATCH", async () => {
    const { fake, reader, plan } = await build({ decisions: { "tci-pe/w2": "tat-ke-ca-observation" } });
    fake.state.banks["tci-pe"].memories.find((m) => m.id === "oB").text = "Cột mẫu giả đã đổi nội dung.";
    await expectRefused(prepareApply({ plan, reader, backup: recorder().backup, yes: true, yesForce: 1, lockPath: lockPathFor() }), "kiem-tra-truoc");
    assert.equal(patches(fake), 0);
  });

  it("mục ép: xuất hiện thêm observation không phải tam chưa được duyệt: từ chối, 0 PATCH", async () => {
    const { fake, reader, plan } = await build({ decisions: { "tci-pe/w2": "tat-ke-ca-observation" } });
    fake.state.banks["tci-pe"].memories.push({
      id: "oBNew", type: "observation", text: TXT.newBen, state: "valid", source_memory_ids: ["w2"],
    });
    await expectRefused(prepareApply({ plan, reader, backup: recorder().backup, yes: true, yesForce: 1, lockPath: lockPathFor() }), "kiem-tra-truoc");
    assert.equal(patches(fake), 0);
  });

  it("mục ép: observation đã duyệt biến mất không do đợt: từ chối", async () => {
    const { fake, reader, plan } = await build({ decisions: { "tci-pe/w2": "tat-ke-ca-observation" } });
    const arr = fake.state.banks["tci-pe"].memories;
    arr.splice(arr.findIndex((m) => m.id === "oB"), 1);
    await expectRefused(prepareApply({ plan, reader, backup: recorder().backup, yes: true, yesForce: 1, lockPath: lockPathFor() }), "kiem-tra-truoc");
    assert.equal(patches(fake), 0);
  });
});

describe("bước 5: sao lưu", () => {
  it("sao lưu lỗi: từ chối, 0 PATCH, khoá được nhả", async () => {
    const { fake, reader, plan } = await build({});
    const lockPath = lockPathFor();
    const failing = async () => { throw new Error("pg_dump thất bại (giả)"); };
    await expectRefused(prepareApply({ plan, reader, backup: failing, yes: true, lockPath }), "sao-luu");
    assert.equal(patches(fake), 0);
    assert.ok(await lockFree(lockPath));
  });

  it("sao lưu thật (backupDatabase, docker giả trả mã 1): từ chối, 0 PATCH", async () => {
    const { fake, reader, plan } = await build({});
    const spawnFail = () => {
      const child = new EventEmitter();
      child.stdout = Readable.from([]);
      child.stderr = Readable.from([Buffer.from("giả")]);
      child.stdin = { on() {}, end() {} };
      child.kill = () => {};
      setImmediate(() => child.emit("close", 1));
      return child;
    };
    const backupDir = join(dir, "bk-fail");
    const backup = ({ batch }) =>
      backupDatabase({ backupDir, migration: batch, prefix: "hindsight-pre-mem5-", spawnImpl: spawnFail });
    await expectRefused(prepareApply({ plan, reader, backup, yes: true, lockPath: lockPathFor() }), "sao-luu");
    assert.equal(patches(fake), 0);
  });

  it("backup trả rỗng: từ chối", async () => {
    const { fake, reader, plan } = await build({});
    await expectRefused(prepareApply({ plan, reader, backup: async () => null, yes: true, lockPath: lockPathFor() }), "sao-luu");
    assert.equal(patches(fake), 0);
  });

  it("chỉ bỏ qua sao lưu khi mọi bank là bank tạm mem5-thu-: vẫn qua đủ kiểm tra", async () => {
    const { fake, reader, plan } = await build({ bank: "mem5-thu-ab12cd" });
    const rec = recorder();
    const h = await prepareApply({ plan, reader, backup: rec.backup, yes: true, lockPath: lockPathFor() });
    try {
      assert.equal(rec.calls.length, 0);
      assert.equal(h.backupPath, null);
      assert.equal(h.targets.length, 1);
      assert.equal(patches(fake), 0);
    } finally {
      await h.lock.release();
    }
  });

  it("chưa có mục cần ghi thì không sao lưu", async () => {
    const { reader, plan, fake } = await build({});
    Object.assign(fake.state.banks["tci-pe"].memories.find((m) => m.id === "w1"), {
      state: "invalidated", invalidation_reason: `mem5:${BATCH}`,
    });
    const rec = recorder();
    const h = await prepareApply({ plan, reader, backup: rec.backup, lockPath: lockPathFor() });
    await h.lock.release();
    assert.equal(rec.calls.length, 0);
  });
});
