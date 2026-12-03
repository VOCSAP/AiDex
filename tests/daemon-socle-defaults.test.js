/**
 * With no flag and no setting passed, the direct server behaves as it always
 * did. These assertions hold on the build before and after the daemon
 * groundwork: they pin the defaults, not the new knobs.
 */

import { beforeAll, describe, expect, test } from '@jest/globals';

import { runProbe } from './helpers/build-probe.js';

const DEFAULTS_PROBE = `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const B = process.env.AIDEX_BUILD_URL;
const work = process.env.PROBE_WORK;
const { createDatabase, openDatabase } = await import(B + 'db/database.js');
const { GlobalDatabase } = await import(B + 'db/global-database.js');
const { _searchDbAccessor } = await import(B + 'embeddings/store.js');
const { globalQuery } = await import(B + 'commands/global/global-query.js');
const { init } = await import(B + 'commands/init.js');
const { query } = await import(B + 'commands/query.js');

const busyTimeout = db => db.pragma('busy_timeout', { simple: true });
const out = {};

const project = createDatabase(join(work, 'index.db'), 'p', work);
out.projectBusyTimeout = busyTimeout(project.db);
project.close();

const global = new GlobalDatabase();
out.globalBusyTimeout = busyTimeout(global.db);
global.close();
out.storeBusyTimeout = busyTimeout(_searchDbAccessor());

const dir = join(work, 'proj');
mkdirSync(join(dir, 'src'), { recursive: true });
const source = pad => pad + 'export function defaultsTarget(): number { return 1; }\\n';
writeFileSync(join(dir, 'src', 'a.ts'), source(''));
await init({ path: dir });
writeFileSync(join(dir, 'src', 'a.ts'), source('// pad\\n'));
const result = query({ path: dir, term: 'defaultsTarget' });
out.staleFilesAfterQuery = result.staleFiles;
out.lineAfterQuery = result.matches[0].lineNumber;

const registry = new GlobalDatabase();
registry.registerProject(dir, 'proj', { files: 1, items: 1, methods: 0, types: 0, sizeBytes: 1, languages: [], lastIndexed: null });
registry.close();
const first = globalQuery({ term: 'defaultsTarget' });
const second = globalQuery({ term: 'defaultsTarget' });
out.globalQueryCached = [first.cached, second.cached];
out.globalQueryFound = first.totalMatches;

console.log('PROBE_RESULT ' + JSON.stringify(out));
`;

describe('direct server defaults', () => {
    let result;
    beforeAll(() => {
        result = runProbe(DEFAULTS_PROBE);
    }, 90000);

    test('SQLite connections keep better-sqlite3\'s 5000 ms wait', () => {
        expect(result.projectBusyTimeout).toBe(5000);
        expect(result.globalBusyTimeout).toBe(5000);
        expect(result.storeBusyTimeout).toBe(5000);
    });

    test('the global query cache answers a repeated query', () => {
        expect(result.globalQueryFound).toBeGreaterThan(0);
        expect(result.globalQueryCached).toEqual([false, true]);
    });

    test('aidex_query reindexes a stale file it returns', () => {
        expect(result.staleFilesAfterQuery).toEqual([]);
        expect(result.lineAfterQuery).toBe(2);
    });
});
