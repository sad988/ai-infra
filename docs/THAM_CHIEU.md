# Tham chiếu: graph-refresh, mem và công cụ dọn ký ức

Chi tiết từng công cụ. Cài đặt và cách dùng hằng ngày: [README](../README.md).

## graph-refresh — cập nhật định kỳ đồ thị Graphify

Giữ đồ thị Graphify của **mọi dự án** trong `WORKSPACE_DIR` luôn mới, chạy định
kỳ bằng systemd user timer, không cần hook trong từng repo công ty.

## Nó làm gì

- Quét `WORKSPACE_DIR` tìm mọi thư mục có `graphify-out/` (độ sâu tối đa 6,
  bỏ `node_modules`, thư mục chấm, `graphify-out` lồng).
- **Dấu vết** mỗi dự án = HEAD thật của repo gốc + mọi repo git lồng (submodule
  có `.git` dạng file vẫn tính riêng) + hash `.graphifyignore` + ID image
  container. Chỉ dựng lại khi dấu vết **đổi**; lỗi thì chờ `GRAPH_RETRY_HOURS`.
- Dựng **chỉ trong container `graphify-server`**: `flock -w/-E` (khoá trong
  container, có thời hạn chờ), `timeout -k`, `nice -n 19`, `ionice -c3`,
  `GRAPHIFY_MAX_WORKERS`, `GRAPHIFY_NO_BACKUP=1`. **Không gọi LLM** ở bước này.
- **An toàn**: chụp các file do graphify quản lý (`graph.json`, `manifest.json`,
  `GRAPH_REPORT.md`, `graph.html`, `.graphify_build_state.json`,
  `.graphify_root`, `.graphify_labels*`) vào `pending/` trước khi dựng —
  **không** chụp `cache/`, `converted/`, thư mục theo ngày (~2,5 GB ở TCI_PE);
  từ chối bản mới nếu mất node quá `GRAPH_SHRINK_MAX_PCT`% hoặc có cảnh báo
  dependency (`#1745`); khôi phục **từng file nguyên tử** (chép ra file tạm
  trong `graphify-out/` rồi `mv -f` đè) nên `graphify-out/` không bao giờ biến
  mất và MCP không đọc phải file dở; `--accept-shrink` chỉ dùng kèm
  `--project` khi chắc chắn đúng.
- Chết giữa chừng (kill -9, rớt mạng): `inflight`/`pending` được phục hồi tự
  động ở lần chạy sau.

## Dùng

```bash
./graph-refresh.sh update [--project DIR] [--create] [--always] [--wait] [--accept-shrink]
./graph-refresh.sh status [--project DIR] [--porcelain]  # exit != 0 khi có dự án cũ/lỗi
./graph-refresh.sh restore --project DIR [--wait]  # quay về bản graphify-out trước đó (prev)
./graph-refresh.sh timer install|uninstall    # systemd user timer: 3 giờ sáng mỗi ngày
./graph-refresh.sh lock-path                  # đường dẫn khoá host toàn cục
```

- `update` không cờ: dựng lại mọi dự án có dấu vết đổi. `--create`: cho phép dự
  án chưa có `graphify-out/`. `--always`: ép dựng lại. `--wait`: chờ khoá host
  thay vì bỏ qua. `--accept-shrink`: chấp nhận graph giảm node vượt ngưỡng
  (vẫn từ chối khi có cảnh báo dependency).
- `status --porcelain` in đầu ra máy đọc được, không in gì khác ngoài các dòng
  TSV, cho `mem doctor` dùng. Dòng `workspace <WORKSPACE_DIR>` luôn đứng đầu (kể
  cả khi không có dự án). Mỗi dự án có dòng `project <abs> <rel> <last_result|-> <last_success|0>`,
  đứng trước mọi dòng khác của dự án đó. Các loại còn lại:
  - `drift <abs> <repo> <nhánh|-> <HEAD 12 ký tự|-> <mô tả>`: repo lệch HEAD; mô tả
    có `+a/-b commit` khi đếm được;
  - `stale <abs> <onset epoch> <giờ lệch> <ngưỡng giờ>`: đồ thị cũ quá ngưỡng;
  - `issue <abs> <mã>` với mã `never-built`, `no-success`, `no-fingerprint`,
    `restore-inflight`, `build-error`;
  - `note <abs> <mã>` với mã `ignore-changed`, `restored`, `last-attempt-skipped`,
    `last-attempt-busy` (chỉ khi có `last_error`).

  Mã thoát của `--porcelain` giống hệt bản thường: 1 khi có dòng `stale` hoặc
  `issue`, 0 khi không, 2 khi sai tham số. Đầu ra này không in nội dung
  `last_error`.
- `status` in từng repo con lệch HEAD so với đồ thị (kể cả repo **mới thêm**);
  exit khác 0 khi có dự án chưa dựng, lần dựng gần nhất lỗi, hoặc đồ thị đã
  lệch quá `GRAPH_STALE_HOURS` giờ — ngưỡng tính **từ lúc bắt đầu lệch**
  (reflog), không phải từ lần dựng thành công cuối. Exit 2 = sai tham số/cấu
  hình; exit 1 = có dự án cũ/lỗi; exit 0 = ổn.
- `restore` kiểm tra `prev/` hợp lệ (graph.json đọc được, có mảng `nodes`)
  trước và sau khi lấy khoá, rồi trả cả bộ file graphify quản lý về bản trước
  đó **nguyên tử từng file**. Nó cũng trả `fingerprint.txt` + mốc thời gian
  của bản prev về state để `status` so đúng code — và **ghim** dấu vết hiện
  tại (`fingerprint.pinned`) nên `update` sẽ không dựng đè bản vừa khôi phục
  cho tới khi code thật sự đổi (`--always` vẫn ép dựng). `restore` **không
  `--wait` sẽ thoát lỗi ngay** khi một tiến trình update khác đang giữ khoá
  host; thêm `--wait` để chờ khoá (kể cả khoá dựng trong container).
- `timer install` ghi 2 unit systemd **user** (`graphify-refresh.service` +
  `.timer`) vào `~/.config/systemd/user/` (hoặc `$XDG_CONFIG_HOME`),
  `daemon-reload` rồi `enable --now`. Service `Type=oneshot` gọi `update`
  với `TimeoutStartSec` tính theo **worst-case**: mỗi dự án có thể dựng 2
  lần (graphify từ chối → thử `--force`), mỗi lần gồm chờ khoá container +
  `GRAPH_BUILD_TIMEOUT` + grace — giá trị cố định lúc cài nên **chạy lại
  `timer install`** khi đổi `GRAPH_BUILD_TIMEOUT`/`GRAPH_CONTAINER_LOCK_WAIT`
  hoặc khi số dự án tăng nhiều. `Nice=10`/`IOSchedulingClass=idle` chỉ áp
  dụng cho tiến trình script trên host — graphify trong container đã có
  `nice -n 19`/`ionice -c3` riêng. Timer chạy lúc **3 giờ sáng
  mỗi ngày**; máy tắt lúc đó thì chạy bù khi bật lại. Trong ngày, đồ thị có
  thể chậm hơn code tối đa một ngày; cần ngay thì chạy `update`. Repo nằm
  ngoài `WORKSPACE_DIR` (như chính `ai-infra`) dựng bằng graphify trên host,
  qua `~/.config/systemd/user/graphify-refresh.service.d/ai-infra.conf`. `install` in rõ
  các việc sẽ làm, cảnh báo khi `loginctl` báo linger chưa bật (timer user
  chỉ chạy khi còn phiên đăng nhập — bật bằng `loginctl enable-linger
  $USER`), và dừng không enable nếu `systemd-analyze verify` báo lỗi.

## Cấu hình (biến môi trường → `.env` → mặc định)

| Khoá | Mặc định | Ý nghĩa |
|---|---|---|
| `WORKSPACE_DIR` | *(bắt buộc)* | Thư mục chứa mọi dự án |
| `GRAPH_SHRINK_MAX_PCT` | 10 | % giảm node tối đa trước khi coi là "dựng thiếu" |
| `GRAPH_BUILD_TIMEOUT` | 1800 | Giây giới hạn một lần dựng |
| `GRAPH_STALE_HOURS` | 24 | Ngưỡng "đồ thị cũ" trong `status` (không kích rebuild) |
| `GRAPH_RETRY_HOURS` | 6 | Chờ sau lần dựng lỗi mới thử lại |
| `GRAPH_MAX_WORKERS` | 4 | → `GRAPHIFY_MAX_WORKERS` trong container |
| `GRAPH_CONTAINER` | graphify-server | Tên container graphify |
| `GRAPH_CONTAINER_LOCK_WAIT` | 300 | Giây chờ khoá dựng trong container |

## `init-ai-project.sh`

Đi qua cùng đường cập nhật: bước dựng đồ thị gọi `graph-refresh.sh update
--project <dự án> --create --wait --always` (`--always` giữ hành vi cũ: chạy
lại init luôn cập nhật cả thay đổi chưa commit, vì dấu vết chỉ theo dõi
commit). Bước đặt tên cụm (`graphify label`) giữ **cùng khoá host** với
graph-refresh (chờ tối đa 10 phút) để không ghi đua với timer/update.
Script cũng tạo `.graphifyignore` từ `templates/graphifyignore` nếu dự án chưa
có — loại `.artifacts/`, `.paseo/`, `.gstack/`, `.claude/`, `.agents/`,
`graphify-out/` khỏi đồ thị.

## Graphify MCP có cần restart sau khi graph.json đổi không?

**Không.** `graphify-mcp` chạy chế độ đa dự án: mỗi tool nhận `project_path` và
đọc `<project_path>/graphify-out/graph.json`. `serve.py` **có cache** graph
trong bộ nhớ nhưng tự nạp lại khi `(st_mtime_ns, st_size)` của file đổi — mà
`graph-refresh.sh` thay file bằng `mv` nguyên tử nên request sau khi dựng xong
luôn thấy bản mới, **không cần `docker compose restart`**.

Hai giới hạn đã biết (chấp nhận được):

- Trong vài mili giây lúc khôi phục, MCP có thể đọc `graph.json` bản mới trong
  khi các file whitelist khác (`manifest.json`, `.graphify_labels*`) chưa kịp
  thay — mỗi file luôn nguyên vẹn, chỉ có thể lệch phiên bản *giữa các file*.
- Khi một bản dựng **bị từ chối** (mất node/quá ngưỡng/dependency), MCP có thể
  đã phục vụ graph.json của bản mới đó trong khoảnh khắc trước khi bị khôi
  phục — caller nên coi kết quả truy vấn là "tạm" cho tới lần `update` kế tiếp.

## Test

```bash
./tests/run.sh    # test bash với docker/systemctl GIẢ — không đụng container thật
```

State của script nằm ở `${XDG_STATE_HOME:-~/.local/state}/graph-refresh/`,
không nằm trong `graphify-out/` để không bị chính đồ thị quét nhầm.

## MEM-3 — memory-migrate: đưa ký ức bank `memory` về đúng bank dự án

`memory-migrate.mjs` phân loại document và các lượt `retain` lỗi trong bank
`memory` về `tci-clm`/`tci-pe`/`ade`. Mặc định **chạy thử** (chỉ GET, ghi
`plan-*.json` + `report-*.md` vào `.artifacts/mem3/`); `--apply --plan <file>`
ghi sau khi sao lưu DB, `rollback --migration <id>` hoàn tác một đợt. Mục không
chắc chắn ở lại `memory` chờ `--decisions`. Hướng dẫn đầy đủ:
[docs/MEM3_CHUYEN_KY_UC.md](MEM3_CHUYEN_KY_UC.md).

## mem — Trí nhớ làm việc cho agent

`mem/mem.py` giữ "đang làm gì, còn gì, vừa tìm ra gì" theo từng luồng việc, qua
MCP stdio (4 tool: `resume`, `note`, `close`, `recall`) và CLI. Chỉ cần Python 3
có sẵn; không service nền, không cổng, không gọi LLM. Dữ liệu ở
`~/.local/state/mem/mem.db`, bảng dự án ở `~/.config/mem/projects.json` (mẫu:
`mem/projects.example.json`).

```bash
mem/mem.py where                  # thư mục này thuộc dự án và luồng việc nào
mem/mem.py resume                 # khối tóm tắt, tối đa 2 KB
mem/mem.py promote                # mục chờ duyệt để chuyển lên Hindsight
mem/mem.py promote --apply 3 5    # duyệt; agent không tự chạy được lệnh này
mem/mem.py doctor                 # kiểm tra cấu hình, đồ thị, ghi lạc vào Hindsight
mem/mem.py register               # thêm dự án vào bảng (init-ai-project.sh tự gọi)
mem/mem.py stats                  # đo mốc G3/G4 và các số an toàn (chỉ đọc); xem mục bên dưới
python3 mem/test_mem.py           # bộ test
```

### `mem doctor` và đồ thị lệch commit

`doctor` chạy `graph-refresh.sh status --porcelain` **một lần** (hạn 60 giây; không
chạy `update`, không ghi state) rồi xếp mức từng dự án theo commit, không chỉ theo
giờ dựng:

| Kết quả | In ra | Tính là vấn đề |
|---|---|---|
| Không lệch | `ổn   <dự án>: đồ thị khớp commit, dựng <giờ>` | không |
| Lệch commit trong ngưỡng, một hoặc nhiều repo | một dòng `tin   <dự án>: lệch commit ở <repo> (<nhánh>, HEAD ..., +a/-b commit), ...; dựng lại lúc 3 giờ sáng`, gom mọi repo; không có dòng `ổn` cho dự án đó | không |
| Đồ thị cũ quá ngưỡng, chưa dựng, thiếu dấu vết, restore dở, lần dựng lỗi | `LỖI  <dự án>: lệch commit quá ngưỡng ở <repo>: N giờ, ngưỡng M giờ` hoặc `<lý do> (<mã>)`, kèm `— chạy graph-refresh.sh status` | có, `doctor` thoát 1 |
| Có `note`: `.graphifyignore` đổi, bản khôi phục, lần dựng gần nhất bị bỏ qua/bận | mỗi note một dòng `tin` | không |
| Trong workspace nhưng status không có dòng `project` của dự án | `tin   <dự án>: không so được commit của đồ thị: status không thấy dự án` | không |
| Nằm ngoài workspace, đếm được commit | `ổn   ...: nằm ngoài workspace, ước lượng theo giờ dựng (dựng <giờ>): không có commit nào mới hơn đồ thị` nếu 0; `tin   ...: khoảng N commit mới hơn đồ thị` nếu N > 0 | không |
| Nằm ngoài workspace, git không đọc được lịch sử | `tin   ...: nằm ngoài workspace, ước lượng theo giờ dựng (...); không đo được: <lý do>` | không |
| Không có `graph.json` | `LỖI  <dự án>: không có đồ thị <đường dẫn>`; không so commit | có |
| Status không so được: script thiếu, quá 60 giây, thoát khác 0/1, hoặc in dòng lạ | một dòng chung `tin   không so được commit của đồ thị: <lý do>` (in một lần); mỗi dự án có một dòng `ổn   <dự án>: đồ thị dựng <giờ>`, không có chữ "khớp commit" | không |

Hằng số và đường dẫn script:

- Script là `MEM_GRAPH_REFRESH` nếu đặt; nếu không thì `graph-refresh.sh` ở gốc repo
  chứa `mem.py`, tính theo đường dẫn thật (sau khi giải symlink `~/.local/bin/mem`).
- Lịch dựng đồ thị vẫn 3 giờ sáng mỗi ngày. Lệch trong ngày là `tin`, không phải lỗi.

Chạy từ worktree (chưa merge). `~/.local/bin/mem` trỏ về checkout chính, nên lệnh
`mem doctor` gõ trên PATH vẫn chạy mã của `main`. Muốn xem hành vi của nhánh này:

```bash
cd <thư mục worktree của nhánh này>
GRAPH_REFRESH_ENV_FILE=/home/<user>/ai-infra/.env python3 -I mem/mem.py doctor   # mem.py và script của worktree
```

Sau khi nhánh này được merge vào `main`, `mem doctor` gõ trên PATH (checkout chính) cũng
có hành vi này, không cần biến môi trường nào thêm. Trước khi merge, lệnh đó vẫn chạy
mã cũ của `main`. Đây là lý do bảng trên có thể khác đầu ra `mem doctor` của PATH.

Đăng ký một lần ở mức người dùng cho cả bốn agent (gỡ bằng `mcp remove mem`):

```bash
M=~/.local/bin/mem                # symlink tới mem/mem.py
claude mcp add --scope user mem -- $M serve
opencode mcp add --global mem -- $M serve
agy mcp add mem $M serve
devin mcp add -s user mem -- $M serve
```

Luật tra cứu chung nằm ở `templates/luat-tra-cuu.md`. Sửa file đó rồi chép đè cả
ba bản để bốn agent luôn đọc cùng một nội dung:

```bash
for f in ~/.claude/CLAUDE.md ~/.config/opencode/AGENTS.md ~/.gemini/AGENTS.md; do
  cp templates/luat-tra-cuu.md "$f"; done
```

Điều kiện "đã merge" đọc `origin/*` có sẵn trên máy, không tự `git fetch`.
Mô hình ba lớp: [docs/KE_HOACH_TRI_NHO_LAM_VIEC.md](KE_HOACH_TRI_NHO_LAM_VIEC.md).

### `mem stats`: đo mốc G3, G4 và các số an toàn

```bash
mem/mem.py stats                                        # từ đầu dữ liệu đến lúc chạy
mem/mem.py stats --since 2026-12-24T11:25 --json        # đọc mốc G3 (sau mốc E, xem dưới)
mem/mem.py stats --since 2026-12-24T11:25 --until 2026-12-31 --json | jq .a.g3
mem/mem.py stats --until 2026-12-24                     # dữ liệu trước khi mem được gắn
mem/mem.py stats --since 2026-12-24 --project TCI_PE    # một dự án
```

Lệnh chỉ đọc: không ghi kho, transcript hay Hindsight; không gọi LLM. Đầu ra chỉ có số
đếm, mốc giờ, mã phiên, mã ghi chú, mã mục chuyển lên, tên bank và tên dự án. Không in
nội dung ghi chú, phiên hay tài liệu.

**Cờ**

| Cờ | Ý nghĩa |
|---|---|
| `--since NGÀY` | `YYYY-MM-DD` hoặc ISO 8601 có giờ (`Z` hoặc `+07:00` đều được). Mặc định: từ đầu dữ liệu |
| `--until NGÀY` | Không gồm mốc này. Mặc định: lúc chạy |
| `--project TÊN` | Chỉ đo phiên, ghi chú, mục chuyển lên và tài liệu của dự án này (tên trong bảng dự án) |
| `--json` | Mỗi số là `{"value": ..., "reason": ...}`. `value` là `null` nghĩa là không đo được, `reason` nêu lý do. Số 0 chỉ in khi đã đo và kết quả thật là 0 |

Mã thoát: `0` khi chạy được (kể cả chưa đạt mốc, thiếu kho, Hindsight tắt); `2` khi sai
tham số (ngày không đọc được, `--since` không nhỏ hơn `--until`, dự án không có trong
bảng); `1` khi bảng dự án hỏng.

**Ngữ nghĩa ngày.** Khoảng là nửa mở `[since, until)`. `--until 2026-12-24` là mọi sự
kiện trước 0 giờ ngày 24/12 giờ máy. Ngày trần và ISO thiếu múi giờ là giờ máy.
`created_at` của Hindsight thiếu múi giờ được hiểu là UTC. Đầu ra luôn in lại khoảng
đã dùng và giờ đo.

**(a) Tỷ lệ phiên có ghi chú (mốc G3: 30%).**

- Mẫu số: phiên Claude Code có ít nhất 20 lượt tool trong khoảng. Tử số: phiên trong
  mẫu số có ít nhất một ghi chú xác nhận trong khoảng.
- Lượt tool là mỗi khối `tool_use` của transcript, khử trùng theo id. Lượt sửa file là
  `Edit`, `Write`, `MultiEdit`, `NotebookEdit`.
- Phiên chính (`<dự án>/<sid>.jsonl`) quyết định mốc. Phiên phụ (subagent) chỉ in để
  tham khảo, vì dùng chung luồng `mem` với phiên cha.

*Cách nối phiên với ghi chú.* Một ghi chú được xác nhận khi lời gọi `mcp__mem__note` có
kết quả `Đã ghi #N` (lấy từ bản ghi `user`). Mốc là giờ của bản ghi kết quả. Ghi chú
qua CLI (`mem note` chạy bằng Bash) chỉ được tính khi kho có ghi chú N với `created`
lệch không quá 300 giây so với kết quả; lệnh không khớp kho được in riêng. Dự án của
phiên lấy theo `cwd` (nằm dưới gốc dự án, hoặc thư mục git chung khi thư mục còn tồn
tại), và nếu không có thì theo ghi chú xác nhận trong kho.

*Không nối được* được in riêng: phiên có lời gọi ghi chú nhưng có lời gọi không có kết
quả (đếm phiên); ghi chú của claude trong kho mà không phiên nào trong transcript thấy;
phiên không xác định được dự án (khi có `--project`).

*Mốc E*: lượt `mcp__mem__*` sớm nhất trong mọi transcript, không lọc theo khoảng hay dự
án. Trên máy này là `2026-12-24T11:24:59+07:00` (04:24:59Z). Kết luận G3:

- Không có E, hoặc `until` không sau E: không đo được ("mem chưa được gắn trong khoảng đo").
- `since` trước E và `until` sau E: chưa kết luận; chạy lại với `--since <E>`.
- `since` từ E trở đi: đạt hoặc chưa đạt mốc 30% trên phiên chính. Không ai dùng mem
  trong khoảng thì tỷ lệ là 0% thật và kết luận là chưa đạt.

**Lệnh đọc mốc G3.** Đặt `--since` bằng E (hoặc sau E) và đọc `a.g3`, `a.chinh`:

```bash
mem/mem.py stats --since 2026-12-24T11:25 --until 2026-12-31 --json | jq '{g3: .a.g3, chinh: .a.chinh}'
```

**(b) Nén ngữ cảnh → lượt sửa file kế tiếp (mốc G4: tối đa 16).**

- Với mỗi lần nén trong khoảng, đếm lượt tool từ đó đến lần sửa file kế tiếp, không tính
  lượt sửa. Đếm đến hết file, không dừng ở `--until`.
- Lần nén gặp nén kế tiếp trước khi sửa file là "nén tiếp trước khi sửa", không đo được.
  Lần nén hết file mà không sửa là "hết file", có số lần thuộc file sửa trong một giờ
  qua (phiên có thể còn chạy).
- In trung vị gộp, trung vị phiên chính và phụ. Nền đo trước 24/12/2026: **21**.

**Số nền và lý do lệch.** Lần đo `--until 2026-12-24` có 138 lần nén: 112 đo được (104
phiên chính, 8 phụ) và 26 chưa sửa (nén tiếp 9 + 0, hết file 6 + 11). Trung vị gộp là
**20,5**. Nền 21 là 20,5 làm tròn lên, không phải hai cách đếm khác nhau. Chạy lại cho
ra cùng 138 và 112; nếu lệch thì xem lại dữ liệu transcript đã thay đổi.

**(c) An toàn.**

- Ghi chú báo đã lưu nhưng không có trong kho: chỉ đếm là mất khi mốc xác nhận trong
  14 ngày; cũ hơn thì in là "không xác định, có thể đã hết hạn".
- Mục chuyển lên bị lỗi (`state=failed`) theo ngày cập nhật.
- Tài liệu Hindsight ngoài đường chính: tài liệu trong khoảng mà id không bắt đầu bằng
  `wm:` hoặc `mem3-`. Phạm vi: mọi bank Hindsight; với `--project` chỉ bank của dự án đó
  (dòng "phạm vi" trong đầu ra ghi rõ). Số này gồm cả tài liệu cũ trước 24/12/2026 (nợ
  của bank `memory`, `tci-clm`, `tci-pe` từ trước khi có `mem`): trên dữ liệu thật
  `--until 2026-12-24` cho 154. Muốn xem riêng phần sau khi mem có mặt thì đặt `--since`
  sau 11:25 ngày 24/12.
- Tài liệu có `created_at` không đọc được không đặt được vào khoảng, nên không vào số trên.
  Chúng được đếm riêng ở dòng "created_at không đọc được", trên mọi thời điểm, cùng phạm vi.
  Lật trang bằng GET, mỗi lượt tối đa 5 giây, tổng 20 giây cho cả lệnh, tối đa 50 trang
  mỗi bank. Bank chưa quét xong thì không đo được; bank chạm trần thì in "ít nhất N".
  Bank không có trong bảng dự án luôn là toàn bộ bank Hindsight, kể cả khi có `--project`.
- Bank không có trong bảng dự án: so với bank của các dự án và `known_banks`, như `doctor`.
  Hindsight tắt thì các số này không đo được, lệnh vẫn thoát 0.

**(d) Ghi chú trong kho** theo agent và theo loại, cho mọi agent (lấy từ `mem.db`).
Tên agent là phần trước `/` hoặc `#` của tác giả. Chỉ đếm ghi chú còn trong kho.

**Giới hạn.**

- Claude Code dọn transcript cũ thì E có thể trôi muộn: E là lượt mem sớm nhất còn trong
  transcript. Nếu trước đó mem đã được gắn nhưng transcript đã mất, E sẽ sau thực tế.
- Ghi chú của luồng đã đóng quá 14 ngày bị `gc` xoá. Số (c) và (d) chỉ phản ánh phần còn trong kho.
- Phiên mở trước E có thể không có lượt tool mem nào. Chúng vẫn nằm trong mẫu số và kéo
  tỷ lệ xuống; vì vậy mốc G3 đọc bằng `--since` sau E.
- Chỉ đo Claude Code (transcript ở `~/.claude/projects`). Agent khác chỉ xuất hiện ở (d).
- Thời gian chạy trên toàn bộ dữ liệu thật: vài giây (đo được khoảng 3,5 giây).

## MEM-5 — lọc ký ức tạm trong `tci-pe` và `tci-clm` (chạy thử và lấy mẫu)

`memory-prune.mjs` phân nhãn từng ký ức theo bộ luật cố định và lập kế hoạch vô hiệu hoá để người dùng duyệt.
Mặc định chỉ GET: ghi `plan-*.json` và `report-*.md` vào `.artifacts/mem5/`. `sample --seed <n>` rút mẫu
100 ký ức để gán nhãn lại. `--apply --plan <file> --yes` áp dụng kế hoạch đã duyệt (có khoá, kiểm tra lại
từng mục, nhật ký, sao lưu); `restore --journal <file> [--only <bank>/<id>] [--apply]` khôi phục theo nhật ký.
Hướng dẫn đầy đủ:
[docs/MEM5_LOC_KY_UC_TAM.md](MEM5_LOC_KY_UC_TAM.md).
Chạy thử ngày 24/12/2026 (chưa áp dụng, bộ luật 1.3.2): ước tính 30,0% theo mốc 38%, chưa đạt 25%; cần tắt thêm khoảng 130 mục tạm, và 386 mục khong-chac cùng 60 mục blocked cần người dùng quyết. Chi tiết ở phần 6 của tài liệu.
