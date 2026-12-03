/**
 * A full rebuild replaces an index in one transaction.
 */

import { spawnSync } from 'child_process';
import { mkdtempSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { afterEach, describe, expect, test } from '@jest/globals';
import Database from 'better-sqlite3';

import { init, LINE_RANGES_SCHEMA } from '../build/commands/init.js';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const INIT_MODULE = pathToFileURL(join(REPO_ROOT, 'build', 'commands', 'init.js')).href;

const SNAPSHOT = `SELECT
    (SELECT group_concat(path) FROM (SELECT path FROM files ORDER BY path)) AS files,
    (SELECT group_concat(term) FROM (SELECT term FROM items ORDER BY term)) AS terms,
    (SELECT COUNT(*) FROM occurrences) AS occurrences,
    (SELECT value FROM metadata WHERE key = 'schema_version') AS schema`;

// The child dies while the rebuild reads its last source file, after reading
// the index through a second connection, as any concurrent reader would.
const CHILD_SCRIPT = `
import fs from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';

const Database = createRequire(${JSON.stringify(join(REPO_ROOT, 'package.json'))})('better-sqlite3');
const project = process.env.PROBE_PROJECT;
const realRead = fs.readFileSync;
fs.readFileSync = (path, ...rest) => {
    if (basename(String(path)) === 'c.ts') {
        const reader = new Database(join(project, '.aidex', 'index.db'), { readonly: true });
        const seen = reader.prepare(process.env.PROBE_SNAPSHOT).get();
        reader.close();
        fs.writeSync(1, JSON.stringify(seen));
        process.kill(process.pid, 'SIGKILL');
    }
    return realRead(path, ...rest);
};
syncBuiltinESMExports();

const { init } = await import(${JSON.stringify(INIT_MODULE)});
await init({ path: project, fresh: process.env.PROBE_FRESH === '1' });
fs.writeSync(1, 'the rebuild was not interrupted');
`;

const tempDirs = [];

function project() {
    const dir = mkdtempSync(join(tmpdir(), 'aidex-atomic-rebuild-'));
    tempDirs.push(dir);
    writeFileSync(join(dir, 'a.ts'), 'export function alphaTerm(): number { return 1; }\n');
    writeFileSync(join(dir, 'b.ts'), 'export function betaTerm(): number { return 2; }\n');
    writeFileSync(join(dir, 'c.ts'), 'export function gammaTerm(): number { return 3; }\n');
    return dir;
}

function withDb(dir, fn) {
    const db = new Database(join(dir, '.aidex', 'index.db'));
    try {
        return fn(db);
    } finally {
        db.close();
    }
}

const snapshot = (dir) => withDb(dir, (db) => db.prepare(SNAPSHOT).get());

function interruptedInit(dir, fresh) {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', CHILD_SCRIPT], {
        encoding: 'utf-8',
        timeout: 20000,
        env: { ...process.env, PROBE_PROJECT: dir, PROBE_SNAPSHOT: SNAPSHOT, PROBE_FRESH: fresh ? '1' : '0' },
    });
    if (!run.stdout.startsWith('{')) {
        throw new Error(`the child did not reach the last file: ${run.stdout}${run.stderr}`);
    }
    return JSON.parse(run.stdout);
}

afterEach(() => {
    while (tempDirs.length) {
        rmSync(tempDirs.pop(), { recursive: true, force: true });
    }
});

describe('full rebuild of an index', () => {
    test('a concurrent reader sees the previous index, and a rebuild killed mid-way leaves it intact', async () => {
        const dir = project();
        expect((await init({ path: dir })).success).toBe(true);
        const before = snapshot(dir);
        expect(before.files).toBe('a.ts,b.ts,c.ts');

        const seenDuringRebuild = interruptedInit(dir, true);

        expect(seenDuringRebuild).toEqual(before);
        expect(snapshot(dir)).toEqual(before);
    }, 30000);

    test('a schema migration killed mid-way keeps the old index and is run again by the next init', async () => {
        const dir = project();
        expect((await init({ path: dir })).success).toBe(true);
        withDb(dir, (db) => {
            db.prepare("UPDATE metadata SET value = '1.4' WHERE key = 'schema_version'").run();
        });
        const before = snapshot(dir);

        const seenDuringRebuild = interruptedInit(dir, false);

        expect(seenDuringRebuild).toEqual(before);
        expect(snapshot(dir)).toEqual(before);
        const resumed = await init({ path: dir });
        expect(resumed).toMatchObject({ lineRangesUpgraded: true, filesIndexed: 3, errors: [] });
        expect(snapshot(dir)).toEqual({ ...before, schema: LINE_RANGES_SCHEMA });
    }, 30000);

    test('a completed full rebuild drops what the tree no longer holds', async () => {
        const dir = project();
        expect((await init({ path: dir })).success).toBe(true);
        unlinkSync(join(dir, 'b.ts'));
        writeFileSync(join(dir, 'a.ts'), 'export function AlphaTerm(): number { return 1; }\n');

        const rebuilt = await init({ path: dir, fresh: true });

        expect(rebuilt).toMatchObject({ success: true, filesIndexed: 2, errors: [] });
        const after = snapshot(dir);
        expect(after.files).toBe('a.ts,c.ts');
        expect(after.terms.split(',')).toEqual(expect.arrayContaining(['AlphaTerm', 'gammaTerm']));
        expect(after.terms.split(',')).not.toContain('betaTerm');
    });

    test('an incremental init keeps the unchanged files', async () => {
        const dir = project();
        expect((await init({ path: dir })).success).toBe(true);
        const before = snapshot(dir);

        const again = await init({ path: dir });

        expect(again).toMatchObject({ filesIndexed: 0, filesSkipped: 3, errors: [] });
        expect(snapshot(dir)).toEqual(before);
    });
});
