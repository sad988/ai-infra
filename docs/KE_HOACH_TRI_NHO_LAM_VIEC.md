# Kế hoạch thêm lớp Trí nhớ làm việc và phân lại ranh giới ba lớp trí nhớ

Ngày lập: 24/12/2026. Trạng thái: **đã duyệt; G0 đang theo dõi, G1 đã làm hết việc nhưng chưa đạt một ngưỡng, G2 xong, G3 đã áp dụng, đang đo**.

| Giai đoạn | Tình trạng ngày 24/12/2026 |
|---|---|
| G0 | Đã bật. Agent chỉ còn `recall` và `get_bank`. Đã có run ADE chạy trọn sau khi bật (DM-1, MEM-5). Còn chờ đủ 48 giờ, đến 09:26 ngày 26/12 |
| G1 | Đã xoá 14 bản tóm tắt run ADE và 31 tài liệu tiến độ; MEM-3 đã chuyển 8 tài liệu bền, giữ lại 130 mục; MEM-2, MEM-3 và `mem` đã merge vào `main`; timer cập nhật đồ thị chạy 3 giờ sáng mỗi ngày, hook Graphify cũ của TCI_PE đã gỡ. **Chưa đạt ngưỡng:** 38 trên 100 ký ức ngẫu nhiên của TCI_PE và TCI_CLM vẫn là trạng thái tạm (mục tiêu 25%), vì phần còn lại nằm lẫn trong tài liệu có cả quyết định. Cần lọc theo từng ký ức trước G4 |
| G2 | Xong, đạt cả 4 điều kiện, kể cả thử trên Hindsight thật bằng bank tạm (đã xoá) |
| G3 | Áp dụng trưa 24/12: `mem` đã đăng ký cho cả 4 agent, ba file luật chung dùng cùng nội dung, `hindsight` đã gỡ khỏi TCI_PE và TCI_CLM. Gọi thật được từ Claude Code và OpenCode. Devin thấy tool nhưng hỏi quyền mỗi lần gọi; Antigravity chưa thử được vì hết quota. ADE: đã gộp `g3-mem-bank-table` (a66d14c) và nạp lại plugin lúc 16:00 ngày 24/12, run đang chờ duyệt còn nguyên. Đọc số đo sớm nhất 31/12 |
| G4–G5 | Chưa làm. MEM-7 (G4) chỉ viết sau khi có số đo G3; MEM-8 (G5) sau G4 |

Bổ sung đã duyệt ngày 24/12/2026, giao ADE:

- **MEM-5:** lọc từng ký ức tạm còn lại của G1 bằng chức năng vô hiệu hoá của Hindsight (khôi phục được). Người dùng duyệt danh sách trước khi áp dụng. Đã gộp chiều 24/12. Chạy thử chỉ đọc đề nghị tắt 100 ký ức (kéo theo 156 observation), ước tính còn 30%, **chưa về được 25%**; muốn đạt phải quyết thêm khoảng 130 mục trong nhóm 386 mục không chắc.
- **MEM-6:** lệnh `mem stats` để đo mốc của G3 và G4, và `mem doctor` báo đồ thị lệch commit. Đã gộp chiều 24/12 (run ade-my18ocya-f131f). Số đầu tiên sau 5 giờ: 13 trên 35 phiên chính có ghi chú (37%); kết luận G3 vẫn chờ đủ 7 ngày.

## 1. Kết luận

1. **Thêm một lớp nhỏ tên `mem`**: một chương trình chạy trên máy, một file SQLite, bốn tool. Không có service nền, không mở cổng, không gọi LLM.
2. **Phải chặn và dọn Hindsight trước khi thêm lớp mới.** Hindsight đang làm thay việc của trí nhớ làm việc; thêm lớp thứ ba lúc này chỉ tạo thêm một bản sao.
3. **Mỗi loại dữ liệu có đúng một chủ và một đường ghi.** Agent không ghi thẳng vào Hindsight nữa. Tri thức chỉ vào Hindsight qua một bước chuyển lên có điều kiện.

### Số đo làm căn cứ

| Số đo | Giá trị |
|---|---|
| Nội dung Hindsight là trạng thái tạm (250 ký ức gán nhãn tay, 23/12) | 51% |
| Nội dung là mô tả cấu trúc code / tri thức bền | 20% / 16% |
| Ký ức mới từ 17:44 ngày 23/12 đến 09:12 ngày 24/12 | 1.847 |
| Trong đó mang thẻ của bản tóm tắt run ADE | 1.278 (69%) |
| Tổng ký ức do 14 bản tóm tắt run ADE sinh ra | 1.324 trên 5.146 (26%) |
| Trong 14 run đó, số run có commit chỉ nằm trên nhánh `ade/*` | 8 |
| Lượt `retain` của agent là ghi chú tiến độ | 53% |
| Lượt lưu thất bại dù agent được báo "accepted" (đến 23/12) | 93 trên 251 |
| Số lượt tool (trung vị) từ compaction đến lần sửa file kế tiếp | 21 |
| Phiên mở tiếp nối phiên khác ở cùng thư mục trong 24 giờ | 86%, chỉ 17% nói rõ là tiếp tục |
| Thư mục worktree có từ 2 loại agent trở lên cùng làm | 86 trên 89 |

## 2. Mô hình

```
              Code trong thư mục đang làm + git   ← luôn đúng nhất, không phải lớp nhớ
                             ▲ đối chiếu
   ┌─────────────────────────┼──────────────────────────┐
   │                         │                          │
Graphify              Trí nhớ làm việc              Hindsight
"code nằm đâu,        "đang làm gì, còn gì,         "vì sao quyết vậy,
 ai gọi ai"            vừa tìm ra gì"                lỗi này từng xử lý sao"
nhánh chính           theo task / phiên             theo dự án, lâu dài
   │                         │                          ▲
   │                         └── chuyển lên khi xong ───┘
   │                             (đã merge + bạn duyệt)
   └── không nhận ghi chú từ lớp nào
```

### 2.1. Ai giữ dữ liệu gì

| Lớp | Giữ | Không được giữ | Ai ghi | Sống bao lâu |
|---|---|---|---|---|
| **Code + git** | Nội dung file, thay đổi, trạng thái merge | Ghi chú của các lớp nhớ | Agent, ADE | Theo git |
| **Graphify** | Vị trí khai báo, quan hệ gọi, phạm vi ảnh hưởng của nhánh chính tại lúc dựng | Ghi chú, bài học (`save-result`, `reflect` để tắt) | Chỉ bộ cập nhật đồ thị (MEM-2) | Thay mới mỗi lần dựng |
| **Trí nhớ làm việc** | Việc tiếp theo, điểm vướng, phát hiện, quyết định trong task, bàn giao | Nội dung file, đầu ra tool, bản sao hồ sơ run ADE, bí mật | Mọi agent, chỉ thêm dòng | Có hạn (mục 4.5) |
| **Hindsight** | Quyết định kèm lý do, nguyên nhân gốc, quy ước, dữ kiện môi trường ổn định | Tiến độ, số test, mã run, vị trí code, nội dung chưa merge | Chỉ bước chuyển lên của `mem`; ngoại lệ một lần là MEM-3 | Đến khi được thay hoặc xoá |
| **Hồ sơ run ADE** | Mục tiêu, kế hoạch, tiêu chí, kết quả review | Ghi chú riêng của agent | Chỉ ADE | Theo ADE |
| **File luật** (`CLAUDE.md`, `AGENTS.md`) | Luật tra cứu, quy ước bắt buộc | Tri thức, trạng thái | Bạn | Theo git |

Trí nhớ tự động của Claude Code chỉ còn giữ sở thích và góp ý của bạn, vì ba agent kia không đọc được nó. Hiện 27 trên 42 file của nó trùng ít nhất một phần với Hindsight.

### 2.2. Câu hỏi nào tra ở đâu

| Câu hỏi | Tra đầu tiên | Sau đó |
|---|---|---|
| Code này đang làm gì? | Đọc file | — |
| Hàm X ở đâu, ai gọi, sửa thì ảnh hưởng gì? | Graphify, bằng tên chính xác | Mở file để xác nhận; không có đồ thị thì `grep` |
| File tôi vừa sửa trong worktree? | `git diff` và `grep` | Không dùng Graphify: nó chỉ thấy nhánh chính |
| Đang làm đến đâu, còn gì? | `mem.resume` | `git status` |
| Task ADE yêu cầu gì? | `mem.resume(section="task")`, đọc thẳng hồ sơ run | — |
| Vì sao chọn cách này, lỗi này gặp chưa? | `mem.recall` | Đối chiếu với code |
| Quy ước bắt buộc? | File luật | `mem.recall` |

**Khi các nguồn mâu thuẫn:** code và git > trí nhớ làm việc > Hindsight. Graphify chỉ là gợi ý vị trí, luôn phải mở file xác nhận.

### 2.3. Vì sao `recall` đi qua `mem` còn Graphify thì không

- **Hindsight cần cửa riêng.** Bank nằm trong URL nên cùng tên `hindsight` lại trỏ tới bank khác nhau tuỳ cách mở agent. 36 trên 41 thư mục worktree không có cấu hình. Một lượt `recall` mặc định nặng khoảng 39 KB, trong đó chỉ 38% là chữ của ký ức. Mỗi phiên còn nạp 69 KB mô tả của 37 tool, gồm cả lệnh xoá bank.
- **Graphify đã đăng ký chung cho cả 4 agent** và chỉ đọc. Bọc thêm một lớp không giải quyết vấn đề thật của nó là đồ thị cũ (MEM-2 lo).

## 3. Chống chồng chéo và gây lỗi lẫn nhau

| Nguy cơ | Đang xảy ra? | Cách chặn | Cách phát hiện |
|---|---|---|---|
| Trạng thái tạm lọt vào Hindsight | Có, 51% | Tắt `retain` với agent và ADE; `note` không có đường sang Hindsight | Đếm tài liệu mới có id không bắt đầu bằng `wm:` hoặc `mem3-` |
| Nhớ code chưa merge như sự thật | Có, 8 trên 14 run | Chỉ chuyển lên khi commit đã vào nhánh chính | Kiểm tra lại mỗi lần duyệt |
| Quyết định cũ và mới cùng tồn tại | Có, chưa ký ức nào từng bị huỷ | Mỗi chủ đề một `document_id`; ghi lại thì thay bản cũ | Lệnh duyệt hiện các chủ đề gần giống |
| Báo đã lưu nhưng mất | Có, 37% | `note` chỉ báo xong khi đã ghi xuống đĩa; bước chuyển lên giữ bản gốc đến khi Hindsight xác nhận | `mem doctor` liệt kê mục lỗi |
| Ghi nhầm hoặc tự tạo bank | Có, `ai-infra` tự sinh tối 23/12 | Một bảng dự án → bank; bank lạ thì giữ lại, không ghi | So danh sách bank với bảng |
| Cùng nội dung nạp hai lần | Sẽ có khi bật MEM-4 | Mỗi sự kiện một lớp (mục 5.1) | Nhật ký nạp |
| Nhiều agent ghi đè nhau | Có thể, tới 15 agent cùng lúc | Chỉ thêm dòng, mỗi dòng ghi rõ tác giả | Test 15 tiến trình ghi song song |
| Ghi chú bị commit hoặc bị Graphify quét | Có thể | Lưu ngoài mọi repo | `mem doctor` |
| Ba kiểu `project_path` khác nhau | Có | Chỉ dùng đường dẫn thật trên máy; `resume` in sẵn | `mem doctor` quét file luật |
| Lớp mới hỏng làm agent dừng | Có thể | Mọi hook có hạn 1,5 giây và luôn thoát êm | Nhật ký |

## 4. Thiết kế lớp Trí nhớ làm việc

### 4.1. Thành phần

- Mã nguồn: `~/ai-infra/mem/mem.py`, chỉ dùng thư viện chuẩn của Python. Liên kết tại `~/.local/bin/mem`.
- Dữ liệu: `~/.local/state/mem/mem.db` (SQLite, chế độ WAL), sao lưu mỗi ngày, giữ 3 bản.
- Bảng dự án: `~/.config/mem/projects.json`, gồm thư mục gốc, bank, đường dẫn đồ thị và nhánh chính của từng repo con.

Mỗi agent tự khởi động `mem` qua stdio. Nhờ vậy `mem` đọc được danh tính agent từ môi trường, điều một service HTTP dùng chung không làm được.

### 4.2. Khoá

| Trường hợp | Khoá của luồng việc |
|---|---|
| Agent trong run ADE | `ade:<runId>:<taskId>`: người làm, người review và agent thay thế dùng chung |
| Agent khác mở từ Paseo | `pa:<PASEO_AGENT_ID>` |
| Agent mở ngoài Paseo | Mã phiên của agent, hoặc tiến trình nếu không có |
| OpenCode | Theo thư mục. Paseo dùng một server OpenCode chung nên `PASEO_AGENT_ID` của nó là của agent khác, không tin được |

Không dùng tên nhánh hay tên worktree làm khoá. Dự án được suy ra từ thư mục git chung, tính cả worktree của submodule.

### 4.3. Bốn tool

| Tool | Tham số chính | Giới hạn |
|---|---|---|
| `resume` | `section`: tóm tắt, `task` hoặc `all`; `thread` | 2 KB / 6 KB / 8 KB |
| `note` | `kind`: `goal`, `next`, `blocker`, `finding`, `decision`, `handoff`; `text`; `files`; `supersedes` | 1.200 byte mỗi ghi chú |
| `close` | `outcome`, `summary`, `promote`: các ghi chú đề nghị chuyển lên, mỗi mục có `topic` và `why` | — |
| `recall` | `query` | 1.200 token, mỗi ký ức một dòng kèm ngày |

Không tool nào nhận tên bank, thẻ hay tên tác giả: `mem` tự điền. Tổng mô tả tool dưới 4 KB, so với 69 KB của Hindsight.

Khối tóm tắt của `resume` tối đa 2.048 byte, không cắt giữa mục, xếp theo thứ tự: việc tiếp theo, điểm vướng, bàn giao, quyết định, phát hiện, file đang sửa (lấy từ git), luồng việc trước đó ở cùng thư mục. Phát hiện gắn với file đã đổi sau lúc ghi sẽ được đánh dấu.

### 4.4. Chuyển lên Hindsight

Một ghi chú chỉ được chuyển khi đủ các điều kiện:

1. Là `decision` hoặc `finding`, có `why`, và được agent đề nghị lúc `close`.
2. Luồng việc kết thúc với kết quả "xong", không phải bỏ dở.
3. Commit đã vào nhánh chính. Xét cả trường hợp rebase bằng cách so nội dung bản vá; squash thì bạn xác nhận tay, vì git không nhận ra được.
4. Bank có trong bảng dự án và đang tồn tại.
5. **Bạn duyệt** bằng `mem promote --review`. Sau khi từ 90% trong 50 mục đầu được duyệt nguyên văn, có thể chuyển sang tự động theo từng dự án.

Khi ghi, `mem` gửi kèm ngày gốc, `document_id` dạng `wm:<dự án>:<chủ đề>` và thẻ cố định. Mã run, commit và nhánh ở lại trong `mem`: thử thật cho thấy Hindsight trích ký ức từ cả metadata. Sau đó `mem` theo dõi đến khi Hindsight xử lý xong; lỗi thì thử lại tối đa 5 lần rồi báo.

### 4.5. Hết hạn

| Đối tượng | Hạn |
|---|---|
| Luồng việc không hoạt động | 72 giờ thì ghi nhãn "cũ", 14 ngày thì đóng |
| Luồng việc của ADE | Đóng khi run kết thúc |
| Ghi chú sau khi đóng | Xoá sau 14 ngày |
| Mục chờ merge | Giữ tối đa 30 ngày, rồi báo và bỏ |

Dọn dẹp chạy kèm theo các lệnh `mem`, không cần timer.

## 5. Tích hợp

### 5.1. Mỗi thời điểm chỉ một lớp tự nạp

| Thời điểm | Lớp được nạp | Trần |
|---|---|---|
| Mở hoặc nối lại phiên | Trí nhớ làm việc | 2 KB |
| Câu hỏi đầu tiên | Hindsight (hook MEM-4) | 4.500 ký tự |
| Sau compaction | Trí nhớ làm việc | 2 KB |
| Còn lại | Không nạp gì; agent tự gọi tool | — |

### 5.2. Theo từng agent

| Agent | Bắt buộc | Tăng tốc (duyệt riêng) |
|---|---|---|
| Claude Code | MCP mức người dùng + file luật | Hook `SessionStart` |
| Devin | MCP mức người dùng + file luật | Tự đọc hook của Claude Code; `mem` phải nhận ra Devin để trả đúng định dạng |
| OpenCode | MCP mức người dùng + file luật | Plugin; đây mới là đường thực tế, vì OpenCode chỉ gọi tool nhớ 1 lần trong 10.754 lượt |
| Antigravity | MCP mức người dùng + file luật | Chưa làm: provider đang tắt trong Paseo và không có hook compaction |
| ADE | Đọc hồ sơ run qua `resume` | Engine chèn khối 2 KB khi đổi agent hoặc sang phần kế tiếp |

### 5.3. Xử lý MEM-2, MEM-3, MEM-4

Cả ba đã chạy xong nhưng chưa merge.

- **MEM-2 (cập nhật đồ thị): merge và bật.** Graphify không đáng tin khi thiếu nó. Chạy với container thật đã lộ ra hai lỗi mà test giả lập không thấy: khoá dựng bị giữ 1–2 giờ sau mỗi lần khôi phục, và giới hạn thời gian dựng không có tác dụng (AppArmor chặn tín hiệu trong container). Cả hai đã sửa trên nhánh tích hợp.
- **MEM-3 (chuyển bank `memory`): không chạy `--apply` nguyên trạng.** Bank này có 69% trạng thái tạm, chuyển hết sẽ đổ rác vào bank dự án. Công cụ đã có sẵn `--decisions` với giá trị `keep`: đánh dấu mục tạm để giữ lại, chỉ chuyển phần bền.
- **MEM-4 (tự nạp trí nhớ): bật sau khi dọn xong.** Bật trước thì mỗi phiên sẽ nhận 4.500 ký tự mà phần lớn là tiến độ cũ. Hook này chưa nhận diện Devin, trong khi Devin tự nạp hook của Claude Code, nên cần bổ sung.

## 6. Các giai đoạn

### G0. Chặn nguồn rác — làm ngay

- **Việc:** thêm `HINDSIGHT_API_MCP_ENABLED_TOOLS: recall,get_bank` vào service `hindsight-api` rồi tạo lại container đó. ADE cũng ghi qua tool MCP `retain`, nên một dòng này chặn cả ADE lẫn agent mà không cần sửa mã.
- **Đánh đổi:** đến hết G3, agent không lưu được tri thức bền mới. Chấp nhận được vì phần này chỉ khoảng 16% và hồ sơ run ADE vẫn còn nguyên.
- **Đạt khi:** sau 48 giờ không có tài liệu mới từ MCP; `recall` của agent và ADE vẫn chạy; một run ADE hoàn thành bình thường.
- **Quay lại:** xoá dòng cấu hình, tạo lại container.
- **Cần duyệt:** sửa compose, khởi động lại Hindsight.

### G1. Dọn Hindsight và đưa MEM-2, MEM-3 vào

- **Việc:**
  1. Sao lưu database.
  2. Xoá 14 tài liệu `ade-run:*`. Hindsight xoá luôn observation dẫn xuất; nội dung gốc vẫn còn trong `~/.paseo/ade-runs/`.
  3. Lập danh sách tài liệu trạng thái tạm để bạn duyệt xoá.
  4. Merge MEM-2 và bật timer cập nhật đồ thị.
  5. Chạy MEM-3 với danh sách loại trừ.
- **Đạt khi:** gán nhãn tay 100 ký ức ngẫu nhiên, trạng thái tạm còn tối đa 25% (hiện 51%); đồ thị của TCI_PE và TCI_CLM khớp nhánh chính.
- **Quay lại:** khôi phục bản sao lưu.
- **Cần duyệt:** từng danh sách xoá, timer, lệnh `--apply`.

### G2. Xây `mem`, chưa gắn vào agent

- **Việc:** viết `mem.py`, bảng dự án, bộ test; thử bước chuyển lên trên một bank tạm.
- **Đạt khi:**
  - 15 tiến trình × 200 ghi chú không mất dòng nào.
  - Nhận đúng dự án ở cả 4 dự án, mọi worktree hiện có và worktree của submodule.
  - Khối tóm tắt luôn dưới 2.048 byte.
  - Ghi lại cùng chủ đề thì bản cũ và observation của nó biến mất.
- **Quay lại:** xoá thư mục.
- **Cần duyệt:** không, ngoài việc ghi thử vào bank tạm.

### G3. Gắn vào 4 agent và đóng các cửa cũ

- **Việc:**
  1. Đăng ký `mem` ở mức người dùng cho cả 4 agent.
  2. Thay ba file luật chung bằng một khối luật tra cứu giống hệt nhau (mục 2.2).
  3. Bỏ luật recall, retain và `/workspace` trong `AGENTS.md` của TCI_PE và TCI_CLM.
  4. Gỡ `hindsight` khỏi cấu hình MCP của từng dự án.
  5. Sửa ADE: bỏ câu nhắc `retain`, bỏ bước lưu tóm tắt run, lấy bank từ bảng dự án.
  6. Sửa `init-ai-project.sh` để dự án mới theo đúng mô hình này.
- **Đạt khi, sau 7 ngày:** ít nhất 30% phiên Claude từ 20 lượt tool trở lên có ghi chú; không ghi chú nào báo xong mà mất; không có bank ngoài bảng; tối đa 10% mục chuyển lên là trạng thái tạm.
- **Điểm dừng:** nếu dưới 30% phiên có ghi chú thì **không làm G4**, vì không có gì đáng để nạp.
- **Quay lại:** gỡ đăng ký, khôi phục file luật, hoàn tác commit ADE.
- **Cần duyệt:** cấu hình 4 agent, file luật, sửa ADE.

### G4. Tự nạp

- **Việc:** hook `SessionStart` cho Claude Code và Devin; plugin OpenCode; bật MEM-4 ở TCI_CLM trước.
- **Đạt khi, sau 14 ngày:** từ compaction đến lần sửa kế tiếp còn tối đa 16 lượt tool (hiện 21); hook dưới 300 ms ở p95; không phiên nào bị chặn.
- **Điểm dừng:** không cải thiện thì gỡ hook, giữ `mem` cho bàn giao và nối phiên.
- **Quay lại:** gỡ đúng mục hook đã thêm.
- **Cần duyệt:** từng hook và plugin.

### G5. Nối vào ADE

- **Việc:** engine chèn khối 2 KB khi đổi agent dự phòng, sang phần kế tiếp và vào prompt của người review.
- **Đạt khi, sau 10 run:** mọi lần đổi agent từ phần 2 trở đi đều có khối; không run nào lỗi do `mem`.
- **Quay lại:** hoàn tác commit ADE.
- **Cần duyệt:** sửa ADE và nạp lại plugin lúc không có run đang chạy.

Thời gian chủ yếu nằm ở các cửa sổ quan sát (2, 7 và 14 ngày) và lượt duyệt của bạn, không phải ở phần viết mã.

## 7. Phương án đã loại

| Phương án | Lý do |
|---|---|
| Dùng Hindsight làm trí nhớ làm việc | Lưu mất trung vị 28 giây, có thể hỏng sau khi báo nhận, không có hạn dùng |
| Một cửa chung cho cả ba lớp | Bọc Graphify thêm mã và điểm hỏng mà không sửa được đồ thị cũ |
| Chỉ sửa file luật | Luật đã có ở TCI_PE và TCI_CLM mà Hindsight vẫn 40–43% trạng thái tạm |
| File ghi chú trong worktree | ADE commit mọi file; Graphify quét cả Markdown; nhiều agent ghi đè nhau |
| Lưu lại đầu ra tool như context-mode | Lệnh lặp nguyên văn chỉ 0,8 lần mỗi compaction |
| Tự nạp danh sách file đã xem | Chạy ngược trên 138 lần compaction: 8 file trúng 38% số file được xem lại; 20 file trúng 59% nhưng 86% danh sách là thừa |
| Gói coding-agents chính chủ của Hindsight | Mặc định gửi lên cloud và lưu cả transcript, thêm một bank song song |

## 8. Rủi ro và điều chưa kiểm chứng

- **Giá trị phụ thuộc vào việc agent chịu ghi chú.** Đây là rủi ro lớn nhất, nên G3 có điểm dừng. Mức 30% và 16 lượt là mục tiêu tôi đặt, không suy ra từ số đo.
- **Bạn phải duyệt hàng chờ.** Bỏ lâu thì Hindsight ngừng học. Ước tính 3–5 mục mỗi ngày.
- **Chưa thử trên máy:** allowlist tool của Hindsight (mới đọc mã nguồn); hook của Devin khi chạy qua Paseo; plugin OpenCode toàn cục trong server của Paseo; việc Claude Code và Devin truyền `PASEO_AGENT_ID` cho tiến trình MCP con. Mỗi điểm được kiểm ở giai đoạn dùng tới nó.
- **Phản biện độc lập chưa có.** Bước chấm chéo thiết kế dừng giữa chừng vì hết hạn mức; phương án "không thêm service" cũng chưa được viết đầy đủ. Các điểm then chốt ở trên tôi đã tự kiểm trên hệ thống thật.
- Kế hoạch này không giảm lượng code agent đọc lần đầu, vốn chiếm 53% dung lượng đầu ra tool.

## 9. Các quyết định

Đã chốt ngày 24/12/2026 theo đề xuất:

1. Agent và ADE không ghi thẳng vào Hindsight.
2. Xoá cả 14 tài liệu tóm tắt run ADE.
3. Giữ bank `ai-infra`. Bank `ade` chưa cần tạo, vì không ký ức nào của `ade` trong bank `memory` đáng chuyển. Bank `tci-rattle` để nguyên.
4. Nhánh chính, đọc từ repo: gốc của mọi dự án là `origin/main`; `core-api`, `core-web`, `core-web-ho`, `claim-service`, `claim-web` là `origin/develop`; các repo con còn lại của TCI_CLM là `origin/dev`. Bảng đầy đủ ở `~/.config/mem/projects.json`.

Bảng dự án gồm TCI_PE, TCI_CLM, ade và ai-infra. Thư mục `TCI_Rattle` và `Madify` không còn trên máy từ sáng 24/12.
