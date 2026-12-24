// FP-1..FP-5 — property/conformance tests cho graph-refresh.sh.
// Mỗi FP chạy một helper bash (tests/formal/fpN-*.sh) thực hiện kiểm tra
// thuộc tính trên code thật; vitest chỉ làm harness báo pass/fail.
import { test } from 'vitest';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');

const cases = [
    ['FP-1 decide_build khớp mô hình tham chiếu', 'fp1-decide-build.sh'],
    ['FP-2 dấu vết ổn định và nhạy đúng', 'fp2-fingerprint.sh'],
    ['FP-3 lọc .graphifyignore đúng ngữ nghĩa git', 'fp3-ignore-filter.sh'],
    ['FP-4 needs_build đúng bảng chân trị throttle', 'fp4-needs-build.sh'],
    ['FP-5 khôi phục nguyên tử giữ byte+mtime', 'fp5-atomic-restore.sh'],
];

for (const [name, file] of cases) {
    test(name, () => {
        try {
            execFileSync('bash', [join(here, file)], {
                cwd: root,
                encoding: 'utf8',
                timeout: 120000,
            });
        } catch (e) {
            throw new Error(`FP helper ${file} thất bại:\n${e.stderr || e.message}`);
        }
    }, 130000);
}
