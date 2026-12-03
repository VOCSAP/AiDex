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
    drainingFilePaths,
    keyPath,
    ownBuildDir,
    readStateFile,
    removeOwnStateFile,
    stateFilePath,
    type DaemonState,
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
        const ms = Number((r.stdout ?? '').trim());
        return r.status === 0 && Number.isFinite(ms) ? ms : null;
    }
    const r = spawnSync('ps', ['-o', 'etimes=', '-p', String(pid)], { encoding: 'utf-8', timeout: 5000 });
    const seconds = Number((r.stdout ?? '').trim());
    return r.status === 0 && Number.isFinite(seconds) ? Date.now() - seconds * 1000 : null;
}

/** Whether a process created at `created` is the one that wrote `state`, and not another holding its pid. */
function wroteState(created: number | null, state: DaemonState): boolean {
    return created !== null && Math.abs(created - state.started_at_ms) <= START_TOLERANCE_MS;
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
        if (!wroteState(created, state)) {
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
export async function runControlCommand(op: ControlOp, force = false): Promise<number> {
    try {
        console.log(op === 'stop'
            ? await stopReport(ownBuildDir(), force)
            : JSON.stringify(await statusReport(ownBuildDir()), null, 2));
        return 0;
    } catch (err) {
        console.error(err instanceof Error ? err.message : String(err));
        return 1;
    }
}

/**
 * Stops the daemon that takes sessions and the retired ones; `force` terminates
 * instead every daemon recorded beside it. With nothing to stop, those already
 * stopping are reported and left alone.
 */
async function stopReport(buildDir: string, force: boolean): Promise<string> {
    // They go first: the daemon stopped below becomes one of them, and its calls are left to finish.
    const others = force ? [] : await drainingReplies(buildDir);
    const done = force
        ? terminateDraining(buildDir).map((pid) => `terminated the stopping daemon pid ${pid}`)
        : await stopRetired(others);
    try {
        const result = await stopDaemon(buildDir);
        const again = force ? '; if it does not exit, run `daemon stop --force` again once it is listed as stopping' : '';
        const stopped = result.how === 'terminated' ? `the daemon did not answer: pid ${result.pid} terminated` : `the daemon is stopping${again}`;
        return [...done, stopped].join('\n');
    } catch (err) {
        if (done.length > 0) return [...done, (err as Error).message].join('\n');
        if (force || readStateFile(stateFilePath(canonicalCodeRoot(buildDir))) !== null) throw err;
        const stopping = others.filter((reply) => !awaitsSessions(reply));
        if (stopping.length === 0) throw err;
        return `the daemon is already stopping: ${stopping.map(describeDraining).join('; ')}. \`daemon stop --force\` terminates it`;
    }
}

/** A retired daemon nobody asked to stop yet: it goes only once its sessions close. */
function awaitsSessions(reply: Record<string, unknown>): boolean {
    return reply.retired === true && reply.stopping === undefined;
}

/** Asks the retired daemons among `replies` to stop; returns what to report of those that took it. */
async function stopRetired(replies: Array<Record<string, unknown>>): Promise<string[]> {
    const asked: string[] = [];
    for (const reply of replies.filter(awaitsSessions)) {
        try {
            // A status reply names the port and the instance, which is what a request needs.
            await send('stop', reply as unknown as DaemonState, REPLY_MS);
            asked.push(`the retired daemon pid ${reply.pid} is stopping`);
        } catch (err) {
            console.error(`cannot stop the retired daemon pid ${reply.pid}: ${(err as Error).message}`);
        }
    }
    return asked;
}

function describeDraining(reply: Record<string, unknown>): string {
    if (reply.answering === false) return `pid ${reply.pid} does not answer`;
    const { finishing } = reply.stopping as { finishing: Array<{ tool: string; path: string | null }> };
    return `pid ${reply.pid} finishes ${finishing.map((c) => `${c.tool} of ${c.path}`).join(', ')}`;
}

/** Terminates each stopping daemon whose pid still belongs to the process that wrote its record; returns those pids. */
function terminateDraining(buildDir: string): number[] {
    const terminated: number[] = [];
    for (const path of drainingFilePaths(canonicalCodeRoot(buildDir))) {
        const state = readStateFile(path);
        if (state === null) continue;
        if (isAlive(state.pid)) {
            const created = processStartMs(state.pid);
            if (created === null) {
                console.error(`pid ${state.pid} was left running: its creation time is unreadable`);
                continue;
            }
            if (wroteState(created, state)) {
                process.kill(state.pid);
                terminated.push(state.pid);
            }
        }
        removeOwnStateFile(path, state);
    }
    return terminated;
}

/** The daemon that takes sessions, with the stopping ones under `draining` when there are any. */
async function statusReport(buildDir: string): Promise<Record<string, unknown>> {
    let running: Record<string, unknown> | undefined;
    let unavailable: unknown;
    try {
        running = await controlRequest('status', buildDir);
    } catch (err) {
        if (!(err instanceof DaemonUnavailable)) throw err;
        unavailable = err;
    }
    // A daemon on its way out is recorded a moment before its state file goes.
    const draining = (await drainingReplies(buildDir)).filter((reply) => running === undefined || reply.instance !== running.instance);
    if (draining.length === 0) {
        if (running === undefined) throw unavailable;
        return running;
    }
    return running === undefined ? { ok: true, running: false, draining } : { ...running, draining };
}

function isAlive(pid: number): boolean {
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return (err as NodeJS.ErrnoException).code === 'EPERM';
    }
}

/**
 * What each stopping daemon of this build answers to `status`; one that does not
 * answer is listed by its pid. The record of a process that is gone, or whose
 * pid now belongs to another one, is removed.
 */
async function drainingReplies(buildDir: string): Promise<Array<Record<string, unknown>>> {
    const replies: Array<Record<string, unknown>> = [];
    for (const path of drainingFilePaths(canonicalCodeRoot(buildDir))) {
        try {
            const state = readStateFile(path);
            if (state === null) continue;
            if (!isAlive(state.pid)) {
                removeOwnStateFile(path, state);
                continue;
            }
            try {
                replies.push(await send('status', state, REPLY_MS));
            } catch (err) {
                const created = processStartMs(state.pid);
                if (created !== null && !wroteState(created, state)) removeOwnStateFile(path, state);
                else replies.push({ pid: state.pid, answering: false, error: (err as Error).message });
            }
        } catch (err) {
            console.error(`cannot use the record of a stopping daemon (${path}): ${(err as Error).message}`);
        }
    }
    return replies;
}

/** Sends one CONTROL request to the daemon whose code root is `buildDir`. */
export async function controlRequest(
    op: ControlOp,
    buildDir: string,
    replyMs: number = REPLY_MS,
): Promise<Record<string, unknown>> {
    const state = readStateFile(stateFilePath(canonicalCodeRoot(buildDir)));
    if (state === null) throw new DaemonUnavailable('no state file: the daemon is not running');
    return send(op, state, replyMs);
}

/** Proves the shared key to the daemon `state` names, then sends it one CONTROL request. */
async function send(op: ControlOp, state: DaemonState, replyMs: number): Promise<Record<string, unknown>> {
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
