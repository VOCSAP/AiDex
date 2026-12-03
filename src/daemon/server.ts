/**
 * The daemon's TCP listener: handshake, sessions, control requests, and the
 * state file that tells relays where to connect.
 */

import { randomBytes } from 'crypto';
import { createServer, type Server as NetServer, type Socket } from 'net';
import { pendingBackground } from '../commands/background-tasks.js';
import { daemonMac, isNonce, macEquals, newNonce, relayMac } from './auth.js';
import {
    FrameReader,
    FrameType,
    MAX_PAYLOAD,
    PROTO_MAX,
    PROTO_MIN,
    ProtocolError,
    encodeFrame,
    encodeJson,
    type ErrorCode,
    type Frame,
} from './protocol.js';
import type { FinishingCall } from './pool.js';
import type { Router } from './router.js';
import { MAX_IN_FLIGHT, Session, parseHello } from './session.js';
import { namesAnotherDaemon, removeOwnStateFile, writeStateFile, type DaemonState } from './state-file.js';

export interface DaemonLimits {
    sessions: number;
    preAuthConnections: number;
    handshakeMs: number;
    inFlight: number;
    drainMs: number;
    /** Delay before the first look at who the state file names, then between looks. */
    ownerFirstCheckMs: number;
    ownerCheckMs: number;
}

export const DEFAULT_LIMITS: DaemonLimits = {
    sessions: 64,
    preAuthConnections: 16,
    handshakeMs: 9000,
    inFlight: MAX_IN_FLIGHT,
    drainMs: 10000,
    ownerFirstCheckMs: 2000,
    ownerCheckMs: 30000,
};

export interface DaemonServerOptions {
    key: Buffer;
    codeRoot: string;
    buildId: string;
    statePath: string;
    startedAtMs: number;
    router: Router;
    /** Fields added to the status reply, for what the server does not own (workers). */
    extraStatus?: () => Record<string, unknown> | Promise<Record<string, unknown>>;
    limits?: Partial<DaemonLimits>;
    /** Called after a CONTROL stop request has been answered. */
    onStopRequested?: () => void;
    /** Called once the state file named another daemon and the last session has closed since. */
    onRetired?: () => void;
    /** The calls a stop waits for. While there are any, a draining daemon keeps answering CONTROL. */
    finishing?: () => FinishingCall[];
    /** Where a daemon that takes no new session records itself: once retired, or while a drain waits for them. */
    drainingPath?: string;
}

export interface DaemonServer {
    readonly port: number;
    readonly instance: string;
    sessionCount(): number;
    preAuthCount(): number;
    /** Removes the state file, takes no new session, lets calls in flight finish, then closes every session. */
    drain(): Promise<void>;
    /** Drains, stops listening and closes every connection. */
    close(): Promise<void>;
}

const GLOBAL_ENV_NAMES = ['AIDEX_SUCCESS_MODE', 'AIDEX_INIT_SUCCESS_MODE', 'AIDEX_LLM_MODEL'] as const;

function globalEnv(): Record<string, string | null> {
    return Object.fromEntries(GLOBAL_ENV_NAMES.map((name) => [name, process.env[name] ?? null]));
}

type Stage = 'auth' | 'hello' | 'session' | 'control' | 'closed';

export async function startDaemonServer(options: DaemonServerOptions): Promise<DaemonServer> {
    const limits: DaemonLimits = { ...DEFAULT_LIMITS, ...options.limits };
    const instance = randomBytes(32).toString('base64url');
    const sessions = new Map<string, Session>();
    const connections = new Set<Conn>();
    let preAuth = 0;
    let shuttingDown = false;
    let stoppingSince = 0;
    let retired = false;
    let noSessionLeft: (() => void) | undefined;
    let ownerCheck: NodeJS.Timeout | undefined;
    let state: DaemonState;

    class Conn {
        stage: Stage = 'auth';
        session?: Session;
        private readonly reader = new FrameReader();
        private readonly daemonNonce = newNonce();
        private challengeRaw: Buffer;
        private authRaw?: Buffer;
        private proto = PROTO_MIN;
        private countedPreAuth = true;
        private readonly timer: NodeJS.Timeout;
        private finish!: () => void;
        readonly done = new Promise<void>((resolve) => {
            this.finish = resolve;
        });

        constructor(private readonly socket: Socket) {
            connections.add(this);
            preAuth += 1;
            socket.setNoDelay(true);
            socket.on('data', (chunk) => this.onData(chunk));
            socket.on('error', () => socket.destroy());
            socket.on('close', () => this.onClose());
            this.timer = setTimeout(() => socket.destroy(), limits.handshakeMs);
            this.challengeRaw = Buffer.from(JSON.stringify({
                proto_min: PROTO_MIN,
                proto_max: PROTO_MAX,
                daemon_nonce: this.daemonNonce,
                instance,
            }), 'utf-8');
            this.write(encodeFrame(FrameType.CHALLENGE, this.challengeRaw));
        }

        private write(data: Buffer): void {
            if (!this.socket.destroyed) this.socket.write(data);
        }

        private sendFrame(type: number, payload?: string): void {
            this.write(encodeFrame(type, payload));
        }

        private refuse(code: ErrorCode, message: string): void {
            this.stage = 'closed';
            this.write(encodeJson(FrameType.ERROR, { code, message }));
            this.socket.end();
        }

        private onData(chunk: Buffer): void {
            let frames: Frame[];
            try {
                frames = this.reader.push(chunk);
            } catch (err) {
                if (!(err instanceof ProtocolError)) throw err;
                this.socket.destroy();
                return;
            }
            for (const frame of frames) {
                if (this.stage === 'closed') return;
                this.onFrame(frame);
            }
        }

        private onFrame(frame: Frame): void {
            switch (this.stage) {
                case 'auth':
                    this.onAuth(frame);
                    return;
                case 'hello':
                    this.onFirstFrame(frame);
                    return;
                case 'session':
                    if (frame.type === FrameType.BYE) {
                        this.socket.end();
                        return;
                    }
                    this.session?.handleFrame(frame);
                    return;
                default:
                    return;
            }
        }

        private onAuth(frame: Frame): void {
            if (frame.type !== FrameType.AUTH) {
                this.socket.destroy();
                return;
            }
            let auth: Record<string, unknown>;
            try {
                const parsed: unknown = JSON.parse(frame.payload.toString('utf-8'));
                if (typeof parsed !== 'object' || parsed === null) throw new Error('not an object');
                auth = parsed as Record<string, unknown>;
            } catch {
                this.socket.destroy();
                return;
            }
            const { relay_nonce: relayNonce, proto_min: protoMin, proto_max: protoMax } = auth;
            if (!isNonce(relayNonce) || !Number.isInteger(protoMin) || !Number.isInteger(protoMax)) {
                this.socket.destroy();
                return;
            }
            const expected = relayMac(options.key, {
                daemonNonce: this.daemonNonce,
                relayNonce,
                challenge: this.challengeRaw,
                protoMin: protoMin as number,
                protoMax: protoMax as number,
            });
            if (!macEquals(expected, auth.mac)) {
                this.socket.destroy();
                return;
            }
            const proto = Math.min(PROTO_MAX, protoMax as number);
            if (proto < PROTO_MIN || proto < (protoMin as number)) {
                this.refuse('proto_mismatch', `daemon speaks ${PROTO_MIN}..${PROTO_MAX}`);
                return;
            }
            this.authRaw = frame.payload;
            this.proto = proto;
            this.sendFrame(FrameType.AUTH_OK, JSON.stringify({
                proto,
                mac: daemonMac(options.key, {
                    relayNonce,
                    daemonNonce: this.daemonNonce,
                    challenge: this.challengeRaw,
                    auth: this.authRaw,
                    proto,
                }),
            }));
            this.leavePreAuth();
            this.reader.maxPayload = MAX_PAYLOAD;
            this.stage = 'hello';
        }

        private onFirstFrame(frame: Frame): void {
            if ((shuttingDown || retired) && frame.type !== FrameType.CONTROL) {
                this.refuse('shutting_down', 'daemon is shutting down');
                return;
            }
            if (frame.type === FrameType.HELLO) {
                this.onHello(frame);
            } else if (frame.type === FrameType.CONTROL) {
                this.onControl(frame);
            } else {
                this.refuse('hello_invalid', `expected HELLO, got frame type ${frame.type}`);
            }
        }

        private onHello(frame: Frame): void {
            const result = parseHello(frame.payload, { proto: this.proto, codeRoot: options.codeRoot });
            if (!result.ok) {
                this.refuse(result.code, result.message);
                return;
            }
            if (sessions.size >= limits.sessions) {
                this.refuse('session_limit', `${limits.sessions} sessions are open`);
                return;
            }
            const id = randomBytes(8).toString('hex');
            const session = new Session(id, result.hello, (type, payload) => this.sendFrame(type, payload), options.router, limits.inFlight);
            sessions.set(id, session);
            this.session = session;
            this.stage = 'session';
            clearTimeout(this.timer);
            session.open().then(
                () => this.sendFrame(FrameType.WELCOME, JSON.stringify({
                    session_id: id,
                    build_id: options.buildId,
                    global_env: globalEnv(),
                })),
                () => this.socket.destroy(),
            );
        }

        private onControl(frame: Frame): void {
            let op: unknown;
            try {
                op = (JSON.parse(frame.payload.toString('utf-8')) as { op?: unknown }).op;
            } catch {
                op = undefined;
            }
            if (op !== 'status' && op !== 'stop') {
                this.refuse('control_invalid', 'CONTROL op must be "status" or "stop"');
                return;
            }
            this.stage = 'control';
            clearTimeout(this.timer);
            const answer = (reply: Record<string, unknown>) => {
                if (this.stage === 'closed') return;
                this.write(encodeJson(FrameType.CONTROL, reply));
                this.socket.end();
            };
            if (op === 'status') {
                void status().then(
                    (body) => answer({ ok: true, ...body }),
                    (err: Error) => answer({ ok: false, error: err.message }),
                );
                return;
            }
            answer({ ok: true, stopping: true });
            options.onStopRequested?.();
        }

        private leavePreAuth(): void {
            if (this.countedPreAuth) {
                this.countedPreAuth = false;
                preAuth -= 1;
            }
        }

        get idle(): boolean {
            return this.stage !== 'session' || (this.session?.inFlight ?? 0) === 0;
        }

        end(): void {
            this.socket.end();
        }

        destroy(): void {
            this.socket.destroy();
        }

        private onClose(): void {
            this.stage = 'closed';
            clearTimeout(this.timer);
            this.leavePreAuth();
            connections.delete(this);
            this.finish();
            if (this.session) {
                sessions.delete(this.session.id);
                void this.session.close();
                if (sessions.size === 0) noSessionLeft?.();
            }
        }
    }

    async function status(): Promise<Record<string, unknown>> {
        return {
            pid: state.pid,
            instance: state.instance,
            port: state.port,
            started_at_ms: state.started_at_ms,
            uptime_ms: Date.now() - state.started_at_ms,
            code_root: state.code_root,
            build_id: state.build_id,
            sessions: sessions.size,
            in_flight: [...sessions.values()].reduce((n, s) => n + s.inFlight, 0),
            lanes: options.router.stats(),
            ...(retired && { retired: true }),
            ...(shuttingDown && {
                stopping: {
                    since_ms: stoppingSince,
                    finishing: (options.finishing?.() ?? []).map((c) => ({ ...c, elapsed_ms: Date.now() - c.started_at_ms })),
                },
            }),
            ...(await options.extraStatus?.()),
        };
    }

    const net: NetServer = createServer((socket) => {
        if (preAuth >= limits.preAuthConnections) {
            socket.destroy();
            return;
        }
        new Conn(socket);
    });
    await new Promise<void>((resolve, reject) => {
        net.once('error', reject);
        net.listen({ host: '127.0.0.1', port: 0 }, () => {
            net.off('error', reject);
            resolve();
        });
    });
    const port = (net.address() as { port: number }).port;
    state = {
        pid: process.pid,
        started_at_ms: options.startedAtMs,
        instance,
        port,
        code_root: options.codeRoot,
        build_id: options.buildId,
        proto_min: PROTO_MIN,
        proto_max: PROTO_MAX,
    };
    writeStateFile(options.statePath, state);

    const own = { pid: process.pid, instance };

    function record(path: string): void {
        try {
            writeStateFile(path, state);
        } catch (err) {
            console.error(`aidex daemon: cannot record the stopping daemon, daemon status will not see it: ${(err as Error).message}`);
        }
    }

    let draining: Promise<void> | undefined;
    function drain(): Promise<void> {
        draining ??= (async () => {
            clearTimeout(ownerCheck);
            const reachable = (options.finishing?.().length ?? 0) > 0;
            // Recorded before the state file goes, so that `daemon status` never finds neither.
            if (reachable && options.drainingPath) record(options.drainingPath);
            removeOwnStateFile(options.statePath, own);
            shuttingDown = true;
            stoppingSince = Date.now();
            // No relay reads the record, so staying reachable does not keep a successor from starting.
            if (!reachable) {
                net.close();
                // A retirement left a record, which would now describe a daemon that does not answer.
                if (options.drainingPath) removeOwnStateFile(options.drainingPath, own);
            }
            const endIdle = () => {
                for (const conn of connections) {
                    if (conn.idle && (reachable ? conn.stage === 'session' : conn.stage !== 'control')) conn.end();
                }
            };
            endIdle();
            const deadline = Date.now() + limits.drainMs;
            const busy = () => [...connections].some((c) => !c.idle);
            while (busy() && Date.now() < deadline) {
                await new Promise((resolve) => setTimeout(resolve, 25));
                endIdle();
            }
            await Promise.race([
                pendingBackground(),
                new Promise((resolve) => setTimeout(resolve, Math.max(0, deadline - Date.now()))),
            ]);
            for (const conn of connections) if (conn.stage === 'session') conn.destroy();
        })();
        return draining;
    }

    /**
     * Takes no new session and resolves once the open ones have closed by
     * themselves. The listener stays, and a record lets `daemon status` and
     * `daemon stop` reach it although the state file names another; the drain
     * that follows closes the listener, or keeps it while a call has to finish.
     */
    function retire(): Promise<void> {
        retired = true;
        if (options.drainingPath) record(options.drainingPath);
        return new Promise((resolve) => {
            noSessionLeft = resolve;
            if (sessions.size === 0) resolve();
        });
    }

    function checkOwnerAfter(delayMs: number): void {
        ownerCheck = setTimeout(async () => {
            const surplus = await namesAnotherDaemon(options.statePath, own);
            if (shuttingDown) return;
            if (!surplus) {
                checkOwnerAfter(limits.ownerCheckMs);
                return;
            }
            console.error('aidex daemon: the state file names another daemon, taking no new session');
            await retire();
            options.onRetired?.();
        }, delayMs);
    }
    checkOwnerAfter(limits.ownerFirstCheckMs);

    let closing: Promise<void> | undefined;
    function close(): Promise<void> {
        closing ??= (async () => {
            await drain();
            net.close();
            const control = [...connections].filter((c) => c.stage === 'control');
            await Promise.race([
                Promise.all(control.map((c) => c.done)),
                new Promise((resolve) => setTimeout(resolve, 1000)),
            ]);
            for (const conn of connections) conn.destroy();
            if (options.drainingPath) removeOwnStateFile(options.drainingPath, own);
        })();
        return closing;
    }

    return {
        port,
        instance,
        sessionCount: () => sessions.size,
        preAuthCount: () => preAuth,
        drain,
        close,
    };
}
