/**
 * A daemon with nothing to do leaves: no session, no call in any lane, no
 * background work, for the idle delay.
 */

import { spawnSync } from 'child_process';
import { existsSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { BUILD_URL, runProbe } from './helpers/build-probe.js';
import { BUILD_DIR, FrameClient, makeHome, NODE_BIN, openSession, removeHome, startDaemon, TYPE } from './helpers/daemon-harness.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const HARNESS = pathToFileURL(join(HERE, 'helpers', 'daemon-harness.js')).href;
const FAKE = pathToFileURL(join(HERE, 'helpers', 'fake-pool-worker.js'));
const { EphemeralExecutor, LaneExecutor, Pool, SharedWorkerExecutor } = await import(new URL('daemon/pool.js', BUILD_URL).href);
const { Router } = await import(new URL('daemon/router.js', BUILD_URL).href);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (predicate, ms, what) => {
    const end = Date.now() + ms;
    while (!predicate()) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(20);
    }
};

const serverProbe = (scenario) => runProbe(`
    import fs from 'node:fs';
    import { join } from 'node:path';
    const harness = await import(${JSON.stringify(HARNESS)});
    const { startDaemonServer, DEFAULT_LIMITS, parseIdleDelay } = await import(process.env.AIDEX_BUILD_URL + 'daemon/server.js');
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const key = Buffer.alloc(32, 1);
    async function serve(name, limits) {
        const path = join(process.env.PROBE_WORK, name + '.json');
        const record = join(process.env.PROBE_WORK, name + '.draining.json');
        const seen = { retired: 0 };
        const work = { router: false, executor: false };
        const server = await startDaemonServer({
            key, codeRoot: 'root', buildId: 'b', statePath: path, drainingPath: record, startedAtMs: Date.now(),
            router: { stats: () => ({}), get busy() { return work.router; } },
            busy: () => work.executor,
            limits: { idlePollMs: 20, ownerFirstCheckMs: 60000, ...limits },
            onRetired: () => { seen.retired += 1; },
        });
        const state = JSON.parse(fs.readFileSync(path, 'utf-8'));
        const daemon = { key, state };
        const published = () => fs.existsSync(path);
        const decided = async () => { while (published()) await sleep(10); };
        const connect = () => harness.FrameClient.connect(state.port);
        const hello = async (client) => {
            await harness.authenticate(client, key);
            client.sendJson(harness.TYPE.HELLO, harness.helloBody(state));
            const reply = await client.next();
            return reply.type === harness.TYPE.WELCOME ? 'welcome' : JSON.parse(reply.payload).code;
        };
        return { server, path, record, seen, work, state, daemon, published, decided, connect, hello };
    }
    ${scenario}
    process.exit(0);
`);

describe('the idle delay', () => {
    test('ends a server nobody uses, whose state file goes first', () => {
        const r = serverProbe(`
            const s = await serve('a', { idleMs: 600 });
            await sleep(200);
            const early = [s.seen.retired, s.published()];
            await sleep(1200);
            console.log('PROBE_RESULT ' + JSON.stringify({ early, late: [s.seen.retired, s.published()] }));
        `);
        expect(r).toEqual({ early: [0, true], late: [1, false] });
    }, 60000);

    test('does not run while a session is open, and starts again when it closes', () => {
        const r = serverProbe(`
            const s = await serve('a', { idleMs: 800 });
            const session = await harness.openSession(s.daemon);
            await sleep(1600);
            const open = s.seen.retired;
            session.client.send(harness.TYPE.BYE);
            await sleep(300);
            const justClosed = s.seen.retired;
            await sleep(1200);
            console.log('PROBE_RESULT ' + JSON.stringify({ open, justClosed, later: s.seen.retired }));
        `);
        expect(r).toEqual({ open: 0, justClosed: 0, later: 1 });
    }, 60000);

    test('starts again after a session too short for a poll to see', () => {
        const r = serverProbe(`
            // Polls fall at 2, 4 and 6 s; the session closes at 1.5 s, so only the one at 6 s is 3 s after it.
            const s = await serve('a', { idleMs: 3000, idlePollMs: 2000 });
            await sleep(1500);
            const session = await harness.openSession(s.daemon);
            session.client.send(harness.TYPE.BYE);
            await sleep(3400);
            const spared = s.seen.retired;
            await sleep(2200);
            console.log('PROBE_RESULT ' + JSON.stringify({ spared, later: s.seen.retired }));
        `);
        expect(r).toEqual({ spared: 0, later: 1 });
    }, 60000);

    test.each(['router', 'executor'])('does not run while the %s has work, and starts again when it ends', (source) => {
        const r = serverProbe(`
            const s = await serve('a', { idleMs: 800 });
            s.work.${source} = true;
            await sleep(1600);
            const working = s.seen.retired;
            s.work.${source} = false;
            await sleep(300);
            const justDone = s.seen.retired;
            await sleep(1200);
            console.log('PROBE_RESULT ' + JSON.stringify({ working, justDone, later: s.seen.retired }));
        `);
        expect(r).toEqual({ working: 0, justDone: 0, later: 1 });
    }, 60000);

    test('of zero never ends the server', () => {
        const r = serverProbe(`
            const s = await serve('a', { idleMs: 0 });
            await sleep(700);
            console.log('PROBE_RESULT ' + JSON.stringify([s.seen.retired, s.published()]));
        `);
        expect(r).toEqual([0, true]);
    }, 60000);
});

describe('a connection in its handshake when the idle delay ends', () => {
    test('is waited for once authenticated too, until it says HELLO', () => {
        const r = serverProbe(`
            const s = await serve('a', { idleMs: 300 });
            const client = await s.connect();
            await harness.authenticate(client, key);
            await s.decided();
            await sleep(200);
            const waiting = s.seen.retired;
            client.sendJson(harness.TYPE.HELLO, harness.helloBody(s.state));
            const welcomed = (await client.next()).type === harness.TYPE.WELCOME;
            console.log('PROBE_RESULT ' + JSON.stringify({ waiting, welcomed }));
        `);
        expect(r).toEqual({ waiting: 0, welcomed: true });
    }, 60000);

    test('becomes a session that is served, and the server is done once it closes', () => {
        const r = serverProbe(`
            const s = await serve('a', { idleMs: 300 });
            const client = await s.connect();
            await s.decided();
            await sleep(200);
            const waiting = s.seen.retired;
            const answer = await s.hello(client);
            await sleep(300);
            const served = {
                retired: s.seen.retired,
                initialize: (await harness.rpc(client, harness.INITIALIZE(1))).result.serverInfo.name,
                status: (await harness.control(s.daemon, 'status')).body.retired,
                recorded: fs.existsSync(s.record),
                another: await s.hello(await s.connect()),
            };
            client.send(harness.TYPE.BYE);
            await sleep(300);
            console.log('PROBE_RESULT ' + JSON.stringify({ waiting, answer, served, closed: s.seen.retired }));
        `);
        expect(r).toEqual({
            waiting: 0,
            answer: 'welcome',
            served: { retired: 0, initialize: expect.any(String), status: true, recorded: true, another: 'shutting_down' },
            closed: 1,
        });
    }, 60000);

    test('leaves the daemon within reach of daemon status and daemon stop meanwhile', async () => {
        const home = makeHome();
        const daemon = await startDaemon(home, { env: { AIDEX_DAEMON_IDLE_SEC: '2' } });
        const cli = (op) => spawnSync(NODE_BIN, [join(BUILD_DIR, 'index.js'), 'daemon', op], {
            encoding: 'utf-8', timeout: 30000, env: { ...process.env, HOME: home, USERPROFILE: home },
        });
        let silent;
        try {
            silent = await FrameClient.connect(daemon.state.port);
            await until(() => !existsSync(daemon.statePath), 7000, 'the idle exit to begin');
            const status = cli('status');
            const stop = cli('stop');
            expect(status.stderr).toBe('');
            expect(JSON.parse(status.stdout).draining).toEqual([expect.objectContaining({ pid: daemon.child.pid, retired: true })]);
            expect(stop.stdout).toContain(`the retired daemon pid ${daemon.child.pid} is stopping`);
            expect(stop.status).toBe(0);
            expect(await Promise.race([daemon.exited, sleep(10000).then(() => 'still running')])).toBe(0);
        } finally {
            silent?.close();
            await daemon.stop();
            removeHome(home);
        }
    }, 60000);

    test('delays the end by its own handshake bound at most, whatever connects after it', () => {
        const r = serverProbe(`
            const s = await serve('a', { idleMs: 200, handshakeMs: 1000 });
            await s.connect();
            await s.decided();
            await sleep(100);
            const waiting = s.seen.retired;
            await sleep(500);
            await s.connect();
            await sleep(650);
            console.log('PROBE_RESULT ' + JSON.stringify({ waiting, after: s.seen.retired }));
        `);
        expect(r).toEqual({ waiting: 0, after: 1 });
    }, 60000);

    test('retires nothing once a drain began', () => {
        const r = serverProbe(`
            const s = await serve('a', { idleMs: 200 });
            await s.connect();
            await s.decided();
            await s.server.drain();
            await sleep(300);
            console.log('PROBE_RESULT ' + JSON.stringify([s.seen.retired, fs.existsSync(s.record)]));
        `);
        expect(r).toEqual([0, false]);
    }, 60000);

    test('does not make a server a successor already retired report itself twice', () => {
        const r = serverProbe(`
            const s = await serve('a', { idleMs: 200, handshakeMs: 1200, ownerFirstCheckMs: 600, ownerCheckMs: 30 });
            await s.connect();
            await s.decided();
            fs.writeFileSync(s.path, JSON.stringify({ ...s.state, instance: 'successor' }));
            await sleep(600);
            const bySuccessor = s.seen.retired;
            await sleep(1000);
            console.log('PROBE_RESULT ' + JSON.stringify({ bySuccessor, after: s.seen.retired, kept: JSON.parse(fs.readFileSync(s.path)).instance }));
        `);
        expect(r).toEqual({ bySuccessor: 1, after: 1, kept: 'successor' });
    }, 60000);
});

describe('a closed server', () => {
    test('has waited for background work, up to its drain bound', () => {
        const r = runProbe(`
            import { join } from 'node:path';
            const base = process.env.AIDEX_BUILD_URL;
            const { startDaemonServer } = await import(base + 'daemon/server.js');
            const { trackBackground } = await import(base + 'commands/background-tasks.js');
            async function closing(name, drainMs, task) {
                const server = await startDaemonServer({
                    key: Buffer.alloc(32, 1), codeRoot: 'root', buildId: 'b', startedAtMs: Date.now(),
                    statePath: join(process.env.PROBE_WORK, name + '.json'), router: { stats: () => ({}) }, limits: { drainMs },
                });
                trackBackground(task);
                const started = Date.now();
                await server.close();
                return Date.now() - started;
            }
            const over = await closing('a', 8000, new Promise((resolve) => setTimeout(resolve, 400)));
            const endless = await closing('b', 400, new Promise(() => {}));
            console.log('PROBE_RESULT ' + JSON.stringify({ over, endless }));
            process.exit(0);
        `);
        for (const ms of [r.over, r.endless]) {
            expect(ms).toBeGreaterThanOrEqual(350);
            expect(ms).toBeLessThan(4000);
        }
    }, 60000);

    test('leaves no timer that would hold its process', () => {
        const r = runProbe(`
            import { join } from 'node:path';
            const { startDaemonServer } = await import(process.env.AIDEX_BUILD_URL + 'daemon/server.js');
            const server = await startDaemonServer({
                key: Buffer.alloc(32, 1), codeRoot: 'root', buildId: 'b', startedAtMs: Date.now(),
                statePath: join(process.env.PROBE_WORK, 's.json'), router: { stats: () => ({}) },
            });
            await server.close();
            const closedAt = Date.now();
            process.on('exit', () => console.log('PROBE_RESULT ' + JSON.stringify({ lingeredMs: Date.now() - closedAt })));
        `);
        expect(r.lingeredMs).toBeLessThan(700);
    }, 60000);
});

describe('AIDEX_DAEMON_IDLE_SEC', () => {
    test('is a whole number of seconds, 600 by default, bounded to what a timer holds', () => {
        const values = [undefined, '', '  ', '0', '1', ' 45 ', '-1', '1.5', 'soon', '1e3', '2147484', '99999999999999999999'];
        const r = serverProbe(`
            const values = ${JSON.stringify(values.map((v) => v ?? null))};
            console.log('PROBE_RESULT ' + JSON.stringify({
                limit: DEFAULT_LIMITS.idleMs,
                parsed: values.map((v) => parseIdleDelay(v ?? undefined)),
            }));
        `);
        const fallback = (raw) => ({ idleMs: 600000, warning: expect.stringContaining(`AIDEX_DAEMON_IDLE_SEC=${raw}`) });
        expect(r.limit).toBe(600000);
        expect(r.parsed).toEqual([
            { idleMs: 600000 }, { idleMs: 600000 }, { idleMs: 600000 },
            { idleMs: 0 }, { idleMs: 1000 }, { idleMs: 45000 },
            fallback('-1'), fallback('1.5'), fallback('soon'), fallback('1e3'),
            { idleMs: 2147483647 }, { idleMs: 2147483647 },
        ]);
    }, 60000);
});

describe('what keeps an executor busy', () => {
    const call = (tool, args = {}, lane = 'read') => ({ lane, name: `aidex_${tool}`, args, options: {}, busyMs: null });

    test('a pool: a call queued, running, or its background work', async () => {
        const pool = new Pool({ min: 1, max: 1, workerUrl: FAKE });
        try {
            expect(pool.busy).toBe(false);
            const first = pool.run(call('echo'));
            expect(pool.busy).toBe(true);
            await first;
            await until(() => !pool.busy, 5000, 'the pool to rest');
            await pool.run(call('background', { ms: 500 }));
            expect(pool.busy).toBe(true);
            await until(() => !pool.busy, 5000, 'the background to end');
        } finally {
            await pool.close();
        }
    });

    test.each([
        ['a one-call worker', () => new EphemeralExecutor({ workerUrl: FAKE })],
        ['a shared worker', () => new SharedWorkerExecutor({ workerUrl: FAKE })],
    ])('%s: until the background work of its call is over', async (_label, make) => {
        const executor = make();
        try {
            expect(executor.busy).toBe(false);
            await executor.run(call('background', { ms: 500 }));
            expect(executor.busy).toBe(true);
            await until(() => !executor.busy, 5000, 'the background to end');
        } finally {
            await executor.close();
        }
    });

    test('the lanes: any one of them', () => {
        const lanes = Object.fromEntries(['read', 'write', 'long', 'search', 'host'].map((lane) => [lane, { busy: false }]));
        const executor = new LaneExecutor(lanes);
        expect(executor.busy).toBe(false);
        for (const lane of Object.values(lanes)) {
            lane.busy = true;
            expect(executor.busy).toBe(true);
            lane.busy = false;
        }
    });

    test('a router: a call running, or one only waiting for its lane', async () => {
        const gates = [];
        const executor = {
            run: () => new Promise((resolve) => gates.push((background) => resolve({ result: { content: [] }, background }))),
            close: async () => {},
        };
        const router = new Router(executor, { tools: [{ name: 'aidex_update', inputSchema: { type: 'object', properties: {} } }] });
        const context = { cwd: process.cwd() };
        let endBackground;
        expect(router.busy).toBe(false);
        const first = router.call('aidex_update', { path: '/p' }, context);
        await until(() => gates.length === 1, 2000, 'the first call');
        expect(router.busy).toBe(true);
        gates[0](new Promise((resolve) => { endBackground = resolve; }));
        await first;
        expect(router.busy).toBe(false);
        const second = router.call('aidex_update', { path: '/p' }, context);
        await sleep(30);
        expect(gates).toHaveLength(1);
        expect(router.busy).toBe(true);
        endBackground();
        await until(() => gates.length === 2, 2000, 'the second call');
        gates[1](Promise.resolve());
        await second;
        expect(router.busy).toBe(false);
    });
});

describe('a daemon launched with a short idle delay', () => {
    test('stays while a session is open, then exits and leaves no state file', async () => {
        const home = makeHome();
        const daemon = await startDaemon(home, { env: { AIDEX_DAEMON_IDLE_SEC: '2' } });
        try {
            const { client } = await openSession(daemon);
            await sleep(4500);
            expect(daemon.child.exitCode).toBeNull();
            client.send(TYPE.BYE);
            expect(await Promise.race([daemon.exited, sleep(12000).then(() => 'still running')])).toBe(0);
            expect(existsSync(daemon.statePath)).toBe(false);
        } finally {
            await daemon.stop();
            removeHome(home);
        }
    }, 60000);

    test('says what it makes of a value that is no delay', async () => {
        const home = makeHome();
        const daemon = await startDaemon(home, { env: { AIDEX_DAEMON_IDLE_SEC: 'never' } });
        try {
            await sleep(300);
            expect(daemon.stderr()).toContain('AIDEX_DAEMON_IDLE_SEC=never');
            expect(daemon.child.exitCode).toBeNull();
        } finally {
            await daemon.stop();
            removeHome(home);
        }
    }, 60000);
});
