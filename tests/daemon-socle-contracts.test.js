/**
 * Groundwork a host that shares one process between sessions builds on: work
 * that outlives a tool call is tracked, index writes can be left to the host,
 * the SQLite wait and the global-query cache are settable, and two caches stop
 * keeping a first answer forever.
 *
 * Each scenario runs in a child process against the compiled build, with its
 * own HOME.
 */

import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, jest, test } from '@jest/globals';

import { runProbe } from './helpers/build-probe.js';
import { resolveAidexNode } from './helpers/node-interpreter-guard.js';

jest.setTimeout(120000);

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

const once = fn => {
    let value;
    return () => (value ??= fn());
};

// ------------------------------------------------------------------
// skipStaleReindex
// ------------------------------------------------------------------

const SKIP_PROBE = `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const B = process.env.AIDEX_BUILD_URL;
const work = process.env.PROBE_WORK;
const { openDatabase } = await import(B + 'db/database.js');
const { init } = await import(B + 'commands/init.js');
const { query } = await import(B + 'commands/query.js');

const dir = join(work, 'proj');
mkdirSync(join(dir, 'src'), { recursive: true });
const source = pad => pad + 'export function skipTarget(): number { return 1; }\\n';
writeFileSync(join(dir, 'src', 'a.ts'), source(''));
await init({ path: dir });

const hash = () => {
    const db = openDatabase(join(dir, '.aidex', 'index.db'), true);
    try { return db.db.prepare("SELECT hash FROM files WHERE path = 'src/a.ts'").get().hash; }
    finally { db.close(); }
};
const indexed = hash();
writeFileSync(join(dir, 'src', 'a.ts'), source('// pad\\n'));

const skipped = query({ path: dir, term: 'skipTarget', skipStaleReindex: true });
const afterSkip = hash();
const normal = query({ path: dir, term: 'skipTarget' });

console.log('PROBE_RESULT ' + JSON.stringify({
    skipped: { staleFiles: skipped.staleFiles, line: skipped.matches[0].lineNumber, indexUntouched: afterSkip === indexed },
    normal: { staleFiles: normal.staleFiles, line: normal.matches[0].lineNumber, indexRewritten: hash() !== indexed },
}));
`;

describe('query skipStaleReindex', () => {
    const result = once(() => runProbe(SKIP_PROBE));

    test('reports the stale file and leaves the index untouched', () => {
        const { skipped } = result();
        expect(skipped.staleFiles).toEqual(['src/a.ts']);
        expect(skipped.line).toBe(1);
        expect(skipped.indexUntouched).toBe(true);
    });

    test('without the flag the same call still reindexes', () => {
        const { normal } = result();
        expect(normal.staleFiles).toEqual([]);
        expect(normal.line).toBe(2);
        expect(normal.indexRewritten).toBe(true);
    });
});

const HOST_OPTION_PROBE = `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const B = process.env.AIDEX_BUILD_URL;
const work = process.env.PROBE_WORK;
const { openDatabase } = await import(B + 'db/database.js');
const { init } = await import(B + 'commands/init.js');
const { handleToolCall } = await import(B + 'server/tools.js');

const source = pad => pad + 'export function hostTarget(): number { return 1; }\\n';
const scenario = async (name, call) => {
    const dir = join(work, name);
    mkdirSync(join(dir, 'src'), { recursive: true });
    writeFileSync(join(dir, 'src', 'a.ts'), source(''));
    await init({ path: dir });
    const hash = () => {
        const db = openDatabase(join(dir, '.aidex', 'index.db'), true);
        try { return db.db.prepare("SELECT hash FROM files WHERE path = 'src/a.ts'").get().hash; }
        finally { db.close(); }
    };
    const indexed = hash();
    writeFileSync(join(dir, 'src', 'a.ts'), source('// pad\\n'));
    const text = (await call(dir)).content[0].text;
    return {
        indexRewritten: hash() !== indexed,
        reportsStale: text.includes('changed on disk since indexing'),
        line: /:(\\d+) \\(method\\)/.exec(text)?.[1] ?? null,
    };
};

const out = {};
out.noOption = await scenario('no-option', dir => handleToolCall('aidex_query', { path: dir, term: 'hostTarget' }));
out.hostOption = await scenario('host-option', dir => handleToolCall('aidex_query', { path: dir, term: 'hostTarget' }, { skipStaleReindex: true }));
out.keyInArgs = await scenario('key-in-args', dir => handleToolCall('aidex_query', { path: dir, term: 'hostTarget', skipStaleReindex: true }));
console.log('PROBE_RESULT ' + JSON.stringify(out));
`;

describe('skipStaleReindex through handleToolCall', () => {
    const result = once(() => runProbe(HOST_OPTION_PROBE));

    test('without the host option aidex_query reindexes the stale file it returns', () => {
        expect(result().noOption).toEqual({ indexRewritten: true, reportsStale: false, line: '2' });
    });

    test('the host option lists the stale file and leaves the index untouched', () => {
        expect(result().hostOption).toEqual({ indexRewritten: false, reportsStale: true, line: '1' });
    });

    test('the same key in the tool arguments has no effect', () => {
        expect(result().keyInArgs).toEqual({ indexRewritten: true, reportsStale: false, line: '2' });
    });
});

// ------------------------------------------------------------------
// background tasks
// ------------------------------------------------------------------

const SLOW_EMBEDDINGS_HOOKS = `
export async function load(url, context, next) {
    const loaded = await next(url, context);
    if (!url.endsWith('/embeddings/index.js')) return loaded;
    const source = loaded.source.toString()
        .replace('export function getEmbeddings()', 'function realGetEmbeddings()');
    return {
        ...loaded,
        shortCircuit: true,
        source: source + \`
export function getEmbeddings() {
    const slow = () => new Promise(resolve => setTimeout(resolve, Number(process.env.STUB_DELAY_MS)));
    return { ...realGetEmbeddings(), updateFile: slow, removeFile: slow, onNoteChanged: slow, onTaskChanged: slow };
}\`,
    };
}
`;

const BACKGROUND_PROBE = `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const B = process.env.AIDEX_BUILD_URL;
const work = process.env.PROBE_WORK;
const { init } = await import(B + 'commands/init.js');
const { update, remove } = await import(B + 'commands/update.js');
const { note } = await import(B + 'commands/note.js');
const { task } = await import(B + 'commands/task.js');
const { pendingBackground } = await import(B + 'commands/background-tasks.js');

const dir = join(work, 'proj');
mkdirSync(join(dir, 'src'), { recursive: true });
const file = join(dir, 'src', 'a.ts');
writeFileSync(file, 'export function bgTarget(): number { return 1; }\\n');
await init({ path: dir });

const waitedMs = async (call) => {
    const outcome = call();
    const started = Date.now();
    await pendingBackground();
    return { waited: Date.now() - started, success: outcome.success ?? outcome.removed ?? null };
};

const out = {};
writeFileSync(file, '// edit\\nexport function bgTarget(): number { return 1; }\\n');
out.update = await waitedMs(() => update({ path: dir, file: 'src/a.ts' }));
out.note = await waitedMs(() => note({ path: dir, note: 'remember' }));
out.task = await waitedMs(() => task({ path: dir, action: 'create', title: 'a task' }));
out.remove = await waitedMs(() => remove({ path: dir, file: 'src/a.ts' }));
console.log('PROBE_RESULT ' + JSON.stringify(out));
`;

describe('background tasks', () => {
    const result = once(() => runProbe(BACKGROUND_PROBE, {
        hooksSource: SLOW_EMBEDDINGS_HOOKS,
        env: { STUB_DELAY_MS: '600' },
    }));

    test.each(['update', 'note', 'task', 'remove'])(
        '%s registers its embeddings refresh until it settles',
        site => {
            expect(result()[site].success).toBe(true);
            expect(result()[site].waited).toBeGreaterThanOrEqual(300);
        },
    );
});

const REGISTRY_PROBE = `
const B = process.env.AIDEX_BUILD_URL;
const { trackBackground, pendingBackground } = await import(B + 'commands/background-tasks.js');

const unhandled = [];
process.on('unhandledRejection', e => unhandled.push(String(e)));

const sleep = ms => new Promise(r => setTimeout(r, ms));
const out = {};

trackBackground(Promise.reject(new Error('refresh failed')));
await pendingBackground();
await sleep(20);
out.unhandledAfterRejection = unhandled;

const order = [];
trackBackground(sleep(100).then(() => {
    order.push('first');
    trackBackground(sleep(100).then(() => order.push('added while waiting')));
}));
await pendingBackground();
out.order = order;

const started = Date.now();
await pendingBackground();
out.emptyWaitMs = Date.now() - started;

console.log('PROBE_RESULT ' + JSON.stringify(out));
`;

describe('background task registry', () => {
    const run = once(() => runProbe(REGISTRY_PROBE));

    test('a failed task leaves the registry and raises nothing', () => {
        expect(run().unhandledAfterRejection).toEqual([]);
    });

    test('waiting covers tasks added while waiting, and an empty registry returns at once', () => {
        const result = run();
        expect(result.order).toEqual(['first', 'added while waiting']);
        expect(result.emptyWaitMs).toBeLessThan(50);
    });
});

// ------------------------------------------------------------------
// SQLite wait
// ------------------------------------------------------------------

const BUSY_PROBE = `
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const B = process.env.AIDEX_BUILD_URL;
const work = process.env.PROBE_WORK;
const { setBusyTimeout, busyTimeoutOptions } = await import(B + 'db/busy-timeout.js');
const { createDatabase, AiDexDatabase } = await import(B + 'db/database.js');
const { GlobalDatabase } = await import(B + 'db/global-database.js');
const { _searchDbAccessor, _closeEmbeddingsDb, openProjectIndexDb } = await import(B + 'embeddings/store.js');

const busyTimeout = db => db.pragma('busy_timeout', { simple: true });
const dbPath = join(work, 'index.db');
const out = {};

createDatabase(dbPath, 'p', work).close();
new GlobalDatabase().close();

out.storeOpenedDefault = busyTimeout(_searchDbAccessor());
setBusyTimeout(250);
out.storeFollowsSet = busyTimeout(_searchDbAccessor());
setBusyTimeout(null);
out.storeFollowsReset = busyTimeout(_searchDbAccessor());
_closeEmbeddingsDb();

setBusyTimeout(250);
const writer = new AiDexDatabase({ dbPath });
const holder = new AiDexDatabase({ dbPath });
out.project = busyTimeout(writer.db);

const registry = new GlobalDatabase();
out.global = busyTimeout(registry.db);
registry.close();
out.store = busyTimeout(_searchDbAccessor());

holder.db.exec('BEGIN IMMEDIATE');
const started = Date.now();
try {
    writer.db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('k', 'v')").run();
    out.error = null;
} catch (e) {
    out.error = e.code;
}
out.waitedMs = Date.now() - started;
holder.db.exec('ROLLBACK');

const legacyRoot = join(work, 'legacy');
mkdirSync(join(legacyRoot, '.aidex'), { recursive: true });
const legacy = createDatabase(join(legacyRoot, '.aidex', 'index.db'), 'legacy', legacyRoot);
legacy.db.exec('ALTER TABLE methods DROP COLUMN body_text');
legacy.close();
const legacyHolder = new AiDexDatabase({ dbPath: join(legacyRoot, '.aidex', 'index.db') });
legacyHolder.db.exec('BEGIN IMMEDIATE');
const migrationStarted = Date.now();
const handle = openProjectIndexDb(legacyRoot);
out.migrationWaitedMs = Date.now() - migrationStarted;
handle.close();
legacyHolder.db.exec('ROLLBACK');

setBusyTimeout(null);
const reopened = new AiDexDatabase({ dbPath });
out.afterReset = busyTimeout(reopened.db);
out.openConnectionKeeps = busyTimeout(writer.db);

const rejected = [];
setBusyTimeout(250);
for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '250']) {
    try { setBusyTimeout(bad); rejected.push('accepted ' + String(bad)); }
    catch (e) { rejected.push(e.name); }
}
out.rejected = rejected;
out.keptAfterRejection = busyTimeoutOptions();
setBusyTimeout(0);
out.zeroAccepted = busyTimeoutOptions();

console.log('PROBE_RESULT ' + JSON.stringify(out));
`;

describe('SQLite wait setting', () => {
    const result = once(() => runProbe(BUSY_PROBE, { timeoutMs: 90000 }));

    test('applies to the project index, global.db and the embeddings store', () => {
        const r = result();
        expect([r.project, r.global, r.store]).toEqual([250, 250, 250]);
    });

    test('a second writer gives up after the set wait, not after five seconds', () => {
        const r = result();
        expect(r.error).toBe('SQLITE_BUSY');
        expect(r.waitedMs).toBeLessThan(1500);
    });

    test('the legacy-column migration of an index opened for embeddings waits the set time too', () => {
        expect(result().migrationWaitedMs).toBeGreaterThanOrEqual(200);
        expect(result().migrationWaitedMs).toBeLessThan(1500);
    });

    test('resetting restores the default for new per-call connections and leaves open ones alone', () => {
        const r = result();
        expect(r.afterReset).toBe(5000);
        expect(r.openConnectionKeeps).toBe(250);
    });

    test('the long-lived embeddings store connection follows the setting, set or reset', () => {
        const r = result();
        expect([r.storeOpenedDefault, r.storeFollowsSet, r.storeFollowsReset]).toEqual([5000, 250, 5000]);
    });

    test('only an integer >= 0 or null is accepted, and a rejected value changes nothing', () => {
        const r = result();
        expect(r.rejected).toEqual(['RangeError', 'RangeError', 'RangeError', 'RangeError', 'RangeError']);
        expect(r.keptAfterRejection).toEqual({ timeout: 250 });
        expect(r.zeroAccepted).toEqual({ timeout: 0 });
    });
});

// ------------------------------------------------------------------
// LLM upgrade
// ------------------------------------------------------------------

const FAIL_FIRST_LLM_LOAD_HOOKS = `
import { appendFileSync } from 'node:fs';
let attempts = 0;
export async function resolve(specifier, context, next) {
    if (specifier === './pipeline.js' && context.parentURL && context.parentURL.endsWith('/llm/index.js')) {
        attempts++;
        appendFileSync(process.env.ATTEMPT_LOG, 'attempt\\n');
        if (attempts === 1) throw new Error('first load fails');
    }
    return next(specifier, context);
}
`;

const LLM_PROBE = `
import { join } from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';

const B = process.env.AIDEX_BUILD_URL;
const log = process.env.ATTEMPT_LOG;
writeFileSync(log, '');
const { getLlm } = await import(B + 'llm/index.js');
const attempts = () => readFileSync(log, 'utf-8').split('\\n').filter(Boolean).length;

const llm = getLlm();
await llm.status();
const afterFirst = attempts();
await llm.status();
const afterSecond = attempts();
await llm.status();
console.log('PROBE_RESULT ' + JSON.stringify({ afterFirst, afterSecond, afterThird: attempts() }));
`;

describe('LLM module upgrade', () => {
    test('a failed load is retried by the next call, and a successful one sticks', () => {
        const dir = mkdtempSync(join(tmpdir(), 'aidex-llm-attempt-'));
        try {
            const result = runProbe(LLM_PROBE, {
                hooksSource: FAIL_FIRST_LLM_LOAD_HOOKS,
                env: { ATTEMPT_LOG: join(dir, 'attempts.log') },
            });
            expect(result).toEqual({ afterFirst: 1, afterSecond: 2, afterThird: 2 });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

// ------------------------------------------------------------------
// Global query cache switch
// ------------------------------------------------------------------

const CACHE_PROBE = `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const B = process.env.AIDEX_BUILD_URL;
const work = process.env.PROBE_WORK;
const { init } = await import(B + 'commands/init.js');
const { GlobalDatabase } = await import(B + 'db/global-database.js');
const { globalQuery, setGlobalQueryCacheEnabled } = await import(B + 'commands/global/global-query.js');

const dir = join(work, 'proj');
mkdirSync(join(dir, 'src'), { recursive: true });
writeFileSync(join(dir, 'src', 'a.ts'), 'export function cacheTarget(): number { return 1; }\\n');
await init({ path: dir });
const registry = new GlobalDatabase();
registry.registerProject(dir, 'proj', { files: 1, items: 1, methods: 0, types: 0, sizeBytes: 1, languages: [], lastIndexed: null });
registry.close();

const cached = () => globalQuery({ term: 'cacheTarget' }).cached;
const out = {};
out.warm = [cached(), cached()];
setGlobalQueryCacheEnabled(false);
out.disabled = [cached(), cached()];
setGlobalQueryCacheEnabled(true);
out.reenabled = [cached(), cached()];
console.log('PROBE_RESULT ' + JSON.stringify(out));
`;

describe('global query cache switch', () => {
    test('disabled, no query is answered from or stored in the cache; re-enabled, it starts empty', () => {
        expect(runProbe(CACHE_PROBE)).toEqual({
            warm: [false, true],
            disabled: [false, false],
            reenabled: [false, true],
        });
    });
});

// ------------------------------------------------------------------
// File size check
// ------------------------------------------------------------------

const SIZE_PROBE = `
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const B = process.env.AIDEX_BUILD_URL;
const { getFileSize } = await import(B + 'embeddings/pipeline.js');
const file = join(process.env.PROBE_WORK, 'grows.ts');
writeFileSync(file, 'x'.repeat(1024));
const before = getFileSize(file);
writeFileSync(file, 'x'.repeat(30 * 1024));
console.log('PROBE_RESULT ' + JSON.stringify({ before, after: getFileSize(file), missing: getFileSize(file + '.gone') }));
`;

describe('embeddings file size check', () => {
    test('reads the current size on every call', () => {
        expect(runProbe(SIZE_PROBE)).toEqual({ before: 1024, after: 30 * 1024, missing: 0 });
    });
});

// ------------------------------------------------------------------
// Build identifier
// ------------------------------------------------------------------

describe('build identifier', () => {
    const NODE_BIN = resolveAidexNode();
    const writeId = dir => spawnSync(NODE_BIN, [join(REPO_ROOT, 'scripts', 'write-build-id.mjs'), dir], { encoding: 'utf-8' });

    test('the script writes a fresh identifier on every run', () => {
        const dir = mkdtempSync(join(tmpdir(), 'aidex-build-id-'));
        try {
            expect(writeId(dir).status).toBe(0);
            const first = readFileSync(join(dir, '.build-id'), 'utf-8').trim();
            expect(writeId(dir).status).toBe(0);
            const second = readFileSync(join(dir, '.build-id'), 'utf-8').trim();
            expect(first).toMatch(/^[0-9a-f-]{36}$/);
            expect(second).not.toBe(first);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('a failed write leaves the previous identifier whole, and a good one leaves no staging file', () => {
        const dir = mkdtempSync(join(tmpdir(), 'aidex-build-id-'));
        try {
            writeFileSync(join(dir, '.build-id'), 'previous-id\n');
            mkdirSync(join(dir, '.build-id.tmp'));
            expect(writeId(dir).status).not.toBe(0);
            expect(readFileSync(join(dir, '.build-id'), 'utf-8')).toBe('previous-id\n');

            rmSync(join(dir, '.build-id.tmp'), { recursive: true });
            expect(writeId(dir).status).toBe(0);
            expect(existsSync(join(dir, '.build-id.tmp'))).toBe(false);
            expect(readFileSync(join(dir, '.build-id'), 'utf-8')).toMatch(/^[0-9a-f-]{36}\n$/);
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('npm run build writes it after the compile and the asset copy', () => {
        const { build } = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf-8')).scripts;
        const steps = build.split('&&').map(s => s.trim());
        expect(steps[steps.length - 1]).toBe('node scripts/write-build-id.mjs');
        expect(steps.indexOf('tsc')).toBeLessThan(steps.length - 1);
        expect(steps).toContain('npm run copy-assets');
    });
});
