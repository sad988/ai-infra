#!/usr/bin/env bash
# test-06-robustness.sh — ca biên và điểm chết còn thiếu:
#  - bị giết trước khi xoá inflight (accept): không dựng lại, graph giữ bản mới
#  - bị giết giữa lúc khôi phục: recover hoàn tất, không sót *.restore.*
#  - lỗi chụp (cp) -> không dựng, không ghi inflight
#  - lỗi khôi phục -> giữ pending + inflight, lần sau thử lại được
#  - rc!=0 + cảnh báo dependency -> lý do nêu dependency kèm tên file/extra
set -uo pipefail
cd "$(dirname "$0")"
. ./lib.sh

setup_env
export GRAPH_CONTAINER=graphify-server WORKSPACE_DIR GRAPHIFY_MOCK_SCENARIO=ok
. "$SCRIPT"
set +e
load_config

echo "== bị giết trước khi xoá inflight (accept): không dựng lại =="
new_project r1
sd1="$(state_dir_for "$NEW_PROJECT_DIR")"
export GRAPH_REFRESH_KILL_AT=pre-inflight-clean
run_update --project "$NEW_PROJECT_DIR" --create
rc=$?
unset GRAPH_REFRESH_KILL_AT
assert_eq "$rc" "137" "bị kill -9 ở pre-inflight-clean"
assert_file "$sd1/inflight" "inflight còn sót sau kill"
assert_file "$sd1/fingerprint.txt" "fingerprint.txt đã lưu trước khi chết"
N1="$(graph_nodes "$NEW_PROJECT_DIR/graphify-out/graph.json")"
assert_eq "$N1" "425" "graph mới đã được graphify ghi"

: > "$GRAPH_MOCK_LOG"
run_update --project "$NEW_PROJECT_DIR"
assert_eq "$(graphify_calls)" "0" "lần sau KHÔNG dựng lại (fingerprint khớp)"
assert_no_file "$sd1/inflight" "recover dọn inflight (pending đã tiêu thụ thành prev)"
assert_eq "$(graph_nodes "$NEW_PROJECT_DIR/graphify-out/graph.json")" "$N1" \
    "graph giữ nguyên bản mới được chấp nhận"

echo "== bị giết giữa lúc khôi phục: recover hoàn tất =="
new_project r2
sd2="$(state_dir_for "$NEW_PROJECT_DIR")"
export GRAPHIFY_MOCK_SCENARIO=fail
export GRAPH_REFRESH_KILL_AT=mid-restore
run_update --project "$NEW_PROJECT_DIR"
rc=$?
unset GRAPH_REFRESH_KILL_AT
export GRAPHIFY_MOCK_SCENARIO=ok
assert_eq "$rc" "137" "bị kill -9 giữa lúc khôi phục"
assert_file "$sd2/inflight" "inflight còn sau kill giữa restore"
assert_file "$sd2/pending/graphify-out/graph.json" "pending còn nguyên vẹn"

: > "$GRAPH_MOCK_LOG"
run_update --project "$NEW_PROJECT_DIR" --always
assert_no_file "$sd2/inflight" "recover dọn inflight sau khi khôi phục xong"
assert_no_file "$sd2/pending" "pending được dọn sau recover"
assert_cmd_ok "không sót file tạm *.restore.*" bash -c \
    '! find "$1/graphify-out" -name "*.restore.*" -print -quit 2>/dev/null | grep -q .' \
    _ "$NEW_PROJECT_DIR"
assert_eq "$(graph_nodes "$NEW_PROJECT_DIR/graphify-out/graph.json")" "425" \
    "sau recover + --always dựng lại thành công"

echo "== lỗi chụp (cp) -> không dựng, không ghi inflight =="
new_project r3
sd3="$(state_dir_for "$NEW_PROJECT_DIR")"
chmod 000 "$NEW_PROJECT_DIR/graphify-out/graph.json"
: > "$GRAPH_MOCK_LOG"
run_update --project "$NEW_PROJECT_DIR"
rc=$?
chmod 644 "$NEW_PROJECT_DIR/graphify-out/graph.json"
assert_eq "$rc" "1" "update báo lỗi khi không chụp được graphify-out"
assert_eq "$(graphify_calls)" "0" "graphify KHÔNG được gọi khi chụp lỗi"
assert_no_file "$sd3/inflight" "không ghi inflight khi chụp lỗi"
assert_grep "ụp được graphify-out" "$T/update.err" "cảnh báo rõ lỗi chụp"

echo "== lỗi khôi phục -> giữ pending + inflight, lần sau thử lại =="
new_project r4
sd4="$(state_dir_for "$NEW_PROJECT_DIR")"
export GRAPH_REFRESH_KILL_AT=post-snapshot
run_update --project "$NEW_PROJECT_DIR"
rc=$?
unset GRAPH_REFRESH_KILL_AT
assert_eq "$rc" "137" "bị kill -9 sau chụp"
assert_file "$sd4/pending/graphify-out/graph.json" "pending đã chụp"
assert_file "$sd4/inflight" "inflight đã ghi"
chmod 000 "$sd4/pending/graphify-out/graph.json"
run_update --project "$NEW_PROJECT_DIR"
assert_file "$sd4/inflight" "inflight được giữ khi khôi phục lỗi"
assert_file "$sd4/pending/graphify-out/graph.json" "pending được giữ nguyên"
assert_eq "$(graph_nodes "$NEW_PROJECT_DIR/graphify-out/graph.json")" "400" \
    "graphify-out live không bị đụng khi khôi phục lỗi"
chmod 644 "$sd4/pending/graphify-out/graph.json"
export GRAPHIFY_MOCK_SCENARIO=ok
run_update --project "$NEW_PROJECT_DIR" --always
assert_no_file "$sd4/inflight" "lần sau khôi phục + dựng lại thành công"
assert_eq "$(graph_nodes "$NEW_PROJECT_DIR/graphify-out/graph.json")" "425" \
    "dựng lại thành công sau khi sửa quyền"

echo "== rc!=0 + cảnh báo dependency -> lý do nêu dependency kèm tên =="
new_project r5
sd5="$(state_dir_for "$NEW_PROJECT_DIR")"
export GRAPHIFY_MOCK_SCENARIO=fail-dep
run_update --project "$NEW_PROJECT_DIR"
export GRAPHIFY_MOCK_SCENARIO=ok
assert_eq "$(graph_nodes "$NEW_PROJECT_DIR/graphify-out/graph.json")" "400" \
    "graph bị khôi phục về bản cũ"
assert_grep "dependency" "$sd5/meta.env" "last_error nêu dependency"
assert_grep "failed to load" "$sd5/meta.env" "last_error nêu dòng failed to load"
assert_grep '\.sql' "$sd5/meta.env" "last_error nêu đuôi file .sql"
assert_grep 'graphifyy\[sql' "$sd5/meta.env" "last_error nêu extra graphifyy[sql...]"
assert_grep "#1745" "$sd5/meta.env" "last_error kèm mã #1745"
assert_grep "thoát mã 1" "$sd5/meta.env" "last_error nêu mã thoát graphify"

echo "== container bận: dọn inflight trước pending, kill giữa chừng an toàn =="
new_project r6
sd6="$(state_dir_for "$NEW_PROJECT_DIR")"
export GRAPH_MOCK_BUILD_LOCK_TIMEOUT=1 GRAPH_REFRESH_KILL_AT=pre-pending-rm
run_update --project "$NEW_PROJECT_DIR"
rc=$?
unset GRAPH_REFRESH_KILL_AT GRAPH_MOCK_BUILD_LOCK_TIMEOUT
assert_eq "$rc" "137" "bị kill -9 giữa lúc dọn trạng thái busy"
assert_no_file "$sd6/inflight" "inflight đã xoá trước khi dọn pending"
assert_file "$sd6/pending/graphify-out/graph.json" "pending thừa còn lại (không inflight)"
export GRAPHIFY_MOCK_SCENARIO=ok
run_update --project "$NEW_PROJECT_DIR" --always
assert_no_file "$sd6/inflight" "lần sau dựng lại và dọn sạch"
assert_eq "$(graph_nodes "$NEW_PROJECT_DIR/graphify-out/graph.json")" "425" \
    "pending thừa không gây khôi phục nhầm"

echo "== prev không bị ghi đè khi graph.json không đổi =="
new_project r7
sd7="$(state_dir_for "$NEW_PROJECT_DIR")"
run_update --project "$NEW_PROJECT_DIR" --create >/dev/null 2>&1
assert_eq "$(graph_nodes "$sd7/prev/graphify-out/graph.json")" "400" \
    "prev giữ bản 400 node sau lần dựng đầu"
# Dựng lại với graph GIỐNG HỆT (pct=0 -> new=old): pending giống live ->
# prev phải giữ nguyên bản cũ, không bị thay bằng bản mới.
export GRAPHIFY_MOCK_SCENARIO=shrink-over GRAPH_MOCK_SHRINK_PCT=0
run_update --project "$NEW_PROJECT_DIR" --always >/dev/null 2>&1
export GRAPHIFY_MOCK_SCENARIO=ok
assert_eq "$(graph_nodes "$sd7/prev/graphify-out/graph.json")" "400" \
    "prev KHÔNG bị thay khi graph.json không đổi"

echo "== restore: container dừng -> vẫn khôi phục; docker lỗi -> exit != 0 =="
new_project r8
sd8="$(state_dir_for "$NEW_PROJECT_DIR")"
run_update --project "$NEW_PROJECT_DIR" --create >/dev/null 2>&1
jq -n '{nodes:[{id:999}],links:[]}' > "$NEW_PROJECT_DIR/graphify-out/graph.json"
export GRAPH_MOCK_CONTAINER_RUNNING=false
run_update_restore() { bash "$SCRIPT" restore --project "$1" >"$T/restore.out" 2>"$T/restore.err"; }
run_update_restore "$NEW_PROJECT_DIR"; rc=$?
assert_eq "$rc" "0" "restore thành công khi container đã dừng"
assert_eq "$(graph_nodes "$NEW_PROJECT_DIR/graphify-out/graph.json")" "400" \
    "graph.json về bản prev khi container dừng"
unset GRAPH_MOCK_CONTAINER_RUNNING
jq -n '{nodes:[{id:999}],links:[]}' > "$NEW_PROJECT_DIR/graphify-out/graph.json"
export GRAPH_MOCK_DOCKER_DOWN=1
run_update_restore "$NEW_PROJECT_DIR"; rc=$?
unset GRAPH_MOCK_DOCKER_DOWN
assert_ne "$rc" "0" "restore thất bại khi không hỏi được docker"
assert_eq "$(graph_nodes "$NEW_PROJECT_DIR/graphify-out/graph.json")" "1" \
    "graph.json giữ nguyên khi restore bị từ chối"

summary
