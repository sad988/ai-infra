#!/usr/bin/env bash
# FP-2 — dấu vết: ổn định khi không đổi; đổi khi HEAD repo lồng/submodule đổi,
# unborn -> commit đầu, .graphifyignore đổi; repo gốc luôn có mặt trong dấu vết.
set -uo pipefail
cd "$(dirname "$0")/../.."
. ./graph-refresh.sh
set +e

T="$(mktemp -d)"; trap 'chmod -R u+rwx "$T" 2>/dev/null; rm -rf "$T"' EXIT
export GRAPH_CONTAINER=graphify-fp-test-nonexistent   # inspect luôn lỗi -> 'unreachable' ổn định
export GIT_CONFIG_NOSYSTEM=1

fail=0
ck() { # desc expected_rc command...
    local d="$1"; shift
    if "$@" >/dev/null 2>&1; then rc=0; else rc=$?; fi
    if [ "$rc" = "$d" ]; then echo "  ok: $*"; else echo "FP-2 FAIL ($rc!=${d}): $*" >&2; fail=$((fail+1)); fi
}

g() { git -C "$1" -c core.hooksPath=/dev/null -c user.email=t@t -c user.name=t "${@:2}"; }

P="$T/ws/proj"; mkdir -p "$P"
g "$P" init -qb main; echo x > "$P/f"; g "$P" add -A; g "$P" commit -qm i
mkdir -p "$P/src/lib"; g "$P/src/lib" init -qb main; echo y > "$P/src/lib/f"; g "$P/src/lib" add -A; g "$P/src/lib" commit -qm i
mkdir -p "$P/src/baby"; g "$P/src/baby" init -qb main   # unborn
mkdir -p "$P/src/brokendir/.git"                        # .git rỗng -> error

fp_a="$T/a"; fp_b="$T/b"; fp_c="$T/c"
project_fingerprint "$P" "$fp_a" 2>/dev/null
project_fingerprint "$P" "$fp_b" 2>/dev/null
cmp -s "$fp_a" "$fp_b" || { echo "FP-2 FAIL: dấu vết không ổn định" >&2; fail=$((fail+1)); }
grep -q $'^\.\t[0-9a-f]\{40\}$' "$fp_a" || { echo "FP-2 FAIL: thiếu repo gốc" >&2; fail=$((fail+1)); }
grep -q $'^src/lib\t[0-9a-f]\{40\}$' "$fp_a" || { echo "FP-2 FAIL: thiếu repo lồng" >&2; fail=$((fail+1)); }
grep -q $'^src/baby\tunborn$' "$fp_a" || { echo "FP-2 FAIL: unborn" >&2; fail=$((fail+1)); }
grep -q $'^src/brokendir\terror$' "$fp_a" || { echo "FP-2 FAIL: .git rỗng phải là error" >&2; fail=$((fail+1)); }

# commit trong repo lồng -> dấu vết đổi
echo z >> "$P/src/lib/f"; g "$P/src/lib" add -A; g "$P/src/lib" commit -qm c
project_fingerprint "$P" "$fp_c" 2>/dev/null
cmp -s "$fp_a" "$fp_c" && { echo "FP-2 FAIL: commit repo lồng không đổi dấu vết" >&2; fail=$((fail+1)); }

# unborn -> commit đầu -> đổi tiếp
echo b > "$P/src/baby/f"; g "$P/src/baby" add -A; g "$P/src/baby" commit -qm first
project_fingerprint "$P" "$fp_c" 2>/dev/null
grep -q $'^src/baby\t[0-9a-f]\{40\}$' "$fp_c" || { echo "FP-2 FAIL: unborn->commit" >&2; fail=$((fail+1)); }

# .graphifyignore đổi -> đổi dấu vết (hash ignore)
printf 'src/lib/\n' > "$P/.graphifyignore"
project_fingerprint "$P" "$fp_c" 2>/dev/null
cmp -s "$fp_a" "$fp_c" && { echo "FP-2 FAIL: .graphifyignore không đổi dấu vết" >&2; fail=$((fail+1)); }
rm -f "$P/.graphifyignore"

# ============================================================================
# FP-2b — phục hồi sau sự cố: giết update ở MỌI điểm dừng (accept lẫn reject),
# chạy lại và khẳng định đồ thị kết thúc là bản hợp lệ đã được chấp nhận
# (bản cũ được khôi phục hoặc bản mới được chấp nhận — không bao giờ nửa vời).
# ============================================================================
export WORKSPACE_DIR="$T/ws2" XDG_STATE_HOME="$T/xd2"
export GRAPH_MOCK_LOG="$T/docker2.log" GRAPH_MOCK_STATE_DIR="$T/mockstate2"
export GRAPH_CONTAINER=graphify-server GRAPHIFY_MOCK_SCENARIO=ok
mkdir -p "$WORKSPACE_DIR" "$GRAPH_MOCK_STATE_DIR"; : > "$GRAPH_MOCK_LOG"
export PATH="$PWD/tests/mockbin:$PATH"
load_config   # GRAPH_CONTAINER_LOCK_WAIT... cần cho recover_inflight gọi trực tiếp
P2="$WORKSPACE_DIR/proj"
mkdir -p "$P2"; g "$P2" init -qb main; echo x > "$P2/f"; g "$P2" add -A; g "$P2" commit -qm i
mkdir -p "$P2/graphify-out"
SD2="$(printf '%s' "$P2" | sha1sum | cut -c1-16)"

reset_case() { # SCENARIO — trạng thái sạch: graph 400 node, không state
    rm -rf "$XDG_STATE_HOME/graph-refresh"
    jq -n '{nodes:[range(400)|{id:.}],links:[],project:"fp2"}' > "$P2/graphify-out/graph.json"
    printf '{"files":[]}\n' > "$P2/graphify-out/manifest.json"
    : > "$GRAPH_MOCK_LOG"
    GRAPHIFY_MOCK_SCENARIO="$1"
}
upd() { bash "$PWD/graph-refresh.sh" update --project "$P2" --create "$@" >/dev/null 2>&1; }
sha_of() { sha256sum "$1" | cut -d' ' -f1; }

# recover_inflight gọi TRỰC TIẾP trong shell này (script đã source): kiểm tra
# graph.json NGAY SAU khi phục hồi, trước khi dựng lại — phải đúng bằng bản
# cũ (seed) hoặc bản đã được chấp nhận, không bao giờ nửa vời.
STATE_ROOT="$XDG_STATE_HOME/graph-refresh"
SD2D="$(project_state_dir "$P2")"
ACC_FILE="$T/accepted425.json"
jq -n '{nodes:[range(425)|{id:.}],links:[],project:"mock"}' > "$ACC_FILE"
ACC_SHA="$(sha_of "$ACC_FILE")"

# accept-path kill points: post-snapshot, post-build, pre-inflight-clean
for kp in post-snapshot post-build pre-inflight-clean; do
    reset_case ok
    OLD_SHA="$(sha_of "$P2/graphify-out/graph.json")"
    export GRAPH_REFRESH_KILL_AT="$kp" GRAPH_MOCK_BUILD_LOCK_TIMEOUT=0
    upd; krc=$?
    unset GRAPH_REFRESH_KILL_AT GRAPH_MOCK_BUILD_LOCK_TIMEOUT
    [ "$krc" = 137 ] || { echo "FP-2b FAIL($kp): update không bị giết (rc=$krc)" >&2; fail=$((fail+1)); }
    # NGAY SAU KILL: recover_inflight phải để graph.json là bản cũ HOẶC bản
    # đã chấp nhận (425 do mock 'ok' ghi) — tuyệt đối không phải giá trị khác.
    recover_inflight "$SD2D" >/dev/null 2>&1
    rsha="$(sha_of "$P2/graphify-out/graph.json")"
    { [ "$rsha" = "$OLD_SHA" ] || [ "$rsha" = "$ACC_SHA" ]; } \
        || { echo "FP-2b FAIL($kp): sau recover graph.json không phải bản cũ/đã chấp nhận" >&2; fail=$((fail+1)); }
    GRAPHIFY_MOCK_SCENARIO=ok upd
    urc=$?
    rsha="$(sha_of "$P2/graphify-out/graph.json")"
    # Sau khi dựng lại: phải đúng bằng bản được chấp nhận (425), không phải
    # 450+ (recover hỏng để build chồng lên graph chưa xác nhận).
    [ "$urc" = 0 ] && [ "$rsha" = "$ACC_SHA" ] \
        || { echo "FP-2b FAIL($kp): sau recover+dựng lại graph.json sai (rc=$urc)" >&2; fail=$((fail+1)); }
    [ ! -e "$SD2D/inflight" ] \
        || { echo "FP-2b FAIL($kp): còn inflight" >&2; fail=$((fail+1)); }
    [ -z "$(find "$P2/graphify-out" -name '*.restore.*' -print -quit 2>/dev/null)" ] \
        || { echo "FP-2b FAIL($kp): sót *.restore.*" >&2; fail=$((fail+1)); }
done

# reject-path kill points với shrink-over: graphify GHI graph nhỏ hơn (200
# node, exit 0) nhưng script từ chối -> phải cuộn về đúng byte bản cũ.
export GRAPH_MOCK_SHRINK_PCT=50
for kp in post-build mid-restore pre-pending-rm; do
    reset_case shrink-over
    OLD_SHA="$(sha_of "$P2/graphify-out/graph.json")"
    export GRAPH_REFRESH_KILL_AT="$kp" GRAPH_MOCK_BUILD_LOCK_TIMEOUT=0
    upd; krc=$?
    unset GRAPH_REFRESH_KILL_AT GRAPH_MOCK_BUILD_LOCK_TIMEOUT
    [ "$krc" = 137 ] || { echo "FP-2b FAIL(reject/$kp): update không bị giết (rc=$krc)" >&2; fail=$((fail+1)); }
    # NGAY SAU KILL: recover phải trả graph.json về ĐÚNG byte bản cũ —
    # không chấp nhận "graph mới bị từ chối" (200) hay bản nửa vời.
    recover_inflight "$SD2D" >/dev/null 2>&1
    rsha="$(sha_of "$P2/graphify-out/graph.json")"
    [ "$rsha" = "$OLD_SHA" ] \
        || { echo "FP-2b FAIL(reject/$kp): sau recover graph.json khác bản cũ" >&2; fail=$((fail+1)); }
    GRAPHIFY_MOCK_SCENARIO=ok upd
    urc=$?
    rsha="$(sha_of "$P2/graphify-out/graph.json")"
    [ "$urc" = 0 ] && [ "$rsha" = "$ACC_SHA" ] \
        || { echo "FP-2b FAIL(reject/$kp): sau recover+dựng lại graph.json sai (rc=$urc)" >&2; fail=$((fail+1)); }
    [ ! -e "$SD2D/inflight" ] \
        || { echo "FP-2b FAIL(reject/$kp): còn inflight" >&2; fail=$((fail+1)); }
    [ -z "$(find "$P2/graphify-out" -name '*.restore.*' -print -quit 2>/dev/null)" ] \
        || { echo "FP-2b FAIL(reject/$kp): sót *.restore.*" >&2; fail=$((fail+1)); }
done
unset GRAPH_MOCK_SHRINK_PCT

# busy-path: container giữ khoá -> nhánh busy -> kill giữa clear_build_state
reset_case ok
OLD_SHA="$(sha_of "$P2/graphify-out/graph.json")"
export GRAPH_REFRESH_KILL_AT=pre-pending-rm GRAPH_MOCK_BUILD_LOCK_TIMEOUT=1
upd; krc=$?
unset GRAPH_REFRESH_KILL_AT GRAPH_MOCK_BUILD_LOCK_TIMEOUT
[ "$krc" = 137 ] || { echo "FP-2b FAIL(busy): update không bị giết (rc=$krc)" >&2; fail=$((fail+1)); }
[ ! -e "$SD2D/inflight" ] \
    || { echo "FP-2b FAIL(busy): inflight chưa xoá trước pending" >&2; fail=$((fail+1)); }
GRAPHIFY_MOCK_SCENARIO=ok upd
rsha="$(sha_of "$P2/graphify-out/graph.json")"
[ "$rsha" = "$ACC_SHA" ] || { echo "FP-2b FAIL(busy): đồ thị sau recover sai" >&2; fail=$((fail+1)); }

echo "FP-2: hoàn tất, $fail lỗi"
[ "$fail" = 0 ]
