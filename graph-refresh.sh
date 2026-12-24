#!/usr/bin/env bash
# graph-refresh.sh — Cập nhật định kỳ đồ thị Graphify cho mọi dự án trong WORKSPACE_DIR.
#
# Đồ thị được dựng lại khi HEAD của repo gốc hoặc bất kỳ repo git lồng nào (kể cả
# submodule) thay đổi so với lần dựng thành công trước. Việc dựng chỉ chạy bên trong
# container graphify-server (docker exec) để có đủ tree-sitter và một scan_root duy nhất.
#
# Lệnh:
#   update     [--project DIR] [--create] [--always] [--wait] [--accept-shrink]
#   status     [--project DIR] [--porcelain]
#   restore    --project DIR [--wait]
#   timer      install|uninstall
#   lock-path
#
# Cấu hình (theo thứ tự: biến môi trường -> .env -> mặc định):
#   WORKSPACE_DIR          (bắt buộc, không có mặc định)
#   GRAPH_SHRINK_MAX_PCT   mặc định 10    — ngưỡng % giảm node tối đa
#   GRAPH_BUILD_TIMEOUT    mặc định 1800  — giây, giới hạn một lần dựng
#   GRAPH_STALE_HOURS      mặc định 24    — ngưỡng "đồ thị cũ" trong lệnh status
#   GRAPH_RETRY_HOURS      mặc định 6     — chờ sau lần dựng lỗi mới thử lại
#   GRAPH_MAX_WORKERS      mặc định 4     — truyền vào container thành GRAPHIFY_MAX_WORKERS
#   GRAPH_CONTAINER        mặc định graphify-server
#   GRAPH_CONTAINER_LOCK_WAIT mặc định 300 — giây chờ khoá dựng trong container
#
# Trạng thái mỗi dự án nằm ở ${XDG_STATE_HOME:-~/.local/state}/graph-refresh/,
# KHÔNG nằm trong graphify-out/ để không bị chính đồ thị quét nhầm.
set -euo pipefail

# --- Vị trí hạ tầng: thư mục chứa chính script này (theo được cả symlink) ---
INFRA_DIR="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
# GRAPH_REFRESH_ENV_FILE cho phép test trỏ sang file .env giả, không đụng .env thật.
ENV_FILE="${GRAPH_REFRESH_ENV_FILE:-$INFRA_DIR/.env}"

# GRAPH_REFRESH_ERR_RC: mã thoát của die() — status dùng 2 cho lỗi tham số/cấu hình.
GRAPH_REFRESH_ERR_RC=1
die() { echo "❌ $*" >&2; exit "$GRAPH_REFRESH_ERR_RC"; }
info() { echo "ℹ️  $*"; }
ok() { echo "✅ $*"; }
warn() { echo "⚠️  $*" >&2; }

# Đọc KEY từ .env (lấy dòng cuối, bỏ cặp nháy bao ngoài). .env chỉ gồm KEY=VALUE,
# không chú thích cuối dòng. File có thể chưa tồn tại (test không cần .env).
env_get() {
    [ -f "$ENV_FILE" ] || return 0
    sed -n -E "s/^$1=(.*)$/\1/p" "$ENV_FILE" | tail -n1 | sed -E "s/^\"(.*)\"$/\1/; s/^'(.*)'$/\1/"
}

# cfg_get KEY [default]: biến môi trường -> .env -> mặc định.
cfg_get() {
    local key="$1" def="${2-}" val=""
    val="${!key:-}"
    [ -n "$val" ] || val="$(env_get "$key")"
    printf '%s' "${val:-$def}"
}

# ============================================================================
# Cấu hình
# ============================================================================
load_config() {
    WORKSPACE_DIR="$(cfg_get WORKSPACE_DIR)"
    [ -n "$WORKSPACE_DIR" ] && [ -d "$WORKSPACE_DIR" ] \
        || die "WORKSPACE_DIR chưa được đặt hoặc không phải thư mục tồn tại (đặt trong môi trường hoặc $ENV_FILE)."
    WORKSPACE_DIR="$(cd "$WORKSPACE_DIR" && pwd -P)"

    GRAPH_SHRINK_MAX_PCT="$(cfg_get GRAPH_SHRINK_MAX_PCT 10)"
    GRAPH_BUILD_TIMEOUT="$(cfg_get GRAPH_BUILD_TIMEOUT 1800)"
    GRAPH_STALE_HOURS="$(cfg_get GRAPH_STALE_HOURS 24)"
    GRAPH_RETRY_HOURS="$(cfg_get GRAPH_RETRY_HOURS 6)"
    GRAPH_MAX_WORKERS="$(cfg_get GRAPH_MAX_WORKERS 4)"
    GRAPH_CONTAINER="$(cfg_get GRAPH_CONTAINER graphify-server)"
    GRAPH_CONTAINER_LOCK_WAIT="$(cfg_get GRAPH_CONTAINER_LOCK_WAIT 300)"
    local k
    for k in GRAPH_SHRINK_MAX_PCT GRAPH_BUILD_TIMEOUT GRAPH_STALE_HOURS GRAPH_RETRY_HOURS \
             GRAPH_MAX_WORKERS GRAPH_CONTAINER_LOCK_WAIT; do
        [[ "${!k}" =~ ^[0-9]+$ ]] || die "$k='${!k}' không phải số nguyên không âm (kiểm tra biến môi trường hoặc $ENV_FILE)."
        # Chuẩn hoá số 0 đứng đầu ('08' -> 8): bash hiểu '08' là bát phân và lỗi số học.
        printf -v "$k" '%s' "$((10#${!k}))"
    done
    # timeout=0 tắt giới hạn thời gian, workers=0 vô nghĩa, lock-wait=0 không chờ được.
    for k in GRAPH_BUILD_TIMEOUT GRAPH_MAX_WORKERS GRAPH_CONTAINER_LOCK_WAIT; do
        [ "${!k}" -ge 1 ] || die "$k='${!k}' phải là số nguyên dương (kiểm tra biến môi trường hoặc $ENV_FILE)."
    done
    [ -n "$GRAPH_CONTAINER" ] || die "GRAPH_CONTAINER rỗng."

    STATE_ROOT="${XDG_STATE_HOME:-$HOME/.local/state}/graph-refresh"
    mkdir -p "$STATE_ROOT"
}

# Thư mục trạng thái của một dự án (khoá theo đường dẫn tuyệt đối, tránh trùng tên).
project_state_dir() {
    local hash
    hash="$(printf '%s' "$1" | sha1sum | cut -c1-16)"
    printf '%s/projects/p%s\n' "$STATE_ROOT" "$hash"
}

# STATE_ROOT cần có sẵn trước load_config để đặt đường dẫn khoá toàn cục.
STATE_ROOT="${XDG_STATE_HOME:-$HOME/.local/state}/graph-refresh"
GLOBAL_LOCK="$STATE_ROOT/.graph-refresh.lock"
CONTAINER_LOCK="/tmp/.graphify-refresh.lock"
# flock -E: mã thoát riêng khi hết giờ chờ khoá dựng trong container.
CONTAINER_LOCK_BUSY_RC=75

# ============================================================================
# Tìm dự án: thư mục chứa graphify-out/ trong WORKSPACE_DIR, độ sâu giới hạn,
# dừng đi sâu khi đã gặp một dự án (dự án lồng trong dự án không tính riêng).
# ============================================================================
SCAN_MAX_DEPTH=6

# In các dự án tìm được ra stdout; trả về mã thoát của find (khác 0 khi có thư
# mục không đọc được — stderr của find đi thẳng ra stderr của script).
discover_projects() {
    local sdir frc dir inside p
    local -a accepted=()
    sdir="$(mktemp -d)"
    find "$WORKSPACE_DIR" -mindepth 1 -maxdepth $((SCAN_MAX_DEPTH + 1)) \
        \( -name .git -o -name node_modules -o -name '.*' \) -prune -o \
        -type d -name graphify-out -print >"$sdir/list" 2>"$sdir/err"
    frc=$?
    [ -s "$sdir/err" ] && cat "$sdir/err" >&2
    sed 's|/graphify-out$||' "$sdir/list" | LC_ALL=C sort > "$sdir/sorted"
    while IFS= read -r dir; do
        [ -n "$dir" ] || continue
        # Bỏ dự án nằm bên trong một dự án đã chấp nhận trước đó
        # (đầu ra đã sort nên thư mục cha luôn đứng trước con).
        inside=0
        for p in ${accepted[@]+"${accepted[@]}"}; do
            case "$dir/" in "$p/"*) inside=1; break ;; esac
        done
        [ "$inside" = 0 ] || continue
        printf '%s\n' "$dir"
        accepted+=("$dir")
    done < "$sdir/sorted"
    rm -rf "$sdir"
    return "$frc"
}

# ============================================================================
# Dấu vết (fingerprint): HEAD thật của repo gốc và mọi repo git lồng
# (submodule có .git là FILE vẫn được tính, dùng HEAD trong thư mục của nó —
# gitlink trong repo gốc chỉ đổi khi repo gốc commit nên không đủ).
# ============================================================================

# Liệt kê mọi "repo" = thư mục chứa mục .git (file hoặc dir), bỏ qua
# node_modules, graphify-out và mọi thư mục bắt đầu bằng dấu chấm.
find_nested_repos() {
    find "$1" \( -name .git \) -print -prune -o \
        \( -name node_modules -o -name graphify-out -o -name '.*' \) -prune 2>/dev/null
}

# HEAD của repo: SHA, hoặc "unborn" (chưa có commit), hoặc "error" (không đọc được).
# GIT_CEILING_DIRECTORIES chặn git leo lên repo cha khi .git của repo này hỏng
# (vd: thư mục .git rỗng) — nếu không sẽ lấy nhầm SHA của repo cha.
repo_head() {
    local d="$1" sha ceil
    ceil="$(dirname "$d")"
    if sha="$(GIT_CEILING_DIRECTORIES="$ceil" GIT_OPTIONAL_LOCKS=0 git -C "$d" rev-parse --verify -q HEAD 2>/dev/null)" && [ -n "$sha" ]; then
        printf '%s' "$sha"
        return 0
    fi
    if GIT_CEILING_DIRECTORIES="$ceil" GIT_OPTIONAL_LOCKS=0 git -C "$d" symbolic-ref -q HEAD >/dev/null 2>&1; then
        printf 'unborn'
    else
        printf 'error'
    fi
}

# Tên nhánh để hiển thị (không nằm trong dấu vết): "(detached)" khi HEAD rời.
repo_branch() {
    local b ceil
    ceil="$(dirname "$1")"
    b="$(GIT_CEILING_DIRECTORIES="$ceil" GIT_OPTIONAL_LOCKS=0 \
        git -C "$1" symbolic-ref --short -q HEAD 2>/dev/null)"
    printf '%s' "${b:-(detached)}"
}

# Mốc thời gian (epoch) sớm nhất trong reflog HEAD của repo mà SAU $2.
# Dùng để biết repo bắt đầu lệch từ khi nào — hoạt động cả khi timer chưa
# từng chạy sau lúc lệch (meta drift_since chỉ có sau khi update chạy).
# Không có reflog/mục phù hợp -> không in gì. Hoàn toàn chỉ đọc.
reflog_onset() { # repo_dir ref_epoch -> in epoch hoặc rỗng; LUÔN trả 0
    local repo="$1" ref="$2" ceil
    [ -d "$repo" ] || return 0
    ceil="$(dirname "$repo")"
    # awk gom min thay vì exit sớm -> không SIGPIPE cho grep/tr; '|| true'
    # để grep không khớp (không có reflog) không làm pipeline lỗi dưới pipefail.
    GIT_CEILING_DIRECTORIES="$ceil" GIT_OPTIONAL_LOCKS=0 \
        git -C "$repo" reflog show --date=unix HEAD 2>/dev/null \
        | grep -oE 'HEAD@\{[0-9]+\}' | tr -dc '0-9\n' \
        | awk -v ref="$ref" '$1 > ref && (min == "" || $1 < min) { min = $1 } END { if (min != "") print min }' \
        || true
}

# Mô tả mức lệch của một repo so với dấu vết đã lưu.
# $1=project_dir $2=repo-rel $3=sha_cũ $4=sha_mới -> in chuỗi mô tả.
# Không bao giờ làm lệnh status lỗi: mọi trường hợp đặc biệt (unborn, error,
# SHA mất, repo biến mất) đều có nhãn rõ ràng.
repo_drift_desc() {
    local proj="$1" r="$2" s1="$3" s2="$4" a b repo ceil
    repo="$proj/$r"
    ceil="$(dirname "$repo")"
    if [ -z "$s1" ]; then
        [ "$s2" = "unborn" ] && printf 'repo mới thêm (chưa có commit)' \
            || printf 'repo mới thêm'
        return
    fi
    if [ -z "$s2" ]; then printf 'repo không còn trong dự án'; return; fi
    case "$s1" in
        unborn) printf 'trước chưa có commit'; return ;;
        error)  printf 'mốc không đọc được'; return ;;
    esac
    case "$s2" in
        unborn) printf 'hiện chưa có commit'; return ;;
        error)  printf 'HEAD hiện không đọc được'; return ;;
    esac
    if [[ "$s1" =~ ^[0-9a-f]{40}$ && "$s2" =~ ^[0-9a-f]{40}$ ]]; then
        a="$(GIT_CEILING_DIRECTORIES="$ceil" GIT_OPTIONAL_LOCKS=0 \
            git -C "$repo" rev-list --count "$s1..$s2" 2>/dev/null)" || a=""
        b="$(GIT_CEILING_DIRECTORIES="$ceil" GIT_OPTIONAL_LOCKS=0 \
            git -C "$repo" rev-list --count "$s2..$s1" 2>/dev/null)" || b=""
        if [ -n "$a" ] && [ -n "$b" ]; then
            printf '+%s/-%s commit' "$a" "$b"
        else
            printf 'không đếm được (SHA mốc không còn trong repo)'
        fi
    else
        printf 'không đếm được'
    fi
}

# --- Lọc đường dẫn bị .graphifyignore loại ---
# Dùng `git check-ignore` trong một repo tạm RỖNG chỉ chứa bản sao .graphifyignore
# làm .gitignore, để .gitignore/.git/info/exclude của dự án không ảnh hưởng kết quả.
# $1=project_dir; stdin: các đường dẫn tương đối phân cách NUL, luôn dạng
# "rel/" (dấu / cuối để bắt cả mẫu chỉ-thư-mục); stdout: các đường dẫn BỊ
# ignore, mỗi dòng một (đã qua -z nên tên có dấu không bị trích dẫn bát phân).
ignored_paths() {
    local proj="$1" itmp crc=0
    [ -f "$proj/.graphifyignore" ] || { cat >/dev/null; return 0; }
    itmp="$(mktemp -d)"
    git -C "$itmp" init -q 2>/dev/null
    cp "$proj/.graphifyignore" "$itmp/.gitignore"
    # check-ignore trả 1 khi KHÔNG có đường dẫn nào bị ignore — đó là kết quả
    # bình thường, không phải lỗi; chỉ mã >1 mới là lỗi thật. Luôn dọn itmp.
    git -C "$itmp" -c core.excludesFile=/dev/null \
        check-ignore --no-index -z --stdin 2>/dev/null | tr '\0' '\n' || crc=$?
    rm -rf "$itmp"
    [ "$crc" -le 1 ]
}

# Hash của .graphifyignore ở gốc dự án ("none" nếu chưa có).
ignore_hash() {
    local f="$1/.graphifyignore"
    if [ -f "$f" ]; then sha256sum "$f" | cut -d' ' -f1; else printf 'none'; fi
}

# ID image của container graphify (đổi image -> dấu vết đổi -> dựng lại).
# Lỗi docker tách khỏi thay đổi dấu vết: in token cố định "unreachable" và
# cảnh báo, không để giá trị rỗng/lỗi làm dấu vết đổi một cách vô nghĩa.
# docker có thể in thêm dòng trống -> chỉ lấy dòng không rỗng đầu tiên.
container_image_id() {
    local out
    out="$(docker inspect --format '{{.Image}}' "$GRAPH_CONTAINER" 2>/dev/null)" || {
        warn "Không truy vấn được image của container $GRAPH_CONTAINER (docker inspect lỗi)."
        printf 'unreachable'; return 0
    }
    printf '%s\n' "$out" | awk 'NF { print; exit }'
}

# Ghi dấu vết chi tiết vào file $2: mỗi dòng "<repo-rel>\t<sha|unborn|error>"
# cộng các dòng meta "ignore\t..." và "image\t...". Đã sort LC_ALL=C.
# $3=light: bỏ qua dòng "image" (không gọi docker) — lệnh status chỉ so
# dấu vết repo, không cần image và không được phụ thuộc docker daemon.
project_fingerprint() {
    local proj="$1" out="$2" light="${3:-0}" entry repo rel sha l r skip k
    local -a lines=() probes=() ignored=()
    while IFS= read -r entry; do
        [ -n "$entry" ] || continue
        repo="${entry%/.git}"
        rel="${repo#"$proj"/}"
        [ "$rel" = "$repo" ] && rel="."
        sha="$(repo_head "$repo")"
        lines+=("$rel"$'\t'"$sha")
        # Repo gốc (rel=".") LUÔN được giữ trong dấu vết, không đưa vào bộ lọc
        # ignore (mẫu '*' sẽ nuốt cả '.'). Repo lồng chỉ thử dạng "rel/".
        [ "$rel" != "." ] && probes+=("$rel/")
    done < <(find_nested_repos "$proj")
    if [ -f "$proj/.graphifyignore" ] && [ ${#probes[@]} -gt 0 ]; then
        while IFS= read -r r; do ignored+=("$r"); done \
            < <(printf '%s\0' "${probes[@]}" | ignored_paths "$proj")
    fi
    {
        for l in ${lines[@]+"${lines[@]}"}; do
            r="${l%%$'\t'*}"
            [ "$r" = "." ] && { printf '%s\n' "$l"; continue; }
            skip=0
            for k in ${ignored[@]+"${ignored[@]}"}; do
                if [ "$k" = "$r" ] || [ "$k" = "$r/" ]; then skip=1; break; fi
            done
            [ "$skip" = 0 ] && printf '%s\n' "$l"
        done
        printf 'ignore\t%s\n' "$(ignore_hash "$proj")"
        [ "$light" = 1 ] || printf 'image\t%s\n' "$(container_image_id)"
    } | LC_ALL=C sort > "$out"
}

# ============================================================================
# Trạng thái meta của dự án (key=value, không chứa bí mật)
# ============================================================================
meta_getv() { sed -n "s/^$2=//p" "$1" 2>/dev/null | tail -n1; }
# Ép về số nguyên không âm (meta hỏng không được làm script chết vì set -e).
num() { [[ "${1:-}" =~ ^[0-9]+$ ]] && printf '%s' "$1" || printf '0'; }
meta_set() { # file key value
    local f="$1" k="$2" v="$3" tmp
    tmp="$(mktemp)"
    [ -f "$f" ] && grep -v "^$k=" "$f" > "$tmp" || true
    printf '%s=%s\n' "$k" "$v" >> "$tmp"
    mv "$tmp" "$f"
}

# Cần dựng không? In lý do ra stderr, trả 0 = cần, 1 = không.
# $1=thư mục state, $2=file fingerprint hiện tại, $3=có --always không.
# Quy tắc: một dấu vết đã từng thất bại không được thử lại sớm hơn
# GRAPH_RETRY_HOURS, trừ khi --always hoặc dấu vết hiện tại đã khác dấu vết
# của lần thất bại đó (fingerprint.attempt).
needs_build() {
    local sd="$1" cur="$2" always="${3:-0}" saved="$sd/fingerprint.txt" meta="$sd/meta.env"
    local fp_att="$sd/fingerprint.attempt"
    local now last_success last_attempt last_result
    now="$(date +%s)"
    if [ "$always" = 1 ]; then echo "ép buộc (--always)" >&2; return 0; fi
    last_attempt="$(num "$(meta_getv "$meta" last_attempt)")"
    last_result="$(meta_getv "$meta" last_result)"; last_result="${last_result:-ok}"
    if [ "$last_result" = "error" ] && [ $((now - last_attempt)) -lt $((GRAPH_RETRY_HOURS * 3600)) ]; then
        if [ -f "$fp_att" ] && cmp -s "$fp_att" "$cur"; then
            echo "dấu vết này đã lỗi và chưa đủ ${GRAPH_RETRY_HOURS}h, chờ thử lại" >&2
            return 1
        fi
    fi
    if [ ! -f "$saved" ]; then echo "chưa có lần dựng thành công nào" >&2; return 0; fi
    # Đồ thị đang là bản prev vừa khôi phục: fingerprint.pinned giữ dấu vết
    # HIỆN TẠI lúc restore — code chưa đổi kể từ đó thì không dựng lại (kể
    # cả khi fingerprint.txt đã được trả về dấu vết của prev và khác code
    # hiện tại). --always vẫn ép dựng; code đổi -> pin không khớp -> dựng.
    # So pin theo phần dấu vết KHÔNG chứa image: pin được chụp lúc container
    # có thể không tồn tại ('unreachable') — khi container được tạo lại,
    # image id đổi nhưng code không đổi thì không được dựng lại chỉ vì thế.
    if [ -f "$sd/fingerprint.pinned" ]; then
        local pin_cmp
        pin_cmp="$(mktemp)"
        grep -v '^image' "$cur" >"$pin_cmp" 2>/dev/null || cp "$cur" "$pin_cmp"
        if cmp -s "$sd/fingerprint.pinned" "$pin_cmp"; then
            rm -f "$pin_cmp"
            echo "đồ thị đang là bản đã khôi phục; code chưa đổi kể từ lúc restore" >&2
            return 1
        fi
        rm -f "$pin_cmp"
    fi
    if ! cmp -s "$saved" "$cur"; then
        echo "HEAD của một hoặc nhiều repo đã thay đổi" >&2
        return 0
    fi
    # Dấu vết giống hệt -> không dựng (REQ-1: chỉ cập nhật khi có thay đổi).
    # GRAPH_STALE_HOURS chỉ còn là ngưỡng báo "đồ thị cũ" trong lệnh status.
    echo "đồ thị đã mới nhất" >&2
    return 1
}

# ============================================================================
# Khoá
# ============================================================================
# Khoá host toàn cục: mỗi lúc chỉ một tiến trình graph-refresh được dựng đồ thị.
# $1 = wait (1: chờ, 0: bỏ qua ngay). Trả về qua biến toàn cục LOCK_FD.
LOCK_FD=""
acquire_lock() {
    local wait="${1:-0}"
    mkdir -p "$STATE_ROOT"
    exec {LOCK_FD}>"$GLOBAL_LOCK"
    if [ "$wait" = 1 ]; then
        flock "$LOCK_FD"
    else
        flock -n "$LOCK_FD" || return 1
    fi
    return 0
}
release_lock() {
    [ -n "$LOCK_FD" ] && { flock -u "$LOCK_FD"; exec {LOCK_FD}>&-; LOCK_FD=""; }
}

# ============================================================================
# Giao dịch dựng: chụp -> inflight -> dựng trong container -> đánh giá ->
# chấp nhận (pending->prev, lưu dấu vết) hoặc khôi phục (giữ prev, báo lỗi).
# ============================================================================

# Số node trong graph.json: nodes là MẢNG (file thật), đếm bằng length.
# Trả về -1 khi file thiếu/không phải JSON/hợp lệ.
graph_node_count() { # file graph.json -> in số node hoặc -1
    local f="$1" n
    [ -f "$f" ] || { printf '%s' -1; return; }
    n="$(jq -r 'if (.nodes|type)=="array" then (.nodes|length) else -1 end' "$f" 2>/dev/null)" || n=-1
    printf '%s' "${n:--1}"
}

# Container graphify-server có đang chạy không?
# 0=đang chạy, 1=đã dừng/không tồn tại, 2=không hỏi được docker (daemon chết).
# inspect trả mã 1 cho CẢ hai trường hợp "không tồn tại" lẫn "daemon chết" nên
# phải hỏi thêm docker ps -a để phân biệt.
container_running() {
    local st
    if st="$(docker inspect --format '{{.State.Running}}' "$GRAPH_CONTAINER" 2>/dev/null)"; then
        case "$st" in
            true|True) printf '0' ;;
            *) printf '1' ;;
        esac
        return 0
    fi
    if docker ps -a >/dev/null 2>&1; then printf '1'; else printf '2'; fi
}

# Chạy graphify trong container. Mọi cờ đi qua argv riêng để log rõ ràng:
# flock -w/-E (khoá trong container, CÓ thời hạn chờ — nếu không tiến trình
# treo sẽ giữ cả khoá host) -> timeout -k -> nice -n 19 -> ionice -c3 -> graphify.
# Lưu ý: `docker exec` KHÔNG có cờ -T (đó là của `docker compose exec`).
# $1=rel_path (tương đối WORKSPACE_DIR), còn lại = đối số graphify (vd: update . [--force]).
# Mã thoát CONTAINER_LOCK_BUSY_RC = hết giờ chờ khoá trong container.
#
# Trên máy bật AppArmor cho Docker, tiến trình trong container có thể KHÔNG gửi
# được tín hiệu cho nhau (EACCES): khi đó `timeout` trong container hết giờ mà
# vẫn chờ graphify chạy xong. Vì vậy host canh thêm (build_watchdog): tín hiệu từ
# host cùng uid thì đi được. `tag` là số giây có phần lẻ duy nhất — `timeout`
# hiểu bình thường, còn host dùng nó để nhận đúng tiến trình của lần dựng này.
host_descendants() {
    local c
    for c in $(pgrep -P "$1" 2>/dev/null); do
        printf '%s\n' "$c"
        host_descendants "$c"
    done
}

build_watchdog() { # tag — chạy nền; tự thoát khi lần dựng kết thúc
    local tag="$1" t el seen=0
    [ -z "${LOCK_FD:-}" ] || eval "exec $LOCK_FD>&-"
    command -v pgrep >/dev/null 2>&1 || return 0
    while :; do
        sleep 1
        t="$(pgrep -o -f "^timeout -k 15 ${tag//./\\.} " 2>/dev/null)"
        if [ -z "$t" ]; then
            [ "$seen" = 1 ] && return 0
            kill -0 "$$" 2>/dev/null || return 0
            continue
        fi
        seen=1
        el="$(ps -o etimes= -p "$t" 2>/dev/null | tr -d ' ')"
        [[ "$el" =~ ^[0-9]+$ ]] || continue
        # +3s: nhường cho `timeout` trong container ở máy gửi được tín hiệu.
        if [ "$el" -ge $(( GRAPH_BUILD_TIMEOUT + 3 )) ]; then
            echo "graph-refresh: dựng quá ${GRAPH_BUILD_TIMEOUT}s, host dừng tiến trình trong container"
            # shellcheck disable=SC2046
            kill -KILL $(host_descendants "$t") "$t" 2>/dev/null
        fi
    done
}

run_in_container() {
    local rel="$1" tag wd rc=0; shift
    tag="$GRAPH_BUILD_TIMEOUT.$(printf '%05d%07d' "$RANDOM" "$BASHPID")"
    build_watchdog "$tag" &
    wd=$!
    docker exec \
        -w "/workspace/$rel" \
        -e "GRAPHIFY_MAX_WORKERS=$GRAPH_MAX_WORKERS" \
        -e "GRAPHIFY_NO_BACKUP=1" \
        "$GRAPH_CONTAINER" \
        flock -w "$GRAPH_CONTAINER_LOCK_WAIT" -E "$CONTAINER_LOCK_BUSY_RC" "$CONTAINER_LOCK" \
        timeout -k 15 "$tag" \
        nice -n 19 ionice -c3 \
        graphify "$@" || rc=$?
    kill "$wd" 2>/dev/null
    wait "$wd" 2>/dev/null
    return "$rc"
}

# Quyết định chấp nhận đồ thị mới (hàm THUẦN, mô hình FP-1).
# $1=old_nodes $2=new_nodes $3=ngưỡng GRAPH_SHRINK_MAX_PCT $4=dep_warning(0/1)
# $5=override_accept_shrink(0/1)
# Trả 0 = chấp nhận, 1 = từ chối. Cảnh báo dependency luôn từ chối;
# override chỉ bỏ qua ngưỡng phần trăm, không bỏ qua dependency.
decide_build() {
    local old="$1" new="$2" pct="$3" dep="$4" ovr="$5"
    [ "$dep" = 1 ] && return 1
    [ "$new" -lt 0 ] && return 1   # graph thiếu/hỏng: --accept-shrink cũng không cứu
    [ "$ovr" = 1 ] && return 0
    { [ "$old" -le 0 ] || [ "$new" -ge "$old" ]; } && return 0
    # drop = old - new; chấp nhận khi drop*100 <= pct*old
    [ $(( (old - new) * 100 )) -le $(( pct * old )) ]
}

# Tên file top-level của graphify-out/ do graphify quản lý — danh sách này là
# giao của snapshot_graphify_out và replace_graphify_out: chỉ các file này
# được chụp/khôi phục/xoá; cache/, converted/, thư mục theo ngày, file lạ
# không bị đụng.
graphify_managed_name() { # basename -> 0 nếu thuộc danh sách
    case "$1" in
        graph.json|manifest.json|GRAPH_REPORT.md|graph.html|\
        .graphify_build_state.json|.graphify_root|.graphify_labels*) return 0 ;;
        *) return 1 ;;
    esac
}

# Thay nội dung graphify-out của dự án bằng bản sao của SRC (thư mục
# graphify-out; SRC="" hoặc không tồn tại -> xoá sạch file do graphify quản
# lý). NGUYÊN TỬ TỪNG FILE: chép ra file tạm NGAY TRONG graphify-out/ rồi
# mv -f đè lên — graphify-out/ và graph.json không bao giờ biến mất hoàn toàn,
# nên dự án vẫn được discover_projects tìm thấy và recover_inflight vẫn chạy
# được kể cả khi bị giết giữa chừng. cp -a giữ nguyên mtime.
# Danh sách file được LIỆT KÊ TRƯỚC vào file tạm: cd/find lỗi -> trả 1 ngay,
# không bao giờ coi nguồn không đọc được là "rỗng" rồi xoá file đang dùng.
# Trả 1 khi có bước lỗi — caller phải giữ pending/inflight.
replace_graphify_out() { # proj src_dir("" = rỗng)
    local proj="$1" src="${2:-}"
    local dst="$proj/graphify-out"
    local -A srcset=()
    local rel d tmp rc=0 lf_src lf_dst
    lf_src="$(mktemp)"; lf_dst="$(mktemp)"
    # src được chỉ định nhưng không còn tồn tại -> LỖI: tuyệt đối không coi
    # là "rỗng" rồi xoá mất graph.json/manifest/sidecar đang dùng (prev có
    # thể bị tiến trình khác thay/xoá trong lúc đang chờ khoá).
    if [ -n "$src" ] && [ ! -d "$src" ]; then
        rm -f "$lf_src" "$lf_dst"; return 1
    fi
    if [ -n "$src" ] && [ -d "$src" ]; then
        (cd "$src" && find . -type f -printf '%P\0') > "$lf_src" || {
            rm -f "$lf_src" "$lf_dst"; return 1; }
    fi
    if [ -d "$dst" ]; then
        (cd "$dst" && find . -maxdepth 1 -type f ! -name '*.restore.*' -printf '%P\0') > "$lf_dst" || {
            rm -f "$lf_src" "$lf_dst"; return 1; }
    fi
    if [ -n "$src" ] && [ -d "$src" ]; then
        mkdir -p "$dst" || { rm -f "$lf_src" "$lf_dst"; return 1; }
        while IFS= read -r -d '' rel; do
            srcset["$rel"]=1
            d="$(dirname "$rel")"
            [ "$d" = "." ] || mkdir -p "$dst/$d" || { rc=1; break; }
            tmp="$dst/$rel.restore.$$"
            cp -a "$src/$rel" "$tmp" || { rm -f "$tmp"; rc=1; break; }
            mv -f "$tmp" "$dst/$rel" || { rm -f "$tmp"; rc=1; break; }
        done < "$lf_src"
    fi
    test_kill_at mid-restore   # chỉ dùng trong test
    # Xoá file whitelist trong dst không có trong bản chụp (src rỗng -> xoá
    # hết file do graphify quản lý; file/thư mục khác không bị đụng).
    if [ "$rc" = 0 ] && [ -d "$dst" ]; then
        while IFS= read -r -d '' rel; do
            graphify_managed_name "$rel" || continue
            [ -n "${srcset[$rel]:-}" ] || { rm -f "$dst/$rel" || rc=1; }
        done < "$lf_dst"
    fi
    rm -f "$lf_src" "$lf_dst"
    # Dọn file tạm *.restore.* do script tạo — chỉ trong dst, KHÔNG đi vào
    # cache/ và converted/ (có thể rất lớn).
    if [ -d "$dst" ]; then
        find "$dst" \( -type d \( -name cache -o -name converted \) -prune \) \
            -o -type f -name '*.restore.*' -delete 2>/dev/null || true
    fi
    return "$rc"
}

# Chụp graphify-out của dự án vào pending_dir (danh sách file GIỚI HẠN theo
# spec — KHÔNG chụp cache/, thư mục theo ngày, .graphify_analysis.json,
# .graphify_partition_cache.json: TCI_PE ~2,5 GB). Ghi marker NO_GRAPHIFY_OUT
# khi dự án chưa có graphify-out để phân biệt tường minh với pending hỏng.
# Liệt kê file ra file tạm trước: find/cd lỗi -> trả 1 (caller không dựng).
snapshot_graphify_out() { # src_graphify_out_dir pending_dir
    local src="$1" pdst="$2" f
    local dst="$pdst/graphify-out" listf
    if [ ! -d "$src" ]; then
        : > "$pdst/NO_GRAPHIFY_OUT"
        return 0
    fi
    mkdir -p "$dst" || return 1
    listf="$(mktemp)"
    if ! (cd "$src" && find . -maxdepth 1 -type f \( \
            -name graph.json -o -name manifest.json -o -name GRAPH_REPORT.md \
            -o -name graph.html -o -name .graphify_build_state.json \
            -o -name .graphify_root -o -name '.graphify_labels*' \) \
            -printf '%P\0') > "$listf"; then
        rm -f "$listf"; return 1
    fi
    local rc=0
    while IFS= read -r -d '' f; do
        cp -a "$src/$f" "$dst/$f" || { rc=1; break; }
    done < "$listf"
    rm -f "$listf"
    return "$rc"
}

# Khôi phục graphify-out của dự án từ bản chụp pending (nếu có).
# Trả 1 khi pending không toàn vẹn (thiếu cả marker lẫn thư mục) — caller giữ
# nguyên pending/inflight.
restore_from_pending() {
    local pdst="$2/pending"
    if [ -f "$pdst/NO_GRAPHIFY_OUT" ]; then
        replace_graphify_out "$1" ""
    elif [ -d "$pdst/graphify-out" ]; then
        replace_graphify_out "$1" "$pdst/graphify-out"
    else
        return 1
    fi
}

# Điểm dừng kiểm thử (chỉ dùng trong test, qua GRAPH_REFRESH_KILL_AT).
test_kill_at() {
    [ "${GRAPH_REFRESH_KILL_AT:-}" = "$1" ] && kill -9 $$
    return 0
}

# Dọn trạng thái dựng dùng chung cho MỌI nhánh kết thúc: xoá inflight TRƯỚC
# rồi mới pending — bị giết giữa hai lệnh chỉ để lại pending thừa không kèm
# inflight -> recover_inflight không đụng tới, pending được dọn ở lần chụp sau.
# $1 = state_dir của dự án.
clear_build_state() {
    rm -f "$1/inflight"
    test_kill_at pre-pending-rm   # chỉ dùng trong test
    rm -rf "$1/pending"
}

# Lấy khoá dựng trong container trước khi ĐỤNG vào graphify-out (khôi phục
# pending / prev). Dùng chung cho recover_inflight, finish_build và restore.
#
# GIỮ khoá container suốt lúc ghi — KHÔNG chỉ thăm dò: một 'docker exec
# flock -w' mồ côi (host bị giết giữa lần dựng trước) có thể đang xếp hàng
# chờ khoá; nếu chỉ thăm dò rồi nhả, nó có thể lấy khoá ngay sau đó và dựng
# song song với khôi phục. Cơ chế: 'docker exec -i' nền chạy
#   flock -w W LOCK sh -c 'echo GR_LOCKED; exec cat'
# khoá được giữ chừng nào stdin của nó còn mở; script giữ đầu ghi (một fifo) và
# poll stdout tới khi thấy GR_LOCKED. Nhả = đóng đầu ghi -> cat gặp EOF ->
# flock nhả. KHÔNG dùng pkill/kill trong container: image không có pkill và
# AppArmor có thể chặn tín hiệu. Script bị kill -9 thì fd tự đóng nên khoá cũng
# tự nhả. Khi đang giữ, mọi flock khác (kể cả mồ côi) phải xếp hàng; nhả
# xong, mồ côi nếu có sẽ dựng MỘT lần bình thường qua đánh giá — không ghi
# đua với khôi phục.
# Biến toàn cục: CONTAINER_HOLD_PID/FD/OUT. Tiến trình nền tạo trong lúc giữ
# khoá phải tự đóng CONTAINER_HOLD_FD, nếu không khoá không nhả được.
CONTAINER_HOLD_PID="" CONTAINER_HOLD_FD="" CONTAINER_HOLD_OUT=""

container_restore_lock() {
    local cr
    cr="$(container_running)"
    case "$cr" in
        0) ;;
        1) return 1 ;;
        *) return 2 ;;
    esac
    local out fifo deadline
    out="$(mktemp)"
    fifo="$out.in"
    mkfifo -m 600 "$fifo" || { rm -f "$out"; return 2; }
    CONTAINER_HOLD_OUT="$out"
    # Chạy nền qua subshell đã đóng fd khoá host trước khi exec docker: nếu
    # script bị kill -9, tiến trình docker exec mồ côi KHÔNG được giữ flock
    # host qua fd kế thừa.
    ( [ -z "${LOCK_FD:-}" ] || eval "exec $LOCK_FD>&-"
      exec docker exec -i "$GRAPH_CONTAINER" sh -c \
        "flock -w $GRAPH_CONTAINER_LOCK_WAIT '$CONTAINER_LOCK' sh -c 'echo GR_LOCKED; exec cat >/dev/null'" \
    ) <"$fifo" >"$out" 2>/dev/null &
    CONTAINER_HOLD_PID=$!
    # Mở đọc-ghi để không chờ đầu đọc; sau đó xoá tên fifo, fd vẫn dùng được.
    exec {CONTAINER_HOLD_FD}<>"$fifo"
    # Chờ đầu đọc của docker mở xong rồi mới xoá tên file.
    local i
    for i in $(seq 1 50); do
        [ "$(readlink "/proc/$CONTAINER_HOLD_PID/fd/0" 2>/dev/null)" = "$fifo" ] && break
        kill -0 "$CONTAINER_HOLD_PID" 2>/dev/null || break
        sleep 0.05
    done
    rm -f "$fifo"
    deadline=$(( $(date +%s) + GRAPH_CONTAINER_LOCK_WAIT + 30 ))
    while :; do
        if grep -q GR_LOCKED "$out" 2>/dev/null; then
            return 0
        fi
        if ! kill -0 "$CONTAINER_HOLD_PID" 2>/dev/null; then
            container_restore_unlock
            return 2
        fi
        if [ "$(date +%s)" -ge "$deadline" ]; then
            container_restore_unlock
            return 2
        fi
        sleep 0.2
    done
}

container_restore_unlock() {
    if [ -n "$CONTAINER_HOLD_FD" ]; then
        exec {CONTAINER_HOLD_FD}>&-
        CONTAINER_HOLD_FD=""
    fi
    if [ -n "$CONTAINER_HOLD_PID" ]; then
        # Chờ holder tự thoát (EOF -> cat xong -> flock nhả -> docker exec kết
        # thúc) trước khi kill client.
        local i
        for i in $(seq 1 25); do
            kill -0 "$CONTAINER_HOLD_PID" 2>/dev/null || break
            sleep 0.2
        done
        kill "$CONTAINER_HOLD_PID" 2>/dev/null || true
        wait "$CONTAINER_HOLD_PID" 2>/dev/null || true
        CONTAINER_HOLD_PID=""
    fi
    [ -n "$CONTAINER_HOLD_OUT" ] && { rm -f "$CONTAINER_HOLD_OUT"; CONTAINER_HOLD_OUT=""; }
    return 0
}

# Phục hồi trạng thái "inflight" còn sót từ lần chạy bị giết giữa chừng.
# Trả 0 = sạch (không có gì hoặc đã phục hồi), 1 = không phục hồi được
# (giữ nguyên inflight, người dùng cần kiểm tra tay).
recover_inflight() {
    local sd="$1" proj crc=0
    [ -f "$sd/inflight" ] || return 0
    proj="$(meta_getv "$sd/meta.env" project_dir)"
    if [ -z "$proj" ] || [ ! -d "$proj" ]; then
        warn "inflight của $sd không xác định được dự án, xoá dấu inflight."
        rm -f "$sd/inflight"; return 0
    fi
    # Phải GIỮ được khoá trong container suốt lúc ghi nếu container còn chạy
    # (tiến trình cũ/mồ côi có thể vẫn đang ghi graph.json); container đã
    # dừng thì khoá host là đủ. crc=1 -> container_restore_unlock là no-op.
    container_restore_lock || crc=$?
    if [ "$crc" = 2 ]; then
        warn "Không an toàn để phục hồi $proj (container bận hoặc không hỏi được docker); giữ inflight để thử lại sau."
        return 1
    fi
    if [ -d "$sd/pending" ]; then
        if restore_from_pending "$proj" "$sd"; then
            warn "Đã khôi phục graphify-out của $(basename "$proj") sau lần dựng bị giết giữa chừng."
            clear_build_state "$sd"
            container_restore_unlock
        else
            container_restore_unlock
            warn "Khôi phục graphify-out của $(basename "$proj") lỗi; giữ inflight."
            return 1
        fi
    else
        container_restore_unlock
        warn "Lần dựng bị giết của $(basename "$proj") không có bản chụp pending; chỉ dọn inflight."
        rm -f "$sd/inflight"
    fi
    return 0
}

# Hoàn tất một 'restore' bị giết giữa chừng: marker restore.inflight còn sót
# nghĩa là graphify-out có thể đang lẫn file cũ/mới -> ghi lại nguyên prev
# (idempotent). Trả 0 = sạch, 1 = chưa an toàn/không phục hồi được (giữ marker).
recover_pending_restore() {
    local sd="$1" proj crc=0
    [ -f "$sd/restore.inflight" ] || return 0
    proj="$(meta_getv "$sd/meta.env" project_dir)"
    if [ -z "$proj" ] || [ ! -d "$proj" ]; then
        warn "restore.inflight của $sd không xác định được dự án, xoá dấu."
        rm -f "$sd/restore.inflight"; return 0
    fi
    prev_is_valid "$sd" || {
        warn "Bản prev của $(basename "$proj") không còn hợp lệ; giữ restore.inflight để kiểm tra tay."
        return 1; }
    container_restore_lock || crc=$?
    if [ "$crc" = 2 ]; then
        warn "Không an toàn để hoàn tất restore của $proj (container bận/không truy vấn được); giữ restore.inflight."
        return 1
    fi
    if replace_graphify_out "$proj" "$sd/prev/graphify-out"; then
        container_restore_unlock
        rm -f "$sd/restore.inflight"
        warn "Đã hoàn tất restore bị giết giữa chừng của $(basename "$proj")."
        return 0
    fi
    container_restore_unlock
    warn "Hoàn tất restore của $(basename "$proj") lỗi; giữ restore.inflight."
    return 1
}

# Quét MỌI state dir có inflight còn sót (kể cả dự án không còn được
# discover_projects tìm thấy, ví dụ graphify-out bị xoá ngoài ý muốn) và phục
# hồi trước khi duyệt dự án. Trả 0 luôn — lỗi từng dự án được recover_inflight
# tự báo và giữ inflight.
recover_all_inflight() {
    local sd proj
    for sd in "$STATE_ROOT"/projects/p*/inflight "$STATE_ROOT"/projects/p*/restore.inflight; do
        [ -f "$sd" ] || continue
        sd="${sd%/*}"
        proj="$(meta_getv "$sd/meta.env" project_dir)"
        [ -n "$proj" ] && [ -d "$proj" ] || continue
        if [ -f "$sd/inflight" ]; then
            recover_inflight "$sd" || true
        fi
        if [ -f "$sd/restore.inflight" ]; then
            recover_pending_restore "$sd" || true
        fi
    done
}

# Log của graphify có cảnh báo thiếu dependency không?
# Mẫu: dòng kết thúc bằng (#1745), "a dependency is missing",
# "a dependency failed to load".
build_has_dep_warning() {
    grep -qE '\(#1745\)|a dependency is missing|a dependency failed to load' "$1" 2>/dev/null
}

# Trích mô tả cảnh báo dependency từ log graphify: mọi dòng chứa (#1745),
# "dependency is missing" hoặc "failed to load" (tối đa 3 dòng — có thể nhiều
# đuôi file và extra kiểu 'pip install "graphifyy[sql]"'). Trả "" khi không có.
build_dep_detail() {
    local l
    l="$(grep -aE '\(#1745\)|dependency is missing|dependency failed to load' "$1" 2>/dev/null \
        | head -n 3 | sed -E 's/^[[:space:]]+//; s/⚠️[[:space:]]*//')"
    [ -n "$l" ] && printf '%s' "$(printf '%s\n' "$l" | paste -sd';' - | cut -c1-300)"
}

# graphify từ chối ghi vì ít node hơn VÀ thông báo kèm số node?
# Trả 0 và in số node của đồ thị mới (ước lượng từ "new graph has N nodes but
# existing graph.json has M"). Trả 1 khi không phải refusal, hoặc refusal
# nhưng KHÔNG có dòng so số node — trường hợp đó không được tự --force.
build_is_shrink_refusal() {
    local log="$1" est
    [ -s "$log" ] || return 1
    grep -qi 'Refusing to overwrite' "$log" || return 1
    est="$(grep -oE 'new graph has [0-9]+ nodes but existing graph\.json has [0-9]+' "$log" \
        | grep -oE '[0-9]+' | head -n1)"
    [ -n "$est" ] || return 1
    printf '%s' "$est"
}

# Chốt một lần dựng.
# $1=proj $2=sd $3=fp $4=meta $5=oldn $6=newn $7=dep(0/1)
# $8=verdict(accept|reject) $9=lý do $10=fp_time (epoch lúc chụp dấu vết)
finish_build() {
    local proj="$1" sd="$2" fp="$3" meta="$4" oldn="$5" newn="$6" dep="$7" verdict="$8" reason="${9:-}" fp_time="${10:-}"
    local pending="$sd/pending" prev="$sd/prev" now tail1
    now="$(date +%s)"
    if [ "$verdict" = "accept" ]; then
        # pending giữ graphify-out TRƯỚC khi dựng -> thành prev (bản sao lưu
        # để 'restore' dùng lại) NHƯNG chỉ khi graph.json thực sự đổi — graph
        # giống hệt thì prev cũ vẫn là bản sao lưu đúng, không được ghi đè.
        if [ -f "$pending/graphify-out/graph.json" ] \
            && ! cmp -s "$pending/graphify-out/graph.json" "$proj/graphify-out/graph.json" 2>/dev/null; then
            rm -rf "$prev"
            mv "$pending" "$prev" || warn "  ⚠️  Không xoay được pending->prev của $proj."
            # Ghi dấu vết TƯƠNG ỨNG bản prev (fingerprint.txt hiện tại là của
            # lần dựng thành công trước = đồ thị đang nằm trong prev) để sau
            # này biết prev đại diện cho code ở commit nào. Kèm mốc thời gian
            # (last_success/fp_captured) của lần dựng đó — meta hiện tại vẫn
            # là của lần trước, meta_set cho lần mới chưa chạy.
            if [ -d "$prev" ] && [ -f "$sd/fingerprint.txt" ]; then
                cp "$sd/fingerprint.txt" "$prev/fingerprint.txt" \
                    || warn "  ⚠️  Không ghi được fingerprint.txt vào prev của $proj."
                {
                    printf 'last_success=%s\n' "$(meta_getv "$meta" last_success)"
                    printf 'fp_captured=%s\n' "$(meta_getv "$meta" fp_captured)"
                } > "$prev/build.env" \
                    || warn "  ⚠️  Không ghi được build.env vào prev của $proj."
            fi
        else
            clear_build_state "$sd"
        fi
        cp "$fp" "$sd/fingerprint.txt" || warn "  ⚠️  Không lưu được fingerprint.txt của $proj."
        meta_set "$meta" last_success "$now"
        meta_set "$meta" last_result ok
        meta_set "$meta" last_error ""
        meta_set "$meta" drift_since ""
        # Mốc "thời điểm chụp dấu vết" của lần dựng thành công này — status
        # dùng nó làm mốc so reflog để tính lúc bắt đầu lệch.
        [ -n "$fp_time" ] && meta_set "$meta" fp_captured "$fp_time"
        # Dựng thành công -> hết "ghim" của bản prev đã khôi phục.
        rm -f "$sd/fingerprint.pinned"
        # Xoá inflight SAU khi trạng thái cuối đã ghi xong; nếu bị giết trước
        # dòng này, lần sau recover_inflight thấy pending đã tiêu thụ -> chỉ
        # dọn inflight, không đụng graphify-out đang là bản mới hợp lệ.
        test_kill_at pre-inflight-clean   # chỉ dùng trong test
        rm -f "$sd/inflight"
        info "  ✅ $reason"
        return 0
    fi
    # reject: phải GIỮ khoá container trước khi khôi phục — docker exec phía
    # host có thể đã ngắt trong khi graphify trong container vẫn đang ghi (kể
    # cả tiến trình flock -w mồ côi đang chờ); không lấy/giữ được khoá hoặc
    # khôi phục lỗi thì GIỮ pending + inflight để lần sau phục hồi.
    local crc=0
    container_restore_lock || crc=$?
    if [ "$crc" = 2 ]; then
        warn "  ⚠️  Không lấy được khoá container để khôi phục $proj; giữ pending/inflight."
        meta_set "$meta" last_result error
        meta_set "$meta" last_error "$reason | chưa khôi phục được: container bận/không truy vấn được"
        return 1
    fi
    if ! restore_from_pending "$proj" "$sd"; then
        container_restore_unlock
        warn "  ⚠️  Khôi phục graphify-out của $proj lỗi; giữ pending/inflight để thử lại."
        meta_set "$meta" last_result error
        meta_set "$meta" last_error "$reason | khôi phục lỗi, giữ pending/inflight"
        return 1
    fi
    container_restore_unlock
    clear_build_state "$sd"
    tail1="$(tail -n 15 "$sd/build.log" 2>/dev/null | tr '\n' ' ' | cut -c1-400)"
    meta_set "$meta" last_result error
    meta_set "$meta" last_error "$reason ${tail1:+| log: $tail1}"
    warn "  ❌ $reason"
    return 1
}

# Dựng đồ thị cho một dự án trong container.
# $1=project_dir $2=rel_path $3=state_dir $4=fingerprint file $5=accept_shrink(0/1)
# $6=fp_time (epoch lúc chụp dấu vết, chuyển tiếp cho finish_build).
# Trả 0 = chấp nhận, 1 = lỗi dựng (đã khôi phục hoặc giữ pending/inflight),
#     2 = bỏ qua do container (không chạy/bận/không truy vấn được — không tính lỗi).
build_project() {
    local proj="$1" rel="$2" sd="$3" fp="$4" ovr="${5:-0}" fp_time="${6:-}"
    local pending="$sd/pending" logd="$sd/logs" meta="$sd/meta.env"
    local cr oldn newn dep rc est attempt verdict reason

    # Container không chạy -> báo lỗi rõ, KHÔNG tính là lần dựng thất bại.
    cr="$(container_running)"
    case "$cr" in
        0) ;;
        1) warn "Container $GRAPH_CONTAINER không chạy; bỏ qua dựng $rel (không tính là lỗi dựng)."
           meta_set "$meta" last_result skipped
           meta_set "$meta" last_error "container $GRAPH_CONTAINER không chạy"
           return 2 ;;
        *) warn "Không hỏi được docker (container $GRAPH_CONTAINER); bỏ qua dựng $rel."
           return 2 ;;
    esac

    # 1) Chụp các file graphify-out cần thiết vào pending (atomic qua mv).
    #    Lỗi chụp (đĩa đầy, quyền...) -> KHÔNG dựng, không ghi inflight.
    rm -rf "$pending.tmp"
    mkdir -p "$pending.tmp"
    if ! snapshot_graphify_out "$proj/graphify-out" "$pending.tmp"; then
        rm -rf "$pending.tmp"
        warn "  ⚠️  Không chụp được graphify-out của $rel; bỏ qua dựng."
        meta_set "$meta" last_result error
        meta_set "$meta" last_error "không chụp được graphify-out (xem stderr)"
        return 1
    fi
    rm -rf "$pending"
    mv "$pending.tmp" "$pending" || {
        rm -rf "$pending.tmp"
        warn "  ⚠️  Không cài đặt được pending của $rel; bỏ qua dựng."
        return 1
    }
    : > "$sd/inflight"
    test_kill_at post-snapshot

    oldn="$(graph_node_count "$pending/graphify-out/graph.json")"
    [ "$oldn" -ge 0 ] || oldn=0
    mkdir -p "$logd"

    # 2) Chạy graphify: lần 1 bình thường; nếu graphify từ chối ghi vì ít node
    #    hơn, không có cảnh báo dependency và mức giảm trong ngưỡng -> thử lại
    #    đúng một lần với --force rồi đánh giá lại kết quả đó.
    dep=0; rc=0; attempt=0; est=""
    run_in_container "$rel" update . > "$logd/attempt1.log" 2>&1 || rc=$?
    attempt=1
    if build_has_dep_warning "$logd/attempt1.log"; then dep=1; fi
    if [ "$rc" != 0 ] && [ "$dep" = 0 ] && est="$(build_is_shrink_refusal "$logd/attempt1.log")" && [ -n "$est" ]; then
        if [ "$ovr" = 1 ] || [ "$oldn" -le 0 ] \
            || [ $(( (oldn - est) * 100 )) -le $(( GRAPH_SHRINK_MAX_PCT * oldn )) ]; then
            info "  ⏳ graphify từ chối ghi (ít node hơn); thử lại một lần với --force..."
            rc=0; est=""
            run_in_container "$rel" update . --force > "$logd/attempt2.log" 2>&1 || rc=$?
            attempt=2
            if build_has_dep_warning "$logd/attempt2.log"; then dep=1; fi
        fi
    fi
    cp "$logd/attempt$attempt.log" "$sd/build.log"
    test_kill_at post-build

    # Hết giờ chờ khoá trong container (flock -E): tiến trình khác đang dựng,
    # graphify chưa hề chạy -> dọn pending/inflight, không tính là lỗi dựng.
    if [ "$rc" = "$CONTAINER_LOCK_BUSY_RC" ]; then
        warn "  ⏳ Container $GRAPH_CONTAINER đang bận giữ khoá; bỏ qua $rel (không tính là lỗi dựng)."
        clear_build_state "$sd"
        meta_set "$meta" last_result busy
        meta_set "$meta" last_error "container đang bận giữ $CONTAINER_LOCK quá ${GRAPH_CONTAINER_LOCK_WAIT}s"
        return 2
    fi

    # 3) Đánh giá kết quả lần cuối cùng. Xét cảnh báo dependency TRƯỚC các
    #    nhánh khác (kể cả khi graphify thoát mã lỗi) vì đó là nguyên nhân
    #    gốc; trích tên file/extra từ dòng (#1745) để báo rõ.
    local depdet=""
    [ "$dep" = 1 ] && depdet="$(build_dep_detail "$logd/attempt$attempt.log")"
    newn="$(graph_node_count "$proj/graphify-out/graph.json")"
    if [ "$rc" = 0 ]; then
        if [ "$newn" -lt 0 ]; then
            verdict=reject
            reason="graph.json sau khi dựng không hợp lệ hoặc thiếu (graphify rc=0)."
        elif [ "$dep" = 1 ]; then
            verdict=reject
            reason="dựng xong nhưng có cảnh báo dependency (#1745)${depdet:+: $depdet}; graph.json bị từ chối. Nếu do image thiếu parser, cần bổ sung extra trong Dockerfile.graphify."
        elif decide_build "$oldn" "$newn" "$GRAPH_SHRINK_MAX_PCT" "$dep" "$ovr"; then
            verdict=accept
            reason="đồ thị mới ${newn} node (trước ${oldn})"
        else
            verdict=reject
            reason="đồ thị mới ${newn} node ít hơn bản cũ ${oldn} quá ngưỡng ${GRAPH_SHRINK_MAX_PCT}% (nghi dựng thiếu; chỉ dùng --accept-shrink kèm --project khi chắc chắn đúng)."
        fi
    else
        verdict=reject
        if [ "$dep" = 1 ]; then
            reason="graphify thoát mã $rc và có cảnh báo dependency (#1745)${depdet:+: $depdet}; từ chối. Nếu do image thiếu parser, cần bổ sung extra trong Dockerfile.graphify."
        elif [ -n "$est" ]; then
            reason="graphify từ chối ghi: đồ thị mới ~${est} node so với ${oldn} node cũ (giảm quá ngưỡng ${GRAPH_SHRINK_MAX_PCT}%, không thử --force; chỉ dùng --accept-shrink kèm --project khi chắc chắn đúng)."
        elif grep -qi 'Refusing to overwrite' "$logd/attempt$attempt.log" 2>/dev/null; then
            reason="graphify từ chối ghi (đồ thị mới ít node hơn) nhưng thông báo không kèm số node để so ngưỡng; không tự thử --force — kiểm tra tay, chỉ dùng --accept-shrink kèm --project khi chắc chắn đúng."
        else
            reason="graphify thoát mã $rc sau $attempt lần chạy."
        fi
    fi
    finish_build "$proj" "$sd" "$fp" "$meta" "$oldn" "$newn" "$dep" "$verdict" "$reason" "$fp_time"
}


# ============================================================================
# Lệnh: update
# ============================================================================
cmd_update() {
    local opt_project="" opt_create=0 opt_always=0 opt_wait=0 opt_accept=0
    while [ $# -gt 0 ]; do
        case "$1" in
            --project) [ $# -ge 2 ] || die "--project cần một tham số"; opt_project="$2"; shift 2 ;;
            --create) opt_create=1; shift ;;
            --always) opt_always=1; shift ;;
            --wait) opt_wait=1; shift ;;
            --accept-shrink) opt_accept=1; shift ;;
            *) die "Tham số không rõ: $1 (xem graph-refresh.sh --help)" ;;
        esac
    done
    [ "$opt_accept" = 0 ] || [ -n "$opt_project" ] \
        || die "--accept-shrink chỉ hợp lệ cùng --project (bắt buộc chọn đúng một dự án)."

    load_config
    for c in docker git jq flock; do
        command -v "$c" >/dev/null 2>&1 || die "Thiếu lệnh bắt buộc: $c"
    done

    local -a projects=()
    if [ -n "$opt_project" ]; then
        local p
        p="$(cd "$opt_project" 2>/dev/null && pwd -P)" || die "Không thấy thư mục dự án: $opt_project"
        case "$p" in
            "$WORKSPACE_DIR"/*) ;;
            *) die "Dự án '$p' không nằm trong WORKSPACE_DIR ($WORKSPACE_DIR)." ;;
        esac
        projects=("$p")
    else
        local d plist frc
        plist="$(mktemp)"; frc=0
        discover_projects > "$plist" || frc=$?
        [ "$frc" = 0 ] || warn "Quét $WORKSPACE_DIR không đầy đủ (find báo lỗi truy cập — xem stderr), chỉ xử lý phần đọc được."
        while IFS= read -r d; do [ -n "$d" ] && projects+=("$d"); done < "$plist"
        rm -f "$plist"
    fi

    if [ ${#projects[@]} -eq 0 ]; then
        info "Không có dự án nào có graphify-out/ trong $WORKSPACE_DIR."
        return 0
    fi

    acquire_lock "$opt_wait" || { info "Đang có một tiến trình graph-refresh khác chạy, bỏ qua."; return 0; }
    trap release_lock EXIT

    # Phục hồi inflight còn sót từ lần chạy trước TRƯỚC khi tìm dự án —
    # dự án có graphify-out bị xoá sẽ không được discover nhưng vẫn phải
    # được dọn trạng thái.
    recover_all_inflight

    local proj rel sd fp built=0 skipped=0 contskipped=0 failed=0 brc fp_time
    for proj in "${projects[@]}"; do
        rel="${proj#"$WORKSPACE_DIR"/}"
        info "== Dự án: $rel"
        if [ ! -d "$proj/graphify-out" ] && [ "$opt_create" != 1 ]; then
            info "Bỏ qua $proj (chưa có graphify-out/; dùng --create để dựng lần đầu)."
            skipped=$((skipped + 1)); continue
        fi
        sd="$(project_state_dir "$proj")"
        mkdir -p "$sd"
        if ! recover_inflight "$sd"; then
            warn "Bỏ qua $rel: chưa phục hồi được trạng thái inflight."
            skipped=$((skipped + 1)); continue
        fi
        fp="$(mktemp)"
        project_fingerprint "$proj" "$fp"
        fp_time="$(date +%s)"
        # Cảnh báo repo không đọc được HEAD (git báo 'error' trong dấu vết).
        local badrepo
        while IFS= read -r badrepo; do
            [ -n "$badrepo" ] && warn "Repo '$badrepo' trong $rel không đọc được HEAD (error)."
        done < <(awk -F '\t' '$2=="error"{print $1}' "$fp")
        if needs_build "$sd" "$fp" "$opt_always"; then
            meta_set "$sd/meta.env" project_dir "$proj"
            meta_set "$sd/meta.env" rel_path "$rel"
            # Ghi mốc bắt đầu lệch (status tính "đồ thị cũ" từ đây) — chỉ khi
            # dấu vết THẬT SỰ khác bản đã lưu, không phải do --always.
            if [ ! -f "$sd/fingerprint.txt" ] || ! cmp -s "$sd/fingerprint.txt" "$fp"; then
                [ -n "$(meta_getv "$sd/meta.env" drift_since)" ] \
                    || meta_set "$sd/meta.env" drift_since "$(date +%s)"
            fi
            # Ghi dấu vết của lần THỬ này: nếu dựng lỗi, needs_build sẽ không
            # thử lại cùng dấu vết trước GRAPH_RETRY_HOURS.
            cp "$fp" "$sd/fingerprint.attempt"
            meta_set "$sd/meta.env" last_attempt "$(date +%s)"
            brc=0
            build_project "$proj" "$rel" "$sd" "$fp" "$opt_accept" "$fp_time" || brc=$?
            case "$brc" in
                0) built=$((built + 1)) ;;
                1) failed=$((failed + 1)) ;;
                *) contskipped=$((contskipped + 1)) ;;  # 2: bỏ qua do container
            esac
        else
            skipped=$((skipped + 1))
        fi
        rm -f "$fp"
    done
    info "Xong: $built dự án được yêu cầu dựng, $skipped bỏ qua, $contskipped bỏ qua do container, $failed lỗi."
    [ "$failed" = 0 ]
}

# ============================================================================
# Lệnh: status — xem trạng thái từng dự án (CHỈ ĐỌC)
#
# Không lấy khoá, không cần container/docker daemon, không truy cập mạng,
# không chạy lệnh git nào có ghi (rev-parse/symbolic-ref/rev-list/reflog show
# với GIT_OPTIONAL_LOCKS=0 — các lệnh này không chạy hook và không đụng index).
# Mã thoát: 0 = mọi dự án trong ngưỡng, 1 = có dự án cũ quá ngưỡng/chưa có mốc
# hoặc lỗi gần nhất, 2 = sai tham số/cấu hình.
# ============================================================================

# Cảnh báo một lần khi systemd user timer chưa bật — status vẫn chạy bình
# thường (timer chỉ là cơ chế kích update định kỳ, không phải điều kiện đọc).
timer_check() {
    command -v systemctl >/dev/null 2>&1 || {
        warn "Không thấy systemctl — không kiểm tra được trạng thái timer 'graphify-refresh'."
        return 0
    }
    if ! systemctl --user is-enabled --quiet graphify-refresh.timer 2>/dev/null \
        || ! systemctl --user is-active --quiet graphify-refresh.timer 2>/dev/null; then
        warn "systemd user timer 'graphify-refresh' chưa bật (đồ thị sẽ không tự cập nhật; bật: graph-refresh.sh timer install)."
    fi
    return 0
}

# Cảnh báo khi scan_root ghi trong .graphify_build_state.json khác
# /workspace/<rel> — dấu hiệu đồ thị từng được dựng từ sai gốc (vd: đường dẫn
# host thay vì đường dẫn trong container).
scan_root_check() { # proj rel
    local bs="$1/graphify-out/.graphify_build_state.json" sr
    [ -f "$bs" ] || return 0
    # File tồn tại nhưng không phải JSON -> jq lỗi; phải bắt lại để status
    # không chết với mã thoát lạ (ngoài bộ 0/1/2).
    if ! sr="$(jq -r '.scan_root // empty' "$bs" 2>/dev/null | head -n1)"; then
        warn "File .graphify_build_state.json của ${2:-.} không phải JSON hợp lệ — không kiểm tra được scan_root."
        return 0
    fi
    [ -n "$sr" ] || return 0
    [ "$sr" = "/workspace/$2" ] && return 0
    warn "scan_root của ${2:-.} là '$sr' (mong '/workspace/$2') — đồ thị có thể được dựng từ sai gốc."
}

# status --porcelain: mỗi dòng stdout là một bản ghi TSV, loại đầu là một trong
# workspace|project|drift|stale|issue|note. Ngoài --porcelain, emit không in gì,
# nên đầu ra mặc định giữ nguyên từng ký tự.
#   workspace <WORKSPACE_DIR>                                  luôn đứng đầu
#   project   <abs> <rel> <last_result|-> <last_success|0>    dự án đã được xét; luôn trước mọi dòng khác của dự án
#   drift     <abs> <repo> <nhánh|-> <HEAD 12 ký tự|-> <mô tả> repo lệch HEAD (mô tả có "+a/-b commit" nếu đếm được)
#   stale     <abs> <onset epoch> <giờ lệch> <ngưỡng giờ>    đồ thị cũ quá ngưỡng (exit 1)
#   issue     <abs> <mã>                                       never-built|no-success|no-fingerprint|restore-inflight|build-error (exit 1)
#   note      <abs> <mã>                                       ignore-changed|restored|last-attempt-skipped|last-attempt-busy
# <abs> là đường dẫn dự án như discover_projects tìm thấy (mem so khớp bằng realpath).
# Không in nội dung last_error (có thể chứa thông tin máy).
STATUS_PORC=0
emit() { # loại field... — chỉ in khi STATUS_PORC=1
    [ "$STATUS_PORC" = 1 ] || return 0
    local IFS=$'\t'
    printf '%s\n' "$*"
}

cmd_status() {
    GRAPH_REFRESH_ERR_RC=2   # sai tham số/cấu hình -> mã thoát 2
    local opt_project=""
    STATUS_PORC=0
    while [ $# -gt 0 ]; do
        case "$1" in
            --porcelain) STATUS_PORC=1; shift ;;
            --project)
                [ $# -ge 2 ] || die "--project cần một tham số"
                opt_project="$2"; shift 2 ;;
            *) die "Tham số không rõ: $1" ;;
        esac
    done
    load_config
    for c in git jq; do
        command -v "$c" >/dev/null 2>&1 || die "Thiếu lệnh bắt buộc: $c"
    done
    local -a projects=()
    if [ -n "$opt_project" ]; then
        local p
        p="$(cd "$opt_project" 2>/dev/null && pwd -P)" || die "Không thấy thư mục dự án: $opt_project"
        case "$p" in
            "$WORKSPACE_DIR"/*) ;;
            *) die "Dự án '$p' không nằm trong WORKSPACE_DIR ($WORKSPACE_DIR)." ;;
        esac
        projects=("$p")
    else
        local d plist frc
        plist="$(mktemp)"; frc=0
        discover_projects > "$plist" || frc=$?
        [ "$frc" = 0 ] || warn "Quét $WORKSPACE_DIR không đầy đủ (find báo lỗi truy cập — xem stderr), chỉ xử lý phần đọc được."
        while IFS= read -r d; do [ -n "$d" ] && projects+=("$d"); done < "$plist"
        rm -f "$plist"
    fi
    emit workspace "$WORKSPACE_DIR"
    [ ${#projects[@]} -gt 0 ] || { [ "$STATUS_PORC" = 1 ] || info "Không có dự án nào."; return 0; }

    timer_check

    local now stale=0 proj rel sd meta saved cur last_success last_attempt pr_res pr_ok hd
    local last_result err ref onset ds r1 s1 s2 desc br t
    now="$(date +%s)"
    for proj in "${projects[@]}"; do
        rel="${proj#"$WORKSPACE_DIR"/}"
        sd="$(project_state_dir "$proj")"
        meta="$sd/meta.env"
        [ "$STATUS_PORC" = 1 ] || echo "== $rel"
        pr_res="-"; pr_ok=0
        if [ -f "$meta" ]; then
            pr_ok="$(num "$(meta_getv "$meta" last_success)")"
            pr_res="$(meta_getv "$meta" last_result)"; pr_res="${pr_res:--}"
        fi
        emit project "$proj" "$rel" "$pr_res" "$pr_ok"
        scan_root_check "$proj" "$rel"
        if [ -f "$sd/restore.inflight" ]; then
            [ "$STATUS_PORC" = 1 ] || echo "   restore trước bị giết giữa chừng (restore.inflight còn sót) — update/restore sẽ ghi lại prev"
            stale=1; emit issue "$proj" restore-inflight
        fi
        if [ ! -f "$meta" ]; then
            [ "$STATUS_PORC" = 1 ] || echo "   chưa từng dựng đồ thị bằng graph-refresh"
            stale=1; emit issue "$proj" never-built; continue
        fi
        last_success="$(num "$(meta_getv "$meta" last_success)")"
        last_attempt="$(num "$(meta_getv "$meta" last_attempt)")"
        last_result="$(meta_getv "$meta" last_result)"; last_result="${last_result:-ok}"
        err="$(meta_getv "$meta" last_error)"
        if [ "$last_success" -gt 0 ]; then
            [ "$STATUS_PORC" = 1 ] || printf '   dựng thành công lần cuối: %s (%d giờ trước)\n' \
                "$(date -d "@$last_success" '+%Y-%m-%d %H:%M:%S' 2>/dev/null || date -r "$last_success" '+%Y-%m-%d %H:%M:%S')" \
                $(( (now - last_success) / 3600 ))
        else
            [ "$STATUS_PORC" = 1 ] || echo "   chưa có lần dựng thành công"
            stale=1; emit issue "$proj" no-success
        fi
        # Repo con nào lệch HEAD so với dấu vết đã lưu — so HỢP của hai phía
        # để repo MỚI THÊM (chỉ có trong cur) cũng được liệt kê là lệch.
        saved="$sd/fingerprint.txt"
        local drift=0
        if [ -f "$saved" ]; then
            # Mốc so reflog = "thời điểm chụp dấu vết" của lần dựng thành công
            # cuối (meta fp_captured); dự án dựng trước khi có trường này thì
            # lùi về last_success; chưa từng thành công thì dùng hiện tại.
            ref="$(meta_getv "$meta" fp_captured)"
            if ! [[ "$ref" =~ ^[0-9]+$ ]] || [ "$ref" -eq 0 ]; then ref="$last_success"; fi
            [ "$ref" -gt 0 ] || ref="$now"
            cur="$(mktemp)"; project_fingerprint "$proj" "$cur" 1
            # .graphifyignore đổi cũng làm update dựng lại — báo riêng một
            # dòng (không phải lệch repo nên không tính vào drift/onset).
            local ign_s ign_c
            ign_s="$(awk -F'\t' '$1=="ignore"{print $2}' "$saved" | head -n1)"
            ign_c="$(awk -F'\t' '$1=="ignore"{print $2}' "$cur" | head -n1)"
            if [ "$ign_s" != "$ign_c" ]; then
                [ "$STATUS_PORC" = 1 ] || echo "   lưu ý: .graphifyignore đã thay đổi so với lúc dựng (update sẽ dựng lại)"
                emit note "$proj" ignore-changed
            fi
            local repos
            repos="$( { awk -F'\t' '$1!="ignore"&&$1!="image"{print $1}' "$saved"
                        awk -F'\t' '$1!="ignore"&&$1!="image"{print $1}' "$cur"; } | sort -u )"
            onset=""
            while IFS= read -r r1; do
                [ -n "$r1" ] || continue
                s1="$(awk -F '\t' -v r="$r1" '$1==r{print $2}' "$saved" | head -n1)"
                s2="$(awk -F '\t' -v r="$r1" '$1==r{print $2}' "$cur" | head -n1)"
                [ "$s1" != "$s2" ] || continue
                drift=$((drift + 1))
                desc="$(repo_drift_desc "$proj" "$r1" "$s1" "$s2")"
                # s2 rỗng = repo không còn trong dấu vết hiện tại: thư mục có
                # thể vẫn tồn tại nhưng không còn là repo (bị ignore/xoá) —
                # git -C sẽ leo lên repo CHA, nên không đọc nhánh/reflog.
                if [ -z "$s2" ]; then
                    br="-"
                else
                    br="$(repo_branch "$proj/$r1")"
                fi
                [ "$STATUS_PORC" = 1 ] || printf '   lệch: %-28s %-14s HEAD=%-12s %s\n' "$r1" "$br" "${s2:0:12}" "$desc"
                hd="-"
                if [ -n "$s2" ]; then hd="${s2:0:12}"; fi
                emit drift "$proj" "$r1" "${br:--}" "$hd" "$desc"
                # Mốc bắt đầu lệch CỦA TỪNG repo: mục reflog HEAD sớm nhất sau
                # mốc chụp; repo không có reflog/mục phù hợp -> lùi về ref.
                # Lấy min trên mọi repo lệch (kể cả repo không có reflog).
                if [ -z "$s2" ]; then
                    t="$ref"
                else
                    t="$(reflog_onset "$proj/$r1" "$ref")"
                    [ -n "$t" ] || t="$ref"
                fi
                if [ -z "$onset" ] || [ "$t" -lt "$onset" ]; then onset="$t"; fi
            done <<< "$repos"
            rm -f "$cur"
            # "Đồ thị cũ" tính từ lúc BẮT ĐẦU LỆCH (reflog), không phải từ
            # last_success — dự án im lâu ngày rồi vừa commit thì chưa bị báo;
            # dự án lệch quá ngưỡng vẫn bị báo kể cả khi timer chưa chạy lại.
            if [ "$drift" -gt 0 ]; then
                ds="$onset"
                if [ $((now - ds)) -gt $((GRAPH_STALE_HOURS * 3600)) ]; then
                    stale=1; emit stale "$proj" "$ds" "$(( (now - ds) / 3600 ))" "$GRAPH_STALE_HOURS"
                    [ "$STATUS_PORC" = 1 ] || printf '   đồ thị cũ: bắt đầu lệch %s, đã %d giờ (ngưỡng %sh)\n' \
                        "$(date -d "@$ds" '+%Y-%m-%d %H:%M:%S' 2>/dev/null || date -r "$ds" '+%Y-%m-%d %H:%M:%S' 2>/dev/null || echo "$ds")" \
                        $(( (now - ds) / 3600 )) "$GRAPH_STALE_HOURS"
                fi
            fi
        else
            # Có meta (đã từng dựng) nhưng mất fingerprint.txt -> không còn
            # mốc để so, coi như chưa có mốc: báo và tính không ổn.
            [ "$STATUS_PORC" = 1 ] || echo "   (có trạng thái nhưng thiếu fingerprint.txt — không so được)"
            stale=1; emit issue "$proj" no-fingerprint
        fi
        # Lần dựng lỗi gần nhất cũng làm status báo không ổn (exit != 0).
        if [ "$last_result" = "error" ]; then
            stale=1; emit issue "$proj" build-error
            [ "$STATUS_PORC" = 1 ] || printf '   lỗi gần nhất: %s (lần thử %s)\n' "${err:-không rõ}" \
                "$(date -d "@$last_attempt" '+%Y-%m-%d %H:%M:%S' 2>/dev/null || date -r "$last_attempt" '+%Y-%m-%d %H:%M:%S' 2>/dev/null || echo '?')"
        elif [ "$last_result" = "restored" ]; then
            local lr
            lr="$(num "$(meta_getv "$meta" last_restored)")"
            emit note "$proj" restored
            [ "$STATUS_PORC" = 1 ] || printf '   đã khôi phục bản prev lúc %s (ghim tới khi code đổi)\n' \
                "$(date -d "@$lr" '+%Y-%m-%d %H:%M:%S' 2>/dev/null || date -r "$lr" '+%Y-%m-%d %H:%M:%S' 2>/dev/null || echo "$lr")"
        fi
        # last_error cũng đi kèm last_result=skipped/busy (vd container dừng,
        # khoá bận) — phải hiện, nếu không lỗi gần nhất bị ẩn hoàn toàn.
        case "$last_result" in
            skipped|busy)
                if [ -n "$err" ]; then
                    emit note "$proj" "last-attempt-$last_result"
                    [ "$STATUS_PORC" = 1 ] || printf '   lỗi gần nhất: %s (lần thử %s)\n' "$err" \
                        "$(date -d "@$last_attempt" '+%Y-%m-%d %H:%M:%S' 2>/dev/null || date -r "$last_attempt" '+%Y-%m-%d %H:%M:%S' 2>/dev/null || echo '?')"
                fi
                ;;
        esac
    done
    [ "$stale" = 0 ] || return 1
    return 0
}

# ============================================================================
# Lệnh: restore — khôi phục bản graphify-out/ trước đó (prev)
# ============================================================================
# Bản prev có hợp lệ để khôi phục không? Trả 0/1, in lý do ra stderr.
# graph_node_count = -1 loại cả graph.json hỏng lẫn object rỗng '{}' (thiếu
# mảng .nodes) — chỉ cần "là JSON object" là chưa đủ.
prev_is_valid() { # sd
    local sd="$1"
    [ -d "$sd/prev/graphify-out" ] || {
        warn "Không có bản graphify-out trước đó (prev) để khôi phục."; return 1; }
    [ -f "$sd/prev/graphify-out/graph.json" ] || {
        warn "Bản prev thiếu graph.json — không coi là hợp lệ."; return 1; }
    [ "$(graph_node_count "$sd/prev/graphify-out/graph.json")" != "-1" ] || {
        warn "Bản prev có graph.json không đọc được (sai định dạng/thiếu mảng nodes)."; return 1; }
    return 0
}

cmd_restore() {
    local opt_project="" opt_wait=0
    while [ $# -gt 0 ]; do
        case "$1" in
            --project) [ $# -ge 2 ] || die "--project cần một tham số"; opt_project="$2"; shift 2 ;;
            --wait) opt_wait=1; shift ;;
            *) die "Tham số không rõ: $1" ;;
        esac
    done
    [ -n "$opt_project" ] || die "restore cần --project <thư mục dự án>."
    load_config
    command -v jq >/dev/null 2>&1 || die "Thiếu lệnh bắt buộc: jq"
    local p sd
    p="$(cd "$opt_project" 2>/dev/null && pwd -P)" || die "Không thấy thư mục dự án: $opt_project"
    case "$p" in
        "$WORKSPACE_DIR"/*) ;;
        *) die "Dự án '$p' không nằm trong WORKSPACE_DIR ($WORKSPACE_DIR)." ;;
    esac
    sd="$(project_state_dir "$p")"
    # Kiểm tra nhanh TRƯỚC khi chờ khoá (fail-fast); kiểm tra LẠI sau khi đã
    # giữ khoá vì --wait có thể chờ lâu — tiến trình khác có thể đã xoay
    # prev trong lúc chờ.
    prev_is_valid "$sd" || die "Giữ nguyên graphify-out đang sống."
    acquire_lock "$opt_wait" || { info "Đang có một tiến trình graph-refresh khác chạy, thử lại sau."; return 1; }
    trap release_lock EXIT
    # Phục hồi inflight trước (bản dựng dở có thể đang ghi đè) rồi mới lấy
    # khoá khôi phục; không an toàn hoặc lỗi -> trả mã khác 0.
    recover_inflight "$sd" || die "Chưa phục hồi được trạng thái inflight của $(basename "$p"); giữ nguyên, thử lại sau."
    prev_is_valid "$sd" \
        || die "Bản prev đã thay đổi/không còn hợp lệ sau khi lấy khoá; giữ nguyên, thử lại sau."
    if [ -f "$sd/restore.inflight" ]; then
        info "Lần restore trước bị giết giữa chừng (restore.inflight còn sót) — sẽ ghi lại prev."
    fi
    local crc=0
    container_restore_lock || crc=$?
    [ "$crc" != 2 ] || die "Không an toàn để khôi phục $p (container bận hoặc không hỏi được docker); giữ nguyên graphify-out."
    # Dấu phục hồi: nếu bị giết giữa replace, graphify-out có thể lẫn file
    # cũ/mới -> recover_pending_restore/restore sau ghi lại nguyên prev.
    : > "$sd/restore.inflight" 2>/dev/null || true
    local rrc=0
    replace_graphify_out "$p" "$sd/prev/graphify-out" || rrc=1
    container_restore_unlock
    if [ "$rrc" != 0 ]; then
        warn "Khôi phục graphify-out của $p lỗi; giữ restore.inflight để update/restore sau hoàn tất."
        die "Khôi phục graphify-out của $p lỗi; giữ nguyên trạng thái để thử lại."
    fi
    rm -f "$sd/restore.inflight"
    # Trả dấu vết của BẢN PREV về fingerprint.txt (kèm mốc thời gian đã lưu
    # trong prev/build.env) để status so đúng code mà đồ thị đang hiển thị —
    # status sẽ báo lệch nếu code hiện tại khác code của prev.
    if [ -f "$sd/prev/fingerprint.txt" ]; then
        cp "$sd/prev/fingerprint.txt" "$sd/fingerprint.txt" \
            || warn "  ⚠️  Không trả được fingerprint.txt của prev về state dir."
        if [ -f "$sd/prev/build.env" ]; then
            local ls fc
            ls="$(meta_getv "$sd/prev/build.env" last_success)"
            fc="$(meta_getv "$sd/prev/build.env" fp_captured)"
            [ -n "$ls" ] && meta_set "$sd/meta.env" last_success "$ls"
            [ -n "$fc" ] && meta_set "$sd/meta.env" fp_captured "$fc"
        fi
    else
        warn "Bản prev không có dấu vết (state cũ) — status/update tạm dùng mốc gần nhất."
    fi
    # Ghim: chụp dấu vết HIỆN TẠI (chế độ light — không gồm dòng image, vì
    # container có thể chưa tồn tại và image id sẽ đổi khi container được
    # tạo lại) vào fingerprint.pinned — đồ thị prev được giữ cho tới khi
    # code thật sự đổi (needs_build bỏ qua khi pin khớp; --always vẫn ép
    # dựng; lần dựng thành công sau sẽ xoá pin).
    local pinf
    pinf="$(mktemp)"
    if project_fingerprint "$p" "$pinf" 1; then
        mv -f "$pinf" "$sd/fingerprint.pinned"
    else
        rm -f "$pinf"
        warn "  ⚠️  Không chụp được dấu vết hiện tại để ghim bản prev."
    fi
    meta_set "$sd/meta.env" last_result restored
    meta_set "$sd/meta.env" last_restored "$(date +%s)"
    info "Đã khôi phục graphify-out của ${p#"$WORKSPACE_DIR"/} từ bản prev (ghim tới khi code đổi; --always vẫn ép dựng)."
}

# ============================================================================
# Lệnh: timer — systemd user timer chạy 'update' định kỳ
# ============================================================================
# Cài 2 unit vào ${XDG_CONFIG_HOME:-~/.config}/systemd/user/ (ghi đè được bằng
# GRAPH_REFRESH_UNIT_DIR, dùng cho test), sinh từ systemd/*.in trong repo:
#   - graphify-refresh.service: oneshot gọi 'update', TimeoutStartSec tính
#     theo worst-case mỗi dự án (xem cmd_timer).
#   - graphify-refresh.timer: 3 giờ sáng mỗi ngày (OnCalendar), máy tắt lúc đó
#     thì chạy bù khi bật lại (Persistent).
# Giá trị escape cho sed replacement + systemd unit (dấu %, &, |, \).
unit_val() { printf '%s' "$1" | sed -e 's/[&|\\]/\\&/g' -e 's/%/%%/g'; }
cmd_timer() {
    local action="${1:-}"
    case "$action" in
        install|uninstall) ;;
        *) die "timer cần tham số install|uninstall." ;;
    esac
    command -v systemctl >/dev/null 2>&1 || die "Không thấy systemctl (cần systemd user session)."
    local unitdir="${GRAPH_REFRESH_UNIT_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/systemd/user}"
    local script_abs unit_service unit_timer
    script_abs="$(readlink -f "${BASH_SOURCE[0]}")"
    unit_service="$unitdir/graphify-refresh.service"
    unit_timer="$unitdir/graphify-refresh.timer"
    if [ "$action" = "install" ]; then
        # uninstall không cần cấu hình/mẫu unit — chỉ install mới cần.
        load_config
        local svc_in="$INFRA_DIR/systemd/graph-refresh.service.in"
        local tmr_in="$INFRA_DIR/systemd/graph-refresh.timer.in"
        [ -f "$svc_in" ] && [ -f "$tmr_in" ] \
            || die "Thiếu mẫu unit trong $INFRA_DIR/systemd/ (graph-refresh.service.in, graph-refresh.timer.in)."
        # TimeoutStartSec > TỔNG thời gian xấu nhất của MỘT lần 'update':
        # mỗi dự án có thể dựng HAI lần (graphify từ chối ghi -> thử --force),
        # mỗi lần = chờ khoá container (flock -w) + timeout -k (BUILD_TIMEOUT
        # + 15s grace); cộng thêm một lần chờ/giữ khoá container khi khôi
        # phục bản bị từ chối và biên IO chụp/khôi phục. Nhân số dự án + biên.
        local plist nproj per tsec
        plist="$(mktemp)"
        discover_projects > "$plist" 2>/dev/null || true
        nproj="$(grep -c . "$plist" || true)"
        rm -f "$plist"
        [ "$nproj" -ge 1 ] 2>/dev/null || nproj=1
        per=$(( 2 * (GRAPH_CONTAINER_LOCK_WAIT + GRAPH_BUILD_TIMEOUT + 15) \
                 + GRAPH_CONTAINER_LOCK_WAIT + 120 ))
        tsec=$(( nproj * per + 900 ))
        info "Sẽ làm:"
        info "  - ghi unit: $unit_service"
        info "  - ghi unit: $unit_timer"
        info "  - systemctl --user daemon-reload"
        info "  - systemctl --user enable --now graphify-refresh.timer"
        info "  - service chạy định kỳ: \"$script_abs\" update"
        info "  - TimeoutStartSec=${tsec}s ($nproj dự án × worst-case ${per}s + 900s biên)"
        info "    worst-case/dự án = 2×(chờ khoá ${GRAPH_CONTAINER_LOCK_WAIT}s + dựng ${GRAPH_BUILD_TIMEOUT}s + grace 15s)"
        info "    + chờ/giữ khoá container khi khôi phục ${GRAPH_CONTAINER_LOCK_WAIT}s + biên IO 120s"
        info "  - lịch: 3 giờ sáng mỗi ngày; máy tắt lúc đó thì chạy bù khi bật lại"
        info "  - TimeoutStartSec cố định lúc cài: chạy lại 'timer install' khi đổi"
        info "    GRAPH_BUILD_TIMEOUT/GRAPH_CONTAINER_LOCK_WAIT hoặc khi số dự án tăng nhiều."
        # Linger: không có thì timer user chỉ chạy khi có phiên đăng nhập.
        local linger
        linger="$(loginctl show-user "${USER:-$(id -un)}" -p Linger --value 2>/dev/null || true)"
        if [ "$linger" != "yes" ]; then
            warn "Linger chưa bật cho ${USER:-$(id -un)} — timer chỉ chạy khi phiên đăng nhập còn tồn tại."
            warn "  Bật bằng: loginctl enable-linger ${USER:-$(id -un)}"
        fi
        mkdir -p "$unitdir"
        # XDG_STATE_HOME trong shell không tự có trong service: ghim lại để
        # khoá/state của timer trùng với lệnh chạy tay.
        local state_env=""
        if [ -n "${XDG_STATE_HOME:-}" ] && [ "$XDG_STATE_HOME" != "$HOME/.local/state" ]; then
            state_env="Environment=XDG_STATE_HOME=$(unit_val "$XDG_STATE_HOME")"
        fi
        sed -e "s|@SCRIPT@|$(unit_val "$script_abs")|g" \
            -e "s|@TIMEOUT_START_SEC@|$tsec|g" \
            -e "s|@STATE_ENV@|$state_env|g" \
            "$svc_in" > "$unit_service"
        cp "$tmr_in" "$unit_timer"
        # Kiểm chứng unit vừa sinh: LỖI -> dừng, không enable timer hỏng.
        if command -v systemd-analyze >/dev/null 2>&1; then
            local vout
            if ! vout="$(systemd-analyze --user verify "$unit_service" "$unit_timer" 2>&1)"; then
                printf '%s\n' "$vout" >&2
                rm -f "$unit_service" "$unit_timer"
                die "systemd-analyze verify báo lỗi unit — đã xoá unit, không enable."
            fi
        fi
        systemctl --user daemon-reload
        systemctl --user enable --now graphify-refresh.timer
        info "Đã cài systemd user timer 'graphify-refresh'."
        info "  unit: $unit_timer"
        info "  xem lịch: systemctl --user list-timers graphify-refresh.timer"
        info "  xem trạng thái: \"$script_abs\" status"
    else
        info "Sẽ làm:"
        info "  - systemctl --user disable --now graphify-refresh.timer"
        info "  - xoá $unit_service và $unit_timer"
        info "  - systemctl --user daemon-reload"
        systemctl --user disable --now graphify-refresh.timer \
            || warn "systemctl disable --now thất bại (timer có thể chưa cài); vẫn xoá file unit."
        rm -f "$unit_service" "$unit_timer"
        systemctl --user daemon-reload \
            || warn "systemctl daemon-reload thất bại."
        info "Đã gỡ systemd user timer 'graphify-refresh'."
    fi
}

cmd_lock_path() {
    load_config
    printf '%s\n' "$GLOBAL_LOCK"
}

usage() {
    sed -n '2,25p' "$0" | sed 's/^# \{0,1\}//'
}

main() {
    local cmd="${1:-}"
    [ -n "$cmd" ] || { usage; exit 1; }
    shift
    case "$cmd" in
        update) cmd_update "$@" ;;
        status) cmd_status "$@" ;;
        restore) cmd_restore "$@" ;;
        timer) cmd_timer "$@" ;;
        lock-path) cmd_lock_path "$@" ;;
        -h|--help|help) usage ;;
        *) die "Lệnh không rõ: $cmd (xem graph-refresh.sh --help)" ;;
    esac
}

# Chỉ chạy main khi được thực thi trực tiếp (cho phép test source file này).
if [ "${BASH_SOURCE[0]}" = "${0}" ]; then
    main "$@"
fi
