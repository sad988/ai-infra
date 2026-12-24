#!/usr/bin/env bash
# tests/lib.sh — helper dùng chung cho các test của graph-refresh.sh.
# Mọi test tự tạo kho dữ liệu trong mktemp; KHÔNG ghi vào /home/longnp/projects,
# KHÔNG gọi docker compose, KHÔNG đọc .env thật (script chỉ đọc .env của repo,
# và repo không có .env trong test).

TESTS_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$TESTS_DIR/.." && pwd)"
SCRIPT="$REPO_ROOT/graph-refresh.sh"
MOCKBIN="$TESTS_DIR/mockbin"

# setup_env: tạo thư mục tạm, trỏ WORKSPACE_DIR/XDG_STATE_HOME vào đó,
# đưa docker giả vào đầu PATH, tạo sẵn file log cho docker giả.
# Gọi trong mỗi test; trả về qua biến toàn cục $T.
setup_env() {
    T="$(mktemp -d "${TMPDIR:-/tmp}/graph-refresh-test.XXXXXX")"
    export T
    export WORKSPACE_DIR="$T/ws"
    export XDG_STATE_HOME="$T/xdg"
    # HOME + XDG_CONFIG_HOME cũng phải trỏ vào thư mục tạm: 'timer install/
    # uninstall' mặc định ghi vào ~/.config/systemd/user — không được để test
    # đụng unit thật của người dùng (systemctl là mock nên timer thật không
    # được tắt đúng cách).
    export HOME="$T/home"
    export XDG_CONFIG_HOME="$T/xdg-config"
    mkdir -p "$HOME" "$XDG_CONFIG_HOME"
    export GRAPH_MOCK_LOG="$T/docker.log"
    export GRAPH_MOCK_STATE_DIR="$T/mockstate"
    export COPY_ROOT="$T"          # phạm vi cho phép của git_in_copy()
    # .env giả riêng cho test: không bao giờ đọc .env thật của checkout.
    export GRAPH_REFRESH_ENV_FILE="$T/fake.env"
    : > "$GRAPH_REFRESH_ENV_FILE"
    export GRAPHIFY_MOCK_SCENARIO="${GRAPHIFY_MOCK_SCENARIO:-ok}"
    export GRAPH_MOCK_SLOW="${GRAPH_MOCK_SLOW:-3}"
    mkdir -p "$WORKSPACE_DIR" "$GRAPH_MOCK_STATE_DIR" "$T/bin"
    : > "$GRAPH_MOCK_LOG"
    export PATH="$MOCKBIN:$PATH"
    cleanup_env() { chmod -R u+rwx "$T" 2>/dev/null; rm -rf "$T"; }
    trap cleanup_env EXIT
}

# git_in_copy DIR args... — mọi lệnh git trong bản sao/thư mục test đều đi qua
# đây: tắt hook (core.hooksPath=/dev/null) và từ chối đường dẫn ngoài COPY_ROOT.
git_in_copy() {
    local dir="$1"; shift
    case "$dir" in
        "$COPY_ROOT"/*|"$COPY_ROOT") ;;
        *) echo "git_in_copy: từ chối đường dẫn ngoài bản sao: $dir" >&2; return 1 ;;
    esac
    # -c user.*: repo 'git init' trần (không config riêng) vẫn commit được
    # kể cả khi HOME trỏ thư mục tạm không có ~/.gitconfig.
    git -C "$dir" -c core.hooksPath=/dev/null \
        -c user.email="test@example.com" -c user.name="Test" "$@"
}

# new_git_repo DIR — tạo repo git có một commit (dùng cho repo gốc và repo lồng).
new_git_repo() {
    local dir="$1"
    mkdir -p "$dir"
    git_in_copy "$dir" init -q -b main
    git_in_copy "$dir" config user.email "test@example.com"
    git_in_copy "$dir" config user.name "Test"
    echo "init" > "$dir/README.md"
    git_in_copy "$dir" add -A
    git_in_copy "$dir" commit -qm "init"
}

# new_project NAME — tạo dự án trong WORKSPACE_DIR: repo gốc + graphify-out/.
# graph.json giả theo định dạng thật: "nodes" là MẢNG, khoá "links".
# Trả về đường dẫn dự án trong $NEW_PROJECT_DIR.
new_project() {
    local name="$1"
    NEW_PROJECT_DIR="$WORKSPACE_DIR/$name"
    new_git_repo "$NEW_PROJECT_DIR"
    mkdir -p "$NEW_PROJECT_DIR/graphify-out"
    jq -n '{nodes:[range(400)|{id:.}], links:[], project:"fixture"}' \
        > "$NEW_PROJECT_DIR/graphify-out/graph.json"
    printf '{"files":[]}\n' > "$NEW_PROJECT_DIR/graphify-out/manifest.json"
}

# add_nested_repo PROJECT_DIR REL — thêm repo git lồng (git thường, .git là dir).
add_nested_repo() {
    local proj="$1" rel="$2"
    new_git_repo "$proj/$rel"
}

# add_submodule PROJECT_DIR REL — thêm submodule thật: clone repo khác vào trong,
# .git của nó là FILE trỏ vào .git/modules của repo gốc.
add_submodule() {
    local proj="$1" rel="$2" src="$T/submodule-src-$RANDOM"
    new_git_repo "$src"
    git_in_copy "$proj" -c protocol.file.allow=always submodule -q add "$src" "$rel" 2>/dev/null \
        || git_in_copy "$proj" -c protocol.file.allow=always submodule add "$src" "$rel"
    rm -rf "$src"
}

commit_file() { # DIR NAME — tạo/sửa file rồi commit trong repo tại DIR
    local dir="$1" name="$2"
    echo "change $(date +%s%N)" >> "$dir/$name"
    git_in_copy "$dir" add -A
    git_in_copy "$dir" commit -qm "update $name"
}

# assert_* — trả về exit code, in PASS/FAIL
TESTS_RUN=0 TESTS_FAIL=0
_t() { TESTS_RUN=$((TESTS_RUN+1)); }
pass() { _t; echo "  ✅ $1"; }
fail() { _t; echo "  ❌ $1"; TESTS_FAIL=$((TESTS_FAIL+1)); }
assert_eq() { # GOT WANT LABEL
    if [ "$1" = "$2" ]; then pass "$3"; else fail "$3 (mong '$2', thực tế '$1')"; fi
}
assert_ne() { # GOT WANT-NOT LABEL
    if [ "$1" != "$2" ]; then pass "$3"; else fail "$3 (không mong '$2', thực tế '$1')"; fi
}
assert_file() { # PATH LABEL — file tồn tại
    if [ -f "$1" ]; then pass "$2"; else fail "$2 (thiếu $1)"; fi
}
assert_no_file() {
    if [ ! -e "$1" ]; then pass "$2"; else fail "$2 ($1 vẫn tồn tại)"; fi
}
assert_grep() { # PATTERN(PCRE) FILE LABEL
    if grep -qP -e "$1" "$2" 2>/dev/null; then pass "$3"; else fail "$3 (không thấy '$1' trong $2)"; fi
}
assert_nogrep() {
    if ! grep -qP -e "$1" "$2" 2>/dev/null; then pass "$3"; else fail "$3 (thấy '$1' trong $2)"; fi
}
assert_cmd_ok() { # chạy lệnh, mong exit 0
    local desc="$1"; shift
    if "$@" >/dev/null 2>&1; then pass "$desc"; else fail "$desc (lệnh thoát khác 0: $*)"; fi
}
assert_cmd_fail() {
    local desc="$1"; shift
    if "$@" >/dev/null 2>&1; then fail "$desc (lệnh thoát 0)"; else pass "$desc"; fi
}

# state_dir_for DIR — thư mục state của dự án (khớp project_state_dir trong script).
state_dir_for() {
    printf '%s/projects/p%s\n' "$XDG_STATE_HOME/graph-refresh" \
        "$(printf '%s' "$1" | sha1sum | cut -c1-16)"
}

# graph_nodes FILE — số node trong graph.json giả (mảng), -1 nếu không đọc được.
graph_nodes() {
    jq -r 'if (.nodes|type)=="array" then (.nodes|length) else -1 end' "$1" 2>/dev/null || printf '%s' -1
}

# run_update [args...] — chạy graph-refresh.sh update trong môi trường test.
run_update() {
    bash "$SCRIPT" update "$@" >"$T/update.out" 2>"$T/update.err"
}

# docker_calls — số lần docker giả được gọi
docker_calls() { grep -c '^docker' "$GRAPH_MOCK_LOG" 2>/dev/null || true; }
# graphify_calls — số lần docker giả nhận lệnh graphify update/label
# (tránh nhầm với tên container 'graphify-server' trong cùng dòng log)
graphify_calls() { grep -cE 'graphify (update|label)' "$GRAPH_MOCK_LOG" 2>/dev/null || true; }

summary() {
    echo "  → $TESTS_RUN kiểm tra, $TESTS_FAIL lỗi"
    [ "$TESTS_FAIL" = 0 ]
}
