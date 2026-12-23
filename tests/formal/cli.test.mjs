// Test CLI end-to-end với fake Hindsight: chạy thử phải chỉ GET, ghi plan+report.
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, readFile, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeHindsight } from "../memory-migrate/fake-hindsight-http.mjs";

const execFileP = promisify(execFile);
const CLI = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "memory-migrate.mjs");

let fake, runsDir, outDir;

beforeAll(async () => {
  fake = await startFakeHindsight({
    banks: {
      memory: {
        documents: {
          d1: {
            id: "d1", original_text: "Quyết định kiến trúc TCI_CLM về claim service",
            created_at: "2025-03-01T10:00:00+00:00",
            retain_params: { context: "project:TCI_CLM", event_date: "2025-02-01T00:00:00Z" },
            document_metadata: { ghi_chu: "x" }, tags: ["tci-clm"],
          },
          d2: {
            id: "d2", original_text: "ghi nhớ không rõ dự án",
            created_at: "2025-03-02T10:00:00+00:00",
            retain_params: { context: "" }, document_metadata: {}, tags: [],
          },
        },
        operations: {
          o1: {
            id: "o1", operation_id: "o1", status: "failed", operation_type: "retain",
            created_at: "2025-03-03T10:00:00+00:00",
            task_payload: { contents: [{ content: "nội dung op về tci-pe deploy", context: "project:TCI_PE", tags: ["tci-pe"], event_date: null, metadata: { m: "1" } }] },
          },
        },
      },
      "tci-clm": { documents: {}, operations: {} },
      "tci-pe": { documents: {}, operations: {} },
      // 'ade' cố tình thiếu -> CLI phải báo 'sẽ tạo', vẫn chỉ GET
    },
  });
  runsDir = await mkdtemp(join(tmpdir(), "mem3-runs-"));
  outDir = await mkdtemp(join(tmpdir(), "mem3-out-"));
});
afterAll(() => fake.close());

describe("CLI chạy thử", () => {
  it("chỉ phát GET, ghi plan JSON + report Markdown, exit 0", async () => {
    const { stdout } = await execFileP("node", [
      CLI,
      "--base-url", fake.url,
      "--ade-runs-dir", runsDir,
      "--out-dir", outDir,
      "--migration", "mem-mem3-cli-test",
    ], { timeout: 30000 });

    const writes = fake.requests.filter((r) => r.method !== "GET");
    expect(writes).toHaveLength(0);

    expect(stdout).toContain("chạy thử");
    expect(stdout).toContain("transfer=");
    expect(stdout).toContain("plan-");
    expect(stdout).toContain("--apply --plan");
    // REQ-1: stdout in một dòng cho MỌI mục — key, đích, confidence, action
    expect(stdout).toContain("doc:d1");
    expect(stdout).toContain("doc:d2");
    expect(stdout).toContain("op:o1");
    const lineD1 = stdout.split("\n").find((l) => l.includes("doc:d1"));
    expect(lineD1).toContain("tci-clm");
    expect(lineD1).toContain("cao");
    expect(lineD1).toContain("transfer");
    const lineD2 = stdout.split("\n").find((l) => l.includes("doc:d2"));
    expect(lineD2).toContain("stay");

    const files = await readdir(outDir);
    const planFile = files.find((f) => f.startsWith("plan-") && f.endsWith(".json"));
    const reportFile = files.find((f) => f.startsWith("report-") && f.endsWith(".md"));
    expect(planFile).toBeTruthy();
    expect(reportFile).toBeTruthy();

    const plan = JSON.parse(await readFile(join(outDir, planFile), "utf8"));
    expect(plan.migration).toBe("mem-mem3-cli-test");
    expect(plan.source_bank).toBe("memory");
    expect(plan.items).toHaveLength(3);
    // plan KHÔNG chứa nội dung ký ức
    expect(JSON.stringify(plan)).not.toContain("Quyết định kiến trúc");
    const byKey = Object.fromEntries(plan.items.map((i) => [i.key, i]));
    expect(byKey["doc:d1"].action).toBe("transfer");
    expect(byKey["doc:d1"].target).toBe("tci-clm");
    expect(byKey["doc:d2"].action).toBe("stay"); // không đủ chắc chắn -> ở lại memory
    expect(byKey["op:o1"].action).toBe("transfer");
    expect(byKey["op:o1"].target).toBe("tci-pe");
    expect(byKey["doc:d1"].timestamp).toBe("2025-02-01T00:00:00Z"); // event_date nguyên chuỗi
    // REQ-1: plan JSON ghi lý do phân loại của classifier
    expect(Array.isArray(byKey["doc:d1"].reasons)).toBe(true);
    expect(byKey["doc:d1"].reasons.length).toBeGreaterThan(0);
    expect(byKey["doc:d1"].reasons.join(" ")).toMatch(/tci-clm|TCI_CLM|project/i);

    const report = await readFile(join(outDir, reportFile), "utf8");
    expect(report).toContain("## Mục không chắc chắn");
    expect(report).toContain("doc:d2");
    // REQ-1: bảng chắc chắn có cột confidence và lý do phân loại không rỗng
    const certainRow = report.split("\n").find((l) => l.includes("doc:d1") && l.includes("transfer"));
    expect(certainRow).toContain("cao");
    expect(certainRow).not.toMatch(/\|\s*\|\s*\|/); // không còn ô lý do trống
  });

  it("--decisions chuyển mục stay -> transfer", async () => {
    const decDir = await mkdtemp(join(tmpdir(), "mem3-dec-"));
    const decFile = join(decDir, "decisions.json");
    const { writeFile } = await import("node:fs/promises");
    await writeFile(decFile, JSON.stringify({ "doc:d2": "ade" }));
    const { stdout } = await execFileP("node", [
      CLI,
      "--base-url", fake.url,
      "--ade-runs-dir", runsDir,
      "--out-dir", outDir,
      "--decisions", decFile,
      "--migration", "mem-mem3-cli-test2",
    ], { timeout: 30000 });
    expect(fake.requests.filter((r) => r.method !== "GET")).toHaveLength(0);
    expect(stdout).toContain("transfer=");
    const files = (await readdir(outDir)).filter((f) => f.startsWith("plan-") && f.endsWith(".json"));
    const plans = await Promise.all(files.map(async (f) => JSON.parse(await readFile(join(outDir, f), "utf8"))));
    const plan = plans.find((p) => p.migration === "mem-mem3-cli-test2");
    expect(plan).toBeTruthy();
    const d2 = plan.items.find((i) => i.key === "doc:d2");
    expect(d2.action).toBe("transfer");
    expect(d2.target).toBe("ade");
  });

  it("--apply tôn trọng decisions 'keep' thêm SAU khi lập plan (review cycle 1)", async () => {
    const { writeFile } = await import("node:fs/promises");
    // Plan mem-mem3-cli-test đã có từ test đầu: doc:d1 transfer->tci-clm,
    // op:o1 transfer->tci-pe, doc:d2 stay.
    const files = (await readdir(outDir)).filter((f) => f.startsWith("plan-") && f.endsWith(".json"));
    const plans = await Promise.all(files.map(async (f) => JSON.parse(await readFile(join(outDir, f), "utf8"))));
    const plan = plans.find((p) => p.migration === "mem-mem3-cli-test");
    expect(plan).toBeTruthy();
    // tìm đúng file của plan đó
    let planFile = null;
    for (const f of files) {
      const p = JSON.parse(await readFile(join(outDir, f), "utf8"));
      if (p.migration === "mem-mem3-cli-test") { planFile = join(outDir, f); break; }
    }
    expect(planFile).toBeTruthy();

    // Người dùng sửa decisions SAU plan: giữ doc:d1 lại memory.
    const decFile = join(outDir, "dec-keep.json");
    await writeFile(decFile, JSON.stringify({ "doc:d1": "keep" }));

    const before = fake.requests.length;
    await execFileP("node", [
      CLI, "--apply", "--plan", planFile,
      "--decisions", decFile,
      "--base-url", fake.url,
      "--ade-runs-dir", runsDir,
      "--target-prefix", "tmp-mem3-",
      "--skip-backup", "--yes",
      "--out-dir", outDir,
    ], { timeout: 30000 });

    const posts = fake.requests.slice(before).filter((r) => r.method === "POST" && r.path.endsWith("/memories"));
    // op:o1 vẫn transfer; doc:d1 bị keep -> KHÔNG POST nào cho nó.
    expect(posts).toHaveLength(1);
    expect(posts[0].body.items[0].document_id).toBe("mem3-op-o1");
    // bank tmp-mem3-tci-clm không được tạo/ghi cho doc:d1
    const clmDocs = await (await import("../../memory-migrate/hindsight-reader.mjs"))
      .createReader({ baseUrl: fake.url }).listAllDocuments("tmp-mem3-tci-clm").catch(() => []);
    expect(clmDocs.find((d) => d.id === "mem3-doc-d1")).toBeUndefined();
    // op:o1 đã ghi vào tmp-mem3-tci-pe
    const peDocs = await (await import("../../memory-migrate/hindsight-reader.mjs"))
      .createReader({ baseUrl: fake.url }).listAllDocuments("tmp-mem3-tci-pe");
    expect(peDocs.some((d) => d.id === "mem3-op-o1")).toBe(true);
  });

  it("bank nguồn thiếu -> exit khác 0, thông báo rõ", async () => {
    await expect(execFileP("node", [
      CLI, "--base-url", fake.url, "--source-bank", "khong-co",
      "--ade-runs-dir", runsDir, "--out-dir", outDir,
    ], { timeout: 30000 })).rejects.toMatchObject({ code: 2 });
  });

  it("REQ-2: decisions giá trị sai ('Keep') hoặc khoá lạ -> từ chối, exit 2", async () => {
    const { writeFile } = await import("node:fs/promises");
    const badVal = join(outDir, "dec-badval.json");
    await writeFile(badVal, JSON.stringify({ "doc:d1": "Keep" }));
    const reqBefore = fake.requests.length;
    await expect(execFileP("node", [
      CLI, "--base-url", fake.url, "--ade-runs-dir", runsDir,
      "--out-dir", outDir, "--decisions", badVal,
    ], { timeout: 30000 })).rejects.toMatchObject({ code: 2 });

    const badKey = join(outDir, "dec-badkey.json");
    await writeFile(badKey, JSON.stringify({ "doc:khong-ton-tai": "keep" }));
    await expect(execFileP("node", [
      CLI, "--base-url", fake.url, "--ade-runs-dir", runsDir,
      "--out-dir", outDir, "--decisions", badKey,
    ], { timeout: 30000 })).rejects.toMatchObject({ code: 2 });
    // vẫn không request ghi nào TRONG hai lần chạy này
    expect(fake.requests.slice(reqBefore).filter((r) => r.method !== "GET")).toHaveLength(0);
  });
});

describe("CLI rollback positional", () => {
  it("REQ-6: 'rollback --migration' chạy dry-run liệt kê doc, không ghi; --apply chỉ xoá doc của migration đó", async () => {
    // seed bank đích với doc của migration mem-x + doc migration khác + doc người
    const f = await startFakeHindsight({
      banks: {
        memory: { documents: {}, operations: {} },
        "tci-clm": {
          documents: {
            "mem3-doc-a": { id: "mem3-doc-a", original_text: "a", created_at: "2025-01-01T00:00:00+00:00", document_metadata: { migration: "mem-x" } },
            "mem3-doc-b": { id: "mem3-doc-b", original_text: "b", created_at: "2025-01-01T00:00:00+00:00", document_metadata: { migration: "mem-khac" } },
            human: { id: "human", original_text: "của người", created_at: "2025-01-01T00:00:00+00:00", document_metadata: {} },
          },
          operations: {},
        },
        "tci-pe": { documents: {}, operations: {} },
        ade: { documents: {}, operations: {} },
      },
    });
    try {
      // dry-run: liệt kê, không DELETE
      const dry = await execFileP("node", [
        CLI, "rollback", "--migration", "mem-x",
        "--base-url", f.url, "--ade-runs-dir", runsDir,
      ], { timeout: 30000 });
      expect(dry.stdout).toContain("mem3-doc-a");
      expect(dry.stdout).toContain("chạy thử");
      expect(dry.stdout).not.toContain("mem3-doc-b");
      expect(f.getRequests("DELETE")).toHaveLength(0);
      expect(f.getRequests("POST")).toHaveLength(0);
      expect(f.getRequests("PUT")).toHaveLength(0);

      // --apply: chỉ xoá doc mang dấu mem-x
      await execFileP("node", [
        CLI, "rollback", "--migration", "mem-x", "--apply",
        "--base-url", f.url, "--ade-runs-dir", runsDir,
      ], { timeout: 30000 });
      const deletes = f.getRequests("DELETE");
      expect(deletes).toHaveLength(1);
      expect(deletes[0].path).toContain("mem3-doc-a");
      // doc migration khác và doc người còn nguyên
      const docs = await (await import("../../memory-migrate/hindsight-reader.mjs")).createReader({ baseUrl: f.url })
        .listAllDocuments("tci-clm");
      const ids = docs.map((d) => d.id).sort();
      expect(ids).toEqual(["human", "mem3-doc-b"]);
    } finally {
      await f.close();
    }
  });

  it("REQ-6: lệnh positional lạ -> exit 2; 'rollback' không --migration -> exit 2", async () => {
    await expect(execFileP("node", [
      CLI, "lenh-la", "--base-url", fake.url,
    ], { timeout: 30000 })).rejects.toMatchObject({ code: 2 });
    await expect(execFileP("node", [
      CLI, "rollback", "--base-url", fake.url,
    ], { timeout: 30000 })).rejects.toMatchObject({ code: 2 });
  });
});
