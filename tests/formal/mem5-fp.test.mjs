// Kiểm thử thuộc tính (fast-check) cho MEM-5 — khớp FP-1, FP-5, FP-6 trong formal/.
// Chạy: npx vitest run tests/formal
// Nội dung ký ức là BỊA. Không gọi mạng: server giả trong tests/memory-prune/.
import { describe, it, expect } from "vitest";
import fc from "fast-check";
import { planAction, buildPlan, computeRemoval, ACTION } from "../../memory-prune/plan.mjs";
import { estimateRemainingRatio } from "../../memory-prune/report.mjs";
import { normalizeMemoryRecord, isPrunableBank } from "../../memory-prune/hindsight-memories.mjs";
import { RULESET_VERSION, RULESET_HASH } from "../../memory-prune/classify.mjs";
import { main } from "../../memory-prune.mjs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseDecisions } from "../../memory-prune/plan.mjs";
import { createMemoryReader, createMemoryWriter, BankNotAllowedError } from "../../memory-prune/hindsight-memories.mjs";
import { runApply, RUN_STATUS, reasonFor } from "../../memory-prune/apply.mjs";
import { runRestore, restoreReasonFor, RESTORE_STATUS } from "../../memory-prune/restore.mjs";
import { makeFakeMemoryHindsight } from "../memory-prune/fake-hindsight-memories.mjs";

const RUNS = 300;
const TAM = "Ngày 02/02/2026, mục giả đang chờ xác nhận.";
const BEN = "Quy ước giả: không được đổi tên trường mẫu.";
const KC = "Ngày 02/02/2026, nhóm giả đã thống nhất dùng tên mẫu.";
const BEN_OBS = "Cột mẫu giả có kiểu chuỗi cố định.";

const kinds = ["fact", "observation"];
const labels = ["tam", "ben", "khong-chac"];
const decisions = [null, "giu", "tat", "tat-ke-ca-observation"];

// ------------------------------------------------------------ FP-1
describe("FP-1 uncertain-never-invalidated", () => {
  it("FP-1 planAction: isInval ⇔ fact ∧ ¬giu ∧ (tatKe ∨ ok ∧ (tam ∨ tat))", () => {
    fc.assert(
      fc.property(fc.constantFrom(...kinds), fc.constantFrom(...labels), fc.constantFrom(...decisions), fc.boolean(), (k, l, d, ok) => {
        const inval = planAction({ kind: k, label: l, decision: d, ok }) === ACTION.INVALIDATE;
        const expected =
          k === "fact" && d !== "giu" && (d === "tat-ke-ca-observation" || (ok && (l === "tam" || d === "tat")));
        expect(inval).toBe(expected);
      }),
      { numRuns: RUNS },
    );
  });

  it("FP-1 planAction: nodec ∧ nhãn bền/không chắc ⇒ không invalidate", () => {
    fc.assert(
      fc.property(fc.constantFrom(...kinds), fc.constantFrom("ben", "khong-chac"), fc.boolean(), (k, l, ok) => {
        expect(planAction({ kind: k, label: l, decision: null, ok })).not.toBe(ACTION.INVALIDATE);
      }),
      { numRuns: RUNS },
    );
  });

  it("FP-1 kế hoạch ngẫu nhiên: fact bị tắt (trừ tat-ke) đều có mọi observation phụ thuộc là tam; không tat-ke ⇒ không observation không-tam bị cắt", () => {
    const texts = { tam: TAM, ben: BEN, kc: KC };
    const memArb = fc.record({
      nFacts: fc.integer({ min: 1, max: 5 }),
      factLabels: fc.array(fc.constantFrom("tam", "ben", "kc"), { minLength: 5, maxLength: 5 }),
      obsSpecs: fc.array(
        fc.record({
          label: fc.constantFrom("tam", "ben"),
          sources: fc.uniqueArray(fc.integer({ min: 0, max: 4 }), { minLength: 1, maxLength: 3 }),
        }),
        { maxLength: 6 },
      ),
      decs: fc.array(fc.option(fc.constantFrom(...decisions.filter((d) => d !== null)), { nil: null }), { minLength: 5, maxLength: 5 }),
    });
    fc.assert(
      fc.property(memArb, (spec) => {
        const memories = [];
        for (let i = 0; i < spec.nFacts; i++) {
          memories.push(normalizeMemoryRecord({ id: `f${i}`, type: "world", text: texts[spec.factLabels[i]], state: "valid" }));
        }
        spec.obsSpecs.forEach((o, j) => {
          const srcs = o.sources.filter((s) => s < spec.nFacts).map((s) => `f${s}`);
          if (srcs.length === 0) return;
          memories.push(
            normalizeMemoryRecord({
              id: `o${j}`,
              type: "observation",
              text: o.label === "tam" ? TAM : BEN_OBS,
              state: "valid",
              source_memory_ids: srcs,
            }),
          );
        });
        const dmap = new Map();
        for (let i = 0; i < spec.nFacts; i++) {
          if (spec.decs[i]) dmap.set(`tci-pe/f${i}`, spec.decs[i]);
        }
        const plan = buildPlan({
          banks: [{ bank: "tci-pe", memories }],
          decisions: dmap,
          ruleset: { version: RULESET_VERSION, hash: RULESET_HASH },
          batch: "mem5-fp1",
          createdAt: "t",
        });
        const byKey = new Map(plan.items.map((i) => [`${i.bank}/${i.id}`, i]));
        for (const it of plan.items) {
          if (it.action !== "invalidate") continue;
          expect(it.type).not.toBe("observation");
          expect(it.decision).not.toBe("giu");
          if (it.decision !== "tat-ke-ca-observation") {
            expect(it.dependents.every((d) => d.label === "tam")).toBe(true);
          }
        }
        // Nếu không có tat-ke nào thì không observation không-tam nào bị cắt hoàn toàn.
        if (!plan.items.some((i) => i.decision === "tat-ke-ca-observation")) {
          const r = computeRemoval(plan.items);
          for (const o of r.cutObservations) expect(o.label).toBe("tam");
        }
        // Fact không quyết định, nhãn bền/không chắc: không bao giờ bị tắt.
        for (const it of plan.items) {
          if (it.type !== "observation" && it.decision === null && it.label !== "tam") {
            expect(byKey.get(`${it.bank}/${it.id}`).action).not.toBe("invalidate");
          }
        }
      }),
      { numRuns: 200 },
    );
  });
});

// ------------------------------------------------------------ FP-5
describe("FP-5 write-boundary (chạy thử và lấy mẫu chỉ GET; bank ngoài tập không sinh request)", () => {
  const allowedBank = fc.oneof(
    fc.constantFrom("tci-pe", "tci-clm"),
    fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,10}$/).map((s) => `mem5-thu-${s}`),
  );
  const forbiddenBank = fc
    .string({ minLength: 1, maxLength: 16 })
    .filter((b) => !isPrunableBank(b) && !b.startsWith("-"));

  it("FP-5 mọi bank được phép: dãy request chạy thử và lấy mẫu chỉ có GET", async () => {
    await fc.assert(
      fc.asyncProperty(allowedBank, async (bank) => {
        const fake = makeFakeMemoryHindsight({ banks: {} });
        const sink = { write() {} };
        await main(["--banks", bank, "--out-dir", "/nonexistent-mem5-fp5"], { fetchImpl: fake.fetchImpl, stdout: sink, stderr: sink });
        await main(["sample", "--seed", "1", "--banks", bank, "--out-dir", "/nonexistent-mem5-fp5"], { fetchImpl: fake.fetchImpl, stdout: sink, stderr: sink });
        for (const r of fake.state.requests) expect(r.method).toBe("GET");
      }),
      { numRuns: 40 },
    );
  });

  it("FP-5 bank ngoài tập cho 0 request, lệnh trả mã 2", async () => {
    await fc.assert(
      fc.asyncProperty(forbiddenBank, async (bank) => {
        const fake = makeFakeMemoryHindsight({ banks: {} });
        const sink = { write() {} };
        const code = await main(["--banks", bank], { fetchImpl: fake.fetchImpl, stdout: sink, stderr: sink });
        expect(code).toBe(2);
        expect(fake.state.requests.length).toBe(0);
      }),
      { numRuns: 120 },
    );
  });
});

// ------------------------------------------------------------ FP-6
describe("FP-6 removing-transient-never-raises-ratio", () => {
  it("FP-6 (t − r)·n ≤ t·(n − r) với r ≤ t ≤ n, r < n", () => {
    fc.assert(
      fc.property(fc.nat({ max: 400 }), fc.nat({ max: 400 }), fc.nat({ max: 400 }), (a, b, c) => {
        const [r, t, n] = [a, b, c].sort((x, y) => x - y);
        fc.pre(r < n);
        expect((t - r) * n).toBeLessThanOrEqual(t * (n - r));
      }),
      { numRuns: RUNS },
    );
  });

  it("FP-6 estimateRemainingRatio không vượt tỷ lệ gốc t/n khi bỏ r tạm (r ≤ t ≤ n, r < n)", () => {
    fc.assert(
      fc.property(fc.nat({ max: 400 }), fc.nat({ max: 400 }), fc.nat({ max: 400 }), (a, b, c) => {
        const [r, t, n] = [a, b, c].sort((x, y) => x - y);
        fc.pre(r < n && n > 0);
        const v = estimateRemainingRatio({ n, transient: t, removed: r });
        expect(v).not.toBeNull();
        expect(v).toBeLessThanOrEqual(t / n + 1e-12);
        expect(v).toBeGreaterThanOrEqual(0);
      }),
      { numRuns: RUNS },
    );
  });
});

// ------------------------------------------------------------ FP-2 / FP-3 (áp dụng, vòng ghi)
// Dữ liệu bịa: n fact TAM độc lập, mỗi fact một observation TAM riêng.
const FP_TAM = "Ngày 02/02/2026, mục giả đang chờ xác nhận.";
const FP_OBS = "Ngày 03/02/2026, quan sát giả đang dở.";
const FP_BATCH = "mem5-2026-12-24T02-00-00-000Z";

function fpMemories(n) {
  const out = [];
  for (let i = 1; i <= n; i++) {
    out.push({ id: `w${i}`, type: "world", text: `${FP_TAM} (${i})`, context: `c${i}`, state: "valid" });
    out.push({ id: `oT${i}`, type: "observation", text: `${FP_OBS} (${i})`, state: "valid", source_memory_ids: [`w${i}`] });
  }
  return out;
}

async function fpSetup(n, opts = {}) {
  const fake = makeFakeMemoryHindsight({ banks: { "tci-pe": { memories: fpMemories(n) } }, hook: opts.hook ?? null });
  const reader = createMemoryReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
  const writer = createMemoryWriter({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
  const { items } = await reader.listValidMemories("tci-pe");
  const plan = buildPlan({
    banks: [{ bank: "tci-pe", memories: items }],
    decisions: parseDecisions({}),
    ruleset: { version: RULESET_VERSION, hash: RULESET_HASH },
    batch: FP_BATCH,
    createdAt: "2026-12-24T02:00:00.000Z",
  });
  const dir = await mkdtemp(join(tmpdir(), "mem5-fp-"));
  const run = (o = {}) =>
    runApply({
      plan, reader, writer, backup: async () => "/b", yes: true,
      lockPath: join(dir, "lock"), journalPath: join(dir, `journal-${FP_BATCH}.jsonl`), onStep: o.onStep,
    });
  const states = () => Object.fromEntries(fake.state.banks["tci-pe"].memories.map((m) => [m.id, m.state]));
  const effective = () => {
    const c = {};
    for (const a of fake.state.applied) c[a.id] = (c[a.id] ?? 0) + 1;
    return c;
  };
  return { fake, plan, dir, reader, writer, run, states, effective, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

describe("FP-2 drift-stops-before-write (kiểm tra lại trước PATCH)", () => {
  it("FP-2 không có tiêm thay đổi: mọi mục nhận đúng một PATCH", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (n) => {
        const s = await fpSetup(n);
        try {
          const r = await s.run();
          expect(r.status).toBe(RUN_STATUS.OK);
          expect(s.fake.state.requests.filter((q) => q.method === "PATCH").length).toBe(n);
        } finally {
          await s.cleanup();
        }
      }),
      { numRuns: 25 },
    );
  }, 60000);

  it("FP-2 đổi nội dung mục d giữa chừng: chỉ các mục < d nhận PATCH; mục d và sau không đổi", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 4 }).chain((n) => fc.tuple(fc.constant(n), fc.integer({ min: 1, max: n - 1 }))), async ([n, d]) => {
        let armed = true;
        const hook = (info, st) => {
          // Trước PATCH của mục d-1 (0-based) thì đổi mục d: kiểm tra lại ngay trước PATCH của d phải bắt được.
          if (armed && info.method === "PATCH" && info.id === `w${d}`) {
            armed = false;
            st.banks["tci-pe"].memories.find((m) => m.id === `w${d + 1}`).text = `${FP_TAM} (đã đổi)`;
          }
        };
        const s = await fpSetup(n, { hook });
        try {
          const r = await s.run();
          expect(r.status).toBe(RUN_STATUS.DRIFT);
          expect(r.key).toBe(`tci-pe/w${d + 1}`);
          expect(r.patched.length).toBe(d);
          const st = s.states();
          for (let i = 1; i <= n; i++) expect(st[`w${i}`]).toBe(i <= d ? "invalidated" : "valid");
          expect(s.fake.state.requests.filter((q) => q.method === "PATCH").length).toBe(d);
        } finally {
          await s.cleanup();
        }
      }),
      { numRuns: 25 },
    );
  }, 60000);

  it("FP-2 kiểm tra trước đã không khớp (sửa nội dung trước khi chạy): 0 PATCH", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 }), async (n, pick) => {
        const s = await fpSetup(n);
        try {
          const target = s.fake.state.banks["tci-pe"].memories.find((m) => m.id === `w${((pick - 1) % n) + 1}`);
          target.text = `${FP_TAM} (sửa trước)`;
          await expect(s.run()).rejects.toMatchObject({ name: "ApplyRefusedError", stage: "kiem-tra-truoc" });
          expect(s.fake.state.requests.filter((q) => q.method === "PATCH").length).toBe(0);
        } finally {
          await s.cleanup();
        }
      }),
      { numRuns: 25 },
    );
  }, 60000);

  it("FP-2 kế hoạch bị sửa: 0 PATCH, 0 request", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async (n) => {
        const s = await fpSetup(n);
        try {
          const bad = structuredClone(s.plan);
          bad.items[0].label = bad.items[0].label === "tam" ? "ben" : "tam";
          const before = s.fake.state.requests.length;
          await expect(
            runApply({ plan: bad, reader: s.reader, writer: s.writer, backup: async () => "/b", yes: true, lockPath: join(s.dir, "lock"), journalPath: join(s.dir, "j.jsonl") }),
          ).rejects.toMatchObject({ name: "ApplyRefusedError" });
          expect(s.fake.state.requests.length).toBe(before);
        } finally {
          await s.cleanup();
        }
      }),
      { numRuns: 15 },
    );
  }, 60000);
});

describe("FP-3 crash-resume-converges (ngắt tại mọi điểm, chạy lại)", () => {
  it("FP-3 ngắt tại bước k bất kỳ rồi chạy lại: trạng thái cuối bằng chạy trọn; mỗi mục tối đa một PATCH hiệu lực; lần ba không PATCH", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }).chain((n) => fc.tuple(fc.constant(n), fc.integer({ min: 0, max: 2 * n }))), async ([n, k]) => {
        const ref = await fpSetup(n);
        let want;
        try {
          await ref.run();
          want = ref.states();
        } finally {
          await ref.cleanup();
        }
        const s = await fpSetup(n);
        try {
          let seen = 0;
          const onStep = async () => {
            if (seen++ === k) throw new Error("crash giả");
          };
          const first = await s.run({ onStep }).catch((e) => e);
          if (seen > k) expect(first.message).toBe("crash giả");
          const second = await s.run();
          expect(second.status).toBe(RUN_STATUS.OK);
          expect(s.states()).toEqual(want);
          for (const c of Object.values(s.effective())) expect(c).toBeLessThanOrEqual(1);
          const before3 = s.fake.state.requests.filter((q) => q.method === "PATCH").length;
          await s.run();
          expect(s.fake.state.requests.filter((q) => q.method === "PATCH").length).toBe(before3);
        } finally {
          await s.cleanup();
        }
      }),
      { numRuns: 40 },
    );
  }, 60000);

  it("FP-3 lỗi mạng hoặc 5xx tại một mục rồi chạy lại: trạng thái cuối bằng chạy trọn", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }).chain((n) => fc.tuple(fc.constant(n), fc.integer({ min: 1, max: n }), fc.constantFrom("throw", "5xx", "lost"))), async ([n, pick, kind]) => {
        const ref = await fpSetup(n);
        let want;
        try {
          await ref.run();
          want = ref.states();
        } finally {
          await ref.cleanup();
        }
        const s = await fpSetup(n);
        try {
          s.fake.queueFault({ id: `w${pick}`, kind, status: 503 });
          await s.run();
          const second = await s.run();
          expect(second.status).toBe(RUN_STATUS.OK);
          expect(s.states()).toEqual(want);
          for (const c of Object.values(s.effective())) expect(c).toBeLessThanOrEqual(1);
        } finally {
          await s.cleanup();
        }
      }),
      { numRuns: 30 },
    );
  }, 60000);
});

// ------------------------------------------------------------ FP-5 (ranh giới ghi của đường áp dụng)
describe("FP-5 write-boundary (đường áp dụng: PATCH chỉ state/reason, bank được phép)", () => {
  const allowedBank = fc.oneof(
    fc.constantFrom("tci-pe", "tci-clm"),
    fc.stringMatching(/^[a-z0-9][a-z0-9-]{0,10}$/).map((s) => `mem5-thu-${s}`),
  );
  const forbiddenBank = fc
    .string({ minLength: 1, maxLength: 16 })
    .filter((b) => !isPrunableBank(b) && !b.startsWith("-"));

  it("FP-5 writer: bank được phép chỉ phát PATCH với đúng khoá state/reason", async () => {
    await fc.assert(
      fc.asyncProperty(allowedBank, fc.constantFrom("invalidated", "valid"), async (bank, state) => {
        const fake = makeFakeMemoryHindsight({ banks: {} });
        const w = createMemoryWriter({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
        await w.curateMemory(bank, "w1", { state, reason: "mem5:x" }).catch(() => {});
        expect(fake.state.requests.length).toBe(1);
        expect(fake.state.requests[0].method).toBe("PATCH");
        expect(Object.keys(fake.state.requests[0].body).sort()).toEqual(["reason", "state"]);
      }),
      { numRuns: 60 },
    );
  }, 60000);

  it("FP-5 writer: bank ngoài tập bị từ chối trước mọi request", async () => {
    await fc.assert(
      fc.asyncProperty(forbiddenBank, async (bank) => {
        const fake = makeFakeMemoryHindsight({ banks: {} });
        const w = createMemoryWriter({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
        await expect(w.curateMemory(bank, "w1", { state: "invalidated", reason: "mem5:x" })).rejects.toBeInstanceOf(BankNotAllowedError);
        expect(fake.state.requests.length).toBe(0);
      }),
      { numRuns: 120 },
    );
  }, 60000);

  it("FP-5 đợt áp dụng trọn: mọi request là GET hoặc PATCH, PATCH chỉ có khoá state/reason", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async (n) => {
        const s = await fpSetup(n);
        try {
          await s.run();
          for (const q of s.fake.state.requests) {
            expect(["GET", "PATCH"]).toContain(q.method);
            if (q.method === "PATCH") {
              expect(Object.keys(q.body).sort()).toEqual(["reason", "state"]);
              expect(q.body.reason).toBe(reasonFor(FP_BATCH));
            }
          }
        } finally {
          await s.cleanup();
        }
      }),
      { numRuns: 20 },
    );
  }, 60000);
});

// ------------------------------------------------------------ FP-4 (khôi phục theo nhật ký)
// Mục được đổi chỉ khi: có trong nhật ký của đợt, đang invalidated, lý do = mã đợt.
describe("FP-4 restore-inverts-apply-and-matches-reason", () => {
  const snapshot = (fake) => Object.fromEntries(fake.state.banks["tci-pe"].memories.map((m) => [m.id, { state: m.state, reason: m.invalidation_reason ?? null }]));

  it("FP-4 áp dụng rồi khôi phục cả đợt từ trạng thái sạch: trả về đúng valid ban đầu; khôi phục lần hai không PATCH", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 4 }), async (n) => {
        const s = await fpSetup(n);
        try {
          const before = snapshot(s.fake);
          await s.run();
          const journal = join(s.dir, `journal-${FP_BATCH}.jsonl`);
          const r = await runRestore({ journalPath: journal, apply: true, reader: s.reader, writer: s.writer, lockPath: join(s.dir, "lock-restore") });
          expect(r.status).toBe(RESTORE_STATUS.OK);
          // Cascade đã cắt observation trong lúc áp dụng; khôi phục không sinh lại observation,
          // nên chỉ so fact với trạng thái ban đầu và observation với trạng thái sau áp dụng.
          const after = snapshot(s.fake);
          for (let i = 1; i <= n; i++) expect(after[`w${i}`]).toEqual(before[`w${i}`]);
          const again = s.fake.state.requests.filter((q) => q.method === "PATCH").length;
          const r2 = await runRestore({ journalPath: journal, apply: true, reader: s.reader, writer: s.writer, lockPath: join(s.dir, "lock-restore") });
          expect(r2.restored).toEqual([]);
          expect(s.fake.state.requests.filter((q) => q.method === "PATCH").length).toBe(again);
        } finally {
          await s.cleanup();
        }
      }),
      { numRuns: 20 },
    );
  }, 60000);

  it("FP-4 trạng thái hỗn hợp: chỉ mục của nhật ký đang tắt bởi đợt được về valid; mục khác và mục ngoài nhật ký giữ nguyên; khôi phục lần hai không đổi gì", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 4 }).chain((n) => fc.tuple(fc.constant(n), fc.array(fc.constantFrom("batch", "valid", "tay"), { minLength: n, maxLength: n }), fc.boolean())),
        async ([n, kinds, outsideBatch]) => {
          const s = await fpSetup(n);
          try {
            await s.run();
            const journal = join(s.dir, `journal-${FP_BATCH}.jsonl`);
            // Đưa mỗi fact về một trạng thái tuỳ ý (đợt tắt / valid thủ công / tắt bởi người khác).
            for (let i = 1; i <= n; i++) {
              const m = s.fake.state.banks["tci-pe"].memories.find((x) => x.id === `w${i}`);
              if (kinds[i - 1] === "valid") Object.assign(m, { state: "valid", invalidation_reason: null });
              if (kinds[i - 1] === "tay") Object.assign(m, { state: "invalidated", invalidation_reason: "tay" });
            }
            // Mục ngoài nhật ký, tắt đúng mã đợt: không được đụng.
            if (outsideBatch) {
              s.fake.state.banks["tci-pe"].memories.push({
                id: "ngoai", type: "world", text: FP_TAM, state: "invalidated", invalidation_reason: reasonFor(FP_BATCH),
              });
            }
            const before = snapshot(s.fake);
            const r = await runRestore({ journalPath: journal, apply: true, reader: s.reader, writer: s.writer, lockPath: join(s.dir, "lock-restore") });
            expect(r.status).toBe(RESTORE_STATUS.OK);
            const after = snapshot(s.fake);
            for (let i = 1; i <= n; i++) {
              const k = `w${i}`;
              const shouldRestore = kinds[i - 1] === "batch";
              expect(after[k]).toEqual(shouldRestore ? { state: "valid", reason: null } : before[k]);
            }
            if (outsideBatch) expect(after.ngoai).toEqual(before.ngoai);
            const count = s.fake.state.requests.filter((q) => q.method === "PATCH").length;
            await runRestore({ journalPath: journal, apply: true, reader: s.reader, writer: s.writer, lockPath: join(s.dir, "lock-restore") });
            expect(s.fake.state.requests.filter((q) => q.method === "PATCH").length).toBe(count);
            expect(snapshot(s.fake)).toEqual(after);
          } finally {
            await s.cleanup();
          }
        },
      ),
      { numRuns: 30 },
    );
  }, 60000);

  it("FP-4 mọi PATCH khôi phục có reason là mã khôi phục của đúng đợt, và state valid", async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async (n) => {
        const s = await fpSetup(n);
        try {
          await s.run();
          const before = s.fake.state.requests.length;
          await runRestore({ journalPath: join(s.dir, `journal-${FP_BATCH}.jsonl`), apply: true, reader: s.reader, writer: s.writer, lockPath: join(s.dir, "lock-restore") });
          const patches = s.fake.state.requests.slice(before).filter((q) => q.method === "PATCH");
          expect(patches.length).toBe(n);
          for (const p of patches) {
            expect(p.body).toEqual({ state: "valid", reason: restoreReasonFor(FP_BATCH) });
          }
        } finally {
          await s.cleanup();
        }
      }),
      { numRuns: 20 },
    );
  }, 60000);
});
