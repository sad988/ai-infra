#!/usr/bin/env node
// live-temp-bank.mjs — kiểm chứng TRỰC TIẾP trên Hindsight thật, chỉ trên bank tạm.
//
//   MEM5_LIVE=1 node tests/memory-prune/live-temp-bank.mjs [--base-url http://127.0.0.1:8888]
//
// Không nằm trong bộ test mặc định (tên không khớp *.test.mjs) và thoát 2 nếu thiếu MEM5_LIVE=1.
// Tên bank do script tự sinh (mem5-thu-<hex>); không đọc tên bank từ cờ hay biến môi trường.
// Mọi lời gọi Hindsight đi qua temp-bank-client.mjs (chốt assertTempBank). CLI memory-prune.mjs
// chỉ được gọi với --banks <bank tạm>; KHÔNG bao giờ có tci-pe/tci-clm trong lệnh này.
// Dữ liệu là nội dung BỊA. Bank được xoá trong finally, rồi kiểm tra danh sách bank.
// Mã thoát: 0 đạt cả kịch bản; 1 một khẳng định thất bại; 2 lỗi sử dụng/môi trường/không chứng minh được.

import { randomBytes } from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createTempBankClient, assertTempBank, newTempBankName } from "./temp-bank-client.mjs";

const execFileAsync = promisify(execFile);
const HERE = fileURLToPath(new URL(".", import.meta.url));
const CLI = join(HERE, "..", "..", "memory-prune.mjs");

const WAIT_MS = Number(process.env.MEM5_LIVE_WAIT_MS ?? 20 * 60 * 1000); // hạn chờ consolidation
const POST_RESTORE_WAIT_MS = Number(process.env.MEM5_LIVE_RESTORE_WAIT_MS ?? 5 * 60 * 1000);
const log = (m) => process.stdout.write(`${m}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class Check extends Error {}
function expect(cond, msg) {
  if (!cond) throw new Check(msg);
  log(`  ✔ ${msg}`);
}

// Nội dung BỊA. Hai fact cùng chủ đề để có cơ hội sinh observation nhiều nguồn.
const FACTS = {
  a: { doc: "live-doc-a", text: "Nhóm giả Lúa Xanh chọn cổng thử P-17 cho đợt thử mẫu trong tuần này." },
  b: { doc: "live-doc-b", text: "Nhóm giả Lúa Xanh xác nhận cổng P-17 là cổng dùng cho đợt thử mẫu." },
  c: { doc: "live-doc-c", text: "Nhóm giả Sao Mai chuyển bản sao dữ liệu sang cụm máy phía đông vào tháng hai." },
};
const TS = "2026-12-01T00:00:00Z";

async function runCli(args, { cwd }) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI, ...args], {
      cwd,
      maxBuffer: 16 * 1024 * 1024,
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? String(err) };
  }
}

async function findPlan(dir) {
  const names = (await readdir(dir)).filter((n) => /^plan-.*\.json$/.test(n)).sort();
  if (names.length === 0) throw new Error(`không thấy plan trong ${dir}`);
  return join(dir, names[names.length - 1]);
}

// Chờ đến khi pred(obs) đúng (mặc định: có observation nào đó). Hết hạn thì trả [].
async function waitForObservations(client, bank, { timeoutMs, label, pred = async (obs) => obs.length > 0 }) {
  const started = Date.now();
  let triggered = false;
  for (;;) {
    const obs = await client.listMemories(bank, "observation");
    if (await pred(obs)) {
      log(`  [${label}] đạt điều kiện sau ${Math.round((Date.now() - started) / 1000)}s; observation: ${obs.length}`);
      return obs;
    }
    if (!triggered && Date.now() - started > 60_000) {
      triggered = true;
      const r = await client.consolidate(bank).catch((e) => ({ error: e.message }));
      log(`  [${label}] gọi consolidate một lần: ${r?.error ? `lỗi: ${r.error}` : `operation ${r?.operation_id ?? "?"}`}`);
    }
    if (Date.now() - started > timeoutMs) return [];
    await sleep(10_000);
  }
}

function sourcesOf(obs) {
  return Array.isArray(obs.source_memory_ids) ? obs.source_memory_ids : null;
}

async function main() {
  if (process.env.MEM5_LIVE !== "1") {
    process.stderr.write("Từ chối: đặt MEM5_LIVE=1 để chạy kiểm chứng trực tiếp (chỉ bank tạm).\n");
    return 2;
  }
  const baseUrl = process.argv.includes("--base-url")
    ? process.argv[process.argv.indexOf("--base-url") + 1]
    : "http://127.0.0.1:8888";
  const bank = assertTempBank(newTempBankName(randomBytes));
  const client = createTempBankClient({ baseUrl });
  const work = await mkdtemp(join(tmpdir(), "mem5-live-"));
  const outDir = join(work, "out");
  const outDir2 = join(work, "out2");
  await mkdir(outDir, { recursive: true });
  await mkdir(outDir2, { recursive: true });
  const journal = join(work, "journal.jsonl");
  const decisionsPath = join(work, "decisions.json");
  const cwd = work;
  const summary = { bank, steps: {} };
  let failed = null;
  let created = false;

  log(`== Bank tạm: ${bank}`);

  // Xoá bank tạm đúng một lần, dù từ finally hay từ tín hiệu. 404 coi là đã xoá.
  let removing = null;
  const doRemove = async () => {
    if (!created) return;
    try {
      await client.deleteTempBank(bank);
      log(`== Đã xoá bank tạm ${bank}`);
    } catch (err) {
      if (err.status === 404) log(`== Bank tạm ${bank} đã không còn (404)`);
      else {
        failed = failed ?? err;
        log(`!! Xoá bank tạm lỗi: ${err.message}`);
      }
    }
    try {
      const names = await client.listBankNames();
      const still = names.includes(bank);
      log(`== Danh sách bank còn ${bank}: ${still ? "CÓ (lỗi)" : "không"}`);
      if (still) failed = failed ?? new Error(`bank tạm ${bank} vẫn còn sau khi xoá`);
    } catch (err) {
      failed = failed ?? err;
      log(`!! không đọc được danh sách bank: ${err.message}`);
    }
  };
  const removeOnce = () => (removing ??= doRemove());
  const onSignal = (sig) => {
    log(`!! nhận ${sig}: dọn bank tạm rồi thoát`);
    removeOnce().finally(() => process.exit(sig === "SIGINT" ? 130 : 143));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    // 1. Tạo bank và retain nội dung bịa
    created = true; // đặt trước PUT: PUT có thể thành công phía server dù phía client lỗi
    await client.createBank(bank);
    await client.retain(
      bank,
      Object.values(FACTS).map((f) => ({ content: f.text, document_id: f.doc, timestamp: TS, tags: ["mem5-live"] })),
    );
    log(`== Retain ${Object.keys(FACTS).length} nội dung bịa`);

    // 2. Chờ observation
    let aIds = [];
    const obsBefore = await waitForObservations(client, bank, {
      timeoutMs: WAIT_MS,
      label: "trước tắt",
      pred: async (obs) => {
        const cur = [...(await client.listMemories(bank, "world")), ...(await client.listMemories(bank, "experience"))];
        aIds = cur.filter((x) => x.document_id === FACTS.a.doc).map((x) => x.id);
        return obs.some((o) => (sourcesOf(o) ?? []).some((id) => aIds.includes(id)));
      },
    });
    if (obsBefore.length === 0) {
      throw new Check(`CHƯA CHỨNG MINH ĐƯỢC: không có observation sau ${WAIT_MS / 1000}s (consolidation không sinh observation trong hạn)`);
    }
    const worldBefore = await client.listMemories(bank, "world");
    const expBefore = await client.listMemories(bank, "experience");
    const facts = [...worldBefore, ...expBefore];
    // Server viết lại nội dung khi trích xuất fact, nên khớp theo document_id (không theo chữ).
    const idsOfDoc = (doc) => facts.filter((x) => x.document_id === doc).map((x) => x.id);
    aIds = idsOfDoc(FACTS.a.doc);
    const bIds = idsOfDoc(FACTS.b.doc);
    const cIds = idsOfDoc(FACTS.c.doc);
    expect(aIds.length > 0 && bIds.length > 0 && cIds.length > 0, `retain đã tạo fact cho đủ ba tài liệu (a:${aIds.length} b:${bIds.length} c:${cIds.length})`);
    summary.steps.factIds = { a: aIds, b: bIds, c: cIds };
    const isFromA = (o) => (sourcesOf(o) ?? []).some((id) => aIds.includes(id));
    const derivedFromA = obsBefore.filter(isFromA);
    const multiSourceObs = obsBefore.filter((o) => (sourcesOf(o)?.length ?? 0) > 1);
    summary.steps.observationsBefore = obsBefore.map((o) => ({ id: o.id, sources: sourcesOf(o) }));
    log(`  observation trước tắt: ${obsBefore.length}; dẫn xuất từ fact A: ${derivedFromA.length}; nhiều nguồn: ${multiSourceObs.length}`);
    expect(derivedFromA.length > 0, "có observation dẫn xuất từ fact A (source_memory_ids chứa A)");

    // 3. Recall trước tắt
    const recallBefore = await client.recall(bank, "cổng thử P-17 Lúa Xanh");
    const recIdsBefore = recallBefore.map((r) => r.id);
    summary.steps.recallBefore = recallBefore.map((r) => ({ id: r.id, type: r.type }));
    expect(aIds.some((id) => recIdsBefore.includes(id)), "recall trước tắt trả fact của tài liệu A");
    expect(derivedFromA.some((o) => recIdsBefore.includes(o.id)), "recall trước tắt có observation dẫn xuất từ A");

    // 4. Chạy thử (CLI, chỉ GET) rồi quyết định và áp dụng trên bank tạm
    const dry1 = await runCli(["--banks", bank, "--base-url", baseUrl, "--out-dir", outDir], { cwd });
    expect(dry1.code === 0, `chạy thử lần 1 thoát 0 (mã ${dry1.code})`);
    const decisions = Object.fromEntries(aIds.map((id) => [`${bank}/${id}`, "tat-ke-ca-observation"]));
    await writeFile(decisionsPath, `${JSON.stringify(decisions, null, 2)}\n`, "utf8");
    const dry2 = await runCli(["--banks", bank, "--base-url", baseUrl, "--decisions", decisionsPath, "--out-dir", outDir2], { cwd });
    expect(dry2.code === 0, `chạy thử lần 2 có quyết định thoát 0 (mã ${dry2.code})`);
    const plan2Path = await findPlan(outDir2);
    const plan2 = JSON.parse(await readFile(plan2Path, "utf8"));
    const planned = aIds.map((id) => (plan2.items ?? []).find((i) => i.bank === bank && i.id === id));
    expect(planned.every((i) => i && i.action === "invalidate"), "kế hoạch đánh dấu invalidate mọi fact của tài liệu A");

    const apply = await runCli(
      ["--apply", "--plan", plan2Path, "--journal", journal, "--base-url", baseUrl, "--yes", "--yes-force", String(aIds.length)],
      { cwd },
    );
    expect(apply.code === 0, `--apply trên bank tạm thoát 0 (mã ${apply.code}${apply.code ? `: ${apply.stderr.slice(0, 300)}` : ""})`);

    // 5. Sau tắt: GET fact A, recall, observation
    const afterGets = [];
    for (const id of aIds) afterGets.push(await client.getMemory(bank, id));
    summary.steps.factAfter = afterGets.map((x) => ({ state: x.state, invalidation_reason: x.invalidation_reason ? "có" : null }));
    expect(afterGets.every((x) => x.state === "invalidated"), `mọi fact A có state invalidated (${afterGets.map((x) => x.state).join(",")})`);
    const recallAfter = await client.recall(bank, "cổng thử P-17 Lúa Xanh");
    const recIdsAfter = recallAfter.map((r) => r.id);
    summary.steps.recallAfter = recallAfter.map((r) => ({ id: r.id, type: r.type }));
    expect(!aIds.some((id) => recIdsAfter.includes(id)), "recall sau tắt không còn fact của tài liệu A");
    const obsAfterList = (await client.listMemories(bank, "observation")).map((o) => o.id);
    const goneObs = derivedFromA.filter((o) => !obsAfterList.includes(o.id) && !recIdsAfter.includes(o.id));
    summary.steps.derivedFromA = { before: derivedFromA.map((o) => o.id), gone: goneObs.map((o) => o.id) };
    log(`  observation dẫn xuất từ A: gỡ khỏi list+recall ${goneObs.length}/${derivedFromA.length}`);
    expect(goneObs.length === derivedFromA.length, "mọi observation dẫn xuất từ A không còn trong danh sách valid và recall");

    // Hành vi đo: observation nhiều nguồn khi chỉ một nguồn bị tắt
    summary.steps.multiSourceMeasured = multiSourceObs.length > 0;
    if (multiSourceObs.length === 0) {
      log("  observation nhiều nguồn: KHÔNG ĐO ĐƯỢC trong lần chạy này (không có observation nhiều nguồn)");
    }
    for (const o of multiSourceObs) {
      const cur = await client.getMemory(bank, o.id).catch((e) => ({ error: e.message, status: e.status }));
      summary.steps.multiSource = summary.steps.multiSource ?? [];
      summary.steps.multiSource.push({
        id: o.id,
        sourcesBefore: sourcesOf(o),
        after: cur.error ? `GET lỗi (${cur.status ?? "?"})` : { state: cur.state, sources: sourcesOf(cur) },
      });
    }
    // Hành vi đo: GET mục đã tắt đã được ghi ở trên (state invalidated)
    log(`  đo: GET fact A sau tắt → ${afterGets.map((x) => x.state).join(",")}`);

    // 6. Khôi phục theo nhật ký rồi xem observation có được sinh lại không
    const restore = await runCli(["restore", "--journal", journal, "--base-url", baseUrl, "--apply"], { cwd });
    expect(restore.code === 0, `restore --apply thoát 0 (mã ${restore.code})`);
    const aRestored = [];
    for (const id of aIds) aRestored.push(await client.getMemory(bank, id));
    expect(aRestored.every((x) => x.state === "valid"), "sau khôi phục mọi fact A về valid");
    await waitForObservations(client, bank, {
      timeoutMs: POST_RESTORE_WAIT_MS,
      label: "sau khôi phục",
      pred: async (obs) => obs.some(isFromA),
    });
    const regen = await client.listMemories(bank, "observation");
    const regenFromA = regen.filter(isFromA);
    const preIds = derivedFromA.map((o) => o.id);
    const postIds = regenFromA.map((o) => o.id);
    const sameIdReturned = postIds.some((id) => preIds.includes(id));
    summary.steps.afterRestore = {
      observationsAny: regen.length,
      derivedBefore: derivedFromA.map((o) => ({ id: o.id, sources: sourcesOf(o) })),
      derivedAfter: regenFromA.map((o) => ({ id: o.id, sources: sourcesOf(o) })),
      sameIdReturned,
    };
    log(`  đo: dẫn xuất từ A trước tắt ${preIds.length}, sau khôi phục ${postIds.length}; id cũ quay lại: ${sameIdReturned ? "có" : "không (observation mới)"}`);

    // 7. Lần cắt thứ hai: tìm observation nhiều nguồn có A sau khôi phục, tắt A lần nữa, đo kết quả
    const multiAfter = await waitForObservations(client, bank, {
      timeoutMs: POST_RESTORE_WAIT_MS,
      label: "nhiều nguồn sau khôi phục",
      pred: async (obs) => obs.some((o) => isFromA(o) && (sourcesOf(o)?.length ?? 0) > 1),
    });
    const target = multiAfter.find((o) => isFromA(o) && (sourcesOf(o)?.length ?? 0) > 1);
    if (!target) {
      summary.steps.secondCut = { measured: false };
      log("  lần cắt thứ hai: KHÔNG ĐO ĐƯỢC (không có observation nhiều nguồn có A sau khôi phục trong hạn)");
    } else {
      const before = { id: target.id, sources: sourcesOf(target) };
      const recallPre = await client.recall(bank, "cổng thử P-17 Lúa Xanh");
      const inRecallBefore = recallPre.some((r) => r.id === target.id);
      const decisions2 = Object.fromEntries(aIds.map((id) => [`${bank}/${id}`, "tat-ke-ca-observation"]));
      const decisions2Path = join(work, "decisions2.json");
      const outDir3 = join(work, "out3");
      const journal2 = join(work, "journal2.jsonl");
      await mkdir(outDir3, { recursive: true });
      await writeFile(decisions2Path, `${JSON.stringify(decisions2, null, 2)}\n`, "utf8");
      const d3 = await runCli(["--banks", bank, "--base-url", baseUrl, "--decisions", decisions2Path, "--out-dir", outDir3], { cwd });
      expect(d3.code === 0, `chạy thử cho lần cắt thứ hai thoát 0 (mã ${d3.code})`);
      const plan3 = await findPlan(outDir3);
      const apply2 = await runCli(
        ["--apply", "--plan", plan3, "--journal", journal2, "--base-url", baseUrl, "--yes", "--yes-force", String(aIds.length)],
        { cwd },
      );
      expect(apply2.code === 0, `--apply lần cắt thứ hai thoát 0 (mã ${apply2.code})`);
      const cur = await client.getMemory(bank, target.id).then(
        (x) => ({ state: x.state, sources: sourcesOf(x) }),
        (e) => (e.status === 404 ? { gone: true } : { error: e.message }),
      );
      const listedAfter2 = (await client.listMemories(bank, "observation")).some((o) => o.id === target.id);
      const recallAfter2 = (await client.recall(bank, "cổng thử P-17 Lúa Xanh")).some((r) => r.id === target.id);
      let outcome;
      if (cur.gone) outcome = "xoá hoàn toàn (GET 404)";
      else if (cur.error) outcome = `GET lỗi: ${cur.error}`;
      else if (cur.state === "valid" && (cur.sources?.length ?? 0) < before.sources.length) outcome = `giữ lại, nguồn còn ${JSON.stringify(cur.sources)}`;
      else if (cur.state === "valid" && (cur.sources?.length ?? 0) === before.sources.length) outcome = "không đổi";
      else outcome = `khác: state ${cur.state}, nguồn ${JSON.stringify(cur.sources)}`;
      summary.steps.secondCut = { measured: true, before, inRecallBefore, after: cur, listedAfter: listedAfter2, recallAfter: recallAfter2, outcome };
      log(`  lần cắt thứ hai đo: observation ${before.sources.length} nguồn → ${outcome}; trong list: ${listedAfter2}; trong recall: ${recallAfter2}`);
    }
  } catch (err) {
    failed = err;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await removeOnce();
    await rm(work, { recursive: true, force: true }).catch((err) => log(`!! không xoá được thư mục làm việc: ${err.message}`));
  }

  log(`== Tóm tắt (không có nội dung ký ức): ${JSON.stringify(summary)}`);
  if (failed instanceof Check && /CHƯA CHỨNG MINH/.test(failed.message)) {
    log(failed.message);
    return 2;
  }
  if (failed instanceof Check) {
    log(`KHẲNG ĐỊNH THẤT BẠI: ${failed.message}`);
    return 1;
  }
  if (failed) {
    log(`LỖI: ${failed.message}`);
    return 2;
  }
  log("ĐẠT: toàn bộ kịch bản trên bank tạm.");
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      process.stderr.write(`${err?.stack ?? err}\n`);
      process.exit(2);
    },
  );
}

export { main, FACTS };
