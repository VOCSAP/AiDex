/**
 * Process-level behaviour of the daemon: what it publishes, who may remove it,
 * how it stops, and what it refuses to start on.
 */

import { spawn, spawnSync } from 'child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'fs';
import { connect } from 'net';
import { networkInterfaces, tmpdir } from 'os';
import { dirname, join } from 'path';
import { pathToFileURL } from 'url';

import { BUILD_URL, runProbe } from './helpers/build-probe.js';
import {
    BUILD_DIR,
    FrameClient,
    NODE_BIN,
    codeRoot,
    control,
    makeHome,
    openSession,
    readState,
    removeHome,
    root8,
    startDaemon,
    statePathOf,
    writeKey,
} from './helpers/daemon-harness.js';

const stateFile = await import(new URL('daemon/state-file.js', BUILD_URL).href);
const ENTRY = join(BUILD_DIR, 'index.js');

const cli = (home, args) => spawnSync(NODE_BIN, [ENTRY, ...args], {
    encoding: 'utf-8',
    timeout: 60000,
    env: { ...process.env, HOME: home, USERPROFILE: home },
});

describe('the published state file', () => {
    let home;
    let daemon;
    const before = Date.now();

    beforeAll(async () => {
        home = makeHome();
        daemon = await startDaemon(home);
    }, 30000);

    afterAll(async () => {
        await daemon.stop();
        removeHome(home);
    });

    test('it names this process, this build and the listening port', () => {
        const s = readState(daemon.statePath);
        expect(s.pid).toBe(daemon.child.pid);
        expect(s.code_root).toBe(codeRoot());
        expect(s.build_id).toBe(readFileSync(join(BUILD_DIR, '.build-id'), 'utf-8').trim());
        expect(s.proto_min).toBe(1);
        expect(s.proto_max).toBe(1);
        expect(Number.isInteger(s.port) && s.port > 0).toBe(true);
        expect(Number.isInteger(s.started_at_ms)).toBe(true);
        expect(s.started_at_ms).toBeGreaterThan(before - 5000);
        expect(s.started_at_ms).toBeLessThanOrEqual(Date.now());
    });

    test('its instance is 32 random bytes in base64url', () => {
        const s = readState(daemon.statePath);
        expect(Buffer.from(s.instance, 'base64url')).toHaveLength(32);
        expect(Buffer.from(s.instance, 'base64url').toString('base64url')).toBe(s.instance);
    });

    test('it sits at <root8>.json where root8 comes from the canonical build directory', () => {
        expect(daemon.statePath).toBe(join(home, '.aidex', 'daemon', `${root8()}.json`));
        expect(root8()).toMatch(/^[0-9a-f]{8}$/);
    });

    test('it is one line of JSON and leaves no temporary file behind', () => {
        const dir = dirname(daemon.statePath);
        expect(readFileSync(daemon.statePath, 'utf-8').trim().split('\n')).toHaveLength(1);
        expect(readdirSync(dir).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    });

    test('the daemon accepts connections on the loopback and on no other interface', async () => {
        const reach = (host) => new Promise((resolve) => {
            const socket = connect({ host, port: daemon.state.port });
            const timer = setTimeout(() => { socket.destroy(); resolve(false); }, 2000);
            socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(true); });
            socket.once('error', () => { clearTimeout(timer); resolve(false); });
        });
        const external = Object.values(networkInterfaces()).flat()
            .filter((i) => i && i.family === 'IPv4' && !i.internal)
            .map((i) => i.address);
        expect(await reach('127.0.0.1')).toBe(true);
        for (const address of external) expect(await reach(address)).toBe(false);
    }, 30000);
});

describe('who may remove a state file', () => {
    const own = { pid: 4242, instance: 'mine' };
    const write = (dir, content) => {
        const path = join(dir, 's.json');
        writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content));
        return path;
    };
    let dir;
    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), 'aidex-state-'));
    });
    afterEach(() => removeHome(dir));

    test('the daemon that wrote it removes it', () => {
        const path = write(dir, { ...own, port: 1 });
        expect(stateFile.removeOwnStateFile(path, own)).toBe(true);
        expect(existsSync(path)).toBe(false);
    });

    test('another pid does not', () => {
        const path = write(dir, { pid: 1, instance: 'mine', port: 1 });
        expect(stateFile.removeOwnStateFile(path, own)).toBe(false);
        expect(existsSync(path)).toBe(true);
    });

    test('another instance on the same pid does not', () => {
        const path = write(dir, { pid: 4242, instance: 'theirs', port: 1 });
        expect(stateFile.removeOwnStateFile(path, own)).toBe(false);
        expect(existsSync(path)).toBe(true);
    });

    test('a file that is not JSON is left alone', () => {
        const path = write(dir, 'not json');
        expect(stateFile.removeOwnStateFile(path, own)).toBe(false);
        expect(existsSync(path)).toBe(true);
    });

    test('a missing file is not an error', () => {
        expect(stateFile.removeOwnStateFile(join(dir, 'absent.json'), own)).toBe(false);
    });

    test('writing replaces an earlier file whole', () => {
        const path = join(dir, 'nested', 's.json');
        stateFile.writeStateFile(path, { pid: 1, started_at_ms: 2, instance: 'a', port: 3, code_root: 'r', build_id: 'b', proto_min: 1, proto_max: 1 });
        stateFile.writeStateFile(path, { pid: 9, started_at_ms: 2, instance: 'b', port: 3, code_root: 'r', build_id: 'b', proto_min: 1, proto_max: 1 });
        expect(stateFile.readStateFile(path).pid).toBe(9);
        expect(readdirSync(dirname(path)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
    });

    test('a stopping daemon leaves the file of another daemon alone', async () => {
        const home = makeHome();
        const daemon = await startDaemon(home);
        try {
            const foreign = { pid: 999999, started_at_ms: 1, instance: 'someone-else', port: 1, code_root: 'x', build_id: 'y', proto_min: 1, proto_max: 1 };
            writeFileSync(daemon.statePath, JSON.stringify(foreign));
            const reply = await control(daemon, 'stop');
            expect(reply.body).toMatchObject({ ok: true, stopping: true });
            expect(await daemon.exited).toBe(0);
            expect(readState(daemon.statePath)).toEqual(foreign);
        } finally {
            await daemon.stop();
            removeHome(home);
        }
    }, 40000);
});

describe('stopping', () => {
    let home;
    let daemon;

    beforeEach(async () => {
        home = makeHome();
        daemon = await startDaemon(home);
    }, 30000);

    afterEach(async () => {
        await daemon.stop();
        removeHome(home);
    });

    test('daemon stop removes the state file, closes idle sessions, refuses new ones and exits 0', async () => {
        const { client } = await openSession(daemon);
        const result = cli(home, ['daemon', 'stop']);
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('stopping');
        expect(await daemon.exited).toBe(0);
        expect(await client.closedWithin(5000)).toBe(true);
        expect(existsSync(daemon.statePath)).toBe(false);
        await expect(FrameClient.connect(daemon.state.port)).rejects.toThrow(/ECONNREFUSED/);
    }, 40000);

    test('a stop request waits for background work, after the state file is gone and the port closed', () => {
        const result = runProbe(`
            import { mkdirSync, existsSync } from 'node:fs';
            import { connect } from 'node:net';
            import { join } from 'node:path';
            const base = ${JSON.stringify(new URL('./', BUILD_URL).href)};
            const { startDaemonServer } = await import(base + 'daemon/server.js');
            const { trackBackground } = await import(base + 'commands/background-tasks.js');

            const statePath = join(process.env.PROBE_WORK, 'state', 's.json');
            mkdirSync(join(process.env.PROBE_WORK, 'state'));
            const server = await startDaemonServer({
                key: Buffer.alloc(32, 1), codeRoot: 'root', buildId: 'b', statePath, startedAtMs: Date.now(),
            });
            const published = existsSync(statePath);

            trackBackground(new Promise((resolve) => setTimeout(resolve, 1500)));
            const started = Date.now();
            let closedAfter = null;
            const closing = server.close().then(() => { closedAfter = Date.now() - started; });
            await new Promise((r) => setTimeout(r, 400));
            const midway = {
                stateFileGone: !existsSync(statePath),
                stillClosing: closedAfter === null,
                portRefuses: await new Promise((resolve) => {
                    const s = connect({ host: '127.0.0.1', port: server.port });
                    s.once('connect', () => { s.destroy(); resolve(false); });
                    s.once('error', () => resolve(true));
                }),
            };
            await closing;
            console.log('PROBE_RESULT ' + JSON.stringify({ published, midway, closedAfter }));
            process.exit(0);
        `);
        expect(result.published).toBe(true);
        expect(result.midway).toEqual({ stateFileGone: true, stillClosing: true, portRefuses: true });
        expect(result.closedAfter).toBeGreaterThanOrEqual(1400);
        expect(result.closedAfter).toBeLessThan(6000);
    }, 60000);
});

describe('daemon status', () => {
    test('without a daemon it exits 1 and says so', () => {
        const home = makeHome();
        try {
            writeKey(home);
            const r = cli(home, ['daemon', 'status']);
            expect(r.status).toBe(1);
            expect(r.stderr).toContain('not running');
        } finally {
            removeHome(home);
        }
    }, 30000);

    test('with a daemon it prints its identity as JSON and exits 0', async () => {
        const home = makeHome();
        const daemon = await startDaemon(home);
        try {
            const r = cli(home, ['daemon', 'status']);
            expect(r.status).toBe(0);
            const body = JSON.parse(r.stdout);
            expect(body).toMatchObject({ ok: true, pid: daemon.child.pid, port: daemon.state.port, sessions: 0 });
        } finally {
            await daemon.stop();
            removeHome(home);
        }
    }, 40000);

    test('an unknown daemon subcommand prints the usage and exits 2', () => {
        const home = makeHome();
        try {
            const r = cli(home, ['daemon', 'reload']);
            expect(r.status).toBe(2);
            expect(r.stderr).toContain('daemon run|status|stop|restart [--force]');
        } finally {
            removeHome(home);
        }
    }, 30000);
});

describe('what the daemon refuses to start on', () => {
    test('a missing key file: exit 1, nothing published', () => {
        const home = makeHome();
        try {
            const r = cli(home, ['daemon', 'run']);
            expect(r.status).toBe(1);
            expect(r.stderr).toContain('shared key');
            expect(existsSync(statePathOf(home))).toBe(false);
        } finally {
            removeHome(home);
        }
    }, 30000);

    test('a native addon that does not load: exit 3, a message naming AIDEX_NODE, nothing published', async () => {
        const home = makeHome();
        const work = mkdtempSync(join(tmpdir(), 'aidex-addon-hook-'));
        try {
            writeKey(home);
            writeFileSync(join(work, 'hooks.mjs'), `
                export async function resolve(specifier, context, next) {
                    if (specifier === 'better-sqlite3') {
                        return { url: 'data:text/javascript,throw new Error("NODE_MODULE_VERSION mismatch")', shortCircuit: true };
                    }
                    return next(specifier, context);
                }
            `);
            writeFileSync(join(work, 'register.mjs'), `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(join(work, 'hooks.mjs')).href)});\n`);
            const child = spawn(NODE_BIN, ['--import', pathToFileURL(join(work, 'register.mjs')).href, ENTRY, 'daemon', 'run'], {
                env: { ...process.env, HOME: home, USERPROFILE: home },
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let stderr = '';
            child.stderr.on('data', (d) => { stderr += d; });
            const code = await new Promise((resolve) => child.once('exit', resolve));
            expect(code).toBe(3);
            expect(stderr).toContain('AIDEX_NODE');
            expect(stderr).toContain('NODE_MODULE_VERSION');
            expect(existsSync(statePathOf(home))).toBe(false);
        } finally {
            removeHome(home);
            removeHome(work);
        }
    }, 40000);

    test('tool workers that cannot start: exit 3, a message naming AIDEX_NODE, nothing published', async () => {
        const home = makeHome();
        const work = mkdtempSync(join(tmpdir(), 'aidex-worker-hook-'));
        try {
            writeKey(home);
            writeFileSync(join(work, 'hooks.mjs'), `
                export async function resolve(specifier, context, next) {
                    if (/daemon\\/worker\\.js$/.test(specifier)) {
                        return { url: 'data:text/javascript,process.exit(9)', shortCircuit: true };
                    }
                    return next(specifier, context);
                }
            `);
            writeFileSync(join(work, 'register.mjs'), `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(join(work, 'hooks.mjs')).href)});\n`);
            const child = spawn(NODE_BIN, ['--import', pathToFileURL(join(work, 'register.mjs')).href, ENTRY, 'daemon', 'run'], {
                env: { ...process.env, HOME: home, USERPROFILE: home },
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let stderr = '';
            child.stderr.on('data', (d) => { stderr += d; });
            const code = await new Promise((resolve) => child.once('exit', resolve));
            expect(code).toBe(3);
            expect(stderr).toContain('tool workers do not start');
            expect(stderr).toContain('AIDEX_NODE');
            expect(existsSync(statePathOf(home))).toBe(false);
        } finally {
            removeHome(home);
            removeHome(work);
        }
    }, 40000);

    test('tool workers alive but not ready within the boot bound: exit 1 so the relay launches again, nothing published', async () => {
        const home = makeHome();
        const work = mkdtempSync(join(tmpdir(), 'aidex-worker-hook-'));
        try {
            writeKey(home);
            writeFileSync(join(work, 'hooks.mjs'), `
                export async function resolve(specifier, context, next) {
                    if (/daemon\\/worker\\.js$/.test(specifier)) {
                        return { url: 'data:text/javascript,setInterval(() => {}, 1000)', shortCircuit: true };
                    }
                    return next(specifier, context);
                }
            `);
            writeFileSync(join(work, 'register.mjs'), `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(join(work, 'hooks.mjs')).href)});\n`);
            const child = spawn(NODE_BIN, ['--import', pathToFileURL(join(work, 'register.mjs')).href, ENTRY, 'daemon', 'run'], {
                env: { ...process.env, HOME: home, USERPROFILE: home },
                stdio: ['ignore', 'pipe', 'pipe'],
            });
            let stderr = '';
            child.stderr.on('data', (d) => { stderr += d; });
            const code = await new Promise((resolve) => child.once('exit', resolve));
            expect(code).toBe(1);
            expect(stderr).toContain('too slow to start');
            expect(stderr).toContain('did not report ready');
            expect(stderr).not.toContain('AIDEX_NODE');
            expect(existsSync(statePathOf(home))).toBe(false);
        } finally {
            removeHome(home);
            removeHome(work);
        }
    }, 70000);
});

describe('a daemon that does not answer a stop request', () => {
    const runStopProbe = (startOffsetMs) => runProbe(`
        import { spawn } from 'node:child_process';
        import { mkdirSync, writeFileSync, existsSync } from 'node:fs';
        import { join } from 'node:path';
        import { fileURLToPath } from 'node:url';
        const base = ${JSON.stringify(new URL('./', BUILD_URL).href)};
        const control = await import(base + 'daemon/control.js');
        const stateFile = await import(base + 'daemon/state-file.js');

        const work = process.env.PROBE_WORK;
        writeFileSync(join(work, 'mute.mjs'), [
            "import { createServer } from 'node:net';",
            "const server = createServer(() => {});",
            "server.listen({ host: '127.0.0.1', port: 0 }, () => console.log('PORT ' + server.address().port));",
        ].join('\\n'));
        const mute = spawn(process.execPath, [join(work, 'mute.mjs')], { stdio: ['ignore', 'pipe', 'ignore'] });
        const port = await new Promise((resolve) => mute.stdout.on('data', (d) => {
            const m = /PORT (\\d+)/.exec(String(d));
            if (m) resolve(Number(m[1]));
        }));
        const exited = new Promise((resolve) => mute.once('exit', () => resolve(true)));

        mkdirSync(join(process.env.HOME, '.aidex'), { recursive: true });
        writeFileSync(join(process.env.HOME, '.aidex', 'daemon.key'), 'ab'.repeat(32), { mode: 0o600 });
        const buildDir = fileURLToPath(base).replace(/[\\\\/]$/, '');
        const statePath = stateFile.stateFilePath(stateFile.canonicalCodeRoot(buildDir));
        stateFile.writeStateFile(statePath, {
            pid: mute.pid, started_at_ms: Date.now() + ${startOffsetMs}, instance: 'mute-instance', port,
            code_root: 'x', build_id: 'y', proto_min: 1, proto_max: 1,
        });

        let outcome;
        try {
            outcome = await control.stopDaemon(buildDir, 600);
        } catch (err) {
            outcome = { error: String(err.message) };
        }
        const diedInTime = await Promise.race([exited, new Promise((r) => setTimeout(() => r(false), 3000))]);
        const result = { outcome, diedInTime, stateFileLeft: existsSync(statePath), pidMatches: outcome.pid === mute.pid };
        if (!diedInTime) mute.kill();
        console.log('PROBE_RESULT ' + JSON.stringify(result));
        process.exit(0);
    `);

    test('it is terminated when its start time matches the state file, and the file is removed', () => {
        const r = runStopProbe(0);
        expect(r.outcome.how).toBe('terminated');
        expect(r.pidMatches).toBe(true);
        expect(r.diedInTime).toBe(true);
        expect(r.stateFileLeft).toBe(false);
    }, 90000);

    test('it is left running when the process holding the pid started at another time', () => {
        const r = runStopProbe(-60000);
        expect(r.outcome.error).toMatch(/left running/);
        expect(r.diedInTime).toBe(false);
        expect(r.stateFileLeft).toBe(true);
    }, 90000);
});

describe('the embedding child of init', () => {
    test('is spawned with stdio pipes and is not detached', () => {
        const hooks = `
            const shim = ${JSON.stringify(`
                import { createRequire } from 'node:module';
                import { appendFileSync } from 'node:fs';
                import { join } from 'node:path';
                const cp = createRequire(process.argv[1])('node:child_process');
                export const spawn = (command, args, options) => {
                    appendFileSync(join(process.env.PROBE_WORK, 'spawn-calls.jsonl'), JSON.stringify({ args, options: options ?? null }) + '\\n');
                    return cp.spawn(command, args, options);
                };
                export const { spawnSync, exec, execSync, execFile, execFileSync, fork, ChildProcess } = cp;
                export default { ...cp, spawn };
            `)};
            export async function resolve(specifier, context, next) {
                if (specifier === 'child_process' || specifier === 'node:child_process') {
                    return { url: 'data:text/javascript,' + encodeURIComponent(shim), shortCircuit: true };
                }
                return next(specifier, context);
            }
        `;
        const result = runProbe(`
            import { writeFileSync, readFileSync } from 'node:fs';
            import { join } from 'node:path';
            const base = ${JSON.stringify(new URL('./', BUILD_URL).href)};
            const { indexProjectInWorker } = await import(base + 'commands/init.js');
            const worker = join(process.env.PROBE_WORK, 'worker.mjs');
            writeFileSync(worker, "process.stdin.resume(); process.stdin.on('end', () => console.log(JSON.stringify({ ok: true, embedded: 0, skipped: 0, removed: 0, durationMs: 1 })));");
            await indexProjectInWorker(process.env.PROBE_WORK, false, worker);
            const calls = readFileSync(join(process.env.PROBE_WORK, 'spawn-calls.jsonl'), 'utf-8').trim().split('\\n').map((l) => JSON.parse(l));
            console.log('PROBE_RESULT ' + JSON.stringify(calls));
            process.exit(0);
        `, { hooksSource: hooks });
        const forWorker = result.filter((c) => c.args[0].endsWith('worker.mjs'));
        expect(forWorker).toHaveLength(1);
        expect(forWorker[0].options.stdio).toEqual(['pipe', 'pipe', 'pipe']);
        expect(forWorker[0].options.detached).toBeUndefined();
    }, 60000);
});
