/**
 * Decides when a tool call may start: which arguments are made absolute, which
 * lane it waits in, and what it must not do while another call holds its
 * project. The call itself runs in an executor.
 */

import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import type { Execution, Executor, ToolResult } from './executor.js';
import { absolutize, callTimeoutOf, cwdRelativeArgs, projectKey, routeOf, type Lane } from './routes.js';

export const LONG_LIMIT = 2;
export const SEARCH_LIMIT = 8;
export const BACKGROUND_WAIT_MS = 30_000;

const GLOBAL_KEY = '*';

export class CallCancelled extends Error {
    constructor() {
        super('the call was cancelled before it started');
    }
}

interface Waiter {
    weight: number;
    grant: () => void;
}

/** A FIFO counting semaphore: a heavy waiter at the head holds back the lighter ones behind it. */
class Gate {
    private active = 0;
    private readonly waiting: Waiter[] = [];

    constructor(readonly limit: number) {}

    get busy(): boolean {
        return this.active > 0 || this.waiting.length > 0;
    }

    acquire(weight: number, signal?: AbortSignal): Promise<() => void> {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(new CallCancelled());
                return;
            }
            const release = () => {
                this.active -= weight;
                this.drain();
            };
            const waiter: Waiter = {
                weight,
                grant: () => {
                    signal?.removeEventListener('abort', onAbort);
                    this.active += weight;
                    resolve(release);
                },
            };
            const onAbort = () => {
                const at = this.waiting.indexOf(waiter);
                if (at === -1) return;
                this.waiting.splice(at, 1);
                reject(new CallCancelled());
                this.drain();
            };
            this.waiting.push(waiter);
            signal?.addEventListener('abort', onAbort, { once: true });
            this.drain();
        });
    }

    private drain(): void {
        while (this.waiting.length > 0 && this.active + this.waiting[0]!.weight <= this.limit) {
            this.waiting.shift()!.grant();
        }
    }
}

export interface RouterOptions {
    /** Every declared tool: the arguments to make absolute come from their schemas. */
    tools: readonly Tool[];
    longLimit?: number;
    searchLimit?: number;
    /** Longest a project write lane stays held for the background work its call started. */
    backgroundWaitMs?: number;
    log?: (line: string) => void;
}

export interface CallContext {
    /** The cwd the session announced in its HELLO. */
    cwd: string;
    signal?: AbortSignal;
}

export interface LaneStats {
    running: number;
    queued: number;
}

export type RouterStats = Record<Lane, LaneStats> & { projectsHeld: number };

export class Router {
    private readonly relativeArgs: Map<string, string[]>;
    private readonly projects = new Map<string, Gate>();
    private readonly longGate: Gate;
    private readonly searchGate: Gate;
    private readonly hostGate = new Gate(1);
    private stopping = false;
    private readonly backgroundWaitMs: number;
    private readonly log: (line: string) => void;
    private readonly counts: Record<Lane, LaneStats> = {
        read: { running: 0, queued: 0 },
        write: { running: 0, queued: 0 },
        long: { running: 0, queued: 0 },
        search: { running: 0, queued: 0 },
        host: { running: 0, queued: 0 },
    };

    constructor(private readonly executor: Executor, options: RouterOptions) {
        this.relativeArgs = cwdRelativeArgs(options.tools);
        this.longGate = new Gate(options.longLimit ?? LONG_LIMIT);
        this.searchGate = new Gate(options.searchLimit ?? SEARCH_LIMIT);
        this.backgroundWaitMs = options.backgroundWaitMs ?? BACKGROUND_WAIT_MS;
        this.log = options.log ?? ((line) => console.error(line));
    }

    stats(): RouterStats {
        const copy = (lane: Lane): LaneStats => ({ ...this.counts[lane] });
        return {
            read: copy('read'),
            write: copy('write'),
            long: copy('long'),
            search: copy('search'),
            host: copy('host'),
            projectsHeld: this.projects.size,
        };
    }

    /** A call is running or waiting in some lane. */
    get busy(): boolean {
        return Object.values(this.counts).some((lane) => lane.running + lane.queued > 0);
    }

    /** A call a stop would have to wait for is refused instead of started, queued ones included. */
    beginStop(): void {
        this.stopping = true;
    }

    async call(name: string, rawArgs: Record<string, unknown>, context: CallContext): Promise<ToolResult> {
        const route = routeOf(name);
        const { lane } = route;
        if (context.signal?.aborted) throw new CallCancelled();

        const args = absolutize(rawArgs, this.relativeArgs.get(name) ?? [], context.cwd);
        const key = typeof args.path === 'string' ? projectKey(args.path) : GLOBAL_KEY;

        const releases: Array<() => void> = [];
        const releaseAll = () => {
            for (const release of releases.splice(0).reverse()) release();
        };
        this.counts[lane].queued += 1;
        let admitted = false;
        try {
            if (lane === 'long') {
                releases.push(await this.longGate.acquire(route.exclusive ? this.longGate.limit : 1, context.signal));
            } else if (lane === 'search') {
                releases.push(await this.searchGate.acquire(1, context.signal));
            } else if (lane === 'host') {
                releases.push(await this.hostGate.acquire(1, context.signal));
            }
            if (context.signal?.aborted) throw new CallCancelled();
            const takesProject = lane === 'write' || (lane === 'long' && !route.noProjectLane);
            let releaseProject: (() => void) | undefined;
            if (takesProject) releaseProject = await this.acquireProject(key, context.signal);
            if (context.signal?.aborted) {
                releaseProject?.();
                throw new CallCancelled();
            }
            if (this.stopping && route.finishOnStop) {
                releaseProject?.();
                throw new Error(`the daemon is stopping: ${name} was not started`);
            }

            this.counts[lane].queued -= 1;
            this.counts[lane].running += 1;
            admitted = true;

            const skipStaleReindex = route.skipStaleReindexWhenBusy === true && this.projectBusy(key);
            let execution: Execution;
            try {
                execution = await this.executor.run({
                    lane,
                    name,
                    args,
                    options: skipStaleReindex ? { skipStaleReindex: true } : {},
                    busyMs: route.busyMs ?? null,
                    signal: context.signal,
                    timeoutMs: callTimeoutOf(route, args),
                    finishOnStop: route.finishOnStop,
                });
            } catch (err) {
                releaseProject?.();
                throw err;
            } finally {
                this.counts[lane].running -= 1;
                releaseAll();
            }
            if (releaseProject) this.holdForBackground(name, execution.background, releaseProject);
            return execution.result;
        } finally {
            if (!admitted) {
                this.counts[lane].queued -= 1;
                releaseAll();
            }
        }
    }

    private projectBusy(key: string): boolean {
        return this.projects.get(key)?.busy ?? false;
    }

    private async acquireProject(key: string, signal?: AbortSignal): Promise<() => void> {
        let gate = this.projects.get(key);
        if (!gate) {
            gate = new Gate(1);
            this.projects.set(key, gate);
        }
        const held = gate;
        const release = await held.acquire(1, signal);
        return () => {
            release();
            if (!held.busy && this.projects.get(key) === held) this.projects.delete(key);
        };
    }

    private holdForBackground(name: string, background: Promise<void>, release: () => void): void {
        let timer: NodeJS.Timeout | undefined;
        const bound = new Promise<'late'>((resolve) => {
            timer = setTimeout(() => resolve('late'), this.backgroundWaitMs);
            timer.unref();
        });
        void Promise.race([background.then(() => 'done' as const, () => 'done' as const), bound]).then((outcome) => {
            clearTimeout(timer);
            if (outcome === 'late') {
                this.log(`aidex daemon: ${name} still has background work after ${this.backgroundWaitMs} ms; its project lane is released`);
            }
            release();
        });
    }
}
