// FP-3 (graph-level-never-masks-problems) trên mem/mem.py#graph_level thật.
// Hàm Python được gọi qua tests/formal/mem_graph_bridge.py, một lần cho cả lô.
import { describe, expect, test } from "vitest";
import fc from "fast-check";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(here, "mem_graph_bridge.py");

function graphLevels(cases) {
  const out = execFileSync("python3", ["-I", BRIDGE], { input: JSON.stringify(cases), encoding: "utf8" });
  return JSON.parse(out);
}

// Đầy đủ 32 tổ hợp của năm cờ, cộng 400 mẫu ngẫu nhiên của fast-check; một lần gọi Python.
const exhaustive = Array.from({ length: 32 }, (_, m) => [0, 1, 2, 3, 4].map((k) => Boolean((m >> k) & 1)));
const sampled = fc.sample(fc.tuple(fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean(), fc.boolean()), {
  numRuns: 400,
  seed: 20261224,
});
const cases = [...exhaustive, ...sampled];
const levels = graphLevels(cases);
const rows = cases.map(([c, l, i, b, d], k) => ({ c, l, i, b, d, got: levels[k] }));

describe("FP-3 graph-level-never-masks-problems", () => {
  test("FP-3 graph-level-never-masks-problems: Match ⇔ c ∧ l ∧ ¬b ∧ ¬d", () => {
    for (const r of rows) {
      expect(r.got === "Match").toBe(r.c && r.l && !r.b && !r.d);
    }
  });

  test("FP-3 graph-level-never-masks-problems: Error ⇔ c ∧ l ∧ b, bất kể d", () => {
    for (const r of rows) {
      expect(r.got === "Error").toBe(r.c && r.l && r.b);
    }
  });

  test("FP-3 graph-level-never-masks-problems: Estimate ⇔ c ∧ ¬l ∧ ¬i", () => {
    for (const r of rows) {
      expect(r.got === "Estimate").toBe(r.c && !r.l && !r.i);
    }
  });

  test("FP-3 graph-level-never-masks-problems: c = sai thì luôn Unknown", () => {
    for (const r of rows.filter((r) => !r.c)) {
      expect(r.got).toBe("Unknown");
    }
  });

  test("FP-3 graph-level-never-masks-problems: mỗi tổ hợp cho đúng một mức thuộc tập đã biết", () => {
    for (const r of rows) {
      expect(["Error", "Drift", "Match", "Unknown", "Estimate"]).toContain(r.got);
    }
  });
});
