/**
 * The call router of the daemon: the lane of every tool, relative paths made
 * absolute against the session cwd, one write at a time per project, what a
 * read does while its project is being written, and the background work a
 * call leaves behind.
 */

import { mkdirSync, readFileSync, writeFileSync, existsSync } from 'fs';
import { join, resolve } from 'path';

import { BUILD_URL, runProbe } from './helpers/build-probe.js';
import {
    makeHome,
    openSession,
    removeHome,
    rpc,
    startDaemon,
    control,
} from './helpers/daemon-harness.js';

const at = (name) => import(new URL(name, BUILD_URL).href);
const { Router, CallCancelled } = await at('daemon/router.js');
const routes = await at('daemon/routes.js');
const { runInBackgroundScope, trackBackground, pendingBackground, startBackgroundWrite } = await at('commands/background-tasks.js');

const BACKGROUND_WAIT_HOOKS = `
const stub = (base) => [
    'import { currentBusyTimeout } from ' + JSON.stringify(base + 'db/busy-timeout.js') + ';',
    'const rec = (kind) => async () => { (globalThis.__waits ??= []).push([kind, currentBusyTimeout()]); };',
    "export function getEmbeddings() { return { updateFile: rec('update'), removeFile: rec('remove'), onNoteChanged: rec('note'), onTaskChanged: rec('task') }; }",
].join('\\n');
export async function resolve(specifier, context, next) {
    if (specifier === '../embeddings/index.js' && /commands\\/(update|note|task)\\.js$/.test(context.parentURL ?? '')) {
        const base = new URL('../', context.parentURL).href;
        return { url: 'data:text/javascript,' + encodeURIComponent(stub(base)), shortCircuit: true };
    }
    return next(specifier, context);
}
`;

const BACKGROUND_WAIT_PROBE = `
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const B = process.env.AIDEX_BUILD_URL;
const dir = join(process.env.PROBE_WORK, 'proj');
mkdirSync(join(dir, 'src'), { recursive: true });
writeFileSync(join(dir, 'src', 'a.ts'), 'export function first(): number { return 1; }\\n');
writeFileSync(join(dir, 'src', 'b.ts'), 'export function second(): number { return 2; }\\n');
const { init } = await import(B + 'commands/init.js');
await init({ path: dir });
const { runWithBusyTimeout, currentBusyTimeout } = await import(B + 'db/busy-timeout.js');
const { update, remove } = await import(B + 'commands/update.js');
const { note } = await import(B + 'commands/note.js');
const { task } = await import(B + 'commands/task.js');
const { pendingBackground } = await import(B + 'commands/background-tasks.js');
writeFileSync(join(dir, 'src', 'a.ts'), 'export function first(): number { return 1; }\\nexport function third(): string { return "x"; }\\n');
runWithBusyTimeout(250, () => {
    update({ path: dir, file: 'src/a.ts' });
    remove({ path: dir, file: 'src/b.ts' });
    note({ path: dir, note: 'a note' });
    task({ path: dir, action: 'create', title: 'a task' });
});
await pendingBackground();
console.log('PROBE_RESULT ' + JSON.stringify({ waits: globalThis.__waits ?? [], after: currentBusyTimeout() }));
`;

const once = (fn) => {
    let value;
    return () => (value ??= fn());
};

const declaredTools = once(() => runProbe(`
    const { declaredTools } = await import(process.env.AIDEX_BUILD_URL + 'server/tools.js');
    console.log('PROBE_RESULT ' + JSON.stringify(declaredTools()));
`));

const tick = () => new Promise((resolveTick) => setImmediate(resolveTick));
const sleep = (ms) => new Promise((resolveSleep) => setTimeout(resolveSleep, ms));

const OK = { content: [{ type: 'text', text: 'ok' }] };

/** An executor whose calls stay open until the test finishes them. */
function fakeExecutor() {
    const started = [];
    const open = [];
    return {
        started,
        open,
        run(call) {
            started.push(call);
            return new Promise((done, fail) => {
                open.push({
                    call,
                    finish: (background = Promise.resolve()) => done({ result: OK, background }),
                    fail,
                });
            });
        },
        async close() {},
        finishAll() {
            for (const entry of open.splice(0)) entry.finish();
        },
        entryOf(name) {
            return open.find((e) => e.call.name === name);
        },
    };
}

const startedNames = (exec) => exec.started.map((c) => c.name).sort();
const optionsOf = (exec, name) => exec.started.filter((c) => c.name === name).at(-1).options;

const schema = (properties) => ({ type: 'object', properties });
const tool = (name, properties = { path: { type: 'string' } }) => ({ name: `aidex_${name}`, inputSchema: schema(properties) });
const TOOLS = [
    'update', 'query', 'status', 'init', 'scan', 'global_init', 'search', 'viewer', 'settings', 'log', 'global_status',
].map((n) => tool(n));
TOOLS.push(tool('coverage', { path: { type: 'string' }, target: { type: 'string' } }));

const CWD = resolve('work-dir');
const P = resolve('projects', 'alpha');
const Q = resolve('projects', 'beta');

function setup(options = {}) {
    const exec = fakeExecutor();
    const router = new Router(exec, { tools: TOOLS, log: () => {}, ...options });
    const call = (name, args = {}, context = {}) => router.call(`aidex_${name}`, args, { cwd: CWD, ...context });
    return { exec, router, call };
}

describe('lane table', () => {
    test('every declared tool has a lane and every lane names a declared tool', () => {
        const declared = declaredTools().map((t) => t.name.replace(/^aidex_/, '')).sort();
        expect(Object.keys(routes.ROUTES).sort()).toEqual(declared);
        for (const route of Object.values(routes.ROUTES)) {
            expect(['read', 'write', 'long', 'search', 'host']).toContain(route.lane);
        }
    });

    test('a tool the table does not know takes the write lane', () => {
        expect(routes.routeOf('aidex_brand_new').lane).toBe('write');
    });

    test('scan is a long call that holds no project lane, never a short-pool call', () => {
        const scan = routes.routeOf('aidex_scan');
        expect(scan.lane).toBe('long');
        expect(scan.noProjectLane).toBe(true);
    });
});

describe('a bound of its own for screenshot and windows', () => {
    test('screenshot gets its bound plus its delay, windows its bound, and the other long calls none', () => {
        const bound = (name, args = {}) => routes.callTimeoutOf(routes.routeOf(`aidex_${name}`), args);
        expect(bound('screenshot')).toBe(routes.SCREENSHOT_TIMEOUT_MS);
        expect(bound('screenshot', { delay: 5 })).toBe(routes.SCREENSHOT_TIMEOUT_MS + 5000);
        for (const delay of [-3, Number.NaN, '5', null]) expect(bound('screenshot', { delay })).toBe(routes.SCREENSHOT_TIMEOUT_MS);
        expect(bound('windows', { delay: 5 })).toBe(routes.WINDOWS_TIMEOUT_MS);
        for (const name of ['init', 'scan', 'global_init', 'query', 'update']) expect(bound(name)).toBeUndefined();
    });

    test('the delay added to the screenshot bound stops at the longest delay the handler accepts', () => {
        const bound = (delay) => routes.callTimeoutOf(routes.routeOf('aidex_screenshot'), { delay });
        const ceiling = routes.SCREENSHOT_TIMEOUT_MS + routes.SCREENSHOT_MAX_DELAY_SECONDS * 1000;
        expect(bound(routes.SCREENSHOT_MAX_DELAY_SECONDS)).toBe(ceiling);
        for (const delay of [61, 2_200_000, 1e12, Number.POSITIVE_INFINITY]) expect(bound(delay)).toBe(ceiling);
        expect(ceiling).toBeLessThan(2 ** 31 - 1);
    });

    test('that longest delay is the one the screenshot handler enforces', () => {
        const source = readFileSync(join(resolve('src'), 'commands', 'screenshot', 'screenshot.ts'), 'utf-8');
        const declared = source.match(/const MAX_DELAY_SECONDS = (\d+);/);
        expect(declared).not.toBeNull();
        expect(Number(declared[1])).toBe(routes.SCREENSHOT_MAX_DELAY_SECONDS);
    });

    test('host and search calls get a bound too', () => {
        const bound = (name) => routes.callTimeoutOf(routes.routeOf(`aidex_${name}`), {});
        for (const name of ['viewer', 'settings', 'log']) expect(bound(name)).toBe(routes.HOST_TIMEOUT_MS);
        expect(bound('search')).toBe(routes.SEARCH_TIMEOUT_MS);
    });

    test('the screenshot bound is above the interactive region selection plus its post-processing', () => {
        expect(routes.SCREENSHOT_TIMEOUT_MS).toBeGreaterThan(120_000 + 70_000);
    });

    test('the router hands the bound of the call to its executor', async () => {
        const { exec, call } = setup();
        void call('screenshot', { delay: 2 });
        void call('windows', {});
        void call('init', { path: P });
        await sleep(20);
        const byName = Object.fromEntries(exec.started.map((c) => [c.name, c.timeoutMs]));
        expect(byName).toEqual({
            aidex_screenshot: routes.SCREENSHOT_TIMEOUT_MS + 2000,
            aidex_windows: routes.WINDOWS_TIMEOUT_MS,
        });
        exec.finishAll();
        await sleep(20);
        expect(exec.started.find((c) => c.name === 'aidex_init').timeoutMs).toBeUndefined();
        exec.finishAll();
    });
});

describe('arguments relative to the cwd', () => {
    test('the set comes from the declared schemas: every path property, plus the four named ones', () => {
        const tools = declaredTools();
        const relative = routes.cwdRelativeArgs(tools);
        const withPath = tools.filter((t) => 'path' in (t.inputSchema.properties ?? {}));
        expect(withPath).toHaveLength(26);
        for (const t of withPath) expect(relative.get(t.name)).toContain('path');
        expect(relative.get('aidex_coverage')).toEqual(['path', 'target']);
        expect(relative.get('aidex_screenshot')).toEqual(['save_path']);
        expect(relative.get('aidex_link')).toEqual(['path', 'dependency']);
        expect(relative.get('aidex_unlink')).toEqual(['path', 'dependency']);
    });

    test('a tool added with a path property is covered without anyone listing it', () => {
        const relative = routes.cwdRelativeArgs([tool('brand_new')]);
        expect(relative.get('aidex_brand_new')).toEqual(['path']);
    });

    test('no declared string property looks like a path without being routed or exempted', () => {
        expect(routes.undeclaredPathProperties(declaredTools())).toEqual([]);
    });

    test('a path-like property that is neither routed nor exempted is reported', () => {
        const fresh = tool('brand_new', { path: { type: 'string' }, root_dir: { type: 'string' }, note: { type: 'string', description: 'The folder to use' } });
        expect(routes.undeclaredPathProperties([fresh])).toEqual(['brand_new.root_dir', 'brand_new.note']);
    });

    test('a property whose schema form the guard cannot read is reported, never skipped', () => {
        const odd = tool('brand_new', {
            nullable: { type: ['string', 'null'] },
            either: { anyOf: [{ type: 'string' }, { type: 'number' }] },
            nested: { type: 'object', properties: { root: { type: 'string' } } },
            listed: { type: 'array', items: { type: 'object', properties: { dir: { type: 'string' } } } },
            plain: { type: 'number' },
            names: { type: 'array', items: { type: 'string' } },
        });
        expect(routes.undeclaredPathProperties([odd])).toEqual([
            'brand_new.nullable (schema form not understood)',
            'brand_new.either (schema form not understood)',
            'brand_new.nested (schema form not understood)',
            'brand_new.listed (schema form not understood)',
        ]);
    });

    test('a path relative to the current directory of a drive is refused, a rooted drive path is not', () => {
        for (const value of ['C:', 'C:src', 'd:proj\\x']) {
            expect(() => routes.absolutize({ path: value }, ['path'], CWD)).toThrow(/relative to the current directory of a drive/);
        }
        for (const value of ['C:\\proj', 'C:/proj']) {
            expect(routes.absolutize({ path: value }, ['path'], CWD)).toEqual({ path: value });
        }
    });

    test('the router refuses a drive-relative path without starting the call', async () => {
        const { exec, router, call } = setup();
        await expect(call('update', { path: 'C:proj' })).rejects.toThrow(/current directory of a drive/);
        expect(exec.started).toHaveLength(0);
        expect(router.stats().write).toEqual({ running: 0, queued: 0 });
    });

    test('every named extra is still a property of its tool, and every exemption names a real one', () => {
        const byName = new Map(declaredTools().map((t) => [t.name.replace(/^aidex_/, ''), t.inputSchema.properties ?? {}]));
        for (const [name, props] of Object.entries(routes.EXTRA_CWD_RELATIVE)) {
            for (const prop of props) expect(byName.get(name)).toHaveProperty(prop);
        }
        for (const key of Object.keys(routes.NOT_CWD_RELATIVE)) {
            const [name, prop] = key.split('.');
            expect(byName.get(name)).toHaveProperty(prop);
        }
    });

    test('a relative path is resolved against the cwd; an absolute one, a missing one and a non-string stay as they are', () => {
        const out = routes.absolutize({ path: 'proj', file: 'src/a.ts' }, ['path'], CWD);
        expect(out).toEqual({ path: resolve(CWD, 'proj'), file: 'src/a.ts' });
        const abs = { path: P };
        expect(routes.absolutize(abs, ['path'], CWD)).toBe(abs);
        const none = { term: 'x' };
        expect(routes.absolutize(none, ['path'], CWD)).toBe(none);
        const odd = { path: 7 };
        expect(routes.absolutize(odd, ['path'], CWD)).toBe(odd);
        expect(routes.absolutize({ path: '' }, ['path'], CWD)).toEqual({ path: '' });
    });

    test('the input arguments are not modified', () => {
        const input = { path: 'proj' };
        routes.absolutize(input, ['path'], CWD);
        expect(input).toEqual({ path: 'proj' });
    });

    test('the router hands the executor absolute paths', async () => {
        const { exec, call } = setup();
        void call('coverage', { path: 'proj', target: 'src/a.ts' });
        await tick();
        expect(exec.started[0].args).toEqual({ path: resolve(CWD, 'proj'), target: resolve(CWD, 'src/a.ts') });
    });
});

describe('project key', () => {
    test('dot segments and a trailing separator give one key', () => {
        expect(routes.projectKey(join(P, 'sub', '..'))).toBe(routes.projectKey(P));
        expect(routes.projectKey(P + '/')).toBe(routes.projectKey(P));
    });

    (process.platform === 'win32' ? test : test.skip)('case does not matter on Windows', () => {
        expect(routes.projectKey('C:\\Proj\\Alpha')).toBe(routes.projectKey('c:\\proj\\ALPHA'));
    });
});

describe('write lane, one project at a time', () => {
    test('two writes on one project run one after the other', async () => {
        const { exec, call } = setup();
        const first = call('update', { path: P });
        const second = call('update', { path: P });
        await tick();
        expect(exec.started).toHaveLength(1);
        exec.finishAll();
        await first;
        await tick();
        expect(exec.started).toHaveLength(2);
        exec.finishAll();
        await second;
    });

    test('two projects do not wait for each other', async () => {
        const { exec, call } = setup();
        void call('update', { path: P });
        void call('update', { path: Q });
        await tick();
        expect(exec.started).toHaveLength(2);
    });

    test('two spellings of one project share the queue', async () => {
        const { exec, call } = setup();
        void call('update', { path: P });
        void call('update', { path: join(P, 'sub', '..') });
        await tick();
        expect(exec.started).toHaveLength(1);
    });

    test('a relative path and its absolute form share the queue', async () => {
        const { exec, call } = setup();
        void call('update', { path: P });
        void call('update', { path: '../projects/alpha' }, { cwd: join(resolve(P, '..', '..'), 'elsewhere') });
        await tick();
        expect(exec.started).toHaveLength(1);
    });

    test('tools without a path share the global key', async () => {
        const { exec, call } = setup();
        void call('update', {});
        void call('update', {});
        await tick();
        expect(exec.started).toHaveLength(1);
    });

    test('a tool missing from the table queues like a write on the global key', async () => {
        const { exec, call } = setup();
        void call('brand_new', {});
        void call('brand_new', {});
        await tick();
        expect(exec.started).toHaveLength(1);
        expect(exec.started[0].busyMs).toBe(routes.WRITE_BUSY_MS);
    });

    test('a call that fails releases its project', async () => {
        const { exec, call } = setup();
        const failing = call('update', { path: P });
        const next = call('update', { path: P });
        await tick();
        exec.open[0].fail(new Error('executor down'));
        await expect(failing).rejects.toThrow('executor down');
        await tick();
        expect(exec.started).toHaveLength(2);
        exec.finishAll();
        await next;
    });

    test('nothing stays held once the calls are over', async () => {
        const { exec, router, call } = setup();
        const calls = [call('update', { path: P }), call('update', { path: P }), call('update', { path: Q })];
        for (let i = 0; i < 3; i += 1) {
            await tick();
            exec.finishAll();
        }
        await Promise.all(calls);
        await tick();
        expect(router.stats().projectsHeld).toBe(0);
    });
});

describe('reads', () => {
    test('a read never waits for a write on its project', async () => {
        const { exec, call } = setup();
        void call('update', { path: P });
        void call('status', { path: P });
        await tick();
        expect(startedNames(exec)).toEqual(['aidex_status', 'aidex_update']);
    });

    test('aidex_query lists stale files instead of reindexing while its project is being written', async () => {
        const { exec, call } = setup();
        void call('update', { path: P });
        void call('query', { path: P, term: 'x' });
        await tick();
        expect(optionsOf(exec, 'aidex_query')).toEqual({ skipStaleReindex: true });
    });

    test('the flag is also set while a write is only queued', async () => {
        const { exec, call } = setup();
        void call('update', { path: P });
        void call('update', { path: P });
        void call('query', { path: P, term: 'x' });
        await tick();
        expect(exec.started.find((c) => c.name === 'aidex_query').options).toEqual({ skipStaleReindex: true });
    });

    test('aidex_query reindexes as usual when its project is free or another one is written', async () => {
        const { exec, call } = setup();
        void call('update', { path: Q });
        void call('query', { path: P, term: 'x' });
        await tick();
        expect(optionsOf(exec, 'aidex_query')).toEqual({});
        exec.finishAll();
        await tick();
        void call('query', { path: Q, term: 'x' });
        await tick();
        expect(optionsOf(exec, 'aidex_query')).toEqual({});
        expect(exec.started.filter((c) => c.name === 'aidex_query')).toHaveLength(2);
    });

    test('only aidex_query gets the flag', async () => {
        const { exec, call } = setup();
        void call('update', { path: P });
        void call('status', { path: P });
        void call('global_status', {});
        await tick();
        expect(exec.started.filter((c) => c.name !== 'aidex_update').every((c) => !('skipStaleReindex' in c.options))).toBe(true);
    });
});

describe('SQLite wait per call', () => {
    test('250 ms for aidex_query, 1 s for a write tool, the default for any other read', async () => {
        const { exec, call } = setup();
        void call('query', { path: P, term: 'x' });
        void call('update', { path: Q });
        void call('status', { path: P });
        await tick();
        const busy = Object.fromEntries(exec.started.map((c) => [c.name, c.busyMs]));
        expect(busy).toEqual({ aidex_query: 250, aidex_update: 1000, aidex_status: null });
    });
});

describe('background work of a call', () => {
    test('the result is returned at once and the project lane stays held until the work is over', async () => {
        const { exec, call } = setup();
        let ended;
        const background = new Promise((done) => { ended = done; });
        const first = call('update', { path: P });
        const second = call('update', { path: P });
        await tick();
        exec.open[0].finish(background);
        expect(await first).toBe(OK);
        await tick();
        expect(exec.started).toHaveLength(1);
        ended();
        await tick();
        expect(exec.started).toHaveLength(2);
        exec.finishAll();
        await second;
    });

    test('a read that left background work holds no lane', async () => {
        const { exec, call } = setup();
        const read = call('query', { path: P, term: 'x' });
        await tick();
        exec.open[0].finish(new Promise(() => {}));
        await read;
        void call('update', { path: P });
        await tick();
        expect(exec.started.map((c) => c.name)).toEqual(['aidex_query', 'aidex_update']);
    });

    test('background work that never ends releases the lane after the bound, and says so', async () => {
        const lines = [];
        const { exec, call } = setup({ backgroundWaitMs: 40, log: (line) => lines.push(line) });
        void call('update', { path: P });
        void call('update', { path: P });
        await tick();
        exec.open[0].finish(new Promise(() => {}));
        await tick();
        expect(exec.started).toHaveLength(1);
        await sleep(120);
        expect(exec.started).toHaveLength(2);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toContain('aidex_update');
    });

    test('background work that fails does not hold the lane', async () => {
        const { exec, call } = setup();
        void call('update', { path: P });
        void call('update', { path: P });
        await tick();
        exec.open[0].finish(Promise.reject(new Error('embedding failed')));
        await tick();
        expect(exec.started).toHaveLength(2);
    });

});

describe('long lane', () => {
    test('two long calls at a time', async () => {
        const { exec, call } = setup();
        for (let i = 0; i < 3; i += 1) void call('scan', { path: P });
        await tick();
        expect(exec.started).toHaveLength(2);
        exec.open[0].finish();
        await tick();
        expect(exec.started).toHaveLength(3);
    });

    test('global_init runs alone: it waits for the running calls and holds back those that come after it', async () => {
        const { exec, call } = setup();
        void call('scan', { path: P });
        void call('global_init', { path: P });
        void call('scan', { path: Q });
        await tick();
        expect(exec.started.map((c) => c.name)).toEqual(['aidex_scan']);
        exec.finishAll();
        await tick();
        expect(exec.started.map((c) => c.name)).toEqual(['aidex_scan', 'aidex_global_init']);
        exec.finishAll();
        await tick();
        expect(exec.started.map((c) => c.name)).toEqual(['aidex_scan', 'aidex_global_init', 'aidex_scan']);
    });

    test('init holds the write lane of its project', async () => {
        const { exec, call } = setup();
        void call('init', { path: P });
        void call('update', { path: P });
        void call('update', { path: Q });
        await tick();
        const onP = exec.started.filter((c) => c.args.path === P);
        expect(onP).toHaveLength(1);
        expect(exec.started.filter((c) => c.args.path === Q)).toHaveLength(1);
    });

    test('init keeps its project until it ends, then the next call on that project starts', async () => {
        const { exec, call } = setup();
        void call('init', { path: P });
        await tick();
        void call('update', { path: P });
        await tick();
        expect(startedNames(exec)).toEqual(['aidex_init']);
        exec.finishAll();
        await tick();
        expect(startedNames(exec)).toEqual(['aidex_init', 'aidex_update']);
    });

    test('a write on a project waits for an init of that project that was queued first', async () => {
        const { exec, call } = setup();
        void call('update', { path: P });
        void call('init', { path: P });
        await tick();
        expect(exec.started.map((c) => c.name)).toEqual(['aidex_update']);
        exec.finishAll();
        await tick();
        expect(exec.started.map((c) => c.name)).toEqual(['aidex_update', 'aidex_init']);
    });

    test('scan holds no write lane, in either direction', async () => {
        const { exec, call } = setup();
        void call('update', { path: P });
        void call('scan', { path: P });
        await tick();
        expect(startedNames(exec)).toEqual(['aidex_scan', 'aidex_update']);
    });

    test('a long call queued behind a full lane does not hold a write lane', async () => {
        const { exec, call } = setup();
        void call('scan', { path: P });
        void call('scan', { path: P });
        void call('init', { path: Q });
        void call('update', { path: Q });
        await tick();
        expect(exec.started.map((c) => c.name)).toEqual(['aidex_scan', 'aidex_scan', 'aidex_update']);
    });
});

describe('search and host lanes', () => {
    test('eight searches at a time', async () => {
        const { exec, call } = setup();
        for (let i = 0; i < 9; i += 1) void call('search', { path: P, query: 'q' });
        await tick();
        expect(exec.started).toHaveLength(8);
        exec.open[0].finish();
        await tick();
        expect(exec.started).toHaveLength(9);
    });

    test('a search never waits for a write on its project', async () => {
        const { exec, call } = setup();
        void call('update', { path: P });
        void call('search', { path: P, query: 'q' });
        await tick();
        expect(exec.started).toHaveLength(2);
    });

    test('the host tools run one at a time', async () => {
        const { exec, call } = setup();
        void call('viewer', { path: P });
        void call('settings', { path: P });
        void call('log', { path: P });
        await tick();
        expect(exec.started).toHaveLength(1);
        exec.open[0].finish();
        await tick();
        expect(exec.started).toHaveLength(2);
    });
});

describe('cancellation before a call starts', () => {
    test('a queued call that is cancelled never starts and does not block the ones behind it', async () => {
        const { exec, router, call } = setup();
        const controller = new AbortController();
        void call('update', { path: P });
        const cancelled = call('update', { path: P, marker: 'cancelled' }, { signal: controller.signal });
        const behind = call('update', { path: P, marker: 'behind' });
        await tick();
        expect(router.stats().write).toEqual({ running: 1, queued: 2 });
        controller.abort();
        await expect(cancelled).rejects.toBeInstanceOf(CallCancelled);
        expect(router.stats().write).toEqual({ running: 1, queued: 1 });
        exec.open[0].finish();
        await tick();
        expect(exec.started.map((c) => c.args.marker)).toEqual([undefined, 'behind']);
        exec.finishAll();
        await behind;
    });

    test('a call already cancelled is refused without starting', async () => {
        const { exec, router, call } = setup();
        const controller = new AbortController();
        controller.abort();
        await expect(call('status', { path: P }, { signal: controller.signal })).rejects.toBeInstanceOf(CallCancelled);
        expect(exec.started).toHaveLength(0);
        expect(router.stats().read).toEqual({ running: 0, queued: 0 });
    });

    test('a long call cancelled while queued gives its place back', async () => {
        const { exec, call } = setup();
        const controller = new AbortController();
        void call('scan', { path: P });
        void call('scan', { path: P });
        const waiting = call('scan', { path: P, marker: 'cancelled' }, { signal: controller.signal });
        void call('scan', { path: P, marker: 'behind' });
        await tick();
        controller.abort();
        await expect(waiting).rejects.toBeInstanceOf(CallCancelled);
        exec.open[0].finish();
        await tick();
        expect(exec.started.map((c) => c.args.marker)).toEqual([undefined, undefined, 'behind']);
    });

    test('cancelling the global_init at the head of the queue lets the calls behind it go', async () => {
        const { exec, call } = setup();
        const controller = new AbortController();
        void call('scan', { path: P });
        const head = call('global_init', { path: P }, { signal: controller.signal });
        void call('scan', { path: Q });
        await tick();
        expect(exec.started).toHaveLength(1);
        controller.abort();
        await expect(head).rejects.toBeInstanceOf(CallCancelled);
        await tick();
        expect(exec.started).toHaveLength(2);
    });

    test('two calls cancelled in the same tick never start, even when the first one cancelled hands its place to the second', async () => {
        const { exec, router, call } = setup();
        const headController = new AbortController();
        const behindController = new AbortController();
        void call('scan', { path: Q });
        const head = call('global_init', { path: Q }, { signal: headController.signal });
        const behind = call('init', { path: P }, { signal: behindController.signal });
        await tick();
        headController.abort();
        behindController.abort();
        await expect(head).rejects.toBeInstanceOf(CallCancelled);
        await expect(behind).rejects.toBeInstanceOf(CallCancelled);
        await tick();
        expect(startedNames(exec)).toEqual(['aidex_scan']);
        expect(router.stats().long).toEqual({ running: 1, queued: 0 });
        expect(router.stats().projectsHeld).toBe(0);
    });

    test('a call is never handed to the executor once its signal is aborted, wherever the abort falls while it waits', async () => {
        const startedAborted = [];
        for (let hops = 0; hops <= 16; hops += 1) {
            const { exec, router, call } = setup();
            const controller = new AbortController();
            const run = exec.run.bind(exec);
            exec.run = (c) => {
                if (c.name === 'aidex_init') startedAborted.push(controller.signal.aborted ? hops : null);
                return run(c);
            };
            void call('update', { path: P });
            const init = call('init', { path: P }, { signal: controller.signal });
            init.catch(() => undefined);
            await tick();
            let endBackground;
            exec.open[0].finish(new Promise((done) => { endBackground = done; }));
            await tick();
            endBackground();
            for (let i = 0; i < hops; i += 1) await Promise.resolve();
            controller.abort();
            await tick();
            exec.finishAll();
            await tick();
            expect(router.stats().projectsHeld).toBe(0);
        }
        expect(startedAborted.filter((h) => h !== null)).toEqual([]);
    });

    test('an init cancelled while waiting for its project gives back its long place', async () => {
        const { exec, router, call } = setup();
        const controller = new AbortController();
        void call('update', { path: P });
        const init = call('init', { path: P }, { signal: controller.signal });
        await tick();
        expect(router.stats().long).toEqual({ running: 0, queued: 1 });
        controller.abort();
        await expect(init).rejects.toBeInstanceOf(CallCancelled);
        expect(router.stats().long).toEqual({ running: 0, queued: 0 });
        void call('scan', { path: Q });
        void call('scan', { path: Q });
        await tick();
        expect(startedNames(exec)).toEqual(['aidex_scan', 'aidex_scan', 'aidex_update']);
    });

    test('the executor gets the signal of the call, so a queue behind the router can drop it too', async () => {
        const { exec, call } = setup();
        const controller = new AbortController();
        void call('status', { path: P }, { signal: controller.signal });
        await tick();
        expect(exec.started[0].signal).toBe(controller.signal);
    });

    test('a call cancelled once running is left to finish', async () => {
        const { exec, call } = setup();
        const controller = new AbortController();
        const running = call('update', { path: P }, { signal: controller.signal });
        await tick();
        controller.abort();
        exec.finishAll();
        expect(await running).toBe(OK);
    });
});

describe('lane counters', () => {
    test('running and queued calls are counted per lane and fall back to zero', async () => {
        const { exec, router, call } = setup();
        void call('update', { path: P });
        void call('update', { path: P });
        void call('status', { path: P });
        void call('scan', { path: P });
        await tick();
        expect(router.stats()).toMatchObject({
            read: { running: 1, queued: 0 },
            write: { running: 1, queued: 1 },
            long: { running: 1, queued: 0 },
            search: { running: 0, queued: 0 },
            host: { running: 0, queued: 0 },
        });
        for (let i = 0; i < 3; i += 1) {
            exec.finishAll();
            await tick();
        }
        expect(router.stats()).toMatchObject({ read: { running: 0, queued: 0 }, write: { running: 0, queued: 0 }, long: { running: 0, queued: 0 } });
    });
});

describe('background scope', () => {
    test('settled() waits for the tasks a function tracked, including after awaits, and no others', async () => {
        const outside = new Promise((done) => setTimeout(done, 250));
        trackBackground(outside);
        let end;
        const inside = new Promise((done) => { end = done; });
        const scoped = runInBackgroundScope(async () => {
            await tick();
            trackBackground(inside);
            return 'done';
        });
        expect(await scoped.result).toBe('done');
        let settled = false;
        void scoped.settled().then(() => { settled = true; });
        await sleep(30);
        expect(settled).toBe(false);
        end();
        await sleep(30);
        expect(settled).toBe(true);
        await pendingBackground();
    });

    test('two scopes running together keep their own tasks', async () => {
        let endA;
        const a = runInBackgroundScope(async () => {
            trackBackground(new Promise((done) => { endA = done; }));
        });
        const b = runInBackgroundScope(async () => {
            trackBackground(Promise.resolve());
        });
        await a.result;
        await b.result;
        await b.settled();
        let aSettled = false;
        void a.settled().then(() => { aSettled = true; });
        await sleep(30);
        expect(aSettled).toBe(false);
        endA();
        await a.settled();
    });

    test('a failing task is settled, and the global registry still sees the tasks of a scope', async () => {
        let end;
        const scoped = runInBackgroundScope(() => {
            trackBackground(new Promise((done) => { end = done; }));
            trackBackground(Promise.reject(new Error('boom')));
        });
        let globalDone = false;
        void pendingBackground().then(() => { globalDone = true; });
        await sleep(30);
        expect(globalDone).toBe(false);
        end();
        await scoped.settled();
        await pendingBackground();
        expect(globalDone).toBe(true);
    });
});

const busy = await at('db/busy-timeout.js');

describe('the SQLite wait of background work', () => {
    test('work started without awaiting it waits 1 s whatever the wait of the call, and the direct server keeps its own', async () => {
        expect(busy.runWithBusyTimeout(250, () => busy.runAsBackgroundWrite(() => busy.currentBusyTimeout()))).toBe(busy.BACKGROUND_WRITE_BUSY_MS);
        expect(busy.BACKGROUND_WRITE_BUSY_MS).toBe(1000);
        expect(busy.runAsBackgroundWrite(() => busy.currentBusyTimeout())).toBe(busy.DEFAULT_BUSY_TIMEOUT_MS);
        let seen;
        busy.runWithBusyTimeout(250, () => startBackgroundWrite(async () => {
            await tick();
            seen = busy.currentBusyTimeout();
        }));
        await pendingBackground();
        expect(seen).toBe(1000);
    });

    test('the embedding refresh of update, remove, note and task runs under that wait, not the 250 ms of the call', () => {
        const r = runProbe(BACKGROUND_WAIT_PROBE, { hooksSource: BACKGROUND_WAIT_HOOKS });
        expect(r.waits.sort()).toEqual([['note', 1000], ['remove', 1000], ['task', 1000], ['update', 1000]].sort());
        expect(r.after).toBe(busy.DEFAULT_BUSY_TIMEOUT_MS);
    }, 60000);
});

const SESSION_CLOSE_PROBE = `
const B = process.env.AIDEX_BUILD_URL;
const { Session } = await import(B + 'daemon/session.js');
const { Router } = await import(B + 'daemon/router.js');
const { FrameType } = await import(B + 'daemon/protocol.js');

const { getEventListeners } = await import('node:events');
const started = [];
const open = [];
const executor = {
    run(call) {
        if (call.args.marker === 'quick') return Promise.resolve({ result: { content: [{ type: 'text', text: 'ok' }] }, background: Promise.resolve() });
        started.push(call.args.marker);
        return new Promise((done) => open.push(() => done({ result: { content: [{ type: 'text', text: 'ok' }] }, background: Promise.resolve() })));
    },
    async close() {},
};
const tool = (name) => ({ name, inputSchema: { type: 'object', properties: { path: { type: 'string' } } } });
const router = new Router(executor, { tools: [tool('aidex_update')], log: () => {} });
const hello = { proto: 1, code_root: 'x', cwd: process.env.PROBE_WORK, tools_disable: '' };
const session = new Session('s1', hello, () => {}, router);
await session.open();
const frame = (body) => ({ type: FrameType.MCP, payload: Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...body })) });
const tick = () => new Promise((r) => setTimeout(r, 30));
session.handleFrame(frame({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } }));
await tick();
session.handleFrame(frame({ method: 'notifications/initialized' }));
for (const id of [10, 11, 12]) {
    session.handleFrame(frame({ id, method: 'tools/call', params: { name: 'aidex_update', arguments: { path: 'quick-' + id, marker: 'quick' } } }));
}
await tick();
const listenersAfterCalls = getEventListeners(session.closing.signal, 'abort').length;
for (const [id, marker] of [[2, 'running'], [3, 'queued']]) {
    session.handleFrame(frame({ id, method: 'tools/call', params: { name: 'aidex_update', arguments: { path: 'proj', marker } } }));
}
await tick();
const before = [...started];
await session.close();
for (const finish of open.splice(0)) finish();
await tick();
console.log('PROBE_RESULT ' + JSON.stringify({ before, after: started, write: router.stats().write, held: router.stats().projectsHeld, listenersAfterCalls }));
`;

describe('a session that closes', () => {
    const sessionClose = once(() => runProbe(SESSION_CLOSE_PROBE));
    test('its calls still waiting for a lane never start, and they leave nothing held', () => {
        const r = sessionClose();
        expect(r.before).toEqual(['running']);
        expect(r.after).toEqual(['running']);
        expect(r.write).toEqual({ running: 0, queued: 0 });
        expect(r.held).toBe(0);
    });

    test('a finished call leaves no listener on the session, so calls do not pile up on it', () => {
        expect(sessionClose().listenersAfterCalls).toBe(0);
    });
});

const MANY_IN_FLIGHT_PROBE = `
const B = process.env.AIDEX_BUILD_URL;
const { Session } = await import(B + 'daemon/session.js');
const { Router } = await import(B + 'daemon/router.js');
const { FrameType } = await import(B + 'daemon/protocol.js');
const { getEventListeners } = await import('node:events');
const warnings = [];
process.on('warning', (w) => warnings.push(w.name));
const open = [];
const executor = {
    run() {
        return new Promise((done) => open.push(() => done({ result: { content: [{ type: 'text', text: 'ok' }] }, background: Promise.resolve() })));
    },
    async close() {},
};
const tool = (name) => ({ name, inputSchema: { type: 'object', properties: { path: { type: 'string' } } } });
const router = new Router(executor, { tools: [tool('aidex_query')], log: () => {} });
const session = new Session('s1', { proto: 1, code_root: 'x', cwd: process.env.PROBE_WORK, tools_disable: '' }, () => {}, router);
await session.open();
const frame = (body) => ({ type: FrameType.MCP, payload: Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...body })) });
const tick = () => new Promise((r) => setTimeout(r, 50));
session.handleFrame(frame({ id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '0' } } }));
await tick();
session.handleFrame(frame({ method: 'notifications/initialized' }));
for (let id = 100; id < 120; id += 1) {
    session.handleFrame(frame({ id, method: 'tools/call', params: { name: 'aidex_query', arguments: { path: 'p' + id, term: 'x' } } }));
}
await tick();
const inFlight = getEventListeners(session.closing.signal, 'abort').length;
for (const finish of open.splice(0)) finish();
await tick();
await new Promise((r) => setImmediate(r));
console.log('PROBE_RESULT ' + JSON.stringify({ inFlight, warnings }));
`;

describe('a session with many calls in flight', () => {
    test('twenty calls in flight on one session raise no listener-leak warning', () => {
        const r = runProbe(MANY_IN_FLIGHT_PROBE);
        expect(r.inFlight).toBe(20);
        expect(r.warnings).not.toContain('MaxListenersExceededWarning');
    });
});

const EXECUTOR_PROBE = `
const B = process.env.AIDEX_BUILD_URL;
const { InThreadExecutor } = await import(B + 'daemon/executor.js');
const { currentBusyTimeout } = await import(B + 'db/busy-timeout.js');
const { trackBackground } = await import(B + 'commands/background-tasks.js');

let ended;
const seen = [];
const executor = new InThreadExecutor(async (name, args, options) => {
    seen.push({ name, args, options, busy: currentBusyTimeout() });
    if (name === 'aidex_background') trackBackground(new Promise((done) => { ended = done; }));
    if (name === 'aidex_throws') throw new Error('handler down');
    if (name === 'aidex_slow') {
        await new Promise((r) => setTimeout(r, args.ms));
        seen.push({ name: 'after-wait', args, busy: currentBusyTimeout() });
    }
    return { content: [{ type: 'text', text: 'ok' }] };
});

const afterDefault = currentBusyTimeout();
const timed = await executor.run({ name: 'aidex_x', args: { a: 1 }, options: { skipStaleReindex: true }, busyMs: 250 });
const afterTimed = currentBusyTimeout();
await executor.run({ name: 'aidex_y', args: {}, options: {}, busyMs: null });
const withBackground = await executor.run({ name: 'aidex_background', args: {}, options: {}, busyMs: null });
let settled = false;
withBackground.background.then(() => { settled = true; });
await new Promise((r) => setTimeout(r, 30));
const settledBefore = settled;
ended();
await new Promise((r) => setTimeout(r, 30));
let thrown = null;
try { await executor.run({ name: 'aidex_throws', args: {}, options: {}, busyMs: 1000 }); } catch (e) { thrown = e.message; }

const slowA = executor.run({ name: 'aidex_slow', args: { tag: 'a', ms: 80 }, options: {}, busyMs: 250 });
await new Promise((r) => setTimeout(r, 10));
const slowB = executor.run({ name: 'aidex_slow', args: { tag: 'b', ms: 10 }, options: {}, busyMs: 1000 });
await Promise.all([slowA, slowB]);
const interleaved = Object.fromEntries(seen.filter((s) => s.name === 'after-wait').map((s) => [s.args.tag, s.busy]));

console.log('PROBE_RESULT ' + JSON.stringify({
    afterDefault, afterTimed, afterThrow: currentBusyTimeout(), thrown,
    seen, text: timed.result.content[0].text, settledBefore, settledAfter: settled, interleaved,
}));
`;

describe('in-thread executor', () => {
    const result = once(() => runProbe(EXECUTOR_PROBE));

    test('the handler gets the call and its SQLite wait; the wait is back to the default after the call, and after a failure', () => {
        const r = result();
        expect(r.seen[0]).toEqual({ name: 'aidex_x', args: { a: 1 }, options: { skipStaleReindex: true }, busy: 250 });
        expect(r.seen[1].busy).toBe(r.afterDefault);
        expect(r.afterTimed).toBe(r.afterDefault);
        expect(r.thrown).toBe('handler down');
        expect(r.afterThrow).toBe(r.afterDefault);
        expect(r.text).toBe('ok');
    });

    test('two calls running together keep their own SQLite wait across their awaits', () => {
        expect(result().interleaved).toEqual({ a: 250, b: 1000 });
    });

    test('background work of a call is reported apart from its result', () => {
        const r = result();
        expect(r.settledBefore).toBe(false);
        expect(r.settledAfter).toBe(true);
    });
});

describe('sessions of a real daemon', () => {
    let home;
    let daemon;

    beforeAll(async () => {
        home = makeHome();
        daemon = await startDaemon(home);
    }, 30000);

    afterAll(async () => {
        await daemon.stop();
        removeHome(home);
    });

    const makeProject = (name) => {
        const dir = join(home, name);
        mkdirSync(join(dir, 'src'), { recursive: true });
        writeFileSync(join(dir, 'src', 'a.ts'), `export function ${name}Target(): number { return 1; }\n`);
        return dir;
    };

    const textOf = (answer) => answer.result.content.map((c) => c.text).join('\n');

    test('a relative path is resolved against the cwd of the session that sent it', async () => {
        const alpha = makeProject('alpha');
        const beta = makeProject('beta');
        const a = await openSession(daemon, { hello: { cwd: alpha } });
        const b = await openSession(daemon, { hello: { cwd: beta } });

        const initA = await rpc(a.client, { id: 1, method: 'tools/call', params: { name: 'aidex_init', arguments: { path: '.' } } });
        const initB = await rpc(b.client, { id: 1, method: 'tools/call', params: { name: 'aidex_init', arguments: { path: '.' } } });
        expect(initA.result.isError).not.toBe(true);
        expect(initB.result.isError).not.toBe(true);
        expect(existsSync(join(alpha, '.aidex', 'index.db'))).toBe(true);
        expect(existsSync(join(beta, '.aidex', 'index.db'))).toBe(true);

        const query = await rpc(a.client, {
            id: 2,
            method: 'tools/call',
            params: { name: 'aidex_query', arguments: { path: '.', term: 'alphaTarget' } },
        });
        expect(textOf(query)).toContain('alphaTarget');
        a.client.close();
        b.client.close();
    }, 30000);

    test('status carries the lane counters', async () => {
        const reply = await control(daemon, 'status');
        expect(Object.keys(reply.body.lanes).sort()).toEqual(['host', 'long', 'projectsHeld', 'read', 'search', 'write']);
        expect(reply.body.lanes.read).toEqual({ running: 0, queued: 0 });
    });
});
