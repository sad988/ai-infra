#!/usr/bin/env bash
# test-09-restore.sh — lệnh restore: khôi phục cả bộ graphify-out từ prev,
# prev kèm dấu vết, ghim dấu vết hiện tại, kiểm tra prev hợp lệ, --wait.
set -uo pipefail
cd "$(dirname "$0")"
. ./lib.sh

setup_env

run_restore() { bash "$SCRIPT" restore "$@" >"$T/restore.out" 2>"$T/restore.err"; }

echo "== restore trả lại cả bộ graphify-out (graph/manifest/sidecar) =="
new_project r1
NEW_PROJECT_DIR="$WORKSPACE_DIR/r1"
run_update --project "$NEW_PROJECT_DIR" --create >/dev/null 2>&1
assert_eq "$?" 0 "dựng lần đầu"
SD="$(state_dir_for "$NEW_PROJECT_DIR")"
# fingerprint sau lần dựng đầu = dấu vết của bản prev sẽ tạo ở lần dựng sau
FP_AFTER_FIRST="$(cat "$SD/fingerprint.txt")"
# commit -> dựng lần hai: prev = graphify-out của lần một
commit_file "$NEW_PROJECT_DIR" change.txt
run_update --project "$NEW_PROJECT_DIR" --always >/dev/null 2>&1
assert_eq "$?" 0 "dựng lần hai"
assert_file "$SD/prev/graphify-out/graph.json" "prev có graph.json"
assert_file "$SD/prev/graphify-out/manifest.json" "prev có manifest.json"
assert_file "$SD/prev/graphify-out/.graphify_build_state.json" "prev có sidecar"
assert_eq "$(cat "$SD/prev/fingerprint.txt" 2>/dev/null)" "$FP_AFTER_FIRST" \
    "prev kèm dấu vết của lần dựng trước"
# phá cả bộ file đang sống rồi restore
jq -n '{nodes:[{id:999}],links:[]}' > "$NEW_PROJECT_DIR/graphify-out/graph.json"
printf 'broken' > "$NEW_PROJECT_DIR/graphify-out/manifest.json"
printf 'broken' > "$NEW_PROJECT_DIR/graphify-out/.graphify_build_state.json"
SUM_G="$(sha256sum "$SD/prev/graphify-out/graph.json" | cut -d' ' -f1)"
SUM_M="$(sha256sum "$SD/prev/graphify-out/manifest.json" | cut -d' ' -f1)"
SUM_B="$(sha256sum "$SD/prev/graphify-out/.graphify_build_state.json" | cut -d' ' -f1)"
run_restore --project "$NEW_PROJECT_DIR"
assert_eq "$?" 0 "restore thành công"
assert_eq "$(sha256sum "$NEW_PROJECT_DIR/graphify-out/graph.json" | cut -d' ' -f1)" "$SUM_G" "graph.json về bản prev"
assert_eq "$(sha256sum "$NEW_PROJECT_DIR/graphify-out/manifest.json" | cut -d' ' -f1)" "$SUM_M" "manifest.json về bản prev"
assert_eq "$(sha256sum "$NEW_PROJECT_DIR/graphify-out/.graphify_build_state.json" | cut -d' ' -f1)" "$SUM_B" "sidecar về bản prev"
assert_grep "last_result=restored" "$SD/meta.env" "meta last_result=restored"

echo "== ghim dấu vết: update cùng dấu vết không dựng, --always thì dựng =="
CALLS_BEFORE="$(graphify_calls)"
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
assert_eq "$?" 0 "update sau restore thành công"
assert_eq "$(graphify_calls)" "$CALLS_BEFORE" "update cùng dấu vết KHÔNG dựng lại (prev được ghim)"
run_update --project "$NEW_PROJECT_DIR" --always >/dev/null 2>&1
assert_eq "$?" 0 "update --always thành công"
assert_eq "$(( $(graphify_calls) - CALLS_BEFORE ))" "1" "--always ép dựng đúng 1 lần"

echo "== prev hỏng/không hợp lệ -> báo lỗi, không đụng graphify-out =="
jq -n '{nodes:[{id:1}],links:[]}' > "$NEW_PROJECT_DIR/graphify-out/graph.json"
GOOD_SUM="$(sha256sum "$NEW_PROJECT_DIR/graphify-out/graph.json" | cut -d' ' -f1)"
printf 'not json{{{' > "$SD/prev/graphify-out/graph.json"
run_restore --project "$NEW_PROJECT_DIR"
assert_ne "$?" 0 "prev graph.json hỏng -> restore thất bại"
assert_eq "$(sha256sum "$NEW_PROJECT_DIR/graphify-out/graph.json" | cut -d' ' -f1)" "$GOOD_SUM" \
    "graphify-out sống giữ nguyên khi prev không hợp lệ"
# prev là JSON object rỗng '{}' — không có mảng .nodes -> KHÔNG hợp lệ
printf '{}\n' > "$SD/prev/graphify-out/graph.json"
run_restore --project "$NEW_PROJECT_DIR"
assert_ne "$?" 0 "prev graph.json='{}' -> restore thất bại"
assert_eq "$(sha256sum "$NEW_PROJECT_DIR/graphify-out/graph.json" | cut -d' ' -f1)" "$GOOD_SUM" \
    "vẫn giữ nguyên khi prev='{}'"
# prev thiếu hẳn graph.json
rm -f "$SD/prev/graphify-out/graph.json"
run_restore --project "$NEW_PROJECT_DIR"
assert_ne "$?" 0 "prev thiếu graph.json -> restore thất bại"
assert_eq "$(sha256sum "$NEW_PROJECT_DIR/graphify-out/graph.json" | cut -d' ' -f1)" "$GOOD_SUM" \
    "vẫn giữ nguyên"
# không có prev nào
new_project r2
NEW_PROJECT_DIR="$WORKSPACE_DIR/r2"
run_update --project "$NEW_PROJECT_DIR" --create >/dev/null 2>&1
SD2="$(state_dir_for "$NEW_PROJECT_DIR")"
rm -rf "$SD2/prev"
run_restore --project "$NEW_PROJECT_DIR"
assert_ne "$?" 0 "không có prev -> restore thất bại"

echo "== --wait: chờ khoá host khi tiến trình khác giữ =="
new_project r3
NEW_PROJECT_DIR="$WORKSPACE_DIR/r3"
run_update --project "$NEW_PROJECT_DIR" --create >/dev/null 2>&1
SD3="$(state_dir_for "$NEW_PROJECT_DIR")"
commit_file "$NEW_PROJECT_DIR" c.txt
run_update --project "$NEW_PROJECT_DIR" --always >/dev/null 2>&1
jq -n '{nodes:[{id:1}],links:[]}' > "$NEW_PROJECT_DIR/graphify-out/graph.json"
LOCK="$XDG_STATE_HOME/graph-refresh/.graph-refresh.lock"
mkdir -p "$(dirname "$LOCK")"
# Giữ khoá host ~2s trong tiến trình nền.
( exec {fd}>"$LOCK"; flock "$fd"; sleep 2 ) &
LOCKPID=$!
sleep 0.4
run_restore --project "$NEW_PROJECT_DIR"
assert_ne "$?" 0 "restore không --wait thất bại khi khoá đang giữ"
run_restore --project "$NEW_PROJECT_DIR" --wait
assert_eq "$?" 0 "restore --wait chờ khoá rồi khôi phục"
wait "$LOCKPID" 2>/dev/null || true
assert_eq "$(graph_nodes "$NEW_PROJECT_DIR/graphify-out/graph.json")" "425" \
    "graph.json về bản prev (425 node) sau khi chờ khoá"

echo "== container dừng vẫn restore được =="
GRAPH_MOCK_CONTAINER_RUNNING=false run_restore --project "$NEW_PROJECT_DIR"
assert_eq "$?" 0 "restore thành công khi container dừng"
unset GRAPH_MOCK_CONTAINER_RUNNING 2>/dev/null || true

echo "== code đổi SAU lần dựng cuối rồi restore: pin + status báo lệch =="
# Dựng ở B (lần 2), commit C (chưa dựng), rồi restore -> đồ thị là của A.
# fingerprint.txt phải về dấu vết A; pin = dấu vết C -> update không dựng
# lại (code chưa đổi kể từ restore); status báo lệch theo dấu vết A.
new_project r4
NEW_PROJECT_DIR="$WORKSPACE_DIR/r4"
run_update --project "$NEW_PROJECT_DIR" --create >/dev/null 2>&1
SD4="$(state_dir_for "$NEW_PROJECT_DIR")"
commit_file "$NEW_PROJECT_DIR" b.txt
run_update --project "$NEW_PROJECT_DIR" --always >/dev/null 2>&1
assert_eq "$(graph_nodes "$NEW_PROJECT_DIR/graphify-out/graph.json")" "450" "dựng lần hai (450)"
commit_file "$NEW_PROJECT_DIR" c.txt   # code đổi, CHƯA dựng
run_restore --project "$NEW_PROJECT_DIR"
assert_eq "$?" 0 "restore khi code đã đổi sau lần dựng cuối"
assert_eq "$(graph_nodes "$NEW_PROJECT_DIR/graphify-out/graph.json")" "425" \
    "graph về bản prev (425)"
assert_file "$SD4/fingerprint.pinned" "có dấu ghim fingerprint.pinned"
assert_eq "$(cat "$SD4/fingerprint.txt")" "$(cat "$SD4/prev/fingerprint.txt")" \
    "fingerprint.txt về dấu vết của prev (A), không phải lần dựng cuối (B)"
CALLS_BEFORE="$(graphify_calls)"
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
assert_eq "$?" 0 "update sau restore-code-đổi thành công"
assert_eq "$(graphify_calls)" "$CALLS_BEFORE" \
    "update KHÔNG dựng lại: code chưa đổi kể từ restore (pin)"
bash "$SCRIPT" status --project "$NEW_PROJECT_DIR" >"$T/status.out" 2>"$T/status.err"
assert_grep "lệch:" "$T/status.out" "status báo repo lệch theo dấu vết prev"
assert_grep "đã khôi phục bản prev" "$T/status.out" "status ghi nhận bản prev"
# code đổi TIẾP -> pin không còn khớp -> update dựng lại và xoá pin
commit_file "$NEW_PROJECT_DIR" d.txt
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
assert_eq "$?" 0 "update sau khi code đổi tiếp"
assert_eq "$(( $(graphify_calls) - CALLS_BEFORE ))" "1" "code đổi -> dựng lại đúng 1 lần"
assert_no_file "$SD4/fingerprint.pinned" "pin được xoá sau dựng thành công"

echo "== prev biến mất trong lúc --wait chờ khoá -> thất bại, không đụng gì =="
new_project r5
NEW_PROJECT_DIR="$WORKSPACE_DIR/r5"
run_update --project "$NEW_PROJECT_DIR" --create >/dev/null 2>&1
SD5="$(state_dir_for "$NEW_PROJECT_DIR")"
commit_file "$NEW_PROJECT_DIR" c.txt
run_update --project "$NEW_PROJECT_DIR" --always >/dev/null 2>&1
jq -n '{nodes:[{id:1}],links:[]}' > "$NEW_PROJECT_DIR/graphify-out/graph.json"
LIVE_SUM="$(sha256sum "$NEW_PROJECT_DIR/graphify-out/graph.json" | cut -d' ' -f1)"
LOCK="$XDG_STATE_HOME/graph-refresh/.graph-refresh.lock"
mkdir -p "$(dirname "$LOCK")"
( exec {fd}>"$LOCK"; flock "$fd"; sleep 2 ) &
sleep 0.4
bash "$SCRIPT" restore --project "$NEW_PROJECT_DIR" --wait \
    >"$T/r5.out" 2>"$T/r5.err" &
RPID=$!
sleep 0.8                      # restore đang chặn ở flock host
rm -rf "$SD5/prev"             # prev bị xoá NGAY TRONG LÚC CHỜ
wait "$RPID"; rc=$?
assert_ne "$rc" "0" "prev biến mất sau khi lấy khoá -> restore thất bại"
assert_eq "$(sha256sum "$NEW_PROJECT_DIR/graphify-out/graph.json" | cut -d' ' -f1)" "$LIVE_SUM" \
    "graphify-out sống không bị đụng khi prev mất"

echo "== khoá container đang giữ: restore chờ rồi thành công / hết giờ thì lỗi =="
new_project r6
NEW_PROJECT_DIR="$WORKSPACE_DIR/r6"
run_update --project "$NEW_PROJECT_DIR" --create >/dev/null 2>&1
SD6="$(state_dir_for "$NEW_PROJECT_DIR")"
commit_file "$NEW_PROJECT_DIR" c.txt
run_update --project "$NEW_PROJECT_DIR" --always >/dev/null 2>&1
jq -n '{nodes:[{id:1}],links:[]}' > "$NEW_PROJECT_DIR/graphify-out/graph.json"
# tiến trình ảo giữ khoá container ~1.5s rồi nhả
: > "$GRAPH_MOCK_STATE_DIR/flock-held"
( sleep 1.5; rm -f "$GRAPH_MOCK_STATE_DIR/flock-held" ) &
export GRAPH_CONTAINER_LOCK_WAIT=10
run_restore --project "$NEW_PROJECT_DIR"
assert_eq "$?" 0 "restore chờ khoá container được nhả rồi khôi phục"
assert_eq "$(graph_nodes "$NEW_PROJECT_DIR/graphify-out/graph.json")" "425" \
    "graph.json về bản prev sau khi khoá container nhả"
# khoá container giữ mãi + thời hạn ngắn -> báo lỗi, không đụng gì
jq -n '{nodes:[{id:2}],links:[]}' > "$NEW_PROJECT_DIR/graphify-out/graph.json"
LIVE_SUM="$(sha256sum "$NEW_PROJECT_DIR/graphify-out/graph.json" | cut -d' ' -f1)"
: > "$GRAPH_MOCK_STATE_DIR/flock-held"
GRAPH_CONTAINER_LOCK_WAIT=2 run_restore --project "$NEW_PROJECT_DIR"
assert_ne "$?" "0" "khoá container giữ quá hạn -> restore thất bại"
assert_eq "$(sha256sum "$NEW_PROJECT_DIR/graphify-out/graph.json" | cut -d' ' -f1)" "$LIVE_SUM" \
    "graphify-out sống giữ nguyên khi khoá container bận"
rm -f "$GRAPH_MOCK_STATE_DIR/flock-held"
unset GRAPH_CONTAINER_LOCK_WAIT

summary
