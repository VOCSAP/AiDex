/**
 * `build/.build-id` as a running daemon reads it: at startup, then again to learn
 * that another build replaced the one it loaded.
 */

import { spawn } from 'child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

import { BUILD_URL, runProbe } from './helpers/build-probe.js';

const { NO_BUILD_ID, buildLatch, buildWasReplaced, readStartBuildId } = await import(new URL('daemon/build-watch.js', BUILD_URL).href);

const WRITE_ID = join(dirname(dirname(fileURLToPath(import.meta.url))), 'scripts', 'write-build-id.mjs');

let dir;
const idPath = () => join(dir, '.build-id');

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aidex-build-watch-'));
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const NO_READABLE_FILE = {
    'there is no file': () => {},
    'the file is empty': () => writeFileSync(idPath(), ''),
    'the file cannot be read': () => mkdirSync(idPath()),
};

describe('the identifier remembered at startup', () => {
    test('is the content of the file, without its newline', async () => {
        writeFileSync(idPath(), 'started-id\n');
        expect(await readStartBuildId(dir)).toBe('started-id');
    });

    test.each(['there is no file', 'the file is empty'])('is the sentinel when %s', async (situation) => {
        NO_READABLE_FILE[situation]();
        expect(await readStartBuildId(dir)).toBe(NO_BUILD_ID);
    });

    test('cannot be had from a file that cannot be read', async () => {
        NO_READABLE_FILE['the file cannot be read']();
        await expect(readStartBuildId(dir)).rejects.toMatchObject({ code: 'EISDIR' });
    });
});

describe('whether the build was replaced', () => {
    test('not while the disk names the identifier the daemon started with', async () => {
        writeFileSync(idPath(), 'started-id\n');
        expect(await buildWasReplaced(dir, 'started-id')).toBe(false);
    });

    test('once the disk names another one', async () => {
        writeFileSync(idPath(), 'next-id\n');
        expect(await buildWasReplaced(dir, 'started-id')).toBe(true);
    });

    test.each(Object.keys(NO_READABLE_FILE))('not when %s', async (situation) => {
        NO_READABLE_FILE[situation]();
        expect(await buildWasReplaced(dir, 'started-id')).toBe(false);
    });

    test('once a build writes an identifier for a daemon that started without one', async () => {
        const startedWith = await readStartBuildId(dir);
        expect(await buildWasReplaced(dir, startedWith)).toBe(false);
        writeFileSync(idPath(), 'first-id\n');
        expect(await buildWasReplaced(dir, startedWith)).toBe(true);
    });
});

describe('the memory of a replaced build', () => {
    const latch = (answers) => {
        const seen = { looks: 0, events: [] };
        const replaced = buildLatch(
            async () => answers[Math.min(seen.looks++, answers.length - 1)],
            () => seen.events.push('replaced'),
        );
        return { seen, replaced };
    };
    const settled = () => new Promise((resolve) => setImmediate(resolve));

    test('looks again as long as the build is the same, and no more once it was found replaced', async () => {
        const { seen, replaced } = latch([false, false, true, false]);
        const answers = [];
        for (let i = 0; i < 5; i += 1) answers.push(await replaced());
        expect(answers).toEqual([false, false, true, true, true]);
        expect(seen.looks).toBe(3);
    });

    test('reports the replacement once, after the caller that found it has its answer', async () => {
        const { seen, replaced } = latch([true]);
        await replaced().then(() => seen.events.push('answered'));
        await replaced();
        await settled();
        expect(seen.events).toEqual(['answered', 'replaced']);
    });

    test('reports it once when two looks under way both find it', async () => {
        const { seen, replaced } = latch([true]);
        expect(await Promise.all([replaced(), replaced()])).toEqual([true, true]);
        await settled();
        expect(seen.looks).toBe(2);
        expect(seen.events).toEqual(['replaced']);
    });
});

// The first `refusals` reads fail with `code`, as an open does while Windows
// renames over the file.
const refused = (calls, refusals, code) => runProbe(`
    import fs from 'node:fs';
    import { syncBuiltinESMExports } from 'node:module';

    const watch = await import(process.env.AIDEX_BUILD_URL + 'daemon/build-watch.js');
    fs.writeFileSync(process.env.PROBE_WORK + '/.build-id', 'disk-id\\n');
    // Patched once the module is loaded: the module loader reads through this too.
    const real = fs.promises.readFile;
    let reads = 0;
    let ticks = 0;
    let ticksWhileRefused = 0;
    fs.promises.readFile = async (...args) => {
        reads += 1;
        if (reads <= ${refusals}) {
            ticksWhileRefused = ticks;
            throw Object.assign(new Error('refused'), { code: '${code}' });
        }
        return real(...args);
    };
    syncBuiltinESMExports();

    const ticking = setInterval(() => { ticks += 1; }, 5);
    const outcomes = [];
    for (const name of ${JSON.stringify(calls)}) {
        outcomes.push(await watch[name](process.env.PROBE_WORK, 'started-id').then(
            (value) => ({ value }),
            (err) => ({ code: err.code }),
        ));
    }
    clearInterval(ticking);
    console.log('PROBE_RESULT ' + JSON.stringify({ outcomes, reads, ticksWhileRefused }));
`);

describe('a file that refuses to open', () => {
    test.each(['EPERM', 'EBUSY'])('is read again at startup while it fails with %s, without blocking the thread', (code) => {
        const r = refused(['readStartBuildId'], 6, code);
        expect(r.outcomes).toEqual([{ value: 'disk-id' }]);
        expect(r.reads).toBe(7);
        expect(r.ticksWhileRefused).toBeGreaterThan(0);
    });

    test('is given up on at startup when it stays refused', () => {
        const r = refused(['readStartBuildId'], 1000, 'EPERM');
        expect(r.outcomes).toEqual([{ code: 'EPERM' }]);
        expect(r.reads).toBeGreaterThan(6);
    });

    test('is not read again at startup after another failure', () => {
        const r = refused(['readStartBuildId'], 1, 'EACCES');
        expect(r.outcomes).toEqual([{ code: 'EACCES' }]);
        expect(r.reads).toBe(1);
    });

    test('says nothing about the build until the next look, which reads it once', () => {
        const r = refused(['buildWasReplaced', 'buildWasReplaced'], 1, 'EPERM');
        expect(r.outcomes).toEqual([{ value: false }, { value: true }]);
        expect(r.reads).toBe(2);
    });
});

const writeOnce = () => new Promise((resolve) => {
    const child = spawn(process.execPath, [WRITE_ID, dir], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.once('close', (status) => resolve({ status, stderr }));
});

describe('reading while the build writes its identifier', () => {
    test('never fails, never sees part of an identifier, and lets every write through', async () => {
        const WRITES = 25;
        writeFileSync(idPath(), 'previous-id\n');
        let writing = true;
        const writes = (async () => {
            const runs = [];
            for (let i = 0; i < WRITES; i += 1) runs.push(await writeOnce());
            writing = false;
            return runs;
        })();

        const seen = new Set();
        let replaced = 0;
        while (writing) {
            seen.add(await readStartBuildId(dir));
            if (await buildWasReplaced(dir, 'previous-id')) replaced += 1;
        }

        expect(await writes).toEqual(Array(WRITES).fill({ status: 0, stderr: '' }));
        expect([...seen].filter((id) => id !== 'previous-id' && !/^[0-9a-f-]{36}$/.test(id))).toEqual([]);
        expect(seen.size).toBeGreaterThan(WRITES / 2);
        expect(replaced).toBeGreaterThan(0);
        expect(await buildWasReplaced(dir, readFileSync(idPath(), 'utf-8').trim())).toBe(false);
    }, 120000);
});
