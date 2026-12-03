/**
 * The read of the build that comes before the worker of a long call: a stop that
 * arrives meanwhile leaves an init either refused, or run by a daemon that
 * `daemon status` shows and `daemon stop --force` reaches.
 */

import { spawnSync } from 'child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { join } from 'path';
import { pathToFileURL } from 'url';

import { afterAll, afterEach, beforeAll, describe, expect, test } from '@jest/globals';

import { BUILD_URL } from './helpers/build-probe.js';
import { BUILD_DIR, NODE_BIN, TYPE, makeHome, openSession, readState, removeHome, startDaemon } from './helpers/daemon-harness.js';

const { EphemeralExecutor } = await import(new URL('daemon/pool.js', BUILD_URL).href);
const FAKE_WORKER = new URL('./helpers/fake-pool-worker.js', import.meta.url);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const until = async (probe, ms, what) => {
    const end = Date.now() + ms;
    while (!probe()) {
        if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(20);
    }
};

// While `hold` exists, a read of the build identifier waits: the test decides how long the look lasts.
// The identifier is read from a file of the test, so a rebuild of the shared build changes nothing.
const PRELOAD = `
import fs from 'node:fs';
import { register, syncBuiltinESMExports } from 'node:module';
import { basename, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const dir = process.env.LOOK_DIR;
register(pathToFileURL(join(dir, 'hooks.mjs')).href);
const real = fs.promises.readFile;
fs.promises.readFile = async (path, ...rest) => {
    if (typeof path !== 'string' || basename(path) !== '.build-id') return real(path, ...rest);
    if (fs.existsSync(join(dir, 'hold'))) {
        fs.writeFileSync(join(dir, 'held'), '');
        while (fs.existsSync(join(dir, 'hold'))) await new Promise((resolve) => setTimeout(resolve, 20));
    }
    return real(join(dir, 'build-id'), ...rest);
};
syncBuiltinESMExports();
`;

// The embedding child of init waits for a release file, so an init that starts is still there to be looked for.
const MODEL = `
import { appendFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
export const env = {};
export async function pipeline(task, id) {
    const dim = id.includes('bge-small') ? 384 : 768;
    return async (texts) => {
        appendFileSync(join(process.env.LOOK_DIR, 'model.log'), 'embed\\n');
        while (!existsSync(join(process.env.LOOK_DIR, 'release'))) await new Promise((resolve) => setTimeout(resolve, 100));
        return { data: new Float32Array(texts.length * dim).fill(0.5), dims: [texts.length, dim] };
    };
}
`;

const HOOKS = `
const stub = ${JSON.stringify(MODEL)};
export async function resolve(specifier, context, next) {
    if (specifier === '@xenova/transformers') return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true };
    return next(specifier, context);
}
`;

describe('a stop that arrives while the build is read for an init', () => {
    let home;
    let daemon;
    const seen = {};

    const cli = (...args) => {
        const r = spawnSync(NODE_BIN, [join(BUILD_DIR, 'index.js'), 'daemon', ...args], { encoding: 'utf-8', timeout: 40000, env: { ...process.env, HOME: home, USERPROFILE: home } });
        return { status: r.status, out: r.stdout, err: r.stderr };
    };
    const modelReached = () => existsSync(join(home, 'model.log'));
    const finishingTools = (answer) => {
        try {
            return JSON.parse(answer.out).draining?.flatMap((d) => d.stopping?.finishing ?? []).map((c) => c.tool) ?? [];
        } catch {
            return [];
        }
    };

    beforeAll(async () => {
        home = makeHome();
        writeFileSync(join(home, 'build-id'), 'one\n');
        writeFileSync(join(home, 'hooks.mjs'), HOOKS);
        writeFileSync(join(home, 'preload.mjs'), PRELOAD);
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

        daemon = await startDaemon(home, {
            env: {
                LOOK_DIR: home,
                NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${pathToFileURL(join(home, 'preload.mjs')).href}`.trim(),
            },
        });
        const { client } = await openSession(daemon, { hello: { cwd: project } });

        writeFileSync(join(home, 'hold'), '');
        client.sendJson(TYPE.MCP, { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'aidex_init', arguments: { path: project, embeddings: true } } });
        let answer;
        client.next(60000).then(
            (frame) => { answer = frame ? frame.payload.toString('utf-8') : undefined; },
            () => {},
        );
        await until(() => existsSync(join(home, 'held')), 20000, 'the init to read the build');
        seen.stop = cli('stop');
        await until(() => readState(daemon.statePath) === null, 5000, 'the state file to go');
        rmSync(join(home, 'hold'));

        await until(() => modelReached() || answer !== undefined, 40000, 'the init to start or to be answered');
        seen.started = modelReached();
        seen.answer = answer;
        seen.status = cli('status');
        seen.force = cli('stop', '--force');
        seen.exit = await Promise.race([daemon.exited.then(() => 'exited'), sleep(15000).then(() => 'still running')]);
    }, 120000);

    afterAll(async () => {
        if (home) writeFileSync(join(home, 'release'), '');
        await sleep(500);
        await daemon?.stop();
        if (home) removeHome(home);
    });

    test('leaves an init that is either refused or listed by daemon status', () => {
        expect(seen.stop.status).toBe(0);
        let outcome = `neither: started=${seen.started}, answer=${seen.answer}, status=${seen.status.out || seen.status.err}`;
        if (!seen.started && /was not started|shutting down/.test(seen.answer ?? '')) outcome = 'refused';
        else if (finishingTools(seen.status).includes('aidex_init')) outcome = 'listed';
        expect(outcome).toMatch(/^(refused|listed)$/);
    });

    test('leaves no daemon that daemon stop --force cannot end', () => {
        const outcome = seen.exit === 'exited' ? 'exited' : `${seen.exit}: stop --force said ${seen.force.out || seen.force.err}`;
        expect(outcome).toBe('exited');
    });
});

describe('a long call while the executor reads the build', () => {
    const open = [];
    afterEach(async () => {
        await Promise.all(open.splice(0).map((closable) => closable.close()));
    });

    // The look stays unanswered until the test settles it.
    function held() {
        let settle;
        const answer = new Promise((resolve) => { settle = resolve; });
        const executor = new EphemeralExecutor({ workerUrl: FAKE_WORKER, closeWaitMs: 500, buildReplaced: () => answer });
        open.push(executor);
        return { executor, settle };
    }
    const call = (finishOnStop) => ({ lane: 'long', name: 'aidex_sleep', args: { ms: 300, path: '/p' }, options: {}, busyMs: null, finishOnStop });
    const listed = (executor) => executor.finishing().map(({ tool, path }) => ({ tool, path }));
    const INIT = { tool: 'aidex_sleep', path: '/p' };

    test('is counted among those a stop waits for from its hand-over, and once when its worker is there', async () => {
        const { executor, settle } = held();
        const run = executor.run(call(true));
        const handedOver = executor.finishing();
        expect(listed(executor)).toEqual([INIT]);
        settle(false);
        await until(() => executor.liveCount === 1, 2000, 'the worker to be created');
        expect(executor.finishing()).toEqual(handedOver);
        await run;
        await until(() => executor.liveCount === 0, 2000, 'the worker to end');
        expect(executor.finishing()).toEqual([]);
    });

    test('is counted no more once the look refuses it', async () => {
        const { executor, settle } = held();
        const run = executor.run(call(true)).catch((err) => err.message);
        settle(true);
        expect(await run).toBe('the daemon build was replaced: aidex_sleep was not started');
        expect(executor.finishing()).toEqual([]);
    });

    test('is not counted when a stop does not wait for it', async () => {
        const { executor, settle } = held();
        const run = executor.run(call(false));
        expect(executor.finishing()).toEqual([]);
        settle(false);
        await run;
    });

    test('holds back a close until its look is over, and is then refused', async () => {
        const { executor, settle } = held();
        const run = executor.run(call(true)).catch((err) => err.message);
        let closed = false;
        const closing = executor.close().then(() => { closed = true; });
        await sleep(150);
        expect(closed).toBe(false);
        settle(false);
        expect(await run).toBe('the daemon is shutting down');
        await closing;
        expect(executor.created).toBe(0);
    });
});
