#!/usr/bin/env bash
# test-04-transaction.sh — giao dịch dựng, khôi phục và lệnh restore (phần 4).
set -uo pipefail
cd "$(dirname "$0")"
. ./lib.sh

setup_env
export GRAPH_CONTAINER=graphify-server WORKSPACE_DIR GRAPHIFY_MOCK_SCENARIO=ok
. "$SCRIPT"
set +e
load_config

echo "== decide_build: hàm thuần (old new pct dep ovr) =="
decide_build 400 380 10 0 0;  assert_eq "$?" 0 "giảm 5% trong ngưỡng -> chấp nhận"
decide_build 400 340 10 0 0;  assert_eq "$?" 1 "giảm 15% quá ngưỡng -> từ chối"
decide_build 400 100 10 0 1;  assert_eq "$?" 0 "--accept-shrink qua ngưỡng node"
decide_build 400 100 10 1 1;  assert_eq "$?" 1 "dep-warning thắng cả --accept-shrink"
decide_build 400 -1 10 0 1;   assert_eq "$?" 1 "graph không hợp lệ vẫn từ chối kể cả --accept-shrink"
decide_build 400 -1 10 0 0;   assert_eq "$?" 1 "graph không hợp lệ -> từ chối"
decide_build 0 100 10 0 0;    assert_eq "$?" 0 "chưa có đồ thị cũ -> chấp nhận"
decide_build 400 400 10 0 0;  assert_eq "$?" 0 "số node giữ nguyên -> chấp nhận"
decide_build 400 450 10 0 0;  assert_eq "$?" 0 "tăng node -> chấp nhận"
decide_build 400 396 10 0 0;  assert_eq "$?" 0 "giảm 1% -> chấp nhận"
decide_build 400 395 10 0 0;  assert_eq "$?" 0 "giảm 1.25% vẫn trong ngưỡng 10% -> chấp nhận"
decide_build 400 300 1 0 0;   assert_eq "$?" 1 "giảm 25% quá ngưỡng 1% -> từ chối"
decide_build 400 360 10 0 0;  assert_eq "$?" 0 "giảm ĐÚNG 10% -> chấp nhận (biên <=)"
decide_build 400 359 10 0 0;  assert_eq "$?" 1 "giảm quá 10% một chút -> từ chối"
decide_build 100 90 10 0 0;   assert_eq "$?" 0 "100->90 giảm đúng 10% -> chấp nhận (biên)"

echo "== restore: prev snapshot, giữ mtime, đổi tên nguyên tử =="
new_project r1
touch -d '2020-05-05 10:00:00 UTC' "$WORKSPACE_DIR/r1/graphify-out/graph.json" \
    "$WORKSPACE_DIR/r1/graphify-out/manifest.json"
MT_BEFORE="$(stat -c %Y "$WORKSPACE_DIR/r1/graphify-out/graph.json")"
SUM_BEFORE="$(sha256sum "$WORKSPACE_DIR/r1/graphify-out/graph.json" | cut -d' ' -f1)"
run_update --project "$WORKSPACE_DIR/r1" --always
assert_eq "$?" 0 "dựng lần đầu thành công"
sd1="$(state_dir_for "$WORKSPACE_DIR/r1")"
assert_file "$sd1/prev/graphify-out/graph.json" "prev giữ bản graphify-out trước khi dựng"
# graph đang sống là bản mới (425 node); phá nó rồi restore
jq -n '{nodes:[{id:999}],links:[]}' > "$WORKSPACE_DIR/r1/graphify-out/graph.json"
bash "$SCRIPT" restore --project "$WORKSPACE_DIR/r1" >"$T/res.out" 2>"$T/res.err"
assert_eq "$?" 0 "restore --project thành công"
SUM_AFTER="$(sha256sum "$WORKSPACE_DIR/r1/graphify-out/graph.json" | cut -d' ' -f1)"
MT_AFTER="$(stat -c %Y "$WORKSPACE_DIR/r1/graphify-out/graph.json")"
assert_eq "$SUM_AFTER" "$SUM_BEFORE" "restore trả lại đúng nội dung graph.json cũ"
assert_eq "$MT_AFTER" "$MT_BEFORE" "restore giữ nguyên mtime (cp -a)"
assert_grep "restored" "$sd1/meta.env" "meta last_result=restored sau restore"
# không còn thư mục tạm sót lại
assert_cmd_ok "không sót .graphify-out.restore.*" bash -c \
    '! ls -d "$0"/graphify-out.restore.* "$0"/.graphify-out.restore.* "$0"/.graphify-out.old.* >/dev/null 2>&1' \
    "$WORKSPACE_DIR/r1"
# restore thiếu --project / thiếu prev đều báo lỗi
assert_cmd_fail "restore không --project -> lỗi" bash "$SCRIPT" restore
new_project r2   # chưa từng dựng -> không có prev
assert_cmd_fail "restore khi chưa có prev -> lỗi" bash "$SCRIPT" restore --project "$WORKSPACE_DIR/r2"

echo "== Phục hồi inflight: ba trường hợp =="
# Dựng trạng thái inflight giả: pending chứa graph.json đánh dấu {id:1},
# graph.json đang sống bị phá thành {id:2}.
make_inflight() { # PROJ -> in state_dir
    local proj="$1" sd
    sd="$(state_dir_for "$proj")"
    mkdir -p "$sd/pending/graphify-out" "$sd/logs"
    jq -n '{nodes:[{id:1}],links:[]}' > "$sd/pending/graphify-out/graph.json"
    printf '{"files":[]}\n' > "$sd/pending/graphify-out/manifest.json"
    printf 'project_dir=%s\nrel_path=%s\n' "$proj" "${proj#"$WORKSPACE_DIR"/}" > "$sd/meta.env"
    : > "$sd/inflight"
    jq -n '{nodes:[{id:2}],links:[]}' > "$proj/graphify-out/graph.json"
    printf '%s\n' "$sd"
}

# (a) container ĐANG chạy -> chờ khoá bên trong (flock -w) rồi khôi phục
new_project r3
sd3="$(make_inflight "$WORKSPACE_DIR/r3")"
: > "$GRAPH_MOCK_LOG"
run_update --project "$WORKSPACE_DIR/r3" --always
assert_eq "$?" 0 "update sau inflight (container chạy) thành công"
assert_grep "flock -w" "$GRAPH_MOCK_LOG" "container chạy -> chờ khoá bên trong"
assert_no_file "$sd3/inflight" "inflight được dọn"
# pending {id:1} (1 node) được khôi phục TRƯỚC khi dựng lại -> mock ok +25 -> 26 node
assert_eq "$(graph_nodes "$WORKSPACE_DIR/r3/graphify-out/graph.json")" "26" \
    "khôi phục pending trước khi dựng lại (26 node, không phải 27)"

# (b) container ĐÃ DỪNG -> chỉ cần khoá host, không gọi khoá container
new_project r4
sd4="$(make_inflight "$WORKSPACE_DIR/r4")"
export GRAPH_MOCK_CONTAINER_RUNNING=false
: > "$GRAPH_MOCK_LOG"
run_update --project "$WORKSPACE_DIR/r4" --always
assert_eq "$?" 0 "update sau inflight (container dừng) không lỗi"
assert_nogrep "flock -w" "$GRAPH_MOCK_LOG" "container dừng -> không chờ khoá container"
assert_no_file "$sd4/inflight" "inflight được dọn (container dừng)"
assert_eq "$(jq -r '.nodes[0].id' "$WORKSPACE_DIR/r4/graphify-out/graph.json")" "1" \
    "graph.json = bản pending đã khôi phục (dựng bị bỏ qua vì container dừng)"
unset GRAPH_MOCK_CONTAINER_RUNNING

# (c) KHÔNG hỏi được docker (daemon chết) -> từ chối phục hồi, giữ inflight
new_project r5
sd5="$(make_inflight "$WORKSPACE_DIR/r5")"
export GRAPH_MOCK_DOCKER_DOWN=1
: > "$GRAPH_MOCK_LOG"
run_update --project "$WORKSPACE_DIR/r5" --always
assert_eq "$?" 0 "update vẫn thoát 0 khi không phục hồi được"
assert_grep "chưa phục hồi" "$T/update.err" "cảnh báo chưa phục hồi được inflight"
assert_file "$sd5/inflight" "inflight được GIỮ khi không hỏi được docker"
assert_eq "$(jq -r '.nodes[0].id' "$WORKSPACE_DIR/r5/graphify-out/graph.json")" "2" \
    "graph.json không bị đụng khi từ chối phục hồi"
unset GRAPH_MOCK_DOCKER_DOWN

echo "== refusal không kèm số node -> KHÔNG tự --force =="
new_project r6
export GRAPHIFY_MOCK_SCENARIO=refuse-no-count
before="$(graphify_calls)"
run_update --project "$WORKSPACE_DIR/r6" --always
assert_eq "$?" 1 "refuse-no-count bị từ chối"
assert_eq "$(( $(graphify_calls) - before ))" "1" "chỉ 1 lần gọi graphify, không retry --force"
sd6="$(state_dir_for "$WORKSPACE_DIR/r6")"
assert_grep "không kèm số node" "$sd6/meta.env" "lỗi ghi rõ refusal thiếu số node"
export GRAPHIFY_MOCK_SCENARIO=ok

echo "== khôi phục nguyên tử giữ mtime cả khi TỪ CHỐI =="
new_project r7
touch -d '2019-01-01 00:00:00 UTC' "$WORKSPACE_DIR/r7/graphify-out/graph.json"
MT7="$(stat -c %Y "$WORKSPACE_DIR/r7/graphify-out/graph.json")"
export GRAPHIFY_MOCK_SCENARIO=shrink-over GRAPH_MOCK_SHRINK_PCT=50
run_update --project "$WORKSPACE_DIR/r7" --always
assert_eq "$?" 1 "shrink-over bị từ chối"
assert_eq "$(stat -c %Y "$WORKSPACE_DIR/r7/graphify-out/graph.json")" "$MT7" \
    "graph.json khôi phục giữ nguyên mtime sau từ chối"
export GRAPHIFY_MOCK_SCENARIO=ok
unset GRAPH_MOCK_SHRINK_PCT

echo "== Kết quả =="
summary
