/**
 * The Log Hub has no authentication. It must therefore be reachable from the
 * local machine only, and POST /blob must never write outside its default
 * directory, whatever name a client sends.
 *
 * The hub runs in a child process (own cwd, own port) so a relative name has a
 * known base to escape from. Every refusal is proven twice: the HTTP status
 * AND the absence of the file at the place it would have been written.
 */

import { spawn } from 'child_process';
import { createServer } from 'net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { networkInterfaces, tmpdir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';

import { resolveAidexNode } from './helpers/node-interpreter-guard.js';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BUILD_URL = process.env.AIDEX_TEST_BUILD_URL
    ?? pathToFileURL(join(REPO_ROOT, 'build') + '/').href;
const NODE_BIN = resolveAidexNode();
const BLOB_DIR = resolve('C:\\temp\\loghub');

const PROBE_SOURCE = `
const { initLogHub, freeLogHub } = await import(process.env.AIDEX_BUILD_URL + 'loghub/log-server.js');
await initLogHub({ port: Number(process.env.HUB_PORT), bufferSize: 10, persist: false });
console.log('HUB_READY');
process.stdin.resume();
process.stdin.on('end', () => { freeLogHub(); process.exit(0); });
`;

const lanAddress = Object.values(networkInterfaces())
    .flat()
    .find(i => i && i.family === 'IPv4' && !i.internal)?.address;

let work;
let hubCwd;
let hub;
let port;
let hubLog = '';

function freePort() {
    return new Promise((resolvePort, reject) => {
        const s = createServer();
        s.once('error', reject);
        s.listen(0, '127.0.0.1', () => {
            const { port: p } = s.address();
            s.close(() => resolvePort(p));
        });
    });
}

function waitForReady(child) {
    return new Promise((resolveReady, reject) => {
        const timer = setTimeout(() => reject(new Error(`hub not ready in 20 s\n${hubLog}`)), 20000);
        child.stdout.on('data', chunk => {
            hubLog += chunk;
            if (hubLog.includes('HUB_READY')) { clearTimeout(timer); resolveReady(); }
        });
        child.stderr.on('data', chunk => { hubLog += chunk; });
        child.once('exit', code => { clearTimeout(timer); reject(new Error(`hub exited (${code})\n${hubLog}`)); });
    });
}

async function postBlob(body) {
    const res = await fetch(`http://127.0.0.1:${port}/blob`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
    });
    return { status: res.status, json: await res.json() };
}

const payload = Buffer.from('blob-confinement-probe').toString('base64');

beforeAll(async () => {
    work = mkdtempSync(join(tmpdir(), 'aidex-loghub-blob-'));
    hubCwd = join(work, 'cwd');
    mkdirSync(hubCwd);
    writeFileSync(join(work, 'probe.mjs'), PROBE_SOURCE);
    port = await freePort();
    hub = spawn(NODE_BIN, [join(work, 'probe.mjs')], {
        cwd: hubCwd,
        env: { ...process.env, AIDEX_BUILD_URL: BUILD_URL, HUB_PORT: String(port) },
        stdio: ['pipe', 'pipe', 'pipe'],
    });
    await waitForReady(hub);
}, 30000);

afterAll(async () => {
    if (hub && hub.exitCode === null) {
        const exited = new Promise(done => hub.once('exit', done));
        hub.stdin.end();
        let giveUp;
        await Promise.race([exited, new Promise(done => { giveUp = setTimeout(done, 5000); })]);
        clearTimeout(giveUp);
        hub.kill();
    }
    hub?.stdout.destroy();
    hub?.stderr.destroy();
    rmSync(work, { recursive: true, force: true });
});

describe('POST /blob name confinement', () => {
    const absolute = () => join(work, 'abs-target', 'abs.bin');
    // [label, name sent, file it would create, directory it would create (or null)]
    const refused = [
        ['absolute path, backslashes', () => absolute(), () => absolute(), () => dirname(absolute())],
        ['absolute path, forward slashes', () => absolute().replaceAll('\\', '/'), () => absolute(), () => dirname(absolute())],
        ['parent traversal, forward slash', () => '../escape-fwd.bin', () => join(work, 'escape-fwd.bin'), () => null],
        ['parent traversal, backslash', () => '..\\escape-bwd.bin', () => join(work, 'escape-bwd.bin'), () => null],
        ['sub-directory', () => 'sub/dir.bin', () => join(hubCwd, 'sub', 'dir.bin'), () => join(hubCwd, 'sub')],
        ['drive prefix without separator', () => 'C:drive.bin', () => join(hubCwd, 'drive.bin'), () => null],
    ];

    test.each(refused)('%s is refused with 400 and nothing is written', async (_label, nameOf, targetOf, createdDirOf) => {
        const { status } = await postBlob({ name: nameOf(), data: payload, eob: true });
        expect(status).toBe(400);
        expect(existsSync(targetOf())).toBe(false);
        if (createdDirOf()) expect(existsSync(createdDirOf())).toBe(false);
    });

    test('a refused name is rejected on a chunk-only POST too', async () => {
        const { status } = await postBlob({ name: '../chunk-only.bin', data: payload });
        expect(status).toBe(400);
    });

    test('a plain file name is written directly under the default directory', async () => {
        const name = `loghub-confinement-${process.pid}-${Date.now()}.bin`;
        const { status, json } = await postBlob({ name, data: payload, eob: true });
        const written = join(BLOB_DIR, name);
        try {
            expect(status).toBe(201);
            expect(resolve(json.path)).toBe(written);
            expect(readFileSync(written).toString()).toBe('blob-confinement-probe');
        } finally {
            if (existsSync(written)) unlinkSync(written);
        }
    });
});

describe('Log Hub listening address', () => {
    test('answers on the loopback address', async () => {
        const res = await fetch(`http://127.0.0.1:${port}/health`);
        expect(res.status).toBe(200);
    });

    (lanAddress ? test : test.skip)('refuses connections addressed to the machine\'s network address', async () => {
        await expect(
            fetch(`http://${lanAddress}:${port}/health`, { signal: AbortSignal.timeout(5000) }),
        ).rejects.toThrow();
    });
});
