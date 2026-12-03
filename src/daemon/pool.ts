/**
 * The tool workers of the daemon: a pool for the short lanes, and one worker
 * per call for the long lane.
 */

import { Worker, type MessagePort } from 'worker_threads';
import type { Execution, Executor, RoutedCall, ToolResult } from './executor.js';
import { CallCancelled } from './router.js';
import type { Lane } from './routes.js';
import type { FromWorker, ToWorker, WorkerBoot } from './worker.js';

export const POOL_DEFAULTS = {
    min: 2,
    max: 4,
    spawnWaitMs: 300,
    idleMs: 60_000,
    callTimeoutMs: 60_000,
    bootTimeoutMs: 30_000,
    closeWaitMs: 10_000,
    /** Same bound as the router's hold of a project lane for background work. */
    backgroundWaitMs: 30_000,
    /** Ceiling of the growing delay between failed starts of a worker above the floor. */
    maxStartBackoffMs: 30_000,
} as const;

export const WORKER_CEILING = { min: 2, max: 16 } as const;

/** The pool ceiling from AIDEX_DAEMON_WORKERS: an integer in 2..16, else the default and a warning. */
export function parseWorkerCeiling(raw: string | undefined): { max: number; warning?: string } {
    if (raw === undefined || raw.trim() === '') return { max: POOL_DEFAULTS.max };
    const value = /^\s*\d+\s*$/.test(raw) ? Number(raw) : NaN;
    if (value >= WORKER_CEILING.min && value <= WORKER_CEILING.max) return { max: value };
    return {
        max: POOL_DEFAULTS.max,
        warning: `AIDEX_DAEMON_WORKERS=${raw} is not an integer between ${WORKER_CEILING.min} and ${WORKER_CEILING.max}; using ${POOL_DEFAULTS.max}`,
    };
}

/** A worker that is still alive but did not report ready in time, as opposed to one that exited first. */
export class WorkerBootTimeout extends Error {}

const failure = (text: string): ToolResult => ({ content: [{ type: 'text', text: `Error: ${text}` }] });

export interface SlotOptions {
    workerUrl: URL;
    connectModels?: () => MessagePort;
    workerData?: Record<string, unknown>;
    bootTimeoutMs: number;
    /** Longest wait for the background work of other calls before a timed-out worker is ended. */
    backgroundWaitMs?: number;
}

interface Running {
    id: number;
    settle: (execution: Execution) => void;
    endBackground: () => void;
    timer?: NodeJS.Timeout;
}

/** One worker thread. */
export class WorkerSlot {
    readonly ready: Promise<void>;
    threadId = -1;
    calls = 0;
    /** The last call outlasted its bound and the worker is being stopped. */
    timedOut = false;
    onBackgroundEnd?: () => void;
    private readonly worker: Worker;
    private readonly running = new Set<Running>();
    private readonly pending = new Map<number, { running: Running; background: Promise<void> }>();
    private nextId = 0;
    private nextPing = 0;
    private exited = false;
    private stopping = false;
    private lastError?: Error;
    private readonly pongs = new Map<number, (threadId: number) => void>();
    private readonly exitListeners: Array<() => void> = [];
    private readonly backgroundWaitMs: number;

    constructor(options: SlotOptions) {
        this.backgroundWaitMs = options.backgroundWaitMs ?? POOL_DEFAULTS.backgroundWaitMs;
        const models = options.connectModels?.();
        const boot: WorkerBoot & Record<string, unknown> = { ...options.workerData, models };
        this.worker = new Worker(options.workerUrl, { workerData: boot, transferList: models ? [models] : [] });
        this.ready = new Promise((resolve, reject) => {
            const timer = setTimeout(
                () => reject(new WorkerBootTimeout(`a tool worker did not report ready within ${options.bootTimeoutMs} ms`)),
                options.bootTimeoutMs,
            );
            timer.unref();
            this.worker.once('exit', (code) => {
                clearTimeout(timer);
                reject(new Error(`a tool worker exited with code ${code} before it was ready${this.cause()}`));
            });
            this.worker.once('message', (first: FromWorker) => {
                clearTimeout(timer);
                if (first.type === 'ready') {
                    this.threadId = first.threadId;
                    resolve();
                }
            });
        });
        this.ready.catch(() => undefined);
        this.worker.on('message', (message: FromWorker) => this.onMessage(message));
        this.worker.on('error', (err) => { this.lastError = err; });
        this.worker.on('exit', (code) => this.onExit(code));
    }

    get busy(): boolean {
        return this.running.size > 0;
    }

    /** No call running and no background work left behind. */
    get idle(): boolean {
        return this.running.size === 0 && this.pending.size === 0;
    }

    get alive(): boolean {
        return !this.exited && !this.stopping;
    }

    onceExit(listener: () => void): void {
        if (this.exited) listener();
        else this.exitListeners.push(listener);
    }

    /**
     * Runs a call. The execution resolves with the result; its `background`
     * resolves when the work the call left behind is over, or when the worker ends.
     * A call that outlasts `timeoutMs`, or whose worker ends, gets an error result.
     */
    run(call: RoutedCall, timeoutMs?: number): Promise<Execution> {
        if (this.exited) return Promise.reject(new Error(`the tool worker has exited; ${call.name} was not sent`));
        return new Promise((resolve) => {
            this.nextId += 1;
            this.calls += 1;
            const id = this.nextId;
            let endBackground!: () => void;
            const background = new Promise<void>((done) => { endBackground = done; });
            const running: Running = {
                id,
                endBackground,
                settle: (execution) => {
                    clearTimeout(running.timer);
                    this.running.delete(running);
                    resolve(execution);
                },
            };
            this.running.add(running);
            if (timeoutMs !== undefined) {
                running.timer = setTimeout(() => {
                    this.timedOut = true;
                    this.stopping = true;
                    running.settle({ result: failure(`${call.name} did not answer within ${timeoutMs} ms; its worker was stopped`), background });
                    this.stopAfterOtherWork(id);
                }, timeoutMs);
                running.timer.unref();
            }
            this.pending.set(id, { running, background });
            const message: ToWorker = { type: 'call', id, name: call.name, args: call.args, options: call.options, busyMs: call.busyMs };
            this.worker.postMessage(message);
        });
    }

    /** The thread id of a live worker, proved by a round trip. */
    ping(timeoutMs = 5000): Promise<number> {
        return new Promise((resolve, reject) => {
            this.nextPing += 1;
            const n = this.nextPing;
            const timer = setTimeout(() => {
                this.pongs.delete(n);
                reject(new Error('the tool worker did not answer a ping'));
            }, timeoutMs);
            this.pongs.set(n, (threadId) => {
                clearTimeout(timer);
                resolve(threadId);
            });
            this.worker.postMessage({ type: 'ping', n } satisfies ToWorker);
        });
    }

    async terminate(): Promise<void> {
        this.stopping = true;
        if (this.exited) return;
        await this.worker.terminate();
    }

    /**
     * Ends the thread of a call that outlasted its bound once the background
     * work of the other calls it ran is over, or after the background wait.
     * The timed-out call's own background, and so its project lane, ends with the thread.
     */
    private stopAfterOtherWork(timedOutId: number): void {
        const others = [...this.pending].filter(([id]) => id !== timedOutId).map(([, entry]) => entry.background);
        let giveUp: NodeJS.Timeout | undefined;
        const bound = new Promise<void>((resolve) => {
            giveUp = setTimeout(resolve, this.backgroundWaitMs);
            giveUp.unref();
        });
        void Promise.race([Promise.all(others), bound]).then(() => {
            clearTimeout(giveUp);
            return this.terminate();
        });
    }

    private onMessage(message: FromWorker): void {
        if (message.type === 'pong') {
            this.pongs.get(message.n)?.(message.threadId);
            this.pongs.delete(message.n);
            return;
        }
        if (message.type === 'result') {
            const entry = this.pending.get(message.id);
            if (!entry) return;
            entry.running.settle({ result: message.result, background: entry.background });
            return;
        }
        if (message.type === 'background') {
            const entry = this.pending.get(message.id);
            if (!entry) return;
            this.pending.delete(message.id);
            entry.running.endBackground();
            this.onBackgroundEnd?.();
        }
    }

    private onExit(code: number): void {
        this.exited = true;
        for (const { running: other } of this.pending.values()) other.endBackground();
        this.pending.clear();
        for (const running of [...this.running]) {
            running.settle({
                result: failure(`the tool worker exited with code ${code} during the call${this.cause()}`),
                background: Promise.resolve(),
            });
        }
        for (const listener of this.exitListeners.splice(0)) listener();
    }

    private cause(): string {
        return this.lastError ? `: ${this.lastError.message}` : '';
    }
}

export interface PoolOptions {
    min?: number;
    max?: number;
    /** A call waits this long in the queue before one more worker is created for it. */
    spawnWaitMs?: number;
    /** A worker above the floor with nothing to do for this long is retired. */
    idleMs?: number;
    callTimeoutMs?: number;
    bootTimeoutMs?: number;
    closeWaitMs?: number;
    backgroundWaitMs?: number;
    maxStartBackoffMs?: number;
    workerUrl?: URL;
    workerData?: Record<string, unknown>;
    connectModels?: () => MessagePort;
    log?: (line: string) => void;
    /** Asked before a worker is created; none is once it answers true. */
    buildReplaced?: () => Promise<boolean>;
}

interface Queued {
    call: RoutedCall;
    resolve: (execution: Execution) => void;
    reject: (error: Error) => void;
    queuedAt: number;
    waited: boolean;
    /** Stops listening to the call's signal. */
    detach: () => void;
}

interface Member {
    slot: WorkerSlot;
    backgrounds: number;
    idleTimer?: NodeJS.Timeout;
}

export interface PoolStats {
    min: number;
    max: number;
    workers: Array<{ threadId: number; busy: boolean; backgrounds: number; calls: number }>;
    starting: number;
    queued: number;
    created: number;
    retired: number;
    timeouts: number;
    crashes: number;
    queuedCalls: number;
    maxWaitMs: number;
    waitsOver50Ms: number;
}

const WAIT_THRESHOLD_MS = 50;

/** The pool of the short lanes: calls queue behind busy workers. */
export class Pool implements Executor {
    private readonly members: Member[] = [];
    private readonly queue: Queued[] = [];
    private readonly options: Required<Omit<PoolOptions, 'connectModels' | 'workerData' | 'log' | 'buildReplaced'>> & Pick<PoolOptions, 'connectModels' | 'workerData' | 'buildReplaced'>;
    private readonly log: (line: string) => void;
    private starting = 0;
    private closed = false;
    private spawnTimer?: NodeJS.Timeout;
    private startFailures = 0;
    private lastStartFailure = 0;
    private counters = { created: 0, retired: 0, timeouts: 0, crashes: 0, queuedCalls: 0, maxWaitMs: 0, waitsOver50Ms: 0 };

    constructor(options: PoolOptions = {}) {
        this.options = {
            ...POOL_DEFAULTS,
            workerUrl: new URL('./worker.js', import.meta.url),
            ...options,
        };
        this.log = options.log ?? ((line) => console.error(line));
    }

    /**
     * Creates the floor and resolves once those workers are ready. Otherwise it
     * throws a start error, a worker that exited before ready rather than a
     * WorkerBootTimeout when both happened.
     */
    async start(): Promise<void> {
        const errors = await Promise.all(Array.from({ length: this.options.min }, () => this.spawn()));
        if (this.members.length >= this.options.min) return;
        const failed = errors.filter((err): err is Error => err !== undefined);
        throw failed.find((err) => !(err instanceof WorkerBootTimeout)) ?? failed[0] ?? new Error('the tool workers did not start');
    }

    /** A call whose signal aborts while it waits in the queue leaves it and never starts. */
    run(call: RoutedCall): Promise<Execution> {
        if (this.closed) return Promise.reject(new Error('the daemon is shutting down'));
        if (call.signal?.aborted) return Promise.reject(new CallCancelled());
        return new Promise((resolve, reject) => {
            const onAbort = () => {
                const at = this.queue.indexOf(entry);
                if (at === -1) return;
                this.queue.splice(at, 1);
                reject(new CallCancelled());
            };
            const entry: Queued = {
                call,
                resolve,
                reject,
                queuedAt: Date.now(),
                waited: false,
                detach: () => call.signal?.removeEventListener('abort', onAbort),
            };
            call.signal?.addEventListener('abort', onAbort, { once: true });
            this.queue.push(entry);
            this.ensureFloor();
            this.dispatch();
            if (this.queue.includes(entry)) entry.waited = true;
        });
    }

    stats(): PoolStats {
        return {
            min: this.options.min,
            max: this.options.max,
            workers: this.members.map((m) => ({ threadId: m.slot.threadId, busy: m.slot.busy, backgrounds: m.backgrounds, calls: m.slot.calls })),
            starting: this.starting,
            queued: this.queue.length,
            ...this.counters,
        };
    }

    /** A call is queued or running, or has left background work behind. */
    get busy(): boolean {
        return this.queue.length > 0 || this.members.some((m) => m.backgrounds > 0);
    }

    /** Thread ids of the live workers, each proved by a round trip. */
    pingAll(timeoutMs = 2000): Promise<number[]> {
        return Promise.all(this.members.map((m) => m.slot.ping(timeoutMs)));
    }

    async close(): Promise<void> {
        this.closed = true;
        clearTimeout(this.spawnTimer);
        for (const entry of this.queue.splice(0)) {
            entry.detach();
            entry.reject(new Error('the daemon is shutting down'));
        }
        const settled = new Promise<void>((resolve) => {
            const check = () => {
                if (this.members.every((m) => m.backgrounds === 0 && !m.slot.busy)) resolve();
                else setTimeout(check, 25).unref();
            };
            check();
        });
        let giveUp: NodeJS.Timeout | undefined;
        await Promise.race([settled, new Promise<void>((resolve) => { giveUp = setTimeout(resolve, this.options.closeWaitMs); })]);
        clearTimeout(giveUp);
        await Promise.all(this.members.splice(0).map((m) => {
            clearTimeout(m.idleTimer);
            return m.slot.terminate();
        }));
    }

    /** Counts live workers only: one being stopped after a timeout gets its replacement at once. */
    private ensureFloor(): void {
        const live = this.members.filter((m) => m.slot.alive).length;
        const missing = this.options.min - live - this.starting;
        for (let i = 0; i < missing; i += 1) void this.spawn();
    }

    /** Resolves with the start error of a worker that did not join the pool. */
    private async spawn(): Promise<Error | undefined> {
        if (this.closed) return undefined;
        this.starting += 1;
        // Looked at once the creation counts as starting, so that no other one begins meanwhile.
        if (this.options.buildReplaced && (await this.options.buildReplaced() || this.closed)) {
            this.starting -= 1;
            if (this.members.length === 0 && this.starting === 0) {
                for (const entry of this.queue.splice(0)) {
                    entry.detach();
                    entry.reject(new Error('the daemon build was replaced: no new worker is created'));
                }
            }
            return undefined;
        }
        this.counters.created += 1;
        const slot = new WorkerSlot({
            workerUrl: this.options.workerUrl,
            connectModels: this.options.connectModels,
            workerData: this.options.workerData,
            bootTimeoutMs: this.options.bootTimeoutMs,
            backgroundWaitMs: this.options.backgroundWaitMs,
        });
        try {
            await slot.ready;
            if (this.closed) {
                void slot.terminate();
                return undefined;
            }
            const member: Member = { slot, backgrounds: 0 };
            slot.onBackgroundEnd = () => {
                member.backgrounds = Math.max(0, member.backgrounds - 1);
                this.becameIdle(member);
                this.dispatch();
            };
            slot.onceExit(() => this.onExit(member));
            this.members.push(member);
            this.startFailures = 0;
            this.becameIdle(member);
            return undefined;
        } catch (err) {
            this.log(`aidex daemon: a tool worker failed to start: ${(err as Error).message}`);
            void slot.terminate();
            this.startFailures += 1;
            this.lastStartFailure = Date.now();
            if (this.members.length === 0 && this.starting === 1) {
                for (const entry of this.queue.splice(0)) {
                    entry.detach();
                    entry.reject(new Error('no tool worker could be started'));
                }
            }
            return err as Error;
        } finally {
            this.starting -= 1;
            this.dispatch();
        }
    }

    private onExit(member: Member): void {
        clearTimeout(member.idleTimer);
        const at = this.members.indexOf(member);
        if (at === -1) return;
        this.members.splice(at, 1);
        if (this.closed) return;
        if (!member.slot.timedOut) this.counters.crashes += 1;
        this.ensureFloor();
        this.dispatch();
    }

    private idleMember(): Member | undefined {
        return this.members.find((m) => !m.slot.busy && m.slot.alive);
    }

    private dispatch(): void {
        for (let member = this.idleMember(); member && this.queue.length > 0; member = this.idleMember()) {
            const entry = this.queue.shift()!;
            entry.detach();
            if (entry.call.signal?.aborted) {
                entry.reject(new CallCancelled());
                continue;
            }
            this.serve(member, entry);
        }
        if (this.queue.length > 0) this.armSpawn();
    }

    private serve(member: Member, entry: Queued): void {
        clearTimeout(member.idleTimer);
        if (entry.waited) {
            const waitedMs = Date.now() - entry.queuedAt;
            this.counters.queuedCalls += 1;
            this.counters.maxWaitMs = Math.max(this.counters.maxWaitMs, waitedMs);
            if (waitedMs > WAIT_THRESHOLD_MS) this.counters.waitsOver50Ms += 1;
        }
        member.backgrounds += 1;
        void member.slot.run(entry.call, this.options.callTimeoutMs).then((execution) => {
            if (member.slot.timedOut) {
                this.counters.timeouts += 1;
                this.ensureFloor();
            }
            entry.resolve(execution);
            this.becameIdle(member);
            this.dispatch();
        });
    }

    /** A worker above the floor with nothing running and no background work is retired after the idle delay. */
    private becameIdle(member: Member): void {
        clearTimeout(member.idleTimer);
        if (member.slot.busy || member.backgrounds > 0 || !member.slot.alive) return;
        if (this.members.length <= this.options.min) return;
        member.idleTimer = setTimeout(() => {
            if (member.slot.busy || member.backgrounds > 0 || this.members.length <= this.options.min) return;
            const at = this.members.indexOf(member);
            if (at === -1) return;
            this.counters.retired += 1;
            this.members.splice(at, 1);
            void member.slot.terminate();
        }, this.options.idleMs);
        member.idleTimer.unref();
    }

    /** After failed starts, the next start waits twice as long each time, up to maxStartBackoffMs. */
    private nextStartAt(): number {
        if (this.startFailures === 0) return 0;
        const backoff = Math.min(this.options.spawnWaitMs * 2 ** this.startFailures, this.options.maxStartBackoffMs);
        return this.lastStartFailure + backoff;
    }

    /** One more worker is created for the oldest queued call once it has waited past the threshold. */
    private armSpawn(): void {
        if (this.spawnTimer || this.closed) return;
        if (this.starting > 0 || this.members.length + this.starting >= this.options.max) return;
        const oldest = this.queue[0]!;
        const delay = Math.max(0, oldest.queuedAt + this.options.spawnWaitMs - Date.now(), this.nextStartAt() - Date.now());
        this.spawnTimer = setTimeout(() => {
            this.spawnTimer = undefined;
            const head = this.queue[0];
            if (!head || this.closed) return;
            const now = Date.now();
            const waitedLongEnough = now - head.queuedAt >= this.options.spawnWaitMs && now >= this.nextStartAt();
            if (waitedLongEnough && this.starting === 0 && this.members.length < this.options.max) void this.spawn();
            else this.armSpawn();
        }, delay);
        this.spawnTimer.unref();
    }
}

/** Sends each call to the executor of its lane. */
export class LaneExecutor implements Executor {
    constructor(private readonly lanes: Record<Lane, Executor & { readonly busy: boolean }>) {}

    get busy(): boolean {
        return Object.values(this.lanes).some((executor) => executor.busy);
    }

    run(call: RoutedCall): Promise<Execution> {
        return this.lanes[call.lane].run(call);
    }

    async close(): Promise<void> {
        await Promise.all([...new Set(Object.values(this.lanes))].map((executor) => executor.close()));
    }
}

const notStarted = (call: RoutedCall) => new Error(`the daemon build was replaced: ${call.name} was not started`);

/** A call a stop of the daemon waits for. */
export interface FinishingCall {
    tool: string;
    path: string | null;
    started_at_ms: number;
}

/** One worker per call, terminated once the call and its background work are over. */
export class EphemeralExecutor implements Executor {
    /** Every live worker, with its call when a stop waits for it. */
    private readonly live = new Map<WorkerSlot, FinishingCall | null>();
    /** Calls a stop waits for that were handed over and have no worker yet. */
    private readonly awaitingWorker = new Set<FinishingCall>();
    private closed = false;

    constructor(private readonly options: Pick<PoolOptions, 'workerUrl' | 'workerData' | 'connectModels' | 'bootTimeoutMs' | 'closeWaitMs' | 'buildReplaced'> = {}) {}

    created = 0;
    /** Calls that outlasted their bound; each one cost its worker. */
    timeouts = 0;

    get liveCount(): number {
        return this.live.size;
    }

    /** A worker lives as long as its call and the background work of that call. */
    get busy(): boolean {
        return this.live.size > 0;
    }

    finishing(): FinishingCall[] {
        return [...this.awaitingWorker, ...[...this.live.values()].filter((entry) => entry !== null)];
    }

    async run(call: RoutedCall): Promise<Execution> {
        const finishing: FinishingCall | null = call.finishOnStop
            ? { tool: call.name, path: typeof call.args.path === 'string' ? call.args.path : null, started_at_ms: Date.now() }
            : null;
        // Counted from the hand-over: a drain that begins during the look decides from finishing() whether to stay reachable.
        if (finishing) this.awaitingWorker.add(finishing);
        try {
            if (this.options.buildReplaced && await this.options.buildReplaced()) throw notStarted(call);
        } finally {
            if (finishing) this.awaitingWorker.delete(finishing);
        }
        if (this.closed) throw new Error('the daemon is shutting down');
        this.created += 1;
        const slot = new WorkerSlot({
            workerUrl: this.options.workerUrl ?? new URL('./worker.js', import.meta.url),
            connectModels: this.options.connectModels,
            workerData: this.options.workerData,
            bootTimeoutMs: this.options.bootTimeoutMs ?? POOL_DEFAULTS.bootTimeoutMs,
        });
        this.live.set(slot, finishing);
        const done = () => {
            this.live.delete(slot);
            void slot.terminate();
        };
        try {
            await slot.ready;
            const execution = await slot.run(call, call.timeoutMs);
            if (slot.timedOut) this.timeouts += 1;
            void execution.background.then(done);
            return execution;
        } catch (err) {
            done();
            throw err;
        }
    }

    /**
     * Ends the workers still busy after the close bound, except those running a
     * call a stop waits for: those are waited for without a bound.
     */
    async close(): Promise<void> {
        this.closed = true;
        const bounded = () => [...this.live].filter(([, finishing]) => finishing === null).map(([slot]) => slot);
        const until = (over: () => boolean) => new Promise<void>((resolve) => {
            const check = () => (over() ? resolve() : void setTimeout(check, 25));
            check();
        });
        let late = false;
        const giveUp = setTimeout(() => { late = true; }, this.options.closeWaitMs ?? POOL_DEFAULTS.closeWaitMs);
        await until(() => late || bounded().length === 0);
        clearTimeout(giveUp);
        await Promise.all(bounded().map((slot) => slot.terminate()));
        await until(() => this.live.size === 0 && this.awaitingWorker.size === 0);
    }
}

/** A call past its bound that its shared worker has not answered yet. */
export interface OverdueCall {
    tool: string;
    timeout_ms: number;
    /** Time since the call was sent to the worker. */
    elapsed_ms: number;
}

/**
 * One long-lived worker that runs several calls at once, for the module state
 * a lane must keep between calls. It is created on the first call, created
 * again after it dies, and never retired while the daemon runs.
 */
export class SharedWorkerExecutor implements Executor {
    private slot?: WorkerSlot;
    private closed = false;
    created = 0;
    /** Calls that outlasted their bound, answered since or not. */
    timeouts = 0;
    private readonly unanswered = new Set<{ tool: string; timeout_ms: number; sentAt: number }>();

    constructor(private readonly options: Pick<PoolOptions, 'workerUrl' | 'workerData' | 'connectModels' | 'bootTimeoutMs' | 'closeWaitMs' | 'buildReplaced'> = {}) {}

    get busy(): boolean {
        return this.slot !== undefined && !this.slot.idle;
    }

    /**
     * A call past its timeoutMs gets an error result and frees its lane, but
     * the worker is left running: it holds the state of every session.
     */
    async run(call: RoutedCall): Promise<Execution> {
        if (!this.slot?.alive && this.options.buildReplaced && await this.options.buildReplaced()) throw notStarted(call);
        if (this.closed) throw new Error('the daemon is shutting down');
        const slot = this.current();
        await slot.ready;
        const running = slot.run(call);
        if (call.timeoutMs === undefined) return running;
        const timeoutMs = call.timeoutMs;
        const sentAt = Date.now();
        let timer: NodeJS.Timeout | undefined;
        const late = new Promise<Execution>((resolve) => {
            timer = setTimeout(() => {
                this.timeouts += 1;
                const entry = { tool: call.name, timeout_ms: timeoutMs, sentAt };
                this.unanswered.add(entry);
                running
                    .finally(() => this.unanswered.delete(entry))
                    .catch((err: Error) => console.error(`aidex daemon: ${call.name} failed past its bound: ${err.message}`));
                resolve({
                    result: failure(`${call.name} did not answer within ${timeoutMs} ms; its lane was released, the worker keeps running`),
                    background: Promise.resolve(),
                });
            }, timeoutMs);
            timer.unref();
        });
        try {
            return await Promise.race([running, late]);
        } finally {
            clearTimeout(timer);
        }
    }

    overdue(): OverdueCall[] {
        const now = Date.now();
        return [...this.unanswered].map(({ tool, timeout_ms, sentAt }) => ({ tool, timeout_ms, elapsed_ms: now - sentAt }));
    }

    /** The thread id of the worker, proved by a round trip; null when there is none. */
    ping(timeoutMs = 2000): Promise<number | null> {
        return this.slot ? this.slot.ping(timeoutMs) : Promise.resolve(null);
    }

    async close(): Promise<void> {
        this.closed = true;
        const slot = this.slot;
        if (!slot) return;
        let giveUp: NodeJS.Timeout | undefined;
        const waitMs = this.options.closeWaitMs ?? POOL_DEFAULTS.closeWaitMs;
        await Promise.race([
            new Promise<void>((resolve) => {
                const check = () => (slot.idle ? resolve() : void setTimeout(check, 25).unref());
                check();
            }),
            new Promise<void>((resolve) => { giveUp = setTimeout(resolve, waitMs); }),
        ]);
        clearTimeout(giveUp);
        await slot.terminate();
    }

    private current(): WorkerSlot {
        if (this.slot?.alive) return this.slot;
        this.created += 1;
        const slot = new WorkerSlot({
            workerUrl: this.options.workerUrl ?? new URL('./worker.js', import.meta.url),
            connectModels: this.options.connectModels,
            workerData: this.options.workerData,
            bootTimeoutMs: this.options.bootTimeoutMs ?? POOL_DEFAULTS.bootTimeoutMs,
        });
        this.slot = slot;
        const forget = () => {
            if (this.slot === slot) this.slot = undefined;
        };
        slot.onceExit(forget);
        slot.ready.catch(() => {
            forget();
            void slot.terminate();
        });
        return slot;
    }
}
