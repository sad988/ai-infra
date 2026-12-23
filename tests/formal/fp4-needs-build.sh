#!/usr/bin/env bash
# FP-4 — needs_build: bảng chân trị throttle. Dựng khi: chưa từng dựng, dấu vết
# đổi, --always, hoặc lỗi đã quá GRAPH_RETRY_HOURS / attempt khác. Bỏ qua khi:
# dấu vết giống + đã từng thành công, hoặc lỗi gần đây + cùng dấu vết attempt.
set -uo pipefail
cd "$(dirname "$0")/../.."
. ./graph-refresh.sh
set +e

T="$(mktemp -d)"; trap 'chmod -R u+rwx "$T" 2>/dev/null; rm -rf "$T"' EXIT
export WORKSPACE_DIR="$T/ws"; mkdir -p "$WORKSPACE_DIR"
export GRAPH_REFRESH_ENV_FILE="$T/no-such.env"
load_config   # lấy mặc định GRAPH_RETRY_HOURS/STALE_HOURS

fail=0 total=0
sd="$T/state"; mkdir -p "$sd"
cur="$T/cur"; printf 'fp-v1\n' > "$cur"
nb() { needs_build "$sd" "$cur" "${1:-0}" 2>/dev/null; echo $?; }
ck() { # WANT_ALWAYS WANT_RC DESC
    local want="$1" got; shift
    got="$(nb "$@")"
    total=$((total+1))
    if [ "$got" = "$want" ]; then echo "  ok: $*"; else echo "FP-4 FAIL: $* -> $got, mong $want" >&2; fail=$((fail+1)); fi
}
reset_meta() { rm -f "$sd"/meta.env "$sd"/fingerprint.txt "$sd"/fingerprint.attempt; }

# 1) chưa từng dựng -> cần
reset_meta; ck 0 0 "chưa từng dựng"
# 2) fingerprint giống + last_success -> bỏ
cp "$cur" "$sd/fingerprint.txt"; meta_set "$sd/meta.env" last_success "$(date +%s)"
ck 1 0 "giống + thành công -> bỏ"
# 3) dấu vết đổi -> cần
printf 'fp-v2\n' > "$cur"; ck 0 0 "dấu vết đổi -> cần"; printf 'fp-v1\n' > "$cur"
# 4) --always -> cần
ck 0 1 "--always -> cần"
# 5) lỗi gần đây + cùng attempt -> chờ
#    (fingerprint.txt = dấu vết THÀNH CÔNG cũ 'fp-old', khác cur='fp-v1')
printf 'fp-old\n' > "$sd/fingerprint.txt"
meta_set "$sd/meta.env" last_result error; meta_set "$sd/meta.env" last_attempt "$(date +%s)"
cp "$cur" "$sd/fingerprint.attempt"
ck 1 0 "lỗi < RETRY_HOURS + cùng dấu vết -> chờ"
# 6) lỗi gần đây nhưng attempt KHÁC -> thử ngay
printf 'fp-khac\n' > "$sd/fingerprint.attempt"
ck 0 0 "lỗi nhưng dấu vết đã đổi -> thử ngay"
# 7) lỗi ĐÃ QUÁ RETRY_HOURS -> thử lại
printf 'fp-v1\n' > "$sd/fingerprint.attempt"
meta_set "$sd/meta.env" last_attempt "$(( $(date +%s) - (GRAPH_RETRY_HOURS + 1) * 3600 ))"
ck 0 0 "lỗi quá RETRY_HOURS -> thử lại"
# 8) last_result=ok + dấu vết giống dấu vết thành công -> bỏ qua
#    (last_attempt cũ KHÔNG gây throttle vì chỉ last_result=error mới throttle)
cp "$cur" "$sd/fingerprint.txt"
meta_set "$sd/meta.env" last_result ok
ck 1 0 "last_result=ok -> bỏ (không throttle)"

# ============================================================================
# FP-4b — update THẬT: commit đến GIỮA LÚC dựng phải kích hoạt dựng lại ở lần
# sau (fingerprint.attempt ghi dấu vết TRƯỚC khi dựng, không phải sau);
# không commit thì lần sau bỏ qua.
# ============================================================================
export WORKSPACE_DIR="$T/ws4" XDG_STATE_HOME="$T/xd4"
export GRAPH_MOCK_LOG="$T/docker4.log" GRAPH_MOCK_STATE_DIR="$T/mockstate4"
export GRAPH_CONTAINER=graphify-server GRAPHIFY_MOCK_SCENARIO=slow GRAPH_MOCK_SLOW=2
mkdir -p "$WORKSPACE_DIR" "$GRAPH_MOCK_STATE_DIR"; : > "$GRAPH_MOCK_LOG"
export PATH="$PWD/tests/mockbin:$PATH"
P4="$WORKSPACE_DIR/proj"; mkdir -p "$P4/graphify-out"
git -C "$P4" init -qb main >/dev/null 2>&1
git -C "$P4" -c user.email=t@t -c user.name=t commit -qm i --allow-empty >/dev/null 2>&1
jq -n '{nodes:[range(400)|{id:.}],links:[]}' > "$P4/graphify-out/graph.json"
printf '{"files":[]}\n' > "$P4/graphify-out/manifest.json"

# Lần 1: dựng chậm; commit TRONG LÚC dựng -> HEAD đổi sau fingerprint.attempt
bash "$PWD/graph-refresh.sh" update --project "$P4" --create >/dev/null 2>&1 &
UPID=$!
sleep 1
echo mid > "$P4/mid.txt"
git -C "$P4" add -A; git -C "$P4" -c user.email=t@t -c user.name=t commit -qm mid >/dev/null 2>&1
wait $UPID; u1=$?
calls1="$(grep -c 'graphify update' "$GRAPH_MOCK_LOG")"
[ "$u1" = 0 ] && [ "$calls1" = 1 ] \
    || { echo "FP-4b FAIL: lần dựng đầu rc=$u1 calls=$calls1" >&2; fail=$((fail+1)); }

# Lần 2: HEAD đã đổi so với fingerprint.txt -> phải dựng lại ĐÚNG 1 lần
: > "$GRAPH_MOCK_LOG"
bash "$PWD/graph-refresh.sh" update --project "$P4" >/dev/null 2>&1; u2=$?
calls2="$(grep -c 'graphify update' "$GRAPH_MOCK_LOG")"
[ "$u2" = 0 ] && [ "$calls2" = 1 ] \
    || { echo "FP-4b FAIL: commit giữa lúc dựng không kích rebuild (rc=$u2 calls=$calls2)" >&2; fail=$((fail+1)); }

# Lần 3: không đổi gì -> bỏ qua (không gọi graphify)
: > "$GRAPH_MOCK_LOG"
bash "$PWD/graph-refresh.sh" update --project "$P4" >/dev/null 2>&1; u3=$?
calls3="$(grep -c 'graphify update' "$GRAPH_MOCK_LOG")"
[ "$u3" = 0 ] && [ "$calls3" = 0 ] \
    || { echo "FP-4b FAIL: không đổi vẫn dựng (rc=$u3 calls=$calls3)" >&2; fail=$((fail+1)); }

echo "FP-4: $total ca bảng chân trị + update thật, $fail sai"
[ "$fail" = 0 ]
