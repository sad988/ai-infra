#!/usr/bin/env bash
# Khởi tạo cấu hình AI Agent (Hindsight + Graphify + OpenCode) cho dự án ở thư mục hiện tại.
# Dùng:  cd ~/projects/<du-an> && ~/ai-infra/init-ai-project.sh
# Chạy lại bất cứ lúc nào: file đã có thì giữ nguyên, đồ thị Graphify được cập nhật lại.
set -euo pipefail

# --- Vị trí hạ tầng: thư mục chứa chính script này (theo được cả symlink) ---
INFRA_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
COMPOSE_FILE="$INFRA_DIR/docker-compose.yaml"
ENV_FILE="$INFRA_DIR/.env"

die() { echo "❌ $*" >&2; exit 1; }
dc()  { docker compose --project-directory "$INFRA_DIR" -f "$COMPOSE_FILE" "$@"; }

# Đọc KEY từ .env (lấy dòng cuối, bỏ cặp nháy bao ngoài). .env chỉ gồm KEY=VALUE, không chú thích cuối dòng.
env_get() {
    sed -n -E "s/^$1=(.*)$/\1/p" "$ENV_FILE" | tail -n1 | sed -E "s/^\"(.*)\"$/\1/; s/^'(.*)'$/\1/"
}

# --- 0. Kiểm tra điều kiện tiên quyết ---
command -v docker >/dev/null 2>&1 || die "Chưa cài docker."
docker compose version >/dev/null 2>&1 || die "Chưa có Docker Compose v2 (lệnh 'docker compose')."
[ -f "$COMPOSE_FILE" ] || die "Không thấy $COMPOSE_FILE"
[ -f "$ENV_FILE" ] || die "Không thấy $ENV_FILE"

[ -n "$(env_get GEMINI_API_KEY)" ] \
    || die "GEMINI_API_KEY trong $ENV_FILE đang trống. Điền API key Google Gemini (Hindsight, OpenCode và đặt tên cụm đều dùng) rồi chạy lại."

WORKSPACE_DIR_RAW="$(env_get WORKSPACE_DIR)"
[ -n "$WORKSPACE_DIR_RAW" ] && [ -d "$WORKSPACE_DIR_RAW" ] \
    || die "WORKSPACE_DIR='$WORKSPACE_DIR_RAW' trong $ENV_FILE không phải thư mục tồn tại."
WORKSPACE_DIR="$(cd "$WORKSPACE_DIR_RAW" && pwd -P)"

OPENCODE_MODEL="$(env_get OPENCODE_MODEL)"
OPENCODE_MODEL="${OPENCODE_MODEL:-google/gemini-3.8-flash}"

# --- 1. Xác định dự án ---
# Dự án phải nằm TRONG WORKSPACE_DIR vì container chỉ nhìn thấy thư mục này (mount tại /workspace).
PROJECT_DIR="$(pwd -P)"
case "$PROJECT_DIR" in
    "$WORKSPACE_DIR"/*) REL_PATH="${PROJECT_DIR#"$WORKSPACE_DIR"/}" ;;
    *) die "Thư mục hiện tại ($PROJECT_DIR) không nằm trong WORKSPACE_DIR ($WORKSPACE_DIR). Hãy cd vào một dự án con của nó." ;;
esac
CONTAINER_PROJECT_DIR="/workspace/$REL_PATH"

# bank_id của Hindsight: tên dự án viết thường, ký tự lạ -> dấu gạch ngang (TCI_PE -> tci-pe)
RAW_NAME="$(basename "$PROJECT_DIR")"
PROJECT_SLUG="$(printf '%s' "$RAW_NAME" | tr '[:upper:]' '[:lower:]' | sed -E 's/[^a-z0-9-]+/-/g; s/^-+|-+$//g')"
[ -n "$PROJECT_SLUG" ] || die "Không tạo được bank_id hợp lệ từ tên thư mục '$RAW_NAME'."

echo "🚀 Đang khởi tạo cấu hình AI Agent (Hindsight + Graphify) cho dự án: $RAW_NAME"
echo "📁 Thư mục gốc: $PROJECT_DIR  (trong container: $CONTAINER_PROJECT_DIR)"
echo "🔑 Hindsight Bank ID: $PROJECT_SLUG"
echo "---------------------------------------------------"

# --- 2. Bật cụm dịch vụ nền (idempotent; đã chạy thì gần như tức thì) ---
# Lần đầu sẽ pull image và build Dockerfile.graphify. Sửa Dockerfile sau đó thì chạy:
#   docker compose build graphify-mcp && docker compose up -d graphify-mcp
echo "⏳ Đang khởi động cụm dịch vụ nền Hindsight & Graphify (chờ healthy)..."
if ! dc up -d --wait --wait-timeout 300; then
    echo "   Xem log:  docker compose -f $COMPOSE_FILE logs --tail=80 hindsight-api graphify-mcp" >&2
    die "Cụm dịch vụ nền không lên được."
fi

# --- 3. Tạo opencode.json nếu chưa có ---
# Dùng 127.0.0.1 để OpenCode chạy trên host kết nối được; trong sandbox, service mcp-loopback
# (docker-compose.yaml) chuyển tiếp hai cổng này tới hindsight-api và graphify-mcp.
if [ -f "$PROJECT_DIR/opencode.json" ]; then
    echo "⚠️  Đã có sẵn opencode.json, bỏ qua bước tạo mới."
else
    cat > "$PROJECT_DIR/opencode.json" <<EOF
{
  "\$schema": "https://opencode.ai/config.json",
  "model": "${OPENCODE_MODEL}",
  "mcp": {
    "servers": {
      "hindsight": {
        "type": "remote",
        "url": "http://127.0.0.1:8888/mcp/${PROJECT_SLUG}/",
        "oauth": false
      },
      "graphify": {
        "type": "remote",
        "url": "http://127.0.0.1:8889/mcp",
        "oauth": false
      }
    }
  }
}
EOF
    echo "✅ Đã tạo opencode.json (trỏ tới bank: $PROJECT_SLUG)"
fi

# --- 4. Tạo AGENTS.md nếu chưa có ---
if [ -f "$PROJECT_DIR/AGENTS.md" ]; then
    echo "⚠️  Đã có sẵn AGENTS.md, bỏ qua bước tạo mới."
else
    cat > "$PROJECT_DIR/AGENTS.md" <<EOF
# Quy tắc làm việc với MCP cho dự án ${RAW_NAME}
1. **Khi bắt đầu nhiệm vụ mới:** Luôn gọi \`recall\` của \`hindsight\` trước để kiểm tra các quyết định kiến trúc, bug cũ và quy ước của dự án này.
2. **Khi tìm kiếm code/luồng gọi hàm:** Ưu tiên dùng các tool của \`graphify\` (\`query_graph\`, \`get_node\`, \`get_neighbors\`, \`shortest_path\`, \`god_nodes\`, \`affected\`...) thay vì quét toàn bộ thư mục. Server Graphify dùng chung cho nhiều dự án nên **luôn truyền \`project_path="${CONTAINER_PROJECT_DIR}"\`** (đồ thị nằm ở \`${CONTAINER_PROJECT_DIR}/graphify-out/graph.json\`). Nếu kết quả có vẻ cũ so với code, báo người dùng chạy lại \`init-ai-project.sh\` để cập nhật đồ thị.
3. **Khi hoàn thành tính năng hoặc sửa xong bug quan trọng:** Gọi \`retain\` vào \`hindsight\` để lưu lại nguyên nhân lỗi, giải pháp hoặc quy ước mới cho các phiên làm việc sau.
EOF
    echo "✅ Đã tạo AGENTS.md"
fi

# --- 5. Thêm graphify-out/ vào .gitignore (nếu là repo Git; .git có thể là file khi dùng worktree) ---
if [ -e "$PROJECT_DIR/.git" ]; then
    if [ ! -f "$PROJECT_DIR/.gitignore" ] || ! grep -qx "graphify-out/" "$PROJECT_DIR/.gitignore"; then
        # Đảm bảo dòng cuối cũ có xuống dòng trước khi nối thêm
        if [ -s "$PROJECT_DIR/.gitignore" ] && [ -n "$(tail -c1 "$PROJECT_DIR/.gitignore")" ]; then
            echo >> "$PROJECT_DIR/.gitignore"
        fi
        echo "graphify-out/" >> "$PROJECT_DIR/.gitignore"
        echo "✅ Đã thêm graphify-out/ vào .gitignore"
    fi
fi

# --- 5b. Tạo .graphifyignore nếu chưa có (loại thư mục không phải mã nguồn) ---
# File đã có thì giữ nguyên — người dùng tự chỉnh danh sách loại trừ.
if [ -e "$PROJECT_DIR/.git" ] && [ ! -f "$PROJECT_DIR/.graphifyignore" ]; then
    cp "$INFRA_DIR/graphifyignore.template" "$PROJECT_DIR/.graphifyignore"
    echo "✅ Đã tạo .graphifyignore"
fi

# --- 6. Tạo/cập nhật đồ thị cấu trúc code (AST, không gọi LLM) ---
# Đi qua graph-refresh.sh: cùng đường cập nhật định kỳ (dấu vết HEAD, dựng trong
# container graphify-server, khoá + timeout + đánh giá an toàn). --create cho
# dự án chưa có graphify-out; --wait để chờ khi timer đang dựng; --always để
# giữ nguyên hành vi cũ: chạy lại init luôn cập nhật cả thay đổi chưa commit
# (dấu vết chỉ theo dõi commit, không theo working tree).
echo "🕸️  Đang quét mã nguồn và tạo đồ thị Graphify (qua graph-refresh.sh)..."
"$INFRA_DIR/graph-refresh.sh" update --project "$PROJECT_DIR" --create --wait --always

# --- 7. Đặt tên cụm (community) bằng LLM Gemini (tắt: GRAPHIFY_LABEL=off trong .env) ---
# Gửi tên node/file của đồ thị (không gửi nội dung file) tới Google Gemini.
# Key chỉ truyền qua biến môi trường của đúng lệnh này (không nằm thường trực trong container).
# Lỗi ở bước này không làm hỏng đồ thị vừa cập nhật, nhưng được báo rõ thay vì coi là thành công.
GRAPHIFY_LABEL="$(env_get GRAPHIFY_LABEL)"
if [ "${GRAPHIFY_LABEL:-on}" = "on" ]; then
    LABEL_MODEL="$(env_get GRAPHIFY_LABEL_MODEL)"
    LABEL_MODEL="${LABEL_MODEL:-gemini-3.8-flash}"
    echo "🏷️  Đang đặt tên cụm bằng LLM (gemini/${LABEL_MODEL})..."
    LABEL_LOG="$(mktemp)"
    # graphify label ghi vào graphify-out/ — phải giữ CÙNG khoá host với
    # graph-refresh.sh, nếu không timer/update có thể đang dựng graph cùng lúc.
    # Chờ tối đa 10 phút; hết giờ thì bỏ qua (an toàn hơn là ghi đua).
    GR_LOCK="$("$INFRA_DIR/graph-refresh.sh" lock-path 2>/dev/null || true)"
    LBL_FD=""
    if [ -n "$GR_LOCK" ] && { exec {LBL_FD}>"$GR_LOCK"; } 2>/dev/null \
        && flock -w 600 "$LBL_FD" 2>/dev/null; then
    # Model reasoning tiêu token đầu ra cho phần suy luận; trần mặc định của graphify (~800 token/lô)
    # khiến lô trả về rỗng -> nâng trần (chỉ là giới hạn trên, tính phí theo token dùng thật).
    # graphify label trả mã thoát 0 ngay cả khi rơi về tên tạm, nên phải kiểm tra log để biết kết quả thật.
    if GEMINI_API_KEY="$(env_get GEMINI_API_KEY)" GRAPHIFY_MAX_OUTPUT_TOKENS=8192 \
        dc exec -T -e GEMINI_API_KEY -e GRAPHIFY_MAX_OUTPUT_TOKENS -w "$CONTAINER_PROJECT_DIR" graphify-mcp \
        graphify label . --backend=gemini --model="$LABEL_MODEL" 2>&1 | tee "$LABEL_LOG"; then
        if grep -qiE 'placeholder|warning|failed' "$LABEL_LOG"; then
            echo "⚠️  Đặt tên cụm chưa hoàn tất: một phần/tất cả cụm vẫn là tên tạm 'Community N' (xem log ở trên). Đồ thị đã cập nhật." >&2
        else
            echo "✅ Đã đặt tên cụm."
        fi
    else
        echo "⚠️  Đặt tên cụm thất bại (đồ thị vẫn đã cập nhật, cụm giữ tên tạm). Chạy lại script để thử lại." >&2
    fi
    rm -f "$LABEL_LOG"
    else
        echo "⚠️  Bỏ qua đặt tên cụm: graph-refresh đang giữ khoá quá 10 phút (đang dựng đồ thị). Chạy lại script sau." >&2
    fi
    rm -f "$LABEL_LOG"
else
    echo "ℹ️  Bỏ qua đặt tên cụm (GRAPHIFY_LABEL=${GRAPHIFY_LABEL})."
fi

echo "---------------------------------------------------"
echo "🎉 Hoàn tất khởi tạo dự án '$RAW_NAME'!"
echo "👉 Chạy lệnh dưới đây để mở OpenCode ngay:"
echo "   docker compose -f $COMPOSE_FILE run --rm -w $CONTAINER_PROJECT_DIR opencode"
echo "ℹ️  Hindsight UI: http://127.0.0.1:9999   |   API: http://127.0.0.1:8888"
