#!/usr/bin/env bash
# tests/integration.sh — kiểm chứng ĐẦU CUỐI graph-refresh.sh với graphify THẬT.
#
# Chạy tuỳ chọn (KHÔNG nằm trong tests/run.sh, không tự chạy trong CI):
#
#   GRAPH_IT_RUN=1 tests/integration.sh
#
# Tự bỏ qua (exit 0, in "SKIP:") khi thiếu một trong:
#   - docker hoặc image graphify (mặc định ai-agent-infra-graphify:0.9.127,
#     đổi bằng GRAPHIFY_IT_IMAGE)
#   - graph-refresh.sh (đổi đường dẫn bằng GRAPH_REFRESH_SCRIPT)
#   - /var/tmp (hoặc GRAPH_IT_BASE) ghi được và còn >= 1 GiB trống
#
# Cách chạy: dựng một container TẠM từ image đã có
#   docker run -d --network none --user 1000:1000 -v <ws>:/workspace <image> sleep infinity
# rồi trỏ GRAPH_CONTAINER của graph-refresh.sh vào container đó. Mọi dữ liệu
# nằm dưới /var/tmp/graph-refresh-it.<pid>/ (KHÔNG dùng /tmp vì là tmpfs) và
# được xoá bằng trap; khi khởi động script còn quét dọn bản sót theo tiền tố
# (trường hợp lần trước bị SIGKILL nên trap không chạy).
#
# Log chỉ in ra màn hình và nằm trong thư mục tạm — không ghi gì vào repo,
# không đọc .env thật (GRAPH_REFRESH_ENV_FILE trỏ file rỗng), không đụng
# graphify-server đang chạy (container tạm có tên riêng, --network none).
#
# Biến môi trường điều khiển:
#   GRAPH_IT_RUN=1            bắt buộc để chạy; thiếu thì in SKIP và thoát 0
#   GRAPH_REFRESH_SCRIPT      đường dẫn graph-refresh.sh (mặc định <repo>/graph-refresh.sh)
#   GRAPHIFY_IT_IMAGE         image graphify (mặc định ai-agent-infra-graphify:0.9.127)
#   GRAPH_IT_BASE             thư mục gốc bản sao (mặc định /var/tmp)
#   GRAPH_IT_WORKERS          GRAPH_MAX_WORKERS truyền vào container (mặc định 4)
set -uo pipefail

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$TESTS_DIR/.." && pwd)"
SCRIPT="${GRAPH_REFRESH_SCRIPT:-$REPO_ROOT/graph-refresh.sh}"
IMAGE="${GRAPHIFY_IT_IMAGE:-ai-agent-infra-graphify:0.9.127}"
IT_BASE="${GRAPH_IT_BASE:-/var/tmp}"
IT_PREFIX="graph-refresh-it"
CTR_PREFIX="graph-refresh-it-ctr"
CTR=""
IT_ROOT=""
IT_WS=""

# ---------------------------------------------------------------------------
# Kết quả kiểm tra
# ---------------------------------------------------------------------------
TESTS_RUN=0 TESTS_FAIL=0
_t() { TESTS_RUN=$((TESTS_RUN + 1)); }
pass() { _t; echo "  PASS $1"; }
fail() { _t; echo "  FAIL $1"; TESTS_FAIL=$((TESTS_FAIL + 1)); }
note() { echo "  ..   $1"; }
assert_eq() { if [ "$1" = "$2" ]; then pass "$3"; else fail "$3 (mong '$2', thực tế '$1')"; fi; }
assert_ne() { if [ "$1" != "$2" ]; then pass "$3"; else fail "$3 (không mong '$2', thực tế '$1')"; fi; }
assert_file() { if [ -f "$1" ]; then pass "$2"; else fail "$2 (thiếu $1)"; fi; }
assert_grep() { if grep -qE -e "$1" "$2" 2>/dev/null; then pass "$3"; else fail "$3 (không thấy '$1' trong $2)"; fi; }
assert_nogrep() { if ! grep -qE -e "$1" "$2" 2>/dev/null; then pass "$3"; else fail "$3 (thấy '$1' trong $2)"; fi; }

skip() { echo "SKIP: $*"; exit 0; }
die() { echo "FATAL: $*" >&2; exit 1; }

# ---------------------------------------------------------------------------
# Dọn dẹp: trap cho lỗi/thoát thường; quét bản sót lúc khởi động cho trường
# hợp bị SIGKILL (trap không chạy). Chỉ đụng tài nguyên mang tiền tố của test.
# ---------------------------------------------------------------------------
sweep_leftovers() {
    local c created epoch
    # Container sót: chỉ xoá cái tạo cách đây > 2 giờ để không giết run khác.
    while IFS= read -r c; do
        [ -n "$c" ] || continue
        created="$(docker inspect -f '{{.Created}}' "$c" 2>/dev/null || true)"
        epoch="$(date -d "$created" +%s 2>/dev/null || echo 0)"
        [ "$epoch" -gt 0 ] && [ $(( $(date +%s) - epoch )) -gt 7200 ] \
            && docker rm -f "$c" >/dev/null 2>&1
    done < <(docker ps -aq --filter "name=${CTR_PREFIX}-" 2>/dev/null)
    # Thư mục sót cũ hơn 2 giờ.
    find "$IT_BASE" -maxdepth 1 -type d -name "${IT_PREFIX}.*" -mmin +120 \
        -exec rm -rf {} + 2>/dev/null || true
}

cleanup() {
    [ -n "$CTR" ] && docker rm -f "$CTR" "$CTR-stuck" >/dev/null 2>&1
    # GRAPH_IT_KEEP=1: giữ nguyên thư mục tạm để debug (in đường dẫn ở cuối).
    if [ -n "$IT_ROOT" ] && [ "${GRAPH_IT_KEEP:-0}" != "1" ]; then
        rm -rf "$IT_ROOT"
    elif [ -n "$IT_ROOT" ]; then
        echo "   (GRAPH_IT_KEEP=1: giữ $IT_ROOT)"
    fi
    return 0
}

# ---------------------------------------------------------------------------
# git_in_copy DIR args... — MỌI lệnh git trong bản sao đều đi qua đây:
# tắt hook (core.hooksPath=/dev/null, phòng repo gốc có hook graphify) và
# từ chối đường dẫn ngoài IT_ROOT (bản sao).
# ---------------------------------------------------------------------------
git_in_copy() {
    local dir="$1" real; shift
    real="$(realpath -e "$dir" 2>/dev/null)" || {
        echo "git_in_copy: từ chối (không realpath được): $dir" >&2; return 1; }
    case "$real" in
        "$IT_ROOT"|"$IT_ROOT"/*) ;;
        *) echo "git_in_copy: từ chối đường dẫn ngoài bản sao: $real" >&2; return 1 ;;
    esac
    git -C "$real" -c core.hooksPath=/dev/null \
        -c user.email="it@example.com" -c user.name="it" "$@"
}

# new_git_repo DIR — repo git tối thiểu có một commit.
new_git_repo() {
    local dir="$1"
    mkdir -p "$dir"
    git_in_copy "$dir" init -q -b main
    git_in_copy "$dir" config user.email "it@example.com"
    git_in_copy "$dir" config user.name "it"
    echo "init" > "$dir/README.md"
    git_in_copy "$dir" add -A
    git_in_copy "$dir" commit -qm "init"
}

# commit_file DIR NAME — thêm/sửa file rồi commit trong repo tại DIR.
commit_file() {
    local dir="$1" name="$2"
    mkdir -p "$dir/$(dirname "$name")"
    echo "change $(date +%s%N)" >> "$dir/$name"
    git_in_copy "$dir" add -A
    git_in_copy "$dir" commit -qm "update $name"
}

# strip_remotes DIR — gỡ mọi remote của repo tại DIR và các repo lồng bên
# trong (dùng cho bản sao dự án thật ở các part sau; an toàn khi không có remote).
strip_remotes() {
    local dir="$1" g real
    [ -d "$dir" ] || return 0
    while IFS= read -r g; do
        real="$(dirname "$g")"
        git_in_copy "$real" remote 2>/dev/null | while IFS= read -r r; do
            git_in_copy "$real" remote remove "$r" >/dev/null 2>&1 || true
        done
    done < <(find "$dir" -name .git -prune -print 2>/dev/null)
}

# ---------------------------------------------------------------------------
# Chạy graph-refresh.sh trong môi trường test. Log từng bước vào $IT_ROOT/logs.
# GR_ENV được dựng TRONG grun() (lúc gọi) vì IT_ROOT/IT_WS/CTR chỉ có sau mktemp.
# ---------------------------------------------------------------------------
_gr_env() {
    printf '%s\n' \
        "WORKSPACE_DIR=$IT_WS" \
        "XDG_STATE_HOME=$IT_ROOT/xdg" \
        "HOME=$IT_ROOT/home" \
        "XDG_CONFIG_HOME=$IT_ROOT/xdg-config" \
        "GRAPH_REFRESH_ENV_FILE=$IT_ROOT/fake.env" \
        "GRAPH_CONTAINER=$CTR" \
        "GRAPH_MAX_WORKERS=${GRAPH_IT_WORKERS:-4}" \
        "GRAPH_RETRY_HOURS=0"
}

grun() { # NAME args... -> rc trong $RC, log $IT_ROOT/logs/NAME.{out,err}
    local name="$1"; shift
    env $(_gr_env | tr '\n' ' ') bash "$SCRIPT" "$@" \
        >"$IT_ROOT/logs/$name.out" 2>"$IT_ROOT/logs/$name.err"
    RC=$?
    return "$RC"
}

# grunx NAME KEY=VAL... -- script args... — như grun nhưng thêm biến môi
# trường riêng (vd GRAPH_SHRINK_MAX_PCT, GRAPH_BUILD_TIMEOUT, KILL_AT).
grunx() { # NAME KEY=VAL... -- script args...
    local name="$1"; shift
    local envs=() a
    while [ $# -gt 0 ] && [ "$1" != "--" ]; do envs+=("$1"); shift; done
    [ "${1:-}" = "--" ] && shift
    env $(_gr_env | tr '\n' ' ') ${envs[@]+"${envs[@]}"} bash "$SCRIPT" "$@" \
        >"$IT_ROOT/logs/$name.out" 2>"$IT_ROOT/logs/$name.err"
    RC=$?
    return "$RC"
}

# ---------------------------------------------------------------------------
# Tiện ích đọc trạng thái
# ---------------------------------------------------------------------------
node_count() { # graph.json -> số node (-1 nếu hỏng)
    jq -r 'if (.nodes|type)=="array" then (.nodes|length) else -1 end' "$1" 2>/dev/null || printf '%s' -1
}
graph_sha() { sha256sum "$1" 2>/dev/null | cut -d' ' -f1; }

state_dir_for() { # project abs path -> state dir (khớp project_state_dir)
    printf '%s/projects/p%s\n' "$IT_ROOT/xdg/graph-refresh" \
        "$(printf '%s' "$1" | sha1sum | cut -c1-16)"
}
meta_v() { sed -n "s/^$2=//p" "$1" 2>/dev/null | tail -n1; }

# last_success của dự án (epoch, 0 nếu chưa có)
last_success() {
    local v; v="$(meta_v "$(state_dir_for "$1")/meta.env" last_success)"
    [[ "$v" =~ ^[0-9]+$ ]] && printf '%s' "$v" || printf '0'
}

built_count() { # file out của grun -> số "N dự án được yêu cầu dựng"
    sed -nE 's/.*Xong: ([0-9]+) dự án được yêu cầu dựng.*/\1/p' "$1" | tail -n1
}

now_s() { date +%s.%N; }
elapsed() { awk -v a="$1" -v b="$2" 'BEGIN{printf "%.1f", b-a}'; }

# ===========================================================================
# Bỏ qua sớm
# ===========================================================================
if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
    sed -n '2,30p' "$0" | sed 's/^# \{0,1\}//'
    exit 0
fi
[ "${GRAPH_IT_RUN:-0}" = "1" ] || skip "chưa bật — chạy 'GRAPH_IT_RUN=1 tests/integration.sh'"
command -v docker >/dev/null 2>&1 || skip "không có docker"
command -v git >/dev/null 2>&1 || skip "không có git"
command -v jq >/dev/null 2>&1 || skip "không có jq"
command -v flock >/dev/null 2>&1 || skip "không có flock"
[ -f "$SCRIPT" ] || skip "không thấy graph-refresh.sh ($SCRIPT) — đặt GRAPH_REFRESH_SCRIPT"
docker image inspect "$IMAGE" >/dev/null 2>&1 || skip "không có image $IMAGE"
mkdir -p "$IT_BASE" 2>/dev/null || die "không tạo được $IT_BASE"
FREE_KB="$(df -k --output=avail "$IT_BASE" 2>/dev/null | tail -n1 | tr -d ' ')"
[ "${FREE_KB:-0}" -ge 1048576 ] || die "chỉ còn ${FREE_KB:-?} KiB trống trên $IT_BASE (<1 GiB) — dừng theo yêu cầu an toàn"

sweep_leftovers

IT_ROOT="$(mktemp -d "${IT_BASE}/${IT_PREFIX}.XXXXXX")"
IT_WS="$IT_ROOT/ws"
CTR="${CTR_PREFIX}-$$"
mkdir -p "$IT_WS" "$IT_ROOT/logs" "$IT_ROOT/home" "$IT_ROOT/xdg-config"
: > "$IT_ROOT/fake.env"
trap cleanup EXIT INT TERM

echo "== integration: root=$IT_ROOT image=$IMAGE script=$SCRIPT"
echo "   workers=${GRAPH_IT_WORKERS:-4} retry_hours=0"

# Container graphify tạm: --network none, user 1000:1000, mount ws -> /workspace.
docker run -d --name "$CTR" --network none --user 1000:1000 \
    --label "graph-refresh-it=1" \
    -v "$IT_WS:/workspace" \
    "$IMAGE" sleep infinity >/dev/null \
    || die "không dựng được container tạm $CTR"
# Chờ container sẵn sàng.
for _ in $(seq 1 50); do
    [ "$(docker inspect -f '{{.State.Running}}' "$CTR" 2>/dev/null)" = "true" ] && break
    sleep 0.2
done

# ---------------------------------------------------------------------------
# Fixture 1: dự án chính $IT_WS/proj
#   - repo gốc + repo lồng src/core (.git là DIR) + submodule src/lib (.git FILE)
#   - file .sql (kiểm chứng extra sql của image)
#   - tools/ (để thử giảm node qua .graphifyignore trong ngưỡng)
#   - src/ nhiều file .py (để build đủ lâu cho test timeout)
# ---------------------------------------------------------------------------
PROJ="$IT_WS/proj"
new_git_repo "$PROJ"
# graphify-out/ không được commit vào repo (git add -A trong commit_file).
printf 'graphify-out/\n' > "$PROJ/.gitignore"
mkdir -p "$PROJ/src/db" "$PROJ/tools"
for i in $(seq 1 150); do
    printf 'def f%d():\n    return %d\n' "$i" "$i" > "$PROJ/src/m$i.py"
done
printf 'CREATE TABLE widget (id int, name text);\n' > "$PROJ/src/db/schema.sql"
printf 'ALTER TABLE widget ADD COLUMN note text;\n' > "$PROJ/src/db/v2.sql"
for i in $(seq 1 4); do
    printf 'def t%d():\n    return %d\n' "$i" "$i" > "$PROJ/tools/tool$i.py"
done
# Repo lồng thường (git dir).
new_git_repo "$PROJ/src/core"
printf 'def core_fn():\n    return 1\n' > "$PROJ/src/core/core.py"
printf 'CREATE TABLE core_t (id int);\n' > "$PROJ/src/core/mig.sql"
git_in_copy "$PROJ/src/core" add -A
git_in_copy "$PROJ/src/core" commit -qm "core files"
# Submodule thật: .git là FILE trỏ vào .git/modules của repo gốc.
SUB_SRC="$IT_ROOT/submodule-src"
new_git_repo "$SUB_SRC"
printf 'def lib_fn():\n    return 2\n' > "$SUB_SRC/lib.py"
git_in_copy "$SUB_SRC" add -A
git_in_copy "$SUB_SRC" commit -qm "lib files"
git_in_copy "$PROJ" -c protocol.file.allow=always submodule -q add "$SUB_SRC" src/lib
git_in_copy "$PROJ" add -A
git_in_copy "$PROJ" commit -qm "fixture: nested repo + submodule + sql"
rm -rf "$SUB_SRC"
SD="$(state_dir_for "$PROJ")"

# ---------------------------------------------------------------------------
# S1: dựng lần đầu (--create vì chưa có graphify-out/)
# ---------------------------------------------------------------------------
echo "== S1: dựng lần đầu"
T0="$(now_s)"
grun s1 update --create --project "$PROJ"
RC=$?
T1="$(now_s)"
echo "   TIMING s1_build=$(elapsed "$T0" "$T1")s rc=$RC"
GJ="$PROJ/graphify-out/graph.json"
assert_eq "$RC" "0" "S1 update --create thoát 0"
assert_file "$GJ" "S1 graph.json tồn tại"
N1="$(node_count "$GJ")"
[ "$N1" -gt 0 ] 2>/dev/null && pass "S1 graph.json có $N1 node" || fail "S1 graph.json nodes=$N1"
SR="$(jq -r '.scan_root // empty' "$PROJ/graphify-out/.graphify_build_state.json" 2>/dev/null | head -n1)"
assert_eq "$SR" "/workspace/proj" "S1 scan_root=/workspace/proj"
# .sql phải được quét (extra sql có trong image) -> manifest chứa file .sql
MF="$PROJ/graphify-out/manifest.json"
assert_grep '"src/db/schema.sql"' "$MF" "S1 manifest có src/db/schema.sql (extra sql hoạt động)"
assert_grep '"src/core/mig.sql"' "$MF" "S1 manifest có src/core/mig.sql (repo lồng được quét)"
# Không được có cảnh báo thiếu dependency trong log dựng
BLOG="$SD/logs/attempt1.log"
[ -f "$BLOG" ] || BLOG="$SD/build.log"
assert_nogrep '\(#1745\)|dependency is missing|dependency failed to load' "$BLOG" \
    "S1 log dựng không có cảnh báo thiếu dependency"
LS1="$(last_success "$PROJ")"
[ "$LS1" -gt 0 ] && pass "S1 meta last_success đã ghi" || fail "S1 thiếu last_success"
SHA_S6=""   # sha graph.json mốc "đồ thị tốt" sau S6, dùng cho S8/S9

# ---------------------------------------------------------------------------
# S2: không đổi gì -> không dựng
# ---------------------------------------------------------------------------
echo "== S2: không đổi -> bỏ qua"
grun s2 update
RC=$?
assert_eq "$RC" "0" "S2 update thoát 0"
assert_eq "$(built_count "$IT_ROOT/logs/s2.out")" "0" "S2 không dựng dự án nào"
assert_grep 'đồ thị đã mới nhất' "$IT_ROOT/logs/s2.err" "S2 báo đồ thị đã mới nhất"
assert_eq "$(last_success "$PROJ")" "$LS1" "S2 last_success không đổi"

# ---------------------------------------------------------------------------
# S3: commit trong repo LỒNG src/core -> dựng lại
# ---------------------------------------------------------------------------
echo "== S3: commit ở repo lồng"
commit_file "$PROJ/src/core" "core_extra.py"
grun s3 update
RC=$?
assert_eq "$RC" "0" "S3 update thoát 0"
assert_eq "$(built_count "$IT_ROOT/logs/s3.out")" "1" "S3 dựng lại sau commit repo lồng"
# last_success chỉ có độ phân giải 1 giây và build nhỏ có thể <1s -> so >=,
# built_count ở trên mới là tín hiệu dựng lại thật sự.

# ---------------------------------------------------------------------------
# S4: commit trong SUBMODULE src/lib -> dựng lại
# ---------------------------------------------------------------------------
echo "== S4: commit ở submodule"
commit_file "$PROJ/src/lib" "lib_extra.py"
grun s4 update
RC=$?
assert_eq "$RC" "0" "S4 update thoát 0"
assert_eq "$(built_count "$IT_ROOT/logs/s4.out")" "1" "S4 dựng lại sau commit submodule"

# ---------------------------------------------------------------------------
# S5: commit ở repo gốc + đổi nhánh (HEAD về commit cũ rồi về lại main)
# ---------------------------------------------------------------------------
echo "== S5: commit repo gốc và đổi nhánh"
commit_file "$PROJ" "root_file.py"
grun s5a update
RC=$?
assert_eq "$RC" "0" "S5a update thoát 0"
assert_eq "$(built_count "$IT_ROOT/logs/s5a.out")" "1" "S5a dựng lại sau commit repo gốc"

# Đổi sang nhánh side trỏ commit trước (HEAD khác, không commit mới).
git_in_copy "$PROJ" checkout -qb side HEAD~1
RC=$?
assert_eq "$RC" "0" "S5 checkout -b side"
grun s5b update
RC=$?
assert_eq "$RC" "0" "S5b update thoát 0"
assert_eq "$(built_count "$IT_ROOT/logs/s5b.out")" "1" "S5b dựng lại sau đổi nhánh"
git_in_copy "$PROJ" checkout -q main
RC=$?
assert_eq "$RC" "0" "S5 checkout về main"
grun s5c update
RC=$?
assert_eq "$RC" "0" "S5c update thoát 0"
assert_eq "$(built_count "$IT_ROOT/logs/s5c.out")" "1" "S5c dựng lại sau khi về main"

# ---------------------------------------------------------------------------
# S6: thêm .graphifyignore loại tools/ -> giảm node TRONG ngưỡng -> chấp nhận
# ---------------------------------------------------------------------------
echo "== S6: ignore trong ngưỡng"
N_BEFORE="$(node_count "$GJ")"
printf 'tools/\n' > "$PROJ/.graphifyignore"
git_in_copy "$PROJ" add -A
git_in_copy "$PROJ" commit -qm "ignore tools"
grun s6 update
RC=$?
T6="$(now_s)"
echo "   TIMING s6_ignore=$(elapsed "$T1" "$T6")s rc=$RC"
assert_eq "$RC" "0" "S6 update thoát 0 (giảm node trong ngưỡng)"
assert_eq "$(built_count "$IT_ROOT/logs/s6.out")" "1" "S6 có dựng"
N_AFTER="$(node_count "$GJ")"
[ "$N_AFTER" -ge 0 ] && [ "$N_AFTER" -lt "$N_BEFORE" ] \
    && pass "S6 node giảm $N_BEFORE -> $N_AFTER" \
    || fail "S6 node không giảm như mong ($N_BEFORE -> $N_AFTER)"
# Ngưỡng: (old-new)*100 <= 10*old
if [ "$N_AFTER" -ge 0 ] && [ "$N_BEFORE" -gt 0 ]; then
    DROP_OK=$(( (N_BEFORE - N_AFTER) * 100 <= 10 * N_BEFORE ))
    [ "$DROP_OK" = 1 ] && pass "S6 mức giảm ${N_BEFORE}->${N_AFTER} nằm trong ngưỡng 10%" \
        || fail "S6 mức giảm vượt ngưỡng 10% mà vẫn được chấp nhận"
fi
# Ghi nhận graphify có tự từ chối rồi script --force hay không (so với mock).
if grep -rlq 'Refusing to overwrite' "$SD/logs/" 2>/dev/null; then
    note "S6: graphify thật từ chối ghi -> script đã thử --force (khớp hợp đồng mock shrink-refused)"
    grep -rhE 'new graph has [0-9]+ nodes but existing graph\.json has [0-9]+' "$SD/logs/" | head -n1 \
        | sed 's/^/   refusal-msg: /'
else
    note "S6: graphify chấp nhận giảm node trực tiếp (không qua refusal)"
fi
SHA_S6="$(graph_sha "$GJ")"
[ -n "$SHA_S6" ] && pass "S6 graph.json mới hợp lệ" || fail "S6 không đọc được graph.json"

# ---------------------------------------------------------------------------
# S7: ignore gần hết code + ngưỡng 1% -> TỪ CHỐI, graph.json cũ nguyên vẹn
# ---------------------------------------------------------------------------
echo "== S7: giảm node vượt ngưỡng -> từ chối"
printf 'tools/\nsrc/\n' > "$PROJ/.graphifyignore"
git_in_copy "$PROJ" add -A
git_in_copy "$PROJ" commit -qm "ignore almost all"
grunx s7 GRAPH_SHRINK_MAX_PCT=1 -- update
RC=$?
assert_ne "$RC" "0" "S7 update thoát khác 0 khi giảm vượt ngưỡng"
assert_eq "$(built_count "$IT_ROOT/logs/s7.out")" "0" "S7 không tính là dựng thành công"
assert_eq "$(graph_sha "$GJ")" "$SHA_S6" "S7 graph.json giữ nguyên bản trước (khôi phục đúng)"
LR="$(meta_v "$SD/meta.env" last_result)"
assert_eq "$LR" "error" "S7 meta last_result=error"
LE="$(meta_v "$SD/meta.env" last_error)"
case "$LE" in
    *ngưỡng*|*thiếu*|*dependency*) pass "S7 last_error mô tả rõ lý do" ;;
    *) fail "S7 last_error không rõ lý do: $LE" ;;
esac
assert_file "$SD/prev/graphify-out/graph.json" "S7 có bản prev để khôi phục"
# Đối chiếu mẫu refusal của graphify THẬT với regex mà mock docker giả lập.
if grep -rlq 'Refusing to overwrite' "$SD/logs/" 2>/dev/null \
    && grep -rhqE 'new graph has [0-9]+ nodes but existing graph\.json has [0-9]+' "$SD/logs/" 2>/dev/null; then
    pass "S7 refusal thật khớp mẫu 'new graph has N nodes but existing graph.json has M. Refusing to overwrite' (mock fidelity)"
else
    note "S7: KHÔNG thấy refusal kèm số node — graphify có thể đã ghi đè hoặc báo khác; xem $SD/logs"
    grep -rh 'Refusing\|rebuild\|nodes' "$SD/logs/attempt1.log" 2>/dev/null | tail -n5 | sed 's/^/   log: /'
fi

# S7b: trả .graphifyignore về 'tools/' (trạng thái S6) — nếu không mọi lần
# dựng sau đều ra đồ thị ~2 node và bị từ chối đúng ngưỡng, che các test sau.
printf 'tools/\n' > "$PROJ/.graphifyignore"
git_in_copy "$PROJ" add -A
git_in_copy "$PROJ" commit -qm "restore ignore tools only"

# ---------------------------------------------------------------------------
# S8: ép timeout -> graphify bị giết giữa chừng, không còn tiến trình trong
# container, trạng thái ghi lỗi rõ ràng.
# Dựng lần ĐẦU trên dự án 800 file: incremental build vài file có thể <1s
# (timeout=1 là mức tối thiểu) nên phải dùng first-build đầy đủ để chắc chắn
# graphify còn chạy khi timeout nổ. Dự án này bị xoá ngay sau test để các
# update sau không phải dựng lại.
# ---------------------------------------------------------------------------
echo "== S8: ép timeout"
BIG="$IT_WS/big"
new_git_repo "$BIG"
printf 'graphify-out/\n' > "$BIG/.gitignore"
mkdir -p "$BIG/src"
for i in $(seq 1 800); do
    printf 'def g%d():\n    return %d\n' "$i" "$i" > "$BIG/src/g$i.py"
done
git_in_copy "$BIG" add -A
git_in_copy "$BIG" commit -qm "big fixture"
BSD="$(state_dir_for "$BIG")"
grunx s8 GRAPH_BUILD_TIMEOUT=1 -- update --create --project "$BIG"
RC=$?
assert_ne "$RC" "0" "S8 update thoát khác 0 khi hết giờ"
LR="$(meta_v "$BSD/meta.env" last_result)"
assert_eq "$LR" "error" "S8 meta last_result=error"
# graph.json (nếu có) không được là đồ thị hợp lệ được chấp nhận.
BN="$(node_count "$BIG/graphify-out/graph.json" 2>/dev/null)"
if [ -f "$BIG/graphify-out/graph.json" ] && [ "$BN" -gt 0 ] 2>/dev/null; then
    fail "S8 graph.json hợp lệ ($BN node) dù build bị timeout"
else
    pass "S8 không có graph.json hợp lệ sau timeout"
fi
# Không còn tiến trình graphify nào trong container tạm.
LEFT="$(docker exec "$CTR" sh -c 'n=0; for d in /proc/[0-9]*; do c=$(cat $d/comm 2>/dev/null); [ "$c" = python3 ] || [ "$c" = python ] || continue; tr "\0" " " < $d/cmdline 2>/dev/null | grep -q graphify && n=$((n+1)); done; echo $n' 2>/dev/null || echo "err")"
assert_eq "$LEFT" "0" "S8 không còn tiến trình graphify trong container (thấy '$LEFT')"
rm -rf "$BIG"   # gỡ dự án big: update sau không phải dựng lại nó

# ---------------------------------------------------------------------------
# S9: kill -9 giữa chừng -> lần update sau phục hồi, đồ thị cũ hoặc mới hợp lệ
# ---------------------------------------------------------------------------
echo "== S9: kill giữa chừng (GRAPH_REFRESH_KILL_AT=post-build)"
commit_file "$PROJ" "kill_probe.txt"
grunx s9kill GRAPH_REFRESH_KILL_AT=post-build -- update
RC=$?
# Script bị kill -9 -> rc 137; chấp nhận cả thoát bất thường miễn graphify-out còn nguyên.
echo "   kill-run rc=$RC (kỳ vọng 137)"
[ -f "$SD/inflight" ] && note "S9 inflight còn sót (đúng — chờ recover)" \
    || note "S9 không thấy inflight (có thể đã qua điểm kill)"
sleep 2
grun s9 update
RC=$?
assert_eq "$RC" "0" "S9 update sau kill thoát 0 (recover + dựng lại)"
[ ! -f "$SD/inflight" ] && pass "S9 không còn inflight sau recover" \
    || fail "S9 vẫn còn inflight"
N9="$(node_count "$GJ")"
[ "$N9" -gt 0 ] 2>/dev/null && pass "S9 graph.json hợp lệ ($N9 node)" \
    || fail "S9 graph.json hỏng/thiếu (nodes=$N9)"
LR="$(meta_v "$SD/meta.env" last_result)"
assert_eq "$LR" "ok" "S9 last_result=ok sau recover+dựng"

# ---------------------------------------------------------------------------
# S10: mẫu .graphifyignore '/data/' vs 'data/' — so sánh trên fixture riêng
# ---------------------------------------------------------------------------
echo "== S10: /data/ chỉ loại ở gốc, data/ loại mọi cấp"
PAT="$IT_WS/pat"
new_git_repo "$PAT"
printf 'graphify-out/\n' > "$PAT/.gitignore"
mkdir -p "$PAT/src" "$PAT/data" "$PAT/pkg/data" "$PAT/a/b/data"
printf 'def z():\n    return 1\n' > "$PAT/src/z.py"
printf 'def x():\n    return 1\n' > "$PAT/data/x.py"
printf 'def y():\n    return 1\n' > "$PAT/pkg/data/y.py"
printf 'def w():\n    return 1\n' > "$PAT/a/b/data/w.py"
printf '/data/\n' > "$PAT/.graphifyignore"
git_in_copy "$PAT" add -A
git_in_copy "$PAT" commit -qm "pattern fixture /data/"
grun s10a update --create --project "$PAT"
RC=$?
assert_eq "$RC" "0" "S10a update thoát 0"
PMF="$PAT/graphify-out/manifest.json"
assert_file "$PMF" "S10a manifest tồn tại"
if [ -s "$PMF" ]; then
    # Kỳ vọng với '/data/': root data/ bị loại, pkg/data và a/b/data vẫn quét.
    MKEYS="$(jq -r 'keys[]' "$PMF" 2>/dev/null | sort)"
    echo "$MKEYS" | sed 's/^/   scanned: /'
    echo "$MKEYS" | grep -qx 'data/x.py' \
        && fail "S10a '/data/' vẫn quét data/x.py ở gốc (mẫu không neo gốc?)" \
        || pass "S10a '/data/' loại data/x.py ở gốc"
    echo "$MKEYS" | grep -qx 'pkg/data/y.py' \
        && pass "S10a '/data/' vẫn quét pkg/data/y.py (đúng: chỉ gốc)" \
        || fail "S10a '/data/' loại cả pkg/data/y.py (sai ngữ nghĩa)"
    echo "$MKEYS" | grep -qx 'a/b/data/w.py' \
        && pass "S10a '/data/' vẫn quét a/b/data/w.py" \
        || fail "S10a '/data/' loại cả a/b/data/w.py (sai ngữ nghĩa)"
else
    fail "S10a manifest thiếu/rỗng — không so được mẫu '/data/'"
fi
# Đổi sang 'data/' (không neo) -> mọi cấp đều bị loại. Fixture nhỏ nên mức
# giảm vượt ngưỡng 10% — dùng --accept-shrink (chỉ với --project) để build
# được chấp nhận và manifest cập nhật, qua đó quan sát ngữ nghĩa mẫu thật.
printf 'data/\n' > "$PAT/.graphifyignore"
git_in_copy "$PAT" add -A
git_in_copy "$PAT" commit -qm "pattern fixture data/"
grun s10b update --project "$PAT" --accept-shrink
RC=$?
assert_eq "$RC" "0" "S10b update --accept-shrink thoát 0"
if [ -s "$PMF" ]; then
    MKEYS="$(jq -r 'keys[]' "$PMF" 2>/dev/null | sort)"
    echo "$MKEYS" | sed 's/^/   scanned: /'
    echo "$MKEYS" | grep -q 'data/' \
        && fail "S10b 'data/' vẫn quét file trong thư mục data (mọi cấp)" \
        || pass "S10b 'data/' loại mọi thư mục data ở mọi cấp"
    echo "$MKEYS" | grep -qx 'src/z.py' \
        && pass "S10b 'data/' vẫn quét src/z.py" \
        || fail "S10b 'data/' loại nhầm src/z.py"
else
    fail "S10b manifest thiếu/rỗng — không so được mẫu 'data/'"
fi

# ---------------------------------------------------------------------------
# S11: hai tiến trình update cùng lúc -> chỉ một dựng
# ---------------------------------------------------------------------------
echo "== S11: chạy chồng"
commit_file "$PROJ" "concurrency_probe.py"
grun s11a update &
BGPID=$!
sleep 0.4
grun s11b update
RC2=$?
wait $BGPID; RC1=$?
echo "   run1 rc=$RC1 built=$(built_count "$IT_ROOT/logs/s11a.out") | run2 rc=$RC2 built=$(built_count "$IT_ROOT/logs/s11b.out")"
B1="$(built_count "$IT_ROOT/logs/s11a.out")"; B2="$(built_count "$IT_ROOT/logs/s11b.out")"
TOTAL=$(( ${B1:-0} + ${B2:-0} ))
[ "$TOTAL" -le 1 ] && pass "S11 tổng số lần dựng = $TOTAL (<=1)" \
    || fail "S11 hai tiến trình cùng dựng ($B1 + $B2)"
[ "$RC1" = 0 ] && [ "$RC2" = 0 ] && pass "S11 cả hai update thoát 0" \
    || fail "S11 có update thoát lỗi (rc1=$RC1 rc2=$RC2)"
if grep -q 'tiến trình graph-refresh khác' "$IT_ROOT/logs/s11b.err" \
    || grep -q 'đồ thị đã mới nhất' "$IT_ROOT/logs/s11b.err"; then
    pass "S11 tiến trình sau báo bận hoặc đã mới nhất"
else
    note "S11 run2 err: $(tail -n2 "$IT_ROOT/logs/s11b.err" | tr '\n' ' ')"
fi

# ---------------------------------------------------------------------------
# S12: graphify TREO (giả lập bằng script ngủ 60s có tiến trình con) -> host phải
# dừng được, kể cả khi AppArmor chặn `timeout` trong container; và khoá dựng
# phải trống ngay sau đó.
# ---------------------------------------------------------------------------
echo "== S12: graphify treo, host dừng"
printf '#!/bin/sh\nsleep 60 & sleep 60\n' > "$IT_ROOT/graphify-stuck"
chmod 755 "$IT_ROOT/graphify-stuck"
mkdir -p "$IT_ROOT/ws2"
new_git_repo "$IT_ROOT/ws2/stuck"
CTR2="$CTR-stuck"
docker run -d --name "$CTR2" --network none --user 1000:1000 \
    --label "graph-refresh-it=1" -v "$IT_ROOT/ws2:/workspace" \
    -v "$IT_ROOT/graphify-stuck:/usr/local/bin/graphify:ro" \
    "$IMAGE" sleep infinity >/dev/null || die "không dựng được $CTR2"
T0="$(now_s)"
grunx s12 GRAPH_BUILD_TIMEOUT=2 "GRAPH_CONTAINER=$CTR2" "WORKSPACE_DIR=$IT_ROOT/ws2" \
    -- update --create --project "$IT_ROOT/ws2/stuck"
RC=$?
S12_T="$(elapsed "$T0" "$(now_s)")"
echo "   TIMING s12=${S12_T}s rc=$RC"
assert_ne "$RC" "0" "S12 update thoát khác 0"
awk -v t="$S12_T" 'BEGIN{exit !(t<20)}' && pass "S12 dừng sau ${S12_T}s (<20s, không chờ hết 60s)" \
    || fail "S12 mất ${S12_T}s — không dừng được graphify treo"
LEFT="$(docker exec "$CTR2" sh -c 'n=0; for d in /proc/[0-9]*; do case "$(tr "\0" " " <$d/cmdline 2>/dev/null)" in "sleep 60 "*) n=$((n+1));; esac; done; echo $n')"
assert_eq "$LEFT" "0" "S12 không còn tiến trình con của lần dựng"
docker exec "$CTR2" flock -n /tmp/.graphify-refresh.lock true \
    && pass "S12 khoá dựng đã nhả" || fail "S12 khoá dựng vẫn bị giữ"
docker rm -f "$CTR2" >/dev/null 2>&1

# ---------------------------------------------------------------------------
# Tổng kết
# ---------------------------------------------------------------------------
echo "=================================================="
echo "integration: $TESTS_RUN kiểm tra, $TESTS_FAIL lỗi"
[ "$TESTS_FAIL" = 0 ]
