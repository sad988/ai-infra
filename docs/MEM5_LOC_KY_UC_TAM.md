# MEM-5 — lọc từng ký ức tạm trong `tci-pe` và `tci-clm`

Công cụ `memory-prune.mjs` đọc từng ký ức còn hiệu lực, phân nhãn theo bộ luật cố định,
lập kế hoạch vô hiệu hoá rồi chờ người dùng duyệt. Có đủ: **chạy thử**, **quyết định**,
**áp dụng** (`--apply --plan`), **chạy lại**, **khôi phục theo nhật ký** (`restore`), **lấy mẫu** (`sample`).

Chạy thử và lấy mẫu chỉ GET. Áp dụng và khôi phục ghi (PATCH) lên Hindsight, chỉ khi có `--apply`,
và chỉ trên bank được phép: `tci-pe`, `tci-clm`, hoặc `mem5-thu-<hậu tố>`. Công cụ không có đường
DELETE, POST hay PUT, và không gửi trường `text` khi PATCH.

**Trạng thái:** chưa áp dụng lên bank thật. Chưa có lệnh nào ghi lên `tci-pe` hay `tci-clm`.
Số mục bị tắt của hai bank vẫn bằng 0.

**Kết luận ngắn: với kế hoạch hiện tại, chưa đạt 25%.** Ước tính 30,0% (xem phần 6). Muốn tới 25%
cần tắt thêm khoảng 130 mục tạm. Chỉ quyết định của người dùng mới đóng được khoảng cách này.

## 1. Chạy thử (mặc định)

```bash
node memory-prune.mjs                       # cả tci-pe và tci-clm
node memory-prune.mjs --banks tci-pe        # một bank
node memory-prune.mjs --decisions quyet.json
```

Ghi hai file vào `.artifacts/mem5/` của checkout chính (không vào git):

- `plan-<đợt>.json`: kế hoạch, **không chứa nội dung ký ức**. Có phiên bản và băm bộ luật, mã toàn vẹn
  (sha256 của JSON chuẩn hoá), và mỗi mục gồm bank, id, loại, dấu vân tay, nhãn, luật khớp, hành động,
  danh sách observation phụ thuộc.
- `report-<đợt>.md`: báo cáo có trích đoạn ngắn, để người dùng đọc.

Hành động: `invalidate` (sẽ tắt), `blocked` (cần quyết định), `keep` (giữ).

### File hiện hành

Bộ luật hiện là **1.3.2**. Trong `.artifacts/mem5/` có 9 cặp plan và report. **Chỉ cặp dưới đây là hiện
hành.** Tám cặp còn lại là kết quả của các bộ luật cũ hơn và không dùng để áp dụng: `--apply` kiểm phiên bản và mã
băm của bộ luật trong plan, và từ chối nếu khác bộ luật hiện hành. Muốn áp dụng thì chạy lại chạy thử để có plan mới:

- `plan-2026-12-24T06-44-57-795Z.json`
- `report-2026-12-24T06-44-57-795Z.md`

Tám cặp còn lại được tạo bởi các bộ luật trước 1.3.2. Lệnh `--apply` kiểm phiên bản và băm bộ luật,
nên từ chối chúng. Không dùng chúng để duyệt.

### Kết quả chạy thử hiện hành (bộ luật 1.3.2)

Đợt `mem5-2026-12-24T06-44-57-795Z`. Chỉ GET, không ghi gì lên Hindsight.

| Bank | Còn hiệu lực | world | experience | observation | tam | ben | khong-chac | invalidate | blocked | keep (fact) |
|---|---|---|---|---|---|---|---|---|---|---|
| `tci-pe` | 1.218 | 286 | 121 | 811 | 231 | 767 | 220 | 44 | 23 | 340 |
| `tci-clm` | 1.017 | 290 | 24 | 703 | 297 | 554 | 166 | 56 | 37 | 221 |
| **Tổng** | **2.235** | 576 | 145 | 1.514 | 528 | 1.321 | 386 | **100** | **60** | 561 |

- Nhãn tính trên mọi ký ức còn hiệu lực, kể cả observation. Hành động tính trên fact.
- Cắt observation: 156 observation bị cắt hoàn toàn, đều là `tam`; 6 observation bị cắt một phần.
- Số mục đã tắt của hai bank thật sau lần chạy: **0** (cả hai bank, kiểm sau lần chạy cuối).

## 2. Quyết định của người dùng

File JSON, khoá `<bank>/<memory_id>` (chỉ cho fact, không cho observation):

| Giá trị | Ý nghĩa |
|---|---|
| `giu` | Giữ lại. Luôn thắng. |
| `tat` | Tắt nếu mọi observation dẫn xuất đều là tam. Nếu không, `blocked`. |
| `tat-ke-ca-observation` | Tắt, vượt chốt. Báo cáo liệt kê từng observation không phải tam sẽ bị cắt. |

```json
{
  "tci-pe/<id-fact-1>": "tat",
  "tci-clm/<id-fact-2>": "giu",
  "tci-clm/<id-fact-3>": "tat-ke-ca-observation"
}
```

Chạy lại chạy thử với `--decisions` để có kế hoạch mới. Sai khoá, sai giá trị, hoặc trỏ tới observation:
lệnh dừng với mã thoát 2, liệt kê mọi lỗi, không ghi file.

Các mục `blocked` (60) và `khong-chac` (386) là chỗ người dùng cần quyết định. Mục `khong-chac` được giữ
mặc định, theo nguyên tắc: không chắc thì giữ.

## 3. Chốt observation

Một fact chỉ bị tắt khi mọi observation dẫn xuất từ nó có nhãn tam, trừ khi có quyết định
`tat-ke-ca-observation` đích danh. Observation không bao giờ bị tắt trực tiếp: API chỉ cho sửa
world và experience. Observation chỉ bị cắt gián tiếp, khi fact nguồn bị tắt.

## 4. Bộ phân loại

- Bảng luật cố định, không gọi LLM. Phiên bản `RULESET_VERSION` (hiện `1.3.2`) và băm `RULESET_HASH`
  nằm trong `memory-prune/classify.mjs` và được ghim trong test. Đổi luật phải tăng phiên bản và cập nhật băm.
- Luật **tạm** chỉ đọc phần thân, trước marker `| When:` / `| Where:` / `| Involving:` mà Hindsight
  nối vào. Luật **bền** đọc toàn bộ text.
- Có tạm, không có bền: `tam`. Không có tạm: `ben`. Có cả hai: `khong-chac` (được giữ).

### Lịch sử bộ luật

| Phiên bản | Thay đổi |
|---|---|
| 1.1.0 | Bộ luật ban đầu. |
| 1.2.0 | Thêm luật tạm `tam-thoi` ("tạm bỏ", "tạm tính", "tạm thời"), vốn bị phân loại sai là bền. |
| 1.3.0 | Thêm dấu hiệu bền: "quy định", "yêu cầu", "khuyến nghị", "đề xuất", "không muốn/bật/tạo/…", "nếu … thì", "do …", "tránh", "giả thuyết", "suy ra", "đính chính", "là sai". |
| 1.3.1 | "duyệt" thêm vào dấu hiệu bền, nhưng KHÔNG khi đứng sau "chờ" (vì "đang chờ duyệt" là trạng thái tạm). Lỗi này được phát hiện nhờ kiểm thử dry-run. |
| 1.3.2 | Thêm "cấu trúc", "kiến trúc", "thiết kế", "DTO" vào dấu hiệu bền; thêm "khi … thì" như điều kiện bền. |

### Kiểm tra luật trên dữ liệu thật (đọc, không sửa nhãn)

- Đọc 54 fact có luật tạm đơn (plan bản 1.1.0): phần lớn đúng là trạng thái tạm (kết quả chạy test, nhánh và
  commit, "chưa kiểm", đường dẫn file báo cáo).
- Kiểm 9 cụm được nêu cụ thể, sau bản 1.3.2: 8 cụm thành `khong-chac`, đúng với yêu cầu (không chắc thì giữ).
  Cụm "đang chờ LongNP quyết" còn hai mục: một mục là `tam` (đúng) và một mục là `khong-chac`.
- Đọc 61 fact có từ hai luật tạm trở lên (plan bản 1.3.1): phần lớn là trạng thái tạm thật. Một số mục vẫn
  là ca mơ hồ, như lịch sử commit ("đã gộp và push nhánh …") và ghi chú về một đợt làm việc. Các ca này
  vẫn là `tam` theo luật. Lần gán nhãn lại mẫu 100 sau khi áp dụng sẽ đo được chúng.
- Đây là đọc mẫu có chủ đích, không phải kiểm tra toàn bộ 2.235 ký ức. Bộ luật chưa được xác nhận cho toàn bộ.

## 5. Lấy mẫu để gán nhãn lại

```bash
node memory-prune.mjs sample --seed 20261224 --size 100
node memory-prune.mjs sample --seed 20261224 --size 100 --assume-applied .artifacts/mem5/plan-<đợt>.json
```

- Rút không hoàn lại bằng PRNG mulberry32 trên danh sách `(bank, id)` đã sắp xếp: cùng seed và cùng
  quần thể cho cùng mẫu, không phụ thuộc thứ tự server trả về.
- Chỉ lấy mục còn hiệu lực. `--assume-applied` loại các mục mà kế hoạch đã duyệt sẽ tắt, sau khi
  kiểm mã toàn vẹn của kế hoạch.
- `sample-seed-<seed>-<thời điểm>.txt`: `N. <bank> <wor|exp|obs> | <nội dung>`, **không có nhãn**, để người
  dùng gán nhãn tay.
- `sample-seed-<seed>-<thời điểm>.json`: chỉ có id, loại, dấu vân tay; không có nội dung, không có nhãn.

## 6. Ước tính và mục tiêu 25%

Ước tính tỷ lệ tạm sau áp dụng là **ước lượng**, không phải kết quả đo. Công thức in trong báo cáo:

- Theo mốc: `max(0, b·N − R) / (N − R)`, tại `R_lo` và `R_hi`, với `b` là mốc 38% (`--baseline-pct`).
  Giả định mọi mục bị bỏ là tạm thật.
- Theo bộ phân loại: cận dưới `tam_còn_lại / (N − R_lo)`, cận trên `(tam + khong-chac còn lại) / (N − R_lo)`.
- `N` là số còn hiệu lực của hai bank, `R_lo` là số fact bị tắt cộng observation có mọi nguồn bị tắt,
  `R_hi` là `R_lo` cộng observation có một phần nguồn bị tắt.
- Mốc 38% đo trên 100 mục, nửa khoảng tin cậy 95% xấp xỉ **±9,5 điểm phần trăm**, tức mốc nằm trong khoảng
  28,5% đến 47,5%. Ước tính tỷ lệ phải mang sai số này.
- Ước tính tính gộp hai bank. Không báo riêng từng bank.

Với kế hoạch hiện hành (100 fact tắt, 60 blocked, 386 khong-chac giữ lại):

| Cách tính | Kết quả |
|---|---|
| Theo mốc 38%, tại `R_lo` (R = 256) | **30,0%** |
| Theo mốc 38%, tại `R_hi` (R = 262) | 29,8% |
| Theo mốc, nếu mốc thật là 28,5% (cận dưới sai số) | 19,3% |
| Theo mốc, nếu mốc thật là 47,5% (cận trên sai số) | 40,7% |
| Theo bộ phân loại: cận dưới / cận trên | 13,7% / 33,2% |

**Kết luận: chưa đạt 25% với kế hoạch hiện hành.** Ước tính điểm là 30,0%, cao hơn cả lần chạy trước
(27,5% ở bộ luật 1.2.0). Nguyên nhân: các sửa luật làm nhiều mục tạm bị chuyển sang `khong-chac`, và
`khong-chac` được giữ lại. Đó là đúng nguyên tắc, nhưng nó đẩy tỷ lệ ước tính lên.

**Cần thêm bao nhiêu:** theo mốc 38%, mỗi mục tạm bị tắt thêm làm tử số và mẫu số cùng giảm 1. Để đạt 25%:

- Từ `R_lo` (R = 256): tắt thêm khoảng **132 mục tạm**, tức (593,3 − x)/(1.979 − x) = 0,25 cho x ≈ 131,4.
- Từ `R_hi` (R = 262): khoảng **126 mục tạm**.

Số này là cách tính theo công thức trong phần này. Con số kiểu "khoảng 388" không tái lập được từ công thức
đó, nên không dùng.

Các nguồn có thể đóng khoảng cách:

- 60 mục `blocked`: ngay cả khi tắt hết và tất cả đều là tạm, tỷ lệ chỉ còn khoảng 27,8%. Không đủ để về 25%.
- 386 mục `khong-chac`: đây là nguồn chính. Cần người dùng đọc và quyết định từng mục.
- Một mục bền bị tắt nhầm sẽ làm tỷ lệ **tăng** (mẫu số giảm, tử số không đổi). Mỗi lần tắt phải là mục
  tạm thật.

Ước tính này giả định mọi mục bị bỏ là tạm thật. Nếu có mục bền bị bỏ, tỷ lệ thật sẽ cao hơn con số này.
Sai số ±9,5 điểm của mốc lớn hơn khoảng cách tới 25%, nên **chỉ con số gán nhãn lại mẫu 100 sau khi áp
dụng** mới trả lời được câu hỏi có đạt 25% hay không.

Một giới hạn về mô hình R: đo trên hai trường hợp (phần 9), observation nhiều nguồn bị xoá hoàn toàn khi
một nguồn bị tắt. Nếu đúng, `R_hi` gần thực tế hơn `R_lo`. Cần đo thêm trước khi tin hẳn.

Một giới hạn nữa: observation tạm có fact nguồn được giữ lại vẫn được tính là tạm trong mẫu số.
Công cụ không tắt được những observation này. Trong ước tính, chúng nằm trong cận trên của phân loại.

Số observation trong plan hiện hành (1.3.2, `plan-2026-12-24T06-44-57-795Z.json`), tính từ các mục plan:

- Tổng 1514 observation: ben 956, khong-chac 190, tam 368.
- Trong 368 observation tam: 156 bị cắt hoàn toàn, 6 bị cắt một phần, 206 không bị cắt.
- Vậy **212 observation tam** (206 không bị cắt và 6 cắt một phần) còn lại sau đợt, và không tắt được bằng công cụ.

Các số 412, 200 và 212 từng nêu trong bản rà soát là của plan cũ hơn. Số hiện hành là 368, 156 và 212.

## 7. Áp dụng (`--apply --plan`)

```bash
node memory-prune.mjs --apply --plan .artifacts/mem5/plan-<đợt>.json --yes
node memory-prune.mjs --apply --plan <plan> --yes --yes-force <N>   # khi có mục ép (tat-ke-ca-observation)
```

Thứ tự, dừng ở bước đầu tiên không qua, trước mọi PATCH:

1. **Khoá**: `${XDG_STATE_HOME:-~/.local/state}/memory-prune/lock`, tạo độc quyền. Khoá của tiến trình
   đã chết được thay. Không lấy được khoá: mã 2, không gọi mạng.
2. **Toàn vẹn và bộ luật**: mã toàn vẹn của kế hoạch, phiên bản và băm bộ luật, cấu trúc mục, hành động
   có khớp luật không, tập observation của mục ép có khớp không. Không gọi mạng.
3. **Kiểm tra trước toàn bộ** (chỉ GET): mọi mục kế hoạch phải còn khớp (dấu vân tay, loại, nhãn). Mục đã
   bị xoá, bị tắt bởi lý do khác, hoặc observation dẫn xuất đổi nội dung hay mất không do đợt này cắt: từ
   chối. Chốt observation được kiểm lại trên dữ liệu hiện tại.
4. **Xác nhận**: `--yes` khi có mục cần tắt. Mục ép cần `--yes-force <N>`, với N là số mục ép còn phải tắt.
   Sai số thì từ chối.
5. **Sao lưu**: `pg_dump` vào `backup/db/hindsight-pre-mem5-<đợt>-<thời điểm>.dump` của checkout chính,
   kiểm chứng bằng `pg_restore --list`. Chỉ sao lưu khi có mục cần ghi và có bank thật (không sao lưu khi
   chỉ có bank `mem5-thu-*`).

Sau đó, với từng mục theo thứ tự kế hoạch, công cụ **kiểm tra lại** ngay trước PATCH (GET fact, list
observation hiện tại, chốt lại). Nếu có thay đổi không an toàn, đợt **dừng đúng tại mục đó** (mã 2), các mục
sau không nhận PATCH. Observation mới có nhãn tam không làm dừng; nhật ký ghi `observation-moi`.

Lỗi mạng hoặc 5xx tại một PATCH: công cụ đọc lại trạng thái. Nếu PATCH đã có hiệu lực thì coi là xong.
Nếu chưa, đợt dừng (mã 2) và chạy lại đúng lệnh sẽ làm tiếp.

### Nhật ký

`journal-<đợt>.jsonl` nằm cạnh file kế hoạch (đổi bằng `--journal`). Chỉ thêm dòng, fsync từng dòng.
Các loại dòng: `intent` (trước PATCH), `done` (đã xong), `drift` (dừng đợt), `observation-moi`, `restored`.
Nhật ký không chứa nội dung ký ức. Khi chạy lại, trạng thái trên server là nguồn sự thật.

### Chạy lại

Chạy lại đúng lệnh `--apply` với cùng kế hoạch là an toàn về mặt thiết kế: mục đã tắt bởi đợt
(lý do `mem5:<đợt>`) được bỏ qua, không PATCH lại. Nếu không còn mục nào cần tắt, không cần `--yes`
và không sao lưu lại. Phần này được kiểm bằng server giả trong `tests/memory-prune/`. **Chưa đo chạy lại
trên Hindsight thật.**

## 8. Khôi phục theo nhật ký (`restore`)

```bash
node memory-prune.mjs restore --journal .artifacts/mem5/journal-<đợt>.jsonl                 # chỉ liệt kê
node memory-prune.mjs restore --journal <journal> --apply                                   # cả đợt
node memory-prune.mjs restore --journal <journal> --only tci-pe/<id> --only tci-pe/<id2> --apply
```

- Mặc định chỉ liệt kê (GET), không ghi, không ghi nhật ký, không cần khoá.
- Chỉ đổi mục thoả đủ ba điều kiện: có trong nhật ký của đợt, đang `invalidated`, và lý do đúng `mem5:<đợt>`.
- `--only` nhận đúng dạng `<bank>/<memory_id>`. Id trần, bank lạ, mục không có trong nhật ký, hoặc mục bị
  tắt bởi lý do khác đều bị từ chối **trước mọi PATCH** (mã 2).
- Khi khôi phục cả đợt, mục bị tắt bởi lý do khác được bỏ qua và báo, không bị đụng.
- Mục đã mất trên server hoặc đã valid: bỏ qua.
- Khôi phục ghi PATCH `{state: "valid", reason: "mem5:<đợt>:khoi-phuc"}`, không sao lưu, và dùng khoá.
- Khôi phục **không** đưa observation đã bị cắt trở lại. Observation mới được consolidation sinh ra từ fact
  đã khôi phục (phần 9).

## 9. Đã đo và chưa đo

Đo trên bank tạm `mem5-thu-<hex>`, do `tests/memory-prune/live-temp-bank.mjs` tự tạo và tự xoá
(`MEM5_LIVE=1`). Nội dung bịa: ba tài liệu, hai fact cùng chủ đề. Có 7 lần chạy:

- Lần 1 đến 3 thất bại vì lỗi trong script: đọc sai trường, khớp theo chữ, thiếu `--yes-force`. Không phải lỗi
  của công cụ. Đã sửa.
- Lần 4 đến 7 đạt toàn bộ khẳng định. Mỗi lần đều xoá bank và kiểm lại danh sách bank.
- Lần 7 là lần chạy có thêm lần cắt thứ hai (xem dưới). Lần 7 không có observation nhiều nguồn trước
  lần cắt thứ nhất nên không đo được ở đó; sau khôi phục, consolidation sinh observation `[A, B]` và được
  đo ở lần cắt thứ hai.

**Đã đo (lần 6, bộ luật 1.3.2, có ghi id):**

- Tắt fact qua `--apply`: fact chuyển sang `invalidated`, có lý do tắt.
- Recall trước khi tắt có observation dẫn xuất từ fact đó. Sau khi tắt: không còn fact, và observation
  dẫn xuất không còn trong list valid và recall. Kết quả này lặp lại ở lần 4 và 5.
- **Observation nhiều nguồn khi một nguồn bị tắt** (đo lần 6 và lần 7, n = 2): observation `[A, B]` trước khi
  tắt A. Sau khi tắt A, observation này bị **xoá hoàn toàn** (GET trả 404; không còn trong list và recall),
  không chỉ bớt nguồn. Cả hai lần đều như vậy. Vẫn chỉ là hai trường hợp, chưa đủ để kết luận chung, nhưng
  cho thấy `R_hi` có thể gần thực tế hơn `R_lo`.
- **Lần cắt thứ hai trên observation nhiều nguồn** (lần 7, sau khôi phục): observation `[A, B]` do
  consolidation sinh lại; tắt A lần nữa thì observation bị xoá hoàn toàn (GET 404; không trong list, không
  trong recall). Kết quả: xoá hoàn toàn, không giữ lại `[B]`, không đổi.
- Khôi phục: fact trở về `valid`. Observation cũ không quay lại (lần 5 và 6: id khác). Consolidation sinh
  observation mới từ fact đã khôi phục.
- Lần 6, sau khôi phục: observation `[A, B]` mới (id khác) và một observation `[B]` mới. Không có observation
  nào của A quay về nguyên trạng.
- Lần 5, một observation có sẵn của fact B (vốn chỉ có nguồn B) sau khôi phục có thêm nguồn A (`[B, A]`).
  Đây là observation nhiều nguồn có được từ consolidation sau khôi phục, không phải do tắt.

**Chưa đo:**

- Observation nhiều nguồn khi tắt: mới hai trường hợp (lần 6 và lần 7), cả hai đều xoá hoàn toàn. Chưa biết có luôn xoá hoàn toàn hay không,
  và với observation nhiều hơn hai nguồn.
- Observation tạm không tắt được: đây là theo mô tả API (chỉ world và experience sửa được). Chưa đo trực
  tiếp bằng PATCH lên observation.
- Chạy lại `--apply` trên Hindsight thật: mới kiểm bằng server giả.
- Sai số của mốc 38%: chưa đo. Chỉ có trong ước tính phần 6.
- Dry-run trên bank thật với luật mới chưa được gán nhãn lại bằng tay: chỉ có ước tính.

## 10. Mã thoát và rủi ro

- `0`: thành công. `2`: lỗi sử dụng, từ chối, khoá bận, drift, bị ngắt, hoặc lỗi Hindsight.
- Mã `1` không được dùng: `memory-prune.mjs` chỉ trả `0` hoặc `2` (kiểm bằng tìm `return` trong mã).
  Riêng `live-temp-bank.mjs` có mã `1` cho khẳng định thất bại, và mã `2` cho chưa chứng minh được hoặc lỗi.
- Chưa có lần ghi nào lên `tci-pe` hay `tci-clm`. Muốn áp dụng thật, người dùng duyệt kế hoạch và chạy sau.

Rủi ro cần nhớ:

- Khôi phục đưa fact về `valid`, nhưng observation sinh lại có thể khác bản cũ, và có thể gộp thêm
  nguồn từ fact khác (đã thấy ở phần 9).
- Giữa lần kiểm tra cuối và PATCH còn vài mili giây. Chỉ chạy áp dụng khi không có consolidation đang chạy.
- Ước tính tỷ lệ tạm dựa trên mốc 38% có sai số ±9,5 điểm. Chỉ nên tin con số gán nhãn lại sau khi áp dụng.
- Mục tiêu 25% chưa đạt với kế hoạch hiện hành (phần 6).
