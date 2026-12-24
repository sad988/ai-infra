// Tests cho memory-prune/classify.mjs. Mọi nội dung là BỊA, không lấy từ mẫu thật.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  classifyMemory,
  rulesetHash,
  RULESET_VERSION,
  RULESET_HASH,
  TAM_RULES,
  BEN_RULES,
  LABELS,
} from "../../memory-prune/classify.mjs";

// Mã băm bảng luật đã ghim. Đổi bảng luật thì phải tăng RULESET_VERSION và cập nhật hằng số này
// cùng lúc; test này buộc việc đó phải là một quyết định có chủ ý.
const PINNED_RULESET_HASH = "70b2c6421f65844109185727afec69e7a208a882f57ceaaa7ebbb988b9ddf73c";

// Mỗi luật có ít nhất một ca bịa kích hoạt đúng luật đó.
const TAM_FIXTURES = {
  "thoi-diem": "Tình trạng tính đến nay vẫn như vậy trong phiên thử giả.",
  "nhanh-commit": "Phần mẫu giả nằm trên nhánh mau-gia-thu của kho giả.",
  "ma-commit": "Bản vá giả mang mã 3fa9c21 trong kho thử.",
  "ket-qua-chay": "Chạy thử giả đạt 12/12 test trong lô nháp.",
  "so-lieu-do": "Tỷ lệ mẫu giả là 42% trong lô nháp này.",
  "dang-do": "Việc giả này đang chờ người phụ trách xác nhận.",
  "ban-ghi-run": "Tệp nháp giả đặt tại /tmp/mau-gia/nhap.txt.",
  "tam-thoi": "Màn hình giả tạm bỏ bộ lọc cho tới khi có dữ liệu mẫu.",
  "local-tam": "Dữ liệu giả này chạy local trên máy nháp.",
  "vua-xong": "Vừa sửa xong mục nháp giả hôm qua.",
};

const BEN_FIXTURES = {
  "ly-do": "Không đổi tên trường giả vì khoá ngoại giả đã có sẵn.",
  "quy-tac": "Ví dụ giả này phải được giữ nguyên khi sao chép.",
  "quyet-dinh": "Nhóm giả đã thống nhất dùng tên trường này.",
  "bai-hoc": "Bài học giả: kiểm tra dữ liệu mẫu trước khi nạp.",
  "cau-truc": "Cột mẫu giả có kiểu chuỗi cố định.",
};

describe("bảng luật và phiên bản", () => {
  it("RULESET_VERSION là chuỗi khác rỗng; rulesetHash khớp hằng số và là sha256 hex", () => {
    assert.equal(typeof RULESET_VERSION, "string");
    assert.ok(RULESET_VERSION.length > 0);
    assert.match(RULESET_HASH, /^[0-9a-f]{64}$/);
    assert.equal(rulesetHash(), RULESET_HASH);
  });

  it("mã băm bảng luật được ghim (đổi luật phải đổi cả hằng số này)", () => {
    assert.equal(RULESET_HASH, PINNED_RULESET_HASH);
  });

  it("tên luật duy nhất, dạng kebab-case, mỗi luật có ca bịa", () => {
    const names = [...TAM_RULES, ...BEN_RULES].map((r) => r.name);
    assert.equal(new Set(names).size, names.length);
    for (const n of names) assert.match(n, /^[a-z]+(-[a-z]+)*$/);
    assert.deepEqual(Object.keys(TAM_FIXTURES).sort(), TAM_RULES.map((r) => r.name).sort());
    assert.deepEqual(Object.keys(BEN_FIXTURES).sort(), BEN_RULES.map((r) => r.name).sort());
  });
});

describe("luật tam-thoi (1.2.0): phân biệt trạng thái tạm với từ thường", () => {
  it("\"tạm thời\" trong mô tả hành vi có luật bền thì là khong-chac, không phải tam", () => {
    const r = classifyMemory({ text: "Build có thể lỗi tạm thời vì cache cũ, nên xoá cache." });
    assert.equal(r.label, "khong-chac");
  });
  it("\"hiện\" (xuất hiện) không kích hoạt luật tạm", () => {
    assert.ok(!classifyMemory({ text: "Trang chủ hiện danh sách giả gồm ba mục." }).tam.includes("tam-thoi"));
  });
});

describe("luật bền bổ sung (1.3.0): dấu hiệu quy định, lý do, đính chính", () => {
  // Mỗi cụm dưới đây là câu bịa mang dấu hiệu bền; câu có thêm dấu hiệu tạm phải thành khong-chac.
  const BEN_CASES = [
    ["quy-tac", "Thư mục giả không muốn nhiều nhánh cho một dịch vụ."],
    ["quy-tac", "Quy định giả: không bật cờ mới khi chưa có kiểm thử."],
    ["quy-tac", "Yêu cầu giả là mọi tệp phải có tên tiếng Anh."],
    ["quy-tac", "Khuyến nghị giả là đặt giới hạn thời gian cho mỗi bước."],
    ["quy-tac", "Nếu bảng giả trống thì bỏ qua bước này."],
    ["ly-do", "Do bảng giả chưa lọc nên kết quả bị lệch."],
    ["ly-do", "Cách giả này tránh được lỗi đồng bộ."],
    ["ly-do", "Giả thuyết là khoá cũ còn trong bộ nhớ đệm."],
    ["quyet-dinh", "Anh giả đã duyệt mô hình phân quyền v5."],
    ["bai-hoc", "Đính chính giả: kết luận trước đó là sai."],
  ];
  for (const [rule, text] of BEN_CASES) {
    it(`${rule} nhận: ${text.slice(0, 40)}`, () => {
      const r = classifyMemory({ text });
      assert.ok(r.ben.includes(rule), `thiếu luật ${rule} trong ${JSON.stringify(r.ben)}`);
    });
  }
  it("\"đang chờ duyệt\" là trạng thái tạm: không kích hoạt luật bền quyet-dinh", () => {
    assert.ok(!classifyMemory({ text: "Bản tóm tắt giả đang chờ duyệt." }).ben.includes("quyet-dinh"));
  });
  it("cấu trúc, DTO và điều kiện \"khi … thì\" là dấu hiệu bền (1.3.2)", () => {
    assert.ok(classifyMemory({ text: "Cấu trúc giả của lớp đọc là ba tầng." }).ben.includes("cau-truc"));
    assert.ok(classifyMemory({ text: "DTO giả mang trường mã và tên." }).ben.includes("cau-truc"));
    assert.ok(classifyMemory({ text: "Khi bảng giả trống thì bỏ qua bước này." }).ben.includes("quy-tac"));
  });
  it("câu tạm kèm một dấu hiệu bền mới thành khong-chac (giữ lại, không tắt)", () => {
    const r = classifyMemory({ text: "Chưa commit giả, nhưng quyết định giả đã duyệt nên giữ." });
    assert.equal(r.label, "khong-chac");
  });
  it("\"chi nhánh\" và tên đơn vị không kích hoạt luật tạm (không đổi)", () => {
    assert.ok(!classifyMemory({ text: "Chi nhánh giả Hà Nội mở thứ hai." }).tam.includes("nhanh-commit"));
  });
});

describe("REQ-2: từng luật tạm có ca bịa kích hoạt", () => {
  for (const [name, text] of Object.entries(TAM_FIXTURES)) {
    it(`luật tạm ${name}`, () => {
      const r = classifyMemory({ text });
      assert.ok(r.tam.includes(name), `không khớp ${name}: ${JSON.stringify(r)}`);
      assert.equal(r.label, r.ben.length ? "khong-chac" : "tam");
    });
  }
});

describe("REQ-2: từng luật bền có ca bịa kích hoạt", () => {
  for (const [name, text] of Object.entries(BEN_FIXTURES)) {
    it(`luật bền ${name}`, () => {
      const r = classifyMemory({ text });
      assert.ok(r.ben.includes(name), `không khớp ${name}: ${JSON.stringify(r)}`);
    });
  }
});

describe("REQ-2: nhãn", () => {
  it("chỉ dấu hiệu tạm -> tam", () => {
    assert.equal(classifyMemory({ text: TAM_FIXTURES["dang-do"] }).label, "tam");
    assert.equal(classifyMemory({ text: TAM_FIXTURES["ket-qua-chay"] }).label, "tam");
  });

  it("chỉ dấu hiệu bền (không có tạm) -> ben", () => {
    assert.equal(classifyMemory({ text: BEN_FIXTURES["quy-tac"] }).label, "ben");
    assert.equal(classifyMemory({ text: BEN_FIXTURES["cau-truc"] }).label, "ben");
  });

  it("không có dấu hiệu nào -> ben", () => {
    const r = classifyMemory({ text: "Chuỗi giả trung tính không có gì đặc biệt." });
    assert.equal(r.label, "ben");
    assert.deepEqual(r.tam, []);
    assert.deepEqual(r.ben, []);
  });

  it("có cả dấu hiệu tạm và bền -> khong-chac (ca lẫn hai ý)", () => {
    const text = "Mục giả này đang chờ xác nhận vì lý do thử nghiệm.";
    const r = classifyMemory({ text });
    assert.equal(r.label, "khong-chac");
    assert.ok(r.tam.includes("dang-do"));
    assert.ok(r.ben.includes("ly-do"));
  });

  it("ca lẫn hai ý kiểu khác: thời điểm + quyết định -> khong-chac", () => {
    const r = classifyMemory({ text: "Ngày 02/02/2026, nhóm giả đã thống nhất dùng cấu trúc mới." });
    assert.equal(r.label, "khong-chac");
  });

  it("nhãn luôn thuộc tập LABELS và tam ⇔ có luật tạm và không có luật bền", () => {
    const samples = [...Object.values(TAM_FIXTURES), ...Object.values(BEN_FIXTURES), "", "giả trung tính"];
    for (const text of samples) {
      const r = classifyMemory({ text });
      assert.ok(Object.values(LABELS).includes(r.label));
      assert.equal(r.label === "tam", r.tam.length > 0 && r.ben.length === 0);
      assert.equal(r.label === "khong-chac", r.tam.length > 0 && r.ben.length > 0);
    }
  });

  it("nội dung rỗng hoặc null -> ben, không ném lỗi", () => {
    assert.equal(classifyMemory({ text: "" }).label, "ben");
    assert.equal(classifyMemory({ text: null }).label, "ben");
    assert.equal(classifyMemory({}).label, "ben");
  });
});

describe("REQ-2: chỉ text ảnh hưởng nhãn; cùng đầu vào cho cùng nhãn", () => {
  it("context, tags, document_id không đổi nhãn", () => {
    const text = TAM_FIXTURES["ket-qua-chay"];
    const plain = classifyMemory({ text });
    const withMeta = classifyMemory({
      text,
      context: "ngữ cảnh khác hẳn: quyết định lâu dài, luôn luôn đúng",
      tags: ["bền", "quyết-định"],
      document_id: "wm:tci-pe:chu-de-khac",
      type: "observation",
    });
    assert.deepEqual(withMeta, plain);
  });

  it("gọi lặp lại cho cùng kết quả", () => {
    const text = BEN_FIXTURES["ly-do"];
    assert.deepEqual(classifyMemory({ text }), classifyMemory({ text }));
  });

  it("NFC và NFD của cùng chữ Việt cho cùng nhãn và luật", () => {
    const nfc = "Chạy thử giả đạt 12/12 test trong lô nháp.";
    const nfd = nfc.normalize("NFD");
    assert.notEqual(nfc, nfd);
    assert.deepEqual(classifyMemory({ text: nfc }), classifyMemory({ text: nfd }));
  });
});

describe("ranh giới từ: không khớp nhầm trong chữ dài hơn", () => {
  it("localhost không kích hoạt ban-ghi-run", () => {
    const r = classifyMemory({ text: "Dịch vụ giả chạy trên localhost cổng mẫu." });
    assert.ok(!r.tam.includes("ban-ghi-run"));
  });

  it("số thuần dài không phải mã commit", () => {
    const r = classifyMemory({ text: "Số giả 20261223 không phải mã nào cả." });
    assert.ok(!r.tam.includes("ma-commit"));
  });

  it("ban-ghi-run bắt container và worktree như từ riêng", () => {
    assert.ok(classifyMemory({ text: "Dịch vụ giả chạy trong container mau-postgres-1." }).tam.includes("ban-ghi-run"));
    assert.ok(classifyMemory({ text: "Cây làm việc giả là worktree phụ." }).tam.includes("ban-ghi-run"));
  });

  it("từ 'failed' đứng riêng không tự thành dấu hiệu tạm", () => {
    const r = classifyMemory({ text: "Hệ thống giả đánh dấu failed khi lỗi kết nối giả." });
    assert.ok(!r.tam.includes("ket-qua-chay"));
    assert.equal(r.label, "ben");
  });

  it("ngày hợp lệ kiểu dd/mm/yyyy là thời điểm, nhưng số thuần thì không", () => {
    assert.ok(classifyMemory({ text: "Mốc giả 12/02/2026 đã qua." }).tam.includes("thoi-diem"));
    assert.ok(!classifyMemory({ text: "Mã giả 4444 và 5555 không phải ngày." }).tam.includes("thoi-diem"));
  });
});

describe("đuôi ngữ cảnh của Hindsight (| When: | Where: | Involving:)", () => {
  const SUF = " | When: 02/02/2026 | Where: kho giả | Involving: người mẫu";

  it("thân bền + đuôi có ngày: vẫn ben (đuôi không được tính là tạm)", () => {
    const r = classifyMemory({ text: "Quy ước giả: không được đổi tên trường mẫu." + SUF });
    assert.equal(r.label, "ben");
    assert.deepEqual(r.tam, []);
  });

  it("thân tạm + đuôi bất kỳ: vẫn tam", () => {
    const r = classifyMemory({ text: "Mục giả đang chờ xác nhận." + SUF });
    assert.equal(r.label, "tam");
    assert.ok(r.tam.includes("dang-do"));
  });

  it("thân bền + đuôi có cụm tạm (đang chờ): vẫn ben, vì tam chỉ đọc thân", () => {
    const r = classifyMemory({ text: "Cột mẫu giả có kiểu chuỗi cố định. | When: 02/02/2026 | Involving: đang chờ người mẫu" });
    assert.equal(r.label, "ben");
  });

  it("luật bền đọc cả đuôi: thân tạm + đuôi có quy ước -> khong-chac", () => {
    const r = classifyMemory({ text: "Mục giả đang chờ xác nhận. | Involving: không được đổi tên trường mẫu" });
    assert.equal(r.label, "khong-chac");
  });

  it("cụm when: không còn là dấu hiệu tạm", () => {
    assert.equal(classifyMemory({ text: "Ghi chú giả, when: không liên quan gì." }).label, "ben");
  });
});

describe("thu hẹp các cụm dễ nhầm (phản hồi đánh giá)", () => {
  it("chi nhánh (đơn vị tổ chức) không phải nhánh git", () => {
    const r = classifyMemory({ text: "Chi nhánh giả của đơn vị mẫu được mở rộng." });
    assert.ok(!r.tam.includes("nhanh-commit"));
  });

  it("nhánh không kèm tên có dấu phân tách không tính", () => {
    assert.ok(!classifyMemory({ text: "Nhánh giả phụ trách mảng mẫu." }).tam.includes("nhanh-commit"));
  });

  it("nhánh có tên kiểu ref (có _ . - /) thì tính", () => {
    assert.ok(classifyMemory({ text: "Nhánh mau_gia nằm ở kho giả." }).tam.includes("nhanh-commit"));
  });

  it("develop đứng một mình là kiến trúc, không phải tạm", () => {
    assert.ok(!classifyMemory({ text: "Kiến trúc giả nằm trên develop của kho mẫu." }).tam.includes("nhanh-commit"));
  });

  it("chờ duyệt là tên trạng thái nghiệp vụ, không phải tạm", () => {
    const r = classifyMemory({ text: "Quyền giả ở trạng thái chờ duyệt cấp." });
    assert.ok(!r.tam.includes("dang-do"));
    assert.equal(r.label, "ben");
  });

  it("màu đỏ trong mô tả định dạng không phải kết quả chạy", () => {
    assert.ok(!classifyMemory({ text: "Chữ đỏ giả trong mục in ấn mẫu." }).tam.includes("ket-qua-chay"));
  });

  it("đạt chỉ tính khi theo sau là số hoặc điểm", () => {
    assert.ok(!classifyMemory({ text: "Nội dung giả đạt yêu cầu mẫu." }).tam.includes("ket-qua-chay"));
    assert.ok(classifyMemory({ text: "Nội dung giả đạt điểm 8 trong mẫu." }).tam.includes("ket-qua-chay"));
  });

  it("CI đứng một mình không tính; CI build thì tính", () => {
    assert.ok(!classifyMemory({ text: "CI giả chạy theo lịch mẫu." }).tam.includes("ket-qua-chay"));
    assert.ok(classifyMemory({ text: "CI build giả đã thất bại." }).tam.includes("ket-qua-chay"));
  });

  it("môi trường local ổn định (phiên bản chuẩn) không phải tạm", () => {
    const r = classifyMemory({ text: "Phiên bản Node chuẩn cho môi trường local là 20 giả." });
    assert.ok(!r.tam.includes("local-tam"));
    assert.equal(r.label, "ben");
  });

  it("container chung chung không tính; container có tên-số thì tính", () => {
    assert.ok(!classifyMemory({ text: "Dịch vụ giả chạy trong container chuẩn." }).tam.includes("ban-ghi-run"));
    assert.ok(classifyMemory({ text: "Dịch vụ giả chạy trong container mau-postgres-1." }).tam.includes("ban-ghi-run"));
  });
});
