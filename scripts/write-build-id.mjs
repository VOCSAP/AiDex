// Writes build/.build-id, the identifier a long-running process compares to the
// disk to learn that the build it loaded was replaced. Last step of `npm run build`.
// The file is replaced by a rename, so a reader never sees it empty or partial.
// Usage: node scripts/write-build-id.mjs [build-dir]

import { randomUUID } from 'node:crypto';
import { renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'build');
const buildDir = process.argv[2] ? resolve(process.argv[2]) : defaultDir;

const target = join(buildDir, '.build-id');
const staging = `${target}.tmp`;
writeFileSync(staging, `${randomUUID()}\n`);

// Windows refuses the rename while a process, such as a running daemon, has the
// target open: try again for about 0.9 s.
const delays = [1, 2, 4, 8, 16, 32, ...Array(13).fill(64)];
for (let attempt = 0; ; attempt += 1) {
    try {
        renameSync(staging, target);
        break;
    } catch (err) {
        if (err.code !== 'EPERM' || attempt === delays.length) {
            rmSync(staging, { force: true });
            throw err;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delays[attempt]);
    }
}
