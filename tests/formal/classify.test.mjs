// Tests cho memory-migrate/classify.mjs — run index và item đều là dữ liệu bịa.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  classifyItem,
  loadRunIndex,
  normalizeProjectName,
  projectToBank,
  TARGET_BANKS,
} from "../../memory-migrate/classify.mjs";

let runsDir;
let emptyDir;
let brokenDir;
let index; // { runs, warnings, outOfScopeNames }

function runJson(id, projectNames) {
  return JSON.stringify({
    id,
    targets: projectNames.map((projectName) => ({ projectName })),
  });
}

beforeAll(async () => {
  runsDir = await mkdtemp(join(tmpdir(), "mem3-runs-"));
  await writeFile(join(runsDir, "ade-aaaa1111-bbbbb.json"), runJson("ade-aaaa1111-bbbbb", ["TCI_CLM"]));
  await writeFile(join(runsDir, "ade-cccc2222-ddddd.json"), runJson("ade-cccc2222-ddddd", ["TCI_PE"]));
  await writeFile(join(runsDir, "ade-eeee3333-fffff.json"), runJson("ade-eeee3333-fffff", ["ade"]));
  await writeFile(join(runsDir, "ade-gggg4444-hhhhh.json"), runJson("ade-gggg4444-hhhhh", ["TCI_Rattle"]));
  await writeFile(join(runsDir, "ade-iiii5555-jjjjj.json"), runJson("ade-iiii5555-jjjjj", ["tci_pe"])); // biến thể thường/gạch dưới
  await writeFile(join(runsDir, "_queue.json"), JSON.stringify({ paused: false })); // không phải run

  emptyDir = await mkdtemp(join(tmpdir(), "mem3-runs-empty-"));
  brokenDir = await mkdtemp(join(tmpdir(), "mem3-runs-broken-"));
  await writeFile(join(brokenDir, "ade-bad1-xxxxx.json"), "{ json hỏng !!!");
  await writeFile(join(brokenDir, "ade-good1-yyyyy.json"), runJson("ade-good1-yyyyy", ["TCI_CLM"]));

  index = await loadRunIndex(runsDir);
});

afterAll(async () => {
  await rm(runsDir, { recursive: true, force: true });
  await rm(emptyDir, { recursive: true, force: true });
  await rm(brokenDir, { recursive: true, force: true });
});

describe("loadRunIndex", () => {
  it("nạp projectName từ targets[], bỏ qua file không phải run", () => {
    expect(index.runs.size).toBe(5);
    expect([...index.runs.get("ade-aaaa1111-bbbbb")]).toEqual(["TCI_CLM"]);
    expect(index.outOfScopeNames.has("tci-rattle")).toBe(true);
    expect(index.warnings).toEqual([]);
  });

  it("thư mục thiếu -> warnings, runs rỗng", async () => {
    const { runs, warnings } = await loadRunIndex(join(tmpdir(), "mem3-khong-ton-tai-xyz"));
    expect(runs.size).toBe(0);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it("thư mục trống -> warnings", async () => {
    const { runs, warnings } = await loadRunIndex(emptyDir);
    expect(runs.size).toBe(0);
    expect(warnings.length).toBeGreaterThan(0);
  });

  it("file JSON hỏng -> cảnh báo nhưng file tốt vẫn nạp", async () => {
    const { runs, warnings, outOfScopeNames } = await loadRunIndex(brokenDir);
    expect(runs.get("ade-good1-yyyyy")).toBeDefined();
    expect(warnings.some((w) => w.includes("hỏng"))).toBe(true);
    expect(outOfScopeNames instanceof Set).toBe(true);
  });
});

describe("projectToBank / normalizeProjectName", () => {
  it("ánh xạ hoa thường và _/- về đúng bank", () => {
    expect(projectToBank("TCI_CLM")).toBe("tci-clm");
    expect(projectToBank("tci-clm")).toBe("tci-clm");
    expect(projectToBank("TCI_PE")).toBe("tci-pe");
    expect(projectToBank("tci_pe")).toBe("tci-pe");
    expect(projectToBank("ade")).toBe("ade");
    expect(projectToBank("ADE")).toBe("ade");
    expect(projectToBank("TCI_Rattle")).toBeNull();
    expect(projectToBank("ai-infra")).toBeNull();
  });
});

describe("classifyItem — bằng chứng mạnh", () => {
  it("mã run ADE trong nội dung -> đích theo projectName của run", () => {
    const r = classifyItem(
      { content: "run ade-aaaa1111-bbbbb đã sửa xong phần claim", context: "", tags: [] },
      index,
    );
    expect(r.target).toBe("tci-clm");
    expect(r.confidence).toBe("cao");
  });

  it("'ADE ade-aaaa1111-bbbbb' (có khoảng trắng) vẫn bắt được run id thật", () => {
    const r = classifyItem(
      { content: "ADE ade-aaaa1111-bbbbb ghi chú", context: "", tags: [] },
      index,
    );
    expect(r.evidence.runs).toContain("ade-aaaa1111-bbbbb");
    expect(r.target).toBe("tci-clm");
  });

  it("tag chứa riêng mã run cũng bắt được", () => {
    const r = classifyItem(
      { content: "x", context: "", tags: ["ade", "ade-aaaa1111-bbbbb"] },
      index,
    );
    expect(r.evidence.runs).toContain("ade-aaaa1111-bbbbb");
    expect(r.target).toBe("tci-clm");
  });

  it("tag ade + claim-service -> tci-clm, KHÔNG phải ade", () => {
    const r = classifyItem(
      { content: "ghi chú về deploy-order", context: "claim-service", tags: ["ade", "claim-service", "escs"] },
      index,
    );
    expect(r.target).toBe("tci-clm");
    expect(r.confidence).toBe("cao");
  });

  it("tag vai trò ade-* đơn thuần không phải bằng chứng cho ade", () => {
    const r = classifyItem(
      { content: "executor ghi nhận việc gì đó", context: "ade-executor webapp", tags: ["ade", "ade-executor"] },
      index,
    );
    expect(r.target).toBeNull();
    expect(r.confidence).toBe("thap");
  });

  it("run của dự án ade -> ade", () => {
    const r = classifyItem(
      { content: "run ade-eeee3333-fffff polish UI", context: "", tags: [] },
      index,
    );
    expect(r.target).toBe("ade");
    expect(r.confidence).toBe("cao");
  });

  it("projectName biến thể tci_pe vẫn về tci-pe", () => {
    const r = classifyItem(
      { content: "run ade-iiii5555-jjjjj xong", context: "", tags: [] },
      index,
    );
    expect(r.target).toBe("tci-pe");
    expect(r.confidence).toBe("cao");
  });
});

describe("classifyItem — từ khoá tag/context theo token", () => {
  it("tag project:TCI_CLM (hoa thường) -> tci-clm cao", () => {
    const r = classifyItem(
      { content: "nội dung chung chung", context: "", tags: ["project:TCI_CLM"] },
      index,
    );
    expect(r.target).toBe("tci-clm");
    expect(r.confidence).toBe("cao");
  });

  it("context chứa tskt -> tci-pe", () => {
    const r = classifyItem(
      { content: "ghi nhận phân quyền", context: "tskt phan-quyen", tags: ["TSKT"] },
      index,
    );
    expect(r.target).toBe("tci-pe");
    expect(r.confidence).toBe("cao");
  });

  it("'OAuth scopes' KHÔNG khớp 'opes' -> không phải tci-clm", () => {
    const r = classifyItem(
      { content: "cấu hình OAuth scopes cho app", context: "", tags: [] },
      index,
    );
    expect(r.confidence).toBe("thap");
    expect(r.target).toBeNull();
  });

  it("'tci performance' KHÔNG khớp 'tci-pe'", () => {
    const r = classifyItem(
      { content: "đo tci performance của pipeline", context: "", tags: [] },
      index,
    );
    expect(r.confidence).toBe("thap");
    expect(r.target).toBeNull();
  });

  it("tags ['tci','pe'] rời nhau KHÔNG tạo 'tci-pe'", () => {
    const r = classifyItem(
      { content: "x", context: "", tags: ["tci", "pe"] },
      index,
    );
    expect(r.confidence).toBe("thap");
    expect(r.target).toBeNull();
  });
});

describe("classifyItem — dự án ngoài phạm vi", () => {
  it("tag project:TCI_Rattle + context claim-service -> thap (xung đột)", () => {
    const r = classifyItem(
      { content: "x", context: "claim-service", tags: ["project:TCI_Rattle"] },
      index,
    );
    expect(r.confidence).toBe("thap");
    expect(r.target).toBeNull();
  });

  it("nội dung chỉ nhắc tci-rattle + tag tci-clm -> thap", () => {
    const r = classifyItem(
      { content: "so sánh với tci-rattle", context: "", tags: ["tci-clm"] },
      index,
    );
    expect(r.confidence).toBe("thap");
    expect(r.target).toBeNull();
    expect(r.evidence.outOfScope.length).toBeGreaterThan(0);
  });
});

describe("classifyItem — bằng chứng yếu / không chắc", () => {
  it("chỉ từ khoá trong nội dung -> vua", () => {
    const r = classifyItem(
      { content: "sửa module tci-pe phần seed", context: "", tags: [] },
      index,
    );
    expect(r.target).toBe("tci-pe");
    expect(r.confidence).toBe("vua");
  });

  it("không có bằng chứng -> thap, target null", () => {
    const r = classifyItem({ content: "lorem ipsum dolor", context: "", tags: [] }, index);
    expect(r.target).toBeNull();
    expect(r.confidence).toBe("thap");
  });

  it("context tci-clm, nội dung chỉ nhắc tci-pe -> thap", () => {
    const r = classifyItem(
      { content: "port logic từ tci-pe sang đây", context: "claim-service", tags: [] },
      index,
    );
    expect(r.confidence).toBe("thap");
    expect(r.target).toBeNull();
  });

  it("context tci-clm, nội dung nhắc CẢ tci-clm lẫn tci-pe -> vẫn cao", () => {
    const r = classifyItem(
      { content: "so sánh cách tci-clm và tci-pe xử lý seed", context: "claim-service", tags: [] },
      index,
    );
    expect(r.confidence).toBe("cao");
    expect(r.target).toBe("tci-clm");
  });

  it("bằng chứng mạnh về hai dự án -> thap", () => {
    const r = classifyItem(
      { content: "x", context: "claim-service", tags: ["tci-pe"] },
      index,
    );
    expect(r.confidence).toBe("thap");
    expect(r.target).toBeNull();
  });

  it("mã run không tra được không tính là bằng chứng", () => {
    const r = classifyItem(
      { content: "run ade-khongco-1 xong", context: "", tags: [] },
      index,
    );
    expect(r.confidence).toBe("thap");
    expect(r.evidence.unresolvedRuns).toContain("ade-khongco-1");
  });

  it("run thuộc dự án ngoài phạm vi -> thap", () => {
    const r = classifyItem(
      { content: "run ade-gggg4444-hhhhh ghi chú", context: "", tags: [] },
      index,
    );
    expect(r.confidence).toBe("thap");
    expect(r.target).toBeNull();
    expect(r.evidence.outOfScope).toContain("TCI_Rattle");
  });
});

describe("classifyItem — thiếu ade-runs vẫn chạy", () => {
  it("runIndex rỗng: phân loại theo tag/context, run id thành unresolved", async () => {
    const empty = await loadRunIndex(join(tmpdir(), "mem3-khong-ton-tai-xyz"));
    expect(empty.warnings.length).toBeGreaterThan(0);
    const r = classifyItem(
      { content: "run ade-aaaa1111-bbbbb + claim-service", context: "claim-service", tags: [] },
      empty,
    );
    // tag/context vẫn đủ bằng chứng mạnh -> cao dù không tra được run
    expect(r.target).toBe("tci-clm");
    expect(r.confidence).toBe("cao");
    expect(r.evidence.unresolvedRuns).toContain("ade-aaaa1111-bbbbb");
  });
});

describe("TARGET_BANKS", () => {
  it("chỉ gồm ba đích", () => {
    expect([...TARGET_BANKS].sort()).toEqual(["ade", "tci-clm", "tci-pe"]);
  });
});
