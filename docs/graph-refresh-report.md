# Báo cáo: graph-refresh — status, restore & systemd timer

Phần bổ sung của `graph-refresh.sh`: ba lệnh vận hành `status`, `restore`,
`timer` cùng các đảm bảo an toàn đi kèm, xây trên nền giao dịch dựng
chụp→dựng→chấp nhận/khôi phục của phần core.

## 1. `status [--project DIR]`

Chỉ-đọc (không khoá, không gọi docker — fingerprint chế độ `light` bỏ dòng
image). Exit code: `0` ổn, `1` có dự án cũ/lỗi, `2` sai tham số/cấu hình.

Mỗi dự án in: trạng thái lần dựng cuối, từng repo con **lệch HEAD** so với
dấu vết đã lưu (kể cả repo mới thêm, repo bị bớt, repo lồng/submodule),
kèm nhánh hiện tại, HEAD rút gọn và số commit `+thêm/-bớt` hai chiều
(`rev-list --count`; `unborn`/`error`/SHA mất → nhãn riêng, không đếm).

**"Đồ thị cũ" tính từ lúc BẮT ĐẦU LỆCH, không phải từ lần dựng cuối**: mốc
onset = mục reflog `HEAD@{unix}` sớm nhất sau `fp_captured` (thời điểm chụp
dấu vết của lần dựng thành công cuối, ghi vào `meta.env` từ phần core) trên
**từng repo lệch**, lấy min; repo không có reflog lùi về `fp_captured` của
chính nó — nên dự án im lâu rồi vừa commit không bị báo oan, còn dự án lệch
quá `GRAPH_STALE_HOURS` vẫn bị báo kể cả khi timer chưa chạy lại. Mọi đọc
git đều đặt `GIT_CEILING_DIRECTORIES` để repo bị xoá `.git` không leo lên
repo cha.

Cảnh báo thêm (không đổi exit code): `scan_root` trong
`.graphify_build_state.json` lệch `/workspace/<rel>`; file build-state
không phải JSON hợp lệ (bắt lỗi jq, không chết với mã 5); systemd user
timer `graphify-refresh` chưa enable/active; `.graphifyignore` đã đổi so
với lúc dựng; `last_result=restored` (đồ thị đang là bản prev được ghim);
`last_result=error` (lần dựng gần nhất lỗi → exit 1); `last_result=
skipped|busy` vẫn in `last_error` (vd container dừng, khoá bận) — trước đây
bị ẩn; `restore.inflight` còn sót (restore trước bị giết giữa chừng).

## 2. `restore --project DIR [--wait]`

Khôi phục **cả bộ** file graphify quản lý từ `prev/` (bản chụp graphify-out
trước lần dựng gần nhất) bằng `replace_graphify_out` — nguyên tử từng file,
giữ mtime, không bao giờ làm `graphify-out/` biến mất.

- **Kiểm tra prev hai lần**: trước khi chờ khoá (fail-fast) và **sau khi đã
  giữ khoá** — `--wait` có thể chờ lâu, tiến trình khác có thể xoay/xoá
  `prev` trong lúc đó. Hợp lệ = có `prev/graphify-out/graph.json` và
  `graph_node_count != -1` (loại cả `'{}'` — chỉ "là JSON object" chưa đủ).
- **`replace_graphify_out` siết lại**: `src` khác rỗng mà không tồn tại →
  trả lỗi thay vì coi là "rỗng" rồi xoá mất file đang dùng.
- **Dấu vết đi kèm prev**: `finish_build` giờ ghi `prev/fingerprint.txt`
  **và** `prev/build.env` (`last_success`, `fp_captured` của lần dựng tương
  ứng). `restore` trả `fingerprint.txt` + hai mốc thời gian đó về state →
  `status` so đúng code mà đồ thị đang hiển thị (báo lệch nếu code hiện tại
  khác code của prev). Prev đời cũ không có dấu vết → cảnh báo, dùng mốc
  gần nhất.
- **Ghim (`fingerprint.pinned`)**: restore chụp dấu vết HIỆN TẠI (chế độ
  light — không gồm dòng `image`, vì container có thể chưa tồn tại và image
  id sẽ đổi khi container được tạo lại; `needs_build` so pin sau khi bỏ
  dòng `image` ở cả hai phía) vào file riêng; `needs_build` bỏ qua khi pin
  khớp — `update` không dựng đè bản vừa khôi phục cho tới khi code thật sự
  đổi; `--always` vẫn ép dựng; lần dựng thành công xoá pin. Sửa lỗi
  reviewer: trước đây giữ nguyên `fingerprint.txt` của lần dựng cuối nên
  code đã đổi sau lần dựng đó sẽ khiến update dựng lại ngay, ghi đè bản
  vừa restore.
- **`restore.inflight`**: `cmd_restore` tạo marker trước `replace_graphify_out`
  và xoá sau khi xong — bị giết giữa chừng thì `graphify-out` có thể lẫn
  file cũ/mới; `recover_pending_restore` (chạy trong `recover_all_inflight`
  của update và khi restore lại) ghi lại nguyên `prev` (idempotent), prev
  hỏng/không an toàn thì giữ marker. `status` báo marker còn sót.
- **Khoá container được GIỮ suốt lúc ghi** (`container_restore_lock` +
  `container_restore_unlock`), không chỉ thăm dò: `docker exec` nền chạy
  `flock -w W LOCK sh -c 'echo GR_LOCKED; exec sleep DUR'`, script poll
  `GR_LOCKED` tới khi giữ được khoá, nhả bằng `pkill` tiến trình sleep đó.
  Lý do: một `docker exec flock -w` mồ côi (host bị giết giữa build trước)
  có thể đang xếp hàng chờ khoá — thăm dò-rồi-nhả để nó lấy khoá ngay sau
  đó và dựng đua với khôi phục. Khi đang giữ, mọi flock khác phải xếp
  hàng; nhả xong, mồ côi nếu có sẽ dựng MỘT lần bình thường qua đánh giá.
  Ba trạng thái: container dừng → trả 1 (khoá host là đủ, không giữ gì);
  đang chạy + giữ được → 0; bận/quá hạn/docker lỗi → 2, caller giữ nguyên
  pending/inflight/prev. Tiến trình nền được spawn sau khi đóng `LOCK_FD`
  để docker exec mồ côi không giữ khoá host qua fd kế thừa.
- `restore` **không `--wait` thoát lỗi ngay** khi tiến trình khác giữ khoá
  host (khác `update` bỏ qua êm).

## 3. `timer install|uninstall`

Unit systemd **user** sinh từ mẫu `systemd/*.in` trong repo (script tự xác
định `INFRA_DIR`, không phụ thuộc cwd):

- `graphify-refresh.service`: `Type=oneshot`, `ExecStart="<script>" update`
  (bọc nháy, `%`→`%%` lúc render), `Nice=10`/`IOSchedulingClass=idle` (chỉ
  áp cho tiến trình script trên host — graphify trong container đã có
  `nice -n 19`/`ionice -c3` riêng trong lệnh `docker exec`),
  `Environment=XDG_STATE_HOME=...` khi người cài có đặt biến này để khoá/
  state của timer trùng lệnh chạy tay. `TimeoutStartSec` tính theo
  **worst-case**: `số_dự_án × [2×(LOCK_WAIT + BUILD_TIMEOUT + 15s grace)
  + LOCK_WAIT (chờ/giữ khoá container khi khôi phục) + 120s biên IO] + 900s` — đủ cho
  cả lần dựng thứ hai với `--force` sau khi graphify từ chối ghi. Giá trị
  cố định lúc cài; `install` nhắc chạy lại khi đổi cấu hình/thêm dự án.
- `graphify-refresh.timer`: `OnBootSec=10min`, `OnActiveSec=15min`,
  `OnUnitInactiveSec=15min` (tỉnh lại 15 phút sau mỗi lần service chạy
  xong), `WantedBy=timers.target`. Lưu ý đã in trong plan và ghi chú mẫu:
  CHỈ `OnBootSec` tính từ mốc boot nên máy đã bật >10 phút thì
  `enable --now` chạy `update` **ngay lập tức**; `OnActiveSec` tính từ
  lúc kích hoạt nên luôn chờ đủ 15 phút. (`Persistent=` không dùng vì
  không có `OnCalendar`.)

`install` in rõ "Sẽ làm:" (đường dẫn unit, các lệnh systemctl, công thức
timeout, cảnh báo chạy-ngay, nhắc cài lại), kiểm chứng unit vừa sinh bằng
`systemd-analyze --user verify` — **lỗi verify thì dừng, xoá unit, không
enable**. `daemon-reload` + `enable --now`. Cảnh báo khi `loginctl` báo
linger chưa bật (`loginctl enable-linger $USER`) vì timer user chỉ chạy
khi còn phiên đăng nhập. `uninstall` **không cần** `WORKSPACE_DIR`/cấu
hình/mẫu unit, disable (cảnh báo nếu thất bại thay vì nuốt lỗi), xoá cả
hai unit, daemon-reload. Thư mục unit ghi đè được bằng
`GRAPH_REFRESH_UNIT_DIR` hoặc `$XDG_CONFIG_HOME` (phục vụ test).

## 4. Kiểm chứng

- **`tests/run.sh`**: 9 suite, 379 assertion, 0 lỗi — gồm `test-08-status`
  (58 kiểm: drift repo lồng/mới/mất, reflog onset, repo không reflog vẫn
  tính, ngưỡng tuổi 23h/25h bằng `GIT_COMMITTER_DATE` giả, rebase+gc làm
  mất SHA mốc, JSON build-state hỏng, thiếu fingerprint.txt, `.git` bị
  xoá nhưng thư mục còn, `.graphifyignore` đổi, cảnh báo timer) và
  `test-09-restore` (44 kiểm: cả bộ file, prev kèm dấu vết, ghim, code đổi
  sau dựng cuối rồi restore, prev=`{}`/thiếu/hỏng/biến-mất-trong-lúc-chờ,
  `--wait` khoá host, ba trạng thái container gồm chờ khoá container được
  nhả).
- **`npx vitest run tests/formal`**: 5/5 FP pass; `formal/conformance/
  task-2.json` ánh xạ FP-1..FP-5 (accepted-shrink-is-bounded,
  crash-recovery-old-or-accepted, recovery-idempotent,
  no-lost-change-and-noop, at-most-one-writer) tới helper + bằng
  chứng hệ thống. FP-2 kiểm ngay sau `recover_inflight` rằng graph.json
  đúng byte bản cũ hoặc bản đã chấp nhận (kịch bản reject dùng
  shrink-over — graph bị từ chối nhưng đã ghi); FP-5 kiểm acquire/release,
  tiến trình `flock -w` mồ côi thật phải xếp hàng trong lúc giữ khoá,
  đếm writer=0 và recover `restore.inflight` idempotent.
- **Graphify thật** (`ai-agent-infra-graphify:0.9.127`, container tạm
  `--network none --user 1000:1000`, workspace tạm): `update --create`
  dựng 5 node; commit → rebuild 7 node; commit → rebuild 9 node; `restore`
  trả graph.json về đúng bản 7 node; `status` báo `lệch: . main HEAD=...
  +1/-0 commit` + "đã khôi phục bản prev"; `update` bị pin chặn đúng;
  `--always` dựng lại 9 node và xoá pin; `status` sạch.
- **MCP hot-reload (R8)**: `graphify/serve.py` khoá cache graph theo
  `(st_mtime_ns, st_size)` của `graph.json` — `replace_graphify_out` thay
  file bằng `mv` nguyên tử nên request sau khi dựng/khôi phục luôn thấy bản
  mới, **không cần restart** (đã đọc xác nhận trong image).

## 5. Vận hành & lưu ý

- Timer user chỉ chạy khi linger bật và có phiên; trên máy không có systemd
  user session `timer install` sẽ thất bại rõ ràng.
- Container ghi `graphify-out/` với quyền user host (`user:
  HOST_UID:HOST_GID` trong compose) — nếu chạy container bằng root, file
  graphify-out thành root-owned và `restore`/`git` phía host không ghi được
  (đã tái hiện; restore từ chối an toàn, không mất dữ liệu).
- Repo nên gitignore `graphify-out/` — cache AST của graphify có thể lớn và
  `git add -A` sẽ vấp file root-owned như trên.
- State (`fingerprint.*`, `prev/`, `meta.env`, `inflight`, `pending/`,
  `logs/`) nằm ở `${XDG_STATE_HOME:-~/.local/state}/graph-refresh/`, không
  nằm trong `graphify-out/` để không bị chính đồ thị quét nhầm.
