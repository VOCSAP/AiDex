/**
 * Mutual authentication of the daemon: the MAC functions against the vectors
 * shared with the relay, the key file, and a real daemon process facing a relay
 * written from the protocol text, honest and hostile.
 */

import { chmodSync, existsSync, readFileSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';

import { BUILD_URL, runProbe } from './helpers/build-probe.js';
import {
    FrameClient,
    TYPE,
    authenticate,
    helloBody,
    makeHome,
    mac,
    removeHome,
    startDaemon,
} from './helpers/daemon-harness.js';

const REPO = join(dirname(fileURLToPath(import.meta.url)), '..');
const VECTORS = join(REPO, 'relay', 'tests', 'vectors', 'auth-v1.json');

const auth = await import(new URL('daemon/auth.js', BUILD_URL).href);

describe('MAC vectors shared with the relay', () => {
    // readFileSync throws when the file is missing: this suite never passes without it.
    const v = JSON.parse(readFileSync(VECTORS, 'utf-8'));
    const key = Buffer.from(v.key_hex, 'hex');
    const wrongKey = Buffer.from(v.wrong_key_hex, 'hex');
    const challenge = Buffer.from(v.challenge_b64, 'base64url');
    const authRaw = Buffer.from(v.auth_b64, 'base64url');

    test('the transcript hashes are those of the exact payload bytes', () => {
        expect(auth.transcriptHash(challenge)).toBe(v.challenge_hash);
        expect(auth.transcriptHash(authRaw)).toBe(v.auth_hash);
    });

    test('the relay MAC matches, and a wrong key gives the other vector', () => {
        const parts = { daemonNonce: v.daemon_nonce, relayNonce: v.relay_nonce, challenge, protoMin: 1, protoMax: 1 };
        expect(auth.relayMac(key, parts)).toBe(v.relay_mac);
        expect(auth.relayMac(wrongKey, parts)).toBe(v.relay_mac_wrong_key);
    });

    test('the daemon MAC matches, and a wrong key gives the other vector', () => {
        const parts = { relayNonce: v.relay_nonce, daemonNonce: v.daemon_nonce, challenge, auth: authRaw, proto: 1 };
        expect(auth.daemonMac(key, parts)).toBe(v.daemon_mac);
        expect(auth.daemonMac(wrongKey, parts)).toBe(v.daemon_mac_wrong_key);
    });

    test('the CHALLENGE and AUTH payloads of the vectors say what the MAC covers', () => {
        const offered = JSON.parse(challenge.toString('utf-8'));
        const answered = JSON.parse(authRaw.toString('utf-8'));
        expect(offered.daemon_nonce).toBe(v.daemon_nonce);
        expect(offered.instance).toBe(v.instance);
        expect(answered.relay_nonce).toBe(v.relay_nonce);
        expect(answered.mac).toBe(v.relay_mac);
    });

    test('a MAC differing by one character is refused', () => {
        const flipped = v.relay_mac.slice(0, -1) + (v.relay_mac.endsWith('A') ? 'B' : 'A');
        expect(auth.macEquals(v.relay_mac, v.relay_mac)).toBe(true);
        expect(auth.macEquals(v.relay_mac, flipped)).toBe(false);
        expect(auth.macEquals(v.relay_mac, undefined)).toBe(false);
        expect(auth.macEquals(v.relay_mac, v.relay_mac + 'x')).toBe(false);
    });
});

describe('the independent relay in the harness agrees with the vectors', () => {
    test('its MAC code reproduces the vector MACs', () => {
        const v = JSON.parse(readFileSync(VECTORS, 'utf-8'));
        const key = Buffer.from(v.key_hex, 'hex');
        const challenge = Buffer.from(v.challenge_b64, 'base64url');
        const h = (b) => auth.transcriptHash(b);
        expect(mac(key, 'relay', [v.daemon_nonce, v.relay_nonce, h(challenge), '1', '1'])).toBe(v.relay_mac);
    });
});

describe('key file', () => {
    let home;
    beforeEach(() => {
        home = makeHome();
    });
    afterEach(() => removeHome(home));

    const keyFile = () => join(home, '.aidex', 'daemon.key');
    const write = (text, mode = 0o600) => {
        writeFileSync(keyFile(), text, { mode });
        chmodSync(keyFile(), mode);
    };

    test('64 hexadecimal characters give 32 bytes, trailing whitespace tolerated', () => {
        const hex = 'ab'.repeat(32);
        write(`${hex}\n`);
        const key = auth.loadKey(keyFile());
        expect(key).toHaveLength(32);
        expect(key.toString('hex')).toBe(hex);
    });

    test.each([
        ['63 characters', 'a'.repeat(63)],
        ['65 characters', 'a'.repeat(65)],
        ['non hexadecimal characters', 'z'.repeat(64)],
        ['empty', ''],
    ])('%s is refused', (_label, text) => {
        write(text);
        expect(() => auth.loadKey(keyFile())).toThrow(/64 hexadecimal/);
    });

    test('a missing file is an error, the daemon never creates the key', () => {
        expect(() => auth.loadKey(keyFile())).toThrow();
        expect(existsSync(keyFile())).toBe(false);
    });

    const posix = process.platform === 'win32' ? test.skip : test;
    posix('a key readable by group or others is refused on POSIX', () => {
        write('ab'.repeat(32), 0o644);
        expect(() => auth.loadKey(keyFile())).toThrow(/rights to group or others/);
    });

    // Skipped on Windows, where the relay guards the access list and the owner.
    posix('a key owned by another user is refused on POSIX', () => {
        write('ab'.repeat(32));
        const real = process.getuid;
        process.getuid = () => real.call(process) + 1;
        try {
            expect(() => auth.loadKey(keyFile())).toThrow(/not owned by the current user/);
        } finally {
            process.getuid = real;
        }
    });
});

describe('the protocol version a daemon grants the control client', () => {
    test('a version outside the range the client speaks is refused after the MAC, a version inside it is served', () => {
        const result = runProbe(`
            import { createHash, createHmac, randomBytes } from 'node:crypto';
            import { mkdirSync, writeFileSync } from 'node:fs';
            import { createServer } from 'node:net';
            import { homedir } from 'node:os';
            import { join } from 'node:path';
            import { fileURLToPath } from 'node:url';

            const base = ${JSON.stringify(new URL('daemon/', BUILD_URL).href)};
            const { controlRequest } = await import(base + 'control.js');
            const { canonicalCodeRoot, stateFilePath, writeStateFile, keyPath } = await import(base + 'state-file.js');
            const buildDir = fileURLToPath(${JSON.stringify(BUILD_URL)}).replace(/[\\/]$/, '');

            const key = randomBytes(32);
            mkdirSync(join(homedir(), '.aidex'), { recursive: true });
            writeFileSync(keyPath(), key.toString('hex'), { mode: 0o600 });

            const frame = (type, text) => {
                const body = Buffer.from(text, 'utf-8');
                const head = Buffer.alloc(5);
                head.writeUInt32LE(body.length + 1, 0);
                head[4] = type;
                return Buffer.concat([head, body]);
            };
            const mac = (parts) => createHmac('sha256', key).update(['aidex-daemon-v1', 'daemon', ...parts].join('|')).digest('base64url');
            const sha = (bytes) => createHash('sha256').update(bytes).digest('base64url');

            let granted = 1;
            const instance = randomBytes(32).toString('base64url');
            const server = createServer((socket) => {
                const daemonNonce = randomBytes(32).toString('base64url');
                const challenge = Buffer.from(JSON.stringify({ proto_min: 1, proto_max: 1, daemon_nonce: daemonNonce, instance }));
                socket.write(frame(0x01, challenge.toString('utf-8')));
                let pending = Buffer.alloc(0);
                let step = 0;
                socket.on('data', (chunk) => {
                    pending = Buffer.concat([pending, chunk]);
                    while (pending.length >= 5 && pending.length >= 4 + pending.readUInt32LE(0)) {
                        const length = pending.readUInt32LE(0);
                        const type = pending[4];
                        const payload = pending.subarray(5, 4 + length);
                        pending = pending.subarray(4 + length);
                        step += 1;
                        if (step === 1) {
                            const relayNonce = JSON.parse(payload.toString('utf-8')).relay_nonce;
                            const answer = mac([relayNonce, daemonNonce, sha(challenge), sha(payload), String(granted)]);
                            socket.write(frame(0x03, JSON.stringify({ proto: granted, mac: answer })));
                        } else if (type === 0x20) {
                            socket.write(frame(0x20, JSON.stringify({ served: true })));
                        }
                    }
                });
            });
            await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
            writeStateFile(stateFilePath(canonicalCodeRoot(buildDir)), {
                pid: process.pid, started_at_ms: Date.now(), instance, port: server.address().port,
                code_root: canonicalCodeRoot(buildDir), build_id: 'probe', proto_min: 1, proto_max: 1,
            });

            const attempt = async (proto) => {
                granted = proto;
                try {
                    return { ok: await controlRequest('status', buildDir, 3000) };
                } catch (err) {
                    return { error: err.message };
                }
            };
            const results = { inside: await attempt(1), above: await attempt(2), below: await attempt(0) };
            console.log('PROBE_RESULT ' + JSON.stringify(results));
            process.exit(0);
        `);
        expect(result.inside).toEqual({ ok: { served: true } });
        expect(result.above.error).toMatch(/selected protocol 2/);
        expect(result.below.error).toMatch(/selected protocol 0/);
    }, 60000);
});

describe('a daemon process facing a relay', () => {
    let home;
    let daemon;

    beforeAll(async () => {
        home = makeHome();
        daemon = await startDaemon(home);
    }, 30000);

    afterAll(async () => {
        await daemon.stop();
        removeHome(home);
    });

    const connect = () => FrameClient.connect(daemon.state.port);

    test('an honest relay authenticates, the daemon proves the key, and a session opens', async () => {
        const client = await connect();
        const result = await authenticate(client, daemon.key, { expectInstance: daemon.state.instance });
        expect(result.ok).toBe(true);
        expect(result.authOk.proto).toBe(1);
        client.sendJson(TYPE.HELLO, helloBody(daemon.state));
        const welcome = await client.next();
        expect(welcome.type).toBe(TYPE.WELCOME);
        const body = JSON.parse(welcome.payload.toString('utf-8'));
        expect(typeof body.session_id).toBe('string');
        expect(body.build_id).toBe(daemon.state.build_id);
        expect(Object.keys(body.global_env).sort()).toEqual(['AIDEX_INIT_SUCCESS_MODE', 'AIDEX_LLM_MODEL', 'AIDEX_SUCCESS_MODE']);
        client.close();
    });

    test('the CHALLENGE carries the instance published in the state file, and 32-byte nonces', async () => {
        const client = await connect();
        const first = await client.next();
        const challenge = JSON.parse(first.payload.toString('utf-8'));
        expect(challenge.instance).toBe(daemon.state.instance);
        expect(Buffer.from(challenge.instance, 'base64url')).toHaveLength(32);
        expect(Buffer.from(challenge.daemon_nonce, 'base64url')).toHaveLength(32);
        expect(challenge.proto_min).toBe(1);
        expect(challenge.proto_max).toBe(1);
        client.close();
    });

    test('every connection gets a fresh daemon nonce', async () => {
        const a = await connect();
        const b = await connect();
        const na = JSON.parse((await a.next()).payload.toString('utf-8')).daemon_nonce;
        const nb = JSON.parse((await b.next()).payload.toString('utf-8')).daemon_nonce;
        expect(na).not.toBe(nb);
        a.close();
        b.close();
    });

    test('the daemon MAC covers the AUTH bytes as received, not a re-serialisation', async () => {
        const client = await connect();
        const result = await authenticate(client, daemon.key, {
            tweak: {
                authText: (relayNonce, relayMac) =>
                    `{ "mac" : "${relayMac}",\n  "proto_max": 1, "relay_nonce": "${relayNonce}",  "proto_min": 1 }`,
            },
        });
        expect(result.ok).toBe(true);
        client.close();
    });

    const refused = async (tweak) => {
        const client = await connect();
        const result = await authenticate(client, daemon.key, { tweak });
        const closed = await client.closedWithin(3000);
        client.close();
        return { result, closed };
    };

    test('a MAC under another key gets no AUTH_OK and a closed connection', async () => {
        const { result, closed } = await refused({ macKey: Buffer.alloc(32, 9) });
        expect(result.authOk).toBeUndefined();
        expect(result.reply).toBeNull();
        expect(closed).toBe(true);
    });

    test('a MAC over a truncated CHALLENGE gets no AUTH_OK', async () => {
        const client = await connect();
        const first = await client.next();
        const full = Buffer.from(first.payload);
        // Replay the same connection's CHALLENGE through a relay that signs only its first half.
        const challenge = JSON.parse(full.toString('utf-8'));
        const nonce = Buffer.alloc(32, 5).toString('base64url');
        const truncated = full.subarray(0, Math.floor(full.length / 2));
        const forged = mac(daemon.key, 'relay', [challenge.daemon_nonce, nonce, auth.transcriptHash(truncated), '1', '1']);
        client.sendJson(TYPE.AUTH, { proto_min: 1, proto_max: 1, relay_nonce: nonce, mac: forged });
        expect(await client.next()).toBeNull();
        expect(await client.closedWithin(3000)).toBe(true);
        client.close();
    });

    test('an AUTH replayed from an earlier connection is refused', async () => {
        const first = await connect();
        const done = await authenticate(first, daemon.key);
        expect(done.ok).toBe(true);
        first.close();

        const second = await connect();
        await second.next();
        second.send(TYPE.AUTH, done.authRaw);
        expect(await second.next()).toBeNull();
        expect(await second.closedWithin(3000)).toBe(true);
        second.close();
    });

    test('a relay nonce that is not 32 bytes of base64url is refused even with a valid MAC', async () => {
        const { result, closed } = await refused({ relayNonce: 'short' });
        expect(result.authOk).toBeUndefined();
        expect(closed).toBe(true);
    });

    test('a first frame other than AUTH closes the connection', async () => {
        const client = await connect();
        await client.next();
        client.sendJson(TYPE.HELLO, helloBody(daemon.state));
        expect(await client.next()).toBeNull();
        expect(await client.closedWithin(3000)).toBe(true);
        client.close();
    });

    test('a CONTROL request before authentication is not answered', async () => {
        const client = await connect();
        await client.next();
        client.sendJson(TYPE.CONTROL, { op: 'status' });
        expect(await client.next()).toBeNull();
        expect(await client.closedWithin(3000)).toBe(true);
        client.close();
    });

    test('a length above 64 KiB before authentication closes the connection on the header alone', async () => {
        const client = await connect();
        await client.next();
        const head = Buffer.alloc(5);
        head.writeUInt32LE(64 * 1024 + 2, 0);
        head[4] = TYPE.AUTH;
        client.sendRaw(head);
        expect(await client.closedWithin(3000)).toBe(true);
        client.close();
    });

    test('a protocol range the daemon does not speak is answered proto_mismatch after the MAC checks out', async () => {
        const client = await connect();
        const first = await client.next();
        const full = Buffer.from(first.payload);
        const challenge = JSON.parse(full.toString('utf-8'));
        const nonce = Buffer.alloc(32, 6).toString('base64url');
        const offered = mac(daemon.key, 'relay', [challenge.daemon_nonce, nonce, auth.transcriptHash(full), '2', '3']);
        client.sendJson(TYPE.AUTH, { proto_min: 2, proto_max: 3, relay_nonce: nonce, mac: offered });
        const reply = await client.next();
        expect(reply.type).toBe(TYPE.ERROR);
        expect(JSON.parse(reply.payload.toString('utf-8')).code).toBe('proto_mismatch');
        client.close();
    });
});
