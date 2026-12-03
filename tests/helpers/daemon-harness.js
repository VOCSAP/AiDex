/**
 * Test harness for the daemon: a real `daemon run` child process with a
 * throwaway HOME, and a relay written from the protocol text only. Its MAC and
 * frame code is deliberately independent of the build under test, so a
 * misreading of the contract shows up as a failed handshake.
 */

import { spawn } from 'child_process';
import { createHash, createHmac, randomBytes } from 'crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { connect } from 'net';
import { tmpdir } from 'os';
import { join } from 'path';
import { fileURLToPath } from 'url';

import { BUILD_URL } from './build-probe.js';
import { resolveAidexNode } from './node-interpreter-guard.js';

export const BUILD_DIR = fileURLToPath(BUILD_URL).replace(/[\\/]$/, '');
export const NODE_BIN = resolveAidexNode();

export const TYPE = {
    CHALLENGE: 0x01, AUTH: 0x02, AUTH_OK: 0x03, HELLO: 0x04, WELCOME: 0x05,
    MCP: 0x10, BYE: 0x12, PING: 0x13, PONG: 0x14, ERROR: 0x15, CONTROL: 0x20,
};

export const mac = (key, role, parts) =>
    createHmac('sha256', key).update(['aidex-daemon-v1', role, ...parts].join('|')).digest('base64url');
export const hash = (bytes) => createHash('sha256').update(bytes).digest('base64url');

export const codeRoot = () => realpathSync.native(BUILD_DIR);
export const root8 = () => createHash('sha256').update(codeRoot(), 'utf-8').digest('hex').slice(0, 8);

export function makeHome() {
    const home = mkdtempSync(join(tmpdir(), 'aidex-daemon-home-'));
    mkdirSync(join(home, '.aidex'));
    return home;
}

export function writeKey(home, keyHex = randomBytes(32).toString('hex')) {
    const path = join(home, '.aidex', 'daemon.key');
    writeFileSync(path, keyHex, { mode: 0o600 });
    chmodSync(path, 0o600);
    return Buffer.from(keyHex, 'hex');
}

export const statePathOf = (home) => join(home, '.aidex', 'daemon', `${root8()}.json`);

export function removeHome(home) {
    rmSync(home, { recursive: true, force: true });
}

function waitFor(predicate, ms, what) {
    const end = Date.now() + ms;
    return new Promise((resolve, reject) => {
        const tick = () => {
            const value = predicate();
            if (value) return resolve(value);
            if (Date.now() > end) return reject(new Error(`timed out waiting for ${what}`));
            setTimeout(tick, 25);
        };
        tick();
    });
}

export const readState = (path) => {
    try {
        return JSON.parse(readFileSync(path, 'utf-8'));
    } catch {
        return null;
    }
};

/** Starts `daemon run` against `home` and resolves once its state file is published. */
export async function startDaemon(home, { env = {}, entry = join(BUILD_DIR, 'index.js') } = {}) {
    const key = existsSync(join(home, '.aidex', 'daemon.key'))
        ? Buffer.from(readFileSync(join(home, '.aidex', 'daemon.key'), 'utf-8').trim(), 'hex')
        : writeKey(home);
    const child = spawn(NODE_BIN, [entry, 'daemon', 'run'], {
        cwd: home,
        env: { ...process.env, HOME: home, USERPROFILE: home, ...env },
        stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let stdout = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => { stdout += d; });
    const exited = new Promise((resolve) => child.once('exit', (code) => resolve(code)));
    const statePath = statePathOf(home);
    const state = await Promise.race([
        waitFor(() => readState(statePath), 20000, 'the state file'),
        exited.then((code) => { throw new Error(`daemon exited with ${code} before publishing: ${stderr}`); }),
    ]);
    return {
        child,
        home,
        key,
        state,
        statePath,
        exited,
        stderr: () => stderr,
        stdout: () => stdout,
        async stop() {
            if (child.exitCode === null) child.kill();
            await exited;
        },
    };
}

/** Frames over a socket, written from the protocol text. */
export class FrameClient {
    constructor(socket) {
        this.socket = socket;
        this.buffer = Buffer.alloc(0);
        this.frames = [];
        this.waiters = [];
        this.closedFlag = false;
        this.closeWaiters = [];
        this.pendingRpc = new Map();
        socket.on('data', (chunk) => {
            this.buffer = Buffer.concat([this.buffer, chunk]);
            for (;;) {
                if (this.buffer.length < 4) break;
                const length = this.buffer.readUInt32LE(0);
                if (this.buffer.length < 4 + length) break;
                const frame = { type: this.buffer[4], payload: this.buffer.subarray(5, 4 + length) };
                this.buffer = this.buffer.subarray(4 + length);
                if (!this.claimRpc(frame)) this.frames.push(frame);
            }
            this.pump();
        });
        socket.on('error', () => {});
        socket.on('close', () => {
            this.closedFlag = true;
            this.closeWaiters.splice(0).forEach((w) => w());
            for (const pending of [...this.pendingRpc.values()]) pending.reject(new Error('connection closed while waiting for a response'));
            this.pump();
        });
    }

    /**
     * Hands an MCP response to the rpc() call waiting for its id. Only ids an
     * rpc() registered are taken: every other frame stays in the next() queue,
     * so tests that send raw requests and read next() see what they saw before.
     */
    claimRpc(frame) {
        if (frame.type !== TYPE.MCP || this.pendingRpc.size === 0) return false;
        let body;
        try {
            body = JSON.parse(frame.payload.toString('utf-8'));
        } catch {
            return false;
        }
        const pending = this.pendingRpc.get(body?.id);
        if (!pending) return false;
        pending.resolve(body);
        return true;
    }

    /**
     * Waits for the response with this id; call it before the request is sent.
     * Throws synchronously when the id is already pending or the connection is
     * closed, so the caller never sends a request nobody will collect.
     */
    awaitRpc(id, ms) {
        if (this.pendingRpc.has(id)) throw new Error(`an rpc with id ${id} is already pending on this connection`);
        if (this.closedFlag) throw new Error('connection closed while waiting for a response');
        return new Promise((resolve, reject) => {
            const settle = (fn) => (value) => {
                clearTimeout(timer);
                this.pendingRpc.delete(id);
                fn(value);
            };
            const timer = setTimeout(settle(reject), ms, new Error(`no response to rpc ${id} within ${ms} ms`));
            this.pendingRpc.set(id, { resolve: settle(resolve), reject: settle(reject) });
        });
    }

    static connect(port) {
        return new Promise((resolve, reject) => {
            const socket = connect({ host: '127.0.0.1', port });
            socket.once('connect', () => resolve(new FrameClient(socket)));
            socket.once('error', reject);
        });
    }

    pump() {
        while (this.waiters.length > 0 && this.frames.length > 0) {
            this.waiters.shift().resolve(this.frames.shift());
        }
        if (this.closedFlag) this.waiters.splice(0).forEach((w) => w.resolve(null));
    }

    /** The next frame, or null once the socket is closed and drained. */
    next(ms = 5000) {
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error(`no frame within ${ms} ms`)), ms);
            this.waiters.push({ resolve: (f) => { clearTimeout(timer); resolve(f); } });
            this.pump();
        });
    }

    send(type, payload = '') {
        const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf-8');
        const head = Buffer.alloc(5);
        head.writeUInt32LE(body.length + 1, 0);
        head[4] = type;
        this.socket.write(Buffer.concat([head, body]));
    }

    sendRaw(bytes) {
        this.socket.write(bytes);
    }

    sendJson(type, value) {
        this.send(type, JSON.stringify(value));
    }

    /** Resolves true when the daemon closes the connection within `ms`. */
    closedWithin(ms) {
        if (this.closedFlag) return Promise.resolve(true);
        return new Promise((resolve) => {
            const timer = setTimeout(() => resolve(false), ms);
            this.closeWaiters.push(() => { clearTimeout(timer); resolve(true); });
        });
    }

    close() {
        this.socket.destroy();
    }
}

/**
 * Runs the relay side of the handshake. `tweak` bends one step to build a
 * hostile relay: `macKey`, `macChallenge` (the bytes the MAC covers instead of
 * the real CHALLENGE), `authText` (the exact AUTH bytes sent), `relayNonce`.
 * Resolves with everything seen, and whether the daemon's MAC verified.
 */
export async function authenticate(client, key, { tweak = {}, expectInstance } = {}) {
    const challengeFrame = await client.next();
    if (!challengeFrame || challengeFrame.type !== TYPE.CHALLENGE) {
        return { challengeFrame, ok: false };
    }
    const challengeRaw = Buffer.from(challengeFrame.payload);
    const challenge = JSON.parse(challengeRaw.toString('utf-8'));
    if (expectInstance !== undefined && challenge.instance !== expectInstance) {
        return { challenge, challengeRaw, ok: false, instanceMismatch: true };
    }
    const relayNonce = tweak.relayNonce ?? randomBytes(32).toString('base64url');
    const macOver = tweak.macChallenge ?? challengeRaw;
    const relayMac = mac(tweak.macKey ?? key, 'relay', [challenge.daemon_nonce, relayNonce, hash(macOver), '1', '1']);
    const authRaw = tweak.authText !== undefined
        ? Buffer.from(typeof tweak.authText === 'function' ? tweak.authText(relayNonce, relayMac) : tweak.authText, 'utf-8')
        : Buffer.from(JSON.stringify({ proto_min: 1, proto_max: 1, relay_nonce: relayNonce, mac: relayMac }), 'utf-8');
    client.send(TYPE.AUTH, authRaw);
    const reply = await client.next();
    if (!reply || reply.type !== TYPE.AUTH_OK) return { challenge, challengeRaw, authRaw, reply, ok: false };
    const authOk = JSON.parse(reply.payload.toString('utf-8'));
    const expected = mac(key, 'daemon', [relayNonce, challenge.daemon_nonce, hash(challengeRaw), hash(authRaw), String(authOk.proto)]);
    return { challenge, challengeRaw, authRaw, relayNonce, authOk, ok: authOk.mac === expected, reply };
}

export const helloBody = (state, extra = {}) => ({
    proto: 1,
    relay_version: 'test',
    pid: process.pid,
    code_root: state.code_root,
    cwd: process.cwd(),
    tools_disable: null,
    ...extra,
});

/** Authenticates and opens a session. Resolves with the client and the WELCOME body. */
export async function openSession(daemon, { hello = {} } = {}) {
    const client = await FrameClient.connect(daemon.state.port);
    const auth = await authenticate(client, daemon.key, { expectInstance: daemon.state.instance });
    if (!auth.ok) throw new Error('handshake failed');
    client.sendJson(TYPE.HELLO, helloBody(daemon.state, hello));
    const reply = await client.next();
    if (!reply || reply.type !== TYPE.WELCOME) {
        throw new Error(`no WELCOME: ${reply ? `type ${reply.type} ${reply.payload}` : 'closed'}`);
    }
    return { client, welcome: JSON.parse(reply.payload.toString('utf-8')) };
}

/** One CONTROL request on a fresh authenticated connection. */
export async function control(daemon, op, { key = daemon.key } = {}) {
    const client = await FrameClient.connect(daemon.state.port);
    try {
        const auth = await authenticate(client, key, { expectInstance: daemon.state.instance });
        if (!auth.ok) return { authenticated: false };
        client.sendJson(TYPE.CONTROL, { op });
        const reply = await client.next();
        return {
            authenticated: true,
            type: reply?.type,
            body: reply ? JSON.parse(reply.payload.toString('utf-8')) : null,
        };
    } finally {
        client.close();
    }
}

/** One JSON-RPC request over a session; resolves with the matching response. */
export async function rpc(client, message, ms = 10000) {
    const response = client.awaitRpc(message.id, ms);
    client.sendJson(TYPE.MCP, { jsonrpc: '2.0', ...message });
    return response;
}

export const INITIALIZE = (id) => ({
    id,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '0' } },
});
