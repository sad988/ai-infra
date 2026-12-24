#!/usr/bin/env bash
# test-05-runtime.sh — vận hành: cờ docker exec, container missing vs daemon
# chết, khoá container bận, client docker chết giữa chừng, timer, cấu hình số.
set -uo pipefail
cd "$(dirname "$0")"
. ./lib.sh

setup_env
export GRAPH_CONTAINER=graphify-server WORKSPACE_DIR GRAPHIFY_MOCK_SCENARIO=ok
export GRAPH_MOCK_SYSTEMCTL_LOG="$T/systemctl.log"

echo "== docker exec: cờ sai bị từ chối như docker thật =="
assert_cmd_fail "docker exec -T -> lỗi (cờ không tồn tại)" docker exec -T graphify-server true
docker exec -Z graphify-server true 2>/dev/null
assert_cmd_fail "docker exec -Z -> lỗi (cờ lạ)" docker exec -Z graphify-server true

echo "== timer install|uninstall =="
export GRAPH_REFRESH_UNIT_DIR="$T/units"
export GRAPH_MOCK_LINGER=yes
# Công thức TimeoutStartSec phải khớp worst-case: mỗi dự án dựng được HAI lần
# (graphify từ chối -> thử --force), mỗi lần = chờ khoá container + timeout
# + grace 15s; + thăm dò khoá khi khôi phục + biên IO; × số dự án + 900s.
# Ở đây chưa có dự án nào -> nproj=1.
PER=$(( 2 * (300 + 1800 + 15) + 300 + 120 ))
EXP_TSEC=$(( 1 * PER + 900 ))
bash "$SCRIPT" timer install >"$T/timer.out" 2>"$T/timer.err"
assert_eq "$?" 0 "timer install thành công"
assert_file "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.service" "có unit .service"
assert_file "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.timer" "có unit .timer"
assert_grep 'ExecStart=".*graph-refresh.sh" update' "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.service" \
    "service gọi 'graph-refresh.sh update' (có nháy)"
assert_grep "Type=oneshot" "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.service" "service Type=oneshot"
assert_grep "Nice=10" "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.service" "service Nice=10"
assert_grep "IOSchedulingClass=idle" "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.service" "service IOSchedulingClass"
TSEC="$(sed -n 's/^TimeoutStartSec=\([0-9]*\).*/\1/p' "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.service")"
assert_eq "$TSEC" "$EXP_TSEC" "TimeoutStartSec=$TSEC khớp worst-case 1 dự án (mong $EXP_TSEC)"
assert_grep "OnBootSec=" "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.timer" "timer có OnBootSec"
assert_grep "OnActiveSec=" "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.timer" "timer có OnActiveSec"
assert_grep "OnUnitInactiveSec=15min" "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.timer" \
    "timer lặp lại 15 phút sau khi service xong"
assert_nogrep "Persistent=" "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.timer" \
    "timer không Persistent (vô tác dụng khi không có OnCalendar)"
assert_nogrep "OnCalendar=" "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.timer" "timer không OnCalendar"
assert_grep "Sẽ làm" "$T/timer.out" "install in rõ các việc sẽ làm"
assert_grep "chạy.*NGAY sau enable" "$T/timer.out" "cảnh báo OnBootSec đã qua -> chạy ngay"
assert_grep "chạy lại 'timer install'" "$T/timer.out" "nhắc chạy lại install khi đổi cấu hình"
assert_nogrep "Linger chưa bật" "$T/timer.err" "linger=yes -> không cảnh báo"
assert_grep "enable --now graphify-refresh.timer" "$GRAPH_MOCK_SYSTEMCTL_LOG" "systemctl enable --now"
# unit sinh ra phải qua được systemd-analyze verify
if command -v systemd-analyze >/dev/null 2>&1; then
    systemd-analyze --user verify "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.service" \
        "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.timer" >/dev/null 2>&1
    assert_eq "$?" 0 "systemd-analyze --user verify hai unit"
fi
# linger chưa bật -> install vẫn thành công nhưng cảnh báo rõ
export GRAPH_MOCK_LINGER=no
bash "$SCRIPT" timer install >/dev/null 2>"$T/timer.err"
assert_eq "$?" 0 "install vẫn thành công khi linger=no"
assert_grep "Linger chưa bật" "$T/timer.err" "cảnh báo linger chưa bật"
assert_grep "loginctl enable-linger" "$T/timer.err" "gợi ý lệnh bật linger"
unset GRAPH_MOCK_LINGER
bash "$SCRIPT" timer uninstall >"$T/timer2.out" 2>"$T/timer2.err"
assert_eq "$?" 0 "timer uninstall thành công"
assert_no_file "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.timer" "unit được gỡ"
assert_no_file "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.service" "service được gỡ"
assert_grep "disable --now graphify-refresh.timer" "$GRAPH_MOCK_SYSTEMCTL_LOG" "systemctl disable --now"
unset GRAPH_REFRESH_UNIT_DIR

echo "== timer: TimeoutStartSec theo số dự án và GRAPH_BUILD_TIMEOUT =="
new_project t1
new_project t2
export GRAPH_REFRESH_UNIT_DIR="$T/units2"
export GRAPH_BUILD_TIMEOUT=600 GRAPH_CONTAINER_LOCK_WAIT=60
PER2=$(( 2 * (60 + 600 + 15) + 60 + 120 ))
EXP2=$(( 2 * PER2 + 900 ))
bash "$SCRIPT" timer install >/dev/null 2>&1
assert_eq "$?" 0 "install với 2 dự án + timeout nhỏ"
TSEC="$(sed -n 's/^TimeoutStartSec=\([0-9]*\).*/\1/p' "$GRAPH_REFRESH_UNIT_DIR/graphify-refresh.service")"
assert_eq "$TSEC" "$EXP2" "TimeoutStartSec=$TSEC theo 2 dự án × worst-case mới (mong $EXP2)"
unset GRAPH_BUILD_TIMEOUT GRAPH_CONTAINER_LOCK_WAIT
bash "$SCRIPT" timer uninstall >/dev/null 2>&1
unset GRAPH_REFRESH_UNIT_DIR

echo "== timer: đường dẫn unit mặc định theo XDG_CONFIG_HOME =="
export XDG_CONFIG_HOME="$T/xdgcfg"
unset GRAPH_REFRESH_UNIT_DIR
bash "$SCRIPT" timer install >/dev/null 2>&1
assert_eq "$?" 0 "install với XDG_CONFIG_HOME mặc định"
assert_file "$XDG_CONFIG_HOME/systemd/user/graphify-refresh.service" "service vào XDG_CONFIG_HOME/systemd/user"
assert_file "$XDG_CONFIG_HOME/systemd/user/graphify-refresh.timer" "timer vào XDG_CONFIG_HOME/systemd/user"
# XDG_STATE_HOME khác mặc định -> service phải ghim Environment= cho khớp tay
export XDG_STATE_HOME="$T/xdstate-custom"
bash "$SCRIPT" timer install >/dev/null 2>&1
assert_grep "Environment=XDG_STATE_HOME=$T/xdstate-custom" \
    "$XDG_CONFIG_HOME/systemd/user/graphify-refresh.service" "service ghim XDG_STATE_HOME"
XDG_STATE_HOME="$T/xdg"   # trả lại giá trị của setup_env
bash "$SCRIPT" timer uninstall >/dev/null 2>&1
unset XDG_CONFIG_HOME

echo "== timer uninstall không cần WORKSPACE_DIR/cấu hình =="
env -u WORKSPACE_DIR -u GRAPH_REFRESH_ENV_FILE bash "$SCRIPT" timer uninstall \
    >"$T/tu.out" 2>"$T/tu.err"
assert_eq "$?" 0 "uninstall thoát 0 khi thiếu WORKSPACE_DIR"

echo "== container KHÔNG TỒN TẠI vs daemon CHẾT =="
new_project m1
export GRAPH_MOCK_CONTAINER_EXISTS=0
run_update --project "$WORKSPACE_DIR/m1" --create --always
assert_eq "$?" 0 "container không tồn tại -> update vẫn thoát 0"
assert_grep "không chạy" "$T/update.err" "báo container không chạy (không phải lỗi docker)"
sd_m1="$(state_dir_for "$WORKSPACE_DIR/m1")"
assert_grep "skipped" "$sd_m1/meta.env" "last_result=skipped"
unset GRAPH_MOCK_CONTAINER_EXISTS

new_project m2
export GRAPH_MOCK_DOCKER_DOWN=1
run_update --project "$WORKSPACE_DIR/m2" --create --always
assert_eq "$?" 0 "daemon chết -> update vẫn thoát 0"
assert_grep "Không hỏi được docker" "$T/update.err" "báo không hỏi được docker"
assert_grep "bỏ qua do container" "$T/update.out" "đếm riêng 'bỏ qua do container'"
unset GRAPH_MOCK_DOCKER_DOWN

echo "== flock trong container hết giờ chờ -> bỏ qua, không tính lỗi =="
new_project m3
export GRAPH_MOCK_BUILD_LOCK_TIMEOUT=1
: > "$GRAPH_MOCK_LOG"
run_update --project "$WORKSPACE_DIR/m3" --create --always
assert_eq "$?" 0 "container bận -> update thoát 0"
assert_grep "đang bận" "$T/update.err" "báo container đang bận"
sd_m3="$(state_dir_for "$WORKSPACE_DIR/m3")"
assert_grep "busy" "$sd_m3/meta.env" "last_result=busy"
assert_no_file "$sd_m3/inflight" "không sót inflight khi bận"
assert_no_file "$sd_m3/pending" "không sót pending khi bận"
assert_grep "bỏ qua do container" "$T/update.out" "summary đếm bỏ qua do container"
assert_grep "flock -w" "$GRAPH_MOCK_LOG" "lệnh dựng có flock -w (có thời hạn)"
unset GRAPH_MOCK_BUILD_LOCK_TIMEOUT
# lần sau (khoá rảnh) dựng bình thường ngay, không bị throttle
run_update --project "$WORKSPACE_DIR/m3" --always
assert_eq "$?" 0 "sau khi container rảnh -> dựng lại được"

echo "== từ chối dựng nhưng KHÔNG lấy được khoá container -> giữ pending+inflight =="
new_project m4
export GRAPHIFY_MOCK_SCENARIO=shrink-over GRAPH_MOCK_SHRINK_PCT=50
export GRAPH_MOCK_FLOCK_FAIL=1
run_update --project "$WORKSPACE_DIR/m4" --create --always
assert_eq "$?" 1 "dựng bị từ chối (shrink-over)"
sd_m4="$(state_dir_for "$WORKSPACE_DIR/m4")"
assert_file "$sd_m4/inflight" "inflight được GIỮ khi không lấy được khoá container"
assert_file "$sd_m4/pending/graphify-out/graph.json" "pending được GIỮ"
# graph.json đang sống là bản MỚI bị từ chối (200 node), chưa khôi phục
assert_eq "$(graph_nodes "$WORKSPACE_DIR/m4/graphify-out/graph.json")" "200" \
    "graph.json chưa bị khôi phục khi không lấy được khoá"
assert_grep "chưa khôi phục" "$sd_m4/meta.env" "meta ghi rõ chưa khôi phục được"
unset GRAPH_MOCK_FLOCK_FAIL GRAPH_MOCK_SHRINK_PCT
# lần chạy sau: khoá rảnh -> recover khôi phục pending rồi dựng lại
export GRAPHIFY_MOCK_SCENARIO=ok
run_update --project "$WORKSPACE_DIR/m4" --always
assert_eq "$?" 0 "update sau đó phục hồi và dựng lại"
assert_no_file "$sd_m4/inflight" "inflight dọn sạch"
assert_eq "$(graph_nodes "$WORKSPACE_DIR/m4/graphify-out/graph.json")" "425" \
    "pending cũ được khôi phục trước khi dựng lại (425, không phải 450)"

echo "== client docker chết khi tiến trình dựng còn chạy =="
new_project m5
# 'Tiến trình trong container' giữ khoá ~2s; giới hạn chờ khoá 1s để probe
# hết giờ TRƯỚC khi khoá nhả -> không an toàn -> giữ pending + inflight.
export GRAPHIFY_MOCK_SCENARIO=client-dies GRAPH_MOCK_CLIENT_DIES_DELAY=2
export GRAPH_CONTAINER_LOCK_WAIT=1
run_update --project "$WORKSPACE_DIR/m5" --create --always
assert_eq "$?" 1 "client chết -> update báo lỗi"
sd_m5="$(state_dir_for "$WORKSPACE_DIR/m5")"
assert_file "$sd_m5/inflight" "inflight giữ lại (build trong container có thể còn chạy)"
assert_file "$sd_m5/pending/graphify-out/graph.json" "pending giữ lại"
# chờ 'tiến trình trong container' ghi xong graph.json (450 node, chưa xác nhận)
sleep 3
assert_eq "$(graph_nodes "$WORKSPACE_DIR/m5/graphify-out/graph.json")" "450" \
    "graph.json là bản mới chưa xác nhận do build sót ghi"
# lần chạy sau: khoá đã rảnh -> khôi phục pending (400) rồi dựng lại -> 425
export GRAPHIFY_MOCK_SCENARIO=ok
run_update --project "$WORKSPACE_DIR/m5" --always
assert_eq "$?" 0 "update phục hồi sau client-dies"
assert_eq "$(graph_nodes "$WORKSPACE_DIR/m5/graphify-out/graph.json")" "425" \
    "graph sót ghi 450 bị cuộn về pending 400 rồi dựng lại 425"
assert_no_file "$sd_m5/inflight" "inflight dọn sạch"
export GRAPHIFY_MOCK_SCENARIO=ok
unset GRAPH_CONTAINER_LOCK_WAIT

echo "== validate cấu hình số: dương và chuẩn hoá số 0 đứng đầu =="
export GRAPH_BUILD_TIMEOUT=0
assert_cmd_fail "GRAPH_BUILD_TIMEOUT=0 -> báo lỗi" run_update --always
export GRAPH_BUILD_TIMEOUT=08   # '08' chuẩn hoá thành 8, không lỗi bát phân
run_update --project "$WORKSPACE_DIR/m1" --always >/dev/null 2>&1
assert_eq "$?" 0 "GRAPH_BUILD_TIMEOUT=08 được chuẩn hoá và chấp nhận"
export GRAPH_MAX_WORKERS=0
assert_cmd_fail "GRAPH_MAX_WORKERS=0 -> báo lỗi" run_update --always
export GRAPH_CONTAINER_LOCK_WAIT=0
assert_cmd_fail "GRAPH_CONTAINER_LOCK_WAIT=0 -> báo lỗi" run_update --always
unset GRAPH_BUILD_TIMEOUT GRAPH_MAX_WORKERS GRAPH_CONTAINER_LOCK_WAIT

echo "== Kết quả =="
summary
