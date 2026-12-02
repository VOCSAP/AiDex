/**
 * The tool workers of the daemon: the pool of the short lanes (floor, queue,
 * creation threshold, return to the floor, bound per call, dead workers), the
 * ephemeral worker of the long lane, and the real daemon running its calls in
 * them.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { MessageChannel } from 'worker_threads';
import { fileURLToPath, pathToFileURL } from 'url';

import { BUILD_URL } from './helpers/build-probe.js';
import { control, makeHome, openSession, removeHome, rpc, startDaemon } from './helpers/daemon-harness.js';

const at = (name) => import(new URL(name, BUILD_URL).href);
const { Pool, EphemeralExecutor, LaneExecutor, parseWorkerCeiling, POOL_DEFAULTS } = await at('daemon/pool.js');

const HERE = dirname(fileURLToPath(import.meta.url));
const FAKE = pathToFileURL(join(HERE, 'helpers', 'fake-pool-worker.js'));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const call = (name, args = {}, extra = {}) => ({ lane: 'read', name: `aidex_${name}`, args, options: {}, busyMs: null, ...extra });
const body = (execution) => JSON.parse(execution.result.content[0].text);
const text = (execution) => execution.result.content[0].text;

const open = [];
afterEach(async () => {
    await Promise.all(open.splice(0).map((closable) => closable.close()));
});

async function makePool(options = {}) {
    const pool = new Pool({ workerUrl: FAKE, log: () => {}, closeWaitMs: 500, ...options });
    open.push(pool);
    await pool.start();
    return pool;
}

const longestStarting = async (pool, ms) => {
    let worst = 0;
    const until = Date.now() + ms;
    while (Date.now() < until) {
        worst = Math.max(worst, pool.stats().starting);
        await sleep(5);
    }
    return worst;
};

describe('the floor', () => {
    test('the pool starts with its floor of two live workers, each proved by a round trip', async () => {
        const pool = await makePool();
        const stats = pool.stats();
        expect(stats.workers).toHaveLength(2);
        expect(stats.created).toBe(2);
        const alive = await pool.pingAll();
        expect(new Set(alive).size).toBe(2);
        expect(alive.sort()).toEqual(stats.workers.map((w) => w.threadId).sort());
    });

    test('two calls at once run in two threads, at the same time', async () => {
        const pool = await makePool();
        const started = Date.now();
        const [a, b] = await Promise.all([pool.run(call('sleep', { ms: 200 })), pool.run(call('sleep', { ms: 200 }))]);
        expect(body(a).thread).not.toBe(body(b).thread);
        expect(Date.now() - started).toBeLessThan(380);
    });

    test('the SQLite wait of a call reaches the worker', async () => {
        const pool = await makePool();
        const answer = await pool.run(call('echo', {}, { busyMs: 250 }));
        expect(body(answer).busyMs).toBe(250);
    });
});

describe('the queue', () => {
    test('with every worker busy a call waits and the first worker to free up serves it, in arrival order', async () => {
        const pool = await makePool({ max: 2 });
        const order = [];
        const track = (tag, promise) => promise.then((execution) => { order.push(tag); return execution; });
        const running = [
            track('a', pool.run(call('sleep', { ms: 150 }))),
            track('b', pool.run(call('sleep', { ms: 300 }))),
        ];
        await sleep(20);
        const queued = [
            track('c', pool.run(call('echo', { n: 1 }))),
            track('d', pool.run(call('echo', { n: 2 }))),
        ];
        expect(pool.stats().queued).toBe(2);
        await Promise.all([...running, ...queued]);
        expect(order).toEqual(['a', 'c', 'd', 'b']);
    });

    test('the queue counters count only the calls that had to wait, with the longest wait and those past 50 ms', async () => {
        const pool = await makePool({ max: 2 });
        await Promise.all([
            pool.run(call('sleep', { ms: 200 })),
            pool.run(call('sleep', { ms: 200 })),
            pool.run(call('echo')),
        ]);
        const stats = pool.stats();
        expect(stats.queuedCalls).toBe(1);
        expect(stats.waitsOver50Ms).toBe(1);
        expect(stats.maxWaitMs).toBeGreaterThanOrEqual(150);
    });
});

describe('creating one more worker', () => {
    test('a third worker appears only once the oldest call has waited past the threshold, and serves it', async () => {
        const pool = await makePool({ spawnWaitMs: 200 });
        const first = [pool.run(call('sleep', { ms: 900 })), pool.run(call('sleep', { ms: 900 }))];
        await sleep(30);
        const waiting = pool.run(call('echo'));
        await sleep(100);
        expect(pool.stats().created).toBe(2);
        const answer = await waiting;
        expect(pool.stats().created).toBe(3);
        const known = (await Promise.all(first)).map((e) => body(e).thread);
        expect(known).not.toContain(body(answer).thread);
    });

    test('a call served before the threshold causes no creation', async () => {
        const pool = await makePool({ spawnWaitMs: 400 });
        await Promise.all([
            pool.run(call('sleep', { ms: 80 })),
            pool.run(call('sleep', { ms: 80 })),
            pool.run(call('echo')),
        ]);
        await sleep(500);
        expect(pool.stats().created).toBe(2);
    });

    test('never above the ceiling', async () => {
        const pool = await makePool({ max: 3, spawnWaitMs: 40 });
        let most = 0;
        const sampler = setInterval(() => { most = Math.max(most, pool.stats().workers.length + pool.stats().starting); }, 5);
        await Promise.all(Array.from({ length: 8 }, () => pool.run(call('sleep', { ms: 250 }))));
        clearInterval(sampler);
        expect(most).toBeLessThanOrEqual(3);
        expect(pool.stats().created).toBe(3);
    });

    test('one creation at a time, and the next one waits for its own call to be old enough', async () => {
        const pool = await makePool({ max: 4, spawnWaitMs: 60, workerData: { bootDelayMs: 250 } });
        const busy = [pool.run(call('sleep', { ms: 1500 })), pool.run(call('sleep', { ms: 1500 }))];
        await sleep(30);
        const queued = [pool.run(call('sleep', { ms: 600 })), pool.run(call('sleep', { ms: 600 }))];
        const worst = await longestStarting(pool, 700);
        expect(worst).toBe(1);
        const threads = (await Promise.all(queued)).map((e) => body(e).thread);
        expect(new Set(threads).size).toBe(2);
        expect(pool.stats().created).toBe(4);
        await Promise.all(busy);
    });
});

describe('back to the floor', () => {
    test('workers above the floor are retired after the idle delay, the floor stays', async () => {
        const pool = await makePool({ max: 4, spawnWaitMs: 40, idleMs: 300 });
        await Promise.all(Array.from({ length: 4 }, () => pool.run(call('sleep', { ms: 300 }))));
        expect(pool.stats().workers.length).toBeGreaterThan(2);
        await sleep(900);
        const stats = pool.stats();
        expect(stats.workers).toHaveLength(2);
        expect(stats.retired).toBe(stats.created - 2);
        expect((await pool.pingAll()).length).toBe(2);
    });

    test('a worker that still has background work is not retired, the idle one is', async () => {
        const pool = await makePool({ min: 1, max: 2, spawnWaitMs: 30, idleMs: 150 });
        const first = pool.run(call('sleep', { ms: 250 }));
        await sleep(20);
        const withBackground = await pool.run(call('background', { ms: 1200 }));
        await first;
        await sleep(500);
        const stats = pool.stats();
        expect(stats.workers).toHaveLength(1);
        expect(stats.workers[0].threadId).toBe(body(withBackground).thread);
        expect(stats.retired).toBe(1);
    });

    test('a retirement is not counted as a crash and does not bring a replacement', async () => {
        const pool = await makePool({ max: 3, spawnWaitMs: 30, idleMs: 150 });
        await Promise.all(Array.from({ length: 3 }, () => pool.run(call('sleep', { ms: 200 }))));
        await sleep(600);
        const stats = pool.stats();
        expect(stats.crashes).toBe(0);
        expect(stats.workers).toHaveLength(2);
    });
});

describe('a call that never returns, a worker that dies', () => {
    test('a call past its bound gets an error naming it, its worker is replaced, and the calls behind it are served', async () => {
        const pool = await makePool({ callTimeoutMs: 300 });
        const before = pool.stats().workers.map((w) => w.threadId);
        const hung = [pool.run(call('hang')), pool.run(call('hang'))];
        await sleep(20);
        const behind = pool.run(call('echo'));
        const results = await Promise.all(hung);
        expect(text(results[0])).toMatch(/aidex_hang did not answer within 300 ms/);
        expect(text(results[1])).toMatch(/did not answer within 300 ms/);
        const served = await behind;
        expect(before).not.toContain(body(served).thread);
        await sleep(100);
        const stats = pool.stats();
        expect(stats.timeouts).toBe(2);
        expect(stats.crashes).toBe(0);
        expect(stats.workers).toHaveLength(2);
        for (const worker of stats.workers) expect(before).not.toContain(worker.threadId);
    });

    test('a call that answers in time keeps its worker and is not stopped later', async () => {
        const pool = await makePool({ callTimeoutMs: 300 });
        const before = pool.stats().workers.map((w) => w.threadId);
        await pool.run(call('sleep', { ms: 50 }));
        await sleep(450);
        expect(pool.stats().workers.map((w) => w.threadId).sort()).toEqual(before.sort());
        expect(pool.stats().timeouts).toBe(0);
    });

    test('a worker killed in the middle of a call fails that call only, and the floor is refilled', async () => {
        const pool = await makePool();
        const survivor = pool.run(call('sleep', { ms: 300 }));
        const killed = await pool.run(call('crash'));
        expect(text(killed)).toMatch(/exited with code 7 during the call/);
        expect(body(await survivor).slept).toBe(300);
        await sleep(200);
        const stats = pool.stats();
        expect(stats.crashes).toBe(1);
        expect(stats.workers).toHaveLength(2);
        expect(body(await pool.run(call('echo'))).thread).toBeGreaterThan(0);
    });

    test('workers that cannot start fail the calls instead of leaving them queued, without starting over and over', async () => {
        const pool = new Pool({ workerUrl: FAKE, log: () => {}, workerData: { bootCrash: true } });
        open.push(pool);
        await expect(pool.run(call('echo'))).rejects.toThrow(/no tool worker could be started/);
        await sleep(300);
        expect(pool.stats().created).toBe(2);
        expect(pool.stats().workers).toHaveLength(0);
    });
});

describe('a worker stopped after a timeout', () => {
    test('the background work of an earlier call on that worker runs to its end before the worker is ended', async () => {
        const pool = await makePool({ min: 1, max: 1, callTimeoutMs: 300 });
        const started = Date.now();
        const earlier = await pool.run(call('background', { ms: 1500 }));
        let earlierEndedAt;
        void earlier.background.then(() => { earlierEndedAt = Date.now() - started; });
        const hung = await pool.run(call('hang'));
        expect(text(hung)).toMatch(/did not answer within 300 ms/);
        await earlier.background;
        expect(earlierEndedAt).toBeGreaterThanOrEqual(1400);
    });

    test('background work that never ends holds the worker only up to the background wait', async () => {
        const pool = await makePool({ min: 1, max: 1, callTimeoutMs: 300, backgroundWaitMs: 500 });
        const before = pool.stats().workers[0].threadId;
        await pool.run(call('never_ends'));
        const started = Date.now();
        await pool.run(call('hang'));
        await sleep(1200);
        const stats = pool.stats();
        expect(stats.workers.map((w) => w.threadId)).not.toContain(before);
        expect(Date.now() - started).toBeLessThan(3000);
    });

    test('the timed-out call keeps its project lane until its thread has ended, not merely until its bound', async () => {
        const pool = await makePool({ min: 1, max: 1, callTimeoutMs: 300, backgroundWaitMs: 800 });
        await pool.run(call('never_ends'));
        const started = Date.now();
        const hung = await pool.run(call('hang'));
        const resultAt = Date.now() - started;
        await hung.background;
        const backgroundAt = Date.now() - started;
        expect(resultAt).toBeLessThan(700);
        expect(backgroundAt).toBeGreaterThanOrEqual(1000);
    });

    test('its replacement is started at once, the stopping worker no longer counts towards the floor', async () => {
        const pool = await makePool({ min: 1, max: 4, spawnWaitMs: 1500, callTimeoutMs: 300, backgroundWaitMs: 3000 });
        await pool.run(call('never_ends'));
        await pool.run(call('hang'));
        const started = Date.now();
        const served = await pool.run(call('echo'));
        expect(Date.now() - started).toBeLessThan(800);
        expect(body(served).thread).toBeGreaterThan(0);
        expect(pool.stats().created).toBe(2);
    });
});

describe('a call cancelled in the queue', () => {
    test('a read waiting behind busy workers that is cancelled never starts', async () => {
        const pool = await makePool({ max: 2 });
        const busy = [pool.run(call('sleep', { ms: 500 })), pool.run(call('sleep', { ms: 500 }))];
        await sleep(30);
        const controller = new AbortController();
        const waiting = pool.run(call('echo', {}, { signal: controller.signal }));
        expect(pool.stats().queued).toBe(1);
        controller.abort();
        expect(pool.stats().queued).toBe(0);
        const cancelledAt = Date.now();
        await expect(waiting).rejects.toThrow(/cancelled before it started/);
        expect(Date.now() - cancelledAt).toBeLessThan(200);
        await Promise.all(busy);
        await sleep(50);
        expect(pool.stats().workers.reduce((n, w) => n + w.calls, 0)).toBe(2);
    });

    test('a call already cancelled never enters the queue', async () => {
        const pool = await makePool();
        const controller = new AbortController();
        controller.abort();
        await expect(pool.run(call('echo', {}, { signal: controller.signal }))).rejects.toThrow(/cancelled before it started/);
        expect(pool.stats().workers.reduce((n, w) => n + w.calls, 0)).toBe(0);
    });
});

describe('a worker that keeps failing to start above the floor', () => {
    test('the next attempt waits longer each time instead of every spawn threshold', async () => {
        const { tmpdir } = await import('os');
        const flag = join(tmpdir(), `aidex-boot-crash-${process.pid}-${Date.now()}`);
        const pool = await makePool({ min: 1, max: 3, spawnWaitMs: 50, workerData: { bootCrashFile: flag } });
        writeFileSync(flag, 'x');
        const busy = pool.run(call('sleep', { ms: 2000 }));
        const waiting = pool.run(call('echo'));
        await sleep(1600);
        const attempts = pool.stats().created - 1;
        expect(attempts).toBeGreaterThanOrEqual(2);
        expect(attempts).toBeLessThanOrEqual(6);
        await busy;
        await waiting;
        const { rmSync } = await import('fs');
        rmSync(flag, { force: true });
    });
});

describe('closing', () => {
    test('queued calls are refused, running ones finish, and nothing runs afterwards', async () => {
        const pool = await makePool({ max: 2 });
        const running = [pool.run(call('sleep', { ms: 250 })), pool.run(call('sleep', { ms: 250 }))];
        await sleep(30);
        const queued = pool.run(call('echo'));
        const closing = pool.close();
        await expect(queued).rejects.toThrow(/shutting down/);
        expect((await Promise.all(running)).map((e) => body(e).slept)).toEqual([250, 250]);
        await closing;
        await expect(pool.run(call('echo'))).rejects.toThrow(/shutting down/);
        expect(pool.stats().workers).toHaveLength(0);
    });

    test('it waits for background work, up to its bound', async () => {
        const pool = await makePool({ closeWaitMs: 400 });
        await pool.run(call('background', { ms: 250 }));
        const started = Date.now();
        await pool.close();
        expect(Date.now() - started).toBeGreaterThanOrEqual(200);

        const stuck = await makePool({ closeWaitMs: 300 });
        await stuck.run(call('never_ends'));
        const stuckStart = Date.now();
        await stuck.close();
        const waited = Date.now() - stuckStart;
        expect(waited).toBeGreaterThanOrEqual(250);
        expect(waited).toBeLessThan(2000);
    });

    test('no worker is started once closing has begun', async () => {
        const pool = await makePool({ max: 4, spawnWaitMs: 100, workerData: { bootDelayMs: 200 } });
        const busy = [pool.run(call('sleep', { ms: 400 })), pool.run(call('sleep', { ms: 400 }))];
        await sleep(20);
        const queued = pool.run(call('echo'));
        queued.catch(() => undefined);
        const closing = pool.close();
        await Promise.all(busy);
        await closing;
        expect(pool.stats().created).toBe(2);
    });
});

describe('the port to the model workers', () => {
    test('every worker gets its own port from connectModels, and a pool without one gives none', async () => {
        const made = [];
        const pool = await makePool({
            connectModels: () => {
                const { port1, port2 } = new MessageChannel();
                made.push(port1);
                return port2;
            },
        });
        expect(made).toHaveLength(2);
        expect(body(await pool.run(call('echo'))).models).toBe(true);
        for (const port of made) port.close();

        const plain = await makePool();
        expect(body(await plain.run(call('echo'))).models).toBe(false);
    });
});

describe('the ceiling from the environment', () => {
    test('an integer from 2 to 16 is taken, anything else gives the default and a warning', () => {
        expect(parseWorkerCeiling(undefined)).toEqual({ max: POOL_DEFAULTS.max });
        expect(parseWorkerCeiling('')).toEqual({ max: POOL_DEFAULTS.max });
        expect(parseWorkerCeiling('2')).toEqual({ max: 2 });
        expect(parseWorkerCeiling('16')).toEqual({ max: 16 });
        for (const bad of ['1', '17', '0', '-3', '4.5', 'many', '0x8']) {
            const parsed = parseWorkerCeiling(bad);
            expect(parsed.max).toBe(POOL_DEFAULTS.max);
            expect(parsed.warning).toContain(bad);
        }
    });
});

describe('the long lane', () => {
    test('each call gets a worker of its own, ended with the call', async () => {
        const executor = new EphemeralExecutor({ workerUrl: FAKE, closeWaitMs: 500 });
        open.push(executor);
        const first = await executor.run(call('echo', {}, { lane: 'long' }));
        const second = await executor.run(call('echo', {}, { lane: 'long' }));
        expect(body(first).thread).not.toBe(body(second).thread);
        await first.background;
        await second.background;
        await sleep(100);
        expect(executor.liveCount).toBe(0);
        expect(executor.created).toBe(2);
    });

    test('the worker stays while the call has background work, then ends', async () => {
        const executor = new EphemeralExecutor({ workerUrl: FAKE, closeWaitMs: 500 });
        open.push(executor);
        const execution = await executor.run(call('background', { ms: 300 }, { lane: 'long' }));
        await sleep(100);
        expect(executor.liveCount).toBe(1);
        await execution.background;
        await sleep(100);
        expect(executor.liveCount).toBe(0);
    });

    test('a long call in progress does not delay a short call', async () => {
        const pool = await makePool();
        const executor = new EphemeralExecutor({ workerUrl: FAKE, closeWaitMs: 500 });
        open.push(executor);
        const long = executor.run(call('sleep', { ms: 800 }, { lane: 'long' }));
        await sleep(100);
        const started = Date.now();
        await pool.run(call('echo'));
        expect(Date.now() - started).toBeLessThan(200);
        await long;
    });

    test('closing ends a worker whose background work never ends, after the bound', async () => {
        const executor = new EphemeralExecutor({ workerUrl: FAKE, closeWaitMs: 200 });
        await executor.run(call('never_ends', {}, { lane: 'long' }));
        const started = Date.now();
        await executor.close();
        expect(Date.now() - started).toBeLessThan(1500);
        expect(executor.liveCount).toBe(0);
        await expect(executor.run(call('echo', {}, { lane: 'long' }))).rejects.toThrow(/shutting down/);
    });

    test('a worker that cannot start fails the call', async () => {
        const executor = new EphemeralExecutor({ workerUrl: FAKE, workerData: { bootCrash: true } });
        open.push(executor);
        await expect(executor.run(call('echo', {}, { lane: 'long' }))).rejects.toThrow(/exited with code 9 before it was ready/);
        expect(executor.liveCount).toBe(0);
    });
});

describe('sending a call to the executor of its lane', () => {
    const recorder = (tag, seen) => ({
        run: async (c) => { seen.push([tag, c.name]); return { result: { content: [] }, background: Promise.resolve() }; },
        close: async () => { seen.push([tag, 'close']); },
    });

    test('each lane reaches its executor, and an executor shared by two lanes is closed once', async () => {
        const seen = [];
        const shortPool = recorder('pool', seen);
        const lanes = new LaneExecutor({
            read: shortPool, write: shortPool, long: recorder('long', seen), search: recorder('thread', seen), host: recorder('thread2', seen),
        });
        for (const lane of ['read', 'write', 'long', 'search', 'host']) await lanes.run(call('x', {}, { lane }));
        expect(seen).toEqual([['pool', 'aidex_x'], ['pool', 'aidex_x'], ['long', 'aidex_x'], ['thread', 'aidex_x'], ['thread2', 'aidex_x']]);
        seen.length = 0;
        await lanes.close();
        expect(seen.filter(([, what]) => what === 'close').map(([tag]) => tag).sort()).toEqual(['long', 'pool', 'thread', 'thread2']);
    });
});

describe('the real tool worker', () => {
    test('a pool of real workers answers a tool call and every worker is alive', async () => {
        const pool = new Pool({ log: () => {} });
        open.push(pool);
        await pool.start();
        const answer = await pool.run(call('status', {}));
        expect(text(answer)).toContain('running');
        const alive = await pool.pingAll();
        expect(new Set(alive).size).toBe(2);
    }, 60000);
});

const STUB = `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMainThread, threadId } from 'node:worker_threads';
export const env = {};
const log = (entry) => appendFileSync(join(process.env.STUB_LOG_DIR, 'stub.log'), JSON.stringify({ pid: process.pid, thread: threadId, main: isMainThread, t: Date.now(), ...entry }) + '\\n');
export async function pipeline(task, id) {
  log({ event: 'load', id });
  const dim = id.includes('bge-small') ? 384 : 768;
  return async (texts) => {
    log({ event: 'embed', n: texts.length });
    await new Promise((resolve) => setTimeout(resolve, Number(process.env.STUB_EMBED_MS || 0)));
    return { data: new Float32Array(texts.length * dim).fill(0.5), dims: [texts.length, dim] };
  };
}
`;

const STUB_HOOKS = `
const stub = ${JSON.stringify(STUB)};
export async function resolve(specifier, context, next) {
  if (specifier === '@xenova/transformers') return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true };
  return next(specifier, context);
}
`;

const LOCK_HOLDER = `
import { createRequire } from 'node:module';
const require = createRequire(process.env.REPO_PACKAGE);
const Database = require('better-sqlite3');
const db = new Database(process.argv[2]);
db.exec('BEGIN IMMEDIATE');
db.prepare("INSERT OR REPLACE INTO metadata (key, value) VALUES ('lock-holder', 'x')").run();
console.log('locked');
setTimeout(() => { db.exec('ROLLBACK'); db.close(); }, Number(process.argv[3]));
`;

describe('the daemon process under concurrent sessions', () => {
    let home;
    let daemon;
    let alpha;
    let beta;
    const REPO = dirname(HERE);

    beforeAll(async () => {
        const { spawnSync } = await import('child_process');
        home = makeHome();
        mkdirSync(join(home, '.aidex'), { recursive: true });
        writeFileSync(join(home, 'hooks.mjs'), STUB_HOOKS);
        writeFileSync(join(home, 'register.mjs'), `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(join(home, 'hooks.mjs')).href)});\n`);
        for (const [name, dir] of [['alpha', 'alpha'], ['beta', 'beta']]) {
            mkdirSync(join(home, dir, 'src'), { recursive: true });
            writeFileSync(join(home, dir, 'src', 'a.ts'), `export function ${name}Fn(): number { return 1; }\n`);
        }
        alpha = join(home, 'alpha');
        beta = join(home, 'beta');
        writeFileSync(join(home, 'register-projects.mjs'), `
            const { GlobalDatabase } = await import(${JSON.stringify(new URL('db/global-database.js', BUILD_URL).href)});
            const db = new GlobalDatabase();
            for (const [path, name] of ${JSON.stringify([[alpha, 'alpha'], [beta, 'beta']])}) {
                db.registerProject(path, name, { languages: ['typescript'], files: 1, items: 1, methods: 1, types: 0, sizeBytes: 1 });
            }
            db.close();
        `);
        const { NODE_BIN, writeKey } = await import('./helpers/daemon-harness.js');
        writeKey(home);
        const made = spawnSync(NODE_BIN, [join(home, 'register-projects.mjs')], {
            env: { ...process.env, HOME: home, USERPROFILE: home },
            encoding: 'utf-8',
        });
        if (made.status !== 0) throw new Error(`cannot register the projects: ${made.stderr}`);
        daemon = await startDaemon(home, {
            env: {
                NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${pathToFileURL(join(home, 'register.mjs')).href}`.trim(),
                STUB_LOG_DIR: home,
                STUB_EMBED_MS: '1500',
            },
        });
        const { client } = await openSession(daemon, { hello: { cwd: home } });
        for (const [i, dir] of [alpha, beta].entries()) {
            const answer = await rpc(client, { id: i + 1, method: 'tools/call', params: { name: 'aidex_init', arguments: { path: dir, embeddings: true } } }, 120000);
            if (!JSON.stringify(answer).includes('mbedd')) throw new Error(`init without embeddings: ${JSON.stringify(answer).slice(0, 400)}`);
        }
        client.close();
        await sleep(2500);
    }, 240000);

    afterAll(async () => {
        await daemon?.stop();
        if (home) removeHome(home);
    });

    const stubLines = () => readFileSync(join(home, 'stub.log'), 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    const timed = async (promise) => {
        const started = Date.now();
        const answer = await promise;
        return { answer, ms: Date.now() - started, text: JSON.stringify(answer) };
    };
    const toolCall = (client, id, name, args) => rpc(client, { id, method: 'tools/call', params: { name, arguments: args } }, 120000);

    const daemonLines = () => stubLines().filter((l) => l.pid === daemon.child.pid);

    test('two updates of one project wait for each other, the second one until the embedding of the first is over, and none is locked out; a third session is not held up', async () => {
        writeFileSync(join(alpha, 'src', 'a.ts'), 'export function alphaFn(): number { return 1; }\nexport function alphaAdded(label: string): string { return label; }\n');
        const a = await openSession(daemon, { hello: { cwd: alpha } });
        const b = await openSession(daemon, { hello: { cwd: alpha } });
        const c = await openSession(daemon, { hello: { cwd: beta } });
        const first = timed(toolCall(a.client, 1, 'aidex_update', { path: '.', file: 'src/a.ts' }));
        await sleep(50);
        const second = timed(toolCall(b.client, 1, 'aidex_update', { path: '.', file: 'src/a.ts' }));
        await sleep(50);
        const other = await timed(toolCall(c.client, 1, 'aidex_query', { path: '.', term: 'betaFn' }));
        const [one, two] = await Promise.all([first, second]);
        expect(one.ms).toBeLessThan(1200);
        expect(two.ms).toBeGreaterThanOrEqual(1200);
        expect(other.ms).toBeLessThan(800);
        expect(other.text).toContain('betaFn');
        for (const r of [one, two]) expect(r.text).not.toMatch(/locked/i);
        expect(daemonLines().some((l) => l.event === 'embed')).toBe(true);
        for (const s of [a, b, c]) s.client.close();
    }, 60000);

    test('the embedding of a pool worker runs in the one model worker of the daemon, never in the worker that asked', async () => {
        const loads = daemonLines().filter((l) => l.event === 'load');
        expect(loads).toHaveLength(1);
        expect(loads[0].main).toBe(false);
        const embeds = daemonLines().filter((l) => l.event === 'embed');
        expect(new Set(embeds.map((l) => l.thread))).toEqual(new Set([loads[0].thread]));
        const { body: status } = await control(daemon, 'status');
        expect(status.pool.alive_threads).toHaveLength(2);
        expect(status.pool.alive_threads).not.toContain(loads[0].thread);
        expect(status.models.workers.map((w) => w.model)).toEqual(['jina-code']);
    });

    test('while another process holds the write lock, aidex_query answers within a second with the stale file reported', async () => {
        const { spawn } = await import('child_process');
        const { NODE_BIN } = await import('./helpers/daemon-harness.js');
        writeFileSync(join(home, 'lock-holder.mjs'), LOCK_HOLDER);
        writeFileSync(join(beta, 'src', 'a.ts'), 'export function betaFn(): number { return 3; }\n');
        const holder = spawn(NODE_BIN, [join(home, 'lock-holder.mjs'), join(beta, '.aidex', 'index.db'), '6000'], {
            env: { ...process.env, REPO_PACKAGE: join(REPO, 'package.json') },
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        await new Promise((resolve, reject) => {
            holder.stdout.on('data', (d) => { if (String(d).includes('locked')) resolve(); });
            holder.once('exit', (code) => reject(new Error(`lock holder exited ${code}`)));
        });
        const s = await openSession(daemon, { hello: { cwd: beta } });
        const r = await timed(toolCall(s.client, 1, 'aidex_query', { path: '.', term: 'betaFn' }));
        expect(r.ms).toBeLessThan(1000);
        expect(r.text).toContain('changed on disk since indexing');
        s.client.close();
        holder.kill();
    }, 60000);
});

describe('the daemon process', () => {
    let home;
    let daemon;

    beforeAll(async () => {
        home = makeHome();
        daemon = await startDaemon(home);
    }, 60000);

    afterAll(async () => {
        await daemon.stop();
        removeHome(home);
    });

    const callTool = (client, id, name, args) =>
        rpc(client, { id, method: 'tools/call', params: { name, arguments: args } }, 60000);

    const project = (name) => {
        const dir = join(home, name);
        mkdirSync(join(dir, 'src'), { recursive: true });
        writeFileSync(join(dir, 'src', 'a.ts'), `export function ${name}Fn(): number { return 1; }\n`);
        return dir;
    };

    test('it starts with its floor of two workers, proved alive by status', async () => {
        const { body: status } = await control(daemon, 'status');
        expect(status.pool.workers).toHaveLength(2);
        expect(new Set(status.pool.alive_threads).size).toBe(2);
        expect(status.pool.alive_threads.sort()).toEqual(status.pool.workers.map((w) => w.threadId).sort());
    });

    test('short calls run in the pool, the long call runs in a worker of its own, and nothing runs in the daemon thread', async () => {
        const dir = project('alpha');
        const { client } = await openSession(daemon, { hello: { cwd: dir } });
        const before = (await control(daemon, 'status')).body;
        await callTool(client, 1, 'aidex_init', { path: '.' });
        await callTool(client, 2, 'aidex_status', { path: '.' });
        await callTool(client, 3, 'aidex_query', { path: '.', term: 'alphaFn' });
        await callTool(client, 4, 'aidex_scan', { path: dir });
        const after = (await control(daemon, 'status')).body;
        const poolCalls = (s) => s.pool.workers.reduce((n, w) => n + w.calls, 0);
        expect(poolCalls(after) - poolCalls(before)).toBe(2);
        expect(after.long_workers.created - before.long_workers.created).toBe(2);
        expect(after.long_workers.live).toBe(0);
        client.close();
    }, 60000);

    test('a short call from another session is answered while a long call runs', async () => {
        const dir = join(home, 'wide');
        for (let i = 0; i < 40; i += 1) {
            for (let j = 0; j < 40; j += 1) mkdirSync(join(dir, `d${i}`, `s${j}`), { recursive: true });
        }
        const a = await openSession(daemon, { hello: { cwd: home } });
        const b = await openSession(daemon, { hello: { cwd: home } });
        const scanning = callTool(a.client, 1, 'aidex_scan', { path: dir, max_depth: 5 });
        const started = Date.now();
        await callTool(b.client, 1, 'aidex_status', {});
        const quick = Date.now() - started;
        await scanning;
        expect(quick).toBeLessThan(2000);
        a.client.close();
        b.client.close();
    }, 120000);

    test('a daemon status answers with the model workers and the pool counters', async () => {
        const { body: status } = await control(daemon, 'status');
        expect(status.models).toMatchObject({ workers: [], created: 0, evicted: 0, timeouts: 0 });
        expect(status.pool).toMatchObject({ min: 2, max: 4, queued: 0 });
    });
});
