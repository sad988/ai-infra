#!/usr/bin/env bash
# tests/run.sh — chạy toàn bộ test của graph-refresh.sh.
# Mỗi file test-*.sh tự quản lý thư mục tạm (mktemp) và docker giả trong PATH.
set -uo pipefail
cd "$(dirname "$0")"

TOTAL_RUN=0 TOTAL_FAIL=0
FAILED_TESTS=()
for t in test-*.sh; do
    [ -e "$t" ] || continue
    echo "▶ $t"
    if bash "$t"; then
        :
    else
        TOTAL_FAIL=$((TOTAL_FAIL + 1))
        FAILED_TESTS+=("$t")
    fi
done

echo "=================================================="
if [ "$TOTAL_FAIL" = 0 ]; then
    echo "🎉 Tất cả test đều đạt."
else
    echo "❌ $TOTAL_FAIL test hỏng: ${FAILED_TESTS[*]}"
fi
exit "$TOTAL_FAIL"
