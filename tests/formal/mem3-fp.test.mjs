// MEM-3 conformance — property tests FP-1..FP-5 cho memory-migrate, chạy trên
// code THẬT của worktree này (apply/plan/classify/rollback/reader/writer).
//   FP-1 uncertain-never-transferred: planActions/classifyItem không bao giờ
//        chuyển mục không chắc; applyPlan cũng từ chối mục thiếu confidence
//        'cao' hoặc quyết định bank đích.
//   FP-2 apply-idempotent: operation_id uuid5 ổn định + sàng lọc trùng
//        targetIndex -> rerun không POST trùng, không ghi đè document_id của
//        migration khác, không ghi đè khi migration khác đã áp cùng plan.
//   FP-3 pending-window-bounded: không bao giờ quá 4 operation chờ phía
//        server, kể cả operation dở có sẵn từ lần chạy trước.
//   FP-4 source-preserved: chạy thử chỉ GET; apply giữ nguyên bank nguồn và
//        document có sẵn ở đích; assertWritableBank chỉ mở 3 bank + tmp-mem3-*.
//   FP-5 rollback-restores: apply rồi rollback --migration trả bank đích về
//        đúng danh sách document ban đầu (tiền đề: chưa doc nào mang dấu đợt).
import { describe, test, expect } from "vitest";
import fc from "fast-check";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeHindsight } from "../memory-migrate/fake-hindsight-http.mjs";
import { makeFakeHindsight } from "../memory-migrate/fake-hindsight.mjs";
import { createReader } from "../../memory-migrate/hindsight-reader.mjs";
import { createWriter, assertWritableBank, WritableBankError, WRITABLE_BANKS, TEMP_BANK_PREFIX } from "../../memory-migrate/hindsight-writer.mjs";
import { planActions, emptyTargetIndex, VALID_TARGET_BANKS, buildTargetIndex } from "../../memory-migrate/plan.mjs";
import { classifyItem } from "../../memory-migrate/classify.mjs";
import { applyPlan, operationIdFor } from "../../memory-migrate/apply.mjs";
import { rollbackMigration } from "../../memory-migrate/rollback.mjs";

const BANKS = ["tci-clm", "tci-pe", "ade"];
const MIGRATION = "mem-mem3-fp";
const FAST = { pollMs: 1, maxRounds: 60, sleepFn: () => Promise.resolve(), log: () => {} };

// ---------------------------------------------------------------- FP-1
const confArb = fc.constantFrom("cao", "vua", "thap");
const bankOrNullArb = fc.option(fc.constantFrom(...BANKS), { nil: null });
const keyArb = fc.stringMatching(/^doc:[a-z0-9-]{1,12}$/);

const planItemArb = fc.record({
  key: keyArb,
  kind: fc.constantFrom("document", "operation"),
  sourceId: fc.stringMatching(/^[a-z0-9-]{1,12}$/),
  target: bankOrNullArb,
  confidence: confArb,
  decision: fc.option(fc.constantFrom(...BANKS, "keep"), { nil: null }),
  documentId: fc.stringMatching(/^mem3-(doc|op)-[a-z0-9-]{1,12}$/),
  contentSha: fc.string({ minLength: 4, maxLength: 16 }),
  rawContentSha: fc.string({ minLength: 4, maxLength: 16 }),
  recoveredOpId: bankOrNullArb,
  sourceKey: fc.string({ minLength: 4, maxLength: 24 }),
  buildOk: fc.boolean(),
});

describe("FP-1 uncertain-never-transferred", () => {
  test("planActions: transfer luôn eligible, keep luôn keep, vua/thap không decision không bao giờ transfer", () => {
    const itemsArb = fc.array(planItemArb, { minLength: 1, maxLength: 8 });
    const decArb = fc.constantFrom(...BANKS, "keep");
    fc.assert(
      fc.property(itemsArb, fc.array(decArb, { minLength: 0, maxLength: 8 }), (items, decs) => {
        const decisions = {};
        items.forEach((it, i) => {
          if (i < decs.length) decisions[it.key] = decs[i];
        });
        const actions = planActions(items, { decisions, index: emptyTargetIndex() });
        expect(actions).toHaveLength(items.length);
        for (const [i, a] of actions.entries()) {
          const it = items[i];
          const dec = decisions[it.key];
          const hasBankDecision = typeof dec === "string" && VALID_TARGET_BANKS.has(dec);
          const eligible = it.confidence === "cao" || hasBankDecision;
          if (dec === "keep") {
            expect(a.action).toBe("keep");
            continue;
          }
          if (!eligible) {
            expect(a.action).not.toBe("transfer");
            continue;
          }
          if (a.action === "transfer") {
            expect(it.buildOk).not.toBe(false);
            expect(VALID_TARGET_BANKS.has(a.target)).toBe(true);
            if (it.confidence !== "cao") expect(hasBankDecision).toBe(true);
          }
        }
      }),
      { numRuns: 500 },
    );
  });

  test("classifyItem: 'cao' luôn kèm target hợp lệ; mọi kết quả deterministic", () => {
    const kwArb = fc.constantFrom(
      "tci-clm", "tci-pe", "claim-service", "better-paseo", "paseo-plugin",
      "không liên quan", "abc", "OAuth scopes", "tci performance",
    );
    const itemArb = fc.record({
      content: fc.array(kwArb, { minLength: 0, maxLength: 4 }).map((a) => a.join(" ")),
      context: fc.array(kwArb, { minLength: 0, maxLength: 3 }).map((a) => a.join(" ")),
      tags: fc.array(kwArb, { minLength: 0, maxLength: 3 }),
    });
    fc.assert(
      fc.property(itemArb, fc.constant({}), (item) => {
        const r1 = classifyItem(item, new Map());
        const r2 = classifyItem(item, new Map());
        expect(r1).toEqual(r2);
        expect(["cao", "vua", "thap"]).toContain(r1.confidence);
        if (r1.confidence === "cao" || r1.confidence === "vua") {
          expect(BANKS).toContain(r1.target);
        }
        if (r1.target === null) expect(r1.confidence).not.toBe("cao");
      }),
      { numRuns: 500 },
    );
  });

  test("applyPlan: mục thiếu confidence 'cao' VÀ quyết định bank -> không bao giờ POST", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            id: fc.stringMatching(/^[a-z0-9]{1,8}$/),
            confidence: confArb,
            decision: fc.option(fc.constantFrom(...BANKS, "keep"), { nil: null }),
          }),
          { minLength: 1, maxLength: 6 },
        ),
        async (rows) => {
          const seen = new Set();
          const transfers = rows
            .filter((r) => !seen.has(r.id) && seen.add(r.id))
            .map((r) => ({
              key: `doc:${r.id}`,
              target: "tci-clm",
              documentId: `mem3-doc-${r.id}`,
              confidence: r.confidence,
              decision: r.decision,
              item: {
                document_id: `mem3-doc-${r.id}`,
                content: `nội dung ${r.id}`,
                context: "",
                tags: ["t"],
                timestamp: "2025-01-01T00:00:00Z",
                metadata: { migration: MIGRATION, source_bank: "memory", source_id: r.id, source_kind: "document" },
              },
            }));
          const fake = makeFakeHindsight({ banks: { "tci-clm": {}, "tci-pe": {}, ade: {} } });
          try {
            const writer = createWriter({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl, sourceBank: "memory" });
            const reader = createReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
            const result = await applyPlan({ transfers, migration: MIGRATION, writer, reader, ...FAST });
            const posts = fake.requests.filter((r) => r.method === "POST");
            // 'keep' luôn thắng kể cả khi confidence 'cao' (review cycle 1).
            const eligibleOf = (t) => t.decision !== "keep" &&
              (t.confidence === "cao" || BANKS.includes(t.decision));
            const expectedSends = transfers.filter(eligibleOf).length;
            // Chỉ mục eligible mới được POST; mỗi mục tối đa 1 op ở đây
            // (opStatus completed ngay) nên số POST <= số eligible.
            expect(posts.length).toBeLessThanOrEqual(expectedSends);
            for (const t of transfers) {
              if (t.decision === "keep") {
                expect(result.alreadyDone).toContain(t.key);
                expect(result.errors.some((e) => e.key === t.key)).toBe(false);
                continue;
              }
              if (!eligibleOf(t)) {
                expect(result.errors.some((e) => e.key === t.key)).toBe(true);
              }
            }
          } finally {
            // fake in-memory: không cần close
          }
        },
      ),
      { numRuns: 60 },
    );
  });
});

// ---------------------------------------------------------------- FP-2/FP-3
function transferArb() {
  return fc
    .tuple(fc.stringMatching(/^[a-z0-9]{1,10}$/), fc.constantFrom(...BANKS))
    .map(([id, bank]) => ({
      key: `doc:${id}`,
      target: bank,
      documentId: `mem3-doc-${id}`,
      confidence: "cao",
      decision: null,
      item: {
        document_id: `mem3-doc-${id}`,
        content: `nội dung ${id}`,
        context: `ctx ${id}`,
        tags: [`tag-${id}`],
        timestamp: "2025-01-01T00:00:00Z",
        metadata: { migration: MIGRATION, source_bank: "memory", source_id: id, source_kind: "document" },
      },
    }));
}

const HUMAN_DOC = (id, text) => ({
  id, original_text: text, created_at: "2025-01-01T00:00:00+00:00",
  document_metadata: {}, tags: [], retain_params: {},
});

describe("FP-2 apply-idempotent + không ghi đè", () => {
  test("rerun cùng migration -> alreadyDone 0 POST; migration khác -> vẫn không ghi đè; doc_id có sẵn -> skip", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(transferArb(), { minLength: 1, maxLength: 4 }),
        async (transfersRaw) => {
          const seenKeys = new Set();
          const transfers = transfersRaw.filter((t) => !seenKeys.has(t.key) && seenKeys.add(t.key));
          if (transfers.length === 0) return;
          const collideBank = transfers[0].target;
          const targetDocs = {
            "tci-clm": { "human-1": HUMAN_DOC("human-1", "của người") },
            "tci-pe": { "human-2": HUMAN_DOC("human-2", "của người 2") },
            ade: {},
          };
          targetDocs[collideBank][transfers[0].documentId] = {
            ...HUMAN_DOC(transfers[0].documentId, "bản cũ"),
            document_metadata: { migration: "mig-cu" },
          };
          const fake = makeFakeHindsight({
            banks: Object.fromEntries(BANKS.map((b) => [b, { documents: targetDocs[b] }])),
          });
          const writer = createWriter({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl, sourceBank: "memory" });
          const reader = createReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
          const indexOf = () => buildTargetIndex(
            Object.fromEntries(BANKS.map((b) => [b, Object.values(fake.state.banks[b].documents)])),
          );
          const snapshot = async (bank) =>
            (await reader.listAllDocuments(bank)).map((d) => d.id).sort();
          const withMig = (ts, mig) => ts.map((t) => ({
            ...t,
            item: { ...t.item, metadata: { ...t.item.metadata, migration: mig } },
          }));
          const T1 = withMig(transfers, "mig-M1");
          const T2 = withMig(transfers, "mig-M2");
          const posts = () => fake.requests.filter((r) => r.method === "POST").length;

          const r1 = await applyPlan({ transfers: T1, migration: "mig-M1", targetIndex: indexOf(), writer, reader, ...FAST });
          expect(r1.alreadyDone).toContain(transfers[0].key); // doc_id đã có -> skip
          const posts1 = posts();
          expect(posts1).toBe(transfers.length - 1);
          // doc cũ giữ nguyên stamp mig-cu
          const old = await reader.getDocument(transfers[0].target, transfers[0].documentId);
          expect(old.document_metadata.migration).toBe("mig-cu");
          expect(old.original_text).toBe("bản cũ");

          const idsAfter1 = {};
          for (const b of BANKS) idsAfter1[b] = await snapshot(b);

          // rerun CÙNG migration -> idempotent tuyệt đối
          const r2 = await applyPlan({ transfers: T1, migration: "mig-M1", targetIndex: indexOf(), writer, reader, ...FAST });
          expect(r2.done).toHaveLength(0);
          expect(r2.errors).toHaveLength(0);
          expect(posts()).toBe(posts1);
          for (const b of BANKS) expect(await snapshot(b)).toEqual(idsAfter1[b]);

          // MIGRATION KHÁC -> vẫn không ghi đè (doc_id đã có -> skip)
          const r3 = await applyPlan({ transfers: T2, migration: "mig-M2", targetIndex: indexOf(), writer, reader, ...FAST });
          expect(r3.done).toHaveLength(0);
          expect(posts()).toBe(posts1);
          for (const b of BANKS) expect(await snapshot(b)).toEqual(idsAfter1[b]);
          // stamp mig-M1 của document do M1 ghi vẫn nguyên
          const written = transfers.find((t) => t.documentId !== transfers[0].documentId);
          if (written) {
            const wd = await reader.getDocument(written.target, written.documentId);
            expect(wd.document_metadata.migration).toBe("mig-M1");
          }
        },
      ),
      { numRuns: 8 },
    );
  });
});

describe("FP-3 pending-window-bounded", () => {
  test("mọi dãy sự kiện: số operation pending/processing phía server không bao giờ quá 4", async () => {
    const idArb = fc.stringMatching(/^[a-z0-9]{1,8}$/);
    await fc.assert(
      fc.asyncProperty(
        fc.array(idArb, { minLength: 1, maxLength: 8 }),
        fc.integer({ min: 0, max: 4 }),
        fc.integer({ min: 1, max: 4 }),
        async (idsRaw, seededPending, maxPending) => {
          const seen = new Set();
          const ids = idsRaw.filter((id) => !seen.has(id) && seen.add(id));
          if (ids.length === 0) return;
          const transfers = ids.map((id) => ({
            key: `doc:${id}`,
            target: "tci-clm",
            documentId: `mem3-doc-${id}`,
            confidence: "cao",
            decision: null,
            item: {
              document_id: `mem3-doc-${id}`,
              content: `nội dung ${id}`,
              context: "",
              tags: ["t"],
              timestamp: "2025-01-01T00:00:00Z",
              metadata: { migration: MIGRATION, source_bank: "memory", source_id: id, source_kind: "document" },
            },
          }));
          // Seed tối đa 4 operation dở (pending) của lần chạy trước.
          const operations = {};
          for (const id of ids.slice(0, seededPending)) {
            const opId = operationIdFor(MIGRATION, "tci-clm", `mem3-doc-${id}`, 1);
            operations[opId] = { operation_id: opId, id: opId, status: "pending", created_at: new Date().toISOString() };
          }
          const fake = makeFakeHindsight({
            banks: { "tci-clm": { opStatus: "pending", operations } },
          });
          const writer = createWriter({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl, sourceBank: "memory" });
          const reader = createReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
          const result = await applyPlan({
            transfers, migration: MIGRATION, writer, reader,
            maxPending, maxRounds: 8, ...FAST,
          });
          const pendingOps = Object.values(fake.state.banks["tci-clm"].operations)
            .filter((o) => ["pending", "processing"].includes(o.status)).length;
          // BẤT BIẾN: không bao giờ quá 4 operation chờ phía server (kể cả
          // op dở có sẵn — applyPlan không gửi thêm khi cửa sổ đã đầy).
          expect(pendingOps).toBeLessThanOrEqual(4);
          // Số POST không vượt số slot còn lại sau op dở.
          const posts = fake.requests.filter((r) => r.method === "POST").length;
          expect(posts).toBeLessThanOrEqual(Math.max(0, maxPending - seededPending));
          expect(result.done).toHaveLength(0); // op pending không completed
        },
      ),
      { numRuns: 60 },
    );
  });
});

// ---------------------------------------------------------------- FP-4
// Sinh ngẫu nhiên bank + kế hoạch (review cycle 1): so TOÀN BỘ document của
// bank nguồn và mọi document có sẵn ở bank đích — không chỉ một fixture.
const fpStr = (max = 16) => fc.string({ minLength: 1, maxLength: max });
const fpDocArb = (idArb = fpStr(10)) => fc.record({
  id: idArb,
  original_text: fpStr(40),
  created_at: fc.constant("2025-01-01T00:00:00+00:00"),
  retain_params: fc.record({
    context: fpStr(20),
    event_date: fc.option(fc.constant("2025-01-01T00:00:00Z"), { nil: null }),
  }),
  document_metadata: fc
    .dictionary(fpStr(8), fpStr(12), { maxKeys: 3 })
    .map((m) => { delete m.migration; return m; }), // không giả doc mang dấu đợt
  tags: fc.array(fpStr(8), { maxLength: 3 }),
});

const fpFailedOpArb = (idArb = fpStr(10)) => fc.record({
  id: idArb,
  operation_id: idArb,
  status: fc.constant("failed"),
  operation_type: fc.constant("retain"),
  task_type: fc.constant("retain"),
  created_at: fc.constant("2025-01-01T00:00:00+00:00"),
  task_payload: fc.record({
    contents: fc.array(fc.record({
      content: fpStr(40), context: fpStr(20), tags: fc.array(fpStr(8), { maxLength: 2 }),
      event_date: fc.option(fc.constant("2025-01-01T00:00:00Z"), { nil: null }),
      metadata: fc.constant({}),
    }), { minLength: 1, maxLength: 1 }),
  }),
});

async function snapshotBankFull(reader, bank) {
  const out = {};
  for (const s of await reader.listAllDocuments(bank)) {
    const d = await reader.getDocument(bank, s.id);
    out[d.id] = d;
  }
  return out;
}

const toDocMap = (docs) => Object.fromEntries(docs.map((d) => [d.id, d]));

describe("FP-4 source-preserved + writable whitelist", () => {
  const execFileP = promisify(execFile);
  const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "memory-migrate.mjs");

  test("chạy thử (CLI) không đổi gì: mọi request là GET, TOÀN BỘ bank giữ nguyên", async () => {
    const fixtureArb = fc.record({
      srcDocs: fc.array(fpDocArb(), { maxLength: 4 }),
      tgtDocs: fc.array(fpDocArb(), { maxLength: 6 }),
      ops: fc.array(fpFailedOpArb(), { maxLength: 2 }),
    });
    const runsDir = await mkdtemp(join(tmpdir(), "mem3-fp-runs-"));
    const outDir = await mkdtemp(join(tmpdir(), "mem3-fp-out-"));
    await fc.assert(
      fc.asyncProperty(fixtureArb, async ({ srcDocs, tgtDocs, ops }) => {
        const uniq = (arr) => [...new Map(arr.map((d) => [d.id, d])).values()];
        const f = await startFakeHindsight({
          banks: {
            memory: {
              documents: toDocMap(uniq(srcDocs)),
              operations: toDocMap(uniq(ops)),
            },
            "tci-clm": { documents: toDocMap(uniq(tgtDocs.filter((_, i) => i % 3 === 0))), operations: {} },
            "tci-pe": { documents: toDocMap(uniq(tgtDocs.filter((_, i) => i % 3 === 1))), operations: {} },
            ade: { documents: toDocMap(uniq(tgtDocs.filter((_, i) => i % 3 === 2))), operations: {} },
          },
        });
        try {
          const reader = createReader({ baseUrl: f.url });
          const snapAll = async () => {
            const out = {};
            for (const b of ["memory", ...BANKS]) out[b] = await snapshotBankFull(reader, b);
            return out;
          };
          const before = await snapAll();
          const reqBefore = f.requests.length;
          await execFileP("node", [
            CLI, "--base-url", f.url, "--ade-runs-dir", runsDir,
            "--out-dir", outDir, "--migration", `mem-fp4-${Date.now()}`,
          ], { timeout: 30000 });
          const after = await snapAll();
          // TOÀN BỘ document của MỌI bank (nguồn lẫn đích) sâu bằng nhau.
          expect(after).toEqual(before);
          const newReqs = f.requests.slice(reqBefore);
          expect(newReqs.filter((r) => r.method !== "GET")).toHaveLength(0);
        } finally {
          await f.close();
        }
      }),
      { numRuns: 6 },
    );
  });

  test("apply: bank nguồn + MỌI doc có sẵn ở đích giữ nguyên sâu, doc mới mang dấu migration", async () => {
    const migArb = fc.constant(MIGRATION);
    const applyFixtureArb = fc.record({
      // doc có sẵn ở các bank (nguồn 'memory' lẫn 3 bank đích)
      existing: fc.array(fpDocArb(fpStr(8)), { maxLength: 8 }),
      // kế hoạch: 1..4 transfer tới bank ngẫu nhiên
      plan: fc.array(
        fc.record({
          id: fpStr(8),
          bank: fc.constantFrom(...BANKS),
          content: fpStr(30),
          tags: fc.array(fpStr(8), { maxLength: 3 }),
          ts: fc.option(fc.constant("2025-01-01T00:00:00Z"), { nil: "unset" }),
        }),
        { minLength: 1, maxLength: 4 },
      ),
    });
    await fc.assert(
      fc.asyncProperty(applyFixtureArb, migArb, async ({ existing, plan }, mig) => {
        const uniq = (arr) => [...new Map(arr.map((d) => [d.id, d])).values()];
        const docs = uniq(existing);
        const byBank = { memory: [], "tci-clm": [], "tci-pe": [], ade: [] };
        docs.forEach((d, i) => byBank[["memory", ...BANKS][i % 4]].push(d));
        const fake = makeFakeHindsight({
          banks: Object.fromEntries(
            Object.entries(byBank).map(([b, ds]) => [b, { documents: toDocMap(ds), operations: {} }]),
          ),
        });
        const writer = createWriter({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl, sourceBank: "memory" });
        const reader = createReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
        const before = {};
        for (const b of ["memory", ...BANKS]) before[b] = await snapshotBankFull(reader, b);

        const seen = new Set();
        const transfers = plan
          .filter((p) => !seen.has(`${p.bank}|${p.id}`) && seen.add(`${p.bank}|${p.id}`))
          .map((p) => ({
            key: `doc:${p.id}`,
            target: p.bank,
            documentId: `mem3-doc-${p.id}`,
            confidence: "cao",
            decision: null,
            item: {
              document_id: `mem3-doc-${p.id}`,
              content: p.content,
              context: "ctx",
              tags: p.tags,
              timestamp: p.ts,
              metadata: {
                migration: mig, source_bank: "memory", source_id: p.id,
                source_kind: "document", source_content_sha256: "x",
              },
            },
          }));
        const targetIndex = buildTargetIndex(
          Object.fromEntries(BANKS.map((b) => [b, byBank[b]])),
        );
        const result = await applyPlan({
          transfers, migration: mig, targetIndex, writer, reader, ...FAST,
        });
        expect(result.errors.filter((e) => /xung đột/.test(e.reason))).toHaveLength(0);

        // Bank nguồn 'memory' VÀ mọi document có sẵn ở đích: sâu bằng nhau.
        for (const b of ["memory", ...BANKS]) {
          const after = await snapshotBankFull(reader, b);
          for (const [id, doc] of Object.entries(before[b])) {
            expect(after[id], `${b}/${id} bị thay đổi`).toEqual(doc);
          }
        }
        // Document mới ghi mang dấu migration (nếu có done).
        for (const key of result.done) {
          const t = transfers.find((x) => x.key === key);
          const doc = await reader.getDocument(t.target, t.documentId);
          expect(doc.document_metadata.migration).toBe(mig);
          expect(doc.document_metadata.source_bank).toBe("memory");
        }
      }),
      { numRuns: 10 },
    );
  });

  test("assertWritableBank: chỉ 3 bank đích + tmp-mem3-*, mọi bank khác ném WritableBankError", () => {
    fc.assert(
      fc.property(fc.string(), (bank) => {
        const writable = WRITABLE_BANKS.includes(bank) || bank.startsWith(TEMP_BANK_PREFIX);
        if (writable) {
          expect(assertWritableBank(bank)).toBe(bank);
        } else {
          expect(() => assertWritableBank(bank)).toThrow(WritableBankError);
        }
      }),
      { numRuns: 300 },
    );
    expect(() => assertWritableBank("memory")).toThrow(WritableBankError);
    const w = createWriter({ baseUrl: "http://127.0.0.1:1" });
    return expect(w.deleteDocument("memory", "x")).rejects.toThrow(WritableBankError);
  });
});

// ---------------------------------------------------------------- FP-5
describe("FP-5 rollback-restores-target", () => {
  test("apply rồi rollback --migration trả bank đích về đúng danh sách document ban đầu", async () => {
    const docIdArb = fc.stringMatching(/^[a-z0-9]{1,8}$/);
    await fc.assert(
      fc.asyncProperty(
        // Doc ban đầu sinh ngẫu nhiên ĐỦ trường (tags/metadata/context/
        // event_date) để so sâu phát hiện mọi biến đổi, không chỉ id.
        fc.array(fpDocArb(fc.stringMatching(/^doc-[a-z0-9]{1,8}$/)), { minLength: 0, maxLength: 5 }),
        fc.array(docIdArb, { minLength: 1, maxLength: 4 }),
        async (initialList, transferIdsRaw) => {
          // document_id của plan luôn mem3-doc-* — không trùng doc ban đầu.
          const initialDocs = toDocMap([...new Map(initialList.map((d) => [d.id, d])).values()]);
          // Doc mem3- của migration KHÁC — rollback không được đụng.
          initialDocs["mem3-doc-cu"] = {
            ...HUMAN_DOC("mem3-doc-cu", "đợt cũ"),
            document_metadata: { migration: "mig-khac" },
            tags: ["cu"],
          };
          const seenT = new Set();
          const transferIds = transferIdsRaw.filter((id) => !seenT.has(id) && seenT.add(id));
          if (transferIds.length === 0) return;
          const fake = makeFakeHindsight({
            banks: {
              "tci-clm": { documents: { ...initialDocs } },
              "tci-pe": { documents: {} },
              ade: { documents: {} },
            },
          });
          const writer = createWriter({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl, sourceBank: "memory" });
          const reader = createReader({ baseUrl: "http://fake.local", fetchImpl: fake.fetchImpl });
          const transfers = transferIds.map((id) => ({
            key: `doc:${id}`,
            target: "tci-clm",
            documentId: `mem3-doc-${id}`,
            confidence: "cao",
            decision: null,
            item: {
              document_id: `mem3-doc-${id}`,
              content: `nội dung ${id}`,
              context: "",
              tags: ["t"],
              timestamp: "2025-01-01T00:00:00Z",
              metadata: { migration: MIGRATION, source_bank: "memory", source_id: id, source_kind: "document" },
            },
          }));
          // Tiền đề FP-5: không doc nào mang dấu đợt này trước apply.
          const beforeFull = await snapshotBankFull(reader, "tci-clm");
          expect(Object.values(beforeFull).every(
            (d) => !(d.id.startsWith("mem3-") && d.document_metadata?.migration === MIGRATION),
          )).toBe(true);

          const targetIndex = buildTargetIndex({ "tci-clm": Object.values(initialDocs) });
          const applied = await applyPlan({
            transfers, migration: MIGRATION, writer, reader, targetIndex, ...FAST,
          });
          // apply có thể skip nếu trùng — vẫn hợp lệ; miễn là không lỗi ghi đè.
          expect(applied.errors.filter((e) => /xung đột/.test(e.reason))).toHaveLength(0);

          const rb = await rollbackMigration({
            migration: MIGRATION, banks: ["tci-clm"], sourceBank: "memory",
            reader, writer, apply: true, log: () => {},
          });
          expect(rb.errors).toHaveLength(0);

          // KẾT LUẬN: TOÀN BỘ document (id + nội dung + tag + metadata +
          // retain_params) sau apply+rollback sâu bằng danh sách ban đầu —
          // doc có sẵn bị đổi bất kỳ trường nào cũng làm test fail.
          const afterFull = await snapshotBankFull(reader, "tci-clm");
          expect(afterFull).toEqual(beforeFull);
        },
      ),
      { numRuns: 40 },
    );
  });
});
