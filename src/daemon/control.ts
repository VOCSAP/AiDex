/**
 * Client side of CONTROL requests: `daemon status` and `daemon stop` prove the
 * shared key to the daemon like a relay does, then send one request.
 */

import { spawnSync } from 'child_process';
import { connect, type Socket } from 'net';
import { daemonMac, loadKey, macEquals, newNonce, relayMac } from './auth.js';
import {
    FrameReader,
    FrameType,
    MAX_PAYLOAD,
    PROTO_MAX,
    PROTO_MIN,
    encodeFrame,
    encodeJson,
    type Frame,
} from './protocol.js';
import {
    canonicalCodeRoot,
    keyPath,
    ownBuildDir,
    readStateFile,
    removeOwnStateFile,
    stateFilePath,
} from './state-file.js';

export type ControlOp = 'status' | 'stop';

/** The daemon of this build is not running, or is not the one the state file names. */
export class DaemonUnavailable extends Error {}

/** The daemon accepted the connection and then stopped answering. */
export class SilentDaemon extends DaemonUnavailable {}

const CONNECT_MS = 2000;
const REPLY_MS = 5000;
/** Tolerance between `started_at_ms` and the creation time of the process the state file names. */
const START_TOLERANCE_MS = 2000;

function frameStream(socket: Socket) {
    const reader = new FrameReader();
    const frames: Frame[] = [];
    let waiting: { resolve: (f: Frame) => void; reject: (e: Error) => void } | undefined;
    let ended: Error | undefined;

    const flush = () => {
        if (waiting && frames.length > 0) {
            const w = waiting;
            waiting = undefined;
            w.resolve(frames.shift()!);
        } else if (waiting && ended) {
            const w = waiting;
            waiting = undefined;
            w.reject(ended);
        }
    };
    socket.on('data', (chunk) => {
        try {
            frames.push(...reader.push(chunk));
        } catch (err) {
            ended = err as Error;
            socket.destroy();
        }
        flush();
    });
    socket.on('error', (err) => {
        ended = err;
        flush();
    });
    socket.on('close', () => {
        ended ??= new DaemonUnavailable('the daemon closed the connection');
        flush();
    });

    return {
        setMaxPayload(n: number) {
            reader.maxPayload = n;
        },
        next(ms: number): Promise<Frame> {
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    waiting = undefined;
                    reject(new SilentDaemon(`no answer from the daemon within ${ms} ms`));
                }, ms);
                waiting = {
                    resolve: (f) => { clearTimeout(timer); resolve(f); },
                    reject: (e) => { clearTimeout(timer); reject(e); },
                };
                flush();
            });
        },
    };
}

/** Creation time of a process in milliseconds since 1970, or null when it cannot be read. */
function processStartMs(pid: number): number | null {
    if (!Number.isInteger(pid) || pid <= 0) return null;
    if (process.platform === 'win32') {
        const r = spawnSync('powershell.exe', [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            `[DateTimeOffset]::new((Get-Process -Id ${pid} -ErrorAction Stop).StartTime).ToUnixTimeMilliseconds()`,
        ], { encoding: 'utf-8', timeout: 15000, windowsHide: true });
        const ms = Number(r.stdout.trim());
        return r.status === 0 && Number.isFinite(ms) ? ms : null;
    }
    const r = spawnSync('ps', ['-o', 'etimes=', '-p', String(pid)], { encoding: 'utf-8', timeout: 5000 });
    const seconds = Number(r.stdout.trim());
    return r.status === 0 && Number.isFinite(seconds) ? Date.now() - seconds * 1000 : null;
}

/**
 * Asks the daemon to stop. A daemon that stays silent for `replyMs` is
 * terminated instead, but only when the process holding its pid was created
 * when the state file says it was: a reused pid is left alone.
 */
export async function stopDaemon(buildDir: string, replyMs: number = REPLY_MS): Promise<{ how: 'requested' | 'terminated'; pid?: number }> {
    try {
        await controlRequest('stop', buildDir, replyMs);
        return { how: 'requested' };
    } catch (err) {
        if (!(err instanceof SilentDaemon)) throw err;
        const path = stateFilePath(canonicalCodeRoot(buildDir));
        const state = readStateFile(path);
        if (state === null) throw err;
        const created = processStartMs(state.pid);
        if (created === null || Math.abs(created - state.started_at_ms) > START_TOLERANCE_MS) {
            throw new DaemonUnavailable(
                `the daemon (pid ${state.pid}) does not answer and was left running: `
                + `its creation time ${created ?? 'is unreadable'} does not match the state file (${state.started_at_ms})`,
            );
        }
        process.kill(state.pid);
        removeOwnStateFile(path, { pid: state.pid, instance: state.instance });
        return { how: 'terminated', pid: state.pid };
    }
}

/** `daemon status` and `daemon stop`: prints the answer and returns the exit code. */
export async function runControlCommand(op: ControlOp): Promise<number> {
    try {
        if (op === 'stop') {
            const result = await stopDaemon(ownBuildDir());
            console.log(result.how === 'terminated' ? `the daemon did not answer: pid ${result.pid} terminated` : 'the daemon is stopping');
        } else {
            console.log(JSON.stringify(await controlRequest('status', ownBuildDir()), null, 2));
        }
        return 0;
    } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        return 1;
    }
}

/** Sends one CONTROL request to the daemon whose code root is `buildDir`. */
export async function controlRequest(
    op: ControlOp,
    buildDir: string,
    replyMs: number = REPLY_MS,
): Promise<Record<string, unknown>> {
    const codeRoot = canonicalCodeRoot(buildDir);
    const state = readStateFile(stateFilePath(codeRoot));
    if (state === null) throw new DaemonUnavailable('no state file: the daemon is not running');
    let key: Buffer;
    try {
        key = loadKey(keyPath());
    } catch (err) {
        throw new DaemonUnavailable(`cannot read the shared key: ${(err as Error).message}`);
    }

    const socket = await new Promise<Socket>((resolve, reject) => {
        const s = connect({ host: '127.0.0.1', port: state.port });
        const timer = setTimeout(() => {
            s.destroy();
            reject(new DaemonUnavailable(`no connection to port ${state.port} within ${CONNECT_MS} ms`));
        }, CONNECT_MS);
        s.once('connect', () => {
            clearTimeout(timer);
            resolve(s);
        });
        s.once('error', (err) => {
            clearTimeout(timer);
            reject(new DaemonUnavailable(`port ${state.port} refuses connections: ${err.message}`));
        });
    });
    const stream = frameStream(socket);
    try {
        const challenge = await stream.next(replyMs);
        if (challenge.type !== FrameType.CHALLENGE) throw new DaemonUnavailable('the listener sent no CHALLENGE');
        const offered = JSON.parse(challenge.payload.toString('utf-8')) as { daemon_nonce: string; instance: string };
        if (offered.instance !== state.instance) {
            throw new DaemonUnavailable('the listener is not the instance named by the state file');
        }
        const relayNonce = newNonce();
        const auth = Buffer.from(JSON.stringify({
            proto_min: PROTO_MIN,
            proto_max: PROTO_MAX,
            relay_nonce: relayNonce,
            mac: relayMac(key, {
                daemonNonce: offered.daemon_nonce,
                relayNonce,
                challenge: challenge.payload,
                protoMin: PROTO_MIN,
                protoMax: PROTO_MAX,
            }),
        }), 'utf-8');
        socket.write(encodeFrame(FrameType.AUTH, auth));

        const authOk = await stream.next(replyMs);
        if (authOk.type !== FrameType.AUTH_OK) throw new DaemonUnavailable('the listener refused the authentication');
        const granted = JSON.parse(authOk.payload.toString('utf-8')) as { proto: number; mac: string };
        const expected = daemonMac(key, {
            relayNonce,
            daemonNonce: offered.daemon_nonce,
            challenge: challenge.payload,
            auth,
            proto: granted.proto,
        });
        if (!macEquals(expected, granted.mac)) {
            throw new DaemonUnavailable('the listener did not prove it knows the shared key');
        }
        if (!Number.isInteger(granted.proto) || granted.proto < PROTO_MIN || granted.proto > PROTO_MAX) {
            throw new DaemonUnavailable(
                `the daemon selected protocol ${String(granted.proto)}, this client speaks ${PROTO_MIN}..${PROTO_MAX}`,
            );
        }
        stream.setMaxPayload(MAX_PAYLOAD);

        socket.write(encodeJson(FrameType.CONTROL, { op }));
        const reply = await stream.next(replyMs);
        const body = JSON.parse(reply.payload.toString('utf-8')) as Record<string, unknown>;
        if (reply.type === FrameType.ERROR) {
            throw new Error(`daemon answered ${String(body.code)}: ${String(body.message)}`);
        }
        return body;
    } finally {
        socket.destroy();
    }
}
