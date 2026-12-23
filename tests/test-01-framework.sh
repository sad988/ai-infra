#!/usr/bin/env bash
# test-01-framework.sh — phần khung: tham số, cấu hình không cần .env,
# tìm dự án, lock-path, và docker giả báo lỗi khi thiếu/sai kịch bản.
set -uo pipefail
cd "$(dirname "$0")"
. ./lib.sh

echo "== Tham số và cấu hình =="
setup_env

assert_cmd_fail "update thiếu WORKSPACE_DIR thì báo lỗi" \
    env -u WORKSPACE_DIR bash "$SCRIPT" update
assert_cmd_fail "--accept-shrink không kèm --project bị từ chối" \
    run_update --accept-shrink
assert_cmd_fail "--project tới thư mục không tồn tại bị từ chối" \
    run_update --project "$T/khong-co"
assert_cmd_fail "--project ngoài WORKSPACE_DIR bị từ chối" \
    run_update --project /tmp
assert_cmd_ok "lock-path in ra đường dẫn khoá" \
    bash "$SCRIPT" lock-path
assert_eq "$(bash "$SCRIPT" lock-path)" "$XDG_STATE_HOME/graph-refresh/.graph-refresh.lock" \
    "lock-path trỏ đúng state root"

echo "== Tìm dự án =="
new_project alpha
new_project "beta/sub"
# dự án lồng trong dự án không được tính riêng
mkdir -p "$WORKSPACE_DIR/beta/sub/inner/graphify-out"
# repo lồng (git thường) không có graphify-out thì không phải dự án riêng
add_nested_repo "$WORKSPACE_DIR/beta/sub" "src/lib"
# thư mục không đọc được: find báo lỗi nhưng vẫn phải xử lý phần đọc được
mkdir -p "$WORKSPACE_DIR/beta/sub/secret/graphify-out"
chmod 000 "$WORKSPACE_DIR/beta/sub/secret"

run_update
rc=$?
assert_eq "$rc" 0 "update chạy được khi không có .env (chỉ biến môi trường + .env giả rỗng)"
# alpha và beta/sub đều được dựng (kịch bản ok); secret/ không đọc được nên bị bỏ qua.
assert_grep "alpha" "$T/update.out" "update nhận diện dự án alpha"
assert_grep "beta/sub" "$T/update.out" "update nhận diện dự án beta/sub"
assert_nogrep "inner" "$T/update.out" "dự án lồng trong dự án không bị tính riêng"
assert_grep "không đầy đủ|Permission denied" "$T/update.err" "thư mục chmod 000 được cảnh báo"
before="$(graphify_calls)"
assert_cmd_ok "graphify_calls > 0 sau update đầu" test "$before" -gt 0
# Chạy lại khi không đổi gì -> không gọi graphify thêm lần nào.
run_update
assert_eq "$(graphify_calls)" "$before" "không đổi gì thì không dựng lại"
chmod 755 "$WORKSPACE_DIR/beta/sub/secret"

echo "== Docker giả: kịch bản =="
export GRAPHIFY_MOCK_SCENARIO=khong-co-that
docker inspect --format x foo >"$T/insp.out" 2>&1
assert_eq "$?" 0 "docker inspect không cần kịch bản"
docker exec -w /workspace/alpha graphify-server graphify update . >"$T/exec.out" 2>&1
rc=$?
assert_eq "$rc" 1 "kịch bản sai -> docker giả exit 1"
assert_grep "GRAPHIFY_MOCK_SCENARIO" "$T/exec.out" "docker giả báo rõ kịch bản sai"
# kịch bản hợp lệ thì chạy được
export GRAPHIFY_MOCK_SCENARIO=ok
docker exec -w /workspace/alpha graphify-server graphify update . >/dev/null 2>&1
assert_eq "$?" 0 "kịch bản ok -> docker giả exit 0"
# thiếu hẳn GRAPHIFY_MOCK_SCENARIO cũng phải báo lỗi
( unset GRAPHIFY_MOCK_SCENARIO; docker exec -w /workspace/alpha graphify-server graphify update . ) >"$T/nosce.out" 2>&1
assert_eq "$?" 1 "thiếu GRAPHIFY_MOCK_SCENARIO -> docker giả exit 1"
# lệnh không phải graphify (vd chỉ lấy khoá) không cần kịch bản
( unset GRAPHIFY_MOCK_SCENARIO; docker exec graphify-server flock /tmp/.graphify-refresh.lock true ) >/dev/null 2>&1
assert_eq "$?" 0 "lệnh flock trong container không cần kịch bản"

echo "== Kết quả =="
summary
