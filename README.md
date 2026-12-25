# ai-infra

Hạ tầng trí nhớ và tra cứu code cho AI agent, chạy trên máy cá nhân. Claude Code, OpenCode, Antigravity, Devin
và plugin [ADE](https://github.com/sad988/ade) dùng chung một bộ dịch vụ.

| Thành phần | Trả lời câu hỏi | Địa chỉ |
|---|---|---|
| **Graphify**: đồ thị code | Hàm này ở đâu, ai gọi, sửa thì ảnh hưởng gì? | `http://127.0.0.1:8889/mcp` |
| **mem**: trí nhớ làm việc | Đang làm đến đâu, còn gì, vừa quyết định gì? | MCP stdio, không mở cổng |
| **Hindsight**: trí nhớ lâu dài | Vì sao chọn cách này, lỗi này gặp chưa? | API `http://127.0.0.1:8888`, giao diện `http://127.0.0.1:9999` |

Agent đọc Hindsight qua tool `recall` của `mem`. Qua MCP, Hindsight chỉ cho đọc; ký ức mới chỉ được ghi sau khi bạn
duyệt bằng `mem promote`. Các cổng chỉ mở trên `127.0.0.1`.

## Cần có

- Linux, Docker và Docker Compose v2, Git, Python 3, `jq`, [uv](https://docs.astral.sh/uv/).
- API key của [SubQ](https://console.subq.ai) (LLM cho Hindsight) và Google Gemini (đặt tên cụm cho đồ thị).
- Khoảng 4 GB RAM trống cho embedding, chạy bằng CPU. Lần đầu cần mạng để tải image và model.

## Cài đặt

```bash
git clone https://github.com/sad988/ai-infra.git ~/ai-infra
cd ~/ai-infra
cp .env.example .env && chmod 600 .env
mkdir -p graphify-out        # tạo trước, nếu không Docker tạo bằng quyền root
```

Sửa `.env`. File mẫu ghi đường dẫn của máy tác giả, nên phải đổi:

| Biến | Giá trị |
|---|---|
| `WORKSPACE_DIR` | Thư mục chứa mọi dự án, ví dụ `/home/ban/projects` |
| `INFRA_DIR` | Đường dẫn tuyệt đối của repo này |
| `HOST_UID`, `HOST_GID` | Kết quả của `id -u` và `id -g` |
| `POSTGRES_PASSWORD` | Mật khẩu tự đặt, ví dụ từ `openssl rand -hex 24` |
| `SUBQ_API_KEY`, `GEMINI_API_KEY` | API key của bạn |
| `OPENCODE_API_KEY` | Chỉ cần khi chạy OpenCode trong sandbox |

Bật dịch vụ, rồi cài hai lệnh `graphify` và `mem` trên máy:

```bash
docker compose up -d --wait
uv tool install "graphifyy[mcp,pdf,office,sql,openai]==0.9.127"   # trùng GRAPHIFY_VERSION trong .env
mkdir -p ~/.local/bin && ln -s ~/ai-infra/mem/mem.py ~/.local/bin/mem
```

Đăng ký MCP một lần cho agent. Ví dụ với Claude Code:

```bash
claude mcp add --scope user --transport http graphify http://127.0.0.1:8889/mcp
claude mcp add --scope user mem -- ~/.local/bin/mem serve
```

Lệnh `mem` cho các agent khác nằm ở [docs/THAM_CHIEU.md](docs/THAM_CHIEU.md). Để agent biết khi nào tra ở đâu, thêm nội dung
[templates/luat-tra-cuu.md](templates/luat-tra-cuu.md) vào file luật chung của agent, ví dụ `~/.claude/CLAUDE.md`.

## Thêm một dự án

Dự án phải nằm trong `WORKSPACE_DIR`:

```bash
cd ~/projects/<du-an>
~/ai-infra/init-ai-project.sh
```

Script bật dịch vụ, ghi dự án vào `~/.config/mem/projects.json`, tạo `opencode.json`, `AGENTS.md` và `.graphifyignore` nếu
chưa có, thêm `graphify-out/` vào `.gitignore`, rồi dựng đồ thị code. Chạy lại được; file đã có thì giữ nguyên.

Bước đặt tên cụm gửi tên file và tên hàm (không gửi nội dung file) tới Google Gemini. Đặt `GRAPHIFY_LABEL=off` trong `.env`
để tắt; script vẫn đòi `GEMINI_API_KEY` khác rỗng.

## Dùng với ADE

[ADE](https://github.com/sad988/ade) là plugin của Paseo, tự tranh luận, code và test theo từng job. Trước mỗi job, ADE đọc ký
ức từ Hindsight và cho agent tra Graphify.

1. Bật dịch vụ và cài hai lệnh `mem`, `graphify` như trên. ADE tìm chúng trong `PATH`, rồi trong `~/.local/bin`.
2. Trong Paseo, mở **Settings > Plugins > ADE Autonomous Debate** và kiểm tra:

   | Cài đặt | Giá trị mặc định |
   |---|---|
   | `hindsightUrl` | `http://localhost:8888/mcp/memory/` |
   | `graphifyUrl` | `http://localhost:8889/mcp` |

3. Giao job cho ADE như thường. Dự án chưa có trong bảng hoặc chưa có đồ thị thì ADE tự chạy `mem register` và
   `graphify update` trước job đầu tiên.

ADE lấy tên bank của dự án từ `~/.config/mem/projects.json`. Thiếu một dịch vụ thì ADE ghi cảnh báo và job vẫn chạy. Muốn chỉ
đường dẫn khác, đặt `ADE_MEM_COMMAND`, `ADE_GRAPHIFY_COMMAND` hoặc `MEM_REGISTRY` cho tiến trình Paseo.

Muốn sửa chính ADE với bộ công cụ này thì clone ADE vào `WORKSPACE_DIR` rồi thêm nó như một dự án:

```bash
git clone https://github.com/sad988/ade.git ~/projects/ade
cd ~/projects/ade && ~/ai-infra/init-ai-project.sh
```

## Dùng hằng ngày

```bash
mem resume                              # việc đang làm ở thư mục này
mem recall "vì sao chọn cách này"       # hỏi trí nhớ lâu dài
mem promote                             # mục agent đề nghị giữ lâu dài
mem promote --apply 3 5                 # duyệt mục 3 và 5
mem doctor                              # kiểm tra cấu hình và đồ thị

~/ai-infra/graph-refresh.sh status          # đồ thị nào đã cũ
~/ai-infra/graph-refresh.sh update          # dựng lại đồ thị có commit mới
~/ai-infra/graph-refresh.sh timer install   # tự cập nhật lúc 3 giờ sáng mỗi ngày
```

Chạy OpenCode trong sandbox:

```bash
docker compose -f ~/ai-infra/docker-compose.yaml run --rm -w /workspace/<du-an> opencode
```

## Khi có lỗi

| Hiện tượng | Cách xử lý |
|---|---|
| Dịch vụ không healthy | `docker compose ps`, rồi `docker compose logs --tail=80 hindsight-api graphify-mcp embedding` |
| `graph.json not found` | Dự án chưa có đồ thị: chạy `init-ai-project.sh` trong dự án đó |
| Đồ thị thiếu code mới | `graph-refresh.sh update --project <đường dẫn>`. Đồ thị không thấy code trong git worktree |
| `recall` báo không có bank | Bank được tạo khi có ký ức đầu tiên được duyệt bằng `mem promote --apply` |
| Muốn đổi model embedding | Phải tạo lại toàn bộ vector: [docs/KE_HOACH_EMBEDDING.md](docs/KE_HOACH_EMBEDDING.md) |

`docker compose down` dừng dịch vụ và giữ dữ liệu. **Thêm `-v` là xóa hết ký ức.**

## Tài liệu và test

- [docs/THAM_CHIEU.md](docs/THAM_CHIEU.md): chi tiết `graph-refresh`, `mem` và các công cụ dọn ký ức.
- [docs/KE_HOACH_TRI_NHO_LAM_VIEC.md](docs/KE_HOACH_TRI_NHO_LAM_VIEC.md): vì sao chia ba lớp trí nhớ.
- `memory-migrate` và `memory-prune` viết riêng cho các bank của tác giả; muốn dùng thì sửa danh sách bank trong code.

```bash
./tests/run.sh             # dùng docker và systemctl giả
python3 mem/test_mem.py
```
