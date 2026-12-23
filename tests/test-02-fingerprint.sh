#!/usr/bin/env bash
# test-02-fingerprint.sh — dấu vết và quyết định dựng (phần 2).
# Source graph-refresh.sh để gọi trực tiếp project_fingerprint / needs_build.
set -uo pipefail
cd "$(dirname "$0")"
. ./lib.sh

setup_env
export GRAPH_CONTAINER=graphify-server WORKSPACE_DIR
. "$SCRIPT"
set +e   # script bật set -e; test dùng assert nên tắt để fail không chết giữa chừng
load_config

echo "== Dấu vết: repo gốc, repo lồng, submodule =="
new_project proj
add_nested_repo "$WORKSPACE_DIR/proj" "src/lib"
add_submodule "$WORKSPACE_DIR/proj" "src/sub"
# repo chưa có commit -> unborn
mkdir -p "$WORKSPACE_DIR/proj/src/baby"
git_in_copy "$WORKSPACE_DIR/proj/src/baby" init -qb main . 2>/dev/null
# repo hỏng (.git là file trỏ gitdir không tồn tại) -> error
mkdir -p "$WORKSPACE_DIR/proj/src/broken"
printf 'gitdir: /nonexistent-gitdir-xyz\n' > "$WORKSPACE_DIR/proj/src/broken/.git"

fp1=$(mktemp); project_fingerprint "$WORKSPACE_DIR/proj" "$fp1"
assert_grep $'^\.\t[0-9a-f]{40}$' "$fp1" "repo gốc ghi SHA HEAD"
assert_grep $'^src/lib\t[0-9a-f]{40}$' "$fp1" "repo lồng src/lib ghi SHA HEAD"
assert_grep $'^src/sub\t[0-9a-f]{40}$' "$fp1" "submodule (.git file) ghi SHA HEAD"
assert_grep $'^src/baby\tunborn$' "$fp1" "repo chưa commit ghi unborn"
assert_grep $'^src/broken\terror$' "$fp1" "repo hỏng ghi error"
assert_grep $'^ignore\t' "$fp1" "dấu vết có hash .graphifyignore"
assert_grep $'^image\t' "$fp1" "dấu vết có ID image container"

echo "== Dấu vết đổi khi: commit repo con, đổi nhánh, sửa .graphifyignore =="
fp2=$(mktemp); project_fingerprint "$WORKSPACE_DIR/proj" "$fp2"
assert_eq "$(sha256sum < "$fp1" | cut -d' ' -f1)" "$(sha256sum < "$fp2" | cut -d' ' -f1)" \
    "không đổi gì thì dấu vết giống hệt"

commit_file "$WORKSPACE_DIR/proj/src/lib" "a.txt"
fp3=$(mktemp); project_fingerprint "$WORKSPACE_DIR/proj" "$fp3"
assert_cmd_fail "cmp fp1 fp3" cmp -s "$fp1" "$fp3"

# đổi nhánh ở repo lồng: tạo nhánh khác HEAD
git_in_copy "$WORKSPACE_DIR/proj/src/lib" checkout -qb feature 2>/dev/null
commit_file "$WORKSPACE_DIR/proj/src/lib" "b.txt"
fp4=$(mktemp); project_fingerprint "$WORKSPACE_DIR/proj" "$fp4"
assert_cmd_fail "cmp fp3 fp4 (đổi nhánh + commit)" cmp -s "$fp3" "$fp4"

# quay lại main -> dấu vết quay về fp3
git_in_copy "$WORKSPACE_DIR/proj/src/lib" checkout -q main 2>/dev/null
fp5=$(mktemp); project_fingerprint "$WORKSPACE_DIR/proj" "$fp5"
assert_cmd_ok "cmp fp3 fp5 (về lại HEAD cũ)" cmp -s "$fp3" "$fp5"

printf 'src/baby/\n' > "$WORKSPACE_DIR/proj/.graphifyignore"
fp6=$(mktemp); project_fingerprint "$WORKSPACE_DIR/proj" "$fp6"
assert_cmd_fail "cmp fp5 fp6 (thêm .graphifyignore)" cmp -s "$fp5" "$fp6"
assert_nogrep $'^src/baby\t' "$fp6" "repo bị .graphifyignore loại ra khỏi dấu vết"

echo "== .gitignore của dự án KHÔNG ảnh hưởng; .graphifyignore mới có =="
rm -f "$WORKSPACE_DIR/proj/.graphifyignore"
printf 'src/lib/\n' > "$WORKSPACE_DIR/proj/.gitignore"
fp7=$(mktemp); project_fingerprint "$WORKSPACE_DIR/proj" "$fp7"
assert_grep $'^src/lib\t' "$fp7" ".gitignore của dự án không loại repo khỏi dấu vết"
rm -f "$WORKSPACE_DIR/proj/.gitignore"

echo "== Dấu vết: .git hỏng không leo lên repo cha =="
# thư mục .git RỖNG bên trong repo cha hợp lệ: trước đây git leo lên lấy SHA
# của cha; giờ phải ghi 'error'.
mkdir -p "$WORKSPACE_DIR/proj/src/brokendir/.git"
fp8=$(mktemp); project_fingerprint "$WORKSPACE_DIR/proj" "$fp8"
assert_grep $'^src/brokendir\terror$' "$fp8" ".git rỗng trong repo cha -> error (không lấy SHA cha)"

echo "== Dấu vết: detached HEAD, unborn->commit đầu, thêm repo lồng sau =="
git_in_copy "$WORKSPACE_DIR/proj/src/lib" checkout -q --detach HEAD 2>/dev/null
fp9=$(mktemp); project_fingerprint "$WORKSPACE_DIR/proj" "$fp9"
assert_grep $'^src/lib\t[0-9a-f]{40}$' "$fp9" "detached HEAD vẫn ghi SHA"
git_in_copy "$WORKSPACE_DIR/proj/src/lib" checkout -q main 2>/dev/null
commit_file "$WORKSPACE_DIR/proj/src/baby" "first.txt"
fp10=$(mktemp); project_fingerprint "$WORKSPACE_DIR/proj" "$fp10"
assert_grep $'^src/baby\t[0-9a-f]{40}$' "$fp10" "commit đầu tiên của repo unborn -> SHA"
add_nested_repo "$WORKSPACE_DIR/proj" "late/repo"
fp11=$(mktemp); project_fingerprint "$WORKSPACE_DIR/proj" "$fp11"
assert_grep $'^late/repo\t[0-9a-f]{40}$' "$fp11" "repo lồng thêm sau vẫn vào dấu vết"
assert_cmd_fail "fp10 vs fp11 (thêm repo lồng -> dấu vết đổi)" cmp -s "$fp10" "$fp11"

echo "== Dấu vết: submodule tên module khác tên thư mục =="
sub_src2="$T/subsrc-named"; new_git_repo "$sub_src2"
git_in_copy "$WORKSPACE_DIR/proj" -c protocol.file.allow=always \
    submodule -q add --name custom-mod "$sub_src2" "deps/custom" 2>/dev/null \
    || git_in_copy "$WORKSPACE_DIR/proj" -c protocol.file.allow=always \
    submodule add --name custom-mod "$sub_src2" "deps/custom"
rm -rf "$sub_src2"
fp12=$(mktemp); project_fingerprint "$WORKSPACE_DIR/proj" "$fp12"
assert_grep $'^deps/custom\t[0-9a-f]{40}$' "$fp12" "submodule tên module khác thư mục vẫn ghi SHA"

echo "== .graphifyignore: repo gốc luôn được giữ; mẫu phủ định =="
printf '*\n!src/\n' > "$WORKSPACE_DIR/proj/.graphifyignore"
fp13=$(mktemp); project_fingerprint "$WORKSPACE_DIR/proj" "$fp13"
assert_grep $'^\.\t[0-9a-f]{40}$' "$fp13" "mẫu '*' không làm mất repo gốc"
# theo ngữ nghĩa gitignore, '*' vẫn loại nội dung src/ -> repo lồng bị loại
assert_nogrep $'^src/lib\t' "$fp13" "'*' + '!src/' vẫn loại repo lồng (đúng ngữ nghĩa git)"

# 'vendor/*' chỉ loại con TRỰC TIẾP (không loại chính vendor/) nên
# '!vendor/keep/' mới giải trừ được — git không re-include dưới thư mục cha
# đã bị exclude.
printf 'vendor/*\n!vendor/keep/\n' > "$WORKSPACE_DIR/proj/.graphifyignore"
add_nested_repo "$WORKSPACE_DIR/proj" "vendor/keep"
add_nested_repo "$WORKSPACE_DIR/proj" "vendor/other"
fp14=$(mktemp); project_fingerprint "$WORKSPACE_DIR/proj" "$fp14"
assert_grep $'^vendor/keep\t' "$fp14" "mẫu phủ định '!vendor/keep/' giữ repo được giải trừ"
assert_nogrep $'^vendor/other\t' "$fp14" "'vendor/*' loại repo còn lại"

echo "== .graphifyignore: đường dẫn có dấu (UTF-8) =="
printf 'src/tài-liệu/\n' > "$WORKSPACE_DIR/proj/.graphifyignore"
add_nested_repo "$WORKSPACE_DIR/proj" "src/tài-liệu"
fp15=$(mktemp); project_fingerprint "$WORKSPACE_DIR/proj" "$fp15"
assert_nogrep $'^src/tài-liệu\t' "$fp15" "repo trong thư mục tên có dấu bị loại đúng"
rm -f "$WORKSPACE_DIR/proj/.graphifyignore"

echo "== image container: docker inspect lỗi -> token cố định + cảnh báo =="
export GRAPH_MOCK_INSPECT_FAIL=1
fp16=$(mktemp); project_fingerprint "$WORKSPACE_DIR/proj" "$fp16" 2>"$T/imgwarn.err"
assert_grep $'^image\tunreachable$' "$fp16" "docker lỗi -> image=unreachable (ổn định)"
assert_grep "Không truy vấn được image" "$T/imgwarn.err" "cảnh báo rõ container không truy vấn được"
unset GRAPH_MOCK_INSPECT_FAIL

echo "== needs_build =="
sd="$T/state-proj"; mkdir -p "$sd"
cur=$(mktemp)

# 1) chưa có fingerprint đã lưu -> cần dựng
printf 'x\n' > "$cur"
needs_build "$sd" "$cur" 0 2>/dev/null; assert_eq "$?" 0 "chưa từng dựng -> cần dựng"

# 2) lưu fingerprint trùng + mới -> không cần
cp "$cur" "$sd/fingerprint.txt"
meta_set "$sd/meta.env" last_success "$(date +%s)"
needs_build "$sd" "$cur" 0 2>/dev/null; assert_eq "$?" 1 "dấu vết giống + còn mới -> bỏ qua"

# 3) dấu vết đổi -> cần dựng
printf 'y\n' > "$cur"
needs_build "$sd" "$cur" 0 2>/dev/null; assert_eq "$?" 0 "dấu vết đổi -> cần dựng"

# 4) --always luôn cần
printf 'x\n' > "$cur"
needs_build "$sd" "$cur" 1 2>/dev/null; assert_eq "$?" 0 "--always -> cần dựng"

# 5) dấu vết giống -> bỏ qua kể cả khi last_success đã rất cũ
#    (GRAPH_STALE_HOURS chỉ còn là ngưỡng báo trong status, không kích rebuild)
cp "$cur" "$sd/fingerprint.txt"
meta_set "$sd/meta.env" last_success "$(( $(date +%s) - (GRAPH_STALE_HOURS + 1) * 3600 ))"
needs_build "$sd" "$cur" 0 2>/dev/null; assert_eq "$?" 1 "dấu vết giống -> bỏ qua (stale chỉ báo ở status)"
meta_set "$sd/meta.env" last_success "$(date +%s)"

# 6) lần trước lỗi gần đây + cùng dấu vết attempt -> KHÔNG thử lại
meta_set "$sd/meta.env" last_result error
meta_set "$sd/meta.env" last_attempt "$(date +%s)"
cp "$cur" "$sd/fingerprint.attempt"
needs_build "$sd" "$cur" 0 2>/dev/null; assert_eq "$?" 1 "dấu vết đã lỗi < RETRY_HOURS -> chờ"

# 7) dấu vết đổi so với lần lỗi -> được thử lại ngay
printf 'z\n' > "$cur"
needs_build "$sd" "$cur" 0 2>/dev/null; assert_eq "$?" 0 "dấu vết đổi sau lỗi -> thử lại ngay"

# 8) --always vượt cả throttle
printf 'x\n' > "$cur"
needs_build "$sd" "$cur" 1 2>/dev/null; assert_eq "$?" 0 "--always vượt throttle lỗi"

echo "== Cấu hình: môi trường > .env giả > mặc định =="
# .env giả (GRAPH_REFRESH_ENV_FILE đã trỏ vào $T/fake.env từ setup_env)
printf 'GRAPH_SHRINK_MAX_PCT=42\nGRAPH_MAX_WORKERS=9\n' > "$GRAPH_REFRESH_ENV_FILE"
unset GRAPH_SHRINK_MAX_PCT GRAPH_MAX_WORKERS 2>/dev/null || true
load_config
assert_eq "$GRAPH_SHRINK_MAX_PCT" "42" ".env giả được đọc khi không có biến môi trường"
assert_eq "$GRAPH_MAX_WORKERS" "9" "khoá thứ hai trong .env giả"
# cfg_get đọc biến môi trường TRƯỚC .env:
export GRAPH_SHRINK_MAX_PCT=77
assert_eq "$(cfg_get GRAPH_SHRINK_MAX_PCT)" "77" "biến môi trường thắng .env"
load_config
assert_eq "$GRAPH_SHRINK_MAX_PCT" "77" "load_config cũng ưu tiên biến môi trường"
unset GRAPH_SHRINK_MAX_PCT
# mặc định khi cả hai đều trống
: > "$GRAPH_REFRESH_ENV_FILE"
load_config
assert_eq "$GRAPH_SHRINK_MAX_PCT" "10" "mặc định GRAPH_SHRINK_MAX_PCT=10"
assert_eq "$GRAPH_BUILD_TIMEOUT" "1800" "mặc định GRAPH_BUILD_TIMEOUT=1800"

echo "== Validate cấu hình số =="
export GRAPH_SHRINK_MAX_PCT=abc
assert_cmd_fail "GRAPH_SHRINK_MAX_PCT không phải số -> update báo lỗi" run_update --always
export GRAPH_SHRINK_MAX_PCT=10
export GRAPH_RETRY_HOURS=24h
assert_cmd_fail "GRAPH_RETRY_HOURS='24h' -> update báo lỗi" run_update --always
unset GRAPH_RETRY_HOURS

echo "== Kết quả =="
summary
