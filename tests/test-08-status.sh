#!/usr/bin/env bash
# test-08-status.sh — lệnh status (REQ-6): chỉ đọc, lệch repo kèm số commit,
# mốc lệch từ reflog, mã thoát 0/1/2, cảnh báo scan_root và timer.
set -uo pipefail
cd "$(dirname "$0")"
. ./lib.sh

setup_env
export GRAPH_MOCK_SYSTEMCTL_LOG="$T/systemctl.log"

run_status() { bash "$SCRIPT" status "$@" >"$T/status.out" 2>"$T/status.err"; }

echo "== dựng đồ thị lần đầu rồi status =="
new_project p1
NEW_PROJECT_DIR="$WORKSPACE_DIR/p1"
add_nested_repo "$NEW_PROJECT_DIR" src/core
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
assert_eq "$?" 0 "update lần đầu thành công"

# status không được gọi docker (không cần container) và không đổi file nào
# trong dự án (kể cả .git/index).
snap() { find "$NEW_PROJECT_DIR" -printf '%P|%T@|%s\n' | LC_ALL=C sort; }
SNAP_BEFORE="$(snap)"; IDX_BEFORE="$(sha256sum "$NEW_PROJECT_DIR/.git/index" 2>/dev/null | cut -d' ' -f1)"
DOCKER_CALLS_BEFORE="$(docker_calls)"
run_status
rc=$?
SNAP_AFTER="$(snap)"; IDX_AFTER="$(sha256sum "$NEW_PROJECT_DIR/.git/index" 2>/dev/null | cut -d' ' -f1)"
assert_eq "$rc" 0 "status exit 0 khi mọi thứ trong ngưỡng"
assert_eq "$SNAP_BEFORE" "$SNAP_AFTER" "status không đổi file/thư mục nào trong dự án"
assert_eq "$IDX_BEFORE" "$IDX_AFTER" ".git/index không đổi"
assert_eq "$(docker_calls)" "$DOCKER_CALLS_BEFORE" "status không gọi docker"
assert_grep "dựng thành công lần cuối" "$T/status.out" "status in lần dựng cuối"
assert_nogrep "lệch:" "$T/status.out" "chưa lệch thì không in repo lệch"
assert_nogrep "đồ thị cũ" "$T/status.out" "không báo đồ thị cũ"

# hook trong repo test không được kích hoạt bởi status
HOOKLOG="$T/hook-fired.log"
for h in post-commit post-checkout post-rewrite reference-transaction pre-auto-gc; do
    printf '#!/bin/sh\necho %s >> "%s"\n' "$h" "$HOOKLOG" \
        > "$NEW_PROJECT_DIR/.git/hooks/$h"
    chmod +x "$NEW_PROJECT_DIR/.git/hooks/$h"
done
run_status --project "$NEW_PROJECT_DIR"
assert_no_file "$HOOKLOG" "status không kích hoạt hook nào trong repo"

echo "== container dừng vẫn status bình thường =="
GRAPH_MOCK_CONTAINER_RUNNING=false run_status --project "$NEW_PROJECT_DIR"
rc=$?
assert_eq "$rc" 0 "container dừng không ảnh hưởng status"
GRAPH_MOCK_CONTAINER_RUNNING=true run_status --project "$NEW_PROJECT_DIR" >/dev/null 2>&1

echo "== lệch repo con: hiện repo, nhánh, +/− commit; exit vẫn 0 =="
commit_file "$NEW_PROJECT_DIR/src/core" code.py
run_status --project "$NEW_PROJECT_DIR"
rc=$?
assert_eq "$rc" 0 "lệch mới (trong ngưỡng giờ) vẫn exit 0"
assert_grep "lệch: src/core" "$T/status.out" "liệt kê repo lệch src/core"
assert_grep "main" "$T/status.out" "hiện nhánh main"
assert_grep "\+1/-0 commit" "$T/status.out" "đếm +1/-0 commit"
assert_nogrep "đồ thị cũ" "$T/status.out" "lệch mới chưa báo đồ thị cũ"

echo "== lệch quá ngưỡng (reflog cũ), timer chưa chạy -> vẫn báo, exit 1 =="
# Dựng lần cuối 3 ngày trước; commit lệch có committer-date 2 ngày trước
# (reflog ghi theo committer date) -> lệch đã 2 ngày > ngưỡng 24h.
OLD_TS=$(( $(date +%s) - 172800 ))
BUILD_TS=$(( $(date +%s) - 259200 ))
GIT_COMMITTER_DATE="@$OLD_TS +0000" commit_file "$NEW_PROJECT_DIR/src/core" old.py
SD="$(state_dir_for "$NEW_PROJECT_DIR")"
sed -i -E "s/^last_success=.*/last_success=$BUILD_TS/; s/^fp_captured=.*/fp_captured=$BUILD_TS/" "$SD/meta.env"
run_status --project "$NEW_PROJECT_DIR"
rc=$?
assert_eq "$rc" 1 "đồ thị cũ quá ngưỡng -> exit 1"
assert_grep "đồ thị cũ" "$T/status.out" "báo đồ thị cũ"
assert_grep "bắt đầu lệch" "$T/status.out" "ghi mốc bắt đầu lệch"
# meta không có drift_since (update chưa chạy sau khi lệch) -> chứng tỏ mốc
# lệch đến từ reflog, không phải trạng thái do update ghi.
assert_nogrep "^drift_since=[1-9]" "$SD/meta.env" "drift_since meta trống (chưa update sau lệch)"

echo "== im lâu ngày rồi vừa commit -> chưa bị báo =="
# Dự án riêng: già hoá toàn bộ mốc trong meta, chỉ có lệch MỚI (reflog hiện tại)
# -> status phải tính từ reflog chứ không phải last_success/fp_captured.
new_project p_idle
NEW_PROJECT_DIR="$WORKSPACE_DIR/p_idle"
add_nested_repo "$NEW_PROJECT_DIR" src/core
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
SD_IDLE="$(state_dir_for "$NEW_PROJECT_DIR")"
sed -i -E 's/^last_success=.*/last_success=1000000/; s/^fp_captured=.*/fp_captured=1000000/' "$SD_IDLE/meta.env"
commit_file "$NEW_PROJECT_DIR/src/core" fresh.py
run_status --project "$NEW_PROJECT_DIR"
rc=$?
assert_eq "$rc" 0 "dự án im lâu nhưng mới lệch -> exit 0"
assert_nogrep "đồ thị cũ" "$T/status.out" "không báo đồ thị cũ cho lệch mới"

echo "== không có reflog -> tính từ lần dựng thành công cuối =="
# Dùng p_idle: fp_captured/last_success già (2 ngày), drift có sẵn, xoá reflog
# của repo con -> onset rỗng -> fallback về mốc tham chiếu.
META="$SD_IDLE/meta.env"
OLD_EPOCH=$(( $(date +%s) - 172800 ))
sed -i -E "s/^last_success=.*/last_success=$OLD_EPOCH/; s/^fp_captured=.*/fp_captured=$OLD_EPOCH/" "$META"
NEW_PROJECT_DIR="$WORKSPACE_DIR/p_idle"
rm -rf "$NEW_PROJECT_DIR/src/core/.git/logs"
run_status --project "$NEW_PROJECT_DIR"
rc=$?
assert_eq "$rc" 1 "không reflog + mốc cũ -> exit 1"
assert_grep "đồ thị cũ" "$T/status.out" "fallback về mốc chụp/last_success"

echo "== detached HEAD và repo chưa có commit =="
new_project p2
NEW_PROJECT_DIR="$WORKSPACE_DIR/p2"
add_nested_repo "$NEW_PROJECT_DIR" vendor/lib
add_nested_repo "$NEW_PROJECT_DIR" src/gone
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
# vendor/lib: commit rồi checkout detached -> lệch với nhánh (detached)
DETACHED_SHA="$(git_in_copy "$NEW_PROJECT_DIR/vendor/lib" rev-parse HEAD)"
git_in_copy "$NEW_PROJECT_DIR/vendor/lib" checkout -q "$DETACHED_SHA"
commit_file "$NEW_PROJECT_DIR/vendor/lib" det.txt
# src/gone: HEAD chuyển sang nhánh unborn -> 'chưa có commit'
git_in_copy "$NEW_PROJECT_DIR/src/gone" symbolic-ref HEAD refs/heads/no-such-branch
run_status --project "$NEW_PROJECT_DIR"
assert_grep "(detached)" "$T/status.out" "HEAD rời hiện (detached)"
assert_grep "hiện chưa có commit" "$T/status.out" "repo unborn hiện 'chưa có commit'"
assert_grep "vendor/lib" "$T/status.out" "liệt kê repo vendor/lib"

echo "== repo mới thêm chưa có commit =="
new_project p3
NEW_PROJECT_DIR="$WORKSPACE_DIR/p3"
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
mkdir -p "$NEW_PROJECT_DIR/tools/newrepo"
git_in_copy "$NEW_PROJECT_DIR/tools/newrepo" init -q -b main
run_status --project "$NEW_PROJECT_DIR"
assert_grep "repo mới thêm \(chưa có commit\)" "$T/status.out" "repo unborn mới hiện nhãn rõ"

echo "== SHA mốc không còn -> 'không đếm được' =="
SD3="$(state_dir_for "$NEW_PROJECT_DIR")"
ROOT_SHA="$(awk -F '\t' '$1=="."{print $2}' "$SD3/fingerprint.txt")"
awk -F '\t' -v OFS='\t' 'BEGIN{z="0000000000000000000000000000000000000000"} $1=="."{$2=z} {print}' \
    "$SD3/fingerprint.txt" > "$SD3/fp.tmp" && mv "$SD3/fp.tmp" "$SD3/fingerprint.txt"
run_status --project "$NEW_PROJECT_DIR"
assert_grep "không đếm được" "$T/status.out" "SHA mốc mất -> không đếm được"

echo "== mã thoát: sai tham số/cấu hình -> 2 =="
bash "$SCRIPT" status --bogus >/dev/null 2>&1
assert_eq "$?" 2 "status --bogus -> exit 2"
: > "$T/empty.env"
( GRAPH_REFRESH_ENV_FILE="$T/empty.env" env -u WORKSPACE_DIR bash "$SCRIPT" status >/dev/null 2>&1 ); rc=$?
assert_eq "$rc" 2 "thiếu WORKSPACE_DIR -> exit 2"

echo "== dự án chưa từng dựng -> exit 1 =="
new_project p4
NEW_PROJECT_DIR="$WORKSPACE_DIR/p4"
run_status --project "$NEW_PROJECT_DIR"
rc=$?
assert_eq "$rc" 1 "chưa có mốc dựng -> exit 1"
assert_grep "chưa từng dựng" "$T/status.out" "báo chưa từng dựng"

echo "== lỗi gần nhất -> exit 1 =="
new_project p5
NEW_PROJECT_DIR="$WORKSPACE_DIR/p5"
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
SD5="$(state_dir_for "$NEW_PROJECT_DIR")"
printf 'last_result=error\nlast_error=graphify thoát mã 1\nlast_attempt=%s\n' "$(date +%s)" >> "$SD5/meta.env"
run_status --project "$NEW_PROJECT_DIR"
rc=$?
assert_eq "$rc" 1 "last_result=error -> exit 1"
assert_grep "lỗi gần nhất" "$T/status.out" "in lỗi gần nhất"

echo "== last_result=skipped/busy vẫn in last_error =="
new_project p6
NEW_PROJECT_DIR="$WORKSPACE_DIR/p6"
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
SD6="$(state_dir_for "$NEW_PROJECT_DIR")"
printf 'last_result=skipped\nlast_error=container graphify-server không chạy\nlast_attempt=%s\n' "$(date +%s)" >> "$SD6/meta.env"
run_status --project "$NEW_PROJECT_DIR"
assert_grep "lỗi gần nhất: container graphify-server không chạy" "$T/status.out" \
    "skipped vẫn hiện last_error (container dừng không bị ẩn)"
printf 'last_result=busy\nlast_error=container đang bận giữ khoá\n' > "$SD6/meta.env.lastres"
sed -i '/^last_result=/d;/^last_error=/d' "$SD6/meta.env"
cat "$SD6/meta.env.lastres" >> "$SD6/meta.env"; rm -f "$SD6/meta.env.lastres"
run_status --project "$NEW_PROJECT_DIR"
assert_grep "lỗi gần nhất: container đang bận giữ khoá" "$T/status.out" \
    "busy vẫn hiện last_error"

echo "== cảnh báo scan_root sai =="
BS_P1="$WORKSPACE_DIR/p1/graphify-out/.graphify_build_state.json"
jq -n '{nodes:1,"scan_root":"/home/longnp/projects/p1"}' > "$BS_P1"
run_status --project "$WORKSPACE_DIR/p1" 2>"$T/status.err"
assert_grep "scan_root" "$T/status.err" "cảnh báo scan_root sai"
jq -n '{nodes:1,"scan_root":"/workspace/p1"}' > "$BS_P1"
run_status --project "$WORKSPACE_DIR/p1" 2>"$T/status.err"
assert_nogrep "scan_root" "$T/status.err" "scan_root đúng không cảnh báo"

echo "== cảnh báo timer chưa bật =="
GRAPH_MOCK_TIMER_ENABLED=0 run_status --project "$WORKSPACE_DIR/p1" 2>"$T/status.err"
assert_grep "chưa bật" "$T/status.err" "timer tắt -> cảnh báo"
run_status --project "$WORKSPACE_DIR/p1" 2>"$T/status.err"
assert_nogrep "chưa bật" "$T/status.err" "timer bật -> không cảnh báo"

echo "== status toàn cục với nhiều dự án =="
run_status
rc=$?
assert_ne "$rc" "2" "status toàn cục không lỗi tham số"

echo "== nhiều repo lệch: repo không reflog vẫn tính (fallback ref) =="
# rb lệch từ 3 ngày trước nhưng KHÔNG có reflog; ra vừa commit (reflog mới).
# onset phải là min(ref_của_rb, now_của_ra) = ref -> vẫn báo đồ thị cũ.
new_project p_multi
NEW_PROJECT_DIR="$WORKSPACE_DIR/p_multi"
add_nested_repo "$NEW_PROJECT_DIR" ra
add_nested_repo "$NEW_PROJECT_DIR" rb
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
SDM="$(state_dir_for "$NEW_PROJECT_DIR")"
BUILD3=$(( $(date +%s) - 259200 ))
sed -i -E "s/^last_success=.*/last_success=$BUILD3/; s/^fp_captured=.*/fp_captured=$BUILD3/" "$SDM/meta.env"
commit_file "$NEW_PROJECT_DIR/ra" fresh.py
OLD2=$(( $(date +%s) - 172800 ))
GIT_COMMITTER_DATE="@$OLD2 +0000" commit_file "$NEW_PROJECT_DIR/rb" old.py
rm -rf "$NEW_PROJECT_DIR/rb/.git/logs"
run_status --project "$NEW_PROJECT_DIR"
rc=$?
assert_eq "$rc" 1 "repo không reflog vẫn làm status báo cũ -> exit 1"
assert_grep "đồ thị cũ" "$T/status.out" "báo đồ thị cũ dù repo kia mới lệch"

echo "== .graphify_build_state.json hỏng -> cảnh báo, không chết =="
new_project p_bs
NEW_PROJECT_DIR="$WORKSPACE_DIR/p_bs"
run_update --project "$NEW_PROJECT_DIR" --create >/dev/null 2>&1
printf 'not json{{{' > "$NEW_PROJECT_DIR/graphify-out/.graphify_build_state.json"
run_status --project "$NEW_PROJECT_DIR"
rc=$?
assert_ne "$rc" "5" "status không chết với mã jq (5)"
assert_grep "không phải JSON hợp lệ" "$T/status.err" "cảnh báo build state hỏng"

echo "== status --project thiếu giá trị -> exit 2 =="
bash "$SCRIPT" status --project >/dev/null 2>&1
assert_eq "$?" 2 "status --project (thiếu giá trị) -> exit 2"

echo "== meta có nhưng thiếu fingerprint.txt -> exit 1 =="
new_project p_nofp
NEW_PROJECT_DIR="$WORKSPACE_DIR/p_nofp"
run_update --project "$NEW_PROJECT_DIR" --create >/dev/null 2>&1
SDN="$(state_dir_for "$NEW_PROJECT_DIR")"
rm -f "$SDN/fingerprint.txt"
run_status --project "$NEW_PROJECT_DIR"
rc=$?
assert_eq "$rc" 1 "thiếu fingerprint.txt -> exit 1"
assert_grep "thiếu fingerprint.txt" "$T/status.out" "báo thiếu fingerprint"

echo "== repo bị bớt nhưng thư mục còn -> không đọc nhầm repo cha =="
new_project p_gone
NEW_PROJECT_DIR="$WORKSPACE_DIR/p_gone"
add_nested_repo "$NEW_PROJECT_DIR" src/old
run_update --project "$NEW_PROJECT_DIR" >/dev/null 2>&1
# src/old không còn là repo (xoá .git) nhưng thư mục còn -> git -C sẽ leo
# lên repo CHA p_gone; status phải hiện 'repo không còn' và nhánh '-'.
mv "$NEW_PROJECT_DIR/src/old/.git" "$NEW_PROJECT_DIR/src/old/.git.bak"
run_status --project "$NEW_PROJECT_DIR"
rc=$?
assert_grep "repo không còn trong dự án" "$T/status.out" "repo mất hiện 'repo không còn'"
assert_grep "lệch: src/old\s+-\s" "$T/status.out" "nhánh hiện '-' (không đọc repo cha)"
mv "$NEW_PROJECT_DIR/src/old/.git.bak" "$NEW_PROJECT_DIR/src/old/.git"

echo "== .graphifyignore đổi -> status báo lưu ý =="
new_project p_ign
NEW_PROJECT_DIR="$WORKSPACE_DIR/p_ign"
run_update --project "$NEW_PROJECT_DIR" --create >/dev/null 2>&1
printf 'cache/\n' > "$NEW_PROJECT_DIR/.graphifyignore"
run_status --project "$NEW_PROJECT_DIR"
assert_grep "graphifyignore đã thay đổi" "$T/status.out" "báo .graphifyignore đổi"

echo "== rebase/amend làm mất SHA mốc -> vẫn báo lệch, không đếm được =="
new_project p_rb
NEW_PROJECT_DIR="$WORKSPACE_DIR/p_rb"
commit_file "$NEW_PROJECT_DIR" pre.txt
run_update --project "$NEW_PROJECT_DIR" --create >/dev/null 2>&1
# amend viết lại commit HEAD (committer date khác hẳn -> SHA chắc chắn đổi):
# SHA trong fingerprint không còn trên nhánh; expire reflog + gc để object
# thật sự mất -> rev-list không đếm được.
GIT_COMMITTER_DATE="@946684800 +0000" git_in_copy "$NEW_PROJECT_DIR" commit -q --amend --no-edit
git_in_copy "$NEW_PROJECT_DIR" reflog expire --expire=now --all
git_in_copy "$NEW_PROJECT_DIR" gc --prune=now -q
run_status --project "$NEW_PROJECT_DIR"
rc=$?
assert_ne "$rc" "2" "status không lỗi tham số sau rebase"
assert_grep "lệch:" "$T/status.out" "rebase đổi SHA -> báo lệch"
assert_grep "không đếm được" "$T/status.out" "SHA mốc mất -> không đếm được commit"

echo "== ngưỡng tuổi: lệch 23h -> chưa 'đồ thị cũ'; 25h -> báo =="
new_project p_age
NEW_PROJECT_DIR="$WORKSPACE_DIR/p_age"
run_update --project "$NEW_PROJECT_DIR" --create >/dev/null 2>&1
SDAGE="$(state_dir_for "$NEW_PROJECT_DIR")"
# Commit lệch backdate 23h; đặt mốc chụp dấu vết (fp_captured) 24h trước để
# reflog entry của commit nằm SAU mốc -> onset = 23h trước -> chưa cũ.
H23=$(( $(date +%s) - 82800 ))
GIT_COMMITTER_DATE="@$H23 +0000" commit_file "$NEW_PROJECT_DIR" drift23.py
H24=$(( $(date +%s) - 86400 ))
sed -i -E "s/^last_success=.*/last_success=$H24/; s/^fp_captured=.*/fp_captured=$H24/" "$SDAGE/meta.env"
run_status --project "$NEW_PROJECT_DIR"
rc=$?
assert_eq "$rc" 0 "lệch mới 23h (< 24h) -> exit 0"
assert_nogrep "đồ thị cũ" "$T/status.out" "chưa báo đồ thị cũ"
# Thêm commit backdate 25h và lùi mốc chụp 26h trước -> onset = entry sớm
# nhất sau mốc = 25h trước -> quá ngưỡng -> báo đồ thị cũ.
H25=$(( $(date +%s) - 90000 ))
GIT_COMMITTER_DATE="@$H25 +0000" commit_file "$NEW_PROJECT_DIR" drift25.py
H26=$(( $(date +%s) - 93600 ))
sed -i -E "s/^last_success=.*/last_success=$H26/; s/^fp_captured=.*/fp_captured=$H26/" "$SDAGE/meta.env"
run_status --project "$NEW_PROJECT_DIR"
rc=$?
assert_eq "$rc" 1 "lệch từ 25h trước (> 24h) -> exit 1"
assert_grep "đồ thị cũ" "$T/status.out" "báo đồ thị cũ quá ngưỡng"

summary
