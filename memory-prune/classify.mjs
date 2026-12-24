// classify.mjs — MEM-5: bộ phân loại ký ức theo bảng luật CỐ ĐỊNH có phiên bản.
//
// Không gọi LLM, không gọi mạng. Chỉ đọc trường `text`: context, tags, document_id
// chỉ hiện trong báo cáo, không ảnh hưởng nhãn.
//
// Hindsight có thể nối thêm phần đuôi " | When: … | Where: … | Involving: …" vào text.
// Luật TẠM chỉ đọc phần thân (trước marker đầu tiên của đuôi đó), vì đuôi là ngữ cảnh
// ghi lúc lưu, không phải trạng thái của nội dung. Luật BỀN đọc toàn bộ text.
//
// Nhãn:
//   tam        — có dấu hiệu tạm, không có dấu hiệu bền
//   ben        — không có dấu hiệu tạm (kể cả khi có dấu hiệu bền)
//   khong-chac — có cả hai loại dấu hiệu
//
// Khi sửa bảng luật: tăng RULESET_VERSION và cập nhật hằng số băm đã ghim trong test.
// RULESET_HASH là sha256 của toàn bộ bảng (tên, nguồn regex, cờ, phiên bản).

import { sha256hex } from "../memory-migrate/normalize.mjs";

export const RULESET_VERSION = "1.3.2";

export const LABELS = Object.freeze({
  TAM: "tam",
  BEN: "ben",
  KHONG_CHAC: "khong-chac",
});

// Biên từ: không tính là khớp khi đứng giữa hai chữ/số (Unicode-aware, vì \b không hiểu tiếng Việt).
const B = (src) => new RegExp(`(?<![\\p{L}\\p{N}_])(?:${src})(?![\\p{L}\\p{N}_])`, "iu");

// Marker đầu của đuôi ngữ cảnh do Hindsight nối vào text.
const SUFFIX_MARK = /\|\s*(?:When|Where|Involving)\s*:/i;

// Phần thân: text trước đuôi ngữ cảnh. Không có đuôi thì là toàn bộ text.
export function bodyOf(text) {
  const m = SUFFIX_MARK.exec(text);
  return m ? text.slice(0, m.index) : text;
}

// Dấu hiệu TẠM (chỉ đọc phần thân): tiến độ, thời điểm, nhánh/commit, kết quả chạy, trạng thái đang dở.
export const TAM_RULES = Object.freeze([
  {
    name: "thoi-diem",
    pattern: B(String.raw`ngày\s+\d{1,2}\/\d{1,2}|\d{1,2}\/\d{1,2}\/\d{2,4}|tính\s+đến|tại\s+thời\s+điểm|hiện\s+tại|hiện\s+nay|đến\s+nay`),
  },
  {
    name: "nhanh-commit",
    // "nhánh"/"branch" chỉ khi theo sau là tên nhánh có dấu phân tách (/, _, ., -);
    // "chi nhánh" (đơn vị tổ chức) không tính.
    pattern: B(String.raw`(?<!chi\s)nhánh\s+[\w./-]*[/_.-][\w./-]*|branch\s+[\w./-]*[/_.-][\w./-]*|commit|MR|push|gộp|merge|fast-forward|dangling|feat\/[\w-]+|feature\/[\w-]+|origin\/[\w-]+|ade\/[\w-]+`),
  },
  {
    name: "ma-commit",
    // Chuỗi hex 7–40 ký tự có cả chữ số và chữ a–f (dạng mã commit), không phải số thuần.
    pattern: B(String.raw`(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}`),
  },
  {
    name: "ket-qua-chay",
    pattern: B(String.raw`\d+\s*\/\s*\d+\s*(?:test|file|case|dòng|ca)|\d+\s+(?:unit\s+)?tests?|(?:test|build|suite)\s+đỏ|CI\s+(?:đỏ|build|job|pipeline|thất\s+bại)|đạt\s+(?:\d|điểm)|build-\d+|diff-cover|eslint|typecheck|E2E|coverage|timeout|thất\s+bại`),
  },
  {
    name: "so-lieu-do",
    pattern: B(String.raw`\d+(?:[.,]\d+)?\s?%|điểm\s+\d+(?:[.,]\d+)?|\d+(?:[.,]\d+)?\s*\/\s*10`),
  },
  {
    name: "dang-do",
    pattern: B(String.raw`đang\s+(?:chờ|làm|chạy|dở|xử\s+lý|treo|mở)|chưa\s+(?:làm|có|thực\s+hiện|commit|push|kiểm|xong|chạy|đối\s+chiếu|gộp|đổi|đồng\s+bộ|xử\s+lý|chốt|sửa|thay\s+đổi)|còn\s+(?:chặn|lại|mở|\d+)|chờ\s+(?:chọn|quyết|review)|cần\s+(?:kiểm|chạy|làm|đối\s+chiếu|đọc\s+lại|xác\s+nhận)|việc\s+(?:bắt\s+buộc|tiếp\s+theo|còn\s+lại|cần\s+làm)|TODO`),
  },
  {
    // Trạng thái tạm có chủ đích: "tạm bỏ/tạm tính/tạm thời/tạm dùng". Không gồm "tạm" đứng riêng
    // (có thể là tên gọi) và không gồm "hiện" (nghĩa là "xuất hiện", không phải trạng thái tạm).
    name: "tam-thoi",
    pattern: B(String.raw`tạm\s+(?:thời|bỏ|tính|dùng|gọi|hoãn)`),
  },
  {
    name: "ban-ghi-run",
    // Đường dẫn không có biên từ ở cuối nên ghép ngoài B().
    pattern: new RegExp(
      `${B(String.raw`ade-[a-z0-9]+-[a-z0-9]+|worktree|bản\s+\d+|container\s+[\w-]+-\d+`).source}|\\/tmp\\/|\\.artifacts\\/|documents\\/outputs`,
      "iu",
    ),
  },
  {
    name: "local-tam",
    // Trạng thái tạm trên máy cục bộ. Chỉ các cụm cụ thể; môi trường ổn định ("môi trường local") không tính.
    pattern: B(String.raw`chạy\s+local|DB\s+local|dữ\s+liệu\s+local`),
  },
  {
    name: "vua-xong",
    pattern: B(String.raw`đã\s+(?:sửa|gộp|push|viết\s+lại|thêm|xoá|xóa|nạp|drop|bổ\s+sung|tách|hoàn\s+tác|đổi|đối\s+chiếu|chạy|tạo|làm|đồng\s+bộ|dựng|mất|kiểm|test|merge|đánh\s+dấu)|vừa|tái\s+hiện`),
  },
]);

// Dấu hiệu BỀN (đọc toàn bộ text): lý do, quy tắc/quy ước, quyết định kèm căn cứ, cấu trúc hệ thống ổn định.
export const BEN_RULES = Object.freeze([
  {
    name: "ly-do",
    pattern: B(String.raw`vì|nguyên\s+nhân|root\s+cause|because|nên|để\s+tránh|tránh|khiến|gây\s+ra|dẫn\s+(?:tới|đến)|thay\s+vì|do\s+đó|do\s+(?=\p{L})|giả\s+thuyết|suy\s+ra`),
  },
  {
    name: "quy-tac",
    pattern: B(String.raw`phải|không\s+được|không\s+nên|không\s+bao\s+giờ|không\s+dùng|không\s+chứa|không\s+(?:bật|tạo|muốn|cho|chạy|gộp|sửa|thêm|tách|ghi|cần|gọi|nhận)|quy\s+tắc|quy\s+ước|quy\s+định|yêu\s+cầu|khuyến\s+nghị|đề\s+xuất|convention|gotcha|luôn|never|always|must|should|nếu\s+[^.\n]{1,120}?\s+thì|khi\s+[^.\n]{1,120}?\s+thì|chỉ\s+(?:nhận|dùng|cho\s+phép|áp\s+dụng|hỗ\s+trợ|gọi|ngữ\s+nghĩa|được)`),
  },
  {
    name: "quyet-dinh",
    pattern: B(String.raw`quyết\s+định|thống\s+nhất|chốt|đã\s+chọn|đã\s+duyệt|(?<!chờ\s)duyệt|đồng\s+ý`),
  },
  {
    name: "bai-hoc",
    pattern: B(String.raw`lưu\s+ý|bài\s+học|kinh\s+nghiệm|thường\s+gặp|lesson|đính\s+chính|là\s+sai`),
  },
  {
    name: "cau-truc",
    pattern: B(String.raw`schema|DTO|cấu\s+trúc|kiến\s+trúc|thiết\s+kế|bảng|cột|migration|endpoint|header|port|servlet|pattern|cấu\s+hình|cơ\s+chế|field|khoá\s+ngoại|FK|env|callback|readiness`),
  },
]);

function tableForHash() {
  const enc = (r) => [r.name, r.pattern.source, r.pattern.flags];
  return JSON.stringify({
    version: RULESET_VERSION,
    tam: TAM_RULES.map(enc),
    ben: BEN_RULES.map(enc),
  });
}

// Mã băm bảng luật (sha256 của biểu diễn chuẩn hoá của toàn bộ bảng).
export function rulesetHash() {
  return sha256hex(tableForHash());
}

export const RULESET_HASH = rulesetHash();

// Phân loại một ký ức. Chỉ đọc `text`. Trả về nhãn, tên các luật khớp và lý do ngắn.
export function classifyMemory(record) {
  const text = typeof record?.text === "string" ? record.text.normalize("NFC") : "";
  const body = bodyOf(text);
  const tam = TAM_RULES.filter((r) => r.pattern.test(body)).map((r) => r.name);
  const ben = BEN_RULES.filter((r) => r.pattern.test(text)).map((r) => r.name);
  let label;
  if (tam.length > 0 && ben.length > 0) label = LABELS.KHONG_CHAC;
  else if (tam.length > 0) label = LABELS.TAM;
  else label = LABELS.BEN;

  let reason;
  if (label === LABELS.TAM) reason = `dấu hiệu tạm: ${tam.join(", ")}`;
  else if (label === LABELS.KHONG_CHAC) reason = `có cả dấu hiệu tạm (${tam.join(", ")}) và bền (${ben.join(", ")})`;
  else reason = text ? "không có dấu hiệu tạm" : "không có nội dung chữ";

  return { label, tam, ben, reason };
}
