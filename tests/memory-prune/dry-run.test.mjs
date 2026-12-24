// Kiểm thử đầu-cuối lệnh chạy thử memory-prune.mjs trên server GIẢ.
// Khẳng định: chỉ GET; ghi plan + report; số lượng và R_lo/R_hi đúng tay tính; từ chối đầu vào sai.
// Nội dung ký ức là BỊA.
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../memory-prune.mjs";
import { verifyPlanIntegrity } from "../../memory-prune/plan.mjs";
import { makeFakeMemoryHindsight } from "./fake-hindsight-memories.mjs";

const TAM = "Ngày 02/02/2026, mục giả đang chờ xác nhận.";
const TAM_OBS = "Ngày 03/02/2026, bản tóm tắt giả đang chờ duyệt.";
const BEN = "Quy ước giả: không được đổi tên trường mẫu.";
const BEN_OBS = "Cột mẫu giả có kiểu chuỗi cố định.";
const KC = "Ngày 02/02/2026, nhóm giả đã thống nhất dùng tên mẫu.";

// tci-pe (13 valid) và tci-clm (1 valid). Không quyết định, tính tay:
//   tắt: f-tam-a, f-tam-i, f-clm-1 (3); cắt hoàn toàn: o-tam-1; cắt một phần: o-tam-2
//   -> R_lo = 4, R_hi = 5; blocked: f-tam-b, f-tam-e, f-tam-h (3)
//   còn lại 10: tam 4, khong-chac 1, ben 5 -> cận dưới 40%, cận trên 50%
//   theo mốc 38%: N·b = 5,32 -> tại R_lo (5,32−4)/10 = 13,2%; tại R_hi (5,32−5)/9 = 3,6%
function fixtureBanks() {
  return {
    "tci-pe": {
      memories: [
        { id: "f-tam-a", type: "world", text: TAM },
        { id: "f-tam-b", type: "world", text: TAM },
        { id: "f-ben-c", type: "experience", text: BEN },
        { id: "f-kc-d", type: "world", text: KC },
        { id: "f-tam-e", type: "world", text: TAM },
        { id: "f-ben-g", type: "world", text: BEN },
        { id: "f-tam-h", type: "world", text: TAM },
        { id: "f-tam-i", type: "world", text: TAM },
        { id: "o-tam-1", type: "observation", text: TAM_OBS, source_memory_ids: ["f-tam-a"] },
        { id: "o-ben-1", type: "observation", text: BEN_OBS, source_memory_ids: ["f-tam-b"] },
        { id: "o-tam-2", type: "observation", text: TAM_OBS, source_memory_ids: ["f-ben-c", "f-tam-a"] },
        { id: "o-ben-2", type: "observation", text: BEN_OBS, source_memory_ids: ["f-tam-e"] },
        { id: "o-ben-3", type: "observation", text: BEN_OBS, source_memory_ids: ["f-tam-h"] },
      ],
    },
    "tci-clm": {
      memories: [{ id: "f-clm-1", type: "world", text: TAM }],
    },
  };
}

function collector() {
  let buf = "";
  return { write: (s) => (buf += s), get text() { return buf; } };
}

describe("memory-prune chạy thử (đầu-cuối, server giả)", () => {
  let dir;
  let stdout;
  let stderr;
  let fake;
  const now = () => new Date("2026-12-24T03:00:00.000Z");

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "mem5-dry-"));
    stdout = collector();
    stderr = collector();
    fake = makeFakeMemoryHindsight({ banks: fixtureBanks() });
  });

  function run(extra = [], extraDeps = {}) {
    return main(["--out-dir", dir, "--base-url", "http://fake.local", ...extra], {
      fetchImpl: fake.fetchImpl,
      stdout,
      stderr,
      now,
      ...extraDeps,
    });
  }

  async function files() {
    const names = await readdir(dir);
    return {
      plan: names.find((n) => n.startsWith("plan-")),
      report: names.find((n) => n.startsWith("report-")),
    };
  }

  it("chỉ phát GET, không có PATCH/POST/PUT/DELETE", async () => {
    const code = await run();
    assert.equal(code, 0, stderr.text);
    assert.ok(fake.state.requests.length > 0);
    for (const r of fake.state.requests) assert.equal(r.method, "GET", JSON.stringify(r));
  });

  it("đọc đúng hai bank, chỉ list với state=valid và type", async () => {
    await run();
    const lists = fake.state.requests.filter((r) => r.path.includes("/memories/list"));
    assert.ok(lists.some((r) => r.path.includes("/banks/tci-pe/")));
    assert.ok(lists.some((r) => r.path.includes("/banks/tci-clm/")));
    for (const r of lists) {
      assert.match(r.path, /state=valid/);
      assert.match(r.path, /type=(world|experience|observation)/);
    }
  });

  it("ghi plan và report với mã toàn vẹn đúng; kế hoạch không chứa nội dung", async () => {
    assert.equal(await run(), 0, stderr.text);
    const { plan, report } = await files();
    assert.ok(plan && report);
    const planText = await readFile(join(dir, plan), "utf8");
    const p = JSON.parse(planText);
    assert.equal(p.schema, "mem5-plan/1");
    assert.equal(p.batch, "mem5-2026-12-24T03-00-00-000Z");
    assert.equal(verifyPlanIntegrity(p), true);
    assert.equal(p.items.length, 14);
    assert.ok(!planText.includes("đang chờ xác nhận"));
    assert.ok(!planText.includes("không được đổi tên"));
  });

  it("hành động đúng theo luật, quyết định, và chốt observation", async () => {
    await run();
    const { plan } = await files();
    const p = JSON.parse(await readFile(join(dir, plan), "utf8"));
    const act = Object.fromEntries(p.items.map((i) => [`${i.bank}/${i.id}`, i.action]));
    assert.equal(act["tci-pe/f-tam-a"], "invalidate");
    assert.equal(act["tci-pe/f-tam-b"], "blocked");
    assert.equal(act["tci-pe/f-ben-c"], "keep");
    assert.equal(act["tci-pe/f-kc-d"], "keep");
    assert.equal(act["tci-pe/f-ben-g"], "keep");
    assert.equal(act["tci-pe/f-tam-i"], "invalidate");
    assert.equal(act["tci-clm/f-clm-1"], "invalidate");
    for (const k of Object.keys(act)) if (k.includes("/o-")) assert.equal(act[k], "keep", k);
  });

  it("số lượng, R_lo, R_hi và ước tính đúng số tính tay (N=14, R_lo=4, R_hi=5)", async () => {
    assert.equal(await run(), 0, stderr.text);
    const out = stdout.text;
    assert.match(out, /14 ký ức valid/);
    assert.match(out, /invalidate 3, blocked 3, keep 3/);
    assert.match(out, /R_lo = 4, R_hi = 5/);
    assert.match(out, /cắt hoàn toàn: 1 \(không phải tam: 0\); cắt một phần: 1/);
    assert.match(out, /tại R_lo 13\.2%, tại R_hi 3\.6%/);
    assert.match(out, /Theo bộ phân loại: cận dưới 40\.0%, cận trên 50\.0%/);
    assert.match(out, /Chỉ GET/);
  });

  it("báo cáo có trích đoạn, danh sách blocked, observation bị cắt và công thức", async () => {
    await run();
    const { report } = await files();
    const md = await readFile(join(dir, report), "utf8");
    assert.match(md, /## 4\. Mục bị chặn \(blocked\) — cần quyết định \(3\)/);
    assert.match(md, /tci-pe\/f-tam-b/);
    assert.match(md, /## 5\. Observation không phải tam sẽ bị cắt/);
    assert.match(md, /## 6\. Mục không chắc chắn \(khong-chac\)/);
    assert.match(md, /tci-pe\/f-kc-d/);
    assert.match(md, /Trích đoạn: .*nhóm giả đã thống nhất/);
    assert.match(md, /max\(0, b·N − R\) \/ \(N − R\)/);
    assert.match(md, /Không gọi LLM/);
  });

  it("quyết định giu đổi kết quả đúng: f-tam-e thành keep, blocked còn 2", async () => {
    const dec = join(dir, "quyet.json");
    await writeFile(dec, JSON.stringify({ "tci-pe/f-tam-e": "giu" }));
    assert.equal(await run(["--decisions", dec]), 0, stderr.text);
    const { plan } = await files();
    const p = JSON.parse(await readFile(join(dir, plan), "utf8"));
    assert.equal(p.items.find((i) => i.id === "f-tam-e").action, "keep");
    assert.match(stdout.text, /blocked 2/);
  });

  it("quyết định tat trên fact có observation ben: vẫn blocked (không vượt chốt)", async () => {
    const dec = join(dir, "quyet.json");
    await writeFile(dec, JSON.stringify({ "tci-pe/f-tam-b": "tat" }));
    assert.equal(await run(["--decisions", dec]), 0, stderr.text);
    const { plan } = await files();
    const p = JSON.parse(await readFile(join(dir, plan), "utf8"));
    const it = p.items.find((i) => i.id === "f-tam-b");
    assert.equal(it.action, "blocked");
    assert.deepEqual(it.approved_observations, []);
  });

  it("quyết định tat-ke-ca-observation liệt kê observation không phải tam sẽ bị cắt", async () => {
    const dec = join(dir, "quyet.json");
    await writeFile(dec, JSON.stringify({ "tci-pe/f-tam-h": "tat-ke-ca-observation" }));
    assert.equal(await run(["--decisions", dec]), 0, stderr.text);
    const { plan, report } = await files();
    const p = JSON.parse(await readFile(join(dir, plan), "utf8"));
    const it = p.items.find((i) => i.id === "f-tam-h");
    assert.equal(it.action, "invalidate");
    assert.deepEqual(it.approved_observations.map((o) => [o.id, o.label]), [["o-ben-3", "ben"]]);
    const md = await readFile(join(dir, report), "utf8");
    assert.match(md, /tci-pe\/o-ben-3/);
  });

  it("quyết định sai khoá, sai giá trị, trỏ observation: exit 2, không ghi file", async () => {
    const cases = [
      [{ "tci-pe/o-tam-1": "tat" }, /trỏ observation/],
      [{ "tci-pe/f-tam-a": "xoa" }, /giá trị không hợp lệ/],
      [{ "tci-pe": "giu" }, /khoá sai dạng/],
      [{ "tci-pe/khong-co": "giu" }, /không có ký ức valid/],
      [{ "tci-clm/f-clm-1": "giu" }, /không thuộc lần chạy/],
    ];
    for (const [obj, re] of cases) {
      const dec = join(dir, `dec-${Math.random().toString(36).slice(2)}.json`);
      await writeFile(dec, JSON.stringify(obj));
      const localErr = collector();
      const onlyPe = obj["tci-clm/f-clm-1"] ? ["--banks", "tci-pe"] : [];
      const code = await run(["--decisions", dec, ...onlyPe], { stderr: localErr });
      assert.equal(code, 2, JSON.stringify(obj));
      assert.match(localErr.text, re, JSON.stringify(obj));
    }
    const names = await readdir(dir);
    assert.equal(names.filter((n) => n.startsWith("plan-") || n.startsWith("report-")).length, 0);
    for (const r of fake.state.requests) assert.equal(r.method, "GET");
  });

  it("bank ngoài danh sách bị từ chối trước mọi request", async () => {
    for (const bank of ["memory", "tci-rattle", "ai-infra"]) {
      const fresh = makeFakeMemoryHindsight({ banks: fixtureBanks() });
      const localErr = collector();
      const code = await main(["--out-dir", dir, "--banks", bank], {
        fetchImpl: fresh.fetchImpl,
        stdout,
        stderr: localErr,
        now,
      });
      assert.equal(code, 2);
      assert.match(localErr.text, /bank không được phép/);
      assert.equal(fresh.state.requests.length, 0, bank);
    }
  });

  it("bank không tồn tại (mem5-thu-*): exit 2, không ghi file", async () => {
    const localErr = collector();
    const code = await main(["--out-dir", dir, "--banks", "mem5-thu-khongco"], {
      fetchImpl: fake.fetchImpl,
      stdout,
      stderr: localErr,
      now,
    });
    assert.equal(code, 2);
    assert.match(localErr.text, /not found|không tồn tại/i);
    const names = await readdir(dir);
    assert.equal(names.length, 0);
  });

  it("lệnh chưa có (apply, restore, sample) bị từ chối, không gọi mạng", async () => {
    const localErr = collector();
    assert.equal(await main(["--apply", "--plan", "x.json"], { fetchImpl: fake.fetchImpl, stdout, stderr: localErr }), 2);
    assert.equal(await main(["restore"], { fetchImpl: fake.fetchImpl, stdout, stderr: localErr }), 2);
    assert.equal(await main(["sample"], { fetchImpl: fake.fetchImpl, stdout, stderr: localErr }), 2);
    assert.equal(fake.state.requests.length, 0);
  });

  it("baseline-pct ngoài [0,100] thì exit 2", async () => {
    const localErr = collector();
    const code = await run(["--baseline-pct", "150"], { stderr: localErr });
    assert.equal(code, 2);
    assert.equal(fake.state.requests.length, 0);
  });

  it("lỗi server giữa chừng: exit 2, không ghi file, vẫn chỉ GET", async () => {
    const broken = makeFakeMemoryHindsight({ banks: fixtureBanks(), faults: { http503List: 99 } });
    const localErr = collector();
    const code = await main(["--out-dir", dir], { fetchImpl: broken.fetchImpl, stdout, stderr: localErr, now });
    assert.equal(code, 2);
    assert.match(localErr.text, /đọc Hindsight thất bại/);
    for (const r of broken.state.requests) assert.equal(r.method, "GET");
    const names = await readdir(dir);
    assert.equal(names.length, 0);
  });

  it("--help in cách dùng và thoát 0", async () => {
    const code = await main(["--help"], { stdout, stderr });
    assert.equal(code, 0);
    assert.match(stdout.text, /Cách dùng/);
  });
});

// ---------------------------------------------------------------- phản hồi: mục sẽ bị tắt, trích đoạn, ghi nguyên tử
function sectionOf(md, from, to) {
  const a = md.indexOf(from);
  const b = to ? md.indexOf(to, a + 1) : md.length;
  assert.ok(a >= 0, `thiếu mục ${from}`);
  return md.slice(a, b);
}
function blockFor(section, key) {
  const start = section.indexOf("### `" + key + "`");
  assert.ok(start >= 0, `thiếu khối ${key}`);
  const rest = section.slice(start + 5);
  const next = rest.search(/\n### /);
  return next < 0 ? rest : rest.slice(0, next);
}
function textOfFixture(bank, id) {
  return fixtureBanks()[bank].memories.find((m) => m.id === id).text;
}

describe("báo cáo: mục sẽ bị tắt và trích đoạn (phản hồi Part 3)", () => {
  let dir;
  const now = () => new Date("2026-12-24T03:00:00.000Z");
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  async function runDry(extraDeps = {}, banksArgs = []) {
    dir = await mkdtemp(join(tmpdir(), "mem5-inv-"));
    const fake = makeFakeMemoryHindsight({ banks: fixtureBanks() });
    const out = { w: "", write(s) { this.w += s; } };
    const err = { w: "", write(s) { this.w += s; } };
    const code = await main(["--out-dir", dir, ...banksArgs], { fetchImpl: fake.fetchImpl, stdout: out, stderr: err, now, ...extraDeps });
    return { code, fake, out, err };
  }

  it("mọi fact sẽ bị tắt có khoá, luật tạm khớp, trích đoạn và observation phụ thuộc", async () => {
    const { code, fake } = await runDry();
    assert.equal(code, 0);
    assert.ok(fake.state.requests.every((r) => r.method === "GET"));
    const names = await readdir(dir);
    const planName = names.find((n) => n.startsWith("plan-"));
    const reportName = names.find((n) => n.startsWith("report-"));
    const plan = JSON.parse(await readFile(join(dir, planName), "utf8"));
    const md = await readFile(join(dir, reportName), "utf8");
    const sec = sectionOf(md, "## 3. Mục sẽ bị tắt", "## 4. ");
    const toInvalidate = plan.items.filter((i) => i.type !== "observation" && i.action === "invalidate");
    assert.equal(toInvalidate.length, 3);
    for (const it of toInvalidate) {
      const key = `${it.bank}/${it.id}`;
      const block = blockFor(sec, key);
      assert.ok(block.includes(textOfFixture(it.bank, it.id)), `thiếu trích đoạn ${key}`);
      assert.ok(block.includes(`Luật tạm khớp: ${it.tam_rules.join(", ")}`), `thiếu luật ${key}`);
    }
    // f-tam-a: hai observation phụ thuộc, một cắt hoàn toàn (o-tam-1) và một cắt một phần (o-tam-2).
    const a = blockFor(sec, "tci-pe/f-tam-a");
    assert.match(a, /`tci-pe\/o-tam-1` — nhãn tam, cắt hoàn toàn\. Trích đoạn: Ngày 03\/02\/2026/);
    assert.match(a, /`tci-pe\/o-tam-2` — nhãn tam, cắt một phần\. Trích đoạn: Ngày 03\/02\/2026/);
    // f-clm-1: không có observation.
    assert.match(blockFor(sec, "tci-clm/f-clm-1"), /Observation dẫn xuất: không có/);
  });

  it("mục bị chặn: observation không phải tam có trích đoạn để chọn tat-ke-ca-observation", async () => {
    await runDry();
    const md = await readFile(join(dir, (await readdir(dir)).find((n) => n.startsWith("report-"))), "utf8");
    const sec = sectionOf(md, "## 4. Mục bị chặn", "## 5. ");
    const block = blockFor(sec, "tci-pe/f-tam-b");
    assert.match(block, /`tci-pe\/o-ben-1` \(ben\)\. Trích đoạn: Cột mẫu giả có kiểu chuỗi cố định\./);
    assert.match(block, /tat-ke-ca-observation/);
  });

  it("ghi nguyên tử: báo cáo đã tồn tại thì không để lại kế hoạch mồ côi, exit 2", async () => {
    dir = await mkdtemp(join(tmpdir(), "mem5-inv-"));
    await writeFile(join(dir, "report-2026-12-24T03-00-00-000Z.md"), "đã có");
    const fake = makeFakeMemoryHindsight({ banks: fixtureBanks() });
    const err = { w: "", write(s) { this.w += s; } };
    const code = await main(["--out-dir", dir], { fetchImpl: fake.fetchImpl, stdout: { write() {} }, stderr: err, now });
    assert.equal(code, 2);
    assert.match(err.w, /đã xoá phần đã ghi/);
    const names = await readdir(dir);
    assert.deepEqual(names, ["report-2026-12-24T03-00-00-000Z.md"]);
  });

  it("một lần now(): batch và created_at cùng một thời điểm dù now() trả giá trị khác nhau mỗi lần gọi", async () => {
    let t = Date.parse("2026-12-24T03:00:00.000Z");
    const ticking = () => new Date((t += 7));
    const { code } = await runDry({ now: ticking });
    assert.equal(code, 0);
    const plan = JSON.parse(await readFile(join(dir, (await readdir(dir)).find((n) => n.startsWith("plan-"))), "utf8"));
    assert.equal(plan.batch, `mem5-${plan.created_at.replace(/[:.]/g, "-")}`);
  });
});
