#!/usr/bin/env bash
# FP-5 — replace_graphify_out: khôi phục nguyên byte VÀ mtime cho các file do
# graphify quản lý; không sót file tạm; file/thư mục NGOÀI danh sách snapshot
# (cache/, converted/, thư mục ngày, file lạ) KHÔNG bị đụng; src rỗng -> xoá
# sạch file whitelist nhưng giữ nguyên graphify-out/.
set -uo pipefail
cd "$(dirname "$0")/../.."
. ./graph-refresh.sh
set +e

T="$(mktemp -d)"; trap 'chmod -R u+rwx "$T" 2>/dev/null; rm -rf "$T"' EXIT
fail=0

for i in 1 2 3 4 5; do
    P="$T/p$i"; SRC="$T/s$i"
    mkdir -p "$P/graphify-out/sub" "$P/graphify-out/cache" "$SRC"
    # nội dung + mtime cố định, tên file có dấu cách và UTF-8
    printf '{"nodes":[1,2,3]}' > "$P/graphify-out/graph.json"
    printf 'old-report' > "$P/graphify-out/GRAPH_REPORT.md"
    printf 'x' > "$P/graphify-out/sub/file tài liệu.txt"
    printf 'cache-data' > "$P/graphify-out/cache/blob.bin"
    touch -d '2018-03-04 05:06:07 UTC' "$P/graphify-out/graph.json" \
        "$P/graphify-out/GRAPH_REPORT.md" \
        "$P/graphify-out/sub/file tài liệu.txt" "$P/graphify-out/cache/blob.bin" \
        "$P/graphify-out" "$P/graphify-out/sub" "$P/graphify-out/cache"
    printf '{"nodes":[9]}' > "$SRC/graph.json"
    touch -d '2019-01-01 UTC' "$SRC/graph.json"

    replace_graphify_out "$P" "$SRC"

    [ "$(sha256sum "$P/graphify-out/graph.json" | cut -d' ' -f1)" = \
      "$(sha256sum "$SRC/graph.json" | cut -d' ' -f1)" ] \
        || { echo "FP-5 FAIL: nội dung graph.json sai" >&2; fail=$((fail+1)); }
    [ "$(stat -c %Y "$P/graphify-out/graph.json")" = "$(stat -c %Y "$SRC/graph.json")" ] \
        || { echo "FP-5 FAIL: mtime không giữ" >&2; fail=$((fail+1)); }
    # file whitelist không có trong src -> bị xoá
    [ ! -e "$P/graphify-out/GRAPH_REPORT.md" ] \
        || { echo "FP-5 FAIL: file whitelist cũ sót lại" >&2; fail=$((fail+1)); }
    # file/thư mục NGOÀI whitelist -> phải được giữ nguyên
    [ -f "$P/graphify-out/sub/file tài liệu.txt" ] \
        || { echo "FP-5 FAIL: file ngoài whitelist bị xoá nhầm" >&2; fail=$((fail+1)); }
    [ -f "$P/graphify-out/cache/blob.bin" ] \
        || { echo "FP-5 FAIL: cache/ bị xoá nhầm" >&2; fail=$((fail+1)); }
    # không sót file tạm *.restore.*
    [ -z "$(find "$P/graphify-out" -name '*.restore.*' -print -quit 2>/dev/null)" ] \
        || { echo "FP-5 FAIL: sót file tạm *.restore.*" >&2; fail=$((fail+1)); }
    # chiều ngược lại: src RỖNG ("") -> file whitelist bị xoá sạch,
    # graphify-out/ còn; src KHÔNG TỒN TẠI -> lỗi, KHÔNG được xoá gì
    # (prev có thể bị thay/xoá trong lúc chờ khoá — không coi là rỗng).
    replace_graphify_out "$P" ""
    [ ! -e "$P/graphify-out/graph.json" ] \
        || { echo "FP-5 FAIL: src rỗng -> graph.json phải bị xoá" >&2; fail=$((fail+1)); }
    [ -f "$P/graphify-out/cache/blob.bin" ] \
        || { echo "FP-5 FAIL: src rỗng -> cache/ vẫn phải được giữ" >&2; fail=$((fail+1)); }
    printf '{"nodes":[7]}' > "$P/graphify-out/graph.json"
    replace_graphify_out "$P" "$T/empty/none"
    [ -f "$P/graphify-out/graph.json" ] \
        || { echo "FP-5 FAIL: src không tồn tại -> graph.json bị xoá nhầm" >&2; fail=$((fail+1)); }
done

# ============================================================================
# FP-5b — MÔ HÌNH KHOÁ khi khôi phục:
#   container_restore_lock GIỮ khoá dựng trong container suốt lúc ghi —
#   'docker exec' nền chạy 'flock -w W LOCK sh -c "echo GR_LOCKED; exec
#   cat"', script poll GR_LOCKED, nhả bằng cách đóng stdin. Mock
#   docker chạy flock THẬT trên $GRAPH_MOCK_STATE_DIR/container.lock nên các
#   kiểm chứng dưới dùng tiến trình flock -w MỒ CÔI thật, không phải file
#   giả:
#     1) ba trạng thái container + docker chết;
#     2) tiến trình mồ côi ĐANG CHỜ khoá phải xếp hàng — không được ghi trong
#        lúc ta giữ khoá (chống ghi đua với khôi phục); sau khi nhả nó mới
#        được khoá và "dựng" bình thường;
#     3) đếm writer: suốt phiên giữ khoá không có lệnh 'graphify update' nào
#        được phát ra;
#     4) host bị giết giữa khôi phục -> restore.inflight -> recover ghi lại
#        nguyên prev (idempotent), prev hỏng -> giữ marker.
#   Lập luận: khoá host toàn cục chặn graph-refresh.sh khác khởi động build;
#   khoá container (do ta GIỮ) chặn cả tiến trình flock -w mồ côi của build
#   trước — nên trong cửa sổ ghi graphify-out không writer nào chạy được.
# ============================================================================
export WORKSPACE_DIR="$T/ws5" XDG_STATE_HOME="$T/xd5"
export GRAPH_MOCK_LOG="$T/docker5.log" GRAPH_MOCK_STATE_DIR="$T/mockstate5"
export GRAPH_CONTAINER=graphify-server
mkdir -p "$WORKSPACE_DIR" "$GRAPH_MOCK_STATE_DIR"; : > "$GRAPH_MOCK_LOG"
export PATH="$PWD/tests/mockbin:$PATH"
load_config   # GRAPH_CONTAINER_LOCK_WAIT, GRAPH_CONTAINER mặc định
GRAPH_CONTAINER_LOCK_WAIT=3   # hạn chờ khoá container cho test
LOCKF="$GRAPH_MOCK_STATE_DIR/container.lock"; : > "$LOCKF"
fail_lock=0
lk() { # desc expected_rc — gọi container_restore_lock, fail nếu sai mã
    local d="$1" e="$2" rc
    container_restore_lock; rc=$?
    if [ "$rc" != "$e" ]; then
        echo "FP-5b FAIL: $d -> rc=$rc (mong $e)" >&2; fail_lock=$((fail_lock+1))
    fi
}

# --- 1) ba trạng thái container + docker chết; mỗi lần giữ phải nhả ---
lk "container chạy + rảnh" 0
[ -f "$GRAPH_MOCK_STATE_DIR/hold-active" ] \
    || { echo "FP-5b FAIL: acquire thành công nhưng không có holder" >&2; fail_lock=$((fail_lock+1)); }
container_restore_unlock
flock -n "$LOCKF" true \
    || { echo "FP-5b FAIL: đã nhả nhưng khoá container vẫn bị giữ" >&2; fail_lock=$((fail_lock+1)); }
# container bận: một flock -w KHÁC đang giữ đúng file khoá (flock thật)
( exec {fd}>"$LOCKF"; flock "$fd"; sleep 5 ) & BPID=$!
sleep 0.3
container_restore_lock; c1=$?
kill "$BPID" 2>/dev/null; wait "$BPID" 2>/dev/null
[ "$c1" = 2 ] || { echo "FP-5b FAIL: container bận (flock thật) phải trả 2 (rc=$c1)" >&2; fail_lock=$((fail_lock+1)); }
# khoá ảo flock-held (client-dies / test thủ công) cũng phải làm acquire bận
: > "$GRAPH_MOCK_STATE_DIR/flock-held"
container_restore_lock; c1b=$?
rm -f "$GRAPH_MOCK_STATE_DIR/flock-held"
[ "$c1b" = 2 ] || { echo "FP-5b FAIL: flock-held phải trả 2 (rc=$c1b)" >&2; fail_lock=$((fail_lock+1)); }
export GRAPH_MOCK_CONTAINER_RUNNING=false
container_restore_lock; c2=$?
unset GRAPH_MOCK_CONTAINER_RUNNING
[ "$c2" = 1 ] || { echo "FP-5b FAIL: container dừng phải trả 1 (rc=$c2)" >&2; fail_lock=$((fail_lock+1)); }
export GRAPH_MOCK_DOCKER_DOWN=1
container_restore_lock; c3=$?
unset GRAPH_MOCK_DOCKER_DOWN
[ "$c3" = 2 ] || { echo "FP-5b FAIL: docker chết phải trả 2 (rc=$c3)" >&2; fail_lock=$((fail_lock+1)); }

# --- 2) tiến trình mồ côi ĐANG CHỜ khoá: xếp hàng, không ghi đua ---
container_restore_lock || { echo "FP-5b FAIL: không acquire được để test orphan" >&2; fail_lock=$((fail_lock+1)); }
rm -f "$T/orphan.got"
# 'docker exec flock -w' mồ côi của một build trước: đang chờ khoá container
# (flock -w 20 trên ĐÚNG file khoá mock), khi được khoá sẽ 'ghi graph'.
( exec {CONTAINER_HOLD_FD}>&-   # mồ côi thật không thừa kế fd giữ khoá
  flock -w 20 "$LOCKF" sh -c 'echo got > "$1"' _ "$T/orphan.got" ) &
OPID=$!
sleep 1.5
[ ! -f "$T/orphan.got" ] \
    || { echo "FP-5b FAIL: mồ côi lấy được khoá khi ta đang giữ — ghi đua!" >&2; fail_lock=$((fail_lock+1)); }
# đếm writer: suốt lúc giữ khoá không lệnh graphify update nào được phát ra
nupd="$(grep -c 'graphify update' "$GRAPH_MOCK_LOG" 2>/dev/null || true)"
[ "$nupd" = 0 ] \
    || { echo "FP-5b FAIL: có $nupd lệnh graphify update trong lúc giữ khoá" >&2; fail_lock=$((fail_lock+1)); }
container_restore_unlock
# sau khi nhả: mồ côi phải được khoá và hoàn tất 'build' của nó
for i in $(seq 1 50); do [ -f "$T/orphan.got" ] && break; sleep 0.2; done
[ -f "$T/orphan.got" ] \
    || { echo "FP-5b FAIL: mồ côi không được khoá sau khi nhả" >&2; fail_lock=$((fail_lock+1)); }
wait "$OPID" 2>/dev/null || true

# --- 3) host bị giết GIỮA khôi phục + restore.inflight -> recover idempotent ---
P5="$T/hostkill"; S5="$T/src5"
mkdir -p "$P5/graphify-out" "$S5"
printf '{"nodes":[1,2,3]}' > "$P5/graphify-out/graph.json"
printf 'old' > "$P5/graphify-out/GRAPH_REPORT.md"
printf '{"nodes":[9]}' > "$S5/graph.json"
printf 'new' > "$S5/GRAPH_REPORT.md"
# graphify-out/ có cache/ lớn giả — không được đụng
mkdir -p "$P5/graphify-out/cache"; printf 'c' > "$P5/graphify-out/cache/blob"
GRAPH_REFRESH_KILL_AT=mid-restore \
    bash -c '. ./graph-refresh.sh 2>/dev/null; replace_graphify_out "$1" "$2"' \
    _ "$P5" "$S5" &
HPID=$!; wait $HPID; hrc=$?
unset GRAPH_REFRESH_KILL_AT
[ "$hrc" = 137 ] || { echo "FP-5b FAIL: host không bị giết giữa restore (rc=$hrc)" >&2; fail=$((fail+1)); }
# sau kill: graphify-out/ và graph.json VẪN tồn tại (nguyên tử từng file)
[ -d "$P5/graphify-out" ] && [ -f "$P5/graphify-out/graph.json" ] \
    || { echo "FP-5b FAIL: graphify-out/ biến mất sau kill giữa restore" >&2; fail=$((fail+1)); }
# chạy lại khôi phục -> hoàn tất, nhất quán
replace_graphify_out "$P5" "$S5"
[ "$(jq -r '.nodes|length' "$P5/graphify-out/graph.json" 2>/dev/null || echo 0)" = "1" ] \
    || { echo "FP-5b FAIL: restore sau host-death không hoàn tất" >&2; fail=$((fail+1)); }
[ "$(cat "$P5/graphify-out/GRAPH_REPORT.md" 2>/dev/null)" = "new" ] \
    || { echo "FP-5b FAIL: GRAPH_REPORT.md không về bản src sau host-death" >&2; fail=$((fail+1)); }
[ -f "$P5/graphify-out/cache/blob" ] \
    || { echo "FP-5b FAIL: cache/ bị đụng sau host-death" >&2; fail=$((fail+1)); }
[ -z "$(find "$P5/graphify-out" -name '*.restore.*' -print -quit 2>/dev/null)" ] \
    || { echo "FP-5b FAIL: sót *.restore.* sau host-death" >&2; fail=$((fail+1)); }

# restore.inflight: cmd_restore bị giết giữa replace -> marker -> recover
# ghi lại NGUYÊN prev (idempotent), không để graph.json/manifest lẫn thế hệ.
P6="$T/prevkill"; mkdir -p "$P6/graphify-out"
printf '{"nodes":[7,8]}' > "$P6/graphify-out/graph.json"
printf '{"new":true}' > "$P6/graphify-out/manifest.json"
SD6="$(project_state_dir "$P6")"; mkdir -p "$SD6/prev/graphify-out"
printf 'project_dir=%s\n' "$P6" > "$SD6/meta.env"
printf '{"nodes":[1,2,3]}' > "$SD6/prev/graphify-out/graph.json"
printf '{"old":true}' > "$SD6/prev/graphify-out/manifest.json"
: > "$SD6/restore.inflight"
PREV_SHA="$(sha256sum "$SD6/prev/graphify-out/graph.json" | cut -d' ' -f1)"
recover_pending_restore "$SD6"; r6=$?
[ "$r6" = 0 ] || { echo "FP-5b FAIL: recover_pending_restore rc=$r6" >&2; fail=$((fail+1)); }
[ "$(sha256sum "$P6/graphify-out/graph.json" | cut -d' ' -f1)" = "$PREV_SHA" ] \
    || { echo "FP-5b FAIL: graph.json không về nguyên byte prev sau recover" >&2; fail=$((fail+1)); }
[ "$(cat "$P6/graphify-out/manifest.json")" = '{"old":true}' ] \
    || { echo "FP-5b FAIL: manifest.json lẫn thế hệ sau recover" >&2; fail=$((fail+1)); }
[ ! -f "$SD6/restore.inflight" ] \
    || { echo "FP-5b FAIL: restore.inflight không được dọn" >&2; fail=$((fail+1)); }
# prev hỏng -> giữ marker, không đụng graphify-out
printf 'not-json' > "$SD6/prev/graphify-out/graph.json"
printf '{"nodes":[5]}' > "$P6/graphify-out/graph.json"
LIVE6="$(sha256sum "$P6/graphify-out/graph.json" | cut -d' ' -f1)"
: > "$SD6/restore.inflight"
recover_pending_restore "$SD6"; r6b=$?
[ "$r6b" != 0 ] && [ -f "$SD6/restore.inflight" ] \
    || { echo "FP-5b FAIL: prev hỏng phải giữ restore.inflight (rc=$r6b)" >&2; fail=$((fail+1)); }
[ "$(sha256sum "$P6/graphify-out/graph.json" | cut -d' ' -f1)" = "$LIVE6" ] \
    || { echo "FP-5b FAIL: graphify-out bị đụng khi prev hỏng" >&2; fail=$((fail+1)); }

echo "FP-5: hoàn tất, $((fail + fail_lock)) lỗi"
[ "$((fail + fail_lock))" = 0 ]
