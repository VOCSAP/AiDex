/**
 * The daemon state file and build/.build-id while another process holds them.
 */

import { spawn, spawnSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { connect } from 'net';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';

import { afterEach, beforeEach, describe, expect, jest, test } from '@jest/globals';

import { readStateFile, removeOwnStateFile, writeStateFile } from '../build/daemon/state-file.js';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const STATE_MODULE = pathToFileURL(join(REPO_ROOT, 'build', 'daemon', 'state-file.js')).href;
const WRITE_ID = join(REPO_ROOT, 'scripts', 'write-build-id.mjs');

// Sharing violations are a Windows behaviour: elsewhere an open handle blocks nothing.
const onWindows = process.platform === 'win32' ? describe : describe.skip;

const RELEASED_MS = 300;
const FOR_GOOD = 0;

const NODE_HOLDER = `
import { closeSync, openSync } from 'node:fs';
const [path, ms] = process.argv.slice(1);
const fd = openSync(path, 'r');
console.log('held');
if (Number(ms) > 0) setTimeout(() => closeSync(fd), Number(ms));
else setInterval(() => {}, 1000);
`;

// A holder that chooses its share mode, as a scanner or another tool would.
const FOREIGN_HOLDER = `param([string]$Path, [string]$Share, [int]$Ms)
$stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]$Share)
try {
    [Console]::Out.WriteLine('held')
    [Console]::Out.Flush()
    if ($Ms -gt 0) { Start-Sleep -Milliseconds $Ms } else { Start-Sleep -Seconds 60 }
} finally {
    $stream.Dispose()
}
`;

let dir;
let holders;

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'aidex-state-held-'));
    holders = [];
});

afterEach(async () => {
    await Promise.all(holders.map((child) => new Promise((resolve) => {
        if (child.exitCode !== null) return resolve();
        child.once('close', resolve);
        child.kill();
    })));
    rmSync(dir, { recursive: true, force: true });
});

function whenHeld(child) {
    holders.push(child);
    return new Promise((resolve, reject) => {
        let err = '';
        child.stderr.on('data', (d) => { err += d; });
        child.stdout.on('data', (d) => { if (String(d).includes('held')) resolve(); });
        child.once('close', () => reject(new Error(`the holder exited before holding: ${err}`)));
    });
}

const hold = (path, ms) => whenHeld(spawn(process.execPath, ['--input-type=module', '-e', NODE_HOLDER, path, String(ms)]));

function holdForeign(path, share, ms) {
    const script = join(dir, 'hold.ps1');
    writeFileSync(script, FOREIGN_HOLDER);
    return whenHeld(spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, path, share, String(ms)]));
}

const state = (instance) => ({ pid: 4242, started_at_ms: 1, instance, port: 1, code_root: 'r', build_id: 'b', proto_min: 1, proto_max: 1 });
const own = { pid: 4242, instance: 'mine' };

function published() {
    const path = join(dir, 's.json');
    writeStateFile(path, state('mine'));
    return path;
}

function thrownBy(fn) {
    const started = Date.now();
    try {
        fn();
    } catch (err) {
        return { code: err.code, ms: Date.now() - started };
    }
    return { code: null, ms: Date.now() - started };
}

const staging = () => readdirSync(dir).filter((name) => name.endsWith('.tmp'));

onWindows('publishing over a held state file', () => {
    test('succeeds once the reader lets go', async () => {
        const path = published();
        await hold(path, RELEASED_MS);

        writeStateFile(path, state('next'));

        expect(readStateFile(path).instance).toBe('next');
        expect(staging()).toEqual([]);
    }, 20000);

    test('gives up on a file held for good, within bounds, leaving the old content and no staging file', async () => {
        const path = published();
        await hold(path, FOR_GOOD);

        const failure = thrownBy(() => writeStateFile(path, state('next')));

        expect(failure.code).toBe('EPERM');
        expect(failure.ms).toBeGreaterThan(500);
        expect(failure.ms).toBeLessThan(5000);
        expect(readStateFile(path).instance).toBe('mine');
        expect(staging()).toEqual([]);
    }, 20000);
});

onWindows('removing a held state file', () => {
    let logged;

    beforeEach(() => {
        logged = jest.spyOn(console, 'error').mockImplementation(() => {});
    });

    afterEach(() => {
        logged.mockRestore();
    });

    test('succeeds once a holder that does not share delete lets go', async () => {
        const path = published();
        await holdForeign(path, 'ReadWrite', RELEASED_MS);

        expect(removeOwnStateFile(path, own)).toBe(true);

        expect(existsSync(path)).toBe(false);
        expect(logged).not.toHaveBeenCalled();
    }, 30000);

    test('leaves the file and says so, without throwing, when that holder stays', async () => {
        const path = published();
        await holdForeign(path, 'ReadWrite', FOR_GOOD);

        expect(removeOwnStateFile(path, own)).toBe(false);

        expect(existsSync(path)).toBe(true);
        expect(logged).toHaveBeenCalledTimes(1);
        expect(logged.mock.calls[0][0]).toContain(path);
    }, 30000);

    test('does not throw either when the file cannot even be read', async () => {
        const path = published();
        await holdForeign(path, 'None', FOR_GOOD);

        expect(removeOwnStateFile(path, own)).toBe(false);

        expect(logged).toHaveBeenCalledTimes(1);
    }, 30000);
});

onWindows('reading a held state file', () => {
    test('a removed name still held reads as absent once the holder lets go', async () => {
        const path = published();
        await hold(path, RELEASED_MS);
        unlinkSync(path);

        expect(readStateFile(path)).toBeNull();
    }, 20000);

    test('a name that stays unreadable throws instead of reading as absent', async () => {
        const path = published();
        await hold(path, FOR_GOOD);
        unlinkSync(path);

        const failure = thrownBy(() => readStateFile(path));

        expect(failure.code).toBe('EPERM');
        expect(failure.ms).toBeGreaterThan(500);
        expect(failure.ms).toBeLessThan(5000);
    }, 20000);

    test('a file held without any sharing is read once the holder lets go', async () => {
        const path = published();
        await holdForeign(path, 'None', RELEASED_MS);

        expect(readStateFile(path).instance).toBe('mine');
    }, 30000);
});

const connects = (port) => new Promise((resolve) => {
    const socket = connect({ host: '127.0.0.1', port });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', () => resolve(false));
});

onWindows('closing a daemon whose state file is held', () => {
    test('still closes the port, leaving the file behind', async () => {
        const { startDaemonServer } = await import('../build/daemon/server.js');
        const logged = jest.spyOn(console, 'error').mockImplementation(() => {});
        const path = join(dir, 's.json');
        const server = await startDaemonServer({ key: Buffer.alloc(32, 1), codeRoot: 'root', buildId: 'b', statePath: path, startedAtMs: Date.now() });
        try {
            await holdForeign(path, 'ReadWrite', FOR_GOOD);

            await server.close();

            expect(await connects(server.port)).toBe(false);
            expect(existsSync(path)).toBe(true);
        } finally {
            logged.mockRestore();
        }
    }, 30000);
});

describe('errors that are not a sharing violation', () => {
    test('are thrown at once by a read', () => {
        const path = join(dir, 'a-directory');
        mkdirSync(path);

        const failure = thrownBy(() => readStateFile(path));

        expect(failure.code).toBe('EISDIR');
        expect(failure.ms).toBeLessThan(400);
    });

    test('are thrown by a removal, which only gives up on a held file', () => {
        const path = join(dir, 'a-directory');
        mkdirSync(path);

        expect(thrownBy(() => removeOwnStateFile(path, own)).code).toBe('EISDIR');
    });
});

// A refusal to unlink with EPERM cannot be provoked with a real holder, so the
// filesystem call is replaced in a child process before the module loads.
const FAULTY_UNLINK = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
const failures = Number(process.env.FAILURES);
const real = fs.unlinkSync;
let calls = 0;
fs.unlinkSync = (path) => {
    calls += 1;
    if (calls <= failures) throw Object.assign(new Error('refused'), { code: process.env.CODE });
    return real(path);
};
syncBuiltinESMExports();
const { removeOwnStateFile, writeStateFile } = await import(${JSON.stringify(STATE_MODULE)});
writeStateFile(process.env.TARGET, ${JSON.stringify(state('mine'))});
let removed = null;
let thrown = null;
try { removed = removeOwnStateFile(process.env.TARGET, ${JSON.stringify(own)}); } catch (err) { thrown = err.code; }
console.log(JSON.stringify({ removed, thrown, calls }));
`;

function removalWithFaults(code, failures) {
    const run = spawnSync(process.execPath, ['--input-type=module', '-e', FAULTY_UNLINK], {
        encoding: 'utf-8',
        timeout: 20000,
        env: { ...process.env, CODE: code, FAILURES: String(failures), TARGET: join(dir, 's.json') },
    });
    if (run.status !== 0) throw new Error(run.stderr);
    return JSON.parse(run.stdout);
}

describe('an unlink refused by the system', () => {
    test('with EPERM is tried again', () => {
        expect(removalWithFaults('EPERM', 2)).toEqual({ removed: true, thrown: null, calls: 3 });
    });

    test('with EPERM every time is given up after a bounded number of tries', () => {
        const outcome = removalWithFaults('EPERM', 1000);

        expect(outcome).toMatchObject({ removed: false, thrown: null });
        expect(outcome.calls).toBeGreaterThan(1);
        expect(outcome.calls).toBeLessThan(1000);
    });

    test('with another code is thrown at the first try', () => {
        expect(removalWithFaults('EACCES', 1000)).toEqual({ removed: null, thrown: 'EACCES', calls: 1 });
    });

    test('because the file is already gone reports nothing removed', () => {
        expect(removalWithFaults('ENOENT', 1000)).toEqual({ removed: false, thrown: null, calls: 1 });
    });
});

const REFUSED_RENAME = `
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
fs.renameSync = () => {
    process.stdout.write('rename refused;');
    throw Object.assign(new Error('refused'), { code: 'EACCES' });
};
syncBuiltinESMExports();
`;

describe('writing the build identifier when the rename fails for another reason', () => {
    test('fails at the first try and leaves no staging file', () => {
        const preload = join(dir, 'refuse-rename.mjs');
        writeFileSync(preload, REFUSED_RENAME);

        const run = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, WRITE_ID, dir], { encoding: 'utf-8', timeout: 20000 });

        expect(run.status).not.toBe(0);
        expect(run.stdout).toBe('rename refused;');
        expect(staging()).toEqual([]);
    });
});

onWindows('writing the build identifier while it is held', () => {
    const idPath = () => join(dir, '.build-id');
    const writeId = () => spawnSync(process.execPath, [WRITE_ID, dir], { encoding: 'utf-8', timeout: 20000 });

    test('succeeds once the reader lets go', async () => {
        writeFileSync(idPath(), 'previous-id\n');
        await hold(idPath(), 500);

        const run = writeId();

        expect({ status: run.status, stderr: run.stderr }).toEqual({ status: 0, stderr: '' });
        expect(readFileSync(idPath(), 'utf-8')).toMatch(/^[0-9a-f-]{36}\n$/);
    }, 20000);

    test('fails on a file held for good, leaving the previous identifier and no staging file', async () => {
        writeFileSync(idPath(), 'previous-id\n');
        await hold(idPath(), FOR_GOOD);

        const run = writeId();

        expect(run.status).not.toBe(0);
        expect(run.stderr).toContain('EPERM');
        expect(readFileSync(idPath(), 'utf-8')).toBe('previous-id\n');
        expect(staging()).toEqual([]);
    }, 20000);
});
