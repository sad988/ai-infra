#!/usr/bin/env bash
# FP-1 — decide_build là hàm thuần: với mọi (old,new,pct,dep,ovr) nó phải khớp
# mô hình tham chiếu: chấp nhận iff dep=0 AND new>=0 AND (ovr=1 OR old<=0 OR
# new>=old OR (old-new)*100 <= pct*old).
set -uo pipefail
cd "$(dirname "$0")/../.."
. ./graph-refresh.sh
set +e

model() { # old new pct dep ovr -> 0 chấp nhận / 1 từ chối
    local old="$1" new="$2" pct="$3" dep="$4" ovr="$5"
    [ "$dep" = 1 ] && return 1
    [ "$new" -lt 0 ] && return 1
    [ "$ovr" = 1 ] && return 0
    { [ "$old" -le 0 ] || [ "$new" -ge "$old" ]; } && return 0
    [ $(( (old - new) * 100 )) -le $(( pct * old )) ]
}

fail=0 total=0
for old in 0 1 2 100 400 1000; do
    for new in -1 0 1 50 399 400 401 2000; do
        for pct in 0 1 5 10 100; do
            for dep in 0 1; do
                for ovr in 0 1; do
                    total=$((total + 1))
                    decide_build "$old" "$new" "$pct" "$dep" "$ovr"; a=$?
                    model "$old" "$new" "$pct" "$dep" "$ovr"; m=$?
                    if [ "$a" != "$m" ]; then
                        echo "FP-1 FAIL: decide_build $old $new $pct $dep $ovr -> $a, model -> $m" >&2
                        fail=$((fail + 1))
                    fi
                done
            done
        done
    done
done
echo "FP-1: $total ca, $fail sai"
[ "$fail" = 0 ]
