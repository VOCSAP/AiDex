/**
 * Stopping a daemon while an init runs: the init goes to its end, the daemon
 * takes no new work meanwhile, stays visible to `daemon status`, and leaves its
 * place to a successor.
 */

import { spawn, spawnSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'fs';
import { createRequire } from 'module';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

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
    root8,
    rpc,
    startDaemon,
} from './helpers/daemon-harness.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const { EphemeralExecutor } = await import(new URL('daemon/pool.js', BUILD_URL).href);
const { Router } = await import(new URL('daemon/router.js', BUILD_URL).href);
const FAKE = pathToFileURL(join(HERE, 'helpers', 'fake-pool-worker.js'));
const ENTRY = join(BUILD_DIR, 'index.js');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const call = (tool, args = {}, more = {}) => ({ lane: 'long', name: `aidex_${tool}`, args, options: {}, busyMs: null, ...more });
const text = (execution) => execution.result.content[0].text;
const body = (execution) => JSON.parse(text(execution));
const until = async (predicate, ms, what) => {
    const end = Date.now() + ms;
    for (;;) {
        const value = predicate();
        if (value) return value;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(50);
    }
};

describe('closing the long lane', () => {
    const executor = () => new EphemeralExecutor({ workerUrl: FAKE, closeWaitMs: 200 });
    const finishing = { finishOnStop: true };

    test('waits past its bound for a call a stop waits for, even one whose worker is still starting', async () => {
        const long = executor();
        const run = long.run(call('sleep', { ms: 900 }, finishing));
        const started = Date.now();
        await long.close();
        expect(Date.now() - started).toBeGreaterThanOrEqual(850);
        expect(body(await run).slept).toBe(900);
        expect(long.liveCount).toBe(0);
    });

    test('waits for the background work such a call left behind', async () => {
        const long = executor();
        await long.run(call('background', { ms: 700 }, finishing));
        const started = Date.now();
        await long.close();
        expect(Date.now() - started).toBeGreaterThanOrEqual(550);
    });

    test('ends the other calls at the bound while it keeps waiting', async () => {
        const long = executor();
        const kept = long.run(call('sleep', { ms: 1500 }, finishing));
        const cut = long.run(call('hang'));
        await sleep(100);
        const started = Date.now();
        const closing = long.close();
        expect(text(await cut)).toMatch(/exited/);
        expect(Date.now() - started).toBeLessThan(1000);
        expect(long.liveCount).toBe(1);
        await closing;
        expect(body(await kept).slept).toBe(1500);
    });

    test('does not hang on a call a stop waits for whose worker dies', async () => {
        const long = executor();
        const run = long.run(call('crash', {}, finishing));
        await long.close();
        expect(text(await run)).toMatch(/exited with code 7/);
    });

    test('names the calls a stop waits for, with their project and their start', async () => {
        const long = executor();
        const before = Date.now();
        const runs = [
            long.run(call('sleep', { ms: 400, path: 'C:/proj' }, finishing)),
            long.run(call('sleep', { ms: 400, path: 'C:/other' })),
        ];
        const listed = long.finishing();
        expect(listed).toEqual([{ tool: 'aidex_sleep', path: 'C:/proj', started_at_ms: expect.any(Number) }]);
        expect(listed[0].started_at_ms).toBeGreaterThanOrEqual(before);
        await Promise.all(runs);
        await long.close();
        expect(long.finishing()).toEqual([]);
    });
});

describe('calls arriving once a stop began', () => {
    const tools = ['init', 'global_init', 'scan'].map((name) => ({ name: `aidex_${name}`, inputSchema: { type: 'object', properties: {} } }));
    const recording = () => {
        const seen = [];
        const gates = [];
        return {
            seen,
            release: () => gates.shift()(),
            run: (routed) => {
                seen.push(routed);
                return new Promise((resolve) => gates.push(() => resolve({ result: { content: [] }, background: Promise.resolve() })));
            },
            close: async () => {},
        };
    };
    const context = { cwd: process.cwd() };

    test('init and global_init are marked as calls a stop waits for, other long calls are not', async () => {
        const executor = recording();
        const router = new Router(executor, { tools });
        const calls = [];
        for (const name of ['init', 'scan']) calls.push(router.call(`aidex_${name}`, { path: `/p/${name}` }, context));
        await sleep(20);
        executor.release();
        executor.release();
        await Promise.all(calls);
        const global = router.call('aidex_global_init', { path: '/p' }, context);
        await sleep(20);
        executor.release();
        await global;
        expect(Object.fromEntries(executor.seen.map((c) => [c.name, c.finishOnStop === true]))).toEqual({
            aidex_init: true, aidex_scan: false, aidex_global_init: true,
        });
    });

    test('an init still waiting for its lane never starts, nor does a new one; other calls do', async () => {
        const executor = recording();
        const router = new Router(executor, { tools });
        const first = router.call('aidex_init', { path: '/p' }, context);
        const queued = router.call('aidex_init', { path: '/p' }, context);
        const refused = expect(queued).rejects.toThrow(/stopping.*aidex_init was not started/);
        await sleep(20);
        router.beginStop();
        executor.release();
        await first;
        await refused;
        await expect(router.call('aidex_init', { path: '/q' }, context)).rejects.toThrow(/stopping/);
        const scan = router.call('aidex_scan', { path: '/p' }, context);
        await sleep(20);
        executor.release();
        await scan;
        expect(executor.seen.map((c) => c.name).sort()).toEqual(['aidex_init', 'aidex_scan']);
        expect(router.stats().long).toEqual({ running: 0, queued: 0 });
        expect(router.stats().projectsHeld).toBe(0);
    });
});

describe('the records of stopping daemons', () => {
    const probe = (scenario) => runProbe(`
        import { spawn, spawnSync } from 'node:child_process';
        import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        import { fileURLToPath } from 'node:url';
        const base = ${JSON.stringify(new URL('./', BUILD_URL).href)};
        const state = await import(base + 'daemon/state-file.js');
        const buildDir = fileURLToPath(base).replace(/[\\\\/]$/, '');
        const root = state.canonicalCodeRoot(buildDir);
        mkdirSync(join(process.env.HOME, '.aidex'), { recursive: true });
        writeFileSync(join(process.env.HOME, '.aidex', 'daemon.key'), 'ab'.repeat(32), { mode: 0o600 });
        const record = (pid, port, startedAtMs = Date.now()) => {
            const path = state.drainingFilePath(root, pid);
            state.writeStateFile(path, { pid, started_at_ms: startedAtMs, instance: 'i' + pid, port, code_root: root, build_id: 'b', proto_min: 1, proto_max: 1 });
            return path;
        };
        const cli = (...args) => {
            const r = spawnSync(process.execPath, [join(buildDir, 'index.js'), 'daemon', ...args], { encoding: 'utf-8', timeout: 40000 });
            return { status: r.status, out: r.stdout, err: r.stderr };
        };
        ${scenario}
        process.exit(0);
    `);

    test('the record of a daemon that is gone is removed, and status says nothing runs', () => {
        const r = probe(`
            const gone = spawn(process.execPath, ['-e', '']);
            await new Promise((resolve) => gone.once('exit', resolve));
            const path = record(gone.pid, 9);
            const listed = state.drainingFilePaths(root).length;
            const answer = cli('status');
            console.log('PROBE_RESULT ' + JSON.stringify({ listed, answer, left: existsSync(path) }));
        `);
        expect(r.listed).toBe(1);
        expect(r.answer.status).toBe(1);
        expect(r.answer.err).toContain('not running');
        expect(r.left).toBe(false);
    }, 60000);

    test('stop --force removes the record of a daemon that is gone, and terminates nothing', () => {
        const r = probe(`
            const gone = spawn(process.execPath, ['-e', '']);
            await new Promise((resolve) => gone.once('exit', resolve));
            const path = record(gone.pid, 9);
            const answer = cli('stop', '--force');
            console.log('PROBE_RESULT ' + JSON.stringify({ answer, left: existsSync(path) }));
        `);
        expect(r.answer).toEqual({ status: 1, out: '', err: 'no state file: the daemon is not running\n' });
        expect(r.left).toBe(false);
    }, 60000);

    // A process that accepts connections and never answers, recorded as a stopping
    // daemon that started `offsetMs` away from its real start.
    const mute = (offsetMs, commands) => probe(`
        writeFileSync(join(process.env.PROBE_WORK, 'mute.mjs'), [
            "import { createServer } from 'node:net';",
            "const server = createServer(() => {});",
            "server.listen({ host: '127.0.0.1', port: 0 }, () => console.log('PORT ' + server.address().port));",
        ].join('\\n'));
        const startedAt = Date.now() + ${offsetMs};
        const child = spawn(process.execPath, [join(process.env.PROBE_WORK, 'mute.mjs')], { stdio: ['ignore', 'pipe', 'ignore'] });
        const port = await new Promise((resolve) => child.stdout.on('data', (d) => {
            const m = /PORT (\\d+)/.exec(String(d));
            if (m) resolve(Number(m[1]));
        }));
        const exited = new Promise((resolve) => child.once('exit', () => resolve(false)));
        const path = record(child.pid, port, startedAt);
        const answers = ${JSON.stringify(commands)}.map((args) => cli(...args));
        const alive = await Promise.race([exited, new Promise((resolve) => setTimeout(() => resolve(true), 1500))]);
        child.kill();
        console.log('PROBE_RESULT ' + JSON.stringify({ pid: child.pid, answers, alive, left: existsSync(path) }));
    `);

    test('a stopping daemon that does not answer is listed by its pid, neither terminated nor forgotten', () => {
        const r = mute(0, [['status'], ['stop']]);
        const [status, stop] = r.answers;
        expect(status.status).toBe(0);
        expect(JSON.parse(status.out)).toEqual({ ok: true, running: false, draining: [{ pid: r.pid, answering: false, error: expect.any(String) }] });
        expect(stop.status).toBe(0);
        expect(stop.out).toContain(`already stopping`);
        expect(stop.out).toContain(`pid ${r.pid} does not answer`);
        expect(stop.out).toContain('daemon stop --force');
        expect(r.alive).toBe(true);
        expect(r.left).toBe(true);
    }, 90000);

    test('a record whose pid belongs to another process is removed, and that process left alone', () => {
        const r = mute(-60000, [['status']]);
        expect(r.answers[0].status).toBe(1);
        expect(r.answers[0].err).toContain('not running');
        expect(r.alive).toBe(true);
        expect(r.left).toBe(false);
    }, 90000);

    test('stop --force terminates a stopping daemon that does not answer, and forgets it', () => {
        const r = mute(0, [['stop', '--force']]);
        expect(r.answers[0].status).toBe(0);
        expect(r.answers[0].out).toContain(`terminated the stopping daemon pid ${r.pid}`);
        expect(r.alive).toBe(false);
        expect(r.left).toBe(false);
    }, 90000);

    test('stop --force leaves alone a process that did not write the record', () => {
        const r = mute(-60000, [['stop', '--force']]);
        expect(r.answers[0].status).toBe(1);
        expect(r.answers[0].out).not.toContain('terminated');
        expect(r.alive).toBe(true);
        expect(r.left).toBe(false);
    }, 90000);

    test('a process whose creation time cannot be read is left alone and kept listed, even by stop --force', () => {
        const hooks = `
            const stub = "export function spawnSync() { return { status: 1, stdout: '' }; }";
            export async function resolve(specifier, context, next) {
                if (specifier === 'child_process' && /daemon\\/control\\.js$/.test(context.parentURL ?? '')) {
                    return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true };
                }
                return next(specifier, context);
            }
        `;
        const r = runProbe(`
            import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
            import { join } from 'node:path';
            import { fileURLToPath } from 'node:url';
            const base = process.env.AIDEX_BUILD_URL;
            const state = await import(base + 'daemon/state-file.js');
            const { runControlCommand } = await import(base + 'daemon/control.js');
            mkdirSync(join(process.env.HOME, '.aidex'), { recursive: true });
            writeFileSync(join(process.env.HOME, '.aidex', 'daemon.key'), 'ab'.repeat(32), { mode: 0o600 });
            const root = state.canonicalCodeRoot(fileURLToPath(base).replace(/[\\\\/]$/, ''));
            const path = state.drainingFilePath(root, process.pid);
            state.writeStateFile(path, { pid: process.pid, started_at_ms: 1, instance: 'i', port: 9, code_root: root, build_id: 'b', proto_min: 1, proto_max: 1 });
            const printed = [];
            console.log = (line) => printed.push(line);
            console.error = (line) => printed.push(line);
            const forced = await runControlCommand('stop', true);
            const keptByForce = existsSync(path);
            const status = await runControlCommand('status');
            process.stdout.write('PROBE_RESULT ' + JSON.stringify({ forced, status, keptByForce, kept: existsSync(path), printed }) + '\\n');
            process.exit(0);
        `, { hooksSource: hooks });
        expect(r.forced).toBe(1);
        expect(r.printed.join('\n')).toContain('creation time is unreadable');
        expect(r.keptByForce).toBe(true);
        expect(r.status).toBe(0);
        expect(r.kept).toBe(true);
    }, 60000);

    test.each(['win32', 'linux'])('stop --force goes through every record when the creation time probe cannot be launched (%s)', (platform) => {
        const hooks = `
            const stub = "export function spawnSync() { return { error: new Error('ENOENT'), status: null }; }";
            export async function resolve(specifier, context, next) {
                if (specifier === 'child_process' && /daemon\\/control\\.js$/.test(context.parentURL ?? '')) {
                    return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true };
                }
                return next(specifier, context);
            }
        `;
        const r = runProbe(`
            import { mkdirSync, writeFileSync } from 'node:fs';
            import { join } from 'node:path';
            import { fileURLToPath } from 'node:url';
            const base = process.env.AIDEX_BUILD_URL;
            const state = await import(base + 'daemon/state-file.js');
            const { runControlCommand } = await import(base + 'daemon/control.js');
            Object.defineProperty(process, 'platform', { value: ${JSON.stringify(platform)} });
            mkdirSync(join(process.env.HOME, '.aidex'), { recursive: true });
            const root = state.canonicalCodeRoot(fileURLToPath(base).replace(/[\\\\/]$/, ''));
            const pids = [process.pid, process.ppid];
            for (const pid of pids) {
                state.writeStateFile(state.drainingFilePath(root, pid), { pid, started_at_ms: 1, instance: 'i' + pid, port: 9, code_root: root, build_id: 'b', proto_min: 1, proto_max: 1 });
            }
            const printed = [];
            console.error = (line) => printed.push(line);
            const status = await runControlCommand('stop', true);
            process.stdout.write('PROBE_RESULT ' + JSON.stringify({ status, pids, printed }) + '\\n');
            process.exit(0);
        `, { hooksSource: hooks });
        expect(r.status).toBe(1);
        for (const pid of r.pids) expect(r.printed).toContain(`pid ${pid} was left running: its creation time is unreadable`);
        expect(r.printed.at(-1)).toContain('not running');
    }, 60000);

    test('only the records of this code root are listed', () => {
        const r = probe(`
            record(1111, 9);
            record(2222, 9);
            const dir = state.stateDir();
            writeFileSync(join(dir, '00000000.draining.3333.json'), '{}');
            writeFileSync(state.drainingFilePath(root, 4444) + '.4444.tmp', '{}');
            writeFileSync(state.stateFilePath(root), '{}');
            const listed = state.drainingFilePaths(root).map((p) => p.split(/[\\\\/]/).pop().replace(/^[0-9a-f]{8}/, 'R')).sort();
            console.log('PROBE_RESULT ' + JSON.stringify({ listed }));
        `);
        expect(r.listed).toEqual(['R.draining.1111.json', 'R.draining.2222.json']);
    }, 60000);
});

// The embedding child of init waits for a release file, so an init lasts as long as a test wants.
const STUB = `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
export const env = {};
const log = (event) => appendFileSync(join(process.env.STOP_DIR, 'stub.log'), event + '\\n');
export async function pipeline(task, id) {
  const dim = id.includes('bge-small') ? 384 : 768;
  return async (texts) => {
    writeFileSync(join(process.env.STOP_DIR, 'embed.pid'), String(process.pid));
    log('embed');
    while (!existsSync(join(process.env.STOP_DIR, 'release'))) await new Promise((resolve) => setTimeout(resolve, 100));
    log('done');
    return { data: new Float32Array(texts.length * dim).fill(0.5), dims: [texts.length, dim] };
  };
}
`;

const HOOKS = `
const stub = ${JSON.stringify(STUB)};
export async function resolve(specifier, context, next) {
  if (specifier === '@xenova/transformers') return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true };
  return next(specifier, context);
}
`;

// A signal cannot be sent to a child on Windows: the daemon raises it on itself when a file appears.
const REGISTER = (hooksUrl) => `
import { existsSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { register } from 'node:module';
import { isMainThread } from 'node:worker_threads';
register(${JSON.stringify(hooksUrl)});
if (isMainThread && process.argv.includes('daemon') && process.argv.includes('run')) {
  setInterval(() => {
    const file = join(process.env.STOP_DIR, 'signal');
    if (existsSync(file)) { unlinkSync(file); process.emit('SIGINT'); }
  }, 50).unref();
}
`;

function stopHome() {
    const home = makeHome();
    writeFileSync(join(home, 'hooks.mjs'), HOOKS);
    writeFileSync(join(home, 'register.mjs'), REGISTER(pathToFileURL(join(home, 'hooks.mjs')).href));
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
        STOP_DIR: home,
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${pathToFileURL(join(home, 'register.mjs')).href}`.trim(),
    };
    return { home, project, env };
}

const stubLog = (home) => (existsSync(join(home, 'stub.log')) ? readFileSync(join(home, 'stub.log'), 'utf-8').split('\n').filter(Boolean) : []);
const records = (home) => readdirSync(join(home, '.aidex', 'daemon')).filter((f) => f.startsWith(`${root8()}.draining.`) && f.endsWith('.json'));
const cli = (home, ...args) => {
    const r = spawnSync(NODE_BIN, [ENTRY, 'daemon', ...args], { encoding: 'utf-8', timeout: 60000, env: { ...process.env, HOME: home, USERPROFILE: home } });
    return { status: r.status, out: r.stdout, err: r.stderr };
};
const json = (answer) => { try { return JSON.parse(answer.out); } catch { return { unparsed: answer.out + answer.err }; } };
const exitWithin = (daemon, ms) => Promise.race([daemon.exited, sleep(ms).then(() => 'still running')]);

async function startInit(home, env, project) {
    const daemon = await startDaemon(home, { env });
    const { client } = await openSession(daemon, { hello: { cwd: project } });
    client.sendJson(TYPE.MCP, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'aidex_init', arguments: { path: project, embeddings: true } } });
    await until(() => stubLog(home).includes('embed'), 40000, 'the init to reach the model');
    return { daemon, client };
}

describe('a daemon asked to stop during an init', () => {
    let setup;
    let daemon;
    let successor;
    const seen = {};

    beforeAll(async () => {
        setup = stopHome();
        const { home, project, env } = setup;
        const started = await startInit(home, env, project);
        daemon = started.daemon;
        const stoppedAt = Date.now();
        seen.stop = cli(home, 'stop');
        await until(() => readState(daemon.statePath) === null, 5000, 'the state file to go');
        const other = join(home, 'other');
        mkdirSync(other);
        writeFileSync(join(other, 'b.ts'), 'export const b = 1;\n');
        started.client.sendJson(TYPE.MCP, { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'aidex_init', arguments: { path: other } } });
        for (;;) {
            const frame = await started.client.next(8000);
            const reply = frame && frame.type === TYPE.MCP ? JSON.parse(frame.payload.toString('utf-8')) : null;
            if (!frame || reply?.id === 2) {
                seen.lateInit = { reply: JSON.stringify(reply), indexed: existsSync(join(other, '.aidex')) };
                break;
            }
        }
        seen.records = records(home);
        seen.during = cli(home, 'status');
        seen.secondStop = cli(home, 'stop');
        const record = readState(join(home, '.aidex', 'daemon', seen.records[0] ?? 'none'));
        try {
            const slow = await FrameClient.connect(record.port);
            await authenticate(slow, daemon.key, { expectInstance: record.instance });
            await sleep(300);
            slow.sendJson(TYPE.CONTROL, { op: 'status' });
            const reply = await slow.next(5000);
            seen.slowStatus = reply ? JSON.parse(reply.payload.toString('utf-8')).ok : 'closed';
            slow.close();
        } catch (err) {
            seen.slowStatus = String(err.message);
        }
        try {
            const late = await FrameClient.connect(record.port);
            await authenticate(late, daemon.key, { expectInstance: record.instance });
            late.sendJson(TYPE.HELLO, helloBody(record, { cwd: project }));
            const reply = await late.next(5000);
            seen.lateHello = reply ? { type: reply.type, code: JSON.parse(reply.payload.toString('utf-8')).code } : 'closed';
            late.close();
        } catch (err) {
            seen.lateHello = String(err.message);
        }
        // A state file naming a daemon that is gone: its failure is the answer of stop.
        writeFileSync(daemon.statePath, JSON.stringify({ ...daemon.state, port: 9, instance: 'gone' }));
        seen.stopOverStale = cli(home, 'stop');
        unlinkSync(daemon.statePath);
        try {
            successor = await startDaemon(home, { env });
            seen.both = cli(home, 'status');
            seen.stopSuccessor = cli(home, 'stop');
            seen.successorExit = await exitWithin(successor, 15000);
        } catch (err) {
            seen.successorExit = String(err.message);
        }
        seen.sessionClosed = await started.client.closedWithin(Math.max(1, stoppedAt + 16000 - Date.now()));
        // Past the two ten-second bounds of an ordinary shutdown.
        await sleep(Math.max(0, stoppedAt + 23000 - Date.now()));
        seen.aliveAfterBounds = daemon.child.exitCode === null;
        seen.late = cli(home, 'status');
        writeFileSync(join(home, 'release'), '');
        seen.exit = await exitWithin(daemon, 20000);
        seen.done = stubLog(home).includes('done');
        seen.recordsAfter = records(home);
        const Database = createRequire(join(HERE, '..', 'package.json'))('better-sqlite3');
        const db = new Database(join(home, '.aidex', 'global.db'), { readonly: true });
        try {
            seen.vectors = db.prepare('SELECT COUNT(*) AS n FROM embeddings').get().n;
        } catch (err) {
            seen.vectors = String(err.message);
        } finally {
            db.close();
        }
    }, 150000);

    afterAll(async () => {
        await successor?.stop();
        await daemon?.stop();
        if (setup) removeHome(setup.home);
    });

    test('closes its session at the end of the drain and lives on until the init is over', () => {
        expect(seen.stop.status).toBe(0);
        expect(seen.stop.out).not.toContain('--force');
        expect(seen.sessionClosed).toBe(true);
        expect(seen.aliveAfterBounds).toBe(true);
        expect(seen.exit).toBe(0);
    });

    test('lets the init finish, embedding included, then removes its record', () => {
        expect(seen.done).toBe(true);
        expect(seen.vectors).toBeGreaterThan(0);
        expect(seen.recordsAfter).toEqual([]);
    });

    test('leaves a record that daemon status follows, naming the init it finishes', () => {
        expect(seen.records).toEqual([`${root8()}.draining.${daemon.child.pid}.json`]);
        for (const answer of [seen.during, seen.late]) {
            expect(answer.status).toBe(0);
            const reply = json(answer);
            expect(reply.running).toBe(false);
            expect(reply.draining).toHaveLength(1);
            expect(reply.draining[0].pid).toBe(daemon.child.pid);
            expect(reply.draining[0]).toMatchObject({ state: 'stopping', cause: 'requested' });
            expect(reply.draining[0].stopping.finishing).toEqual([
                { tool: 'aidex_init', path: setup.project, started_at_ms: expect.any(Number), elapsed_ms: expect.any(Number) },
            ]);
        }
    });

    test('says it is already stopping when asked to stop again, and goes on', () => {
        expect(seen.secondStop.status).toBe(0);
        expect(seen.secondStop.out).toMatch(/already stopping.*aidex_init/);
    });

    test('lets a control connection that is slow to ask get its answer while sessions drain', () => {
        expect(seen.slowStatus).toBe(true);
    });

    test('refuses to start another init on a session it is still draining', () => {
        expect(seen.lateInit.reply).toMatch(/stopping.*aidex_init was not started/);
        expect(seen.lateInit.indexed).toBe(false);
    });

    test('reports the failure of a state file that names an unreachable daemon', () => {
        expect(seen.stopOverStale.status).toBe(1);
        expect(seen.stopOverStale.err).toMatch(/refuses connections/);
        expect(seen.stopOverStale.out).not.toMatch(/already stopping/);
    });

    test('refuses a new session as shutting down', () => {
        expect(seen.lateHello).toEqual({ type: TYPE.ERROR, code: 'shutting_down' });
    });

    test('leaves its place to a successor, which status shows next to it and stop ends alone', () => {
        const both = json(seen.both);
        expect(both.pid).toBe(successor.child.pid);
        expect(both.draining.map((d) => d.pid)).toEqual([daemon.child.pid]);
        expect(seen.stopSuccessor.status).toBe(0);
        expect(seen.successorExit).toBe(0);
    });
});

const processAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };

describe('a daemon draining behind an init that never ends', () => {
    let setup;
    let daemon;
    const seen = {};

    beforeAll(async () => {
        setup = stopHome();
        const { home, project, env } = setup;
        ({ daemon } = await startInit(home, env, project));
        const embedChild = Number(readFileSync(join(home, 'embed.pid'), 'utf-8'));
        cli(home, 'stop');
        await until(() => readState(daemon.statePath) === null, 5000, 'the state file to go');
        seen.plain = cli(home, 'stop');
        seen.aliveAfterPlain = daemon.child.exitCode === null;
        // A state file left by a daemon that is gone does not protect the stopping ones.
        writeFileSync(daemon.statePath, JSON.stringify({ ...daemon.state, port: 9, instance: 'gone' }));
        seen.forced = cli(home, 'stop', '--force');
        seen.exit = await exitWithin(daemon, 5000);
        seen.records = records(home);
        seen.port = await FrameClient.connect(daemon.state.port).then((c) => { c.close(); return 'open'; }, (err) => err.code ?? String(err));
        await sleep(500);
        seen.embedChildAlive = processAlive(embedChild);
    }, 120000);

    afterAll(async () => {
        // Releases the embedding child, should anything have left it running.
        if (setup) writeFileSync(join(setup.home, 'release'), '');
        await daemon?.stop();
        if (setup) removeHome(setup.home);
    });

    test('is not ended by a plain stop', () => {
        expect(seen.plain.status).toBe(0);
        expect(seen.plain.out).toContain(`pid ${daemon.child.pid}`);
        expect(seen.plain.out).toContain('daemon stop --force');
        expect(seen.aliveAfterPlain).toBe(true);
    });

    test('is terminated by stop --force, which removes its record and frees its port', () => {
        expect(seen.forced.status).toBe(0);
        expect(seen.forced.out).toContain(`terminated the stopping daemon pid ${daemon.child.pid}`);
        expect(seen.forced.out).toContain('refuses connections');
        expect(seen.exit).not.toBe('still running');
        expect(seen.records).toEqual([]);
        expect(seen.port).toBe('ECONNREFUSED');
        expect(seen.embedChildAlive).toBe(false);
    });
});

describe('stop --force with a daemon at work next to a stopping one that hangs', () => {
    let setup;
    let daemon;
    let hung;
    const seen = {};

    beforeAll(async () => {
        setup = stopHome();
        const { home, project, env } = setup;
        ({ daemon } = await startInit(home, env, project));
        writeFileSync(join(home, 'mute.mjs'), "import { createServer } from 'node:net';\nconst server = createServer(() => {});\nserver.listen({ host: '127.0.0.1', port: 0 }, () => console.log('PORT ' + server.address().port));\n");
        const startedAt = Date.now();
        hung = spawn(NODE_BIN, [join(home, 'mute.mjs')], { stdio: ['ignore', 'pipe', 'ignore'] });
        const port = await new Promise((resolve) => hung.stdout.on('data', (d) => {
            const m = /PORT (\d+)/.exec(String(d));
            if (m) resolve(Number(m[1]));
        }));
        const record = join(home, '.aidex', 'daemon', `${root8()}.draining.${hung.pid}.json`);
        writeFileSync(record, JSON.stringify({ ...daemon.state, pid: hung.pid, instance: 'hung', port, started_at_ms: startedAt }));
        const hungExit = new Promise((resolve) => hung.once('exit', () => resolve('exited')));
        seen.forced = cli(home, 'stop', '--force');
        seen.hung = await Promise.race([hungExit, sleep(3000).then(() => 'still running')]);
        seen.stateFile = existsSync(daemon.statePath);
        seen.afterForce = await exitWithin(daemon, 2000);
        seen.records = records(home);
        writeFileSync(join(home, 'release'), '');
        seen.exit = await exitWithin(daemon, 30000);
    }, 150000);

    afterAll(async () => {
        hung?.kill();
        if (setup) writeFileSync(join(setup.home, 'release'), '');
        await daemon?.stop();
        if (setup) removeHome(setup.home);
    });

    test('terminates the stopping one and stops the one at work, reporting both', () => {
        expect(seen.forced.status).toBe(0);
        expect(seen.forced.out).toContain(`terminated the stopping daemon pid ${hung.pid}`);
        expect(seen.forced.out).toContain('the daemon is stopping');
        expect(seen.hung).toBe('exited');
        expect(seen.stateFile).toBe(false);
    });

    test('says to force again should the daemon it has just stopped not exit', () => {
        expect(seen.forced.out).toContain('the daemon is stopping; if it does not exit, run `daemon stop --force` again once it is listed as stopping');
    });

    test('leaves the daemon it has just stopped to finish its init', () => {
        expect(seen.afterForce).toBe('still running');
        expect(seen.records).toEqual([`${root8()}.draining.${daemon.child.pid}.json`]);
        expect(seen.exit).toBe(0);
    });
});

describe('status of a daemon that is also found among the records', () => {
    test('lists it once, as running', async () => {
        const home = makeHome();
        const daemon = await startDaemon(home);
        try {
            writeFileSync(join(home, '.aidex', 'daemon', `${root8()}.draining.${daemon.child.pid}.json`), JSON.stringify(daemon.state));
            const reply = json(cli(home, 'status'));
            expect(reply.pid).toBe(daemon.child.pid);
            expect(reply.draining).toBeUndefined();
        } finally {
            await daemon.stop();
            removeHome(home);
        }
    }, 60000);
});

describe('draining a server that still has a call to finish', () => {
    test('records itself before it leaves its state file', () => {
        const real = new URL('daemon/state-file.js', BUILD_URL).href;
        const wrapper = `
            import * as real from '${real}';
            const note = (op, path) => (globalThis.__ops ??= []).push(op + ' ' + (path.endsWith('draining.json') ? 'record' : 'state'));
            export * from '${real}';
            export function writeStateFile(path, state) { note('write', path); return real.writeStateFile(path, state); }
            export function removeOwnStateFile(path, own) { note('remove', path); return real.removeOwnStateFile(path, own); }
        `;
        const hooks = `
            const wrapper = ${JSON.stringify(wrapper)};
            export async function resolve(specifier, context, next) {
                if (specifier === './state-file.js' && /daemon\\/server\\.js$/.test(context.parentURL ?? '')) {
                    return { url: 'data:text/javascript,' + encodeURIComponent(wrapper), shortCircuit: true };
                }
                return next(specifier, context);
            }
        `;
        const r = runProbe(`
            import { join } from 'node:path';
            const { startDaemonServer } = await import(process.env.AIDEX_BUILD_URL + 'daemon/server.js');
            const server = await startDaemonServer({
                key: Buffer.alloc(32, 1), codeRoot: 'root', buildId: 'b', startedAtMs: Date.now(),
                statePath: join(process.env.PROBE_WORK, 's.json'),
                drainingPath: join(process.env.PROBE_WORK, 'x.draining.json'),
                finishing: () => [{ tool: 'aidex_init', path: null, started_at_ms: Date.now() }],
            });
            await server.close();
            console.log('PROBE_RESULT ' + JSON.stringify(globalThis.__ops));
            process.exit(0);
        `, { hooksSource: hooks });
        expect(r).toEqual(['write state', 'write record', 'remove state', 'remove record']);
    }, 60000);
});

// An init in the session of a daemon whose state file then names a successor; resolves once it refuses sessions.
async function startSurplusInit({ home, project, env }) {
    const daemon = await startDaemon(home, { env });
    const { client } = await openSession(daemon, { hello: { cwd: project } });
    writeFileSync(daemon.statePath, JSON.stringify({ ...daemon.state, port: 9, instance: 'successor' }));
    client.sendJson(TYPE.MCP, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'aidex_init', arguments: { path: project, embeddings: true } } });
    await until(() => stubLog(home).includes('embed'), 40000, 'the init to reach the model');
    const end = Date.now() + 45000;
    for (;;) {
        const probe = await FrameClient.connect(daemon.state.port);
        await authenticate(probe, daemon.key, { expectInstance: daemon.state.instance });
        probe.sendJson(TYPE.HELLO, helloBody(daemon.state, { cwd: project }));
        const reply = await probe.next();
        probe.close();
        if (reply.type === TYPE.ERROR) return { daemon, client };
        if (Date.now() > end) throw new Error('the daemon never refused a session');
        await sleep(500);
    }
}

describe('daemon stop on a retired daemon whose session runs an init', () => {
    let setup;
    let daemon;
    const seen = {};

    beforeAll(async () => {
        setup = stopHome();
        const { home } = setup;
        ({ daemon } = await startSurplusInit(setup));
        unlinkSync(daemon.statePath);
        seen.first = cli(home, 'stop');
        seen.second = cli(home, 'stop');
        seen.alive = daemon.child.exitCode === null;
        writeFileSync(join(home, 'release'), '');
        seen.exit = await exitWithin(daemon, 30000);
        seen.done = stubLog(home).includes('done');
    }, 150000);

    afterAll(async () => {
        if (setup) writeFileSync(join(setup.home, 'release'), '');
        await daemon?.stop();
        if (setup) removeHome(setup.home);
    });

    test('asks it to stop, after which it is already stopping and is not asked again', () => {
        expect(seen.first.status).toBe(0);
        expect(seen.first.out).toContain(`the retired daemon pid ${daemon.child.pid} is stopping`);
        expect(seen.second.status).toBe(0);
        expect(seen.second.out).toMatch(/already stopping.*aidex_init/);
        expect(seen.second.out).not.toContain('the retired daemon');
    });

    test('leaves the init to finish', () => {
        expect(seen.alive).toBe(true);
        expect(seen.done).toBe(true);
        expect(seen.exit).toBe(0);
    });
});

describe('a surplus daemon whose last session closes during an init', () => {
    let setup;
    let daemon;
    const seen = {};

    beforeAll(async () => {
        setup = stopHome();
        const { home } = setup;
        const started = await startSurplusInit(setup);
        daemon = started.daemon;
        const { client } = started;
        client.send(TYPE.BYE);
        await until(() => records(home).length === 1, 10000, 'the record of the stopping daemon');
        await sleep(1000);
        seen.alive = daemon.child.exitCode === null;
        seen.status = cli(home, 'status');
        writeFileSync(join(home, 'release'), '');
        seen.exit = await exitWithin(daemon, 20000);
        seen.done = stubLog(home).includes('done');
        seen.records = records(home);
        seen.named = readState(daemon.statePath)?.instance;
    }, 150000);

    afterAll(async () => {
        if (setup) writeFileSync(join(setup.home, 'release'), '');
        await daemon?.stop();
        if (setup) removeHome(setup.home);
    });

    test('finishes the init like a stop would, listed as stopping meanwhile', () => {
        expect(seen.alive).toBe(true);
        expect(seen.status.status).toBe(0);
        expect(json(seen.status).draining[0].stopping.finishing[0].tool).toBe('aidex_init');
        expect(seen.done).toBe(true);
        expect(seen.exit).toBe(0);
        expect(seen.records).toEqual([]);
    });

    test('leaves the state file to the daemon it names', () => {
        expect(seen.named).toBe('successor');
    });
});

describe('a daemon whose idle delay passes during an init, its session closed', () => {
    let setup;
    let daemon;
    const seen = {};

    beforeAll(async () => {
        setup = stopHome();
        const { home, project, env } = setup;
        const started = await startInit(home, { ...env, AIDEX_DAEMON_IDLE_SEC: '2' }, project);
        daemon = started.daemon;
        started.client.send(TYPE.BYE);
        await sleep(5000);
        seen.alive = daemon.child.exitCode === null;
        seen.published = readState(daemon.statePath)?.pid;
        writeFileSync(join(home, 'release'), '');
        seen.exit = await exitWithin(daemon, 20000);
        seen.done = stubLog(home).includes('done');
    }, 150000);

    afterAll(async () => {
        if (setup) writeFileSync(join(setup.home, 'release'), '');
        await daemon?.stop();
        if (setup) removeHome(setup.home);
    });

    test('is not idle: it keeps its place until the init is over, then leaves', () => {
        expect(seen.alive).toBe(true);
        expect(seen.published).toBe(daemon.child.pid);
        expect(seen.done).toBe(true);
        expect(seen.exit).toBe(0);
    });
});

describe('a daemon whose idle delay passes during background work, its session closed', () => {
    let setup;
    let daemon;
    const seen = {};

    beforeAll(async () => {
        setup = stopHome();
        const { home, project, env } = setup;
        writeFileSync(join(home, 'release'), '');
        daemon = await startDaemon(home, { env: { ...env, AIDEX_DAEMON_IDLE_SEC: '2' } });
        const { client } = await openSession(daemon, { hello: { cwd: project } });
        const tool = (id, name, args) => rpc(client, { id, method: 'tools/call', params: { name, arguments: args } }, 60000);
        await tool(1, 'aidex_init', { path: project, embeddings: true });
        unlinkSync(join(home, 'release'));
        const before = stubLog(home).filter((event) => event === 'embed').length;
        writeFileSync(join(project, 'src', 'a.ts'), 'export function renamedFn(): number { return 2; }\n');
        await tool(2, 'aidex_update', { path: project, file: 'src/a.ts' });
        await until(() => stubLog(home).filter((event) => event === 'embed').length > before, 30000, 'the background embedding');
        client.send(TYPE.BYE);
        await sleep(5000);
        seen.alive = daemon.child.exitCode === null;
        seen.published = readState(daemon.statePath)?.pid;
        writeFileSync(join(home, 'release'), '');
        seen.exit = await exitWithin(daemon, 20000);
    }, 150000);

    afterAll(async () => {
        if (setup) writeFileSync(join(setup.home, 'release'), '');
        await daemon?.stop();
        if (setup) removeHome(setup.home);
    });

    test('is not idle: it keeps its place until that work is over, then leaves', () => {
        expect(seen.alive).toBe(true);
        expect(seen.published).toBe(daemon.child.pid);
        expect(seen.exit).toBe(0);
    });
});

describe('signals sent to a daemon during an init', () => {
    let setup;
    let daemon;
    const seen = {};

    beforeAll(async () => {
        setup = stopHome();
        const { home, project, env } = setup;
        ({ daemon } = await startInit(home, env, project));
        writeFileSync(join(home, 'signal'), '');
        seen.afterFirst = await exitWithin(daemon, 2000);
        seen.records = records(home).length;
        seen.cause = json(cli(home, 'status')).draining?.[0]?.cause;
        writeFileSync(join(home, 'signal'), '');
        seen.afterSecond = await exitWithin(daemon, 5000);
        // Ends the embedding child, should anything have left it running.
        writeFileSync(join(home, 'release'), '');
    }, 90000);

    afterAll(async () => {
        await daemon?.stop();
        if (setup) removeHome(setup.home);
    });

    test('the first one drains like a stop, the second one exits at once', () => {
        expect(seen).toEqual({ afterFirst: 'still running', records: 1, cause: 'signal', afterSecond: 1 });
    });
});
