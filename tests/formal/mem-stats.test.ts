// Kiểm tính chất (property-based) của các hàm thuần trong mem/mem.py: mỗi FP trong
// formal/ được kiểm trên code thật qua tests/formal/mem_bridge.py (một tiến trình
// Python cho cả batch). Không gọi LLM, không đụng kho hay transcript thật.
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { describe, it, expect } from "vitest";
import * as fc from "fast-check";

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE = join(HERE, "mem_bridge.py");

function call<I, O>(op: string, cases: I[]): O[] {
  const out = execFileSync("python3", ["-I", BRIDGE], {
    input: JSON.stringify({ op, cases }),
    encoding: "utf-8",
  });
  return JSON.parse(out) as O[];
}

type Kind = "T" | "E" | "C" | "c";
type Gap = ["measured", number] | ["recompacted", null] | ["eof", null];

const seqArb = fc.array(fc.constantFrom<Kind>("T", "E", "C", "c"), { maxLength: 40 });
const runs = { numRuns: 40 };
const SLOW = 120_000; // mỗi lượt gọi là một tiến trình Python cho cả batch

// Mô hình tham chiếu cho một đuôi: n lượt T rồi E -> measured; T* rồi C/c -> recompacted;
// chỉ T hoặc rỗng -> eof. Dùng biểu thức chính quy để độc lập với vòng lặp trong code.
function referenceTail(tail: string): Gap {
  if (/^T*E/.test(tail)) return ["measured", tail.match(/^T*/)![0].length];
  if (/^T*[Cc]/.test(tail)) return ["recompacted", null];
  if (/^T*$/.test(tail)) return ["eof", null];
  throw new Error("không khớp mô hình: " + tail);
}

describe("mem.py formal properties", () => {
  it("FP-1 compaction-partition-total: nM + nR + nE bằng số C trong khoảng", () => {
    fc.assert(fc.property(fc.array(seqArb, { minLength: 1, maxLength: 20 }), (seqs) => {
      const outs = call<unknown, Gap[]>("compaction_gaps", seqs.map((seq) => ({ seq })));
      outs.forEach((gaps, i) => {
        const counts = { measured: 0, recompacted: 0, eof: 0 };
        for (const [k] of gaps) counts[k as keyof typeof counts] += 1;
        const inWindow = seqs[i].filter((k) => k === "C").length;
        expect(counts.measured + counts.recompacted + counts.eof).toBe(inWindow);
        expect(gaps.length).toBe(inWindow);
      });
    }), runs);
  }, SLOW);

  it("FP-2 gap-counts-nonedit-tools-before-first-edit: phân loại đúng theo đuôi, E không vào n", () => {
    fc.assert(fc.property(seqArb, (seq) => {
      const res = call<unknown, Gap[]>("compaction_gaps", [{ seq }])[0];
      let j = 0;
      for (let i = 0; i < seq.length; i++) {
        if (seq[i] !== "C") continue;
        const want = referenceTail(seq.slice(i + 1).join(""));
        expect(res[j]).toEqual(want);
        j += 1;
      }
    }), runs);
  }, SLOW);

  it("FP-4 note-rate-threshold-and-bounds: tử số ≤ mẫu số ≤ số phiên, phiên dưới 20 lượt không đổi kết quả", () => {
    const sessArb = fc.array(fc.tuple(fc.integer({ min: 0, max: 60 }), fc.boolean()), { maxLength: 30 });
    fc.assert(fc.property(fc.array(sessArb, { minLength: 1, maxLength: 10 }), (lists) => {
      const extra = lists.map((ss) => [[5, true] as [number, boolean], ...ss]);
      const extraFalse = lists.map((ss) => [[19, false] as [number, boolean], ...ss]);
      const base = call<unknown, [number, number]>("note_rate", lists.map((s) => ({ sessions: s })));
      const withLow = call<unknown, [number, number]>("note_rate", extra.map((s) => ({ sessions: s })));
      const withLowF = call<unknown, [number, number]>("note_rate", extraFalse.map((s) => ({ sessions: s })));
      base.forEach(([num, den], i) => {
        expect(num).toBeLessThanOrEqual(den);
        expect(den).toBeLessThanOrEqual(lists[i].length);
        expect(withLow[i]).toEqual([num, den]);
        expect(withLowF[i]).toEqual([num, den]);
      });
    }), runs);
  }, SLOW);

  it("FP-5 median-is-sorted-middle: trung vị là trung bình hai phần tử giữa, nằm giữa min và max", () => {
    fc.assert(fc.property(fc.array(fc.integer({ min: 0, max: 1000 }), { maxLength: 30 }), (xs) => {
      const [got] = call<unknown, number | null>("median", [{ xs }]);
      if (xs.length === 0) {
        expect(got).toBeNull();
        return;
      }
      const s = [...xs].sort((a, b) => a - b);
      const n = s.length;
      const want = (s[Math.floor((n - 1) / 2)] + s[Math.floor(n / 2)]) / 2;
      expect(got).toBeCloseTo(want, 9);
      expect(got!).toBeGreaterThanOrEqual(s[0]);
      expect(got!).toBeLessThanOrEqual(s[n - 1]);
    }), runs);
  }, SLOW);

  it("FP-6 g3-verdict-total-and-exclusive: None đúng điều kiện, và phân loại đúng với E", () => {
    const caseArb = fc.record({
      since: fc.integer({ min: 0, max: 200 }),
      until: fc.integer({ min: 1, max: 300 }),
      e: fc.option(fc.integer({ min: 0, max: 300 }), { nil: null }),
      num: fc.integer({ min: 0, max: 50 }),
      den: fc.integer({ min: 0, max: 50 }),
    });
    fc.assert(fc.property(fc.array(caseArb, { minLength: 1, maxLength: 40 }), (cases) => {
      const outs = call<unknown, string | null>("g3_verdict", cases);
      cases.forEach((c, i) => {
        const got = outs[i];
        const unmeasured = c.e === null || c.until <= c.e || c.den === 0;
        if (unmeasured) {
          expect(got).toBeNull();
          return;
        }
        expect(got).not.toBeNull();
        if (c.since < c.e!) {
          expect(got).toBe("chưa kết luận");
        } else {
          const pass = 3 * c.den <= 10 * c.num;
          expect(got).toBe(pass ? "đạt" : "chưa đạt");
        }
      });
    }), runs);
  }, SLOW);
});
