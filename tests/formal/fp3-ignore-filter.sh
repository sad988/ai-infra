#!/usr/bin/env bash
# FP-3 — lọc .graphifyignore: repo bị mẫu loại thì mất khỏi dấu vết; mẫu
# phủ định (last-match-wins) giữ được repo; repo gốc KHÔNG BAO GIỜ bị loại;
# đường dẫn UTF-8 được lọc đúng (check-ignore -z).
set -uo pipefail
cd "$(dirname "$0")/../.."
. ./graph-refresh.sh
set +e

T="$(mktemp -d)"; trap 'chmod -R u+rwx "$T" 2>/dev/null; rm -rf "$T"' EXIT
export GRAPH_CONTAINER=graphify-fp-test-nonexistent

fail=0
mkrepo() { # DIR — repo git có 1 commit
    mkdir -p "$1"; git -C "$1" init -qb main >/dev/null 2>&1
    git -C "$1" -c user.email=t@t -c user.name=t commit -qm i --allow-empty >/dev/null 2>&1
}

P="$T/ws/proj"; mkrepo "$P"
mkrepo "$P/vendor/keep"; mkrepo "$P/vendor/other"; mkrepo "$P/src/tài-liệu"
FP="$T/fp"

# has REL — repo REL có mặt trong dấu vết không (so khớp đúng cột 1, phân cách TAB)
has() {
    awk -F '\t' -v r="$1" '$1==r {f=1} END {exit !f}' "$FP"
}

# Ca 1: 'vendor/*' + '!vendor/keep/' -> keep ở lại, other bị loại, gốc vẫn có
printf 'vendor/*\n!vendor/keep/\n' > "$P/.graphifyignore"
project_fingerprint "$P" "$FP" 2>/dev/null
has 'vendor/keep' || { echo "FP-3 FAIL: !vendor/keep/ không giữ repo" >&2; fail=$((fail+1)); }
has 'vendor/other' && { echo "FP-3 FAIL: vendor/other lẽ ra bị loại" >&2; fail=$((fail+1)); }
has '.' || { echo "FP-3 FAIL: repo gốc bị loại" >&2; fail=$((fail+1)); }

# Ca 2: '*' toàn bộ -> repo gốc VẪN phải còn (regression: '.' từng bị '*' nuốt)
printf '*\n' > "$P/.graphifyignore"
project_fingerprint "$P" "$FP" 2>/dev/null
has '.' || { echo "FP-3 FAIL: '*' làm mất repo gốc" >&2; fail=$((fail+1)); }

# Ca 3: đường dẫn UTF-8
printf 'src/tài-liệu/\n' > "$P/.graphifyignore"
project_fingerprint "$P" "$FP" 2>/dev/null
has 'src/tài-liệu' && { echo "FP-3 FAIL: repo UTF-8 không bị loại" >&2; fail=$((fail+1)); }
rm -f "$P/.graphifyignore"

# Ca 4: không có .graphifyignore -> mọi repo đều trong dấu vết
project_fingerprint "$P" "$FP" 2>/dev/null
for r in 'vendor/keep' 'vendor/other' 'src/tài-liệu'; do
    has "$r" || { echo "FP-3 FAIL: $r thiếu khi không có ignore" >&2; fail=$((fail+1)); }
done

# ============================================================================
# FP-3b — recover_inflight LUỸ ĐẲNG: chạy hai lần từ nhiều trạng thái, trạng
# thái sau lần hai phải giống hệt lần một; phục hồi thành công -> không còn
# inflight; thất bại -> giữ nguyên và vẫn idempotent.
# ============================================================================
export WORKSPACE_DIR="$T/ws3" XDG_STATE_HOME="$T/xd3"
export GRAPH_MOCK_LOG="$T/docker3.log" GRAPH_MOCK_STATE_DIR="$T/mockstate3"
export GRAPH_CONTAINER=graphify-server
mkdir -p "$WORKSPACE_DIR" "$GRAPH_MOCK_STATE_DIR"; : > "$GRAPH_MOCK_LOG"
export PATH="$PWD/tests/mockbin:$PATH"
load_config   # GRAPH_CONTAINER_LOCK_WAIT cho container_restore_lock

mkcase() { # NAME — dự án + state dir với inflight còn sót
    local proj="$WORKSPACE_DIR/$1" sd
    mkdir -p "$proj/graphify-out" "$proj/.git"
    printf '{"nodes":[1,2,3]}' > "$proj/graphify-out/graph.json"
    sd="$XDG_STATE_HOME/graph-refresh/projects/p$(printf '%s' "$proj" | sha1sum | cut -c1-16)"
    mkdir -p "$sd/pending/graphify-out" "$sd/logs"
    printf '{"nodes":[9,9]}' > "$sd/pending/graphify-out/graph.json"
    printf 'project_dir=%s\nrel_path=%s\n' "$proj" "$1" > "$sd/meta.env"
    : > "$sd/inflight"
    printf '%s' "$sd"
}

# Ca A: inflight + pending hợp lệ, container "chạy" -> phục hồi xong, lần 2 no-op
SD_A="$(mkcase ra)"
h1="$(sha256sum "$WORKSPACE_DIR/ra/graphify-out/graph.json" | cut -d' ' -f1)"
recover_inflight "$SD_A"; r1=$?
recover_inflight "$SD_A"; r2=$?
h2="$(sha256sum "$WORKSPACE_DIR/ra/graphify-out/graph.json" | cut -d' ' -f1)"
[ "$r1" = 0 ] && [ "$r2" = 0 ] || { echo "FP-3b FAIL(A): recover rc $r1/$r2" >&2; fail=$((fail+1)); }
[ ! -e "$SD_A/inflight" ] || { echo "FP-3b FAIL(A): còn inflight sau recover" >&2; fail=$((fail+1)); }
[ ! -e "$SD_A/pending" ] || { echo "FP-3b FAIL(A): còn pending sau recover" >&2; fail=$((fail+1)); }
[ "$h1" != "$h2" ] && [ "$(jq -r '.nodes|length' "$WORKSPACE_DIR/ra/graphify-out/graph.json")" = "2" ] \
    || { echo "FP-3b FAIL(A): graph không về bản pending" >&2; fail=$((fail+1)); }
# chạy lần ba: trạng thái phải y nguyên (idempotent)
recover_inflight "$SD_A"; r3=$?
h3="$(sha256sum "$WORKSPACE_DIR/ra/graphify-out/graph.json" | cut -d' ' -f1)"
[ "$r3" = 0 ] && [ "$h3" = "$h2" ] \
    || { echo "FP-3b FAIL(A): recover lần 3 không idempotent" >&2; fail=$((fail+1)); }

# Ca B: inflight KHÔNG có pending -> chỉ dọn inflight, không đụng graph
SD_B="$(mkcase rb)"; rm -rf "$SD_B/pending"
printf '{"nodes":[7]}' > "$WORKSPACE_DIR/rb/graphify-out/graph.json"
hb="$(sha256sum "$WORKSPACE_DIR/rb/graphify-out/graph.json" | cut -d' ' -f1)"
recover_inflight "$SD_B"; rb1=$?
recover_inflight "$SD_B"; rb2=$?
[ "$rb1" = 0 ] && [ "$rb2" = 0 ] && [ ! -e "$SD_B/inflight" ] \
    && [ "$(sha256sum "$WORKSPACE_DIR/rb/graphify-out/graph.json" | cut -d' ' -f1)" = "$hb" ] \
    || { echo "FP-3b FAIL(B): inflight-only không idempotent" >&2; fail=$((fail+1)); }

# Ca C: docker chết -> recover TỪ CHỐI, giữ inflight; lần 2 cũng từ chối y hệt
SD_C="$(mkcase rc)"
export GRAPH_MOCK_DOCKER_DOWN=1
recover_inflight "$SD_C"; rc1=$?
recover_inflight "$SD_C"; rc2=$?
unset GRAPH_MOCK_DOCKER_DOWN
[ "$rc1" = 1 ] && [ "$rc2" = 1 ] && [ -e "$SD_C/inflight" ] \
    || { echo "FP-3b FAIL(C): docker down phải giữ inflight (rc=$rc1/$rc2)" >&2; fail=$((fail+1)); }
# docker sống lại -> recover được
recover_inflight "$SD_C"; rc3=$?
[ "$rc3" = 0 ] && [ ! -e "$SD_C/inflight" ] \
    || { echo "FP-3b FAIL(C): recover sau khi docker sống lại" >&2; fail=$((fail+1)); }

echo "FP-3: hoàn tất, $fail lỗi"
[ "$fail" = 0 ]
