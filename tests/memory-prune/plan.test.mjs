// Tests thuần cho memory-prune/plan.mjs và report.mjs (không mạng). Nội dung BỊA.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  planAction,
  parseDecisions,
  buildPlan,
  computeRemoval,
  stableStringify,
  verifyPlanIntegrity,
  ACTION,
  PlanError,
  DecisionError,
} from "../../memory-prune/plan.mjs";
import { normalizeMemoryRecord, BankNotAllowedError } from "../../memory-prune/hindsight-memories.mjs";
import { estimateRemainingRatio, classifierBounds, sampleMarginPp, estimates } from "../../memory-prune/report.mjs";
import { RULESET_VERSION, RULESET_HASH } from "../../memory-prune/classify.mjs";

const TAM = "Ngày 02/02/2026, mục giả đang chờ xác nhận.";
const BEN = "Quy ước giả: không được đổi tên trường mẫu.";
const BEN_OBS = "Cột mẫu giả có kiểu chuỗi cố định.";
const RULESET = { version: RULESET_VERSION, hash: RULESET_HASH };

function rec(id, type, text, extra = {}) {
  return normalizeMemoryRecord({ id, type, text, context: null, state: "valid", ...extra }, { source: "list" });
}

// ------------------------------------------------------------ FP-1 (bản kiểm tra hữu hạn)
describe("planAction khớp FP-1", () => {
  const kinds = ["fact", "observation"];
  const labels = ["tam", "ben", "khong-chac"];
  const decisions = [null, "giu", "tat", "tat-ke-ca-observation"];
  const oks = [true, false];
  const cases = [];
  for (const kind of kinds) for (const label of labels) for (const decision of decisions) for (const ok of oks) {
    cases.push({ kind, label, decision, ok });
  }

  it("isInval ⇔ fact ∧ ¬giu ∧ (tatKe ∨ ok ∧ (tam ∨ tat))", () => {
    for (const c of cases) {
      const inval = planAction(c) === ACTION.INVALIDATE;
      const expected =
        c.kind === "fact" &&
        c.decision !== "giu" &&
        (c.decision === "tat-ke-ca-observation" || (c.ok && (c.label === "tam" || c.decision === "tat")));
      assert.equal(inval, expected, JSON.stringify(c));
    }
  });

  it("invalidate với quyết định khác tat-ke-ca-observation thì ok phải true", () => {
    for (const c of cases) {
      if (planAction(c) === ACTION.INVALIDATE && c.decision !== "tat-ke-ca-observation") {
        assert.equal(c.ok, true, JSON.stringify(c));
      }
    }
  });

  it("không quyết định + nhãn ben/khong-chac thì không bao giờ invalidate", () => {
    for (const c of cases) {
      if (c.decision === null && c.label !== "tam") {
        assert.notEqual(planAction(c), ACTION.INVALIDATE, JSON.stringify(c));
      }
    }
  });

  it("observation không bao giờ invalidate", () => {
    for (const c of cases) {
      if (c.kind === "observation") assert.notEqual(planAction(c), ACTION.INVALIDATE);
    }
  });
});

// ------------------------------------------------------------ quyết định
describe("parseDecisions (REQ-3)", () => {
  it("nhận đúng ba giá trị", () => {
    const m = parseDecisions({
      "tci-pe/a": "giu",
      "tci-clm/b": "tat",
      "mem5-thu-x1/c": "tat-ke-ca-observation",
    });
    assert.equal(m.get("tci-pe/a"), "giu");
    assert.equal(m.size, 3);
  });

  it("gom mọi lỗi: khoá sai dạng, bank lạ, giá trị lạ", () => {
    assert.throws(
      () => parseDecisions({ "tci-pe": "giu", "memory/x": "giu", "tci-pe/y": "xoa", "tci-pe/z": "Giu" }),
      (err) => {
        assert.ok(err instanceof DecisionError);
        assert.equal(err.problems.length, 4);
        return true;
      },
    );
  });

  it("không phải object JSON thì từ chối", () => {
    assert.throws(() => parseDecisions(["tci-pe/a"]), DecisionError);
    assert.throws(() => parseDecisions(null), DecisionError);
    assert.throws(() => parseDecisions("giu"), DecisionError);
  });
});

// ------------------------------------------------------------ lập kế hoạch
describe("buildPlan (REQ-3)", () => {
  const base = () => [
    {
      bank: "tci-pe",
      memories: [
        rec("f1", "world", TAM),
        rec("f2", "world", TAM),
        rec("f3", "world", BEN),
        rec("o1", "observation", TAM, { source_memory_ids: ["f1"] }),
        rec("o2", "observation", BEN_OBS, { source_memory_ids: ["f2"] }),
        rec("o3", "observation", TAM, { source_memory_ids: ["f1", "f3"] }),
      ],
    },
  ];
  const mk = (decisions = new Map()) =>
    buildPlan({ banks: base(), decisions, ruleset: RULESET, batch: "mem5-t", createdAt: "t" });
  const byId = (plan, id) => plan.items.find((i) => i.id === id);

  it("tam qua chốt -> invalidate; tam chưa qua -> blocked; ben -> keep", () => {
    const p = mk();
    assert.equal(byId(p, "f1").action, "invalidate");
    assert.equal(byId(p, "f2").action, "blocked");
    assert.equal(byId(p, "f3").action, "keep");
    assert.equal(byId(p, "o1").action, "keep");
  });

  it("'tat' trên fact có observation không phải tam -> blocked", () => {
    const p = mk(new Map([["tci-pe/f2", "tat"]]));
    assert.equal(byId(p, "f2").action, "blocked");
    assert.equal(byId(p, "f2").decision, "tat");
  });

  it("'tat' trên fact ben mà mọi phụ thuộc là tam -> invalidate (qua chốt)", () => {
    const p = mk(new Map([["tci-pe/f3", "tat"]]));
    assert.equal(byId(p, "f3").action, "invalidate");
  });

  it("'giu' luôn thắng", () => {
    const p = mk(new Map([["tci-pe/f1", "giu"]]));
    assert.equal(byId(p, "f1").action, "keep");
  });

  it("'tat-ke-ca-observation' vượt chốt và ghi đúng observation không phải tam đã duyệt", () => {
    const p = mk(new Map([["tci-pe/f2", "tat-ke-ca-observation"]]));
    const it = byId(p, "f2");
    assert.equal(it.action, "invalidate");
    assert.deepEqual(
      it.approved_observations.map((o) => [o.id, o.label, typeof o.fingerprint]),
      [["o2", "ben", "string"]],
    );
  });

  it("'tat-ke-ca-observation' không có observation không phải tam thì danh sách duyệt rỗng", () => {
    const p = mk(new Map([["tci-pe/f1", "tat-ke-ca-observation"]]));
    assert.deepEqual(byId(p, "f1").approved_observations, []);
  });

  it("quyết định trỏ observation bị từ chối", () => {
    assert.throws(
      () => mk(new Map([["tci-pe/o1", "tat"]])),
      (err) => err instanceof PlanError && /trỏ observation/.test(err.problems[0]),
    );
  });

  it("quyết định trỏ id không tồn tại hoặc bank không thuộc lần chạy", () => {
    assert.throws(() => mk(new Map([["tci-pe/khong-co", "giu"]])), PlanError);
    assert.throws(() => mk(new Map([["tci-clm/f1", "giu"]])), (err) => /không thuộc lần chạy/.test(err.problems[0]));
  });

  it("từ chối bank ngoài danh sách trước khi lập", () => {
    assert.throws(
      () => buildPlan({ banks: [{ bank: "memory", memories: [] }], ruleset: RULESET, batch: "b", createdAt: "t" }),
      BankNotAllowedError,
    );
  });

  it("observation thiếu source_memory_ids: không lập được", () => {
    const m = normalizeMemoryRecord({ id: "ox", type: "observation", text: "x" });
    assert.throws(
      () => buildPlan({ banks: [{ bank: "tci-pe", memories: [m] }], ruleset: RULESET, batch: "b", createdAt: "t" }),
      PlanError,
    );
  });

  it("kế hoạch có phiên bản, băm bộ luật, và không chứa nội dung", () => {
    const p = mk();
    assert.equal(p.ruleset.version, RULESET_VERSION);
    assert.equal(p.ruleset.hash, RULESET_HASH);
    const json = JSON.stringify(p);
    assert.ok(!json.includes("mục giả đang chờ"));
    assert.ok(!json.includes("không được đổi tên"));
  });

  it("mã toàn vẹn: đúng khi chưa sửa, sai sau khi sửa một trường", () => {
    const p = mk();
    assert.equal(verifyPlanIntegrity(p), true);
    const tampered = JSON.parse(JSON.stringify(p));
    tampered.items.find((i) => i.id === "f2").action = "invalidate";
    assert.equal(verifyPlanIntegrity(tampered), false);
    const noSeal = { ...p };
    delete noSeal.integrity;
    assert.equal(verifyPlanIntegrity(noSeal), false);
  });

  it("stableStringify không phụ thuộc thứ tự khoá", () => {
    assert.equal(stableStringify({ b: 1, a: [2, { d: 1, c: 2 }] }), stableStringify({ a: [2, { c: 2, d: 1 }], b: 1 }));
  });
});

// ------------------------------------------------------------ R_lo, R_hi
describe("computeRemoval (REQ-4)", () => {
  it("fact bị tắt + observation cắt hoàn toàn = R_lo; thêm cắt một phần = R_hi", () => {
    const memories = [
      rec("f1", "world", TAM),
      rec("f2", "world", TAM),
      rec("f3", "world", BEN),
      rec("oa", "observation", TAM, { source_memory_ids: ["f1"] }),
      rec("ob", "observation", TAM, { source_memory_ids: ["f1", "f3"] }),
      rec("oc", "observation", TAM, { source_memory_ids: ["f2", "f3"] }),
    ];
    const p = buildPlan({ banks: [{ bank: "tci-pe", memories }], ruleset: RULESET, batch: "b", createdAt: "t" });
    const r = computeRemoval(p.items);
    // f1: phụ thuộc oa, ob (đều tam) -> invalidate. f2: phụ thuộc oc (tam) -> invalidate.
    // f3: ben, không quyết định -> keep.
    // oa chỉ có nguồn f1 (bị tắt) -> cắt hoàn toàn. ob, oc mỗi cái còn một nguồn ben -> cắt một phần.
    assert.equal(r.invalidatedFacts.size, 2);
    assert.equal(r.cutObservations.length, 1);
    assert.equal(r.partialObservations, 2);
    assert.equal(r.rLo, 3);
    assert.equal(r.rHi, 5);
  });

  it("observation không có nguồn bị tắt không tính", () => {
    const memories = [rec("f3", "world", BEN), rec("ox", "observation", TAM, { source_memory_ids: ["f3"] })];
    const p = buildPlan({ banks: [{ bank: "tci-pe", memories }], ruleset: RULESET, batch: "b", createdAt: "t" });
    const r = computeRemoval(p.items);
    assert.equal(r.rLo, 0);
    assert.equal(r.rHi, 0);
  });
});

// ------------------------------------------------------------ công thức ước tính (REQ-4)
describe("estimateRemainingRatio và classifierBounds (số học)", () => {
  it("theo mốc: max(0, bN − R) / (N − R) tại R_lo và R_hi", () => {
    // N=100, b·N=38
    assert.ok(Math.abs(estimateRemainingRatio({ n: 100, transient: 38, removed: 10 }) - 28 / 90) < 1e-12);
    assert.ok(Math.abs(estimateRemainingRatio({ n: 100, transient: 38, removed: 20 }) - 18 / 80) < 1e-12);
  });

  it("chặn dưới 0: bỏ nhiều hơn số tạm thì tỷ lệ là 0, không âm", () => {
    assert.equal(estimateRemainingRatio({ n: 100, transient: 38, removed: 50 }), 0);
    assert.equal(estimateRemainingRatio({ n: 100, transient: 0, removed: 5 }), 0);
  });

  it("mẫu số không dương -> null, không chia cho 0", () => {
    assert.equal(estimateRemainingRatio({ n: 10, transient: 4, removed: 10 }), null);
    assert.equal(estimateRemainingRatio({ n: 10, transient: 4, removed: 12 }), null);
  });

  it("bỏ thêm mục tạm không làm tăng tỷ lệ (đơn điệu trên mẫu)", () => {
    let prev = Infinity;
    for (let r = 0; r < 60; r++) {
      const v = estimateRemainingRatio({ n: 100, transient: 38, removed: r });
      assert.ok(v <= prev + 1e-12);
      prev = v;
    }
  });

  it("theo bộ phân loại: cận dưới và cận trên", () => {
    const b = classifierBounds({ tamRemaining: 12, khongChacRemaining: 5, denom: 60 });
    assert.ok(Math.abs(b.lower - 0.2) < 1e-12);
    assert.ok(Math.abs(b.upper - 17 / 60) < 1e-12);
    assert.equal(classifierBounds({ tamRemaining: 1, khongChacRemaining: 0, denom: 0 }), null);
  });

  it("cỡ mẫu 100 ở mốc 38%: nửa khoảng khoảng 9,5 điểm phần trăm", () => {
    const m = sampleMarginPp({ p: 0.38, n: 100 });
    assert.ok(m > 9.4 && m < 9.6, String(m));
  });
});

describe("estimates trên kế hoạch", () => {
  it("số còn lại khớp N − R_lo và nhãn còn lại không đếm mục đã bỏ", () => {
    const memories = [
      rec("f1", "world", TAM),
      rec("f2", "world", BEN),
      rec("oa", "observation", TAM, { source_memory_ids: ["f1"] }),
    ];
    const p = buildPlan({ banks: [{ bank: "tci-pe", memories }], ruleset: RULESET, batch: "b", createdAt: "t" });
    const e = estimates(p, { baselinePct: 38 });
    assert.equal(e.n_valid, 3);
    assert.equal(e.r_lo, 2); // f1 bị tắt, oa bị cắt
    assert.equal(e.remaining_valid, 1);
    assert.equal(e.tam_remaining, 0);
    assert.equal(e.khong_chac_remaining, 0);
    assert.equal(e.by_classifier.lower, 0);
  });

  it("baselinePct ngoài [0,100] thì ném lỗi", () => {
    const p = buildPlan({ banks: [{ bank: "tci-pe", memories: [] }], ruleset: RULESET, batch: "b", createdAt: "t" });
    assert.throws(() => estimates(p, { baselinePct: 101 }), RangeError);
  });
});
