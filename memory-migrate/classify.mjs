// classify.mjs — phân loại một mục ký ức về bank đích tci-clm | tci-pe | ade.
// Bằng chứng MẠNH: (a) mã run ADE trong nội dung/context/tag tra được
// targets[].projectName trong ~/.paseo/ade-runs/*.json; (b) từ khoá dự án
// trong tag và context. Bằng chứng YẾU: từ khoá dự án trong nội dung.
// Tag vai trò (ade, ade-critic, ade-proposer...) KHÔNG phải bằng chứng cho
// dự án ade — ade cần run của dự án ade hoặc từ khoá về chính plugin.
//
// Matching: mã run trích trên TỪNG field thô (lowercase, KHÔNG nối field,
// tránh 'ade ade-x-y' -> 'ade-ade-x-y' làm mất id thật). Từ khoá dự án và
// tên dự án ngoài phạm vi so khớp theo token nguyên trên từng tag và
// context riêng (tránh 'opes' khớp trong 'OAuth scopes', 'tci-pe' khớp
// trong 'tci performance', ['tci','pe'] gộp thành 'tci-pe').

import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

export const TARGET_BANKS = Object.freeze(["tci-clm", "tci-pe", "ade"]);

// projectName (đã chuẩn hoá) -> bank đích; vắng mặt = ngoài phạm vi.
const PROJECT_TO_BANK = Object.freeze({
  "tci-clm": "tci-clm",
  "tci-pe": "tci-pe",
  ade: "ade",
});

// Từ khoá dự án (dạng đã chuẩn hoá: thường, _ và khoảng trắng -> '-').
// Chỉ dùng chuỗi đủ đặc trưng; 'ade' đơn lẻ cố tình không có ở đây.
const PROJECT_KEYWORDS = Object.freeze({
  "tci-clm": ["tci-clm", "claim-service", "tckt", "escs", "opes"],
  "tci-pe": ["tci-pe", "tskt"],
  ade: ["better-paseo", "paseo-plugin", "ade-plugin"],
});

// Ranh giới token: ký tự kề không được là [a-z0-9]. '-' và ':' là ranh giới
// nên 'project:tci-clm', 'src/claim-service', 'ade-slv2e-tci-clm' vẫn khớp,
// còn 'opes' trong 'scopes' hay 'tci-pe' trong 'tci-performance' thì không.
function tokenRegex(needle) {
  const esc = needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?<![a-z0-9])${esc}(?![a-z0-9])`, "i");
}

const KEYWORD_RES = Object.entries(PROJECT_KEYWORDS).map(([bank, kws]) => ({
  bank,
  res: kws.map((kw) => ({ kw, re: tokenRegex(kw) })),
}));

// Mã run ADE: 'ade-<id>-<id>', ranh giới không phải [a-z0-9-] để
// 'ade-ade-aaaa1111-bbbbb' không bị nuốt thành một id sai.
const RUN_ID_RE = /(?<![a-z0-9-])ade-[a-z0-9]+-[a-z0-9]+(?![a-z0-9-])/g;

export function normalizeProjectName(name) {
  return String(name ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\s_]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");
}

export function normalizeMatchText(s) {
  return String(s ?? "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[\s_]+/g, "-");
}

// projectName thô -> bank đích, hoặc null nếu ngoài 3 bank đích.
export function projectToBank(projectName) {
  return PROJECT_TO_BANK[normalizeProjectName(projectName)] ?? null;
}

// Nạp ~/.paseo/ade-runs/*.json -> { runs: Map<runId, Set<projectName>>,
// outOfScopeNames: Set<projectNameChuẩnHoá>, warnings: [] }.
// Thư mục thiếu/trống/file hỏng: cảnh báo, chạy tiếp không có bằng chứng (a).
export async function loadRunIndex(dir) {
  const runs = new Map();
  const warnings = [];
  let files;
  try {
    files = await readdir(dir);
  } catch (err) {
    warnings.push(`thư mục ade-runs không đọc được (${dir}): ${err.message}`);
    return { runs, warnings, outOfScopeNames: new Set() };
  }
  const runFiles = files.filter((f) => /^ade-.+\.json$/.test(f));
  if (runFiles.length === 0) {
    warnings.push(`thư mục ade-runs trống hoặc không có file run JSON: ${dir}`);
    return { runs, warnings, outOfScopeNames: new Set() };
  }
  for (const f of runFiles) {
    const path = join(dir, f);
    try {
      const data = JSON.parse(await readFile(path, "utf8"));
      const id = data?.id ?? f.replace(/\.json$/, "");
      const projects = new Set(
        (data?.targets ?? []).map((t) => t?.projectName).filter(Boolean),
      );
      runs.set(id, projects);
    } catch (err) {
      warnings.push(`file ade-runs hỏng, bỏ qua ${f}: ${err.message}`);
    }
  }
  if (runs.size === 0) {
    warnings.push(`không nạp được run nào từ ${dir}`);
  }
  // Tên dự án ngoài 3 bank đích, để phát hiện nhắc tới chúng như xung đột.
  const outOfScopeNames = new Set();
  for (const projects of runs.values()) {
    for (const p of projects) {
      if (!projectToBank(p)) outOfScopeNames.add(normalizeProjectName(p));
    }
  }
  return { runs, warnings, outOfScopeNames };
}

function itemText(item) {
  return {
    content: item?.content ?? item?.original_text ?? item?.text ?? "",
    context: item?.context ?? item?.retain_params?.context ?? "",
    tags: Array.isArray(item?.tags) ? item.tags : [],
  };
}

// Trích mã run trên TỪNG field thô (lowercase), không nối field — tránh
// 'ade' + 'ade-x-y' dính thành 'ade-ade-x-y' làm mất id thật.
function extractRunIds({ content, context, tags }) {
  const ids = new Set();
  for (const field of [content, context, ...tags]) {
    const text = String(field ?? "").toLowerCase();
    for (const m of text.matchAll(RUN_ID_RE)) ids.add(m[0]);
  }
  return ids;
}

// So từ khoá theo token trên từng field riêng (mỗi tag một field, context
// một field) — tránh gộp tag tạo từ khoá giả.
function keywordHits(fields, outOfScopeRes) {
  const hits = new Map(); // bank -> Set<kw>
  const outHits = new Map(); // tên ngoài phạm vi -> Set<fieldKind>
  const add = (map, key, v) => {
    if (!map.has(key)) map.set(key, new Set());
    map.get(key).add(v);
  };
  for (const field of fields) {
    const norm = normalizeMatchText(field);
    if (!norm) continue;
    for (const { bank, res } of KEYWORD_RES) {
      for (const { kw, re } of res) {
        if (re.test(norm)) add(hits, bank, kw);
      }
    }
    for (const { name, re } of outOfScopeRes) {
      if (re.test(norm)) add(outHits, name, "field");
    }
  }
  return { hits, outHits };
}

// Phân loại một mục. runIndex: Map<runId, Set<projectName>> từ loadRunIndex;
// outOfScopeNames: Set tên projectName ngoài phạm vi (có thể truyền kèm qua
// tham số thứ hai dạng {runs, outOfScopeNames} hoặc Map trần).
// Trả { target, confidence: 'cao'|'vua'|'thap', reasons[], evidence }.
export function classifyItem(item, runIndex = new Map(), outOfScopeNames = new Set()) {
  // Tương thích hai dạng tham số: Map trần hoặc {runs, outOfScopeNames}.
  let runs = runIndex;
  let oos = outOfScopeNames;
  if (runIndex && typeof runIndex === "object" && !(runIndex instanceof Map) && runIndex.runs instanceof Map) {
    runs = runIndex.runs;
    oos = runIndex.outOfScopeNames ?? oos;
  }

  const { content, context, tags } = itemText(item);
  const reasons = [];
  const strong = new Map(); // bank -> Set<reason>
  const weak = new Map();
  const outOfScope = new Set();
  const unresolvedRuns = new Set();

  const add = (map, bank, reason) => {
    if (!map.has(bank)) map.set(bank, new Set());
    map.get(bank).add(reason);
  };

  // (a) mã run ADE — trên text thô từng field
  const runIds = extractRunIds({ content, context, tags });
  for (const runId of runIds) {
    const projects = runs.get(runId);
    if (!projects || projects.size === 0) {
      unresolvedRuns.add(runId);
      continue;
    }
    for (const projectName of projects) {
      const bank = projectToBank(projectName);
      if (bank) {
        add(strong, bank, `run ${runId} thuộc dự án ${projectName}`);
      } else {
        outOfScope.add(projectName);
        reasons.push(`run ${runId} thuộc dự án ngoài phạm vi: ${projectName}`);
      }
    }
  }
  for (const runId of unresolvedRuns) {
    reasons.push(`mã run ${runId} không tra được trong ade-runs, không tính là bằng chứng`);
  }

  // (b) từ khoá dự án: tag + context = mạnh; content = yếu.
  // Tên dự án ngoài phạm vi (từ ade-runs) ở bất kỳ đâu = xung đột.
  const oosRes = [...oos].map((name) => ({ name, re: tokenRegex(name) }));
  const strongKw = keywordHits([context, ...tags], oosRes);
  const weakKw = keywordHits([content], oosRes);
  for (const [bank, kws] of strongKw.hits) {
    for (const kw of kws) add(strong, bank, `tag/context chứa '${kw}'`);
  }
  for (const [bank, kws] of weakKw.hits) {
    for (const kw of kws) add(weak, bank, `nội dung chứa '${kw}'`);
  }
  for (const name of new Set([...strongKw.outHits.keys(), ...weakKw.outHits.keys()])) {
    outOfScope.add(name);
    reasons.push(`có nhắc dự án ngoài phạm vi: ${name}`);
  }

  const strongBanks = [...strong.keys()];
  const weakBanks = [...weak.keys()];
  const evidence = {
    strong: Object.fromEntries([...strong].map(([b, s]) => [b, [...s]])),
    weak: Object.fromEntries([...weak].map(([b, s]) => [b, [...s]])),
    runs: [...runIds],
    unresolvedRuns: [...unresolvedRuns],
    outOfScope: [...outOfScope],
  };

  let target = null;
  let confidence;

  if (strongBanks.length === 1) {
    const bank = strongBanks[0];
    const foreignWeak = weakBanks.filter((b) => b !== bank);
    const mentionsTarget = weak.has(bank);
    // Spec: 'cao' khi nội dung không có từ khoá dự án, hoặc có nhắc dự án
    // đích — kể cả khi đồng thời nhắc dự án khác. Chỉ khi nội dung nhắc
    // dự án KHÁC mà không nhắc đích mới là mâu thuẫn.
    if (foreignWeak.length === 0 || mentionsTarget) {
      target = bank;
      confidence = "cao";
      reasons.push(`bằng chứng mạnh chỉ về ${bank}`);
      if (foreignWeak.length > 0) {
        reasons.push(`nội dung cũng nhắc ${foreignWeak.join(", ")} nhưng có nhắc ${bank} — vẫn tính cao`);
      }
    } else {
      confidence = "thap";
      for (const b of foreignWeak) reasons.push(`mâu thuẫn: nội dung nhắc dự án ${b} mà không nhắc ${bank}`);
    }
    if (outOfScope.size > 0) {
      target = null;
      confidence = "thap";
      reasons.push(`mâu thuẫn: có bằng chứng về dự án ngoài phạm vi (${[...outOfScope].join(", ")})`);
    }
  } else if (strongBanks.length > 1) {
    confidence = "thap";
    reasons.push(`mâu thuẫn: bằng chứng mạnh về nhiều dự án: ${strongBanks.join(", ")}`);
  } else if (weakBanks.length === 1 && outOfScope.size === 0) {
    target = weakBanks[0];
    confidence = "vua";
    reasons.push(`chỉ có bằng chứng yếu (nội dung) về ${target}`);
  } else if (weakBanks.length > 1 || outOfScope.size > 0) {
    confidence = "thap";
    if (weakBanks.length > 1) reasons.push(`mâu thuẫn: nội dung nhắc nhiều dự án: ${weakBanks.join(", ")}`);
    if (outOfScope.size > 0) reasons.push(`mâu thuẫn: có bằng chứng về dự án ngoài phạm vi`);
  } else {
    confidence = "thap";
    reasons.push("không có bằng chứng dự án nào");
  }

  for (const [bank, rs] of strong) for (const r of rs) reasons.push(`  [mạnh] ${r}`);
  for (const [bank, rs] of weak) for (const r of rs) reasons.push(`  [yếu] ${r}`);

  return { target, confidence, reasons, evidence };
}
