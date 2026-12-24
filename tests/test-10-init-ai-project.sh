#!/usr/bin/env bash
# test-08-init-ai-project.sh — test init-ai-project.sh với docker giả +
# graph-refresh.sh giả (stub). KHÔNG gọi docker thật, KHÔNG chạy init thật từ
# worktree (script thật có `compose up`), KHÔNG đọc .env thật.
#
# Tự chứa: không phụ thuộc tests/lib.sh của graph-refresh.sh. Chạy độc lập:
#   bash tests/test-08-init-ai-project.sh
# hoặc qua tests/run.sh (file test-*.sh được glob tự động).
set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$TESTS_DIR/.." && pwd)"
INIT_SRC="$REPO_ROOT/init-ai-project.sh"
TMPL_SRC="$REPO_ROOT/templates/graphifyignore"
MOCK_DOCKER="$TESTS_DIR/init-mockbin/docker"

PASS=0; FAIL=0
ok()   { PASS=$((PASS+1)); echo "  ✅ $1"; }
bad()  { FAIL=$((FAIL+1)); echo "  ❌ $1"; }
check(){ if eval "$2"; then ok "$1"; else bad "$1"; fi; }

T="$(mktemp -d "${TMPDIR:-/tmp}/init-test.XXXXXX")"
cleanup() { chmod -R u+rwx "$T" 2>/dev/null; rm -rf "$T"; }
trap cleanup EXIT

# Bảng dự án và kho ghi chú giả: init gọi mem.py thật, không được đụng bảng thật.
export MEM_REGISTRY="$T/mem/projects.json" MEM_DB="$T/mem/mem.db"

# ---------------------------------------------------------------------------
# setup_infra: dựng "bản sao hạ tầng" trong $T/infra — init-ai-project.sh copy
# sang đó nên INFRA_DIR trỏ vào bản sao, không đụng repo thật.
#   $1 = thư mục infra đích
# Biến toàn cục sau setup: $INFRA $WS $GR_STUB_LOG $GRAPH_MOCK_LOG $GR_LOCK_PATH
# ---------------------------------------------------------------------------
setup_infra() {
    INFRA="$1"
    WS="$T/ws-$(basename "$INFRA")"
    GR_STUB_LOG="$T/stub-$(basename "$INFRA").log"
    GRAPH_MOCK_LOG="$T/docker-$(basename "$INFRA").log"
    GR_LOCK_PATH="$T/gr-$(basename "$INFRA").lock"
    export WS GR_STUB_LOG GRAPH_MOCK_LOG GR_LOCK_PATH GRAPH_INIT_LOCK="$GR_LOCK_PATH"
    # Tạo sẵn file khoá: mock docker kiểm tra label có giữ khoá hay không mà
    # không phụ thuộc việc init đã mở file khoá chưa.
    : > "$GR_LOCK_PATH"
    export GRAPHIFY_MOCK_SCENARIO=ok   # cho mockbin/docker của task-1 nếu có sau merge
    : > "$GR_STUB_LOG"; : > "$GRAPH_MOCK_LOG"

    mkdir -p "$INFRA/templates" "$INFRA/mem" "$WS"
    cp "$REPO_ROOT/mem/mem.py" "$INFRA/mem/mem.py"
    cp "$INIT_SRC" "$INFRA/init-ai-project.sh"
    cp "$TMPL_SRC" "$INFRA/templates/graphifyignore"
    printf 'services: {}\n' > "$INFRA/docker-compose.yaml"

    # .env giả: KHÔNG chứa khoá thật. GEMINI_API_KEY chỉ cần non-empty.
    cat > "$INFRA/.env" <<EOF
WORKSPACE_DIR=$WS
GEMINI_API_KEY=khoa-gia-khong-that
GRAPHIFY_LABEL=on
GRAPHIFY_LABEL_MODEL=test-model
EOF

    # graph-refresh.sh giả: ghi lại tham số vào cả stub log lẫn docker log
    # (docker log để kiểm tra THỨ TỰ so với lệnh compose exec của label).
    # update/lock-path/status điều khiển qua GR_UPDATE_RC/GR_STATUS_RC.
    cat > "$INFRA/graph-refresh.sh" <<'STUB'
#!/usr/bin/env bash
{ printf 'graph-refresh'; printf ' %s' "$@"; printf '\n'; } >>"${GR_STUB_LOG:-/dev/null}"
{ printf 'graph-refresh'; printf ' %s' "$@"; printf '\n'; } >>"${GRAPH_MOCK_LOG:-/dev/null}"
case "${1:-}" in
    update)
        echo "stub graph-refresh: update ${*:2} (rc=${GR_UPDATE_RC:-0})" >&2
        rc="${GR_UPDATE_RC:-0}"
        if [ "$rc" = 0 ]; then
            prev=""; p=""
            for a in "$@"; do [ "$prev" = "--project" ] && p="$a"; prev="$a"; done
            if [ "${GR_STUB_SKIP:-0}" = 1 ]; then
                # Mô phỏng 'bị bỏ qua do container bận / docker lỗi / recover
                # inflight hỏng': rc=0 nhưng KHÔNG dựng — init phải bắt qua
                # dòng tổng kết "Xong:".
                echo "Xong: 0 dự án được yêu cầu dựng, 0 bỏ qua, 1 bỏ qua do container, 0 lỗi."
            else
                # Mô phỏng dựng thành công: ghi graph.json (trừ khi NO_GRAPH —
                # mô phỏng 'khai dựng nhưng không ghi', test lớp kiểm tra file).
                if [ "${GR_STUB_NO_GRAPH:-0}" != 1 ] && [ -n "$p" ]; then
                    mkdir -p "$p/graphify-out"
                    printf '{"nodes":[{"id":1}],"links":[]}\n' > "$p/graphify-out/graph.json"
                fi
                echo "Xong: 1 dự án được yêu cầu dựng, 0 bỏ qua, 0 bỏ qua do container, 0 lỗi."
            fi
        fi
        exit "$rc" ;;
    lock-path) printf '%s\n' "${GR_LOCK_PATH:?lock-path: thiếu GR_LOCK_PATH}"; exit 0 ;;
    status)  exit "${GR_STATUS_RC:-0}" ;;
    *) exit 0 ;;
esac
STUB
    chmod +x "$INFRA/graph-refresh.sh" "$INFRA/init-ai-project.sh"

    mkdir -p "$T/bin-$(basename "$INFRA")"
    ln -sf "$MOCK_DOCKER" "$T/bin-$(basename "$INFRA")/docker"
    export PATH="$T/bin-$(basename "$INFRA"):$PATH"
}

# new_proj NAME — repo git mới trong WORKSPACE_DIR của infra hiện tại.
new_proj() {
    PROJ="$WS/$1"
    mkdir -p "$PROJ"
    git -C "$PROJ" init -q -b main
    git -C "$PROJ" config user.email "test@example.com"
    git -C "$PROJ" config user.name "Test"
    echo "code" > "$PROJ/main.sh"
    git -C "$PROJ" add -A
    git -C "$PROJ" -c core.hooksPath=/dev/null commit -qm init
}

# run_init — chạy init TRONG thư mục dự án, trả stdout+stderr vào $OUT/$ERR.
run_init() {
    OUT="$T/out-$(basename "$INFRA").log"; ERR="$T/err-$(basename "$INFRA").log"
    ( cd "$PROJ" && bash "$INFRA/init-ai-project.sh" ) >"$OUT" 2>"$ERR"
    RC=$?
}

LINE() { grep -n "$1" "$GRAPH_MOCK_LOG" | head -n1 | cut -d: -f1; }

echo "=== Test 1: dự án mới — thứ tự lệnh, file sinh ra ==="
INFRA1="$T/infra1"; setup_infra "$INFRA1"
new_proj demo
run_init
check "init thoát mã 0" '[ "$RC" = 0 ]'
check ".graphifyignore tạo ra, giống hệt template" 'cmp -s "$PROJ/.graphifyignore" "$TMPL_SRC"'
check "opencode.json được tạo" '[ -f "$PROJ/opencode.json" ]'
check "AGENTS.md có hướng dẫn graph-refresh.sh status" 'grep -q "graph-refresh.sh status" "$PROJ/AGENTS.md"'
check "AGENTS.md dùng đường dẫn thật trên máy" 'grep -qF "\`$PROJ\`" "$PROJ/AGENTS.md" && ! grep -q "/workspace" "$PROJ/AGENTS.md"'
check "AGENTS.md, opencode.json không còn hindsight/retain" '! grep -qiE "hindsight|retain" "$PROJ/AGENTS.md" "$PROJ/opencode.json"'
check "opencode.json hợp lệ, chỉ có graphify" '[ "$(jq -c ".mcp.servers|keys" "$PROJ/opencode.json")" = "[\"graphify\"]" ]'
check "dự án được ghi vào bảng với bank demo" '[ "$(jq -r ".projects[]|select(.root==\"$PROJ\").bank" "$MEM_REGISTRY")" = demo ]'
check ".gitignore có graphify-out/" 'grep -qx "graphify-out/" "$PROJ/.gitignore"'
check "update được gọi đúng tham số" 'grep -qF "graph-refresh update --project $PROJ --create --wait --always" "$GR_STUB_LOG"'
UPD=$(LINE "graph-refresh update"); UPC=$(LINE "compose.* up -d"); LBL=$(LINE "graphify label")
check "compose up chạy trước update" '[ -n "$UPC" ] && [ -n "$UPD" ] && [ "$UPC" -lt "$UPD" ]'
check "update chạy trước label" '[ -n "$UPD" ] && [ -n "$LBL" ] && [ "$UPD" -lt "$LBL" ]'
check "label chạy đúng 1 lần" '[ "$(grep -c "graphify label" "$GRAPH_MOCK_LOG")" = 1 ]'
# mock docker exit 1 nếu label chạy khi KHÔNG giữ khoá -> init in 'thất bại'.
# Không có cảnh báo đó = label đã chạy dưới khoá graph-refresh.
check "label chạy khi đang giữ khoá (mock xác nhận)" '! grep -q "Đặt tên cụm thất bại" "$ERR"'

echo "=== Test 2: update lỗi -> init dừng, không gọi label ==="
INFRA2="$T/infra2"; setup_infra "$INFRA2"
export GR_UPDATE_RC=3
new_proj failproj
run_init
check "init thoát mã khác 0" '[ "$RC" != 0 ]'
check "không có lệnh graphify label" '! grep -q "graphify label" "$GRAPH_MOCK_LOG"'
unset GR_UPDATE_RC

echo "=== Test 3: .graphifyignore đã đủ -> giữ nguyên byte, không cảnh báo ==="
INFRA3="$T/infra3"; setup_infra "$INFRA3"
new_proj fullignore
cp "$TMPL_SRC" "$PROJ/.graphifyignore"
cp "$PROJ/.graphifyignore" "$T/fullignore.orig"
run_init
check "init thoát mã 0" '[ "$RC" = 0 ]'
check ".graphifyignore không bị ghi đè" 'cmp -s "$PROJ/.graphifyignore" "$T/fullignore.orig"'
check "không cảnh báo mẫu thiếu" '! grep -q "Còn thiếu mẫu" "$ERR"'

echo "=== Test 4: .graphifyignore có sẵn thiếu mẫu -> liệt kê mẫu thiếu, giữ byte ==="
INFRA4="$T/infra4"; setup_infra "$INFRA4"
new_proj partialignore
printf '# file cu\n.paseo\n.env*\n' > "$PROJ/.graphifyignore"
cp "$PROJ/.graphifyignore" "$T/partial.orig"
run_init
check "init thoát mã 0" '[ "$RC" = 0 ]'
check ".graphifyignore giữ nguyên byte" 'cmp -s "$PROJ/.graphifyignore" "$T/partial.orig"'
check "cảnh báo liệt kê .artifacts/" 'grep -q "Còn thiếu mẫu" "$ERR" && grep -qF ".artifacts/" "$ERR"'
check "cảnh báo liệt kê graphify-out/" 'grep -qF "graphify-out/" "$ERR"'
check "không báo thiếu .paseo/ (đã có dạng không /)" '! grep -o "Còn thiếu mẫu[^\"]*" "$ERR" | grep -qF ".paseo/"'

echo "=== Test 5: dạng tương đương (CRLF, neo đầu /, thụt đầu, comment) ==="
INFRA5="$T/infra5"; setup_infra "$INFRA5"
new_proj equivignore
{ printf '# comment\r\n'; printf '.paseo\r\n'; printf '/.artifacts/\n';
  printf '   .gstack/   \n'; printf '.claude\n'; printf '.agents/\n';
  printf 'graphify-out/\n'; } > "$PROJ/.graphifyignore"
run_init
check "init thoát mã 0" '[ "$RC" = 0 ]'
check "không cảnh báo mẫu thiếu" '! grep -q "Còn thiếu mẫu" "$ERR"'

echo "=== Test 6: GRAPHIFY_LABEL=off -> không gọi label ==="
INFRA6="$T/infra6"; setup_infra "$INFRA6"
sed -i 's/^GRAPHIFY_LABEL=on/GRAPHIFY_LABEL=off/' "$INFRA6/.env"
new_proj nolabel
run_init
check "init thoát mã 0" '[ "$RC" = 0 ]'
check "update vẫn chạy" 'grep -qF "graph-refresh update" "$GR_STUB_LOG"'
check "không có graphify label" '! grep -q "graphify label" "$GRAPH_MOCK_LOG"'
check "có thông báo bỏ qua label" 'grep -q "Bỏ qua đặt tên cụm" "$OUT"'

echo "=== Test 7: không lấy được khoá -> bỏ qua label, không treo ==="
INFRA7="$T/infra7"; setup_infra "$INFRA7"
export GR_LOCK_PATH="$T/khong-ton-tai/gr.lock"   # thư mục không tồn tại
export GRAPH_INIT_LOCK="$GR_LOCK_PATH"
new_proj lockfail
run_init
check "init thoát mã 0 (không chết vì khoá)" '[ "$RC" = 0 ]'
check "có cảnh báo bỏ qua label" 'grep -q "Bỏ qua đặt tên cụm" "$ERR"'
check "không có graphify label" '! grep -q "graphify label" "$GRAPH_MOCK_LOG"'

echo "=== Test 8: update khai dựng nhưng không có graph.json -> init dừng ==="
# Lớp phòng thủ thứ hai: stub in 'Xong: 1 dự án' nhưng không ghi graph.json.
INFRA9="$T/infra9"; setup_infra "$INFRA9"
export GR_STUB_NO_GRAPH=1
new_proj skippedproj
run_init
check "init thoát mã khác 0" '[ "$RC" != 0 ]'
check "thông báo thiếu graph.json" 'grep -q "graph.json" "$ERR"'
check "không gọi graphify label" '! grep -q "graphify label" "$GRAPH_MOCK_LOG"'
unset GR_STUB_NO_GRAPH

echo "=== Test 8b: dự án ĐÃ CÓ graph.json nhưng update bị bỏ qua -> init dừng ==="
# Tái hiện review: container bận (GRAPH_MOCK_BUILD_LOCK_TIMEOUT=1 ở core) ->
# update rc=0, '1 bỏ qua do container', graph.json cũ vẫn còn. Init phải bắt
# qua dòng tổng kết, không được để label chạy đua với tiến trình trong container.
INFRA9B="$T/infra9b"; setup_infra "$INFRA9B"
export GR_STUB_SKIP=1
new_proj oldgraph
mkdir -p "$PROJ/graphify-out"
printf '{"nodes":[{"id":1}],"links":[]}\n' > "$PROJ/graphify-out/graph.json"
run_init
check "init thoát mã khác 0" '[ "$RC" != 0 ]'
check "thông báo update không dựng" 'grep -q "không dựng dự án" "$ERR"'
check "không gọi graphify label" '! grep -q "graphify label" "$GRAPH_MOCK_LOG"'
unset GR_STUB_SKIP

echo "=== Test 9: thiếu graph-refresh.sh -> die rõ ràng ==="
INFRA8="$T/infra8"
WS="$T/ws-infra8"; GRAPH_MOCK_LOG="$T/docker-infra8.log"; export WS GRAPH_MOCK_LOG
mkdir -p "$INFRA8/templates" "$INFRA8/mem" "$WS" "$T/bin-infra8"
cp "$REPO_ROOT/mem/mem.py" "$INFRA8/mem/mem.py"
cp "$INIT_SRC" "$INFRA8/init-ai-project.sh"; cp "$TMPL_SRC" "$INFRA8/templates/graphifyignore"
printf 'services: {}\n' > "$INFRA8/docker-compose.yaml"
printf 'WORKSPACE_DIR=%s\nGEMINI_API_KEY=x\n' "$WS" > "$INFRA8/.env"
ln -sf "$MOCK_DOCKER" "$T/bin-infra8/docker"; export PATH="$T/bin-infra8:$PATH"
PROJ="$WS/norefresh"; mkdir -p "$PROJ"
( cd "$PROJ" && bash "$INFRA8/init-ai-project.sh" ) >"$T/out8.log" 2>"$T/err8.log"; RC=$?
check "init thoát mã khác 0" '[ "$RC" != 0 ]'
check "thông báo thiếu graph-refresh.sh" 'grep -q "graph-refresh.sh" "$T/err8.log"'
check "không gọi graphify label" '! grep -q "graphify label" "$GRAPH_MOCK_LOG"'

echo "=================================================="
echo "Kết quả: $PASS đạt, $FAIL hỏng"
[ "$FAIL" = 0 ]
