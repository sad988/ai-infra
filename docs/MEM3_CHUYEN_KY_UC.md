# MEM-3 — Đưa ký ức bank `memory` về đúng bank dự án

Công cụ `memory-migrate.mjs` chuyển document và các lượt `retain` bị lỗi trong
bank chung `memory` về đúng bank Hindsight của từng dự án: `tci-clm`, `tci-pe`,
`ade`. Mục không chắc chắn **ở lại `memory`** cho người dùng quyết — công cụ
không đoán, không xoá gì ở bank nguồn.

```
node memory-migrate.mjs                 # chạy thử (mặc định, chỉ GET)
node memory-migrate.mjs --apply --plan <file>
node memory-migrate.mjs rollback --migration <id> [--apply]
```

Bank Hindsight mặc định `http://127.0.0.1:8888` (đổi bằng `--base-url`).

## 1. Chạy thử (mặc định)

Không cờ nào = chạy thử. Công cụ **chỉ gọi GET**: đọc bank nguồn, ba bank đích,
thư mục `~/.paseo/ade-runs` rồi in bảng phân loại từng document và từng operation
`retain` lỗi (đích, lý do, độ chắc chắn), đồng thời ghi:

- `.artifacts/mem3/plan-<thời điểm>.json` — kế hoạch, **không chứa nội dung**
  ký ức (chỉ id, sha256, đích, action, timestamp).
- `.artifacts/mem3/report-<thời điểm>.md` — báo cáo có trích đoạn ngắn cho mục
  chưa chắc chắn (nằm trong `.artifacts/`, không vào git).

```
node memory-migrate.mjs --out-dir .artifacts/mem3
```

Cột `action` trong bảng:

| action | nghĩa |
|---|---|
| `transfer` | chắc chắn (`cao`) hoặc đã có quyết định — sẽ ghi khi `--apply` |
| `stay` | `vua`/`thap`, chưa chỉ định — ở lại `memory` |
| `keep` | người dùng quyết giữ lại qua `--decisions` |
| `skip` | đã có ở đích / trùng nội dung / đã migrate |
| `conflict` | `document_id` đã nằm ở bank đích khác — **không ghi** |
| `invalid` | op payload không đúng 1 content, hoặc thiếu ngày hợp lệ |

Mã thoát: `0` thành công, `1` có mục lỗi/còn pending, `2` lỗi sử dụng/hệ thống.

### Cảnh báo thường gặp khi chạy thử

- `cảnh báo ade-runs: ...` — thư mục `~/.paseo/ade-runs` thiếu/trống/có file
  JSON hỏng: mất một nguồn bằng chứng (mã run ADE), phân loại chạy tiếp nhưng
  một số mục có thể rơi xuống `vua`/`thap`. Đổi thư mục bằng `--ade-runs-dir`.
- `bank đích 'X': chưa tồn tại (404) — sẽ được tạo khi --apply` — bình thường;
  `ade` có thể chưa có bank.
- `event_date ...` / `cảnh báo: ...` trong cột lý do của bảng, report và plan
  JSON — cảnh báo ngày gốc, gồm hai trường hợp khác nhau:
  - `event_date` **hợp lệ nhưng thiếu múi giờ** → gửi **nguyên chuỗi** đó
    (có cảnh báo), không suy diễn múi giờ.
  - `event_date` **sai định dạng** (hoặc không phải chuỗi) → dùng `created_at`
    gốc và lưu giá trị cũ vào metadata `source_event_date_raw`.
  - `event_date` vắng mặt/rỗng → dùng `created_at` gốc (không cảnh báo).
  - `created_at` gốc cũng không hợp lệ → mục `invalid`, không bao giờ dùng giờ
    hiện tại hay bỏ trống timestamp.
- `nguồn memory: N document, M op retain lỗi (K op không hợp lệ)` — K op có
  payload khác 1 phần tử `contents`, cần xem tay trong report.

## 2. Sửa quyết định cho mục không chắc chắn

Tạo file JSON (ví dụ `.artifacts/mem3/decisions.json`, không commit):

```json
{
  "doc:<id-document-nguồn>": "tci-clm",
  "op:<id-operation-nguồn>": "keep",
  "doc:<id-khac>": "tci-pe"
}
```

Giá trị chỉ nhận `tci-clm` | `tci-pe` | `ade` | `keep`. Khoá phải đúng dạng
`doc:<id>` / `op:<id>` và trỏ tới mục thật trong nguồn — sai chính tả, giá trị
lạ (`Keep`, `TCI-CLM`...) bị **từ chối** thay vì bỏ qua âm thầm. Chạy lại chạy
thử với `--decisions` để xem action mới, rồi tạo plan mới.

## 3. `--apply`

```
node memory-migrate.mjs --apply --plan .artifacts/mem3/plan-<...>.json --yes
```

- **Bắt buộc `--plan`** trỏ đúng file plan đã duyệt. Mục không có trong plan,
  hoặc có `sha256`/`document_id` đã đổi so với lúc lập plan, bị bỏ qua và báo
  lại — phải chạy thử lập plan mới.
- **Sao lưu trước mọi ghi**: `pg_dump -Fc` chạy trong container
  `hindsight-postgres` (user/db lấy từ biến môi trường trong container, host
  không đọc `.env`), ghi vào `backup/db/hindsight-pre-mem3-<migration>-<stamp>.dump`
  của checkout chính, kiểm chứng bằng `pg_restore --list` rồi mới đổi tên. Sao
  lưu không đạt → **không ghi gì**. Đổi thư mục bằng `--backup-dir`.
- **Xác nhận**: có terminal sẽ hỏi gõ `apply`; không TTY (script/CI) chỉ cảnh
  báo — dùng `--yes` để xác nhận rõ ràng.
- **Chỉ ghi mục `transfer`** và chỉ khi `confidence=cao` hoặc có decision trỏ
  bank đích — mục `vua`/`thap` không decision bị từ chối, không POST.
- Bank đích trả 404 được coi là rỗng và **được tạo** (`PUT /banks/{bank}`)
  trước lượt retain đầu tiên của bank đó.
- `--max-pending <1-4>`: cửa sổ operation chưa kết thúc (mặc định 4 — giới hạn
  để recall của phiên khác không bị chậm).
- `--target-prefix <p>` + `--skip-backup`: chỉ để **diễn tập** — bank đích hiệu
  lực là `<p><bank>` (ví dụ `tmp-mem3-test-tci-clm`); `--skip-backup` chỉ được
  chấp nhận khi mọi bank đích đều bắt đầu `tmp-mem3-`. Không dùng cho bank thật.

### Đọc tổng kết

```
=== Kết quả apply migration mem3-... ===
bank nguồn 'memory': 63 document (giữ nguyên)
bank đích 'tci-clm': 12 document
bank đích 'tci-pe': 20 document
done=30 already=2 errors=1 pending=0
```

- `done` = document đã ghi và **xác nhận** (đọc lại: nội dung, event_date, tag,
  metadata khớp); `already` = đã có từ trước/chạy lại; `errors` = mục lỗi hẳn;
  `pending` = operation còn chạy — chạy lại `--apply` cùng plan để tiếp tục.
- Sau apply luôn in số document hai bên: bank nguồn **không đổi**, bank đích
  tăng theo số document chuyển (xem mục 7 vì sao số *ký ức* có thể khác).
- `(dừng sớm: 3 mục lỗi liên tiếp)` — công cụ ngừng gửi mới sau 3 mục lỗi hẳn
  liên tiếp, vẫn theo dõi nốt operation đang chờ rồi thoát mã 1.

## 4. Chạy lại sau khi bị ngắt / mất mạng / 503

An toàn để chạy lại `--apply` với **cùng file plan** nhiều lần:

- Mỗi mục có `document_id` ổn định (`mem3-doc-<id nguồn>` / `mem3-op-<id>`) và
  `operation_id` = uuid5(migration, bank đích, document_id, lần thử). Gửi lại
  cùng `operation_id` trong cùng bank trả operation cũ — **không sinh bản
  trùng**.
- Trước khi gửi, công cụ tra operation_id lần 1, 2, ...: gặp `pending`/
  `processing` thì **theo dõi tiếp, không gửi lại**; `failed`/`cancelled`/
  `completed` mà document chưa có thì dùng lần thử kế.
- Mất phản hồi POST → gửi lại cùng `operation_id`. Gặp 503 → chờ theo
  `Retry-After` (tối đa 60s), thiếu/sai thì backoff 5-10-20-40-60s; quá 5 lần
  gửi lỗi liên tiếp thì mục đó tính lỗi.
- Bị ngắt giữa chừng (Ctrl-C, mất mạng, quá `maxRounds`): chạy lại đúng lệnh
  `--apply --plan <file>` — mục đã xong báo `already`, mục đang chạy được theo
  dõi tiếp, không phải làm gì thêm. Không cần file trạng thái.

## 5. Rollback một đợt migration

```
node memory-migrate.mjs rollback --migration mem3-<...>            # chỉ liệt kê
node memory-migrate.mjs rollback --migration mem3-<...> --apply    # xoá
```

- "Document mang dấu đợt" = `document_id` bắt đầu `mem3-` **và**
  `document_metadata.migration` đúng id đợt — không đụng document khác, không
  đụng bank nguồn `memory`.
- Bank do đợt migrate tạo mới (ví dụ `ade`) vẫn còn sau rollback, có thể rỗng —
  xoá bank là quyết định thủ công của người dùng.
- Rollback xoá document ở bank đích; các ký ức (memory) trích xuất từ document
  đó cũng bị xoá theo (đã kiểm chứng: recall trả 0 kết quả sau rollback).
- Với diễn tập có `--target-prefix` phải truyền lại cùng prefix.

## 6. Khôi phục database — phương án cuối

Mỗi lần `--apply` trên bank thật đều có dump `pg_dump -Fc` đã kiểm chứng trong
`backup/db/`. Khôi phục toàn bộ là **phương án cuối** vì mất mọi ký ức ghi sau
thời điểm sao lưu:

```bash
# Dừng Hindsight trước (chạy từ checkout chính /home/longnp/ai-infra, nơi có
# docker-compose.yaml và .env):
cd /home/longnp/ai-infra && docker compose stop hindsight-server

# Kiểm tra dump đọc được — <ĐƯỜNG_DẪN_DUMP> là đường dẫn tuyệt đối mà công cụ
# đã in lúc sao lưu (dạng /home/longnp/ai-infra/backup/db/hindsight-pre-mem3-*.dump)
docker exec -i hindsight-postgres sh -c \
  'cat > /tmp/restore.dump && pg_restore --list /tmp/restore.dump >/dev/null; rc=$?; rm -f /tmp/restore.dump; exit $rc' \
  < /home/longnp/ai-infra/backup/db/hindsight-pre-mem3-<migration>-<stamp>.dump

# Khôi phục trong MỘT transaction — lỗi giữa chừng rollback toàn bộ, DB không
# bị nửa vời. --clean --if-exists xoá object cũ trước khi nạp.
docker exec -i hindsight-postgres sh -c \
  'cat > /tmp/restore.dump && pg_restore --clean --if-exists --single-transaction -U "$POSTGRES_USER" -d "$POSTGRES_DB" /tmp/restore.dump; rc=$?; rm -f /tmp/restore.dump; exit $rc' \
  < /home/longnp/ai-infra/backup/db/hindsight-pre-mem3-<migration>-<stamp>.dump

# Bật lại Hindsight:
cd /home/longnp/ai-infra && docker compose start hindsight-server
```

Lưu ý: `rc=$?; rm -f ...; exit $rc` giữ đúng mã thoát của `pg_restore` — nếu
bỏ `rc`/`exit`, lỗi restore bị `rm` che và lệnh trả 0 giả. Chỉ dùng đường dẫn
dump tuyệt đối trong `backup/db/` của checkout chính (nơi `docker compose`
được chạy), không dùng bản trong worktree.

Ưu tiên `rollback --migration` trước; chỉ khôi phục dump khi rollback không đủ
(ví dụ migration ghi sai hàng loạt).

## 7. Vì sao số ký ức hai bên có thể khác

`retain` không copy document nguyên văn: Hindsight **trích xuất lại ký ức bằng
LLM** ở bank đích, nên cùng một nội dung có thể sinh số memory khác (gộp/tách
fact khác nhau, model khác phiên bản). Đối chiếu trước/sau phải theo **document**
(`document_id`, `original_text`, `retain_params.event_date`, tags, metadata) —
không theo số memory. Đây là hành vi của Hindsight, không phải lỗi migration.

## 8. Quy tắc đã kiểm chứng trên bank tạm

Đã chạy trọn vòng trên Hindsight thật với bank `tmp-mem3-*` và nội dung bịa
(2026-12-23, nhiều lượt; các lượt sau chạy bằng script có `finally` — chỉ xoá
bank khớp prefix của run, kiểm tra lại danh sách bank sau dọn):

- Bank đích chưa tồn tại được tạo khi `--apply` lần đầu (`PUT /banks/{bank}`;
  POST `/memories` vào bank chưa có cũng tự tạo bank — đã kiểm chứng).
- `event_date` quá khứ → `retain_params.event_date` và `mentioned_at` của ký
  ức trích xuất giữ nguyên ngày gốc; `event_date` vắng mặt → dùng `created_at`
  gốc (kiểm chứng: `event_date` đích = `created_at` nguồn từng ký tự).
- Tag viết thường, `_`/khoảng trắng → `-`, bỏ trùng: nguồn
  `["  TCI_PE  ","My_Tag X","Q-163","tci-pe"]` → đích `["my-tag-x","q-163","tci-pe"]`.
- Metadata nguồn là chuỗi, metadata gốc giữ nguyên.
- Chạy lại `--apply` cùng plan: `already`, không thêm document/operation.
- Rollback chọn lọc: bank đích có sẵn doc thường + doc `mem3-*` của migration
  khác → chỉ doc của đợt bị xoá, hai doc kia còn nguyên.
- Riêng nhánh `event_date` **sai định dạng** (server thật từ chối timestamp
  không-ISO nên không seed được) và op retain `failed` → document: chỉ kiểm
  chứng bằng test fake-hindsight + formal FP, chưa chạy trên bank tạm thật.

## 9. Lệnh mẫu cho bank thật

```bash
# 1. Chạy thử, đọc bảng + report
node memory-migrate.mjs --out-dir .artifacts/mem3

# 2. (tuỳ chọn) sửa .artifacts/mem3/decisions.json rồi chạy lại với --decisions

# 3. Duyệt plan-<...>.json rồi áp dụng — sao lưu DB tự động trước khi ghi
node memory-migrate.mjs --apply --plan .artifacts/mem3/plan-<...>.json --yes

# 4. Nếu còn pending/lỗi: chạy lại đúng lệnh trên để tiếp tục

# 5. Sai thì rollback đúng đợt
node memory-migrate.mjs rollback --migration mem3-<...> --apply
```

**Không làm**: không xoá/sửa gì trong bank `memory`; không gọi endpoint
`/operations/{id}/retry` (nó ghi `mentioned_at` = lúc chạy lại); không xử lý 19
lượt lỗi đã cứu riêng của tci-clm/tci-pe; không tạo bank cho dự án khác.
