// Writes build/.build-id, the identifier a long-running process compares to the
// disk to learn that the build it loaded was replaced. Last step of `npm run build`.
// The file is replaced by a rename, so a reader never sees it empty or partial.
// Usage: node scripts/write-build-id.mjs [build-dir]

import { randomUUID } from 'node:crypto';
import { renameSync, writeFileSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const defaultDir = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'build');
const buildDir = process.argv[2] ? resolve(process.argv[2]) : defaultDir;

const target = join(buildDir, '.build-id');
const staging = `${target}.tmp`;
writeFileSync(staging, `${randomUUID()}\n`);
renameSync(staging, target);
