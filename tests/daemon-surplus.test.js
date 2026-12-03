/**
 * A daemon whose state file names another one: it takes no new session, serves
 * the ones it has until they close, then exits, and leaves the file alone.
 */

import { spawn, spawnSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { BUILD_URL, runProbe } from './helpers/build-probe.js';
import {
    BUILD_DIR,
    FrameClient,
    INITIALIZE,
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
const HARNESS = pathToFileURL(join(HERE, 'helpers', 'daemon-harness.js')).href;
const { namesAnotherDaemon } = await import(new URL('daemon/state-file.js', BUILD_URL).href);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const onWindows = process.platform === 'win32' ? test : test.skip;

const until = async (probe, ms, what) => {
    const end = Date.now() + ms;
    for (;;) {
        const value = await probe();
        if (value) return value;
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(200);
    }
};

const refusal = async (daemon) => {
    const client = await FrameClient.connect(daemon.state.port);
    try {
        await authenticate(client, daemon.key, { expectInstance: daemon.state.instance });
        client.sendJson(TYPE.HELLO, helloBody(daemon.state));
        const reply = await client.next();
        return reply.type === TYPE.ERROR && JSON.parse(reply.payload.toString('utf-8')).code === 'shutting_down';
    } finally {
        client.close();
    }
};

const cli = (home, ...args) => {
    const r = spawnSync(NODE_BIN, [join(BUILD_DIR, 'index.js'), 'daemon', ...args], { encoding: 'utf-8', timeout: 60000, env: { ...process.env, HOME: home, USERPROFILE: home } });
    return { status: r.status, out: r.stdout, err: r.stderr };
};

const records = (home) => readdirSync(join(home, '.aidex', 'daemon')).filter((f) => f.startsWith(`${root8()}.draining.`) && f.endsWith('.json'));
const exitWithin = (daemon, ms) => Promise.race([daemon.exited, sleep(ms).then(() => 'still running')]);

/** Makes `daemon` surplus by naming, in its state file, a successor that nothing listens for. */
async function usurp(daemon) {
    writeFileSync(daemon.statePath, JSON.stringify({ ...daemon.state, port: 9, instance: 'successor' }));
    await until(() => refusal(daemon), 45000, 'the daemon to refuse sessions');
}

/** Starts a second daemon on the home of `first`, and waits for it to take the state file. */
async function succeed(first) {
    // Resolves on the file the first daemon already published.
    const second = await startDaemon(first.home);
    second.state = await until(() => {
        const state = readState(second.statePath);
        return state?.pid === second.child.pid && state;
    }, 20000, 'the successor to publish');
    return second;
}

const serverProbe = (scenario) => runProbe(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';
    import { join } from 'node:path';
    const harness = await import(${JSON.stringify(HARNESS)});
    const { startDaemonServer, DEFAULT_LIMITS } = await import(process.env.AIDEX_BUILD_URL + 'daemon/server.js');
    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
    const key = Buffer.alloc(32, 1);
    async function serve(name, limits) {
        const path = join(process.env.PROBE_WORK, name + '.json');
        const record = join(process.env.PROBE_WORK, name + '.draining.json');
        const seen = { retired: 0 };
        const server = await startDaemonServer({
            key, codeRoot: 'root', buildId: 'b', statePath: path, drainingPath: record, startedAtMs: Date.now(),
            router: { stats: () => ({}) }, limits, onRetired: () => { seen.retired += 1; },
        });
        const state = JSON.parse(fs.readFileSync(path, 'utf-8'));
        const other = { ...state, pid: state.pid + 1, instance: 'successor' };
        const publish = (value) => fs.writeFileSync(path, typeof value === 'string' ? value : JSON.stringify(value));
        const hello = async () => {
            const client = await harness.FrameClient.connect(state.port);
            try {
                await harness.authenticate(client, key);
                client.sendJson(harness.TYPE.HELLO, harness.helloBody(state));
                const reply = await client.next();
                return reply.type === harness.TYPE.WELCOME ? 'welcome' : JSON.parse(reply.payload).code;
            } finally {
                client.close();
            }
        };
        return { server, path, record, seen, state, other, publish, hello, daemon: { key, state } };
    }
    ${scenario}
    process.exit(0);
`);

describe('what makes a daemon surplus', () => {
    test('a state file that names nobody never does, and the file goes on being read', () => {
        const r = serverProbe(`
            const s = await serve('a', { ownerFirstCheckMs: 30, ownerCheckMs: 30 });
            const steps = {};
            const after = async (label) => { await sleep(250); steps[label] = [s.seen.retired, await s.hello()]; };
            fs.unlinkSync(s.path);
            await after('absent');
            s.publish('not json');
            await after('notJson');
            s.publish('null');
            await after('nullBody');
            s.publish({ instance: 'successor' });
            await after('noPid');
            s.publish({ pid: s.other.pid });
            await after('noInstance');
            s.publish(s.state);
            await after('itself');
            s.publish({ ...s.state, instance: 'successor' });
            await after('samePidOtherInstance');
            const p = await serve('b', { ownerFirstCheckMs: 30, ownerCheckMs: 30 });
            p.publish({ ...p.state, pid: p.other.pid });
            await sleep(250);
            steps.otherPidSameInstance = [p.seen.retired, await p.hello()];
            console.log('PROBE_RESULT ' + JSON.stringify(steps));
        `);
        const serving = [0, 'welcome'];
        const retired = [1, 'shutting_down'];
        expect(r).toEqual({
            absent: serving,
            notJson: serving,
            nullBody: serving,
            noPid: serving,
            noInstance: serving,
            itself: serving,
            samePidOtherInstance: retired,
            otherPidSameInstance: retired,
        });
    }, 60000);

    test('a pid that cannot be a process id names nobody', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'aidex-surplus-pid-'));
        const path = join(dir, 's.json');
        try {
            const named = {};
            for (const pid of [1.5, -1, 0, 'NaN', 4242]) {
                writeFileSync(path, JSON.stringify({ pid, instance: 'successor' }));
                named[pid] = await namesAnotherDaemon(path, { pid: 1, instance: 'mine' });
            }
            expect(named).toEqual({ '1.5': false, '-1': false, 0: false, NaN: false, 4242: true });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test('a file that cannot be read does not, and reading it never blocks the thread', () => {
        const r = serverProbe(`
            const real = { sync: fs.readFileSync, async: fs.promises.readFile };
            const s = await serve('a', { ownerFirstCheckMs: 50, ownerCheckMs: 50 });
            let held = true;
            let reads = 0;
            const refusal = () => Object.assign(new Error('held'), { code: 'EPERM' });
            s.publish(s.other);
            fs.readFileSync = (path, ...rest) => { if (held && path === s.path) throw refusal(); return real.sync(path, ...rest); };
            fs.promises.readFile = async (path, ...rest) => {
                if (held && path === s.path) { reads += 1; throw refusal(); }
                return real.async(path, ...rest);
            };
            syncBuiltinESMExports();
            let last = Date.now();
            let worstGap = 0;
            const beat = setInterval(() => { worstGap = Math.max(worstGap, Date.now() - last); last = Date.now(); }, 10);
            await sleep(1500);
            clearInterval(beat);
            const during = [s.seen.retired, await s.hello()];
            held = false;
            await sleep(400);
            console.log('PROBE_RESULT ' + JSON.stringify({ reads, worstGap, during, released: [s.seen.retired, await s.hello()] }));
        `);
        expect(r.during).toEqual([0, 'welcome']);
        expect(r.reads).toBeGreaterThanOrEqual(3);
        expect(r.worstGap).toBeLessThan(600);
        expect(r.released).toEqual([1, 'shutting_down']);
    }, 60000);

    onWindows('a file another process holds without sharing reads as naming nobody until it is let go', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'aidex-surplus-held-'));
        const path = join(dir, 's.json');
        const script = join(dir, 'hold.ps1');
        writeFileSync(path, JSON.stringify({ pid: 4242, instance: 'successor' }));
        writeFileSync(script, `param([string]$Path)
$stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::None)
try { [Console]::Out.WriteLine('held'); [Console]::Out.Flush(); Start-Sleep -Seconds 60 } finally { $stream.Dispose() }
`);
        const holder = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, path]);
        const gone = new Promise((resolve) => holder.once('close', resolve));
        try {
            await new Promise((resolve, reject) => {
                holder.stdout.on('data', (d) => { if (String(d).includes('held')) resolve(); });
                gone.then(() => reject(new Error('the holder exited before holding')));
            });
            const own = { pid: 1, instance: 'mine' };
            expect(await namesAnotherDaemon(path, own)).toBe(false);
            holder.kill();
            await gone;
            expect(await namesAnotherDaemon(path, own)).toBe(true);
        } finally {
            holder.kill();
            await gone;
            rmSync(dir, { recursive: true, force: true });
        }
    }, 30000);

    test('the file is first read after one delay, then at another', () => {
        const r = serverProbe(`
            const late = await serve('a', { ownerFirstCheckMs: 800, ownerCheckMs: 60000 });
            late.publish(late.other);
            const early = await serve('b', { ownerFirstCheckMs: 20, ownerCheckMs: 60000 });
            await sleep(300);
            early.publish(early.other);
            const before = late.seen.retired;
            await sleep(1500);
            console.log('PROBE_RESULT ' + JSON.stringify({
                defaults: [DEFAULT_LIMITS.ownerFirstCheckMs, DEFAULT_LIMITS.ownerCheckMs],
                before, late: late.seen.retired, early: early.seen.retired,
            }));
        `);
        expect(r).toEqual({ defaults: [2000, 30000], before: 0, late: 1, early: 0 });
    }, 60000);
});

describe('a surplus daemon', () => {
    test('keeps its sessions past the drain bound and is done only when the last one closes', () => {
        const r = serverProbe(`
            const s = await serve('a', { ownerFirstCheckMs: 50, ownerCheckMs: 50, drainMs: 100 });
            const first = await harness.openSession(s.daemon);
            const second = await harness.openSession(s.daemon);
            s.publish(s.other);
            const published = fs.readFileSync(s.path, 'utf-8');
            await sleep(600);
            const surplus = {
                retired: s.seen.retired,
                newSession: await s.hello(),
                closed: [await first.client.closedWithin(0), await second.client.closedWithin(0)],
                served: (await harness.rpc(first.client, harness.INITIALIZE(1))).result.serverInfo.name,
                sessions: (await harness.control(s.daemon, 'status')).body.sessions,
            };
            first.client.send(harness.TYPE.BYE);
            await sleep(300);
            const afterOne = s.seen.retired;
            second.client.send(harness.TYPE.BYE);
            await sleep(300);
            const afterBoth = s.seen.retired;
            await s.server.close();
            const untouched = fs.readFileSync(s.path, 'utf-8') === published;
            console.log('PROBE_RESULT ' + JSON.stringify({ surplus, afterOne, afterBoth, untouched }));
        `);
        expect(r).toEqual({
            surplus: { retired: 0, newSession: 'shutting_down', closed: [false, false], served: expect.any(String), sessions: 2 },
            afterOne: 0,
            afterBoth: 1,
            untouched: true,
        });
    }, 60000);

    test('records itself as retired while it keeps sessions, until its drain closes the listener', () => {
        const r = serverProbe(`
            const s = await serve('a', { ownerFirstCheckMs: 300, ownerCheckMs: 50 });
            const session = await harness.openSession(s.daemon);
            const status = async () => (await harness.control(s.daemon, 'status')).body;
            const before = { retired: (await status()).retired ?? null, recorded: fs.existsSync(s.record) };
            s.publish(s.other);
            await sleep(600);
            const reply = await status();
            const surplus = {
                retired: reply.retired,
                stopping: reply.stopping ?? null,
                sessions: reply.sessions,
                recorded: fs.existsSync(s.record) && JSON.parse(fs.readFileSync(s.record, 'utf-8')).instance === s.state.instance,
            };
            await s.server.drain();
            console.log('PROBE_RESULT ' + JSON.stringify({ before, surplus, afterDrain: fs.existsSync(s.record) }));
        `);
        expect(r).toEqual({
            before: { retired: null, recorded: false },
            surplus: { retired: true, stopping: null, sessions: 1, recorded: true },
            afterDrain: false,
        });
    }, 60000);

    test('is not what a server becomes when its drain begins during a read', () => {
        const r = serverProbe(`
            const read = fs.promises.readFile;
            const s = await serve('a', { ownerFirstCheckMs: 20, ownerCheckMs: 60000 });
            s.publish(s.other);
            let reading = false;
            fs.promises.readFile = async (path, ...rest) => {
                if (path === s.path) { reading = true; await sleep(300); }
                return read(path, ...rest);
            };
            syncBuiltinESMExports();
            await sleep(100);
            const started = reading;
            await s.server.close();
            await sleep(500);
            console.log('PROBE_RESULT ' + JSON.stringify({ started, retired: s.seen.retired, recorded: fs.existsSync(s.record) }));
        `);
        expect(r).toEqual({ started: true, retired: 0, recorded: false });
    }, 60000);

    test('leaves no check pending once its server is closed', () => {
        // The probe does not exit by itself while a timer is still to fire.
        const r = runProbe(`
            import { join } from 'node:path';
            const { startDaemonServer } = await import(process.env.AIDEX_BUILD_URL + 'daemon/server.js');
            const server = await startDaemonServer({
                key: Buffer.alloc(32, 1), codeRoot: 'root', buildId: 'b', startedAtMs: Date.now(),
                statePath: join(process.env.PROBE_WORK, 's.json'), limits: { ownerFirstCheckMs: 120000 },
            });
            await server.close();
            console.log('PROBE_RESULT {"closed":true}');
        `, { timeoutMs: 30000 });
        expect(r).toEqual({ closed: true });
    }, 60000);

    test('is not what a closed server becomes when a successor publishes', () => {
        const r = serverProbe(`
            const s = await serve('a', { ownerFirstCheckMs: 50, ownerCheckMs: 50 });
            await s.server.close();
            s.publish(s.other);
            await sleep(400);
            console.log('PROBE_RESULT ' + JSON.stringify({ retired: s.seen.retired }));
        `);
        expect(r).toEqual({ retired: 0 });
    }, 60000);
});

describe('two daemons of the same build', () => {
    let home;
    let first;
    let second;
    const seen = {};

    beforeAll(async () => {
        home = makeHome();
        first = await startDaemon(home);
        const { client } = await openSession(first);
        second = await succeed(first);
        const published = readFileSync(second.statePath, 'utf-8');
        await until(() => refusal(first), 45000, 'the first daemon to refuse sessions');
        seen.served = (await rpc(client, INITIALIZE(1))).result?.serverInfo?.name;
        seen.aliveWithSession = first.child.exitCode === null;
        client.send(TYPE.BYE);
        seen.exit = await Promise.race([first.exited, sleep(15000).then(() => 'still running')]);
        seen.untouched = readFileSync(second.statePath, 'utf-8') === published;
        const next = await openSession(second);
        next.client.close();
        seen.successorAlive = second.child.exitCode === null;
    }, 120000);

    afterAll(async () => {
        await first?.stop();
        await second?.stop();
        if (home) removeHome(home);
    });

    test('the one the state file does not name serves its session, then exits once it closes', () => {
        expect(seen.served).toEqual(expect.any(String));
        expect(seen.aliveWithSession).toBe(true);
        expect(seen.exit).toBe(0);
    });

    test('the one it names keeps its file and keeps serving', () => {
        expect(seen.untouched).toBe(true);
        expect(seen.successorAlive).toBe(true);
    });
});

describe('daemon stop with a retired daemon next to the one at work', () => {
    let home;
    let first;
    let second;
    const seen = {};

    beforeAll(async () => {
        home = makeHome();
        first = await startDaemon(home);
        const { client } = await openSession(first);
        second = await succeed(first);
        await until(() => refusal(first), 45000, 'the first daemon to refuse sessions');
        seen.status = cli(home, 'status');
        seen.stop = cli(home, 'stop');
        seen.sessionClosed = await client.closedWithin(5000);
        seen.exits = [await exitWithin(first, 15000), await exitWithin(second, 15000)];
        seen.records = records(home);
    }, 150000);

    afterAll(async () => {
        await first?.stop();
        await second?.stop();
        if (home) removeHome(home);
    });

    test('status lists the retired one, with its session, under the one at work', () => {
        const reply = JSON.parse(seen.status.out);
        expect(reply.pid).toBe(second.child.pid);
        expect(reply.draining).toHaveLength(1);
        expect(reply.draining[0]).toMatchObject({ pid: first.child.pid, retired: true, sessions: 1 });
    });

    test('stop ends both and says so', () => {
        expect(seen.stop.status).toBe(0);
        expect(seen.stop.out).toContain(`the retired daemon pid ${first.child.pid} is stopping`);
        expect(seen.stop.out).toContain('the daemon is stopping');
        expect(seen.sessionClosed).toBe(true);
        expect(seen.exits).toEqual([0, 0]);
        expect(seen.records).toEqual([]);
    });
});

describe('daemon stop with a retired daemon and no other', () => {
    let home;
    let daemon;
    const seen = {};

    beforeAll(async () => {
        home = makeHome();
        daemon = await startDaemon(home);
        await openSession(daemon);
        await usurp(daemon);
        unlinkSync(daemon.statePath);
        seen.stop = cli(home, 'stop');
        seen.exit = await exitWithin(daemon, 15000);
    }, 120000);

    afterAll(async () => {
        await daemon?.stop();
        if (home) removeHome(home);
    });

    test('stops it rather than call it already stopping', () => {
        expect(seen.stop.status).toBe(0);
        expect(seen.stop.out).toContain(`the retired daemon pid ${daemon.child.pid} is stopping`);
        expect(seen.stop.out).not.toContain('already stopping');
        expect(seen.exit).toBe(0);
    });
});

describe('a retired daemon that stops answering', () => {
    let home;
    let daemon;
    const seen = {};

    beforeAll(async () => {
        home = makeHome();
        // Holds the daemon's main thread for good once the file appears.
        writeFileSync(join(home, 'freeze.mjs'), `
            import { existsSync } from 'node:fs';
            import { join } from 'node:path';
            import { isMainThread } from 'node:worker_threads';
            if (isMainThread && process.argv.includes('run')) {
                setInterval(() => {
                    if (existsSync(join(process.env.HOME, 'freeze'))) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
                }, 50).unref();
            }
        `);
        daemon = await startDaemon(home, { env: { NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${pathToFileURL(join(home, 'freeze.mjs')).href}`.trim() } });
        await openSession(daemon);
        await usurp(daemon);
        writeFileSync(join(home, 'freeze'), '');
        await sleep(300);
        seen.forced = cli(home, 'stop', '--force');
        seen.exit = await exitWithin(daemon, 5000);
        seen.records = records(home);
    }, 120000);

    afterAll(async () => {
        await daemon?.stop();
        if (home) removeHome(home);
    });

    test('is terminated by stop --force, which removes its record', () => {
        expect(seen.forced.out).toContain(`terminated the stopping daemon pid ${daemon.child.pid}`);
        expect(seen.exit).not.toBe('still running');
        expect(seen.records).toEqual([]);
    });
});

// Answers `status` as a retired daemon does, and drops the connection on `stop`.
const DROPS_STOP = `
import { readFileSync } from 'node:fs';
import { createServer } from 'node:net';
const { FrameClient, TYPE, hash, mac } = await import(${JSON.stringify(HARNESS)});
const key = Buffer.from(readFileSync(process.argv[2], 'utf-8').trim(), 'hex');
const server = createServer(async (socket) => {
    const relay = new FrameClient(socket);
    const challenge = Buffer.from(JSON.stringify({ proto_min: 1, proto_max: 1, daemon_nonce: 'n', instance: 'dropper' }));
    relay.send(TYPE.CHALLENGE, challenge);
    const auth = (await relay.next()).payload;
    const proof = mac(key, 'daemon', [JSON.parse(auth).relay_nonce, 'n', hash(challenge), hash(auth), '1']);
    relay.sendJson(TYPE.AUTH_OK, { proto: 1, mac: proof });
    const { op } = JSON.parse((await relay.next()).payload);
    if (op !== 'status') return socket.destroy();
    relay.sendJson(TYPE.CONTROL, { ok: true, pid: process.pid, instance: 'dropper', port: server.address().port, retired: true });
    socket.end();
});
server.listen({ host: '127.0.0.1', port: 0 }, () => console.log('PORT ' + server.address().port));
`;

describe('a retired daemon that does not take the stop', () => {
    let home;
    let daemon;
    let dropper;
    const seen = {};

    beforeAll(async () => {
        home = makeHome();
        daemon = await startDaemon(home);
        writeFileSync(join(home, 'dropper.mjs'), DROPS_STOP);
        dropper = spawn(NODE_BIN, [join(home, 'dropper.mjs'), join(home, '.aidex', 'daemon.key')], { stdio: ['ignore', 'pipe', 'inherit'] });
        const port = await new Promise((resolve) => dropper.stdout.on('data', (d) => {
            const m = /PORT (\d+)/.exec(String(d));
            if (m) resolve(Number(m[1]));
        }));
        const record = join(home, '.aidex', 'daemon', `${root8()}.draining.${dropper.pid}.json`);
        writeFileSync(record, JSON.stringify({ ...daemon.state, pid: dropper.pid, instance: 'dropper', port, started_at_ms: Date.now() }));
        seen.stop = cli(home, 'stop');
        seen.exit = await exitWithin(daemon, 15000);
        seen.again = cli(home, 'stop');
        seen.kept = existsSync(record);
    }, 120000);

    afterAll(async () => {
        dropper?.kill();
        await daemon?.stop();
        if (home) removeHome(home);
    });

    test('is reported, and the daemon at work is stopped all the same', () => {
        expect(seen.stop.status).toBe(0);
        expect(seen.stop.err).toContain(`cannot stop the retired daemon pid ${dropper.pid}`);
        expect(seen.stop.out).toContain('the daemon is stopping');
        expect(seen.stop.out).not.toContain(`pid ${dropper.pid} is stopping`);
        expect(seen.exit).toBe(0);
    });

    test('is not called already stopping when there is nothing else to stop', () => {
        expect(seen.again.status).toBe(1);
        expect(seen.again.err).toContain(`cannot stop the retired daemon pid ${dropper.pid}`);
        expect(seen.again.err).toContain('not running');
        expect(seen.again.out).not.toContain('already stopping');
        expect(seen.kept).toBe(true);
    });
});
