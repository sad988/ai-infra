#!/usr/bin/env bash
# test-07-change-detection.sh — mức update: mỗi thay đổi dấu vết kích hoạt
# ĐÚNG MỘT lần dựng; repo hỏng không chặn dự án khác.
set -uo pipefail
cd "$(dirname "$0")"
. ./lib.sh

setup_env
export GRAPH_CONTAINER=graphify-server WORKSPACE_DIR GRAPHIFY_MOCK_SCENARIO=ok
. "$SCRIPT"
set +e
load_config

echo "== commit trong repo lồng -> đúng 1 lần dựng =="
new_project c1
add_nested_repo "$NEW_PROJECT_DIR" src/lib
run_update --project "$NEW_PROJECT_DIR" --create >/dev/null 2>&1
c0="$(graphify_calls)"
commit_file "$NEW_PROJECT_DIR/src/lib" code.py
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
assert_eq "$(( $(graphify_calls) - c0 ))" "1" "commit repo lồng -> đúng 1 lần graphify update"

echo "== đổi sang nhánh có HEAD khác -> đúng 1 lần dựng =="
c0="$(graphify_calls)"
git_in_copy "$NEW_PROJECT_DIR" checkout -qb feature
commit_file "$NEW_PROJECT_DIR" feat.txt
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
assert_eq "$(( $(graphify_calls) - c0 ))" "1" "checkout nhánh + commit -> đúng 1 lần dựng"

echo "== thêm repo lồng mới -> đúng 1 lần dựng =="
c0="$(graphify_calls)"
add_nested_repo "$NEW_PROJECT_DIR" src/newlib
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
assert_eq "$(( $(graphify_calls) - c0 ))" "1" "thêm repo lồng -> đúng 1 lần dựng"

echo "== sửa .graphifyignore -> đúng 1 lần dựng =="
c0="$(graphify_calls)"
printf 'src/newlib/\n' > "$NEW_PROJECT_DIR/.graphifyignore"
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
assert_eq "$(( $(graphify_calls) - c0 ))" "1" ".graphifyignore đổi -> đúng 1 lần dựng"

echo "== commit trong submodule khi gitlink chưa commit -> vẫn dựng =="
c0="$(graphify_calls)"
add_submodule "$NEW_PROJECT_DIR" vendor/sub
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
assert_eq "$(( $(graphify_calls) - c0 ))" "1" "thêm submodule -> đúng 1 lần dựng"
c0="$(graphify_calls)"
commit_file "$NEW_PROJECT_DIR/vendor/sub" inner.py   # gitlink phía root CHƯA commit
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
assert_eq "$(( $(graphify_calls) - c0 ))" "1" \
    "commit trong submodule (gitlink chưa commit) -> vẫn phát hiện và dựng"

echo "== repo hỏng không chặn dự án khác =="
new_project c2
# repo lồng hỏng trong c1: .git là file trỏ gitdir không tồn tại -> HEAD 'error'
mkdir -p "$WORKSPACE_DIR/c1/broken"
printf 'gitdir: %s\n' "$T/no-such-gitdir" > "$WORKSPACE_DIR/c1/broken/.git"
: > "$GRAPH_MOCK_LOG"
run_update
rc=$?
assert_eq "$rc" "0" "update toàn cục vẫn thành công dù có repo hỏng"
assert_eq "$(graph_nodes "$WORKSPACE_DIR/c2/graphify-out/graph.json")" "425" \
    "dự án lành vẫn được dựng"
assert_grep "broken" "$T/update.err" "cảnh báo tên repo hỏng 'broken'"

summary
