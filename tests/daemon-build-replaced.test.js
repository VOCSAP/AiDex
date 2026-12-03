/**
 * A daemon whose `build/.build-id` was replaced: it leaves, creates no worker on
 * the way out, and `daemon restart` asks for the same departure.
 */

import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { afterAll, afterEach, beforeAll, describe, expect, jest, test } from '@jest/globals';

import { BUILD_URL, runProbe } from './helpers/build-probe.js';
import {
    BUILD_DIR,
    FrameClient,
    NODE_BIN,
    TYPE,
    authenticate,
    helloBody,
    makeHome,
    openSession,
    readState,
    removeHome,
    rpc,
    startDaemon,
} from './helpers/daemon-harness.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const HARNESS = pathToFileURL(join(HERE, 'helpers', 'daemon-harness.js')).href;
const FAKE_WORKER = pathToFileURL(join(HERE, 'helpers', 'fake-pool-worker.js'));
const at = (name) => import(new URL(name, BUILD_URL).href);
const { Pool, EphemeralExecutor, SharedWorkerExecutor } = await at('daemon/pool.js');
const { ModelManager } = await at('daemon/model-manager.js');
const { getModel } = await at('embeddings/model-registry.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const exitWithin = (daemon, ms) => Promise.race([daemon.exited, sleep(ms).then(() => 'still running')]);
const until = async (probe, ms, what) => {
    const end = Date.now() + ms;
    while (!probe()) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(50);
    }
};

// The daemon reads its identifier from a file of the test, so the shared build is left alone.
const REDIRECT = `
import fs from 'node:fs';
import { register, syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

if (process.env.AIDEX_TEST_HOOKS) register(pathToFileURL(process.env.AIDEX_TEST_HOOKS).href);
const real = fs.promises.readFile;
fs.promises.readFile = (path, ...rest) => real(
    typeof path === 'string' && basename(path) === '.build-id' ? process.env.AIDEX_TEST_BUILD_ID_FILE : path,
    ...rest,
);
syncBuiltinESMExports();
`;

function watchedHome(hooks) {
    const home = makeHome();
    const idFile = join(home, 'build-id');
    writeFileSync(idFile, 'one\n');
    writeFileSync(join(home, 'redirect.mjs'), REDIRECT);
    const env = {
        AIDEX_TEST_BUILD_ID_FILE: idFile,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${pathToFileURL(join(home, 'redirect.mjs')).href}`.trim(),
    };
    if (hooks) {
        env.AIDEX_TEST_HOOKS = join(home, 'hooks.mjs');
        writeFileSync(env.AIDEX_TEST_HOOKS, hooks);
    }
    return { home, idFile, env, replace: () => writeFileSync(idFile, 'two\n') };
}

async function hello(daemon) {
    const client = await FrameClient.connect(daemon.state.port);
    try {
        await authenticate(client, daemon.key, { expectInstance: daemon.state.instance });
        client.sendJson(TYPE.HELLO, helloBody(daemon.state));
        const reply = await client.next();
        if (!reply) return 'closed';
        return reply.type === TYPE.WELCOME ? 'welcome' : JSON.parse(reply.payload.toString('utf-8')).code;
    } finally {
        client.close();
    }
}

function daemonSuite(title, hooks, body) {
    describe(title, () => {
        let setup;
        let daemon;
        beforeAll(async () => {
            setup = watchedHome(hooks);
            daemon = await startDaemon(setup.home, { env: setup.env });
        }, 60000);
        afterAll(async () => {
            await daemon?.stop();
            if (setup) removeHome(setup.home);
        });
        body(() => ({ ...setup, daemon }));
    });
}

daemonSuite('a build written while the daemon lives', undefined, (running) => {
    test('is found at the next HELLO, which is refused; the idle session is closed at once and the daemon exits', async () => {
        const { daemon, replace } = running();
        const idle = await openSession(daemon);
        expect(idle.welcome.build_id).toBe('one');

        replace();

        expect(await hello(daemon)).toBe('shutting_down');
        expect(await idle.client.closedWithin(5000)).toBe(true);
        expect(await exitWithin(daemon, 15000)).toBe(0);
        expect(readState(daemon.statePath)).toBeNull();
        expect(daemon.stderr()).toContain('the build on disk was replaced');
    }, 60000);
});

daemonSuite('an identifier that goes missing or cannot be read during the daemon life', undefined, (running) => {
    test('changes nothing', async () => {
        const { daemon, idFile } = running();
        const seen = [];
        rmSync(idFile);
        seen.push(await hello(daemon));
        mkdirSync(idFile);
        seen.push(await hello(daemon));
        rmSync(idFile, { recursive: true });
        writeFileSync(idFile, '');
        seen.push(await hello(daemon));
        expect(seen).toEqual(['welcome', 'welcome', 'welcome']);
        expect(daemon.child.exitCode).toBeNull();
    }, 60000);
});

daemonSuite('a call that needs a new worker after the build was replaced', undefined, (running) => {
    test('is refused in the long, search and host lanes, and the daemon exits', async () => {
        const { daemon, home, replace } = running();
        const { client } = await openSession(daemon, { hello: { cwd: home } });
        replace();

        const calls = [['aidex_scan', { path: home }], ['aidex_search', { path: home, query: 'x' }], ['aidex_log', { action: 'status' }]];
        for (const [i, [name, args]] of calls.entries()) {
            client.sendJson(TYPE.MCP, { jsonrpc: '2.0', id: i + 1, method: 'tools/call', params: { name, arguments: args } });
        }
        const replies = new Map();
        while (replies.size < calls.length) {
            const frame = await client.next(20000);
            if (!frame) break;
            if (frame.type !== TYPE.MCP) continue;
            const reply = JSON.parse(frame.payload.toString('utf-8'));
            replies.set(reply.id, JSON.stringify(reply));
        }

        for (const [i, [name]] of calls.entries()) {
            expect(replies.get(i + 1)).toContain(`the daemon build was replaced: ${name} was not started`);
        }
        expect(await exitWithin(daemon, 15000)).toBe(0);
    }, 60000);
});

const CHANGED_WHILE_LOADING = `
import { writeFileSync } from 'node:fs';
export async function resolve(specifier, context, next) {
    if (specifier === 'better-sqlite3' && /daemon\\/main\\.js$/.test(context.parentURL ?? '')) {
        writeFileSync(process.env.AIDEX_TEST_BUILD_ID_FILE, 'two\\n');
    }
    return next(specifier, context);
}
`;

daemonSuite('a build written while the daemon was still loading', CHANGED_WHILE_LOADING, (running) => {
    test('does not keep it from starting, and is found at the first HELLO', async () => {
        const { daemon } = running();
        expect(daemon.state.build_id).toBe('one');
        expect(await hello(daemon)).toBe('shutting_down');
        expect(await exitWithin(daemon, 15000)).toBe(0);
    }, 60000);
});

const MODEL_STUB = `
export const env = {};
export async function pipeline(task, id) {
    const dim = id.includes('bge-small') ? 384 : 768;
    return async (texts) => ({ data: new Float32Array(texts.length * dim).fill(0.5), dims: [texts.length, dim] });
}
`;

const STUBBED_MODEL = `
const stub = ${JSON.stringify(MODEL_STUB)};
export async function resolve(specifier, context, next) {
    if (specifier === '@xenova/transformers') return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true };
    return next(specifier, context);
}
`;

function registeredProject(home) {
    const project = join(home, 'proj');
    mkdirSync(join(project, 'src'), { recursive: true });
    writeFileSync(join(project, 'src', 'a.ts'), 'export function projFn(): number { return 1; }\n');
    writeFileSync(join(home, 'register-project.mjs'), `
        const { GlobalDatabase } = await import(${JSON.stringify(new URL('db/global-database.js', BUILD_URL).href)});
        const db = new GlobalDatabase();
        db.registerProject(${JSON.stringify(project)}, 'proj', { languages: ['typescript'], files: 1, items: 1, methods: 1, types: 0, sizeBytes: 1 });
        db.close();
    `);
    const made = spawnSync(NODE_BIN, [join(home, 'register-project.mjs')], { env: { ...process.env, HOME: home, USERPROFILE: home }, encoding: 'utf-8' });
    expect(made.stderr).toBe('');
    return project;
}

describe('a background embedding refresh after the build was replaced', () => {
    let setup;
    let daemon;

    afterAll(async () => {
        await daemon?.stop();
        if (setup) removeHome(setup.home);
    });

    test('gets no model worker, which the daemon logs before it exits', async () => {
        setup = watchedHome(STUBBED_MODEL);
        const project = registeredProject(setup.home);
        daemon = await startDaemon(setup.home, { env: setup.env });
        const { client } = await openSession(daemon, { hello: { cwd: project } });
        const tool = (id, name, args) => rpc(client, { id, method: 'tools/call', params: { name, arguments: args } }, 60000);
        await tool(1, 'aidex_init', { path: project, embeddings: true });

        setup.replace();
        writeFileSync(join(project, 'src', 'a.ts'), 'export function renamedFn(): number { return 2; }\n');
        await tool(2, 'aidex_update', { path: project, file: 'src/a.ts' });

        await until(() => /no jina-code model worker is created/.test(daemon.stderr()), 20000, 'the refusal to be logged');
        expect(await exitWithin(daemon, 15000)).toBe(0);
    }, 120000);
});

const HELD_MODEL = `
const stub = ${JSON.stringify(`
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export const env = {};
export async function pipeline(task, id) {
    const dim = id.includes('bge-small') ? 384 : 768;
    return async (texts) => {
        writeFileSync(join(process.env.HOME, 'embedding'), '');
        while (!existsSync(join(process.env.HOME, 'release'))) await new Promise((resolve) => setTimeout(resolve, 100));
        return { data: new Float32Array(texts.length * dim).fill(0.5), dims: [texts.length, dim] };
    };
}
`)};
export async function resolve(specifier, context, next) {
    if (specifier === '@xenova/transformers') return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true };
    return next(specifier, context);
}
`;

describe('a build replaced while an init runs', () => {
    let setup;
    let daemon;

    afterAll(async () => {
        await daemon?.stop();
        if (setup) removeHome(setup.home);
    });

    test('leaves a daemon whose status says it is stopping because of it', async () => {
        setup = watchedHome(HELD_MODEL);
        const project = registeredProject(setup.home);
        daemon = await startDaemon(setup.home, { env: setup.env });
        const { client } = await openSession(daemon, { hello: { cwd: project } });
        client.sendJson(TYPE.MCP, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'aidex_init', arguments: { path: project, embeddings: true } } });
        await until(() => existsSync(join(setup.home, 'embedding')), 40000, 'the init to reach the model');

        setup.replace();
        expect(await hello(daemon)).toBe('shutting_down');
        await until(() => readState(daemon.statePath) === null, 5000, 'the state file to go');
        const answer = spawnSync(NODE_BIN, [join(BUILD_DIR, 'index.js'), 'daemon', 'status'], { encoding: 'utf-8', timeout: 40000, env: { ...process.env, HOME: setup.home, USERPROFILE: setup.home } });
        writeFileSync(join(setup.home, 'release'), '');

        expect(answer.stderr).toBe('');
        expect(JSON.parse(answer.stdout).draining).toEqual([expect.objectContaining({ state: 'stopping', cause: 'build_replaced' })]);
        expect(await exitWithin(daemon, 20000)).toBe(0);
    }, 120000);
});

describe('daemon restart', () => {
    test('stops the daemon, as stop does', async () => {
        const home = makeHome();
        const daemon = await startDaemon(home);
        try {
            const r = spawnSync(NODE_BIN, [join(BUILD_DIR, 'index.js'), 'daemon', 'restart'], { encoding: 'utf-8', timeout: 40000, env: { ...process.env, HOME: home, USERPROFILE: home } });
            expect({ status: r.status, err: r.stderr }).toEqual({ status: 0, err: '' });
            expect(await exitWithin(daemon, 15000)).toBe(0);
        } finally {
            await daemon.stop();
            removeHome(home);
        }
    }, 60000);

    test('takes --force, which terminates a stopping daemon that does not answer', () => {
        const r = runProbe(`
            import { spawn, spawnSync } from 'node:child_process';
            import { mkdirSync, writeFileSync } from 'node:fs';
            import { join } from 'node:path';
            import { fileURLToPath } from 'node:url';
            const base = process.env.AIDEX_BUILD_URL;
            const state = await import(base + 'daemon/state-file.js');
            const buildDir = fileURLToPath(base).replace(/[\\\\/]$/, '');
            const root = state.canonicalCodeRoot(buildDir);
            mkdirSync(join(process.env.HOME, '.aidex'), { recursive: true });
            writeFileSync(join(process.env.HOME, '.aidex', 'daemon.key'), 'ab'.repeat(32), { mode: 0o600 });
            const mute = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
            const exited = new Promise((resolve) => mute.once('exit', () => resolve(true)));
            state.writeStateFile(state.drainingFilePath(root, mute.pid), { pid: mute.pid, started_at_ms: Date.now(), instance: 'i', port: 9, code_root: root, build_id: 'b', proto_min: 1, proto_max: 1 });
            const cli = spawnSync(process.execPath, [join(buildDir, 'index.js'), 'daemon', 'restart', '--force'], { encoding: 'utf-8', timeout: 40000 });
            const gone = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve(false), 3000))]);
            mute.kill();
            console.log('PROBE_RESULT ' + JSON.stringify({ status: cli.status, out: cli.stdout, gone, pid: mute.pid }));
            process.exit(0);
        `);
        expect(r.status).toBe(0);
        expect(r.out).toContain(`terminated the stopping daemon pid ${r.pid}`);
        expect(r.gone).toBe(true);
    }, 90000);
});

// A server in the probe process, whose look at the build the scenario controls.
const serverProbe = (scenario, options) => runProbe(`
    import fs from 'node:fs';
    import { join } from 'node:path';
    const harness = await import(${JSON.stringify(HARNESS)});
    const { startDaemonServer } = await import(process.env.AIDEX_BUILD_URL + 'daemon/server.js');
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const key = Buffer.alloc(32, 1);
    const looks = { count: 0, replaced: false, ms: 0 };
    const buildReplaced = async () => {
        looks.count += 1;
        if (looks.ms) await sleep(looks.ms);
        return looks.replaced;
    };
    async function serve(limits, extra = {}) {
        const path = join(process.env.PROBE_WORK, 's.json');
        const server = await startDaemonServer({
            key, codeRoot: 'root', buildId: 'b', statePath: path, startedAtMs: Date.now(),
            router: { stats: () => ({}) }, limits, buildReplaced, ...extra,
        });
        const state = JSON.parse(fs.readFileSync(path, 'utf-8'));
        const greet = async () => {
            const client = await harness.FrameClient.connect(state.port);
            await harness.authenticate(client, key);
            client.sendJson(harness.TYPE.HELLO, harness.helloBody(state));
            return client;
        };
        const answer = async (client) => {
            const reply = await client.next();
            if (!reply) return 'closed';
            return reply.type === harness.TYPE.WELCOME ? 'welcome' : JSON.parse(reply.payload).code;
        };
        const usurp = () => fs.writeFileSync(path, JSON.stringify({ ...state, pid: state.pid + 1, instance: 'successor' }));
        return { server, greet, answer, usurp };
    }
    ${scenario}
`, options);

describe('the server and its look at the build', () => {
    test('looks again after each interval, until the build is found replaced', () => {
        const r = serverProbe(`
            await serve({ buildCheckMs: 30 });
            await sleep(300);
            const before = looks.count;
            looks.replaced = true;
            await sleep(150);
            const found = looks.count;
            await sleep(200);
            console.log('PROBE_RESULT ' + JSON.stringify({ before, further: looks.count - found }));
            process.exit(0);
        `);
        expect(r.before).toBeGreaterThanOrEqual(3);
        expect(r.further).toBe(0);
    }, 60000);

    test('does not look again once drained, not even after a look under way', () => {
        const r = serverProbe(`
            looks.ms = 100;
            const s = await serve({ buildCheckMs: 20 });
            while (looks.count === 0) await sleep(5);
            await s.server.close();
            const atClose = looks.count;
            await sleep(300);
            console.log('PROBE_RESULT ' + JSON.stringify({ atClose, further: looks.count - atClose }));
            process.exit(0);
        `);
        expect(r).toEqual({ atClose: 1, further: 0 });
    }, 60000);

    test('leaves no look pending once closed', () => {
        // The probe does not exit by itself while a timer is still to fire.
        const r = serverProbe(`
            const s = await serve({ buildCheckMs: 120000, ownerFirstCheckMs: 120000, idleMs: 0 });
            await s.server.close();
            console.log('PROBE_RESULT {"closed":true}');
        `, { timeoutMs: 30000 });
        expect(r).toEqual({ closed: true });
    }, 60000);

    test('serves the frames sent behind a HELLO once it has welcomed it', () => {
        const r = serverProbe(`
            looks.ms = 150;
            const s = await serve({});
            const client = await s.greet();
            client.sendJson(harness.TYPE.MCP, { jsonrpc: '2.0', ...harness.INITIALIZE(7) });
            const first = await s.answer(client);
            const second = await client.next();
            console.log('PROBE_RESULT ' + JSON.stringify({ first, id: second && JSON.parse(second.payload).id }));
            process.exit(0);
        `);
        expect(r).toEqual({ first: 'welcome', id: 7 });
    }, 60000);

    test('opens no session for a connection that closed during the look', () => {
        const r = serverProbe(`
            looks.ms = 150;
            const s = await serve({});
            const client = await s.greet();
            await sleep(40);
            client.close();
            await sleep(300);
            console.log('PROBE_RESULT ' + JSON.stringify({ looked: looks.count, sessions: s.server.sessionCount() }));
            process.exit(0);
        `);
        expect(r).toEqual({ looked: 1, sessions: 0 });
    }, 60000);

    test('welcomes nobody once a drain began during the look, even one that keeps listening', () => {
        const r = serverProbe(`
            looks.ms = 200;
            const s = await serve({}, { finishing: () => [{ tool: 'aidex_init', path: null, started_at_ms: 0 }] });
            const client = await s.greet();
            await sleep(60);
            const drained = s.server.drain();
            const reply = await s.answer(client);
            const sessions = s.server.sessionCount();
            await drained;
            console.log('PROBE_RESULT ' + JSON.stringify({ reply, sessions }));
            process.exit(0);
        `);
        expect(r).toEqual({ reply: 'shutting_down', sessions: 0 });
    }, 60000);

    test('welcomes nobody once the daemon gave up its place during the look', () => {
        const r = serverProbe(`
            looks.ms = 600;
            const s = await serve({ ownerFirstCheckMs: 250 });
            s.usurp();
            const client = await s.greet();
            const reply = await s.answer(client);
            console.log('PROBE_RESULT ' + JSON.stringify({ reply, looked: looks.count }));
            process.exit(0);
        `);
        expect(r).toEqual({ reply: 'shutting_down', looked: 1 });
    }, 60000);

    test('holds the session limit between two connections looked at together', () => {
        const r = serverProbe(`
            looks.ms = 150;
            const s = await serve({ sessions: 1 });
            const clients = await Promise.all([s.greet(), s.greet()]);
            const replies = await Promise.all(clients.map((c) => s.answer(c)));
            console.log('PROBE_RESULT ' + JSON.stringify({ replies: replies.sort(), sessions: s.server.sessionCount() }));
            process.exit(0);
        `);
        expect(r).toEqual({ replies: ['session_limit', 'welcome'], sessions: 1 });
    }, 60000);

    test('lets an idle departure wait for a connection it is looking at', () => {
        const r = serverProbe(`
            looks.ms = 600;
            const s = await serve({ idleMs: 250, idlePollMs: 20 });
            const client = await s.greet();
            const reply = await s.answer(client);
            console.log('PROBE_RESULT ' + JSON.stringify({ reply }));
            process.exit(0);
        `);
        expect(r).toEqual({ reply: 'welcome' });
    }, 60000);
});

/** A look whose answer the test decides, at once or when it releases it. */
function look() {
    const state = { replaced: false, held: false, waiting: [] };
    state.fn = () => (state.held
        ? new Promise((resolve) => state.waiting.push(resolve))
        : Promise.resolve(state.replaced));
    state.release = () => {
        state.held = false;
        for (const resolve of state.waiting.splice(0)) resolve(false);
    };
    return state;
}

const call = (name, args = {}) => ({ lane: 'read', name: `aidex_${name}`, args, options: {}, busyMs: null });
const settle = (promise) => promise.then(() => 'served', (err) => err.message);

const open = [];
afterEach(async () => {
    await Promise.all(open.splice(0).map((closable) => closable.close()));
});
const kept = (closable) => {
    open.push(closable);
    return closable;
};

describe('the tool pool once the build was replaced', () => {
    const pool = async (build, options = {}) => {
        const made = kept(new Pool({ workerUrl: FAKE_WORKER, log: () => {}, closeWaitMs: 500, spawnWaitMs: 20, buildReplaced: build.fn, ...options }));
        await made.start();
        return made;
    };

    test('adds no worker, and its queued calls go to those it has', async () => {
        const build = look();
        const made = await pool(build, { max: 3 });
        build.replaced = true;
        const calls = [call('sleep', { ms: 200 }), call('sleep', { ms: 200 }), call('echo')];
        expect(await Promise.all(calls.map((c) => settle(made.run(c))))).toEqual(['served', 'served', 'served']);
        expect(made.stats()).toMatchObject({ created: 2, starting: 0 });
    });

    test('refuses a queued call that no worker is left to take', async () => {
        const build = look();
        const made = await pool(build);
        build.replaced = true;
        await Promise.all([made.run(call('crash')), made.run(call('crash'))]);
        expect(await settle(made.run(call('echo')))).toBe('the daemon build was replaced: no new worker is created');
        expect(made.stats()).toMatchObject({ created: 2, starting: 0, queued: 0 });
    });

    test('creates no worker when it is closed during the look', async () => {
        const build = look();
        const made = await pool(build);
        build.held = true;
        await made.run(call('crash'));
        await until(() => build.waiting.length > 0, 2000, 'the look before the replacement');
        await made.close();
        build.release();
        await sleep(50);
        expect(made.stats()).toMatchObject({ created: 2, starting: 0 });
    });
});

describe.each([
    ['the worker of a long call', EphemeralExecutor],
    ['a shared worker', SharedWorkerExecutor],
])('%s once the build was replaced', (_, Executor) => {
    const executor = (build) => kept(new Executor({ workerUrl: FAKE_WORKER, closeWaitMs: 500, buildReplaced: build.fn }));

    test('is not created', async () => {
        const build = look();
        build.replaced = true;
        const made = executor(build);
        expect(await settle(made.run(call('echo')))).toBe('the daemon build was replaced: aidex_echo was not started');
        expect(made.created).toBe(0);
    });

    test('is not created when the executor is closed during the look', async () => {
        const build = look();
        build.held = true;
        const made = executor(build);
        const outcome = settle(made.run(call('echo')));
        await made.close();
        build.release();
        expect(await outcome).toBe('the daemon is shutting down');
        expect(made.created).toBe(0);
    });
});

describe('a shared worker already there when the build is replaced', () => {
    test('goes on serving', async () => {
        const build = look();
        const made = kept(new SharedWorkerExecutor({ workerUrl: FAKE_WORKER, closeWaitMs: 500, buildReplaced: build.fn }));
        await made.run(call('echo'));
        build.replaced = true;
        expect(await settle(made.run(call('echo')))).toBe('served');
        expect(made.created).toBe(1);
    });
});

const FAKE_MODEL_WORKER = new URL(`data:text/javascript,${encodeURIComponent(`
    import { parentPort } from 'node:worker_threads';
    parentPort.on('message', ({ id }) => parentPort.postMessage({ id, vectors: [new Float32Array([1])] }));
`)}`);

describe('the model workers once the build was replaced', () => {
    const jina = getModel('jina-code');
    const manager = (build) => kept(new ModelManager({ workerUrl: FAKE_MODEL_WORKER, buildReplaced: build.fn }));

    afterEach(() => jest.restoreAllMocks());

    test('are not created, and the refusal is logged', async () => {
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
        const build = look();
        build.replaced = true;
        const models = manager(build);
        const refusal = 'the daemon build was replaced: no jina-code model worker is created';
        expect(await settle(models.embed(jina, ['a']))).toBe(refusal);
        expect(models.stats().created).toBe(0);
        expect(logged.mock.calls).toEqual([[`aidex daemon: ${refusal}`]]);
    });

    test('already there go on serving', async () => {
        const build = look();
        const models = manager(build);
        await models.embed(jina, ['a']);
        build.replaced = true;
        expect(await settle(models.embed(jina, ['a']))).toBe('served');
        expect(models.stats().created).toBe(1);
    });

    test('are not created when the manager is closed during the look', async () => {
        const build = look();
        build.held = true;
        const models = manager(build);
        const outcome = settle(models.embed(jina, ['a']));
        await until(() => build.waiting.length > 0, 2000, 'the look before the creation');
        await models.close();
        build.release();
        expect(await outcome).toBe('the model workers are shut down');
        expect(models.stats().created).toBe(0);
    });
});
