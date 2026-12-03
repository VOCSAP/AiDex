/**
 * What `daemon status` tells about the daemon itself: its state and why it left
 * the active one, the calls that outlasted their bound, and an LLM key taken
 * from its environment.
 */

import { spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import { mkdirSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { BUILD_URL, runProbe } from './helpers/build-probe.js';
import { control, makeHome, NODE_BIN, openSession, removeHome, rpc, startDaemon, TYPE } from './helpers/daemon-harness.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const HARNESS = pathToFileURL(join(HERE, 'helpers', 'daemon-harness.js')).href;
const FAKE = pathToFileURL(join(HERE, 'helpers', 'fake-pool-worker.js'));
const { EphemeralExecutor, SharedWorkerExecutor } = await import(new URL('daemon/pool.js', BUILD_URL).href);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const call = (name, args = {}, extra = {}) => ({ lane: 'search', name: `aidex_${name}`, args, options: {}, busyMs: null, ...extra });
const text = (execution) => execution.result.content[0].text;

const open = [];
afterEach(async () => {
    await Promise.all(open.splice(0).map((closable) => closable.close()));
});
const executorOf = (Executor, options = {}) => {
    const executor = new Executor({ workerUrl: FAKE, closeWaitMs: 200, ...options });
    open.push(executor);
    return executor;
};

describe('long calls past their bound', () => {
    test('are counted, and those answering in time or without a bound are not', async () => {
        const executor = executorOf(EphemeralExecutor);
        expect(executor.timeouts).toBe(0);
        await executor.run(call('echo', {}, { timeoutMs: 5000 }));
        await executor.run(call('sleep', { ms: 50 }));
        expect(executor.timeouts).toBe(0);
        await executor.run(call('hang', {}, { timeoutMs: 200 }));
        await executor.run(call('hang', {}, { timeoutMs: 200 }));
        expect(executor.timeouts).toBe(2);
    });
});

describe('shared worker calls past their bound', () => {
    test('are counted, and listed with their age until they answer', async () => {
        const executor = executorOf(SharedWorkerExecutor);
        const late = await executor.run(call('sleep', { ms: 1500 }, { timeoutMs: 200 }));
        expect(text(late)).toMatch(/did not answer within 200 ms/);
        expect(executor.timeouts).toBe(1);
        const listed = executor.overdue();
        expect(listed).toEqual([{ tool: 'aidex_sleep', timeout_ms: 200, elapsed_ms: expect.any(Number) }]);
        expect(listed[0].elapsed_ms).toBeGreaterThanOrEqual(190);
        await sleep(400);
        expect(executor.overdue()[0].elapsed_ms).toBeGreaterThanOrEqual(listed[0].elapsed_ms + 350);
        await sleep(1400);
        expect(executor.overdue()).toEqual([]);
        expect(executor.timeouts).toBe(1);
    });

    test('are not listed when they answer in time or have no bound', async () => {
        const executor = executorOf(SharedWorkerExecutor);
        await executor.run(call('echo', {}, { timeoutMs: 5000 }));
        const unbounded = executor.run(call('sleep', { ms: 300 }));
        await sleep(200);
        expect([executor.timeouts, executor.overdue()]).toEqual([0, []]);
        await unbounded;
    });

    test('are listed one by one, each until it answers, and all gone once their worker ends', async () => {
        const executor = executorOf(SharedWorkerExecutor);
        await Promise.all([
            executor.run(call('hang', {}, { timeoutMs: 200 })),
            executor.run(call('sleep', { ms: 1000 }, { timeoutMs: 300 })),
        ]);
        expect(executor.overdue().map((c) => c.timeout_ms)).toEqual([200, 300]);
        expect(executor.timeouts).toBe(2);
        await sleep(1200);
        expect(executor.overdue().map((c) => c.timeout_ms)).toEqual([200]);
        await executor.run(call('crash'));
        await sleep(50);
        expect(executor.overdue()).toEqual([]);
        expect(executor.timeouts).toBe(2);
    });

    test('have their age counted from when the worker got them, not from its start', async () => {
        const executor = executorOf(SharedWorkerExecutor, { workerData: { bootDelayMs: 1500 } });
        await executor.run(call('hang', {}, { timeoutMs: 100 }));
        expect(executor.overdue()[0].elapsed_ms).toBeLessThan(1200);
    });
});

const serverProbe = (scenario) => runProbe(`
    import fs from 'node:fs';
    import { join } from 'node:path';
    const harness = await import(${JSON.stringify(HARNESS)});
    const { startDaemonServer } = await import(process.env.AIDEX_BUILD_URL + 'daemon/server.js');
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const key = Buffer.alloc(32, 1);
    async function serve(name, limits = {}) {
        const path = join(process.env.PROBE_WORK, name + '.json');
        // A call the stop waits for keeps the draining server answering CONTROL.
        const finishing = [];
        const server = await startDaemonServer({
            key, codeRoot: 'root', buildId: 'b', statePath: path, startedAtMs: Date.now(),
            drainingPath: join(process.env.PROBE_WORK, name + '.draining.json'),
            router: { stats: () => ({}), busy: false },
            finishing: () => finishing,
            limits: { idleMs: 0, idlePollMs: 20, ownerFirstCheckMs: 60000, drainMs: 100, ...limits },
        });
        const state = JSON.parse(fs.readFileSync(path, 'utf-8'));
        const daemon = { key, state };
        const look = async () => {
            const { body } = await harness.control(daemon, 'status');
            return [body.state, 'cause' in body ? body.cause : 'none'];
        };
        const drain = async (cause) => {
            finishing.push({ tool: 'aidex_init', path: 'p', started_at_ms: Date.now() });
            await server.drain(cause);
            return look();
        };
        const takeOver = () => fs.writeFileSync(path, JSON.stringify({ ...state, pid: state.pid + 1, instance: 'other' }));
        return { daemon, look, drain, takeOver };
    }
    ${scenario}
    process.exit(0);
`);

describe('the state a server reports', () => {
    test('is active, with no cause, while it takes sessions, then stopping with the cause of the drain', () => {
        const r = serverProbe(`
            const seen = {};
            for (const cause of ['requested', 'signal', 'build_replaced']) {
                const s = await serve(cause);
                seen[cause] = [await s.look(), await s.drain(cause)];
            }
            console.log('PROBE_RESULT ' + JSON.stringify(seen));
        `);
        const active = ['active', 'none'];
        expect(r).toEqual({
            requested: [active, ['stopping', 'requested']],
            signal: [active, ['stopping', 'signal']],
            build_replaced: [active, ['stopping', 'build_replaced']],
        });
    }, 60000);

    test('is retired as surplus, and a drain keeps that cause unless it brings its own', () => {
        const r = serverProbe(`
            const seen = {};
            for (const [name, cause] of [['own', undefined], ['asked', 'requested']]) {
                const s = await serve(name, { ownerFirstCheckMs: 500 });
                await harness.openSession(s.daemon);
                s.takeOver();
                await sleep(900);
                seen[name] = [await s.look(), await s.drain(cause)];
            }
            console.log('PROBE_RESULT ' + JSON.stringify(seen));
        `);
        const retired = ['retired', 'surplus'];
        expect(r).toEqual({
            own: [retired, ['stopping', 'surplus']],
            asked: [retired, ['stopping', 'requested']],
        });
    }, 60000);

    test('is retired as idle from the start of its departure, whatever else it finds during it', () => {
        const r = serverProbe(`
            const s = await serve('a', { idleMs: 300, ownerFirstCheckMs: 900 });
            await harness.FrameClient.connect(s.daemon.state.port);
            await sleep(600);
            const leaving = await s.look();
            s.takeOver();
            await sleep(800);
            const alsoSurplus = await s.look();
            console.log('PROBE_RESULT ' + JSON.stringify({ leaving, alsoSurplus, draining: await s.drain() }));
        `);
        expect(r).toEqual({
            leaving: ['retired', 'idle'],
            alsoSurplus: ['retired', 'idle'],
            draining: ['stopping', 'idle'],
        });
    }, 60000);
});

const SEARCH_STUB = `
import { existsSync } from 'node:fs';
import { join } from 'node:path';
export function getEmbeddings() {
  return {
    async searchWithTelemetry({ query }) {
      while (!existsSync(join(process.env.STUB_DIR, 'release-search'))) await new Promise((resolve) => setTimeout(resolve, 50));
      return { hits: [], telemetry: { translateRan: false, expandRan: false, rerankRan: false, queriesUsed: [query] } };
    },
  };
}
`;

const VIEWER_STUB = `
import { existsSync } from 'node:fs';
import { join } from 'node:path';
export async function startViewer() {
  while (!existsSync(join(process.env.STUB_DIR, 'release-host'))) await new Promise((resolve) => setTimeout(resolve, 50));
  return 'viewer stub';
}
export function stopViewer() { return 'viewer stub stopped'; }
export async function closeViewer() { return 'viewer stub stopped'; }
export function broadcastFocusTab() {}
export function broadcastTaskUpdate() {}
export function broadcastLogEntry() {}
export function broadcastPanelUpdate() {}
export function broadcastPanelClear() {}
export function isViewerServingProject() { return false; }
export function isViewerRunning() { return false; }
`;

// Holds the long worker well past the shortened bound of its tool.
const WINDOWS_STUB = `
export function listWindows() {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5000);
  return { success: true, windows: [] };
}
export async function screenshot() { return { success: false }; }
`;

const HOOKS = `
const stubs = ${JSON.stringify({ search: SEARCH_STUB, viewer: VIEWER_STUB, windows: WINDOWS_STUB })};
const as = (source) => ({ url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true });
export async function resolve(specifier, context, next) {
  const parent = context.parentURL ?? '';
  if (specifier === '../embeddings/index.js' && /server\\/tools\\.js$/.test(parent)) return as(stubs.search);
  if (specifier === './screenshot/index.js' && /commands\\/index\\.js$/.test(parent)) return as(stubs.windows);
  const resolved = await next(specifier, context);
  if (/\\/viewer\\/server\\.js$/.test(resolved.url)) return as(stubs.viewer);
  return resolved;
}
export async function load(url, context, next) {
  const loaded = await next(url, context);
  if (!/\\/daemon\\/routes\\.js$/.test(url)) return loaded;
  return { ...loaded, source: String(loaded.source).replace(/(SEARCH|HOST|WINDOWS)_TIMEOUT_MS = [\\d_]+/g, '$1_TIMEOUT_MS = 500') };
}
`;

const KEY_VARIABLES = ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'OPENROUTER_API_KEY', 'HF_TOKEN', 'HUGGINGFACE_API_KEY'];
const NAMED_VARIABLE = 'AIDEX_TEST_NAMED_VARIABLE';
const NO_KEY = Object.fromEntries(KEY_VARIABLES.map((name) => [name, '']));

/** A home with one registered project, and the environment that loads `register` into the daemon. */
function homeWith(hooks, register = '') {
    const home = makeHome();
    writeFileSync(join(home, 'hooks.mjs'), hooks);
    writeFileSync(join(home, 'register.mjs'), `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(join(home, 'hooks.mjs')).href)});\n${register}`);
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
    if (made.status !== 0) throw new Error(`cannot register the project: ${made.stderr}`);
    const env = {
        STUB_DIR: home,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${pathToFileURL(join(home, 'register.mjs')).href}`.trim(),
    };
    return { home, project, env };
}

describe('the status of the daemon process', () => {
    // Random values, so that finding one in a reply can only mean it leaked.
    const values = { environment: randomUUID(), named: randomUUID(), written: randomUUID() };
    let home;
    let daemon;
    let project;

    beforeAll(async () => {
        const setup = homeWith(HOOKS);
        ({ home, project } = setup);
        daemon = await startDaemon(home, {
            env: { ...setup.env, ...NO_KEY, OPENAI_API_KEY: values.environment, [NAMED_VARIABLE]: values.named },
        });
    }, 60000);

    afterAll(async () => {
        await daemon?.stop();
        if (home) removeHome(home);
    });

    const status = async () => (await control(daemon, 'status')).body;
    const callTool = (client, id, name, args) =>
        rpc(client, { id, method: 'tools/call', params: { name, arguments: args } }, 60000);
    const settled = async (worker) => {
        const end = Date.now() + 10000;
        let body = await status();
        while (body[worker].overdue.length > 0 && Date.now() < end) {
            await sleep(50);
            body = await status();
        }
        return body;
    };
    const lanesOf = (body) => ({
        long: body.long_workers.timeouts,
        search: [body.search_worker.timeouts, body.search_worker.overdue],
        host: [body.host_worker.timeouts, body.host_worker.overdue],
    });
    const overdueOf = (tool) => [{ tool, timeout_ms: 500, elapsed_ms: expect.any(Number) }];

    test('says it is active, with no cause and no call past its bound', async () => {
        const body = await status();
        expect(body.state).toBe('active');
        expect(body).not.toHaveProperty('cause');
        expect(lanesOf(body)).toEqual({ long: 0, search: [0, []], host: [0, []] });
    }, 60000);

    test('counts the calls past their bound in the lane that ran them, and lists those still running', async () => {
        const { client } = await openSession(daemon, { hello: { cwd: project } });
        await callTool(client, 1, 'aidex_init', { path: project });

        const search = await callTool(client, 2, 'aidex_search', { query: 'x', path: project });
        expect(JSON.stringify(search)).toContain('did not answer within 500 ms');
        expect(lanesOf(await status())).toEqual({ long: 0, search: [1, overdueOf('aidex_search')], host: [0, []] });
        writeFileSync(join(home, 'release-search'), '');
        expect(lanesOf(await settled('search_worker'))).toEqual({ long: 0, search: [1, []], host: [0, []] });

        const viewer = await callTool(client, 3, 'aidex_viewer', { path: project });
        expect(JSON.stringify(viewer)).toContain('did not answer within 500 ms');
        expect(lanesOf(await status())).toEqual({ long: 0, search: [1, []], host: [1, overdueOf('aidex_viewer')] });
        writeFileSync(join(home, 'release-host'), '');
        expect(lanesOf(await settled('host_worker'))).toEqual({ long: 0, search: [1, []], host: [1, []] });

        const windows = await callTool(client, 4, 'aidex_windows', {});
        expect(JSON.stringify(windows)).toContain('did not answer within 500 ms');
        expect(lanesOf(await status())).toEqual({ long: 1, search: [1, []], host: [1, []] });
        client.close();
    }, 120000);

    test('names the environment variable the LLM key is read from, and never the key', async () => {
        const file = join(home, '.aidex', 'llm.json');
        const endpoint = 'https://api.openai.com/v1';
        const seen = [];
        const look = async (config) => {
            if (config) writeFileSync(file, JSON.stringify({ endpoint, ...config }));
            const body = await status();
            for (const value of Object.values(values)) expect(JSON.stringify(body)).not.toContain(value);
            seen.push([body.ok, body.llm_env]);
        };
        await look();
        await look({ enabled: true, api_key: values.written });
        await look({ enabled: true, api_key_env: NAMED_VARIABLE });
        await look({ enabled: false, api_key_env: NAMED_VARIABLE });
        await look({ enabled: true, api_key_env: 5 });
        expect(seen).toEqual([
            [true, { var: 'OPENAI_API_KEY', source: 'env' }],
            [true, null],
            [true, { var: NAMED_VARIABLE, source: 'config-file' }],
            [true, null],
            [true, null],
        ]);
    }, 60000);
});

const HELD = 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20000);';

// Each of these blocks its worker thread, so that the thread answers no ping.
const BLOCKING = {
    search: `export function getEmbeddings() { return { async searchWithTelemetry() { ${HELD} return { hits: [] }; } }; }`,
    viewer: VIEWER_STUB.replace(/export async function startViewer\(\) \{[\s\S]*?\n\}/, `export async function startViewer() { ${HELD} return 'viewer stub'; }`),
    summary: `export function summary() { ${HELD} return { success: false }; }\nexport function tree() {}\nexport function describe() {}`,
};

const BLOCKING_HOOKS = `
const stubs = ${JSON.stringify(BLOCKING)};
const as = (source) => ({ url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true });
export async function resolve(specifier, context, next) {
  const parent = context.parentURL ?? '';
  if (specifier === '../embeddings/index.js' && /server\\/tools\\.js$/.test(parent)) return as(stubs.search);
  if (specifier === './summary.js' && /commands\\/index\\.js$/.test(parent)) return as(stubs.summary);
  const resolved = await next(specifier, context);
  if (/\\/viewer\\/server\\.js$/.test(resolved.url)) return as(stubs.viewer);
  return resolved;
}
export async function load(url, context, next) {
  const loaded = await next(url, context);
  if (!/\\/daemon\\/routes\\.js$/.test(url)) return loaded;
  return { ...loaded, source: String(loaded.source).replace(/(SEARCH|HOST)_TIMEOUT_MS = [\\d_]+/g, '$1_TIMEOUT_MS = 500') };
}
`;

// The probe of a local Ollama, made as slow as a ping that is never answered.
const SLOW_PROBE = `
import { isMainThread } from 'node:worker_threads';
if (isMainThread) {
  const real = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    if (!String(url).includes(':11434/')) return real(url, init);
    await new Promise((resolve) => setTimeout(resolve, 2000));
    return { ok: false };
  };
}
`;

describe('daemon status while everything it asks is slow to answer', () => {
    let setup;
    let daemon;

    beforeAll(async () => {
        setup = homeWith(BLOCKING_HOOKS, SLOW_PROBE);
        // Switched on without a provider, so that the key lookup goes as far as the probe.
        writeFileSync(join(setup.home, '.aidex', 'llm.json'), JSON.stringify({ enabled: true }));
        daemon = await startDaemon(setup.home, { env: { ...setup.env, ...NO_KEY } });
    }, 60000);

    afterAll(async () => {
        await daemon?.stop();
        if (setup) removeHome(setup.home);
    });

    test('waits for them together, and lists the calls its held workers have not answered', async () => {
        const { project } = setup;
        const { client } = await openSession(daemon, { hello: { cwd: project } });
        const callTool = (id, name, args) => rpc(client, { id, method: 'tools/call', params: { name, arguments: args } }, 60000);
        await callTool(1, 'aidex_init', { path: project });
        client.sendJson(TYPE.MCP, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'aidex_summary', arguments: { path: project } } });
        await callTool(3, 'aidex_search', { query: 'x', path: project });
        await callTool(4, 'aidex_viewer', { path: project });

        const started = Date.now();
        const { body } = await control(daemon, 'status');
        const took = Date.now() - started;

        // Each of the four waits is about 2 s: any two of them in a row pass this bound.
        expect(took).toBeLessThan(3500);
        expect([body.pool.alive_threads, body.search_worker.thread, body.host_worker.thread, body.llm_env]).toEqual([null, null, null, null]);
        expect(body.search_worker.overdue.map((c) => c.tool)).toEqual(['aidex_search']);
        expect(body.host_worker.overdue.map((c) => c.tool)).toEqual(['aidex_viewer']);
        client.close();
    }, 90000);
});
