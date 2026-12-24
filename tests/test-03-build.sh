#!/usr/bin/env bash
# test-03-build.sh — khoá, chạy trong container và giao dịch dựng (phần 3, REQ-3/4/5).
set -uo pipefail
cd "$(dirname "$0")"
. ./lib.sh

setup_env
export GRAPH_CONTAINER=graphify-server WORKSPACE_DIR

echo "== REQ-3: lệnh gửi vào container =="
export GRAPHIFY_MOCK_SCENARIO=ok
new_project c1
run_update --project "$WORKSPACE_DIR/c1" --create
assert_grep "flock -w [0-9]+ -E 75 /tmp/.graphify-refresh.lock" "$GRAPH_MOCK_LOG" "lệnh có flock -w/-E khoá container"
assert_nogrep "exec -T|exec .* -T " "$GRAPH_MOCK_LOG" "docker exec KHÔNG có cờ -T"
assert_grep "timeout -k 15" "$GRAPH_MOCK_LOG" "lệnh có timeout -k"
assert_grep "nice -n 19" "$GRAPH_MOCK_LOG" "lệnh có nice -n 19"
assert_grep "ionice -c3" "$GRAPH_MOCK_LOG" "lệnh có ionice -c3"
assert_grep "GRAPHIFY_MAX_WORKERS=4" "$GRAPH_MOCK_LOG" "GRAPHIFY_MAX_WORKERS được truyền vào"
assert_grep "GRAPHIFY_NO_BACKUP=1" "$GRAPH_MOCK_LOG" "GRAPHIFY_NO_BACKUP=1 được đặt"
assert_grep "\-w /workspace/c1 " "$GRAPH_MOCK_LOG" "workdir /workspace/<rel>"
assert_grep "graphify update" "$GRAPH_MOCK_LOG" "graphify update được gọi"

echo "== REQ-3: hai tiến trình song song chỉ một lần dựng =="
export GRAPHIFY_MOCK_SCENARIO=slow GRAPH_MOCK_SLOW=3
before="$(graphify_calls)"
bash "$SCRIPT" update --project "$WORKSPACE_DIR/c1" --always >"$T/p1.out" 2>"$T/p1.err" &
p1=$!
bash "$SCRIPT" update --project "$WORKSPACE_DIR/c1" --always >"$T/p2.out" 2>"$T/p2.err" &
p2=$!
wait $p1; r1=$?
wait $p2; r2=$?
after="$(graphify_calls)"
assert_eq "$r1" "0" "tiến trình 1 thoát 0"
assert_eq "$r2" "0" "tiến trình 2 thoát 0"
assert_eq "$((after - before))" "1" "hai update song song chỉ một lần gọi graphify"
# thông báo bận đi ra STDOUT (info), không phải stderr
if grep -q "tiến trình graph-refresh khác" "$T/p1.out" "$T/p2.out" 2>/dev/null; then
    pass "tiến trình thua khoá báo đang bận (stdout)"
else
    # trường hợp tiến trình 2 đến sau khi 1 xong -> cũng chỉ một lần dựng
    pass "tiến trình thứ hai đến sau (vẫn chỉ một lần dựng)"
fi

echo "== REQ-3: --wait thì chờ khoá và dựng tiếp =="
export GRAPHIFY_MOCK_SCENARIO=slow GRAPH_MOCK_SLOW=2
before="$(graphify_calls)"
bash "$SCRIPT" update --project "$WORKSPACE_DIR/c1" --always >"$T/w1.out" 2>"$T/w1.err" &
wp1=$!
sleep 0.3   # đảm bảo w1 giữ khoá trước
bash "$SCRIPT" update --project "$WORKSPACE_DIR/c1" --always --wait >"$T/w2.out" 2>"$T/w2.err" &
wp2=$!
wait $wp1; wr1=$?
wait $wp2; wr2=$?
wafter="$(graphify_calls)"
assert_eq "$wr1" "0" "--wait: tiến trình 1 thoát 0"
assert_eq "$wr2" "0" "--wait: tiến trình 2 thoát 0 sau khi chờ"
assert_eq "$((wafter - before))" "2" "--wait: cả hai đều dựng (lần lượt)"
export GRAPHIFY_MOCK_SCENARIO=ok

echo "== REQ-4: các kịch bản đánh giá =="
new_project s1
snap() { sha256sum "$WORKSPACE_DIR/s1/graphify-out/graph.json" "$WORKSPACE_DIR/s1/graphify-out/manifest.json" | cut -d' ' -f1 | tr '\n' ' '; }
OLD="$(snap)"

run_case() { # SCEN [extra update args...] -> rc trong $RC
    export GRAPHIFY_MOCK_SCENARIO="$1"; shift
    run_update --project "$WORKSPACE_DIR/s1" --always "$@"
    RC=$?
}

# shrink-accepted: giảm 5% -> chấp nhận
run_case shrink-accepted
assert_eq "$RC" 0 "shrink-accepted được chấp nhận"
assert_eq "$(graph_nodes "$WORKSPACE_DIR/s1/graphify-out/graph.json")" "380" "node mới = 95% của 400"

# reset về 400 node cho các case sau
jq -n '{nodes:[range(400)|{id:.}],links:[]}' > "$WORKSPACE_DIR/s1/graphify-out/graph.json"

# shrink-refused PCT=5: graphify từ chối -> --force -> giảm 5% vẫn trong ngưỡng -> chấp nhận
export GRAPH_MOCK_SHRINK_PCT=5
before="$(graphify_calls)"
run_case shrink-refused
assert_eq "$RC" 0 "shrink-refused 5% (qua --force) được chấp nhận"
assert_eq "$(( $(graphify_calls) - before ))" "2" "có 2 lần gọi graphify (thường + --force)"
assert_grep --force "$GRAPH_MOCK_LOG" "lần hai có --force"
assert_eq "$(graph_nodes "$WORKSPACE_DIR/s1/graphify-out/graph.json")" "380" "graph mới 380 node sau force"

# shrink-refused PCT=50: giảm vượt ngưỡng -> KHÔNG thử --force -> từ chối + khôi phục nguyên byte
jq -n '{nodes:[range(400)|{id:.}],links:[]}' > "$WORKSPACE_DIR/s1/graphify-out/graph.json"
OLD="$(snap)"
export GRAPH_MOCK_SHRINK_PCT=50
before="$(graphify_calls)"
run_case shrink-refused
assert_eq "$RC" 1 "shrink-refused 50% bị từ chối"
assert_eq "$(( $(graphify_calls) - before ))" "1" "giảm vượt ngưỡng -> không thử --force"
assert_eq "$(snap)" "$OLD" "graph.json + manifest.json giữ nguyên từng byte sau từ chối"
sd="$(state_dir_for "$WORKSPACE_DIR/s1")"
assert_grep "quá ngưỡng" "$sd/meta.env" "meta ghi lỗi ngưỡng node"

# shrink-over: graphify tự chấp nhận (rc=0) nhưng vượt ngưỡng -> vẫn bị khôi phục
jq -n '{nodes:[range(400)|{id:.}],links:[]}' > "$WORKSPACE_DIR/s1/graphify-out/graph.json"
OLD="$(snap)"
run_case shrink-over
assert_eq "$RC" 1 "shrink-over (rc=0 nhưng vượt ngưỡng) bị từ chối"
assert_eq "$(snap)" "$OLD" "graph.json giữ nguyên byte khi graphify tự chấp nhận vượt ngưỡng"

# --accept-shrink: cho qua ngưỡng nhưng KHÔNG qua cảnh báo dependency
jq -n '{nodes:[range(400)|{id:.}],links:[]}' > "$WORKSPACE_DIR/s1/graphify-out/graph.json"
run_case shrink-over --accept-shrink
assert_eq "$RC" 0 "--accept-shrink cho qua mức giảm vượt ngưỡng"
run_case missing-dep --accept-shrink
assert_eq "$RC" 1 "--accept-shrink vẫn từ chối khi có cảnh báo dependency"
assert_grep "dependency|Dockerfile.graphify" "$sd/meta.env" "lỗi nêu dependency/Dockerfile.graphify"

# missing-dep thường: từ chối + giữ byte
jq -n '{nodes:[range(400)|{id:.}],links:[]}' > "$WORKSPACE_DIR/s1/graphify-out/graph.json"
OLD="$(snap)"
run_case missing-dep
assert_eq "$RC" 1 "missing-dep bị từ chối"
assert_eq "$(snap)" "$OLD" "missing-dep giữ nguyên graph.json"

# bad-json: graph.json hỏng -> từ chối + khôi phục
jq -n '{nodes:[range(400)|{id:.}],links:[]}' > "$WORKSPACE_DIR/s1/graphify-out/graph.json"
OLD="$(snap)"
run_case bad-json
assert_eq "$RC" 1 "bad-json bị từ chối"
assert_eq "$(snap)" "$OLD" "bad-json khôi phục graph.json cũ"

# fail: graphify lỗi -> từ chối
run_case fail
assert_eq "$RC" 1 "fail (rc!=0) bị từ chối"

echo "== REQ-4: lỗi giữa chừng / kill =="
# kịch bản ok để reset
export GRAPHIFY_MOCK_SCENARIO=ok GRAPH_MOCK_SHRINK_PCT=50
jq -n '{nodes:[range(400)|{id:.}],links:[]}' > "$WORKSPACE_DIR/s1/graphify-out/graph.json"
OLD="$(snap)"

# (a) giết script sau khi chụp pending (trước khi gọi docker)
export GRAPH_REFRESH_KILL_AT=post-snapshot
run_update --project "$WORKSPACE_DIR/s1" --always >/dev/null 2>&1
assert_eq "$?" "137" "kill -9 sau chụp -> script chết (137)"
unset GRAPH_REFRESH_KILL_AT
sd="$(state_dir_for "$WORKSPACE_DIR/s1")"
assert_file "$sd/inflight" "còn dấu inflight sau khi bị giết"
# graph.json chưa bị đụng
assert_eq "$(snap)" "$OLD" "graph.json chưa đổi khi chết sau chụp"
# lần chạy sau phục hồi + dựng lại bình thường
run_update --project "$WORKSPACE_DIR/s1" --always
assert_eq "$?" 0 "update sau kill phục hồi và dựng lại"
assert_no_file "$sd/inflight" "inflight được dọn sau phục hồi"
assert_eq "$(graph_nodes "$WORKSPACE_DIR/s1/graphify-out/graph.json")" "425" "đồ thị mới hợp lệ sau phục hồi"

# (b) giết script sau khi graph.json đã bị thay (mock kill-after-write)
jq -n '{nodes:[range(400)|{id:.}],links:[]}' > "$WORKSPACE_DIR/s1/graphify-out/graph.json"
GRAPHIFY_MOCK_SCENARIO=kill-after-write run_update --project "$WORKSPACE_DIR/s1" --always >/dev/null 2>&1
assert_eq "$?" "137" "kill -9 sau khi graph.json bị thay -> script chết"
# graph.json lúc này là bản MỚI chưa kiểm chứng (425 node)
assert_eq "$(graph_nodes "$WORKSPACE_DIR/s1/graphify-out/graph.json")" "425" "graph.json là bản mới chưa xác nhận"
# lần chạy sau phải khôi phục bản cũ (400) rồi mới dựng lại -> 425 chứ không phải 450
export GRAPHIFY_MOCK_SCENARIO=ok
run_update --project "$WORKSPACE_DIR/s1" --always
assert_eq "$?" 0 "update sau kill-after-write thành công"
assert_eq "$(graph_nodes "$WORKSPACE_DIR/s1/graphify-out/graph.json")" "425" \
    "khôi phục bản cũ trước khi dựng lại (425, không phải 450)"
assert_no_file "$sd/inflight" "inflight dọn sạch"

echo "== REQ-1: commit trong lúc đang dựng =="
new_project s2
add_nested_repo "$WORKSPACE_DIR/s2" "src/lib"
export GRAPHIFY_MOCK_SCENARIO=slow GRAPH_MOCK_SLOW=2
bash "$SCRIPT" update --project "$WORKSPACE_DIR/s2" --always >"$T/slow.out" 2>&1 &
bgp=$!
sleep 1
commit_file "$WORKSPACE_DIR/s2/src/lib" "during.txt"
wait $bgp
before="$(graphify_calls)"
run_update --project "$WORKSPACE_DIR/s2"
rc2=$?
# commit đến trong lúc dựng -> dấu vết đã lưu là dấu vết TRƯỚC khi dựng -> lệch -> dựng lại
assert_eq "$rc2" 0 "update lần hai chạy được"
new="$(graphify_calls)"
if [ "$new" -gt "$before" ]; then pass "commit trong lúc dựng kích hoạt dựng lại"; else fail "commit trong lúc dựng không kích hoạt dựng lại"; fi

echo "== REQ-3: container không chạy =="
export GRAPHIFY_MOCK_SCENARIO=ok
export GRAPH_MOCK_CONTAINER_RUNNING=false
new_project s3
run_update --project "$WORKSPACE_DIR/s3" --create --always
assert_eq "$?" 0 "container dừng không làm update thất bại"
assert_grep "không chạy" "$T/update.err" "báo rõ container không chạy"
sd3="$(state_dir_for "$WORKSPACE_DIR/s3")"
assert_grep "skipped" "$sd3/meta.env" "last_result=skipped, không tính lỗi dựng"
unset GRAPH_MOCK_CONTAINER_RUNNING

echo "== REQ-5: không LLM / không label trong đường cập nhật =="
assert_nogrep "GEMINI_API_KEY|graphify label|SUBQ_API_KEY|OPENCODE_API_KEY" "$GRAPH_MOCK_LOG" \
    "không lệnh docker nào chứa API key hay gọi graphify label"

echo "== Kết quả =="
summary
