/**
 * Owns the model workers of the daemon: one worker thread per embedding
 * model, created on the first request, terminated after an idle delay, never
 * while an inference is running.
 */

import { MessageChannel, Worker, type MessagePort } from 'worker_threads';
import { getModel, type EmbeddingModel } from '../embeddings/model-registry.js';
import type { ModelWorkerStarted } from './model-worker.js';
import type { EmbedReply, EmbedRequest } from './remote-embedder.js';

export interface ModelManagerOptions {
    /** Seconds without a request before a worker is terminated. */
    modelIdleSec?: number;
    /** A request with more texts than this marks its worker as inflated. */
    batchTextsThreshold?: number;
    /** Seconds without a request before an inflated worker is terminated. */
    inflatedIdleSec?: number;
    maxModelWorkers?: number;
    /** Longest wait for an evicted worker to finish terminating before its replacement is created. */
    evictionWaitMs?: number;
    /** An embedding request without an answer after this long fails and its worker is terminated. */
    requestTimeoutMs?: number;
    /** A request whose model has not loaded after this long fails and its worker is terminated. */
    loadTimeoutMs?: number;
    workerUrl?: URL;
    /** Asked before a worker is created; none is once it answers true. */
    buildReplaced?: () => Promise<boolean>;
}

export const MODEL_WORKER_DEFAULTS = {
    modelIdleSec: 900,
    batchTextsThreshold: 8,
    inflatedIdleSec: 60,
    maxModelWorkers: 3,
    evictionWaitMs: 2000,
    requestTimeoutMs: 120_000,
    loadTimeoutMs: 600_000,
} as const;

const SHUT_DOWN = 'the model workers are shut down';

type CheckedRequest = { request: EmbedRequest } | { id?: number; error: string };

function checkRequest(raw: unknown): CheckedRequest {
    if (typeof raw !== 'object' || raw === null) return { error: 'the embedding request is not an object' };
    const r = raw as Partial<EmbedRequest>;
    if (typeof r.id !== 'number') return { error: 'the embedding request has no numeric id' };
    if (typeof r.model !== 'string') return { id: r.id, error: 'the embedding request names no model' };
    if (!Array.isArray(r.texts) || !r.texts.every((t) => typeof t === 'string')) {
        return { id: r.id, error: 'the embedding request texts are not an array of strings' };
    }
    return { request: r as EmbedRequest };
}

interface Pending {
    resolve: (vectors: Float32Array[]) => void;
    reject: (error: Error) => void;
    /** Armed when the model worker starts the inference, so the model load is not counted. */
    timer?: NodeJS.Timeout;
    /** Armed while the model has not loaded yet, so a stalled download does not hang the request. */
    loadTimer?: NodeJS.Timeout;
}

interface Entry {
    model: EmbeddingModel;
    worker: Worker;
    pending: Map<number, Pending>;
    nextId: number;
    inflated: boolean;
    lastUsed: number;
    lastError?: Error;
    timer?: NodeJS.Timeout;
    /** A request outlasted its bound and the worker is being ended. */
    stuck?: boolean;
    loaded?: boolean;
}

export interface ModelManagerStats {
    workers: Array<{ model: string; pending: number; inflated: boolean }>;
    created: number;
    evicted: number;
    timeouts: number;
}

export class ModelManager {
    private readonly entries = new Map<string, Entry>();
    private readonly starting = new Map<string, Promise<Entry>>();
    private readonly ending = new Map<string, Promise<void>>();
    private readonly ports = new Set<MessagePort>();
    private readonly options: Required<Omit<ModelManagerOptions, 'buildReplaced'>> & Pick<ModelManagerOptions, 'buildReplaced'>;
    private closed = false;
    private created = 0;
    private evicted = 0;
    private timeouts = 0;

    constructor(options: ModelManagerOptions = {}) {
        this.options = {
            ...MODEL_WORKER_DEFAULTS,
            workerUrl: new URL('./model-worker.js', import.meta.url),
            ...options,
        };
    }

    async embed(model: EmbeddingModel, texts: string[]): Promise<Float32Array[]> {
        if (texts.length === 0) return [];
        const entry = await this.acquire(model);
        clearTimeout(entry.timer);
        if (texts.length > this.options.batchTextsThreshold) entry.inflated = true;
        return new Promise((resolve, reject) => {
            entry.nextId += 1;
            const call: Pending = { resolve, reject };
            if (!entry.loaded) {
                call.loadTimer = setTimeout(
                    () => this.onTimeout(entry, `the ${model.id} model did not load within ${this.options.loadTimeoutMs} ms`),
                    this.options.loadTimeoutMs,
                );
                call.loadTimer.unref();
            }
            entry.pending.set(entry.nextId, call);
            entry.worker.postMessage({ id: entry.nextId, texts });
        });
    }

    /** A port an isolate gives to portEmbedSend: it asks this manager for embeddings. */
    connect(): MessagePort {
        const { port1, port2 } = new MessageChannel();
        this.ports.add(port1);
        port1.on('close', () => this.ports.delete(port1));
        port1.on('message', (raw: unknown) => {
            const checked = checkRequest(raw);
            if (!('request' in checked)) {
                if (checked.id === undefined) console.error(`aidex daemon: embedding request dropped: ${checked.error}`);
                else port1.postMessage({ id: checked.id, error: checked.error } satisfies EmbedReply);
                return;
            }
            const { request } = checked;
            Promise.resolve().then(() => this.embed(getModel(request.model), request.texts)).then(
                (vectors) => {
                    const reply: EmbedReply = { id: request.id, vectors };
                    port1.postMessage(reply, vectors.map((v) => v.buffer as ArrayBuffer));
                },
                (err: Error) => port1.postMessage({ id: request.id, error: err.message } satisfies EmbedReply),
            );
        });
        return port2;
    }

    stats(): ModelManagerStats {
        return {
            workers: [...this.entries.values()].map((e) => ({ model: e.model.id, pending: e.pending.size, inflated: e.inflated })),
            created: this.created,
            evicted: this.evicted,
            timeouts: this.timeouts,
        };
    }

    async close(): Promise<void> {
        this.closed = true;
        for (const port of this.ports) port.close();
        const ending = [...this.entries.values()].map((entry) => this.terminate(entry));
        await Promise.all(ending);
    }

    private acquire(model: EmbeddingModel): Promise<Entry> {
        const existing = this.entries.get(model.id);
        if (existing) return Promise.resolve(existing);
        const pending = this.starting.get(model.id);
        if (pending) return pending;
        const made = this.makeRoom().then(() => this.patiently(this.ending.get(model.id))).then(async () => {
            if (await this.options.buildReplaced?.()) {
                const refusal = `the daemon build was replaced: no ${model.id} model worker is created`;
                // The caller may be a background refresh, whose failure nobody reads.
                console.error(`aidex daemon: ${refusal}`);
                throw new Error(refusal);
            }
            if (this.closed) throw new Error(SHUT_DOWN);
            return this.start(model);
        });
        this.starting.set(model.id, made);
        const forget = () => {
            if (this.starting.get(model.id) === made) this.starting.delete(model.id);
        };
        made.then(forget, forget);
        return made;
    }

    /**
     * At the cap, evicts the least recently used idle worker and waits for its
     * thread to end (up to evictionWaitMs) so two models never overlap in memory.
     * Creations still in progress count against the cap.
     */
    private async makeRoom(): Promise<void> {
        if (this.entries.size + this.starting.size < this.options.maxModelWorkers) return;
        const idle = [...this.entries.values()].filter((e) => e.pending.size === 0);
        const victim = idle.sort((a, b) => a.lastUsed - b.lastUsed)[0];
        if (!victim) {
            throw new Error(`model worker limit reached: ${this.options.maxModelWorkers} workers, all busy`);
        }
        this.evicted += 1;
        await this.patiently(this.terminate(victim));
    }

    /** Waits for a thread to end, evictionWaitMs at most. */
    private async patiently(ended: Promise<void> | undefined): Promise<void> {
        if (!ended) return;
        let giveUp: NodeJS.Timeout | undefined;
        const patience = new Promise<void>((resolve) => {
            giveUp = setTimeout(resolve, this.options.evictionWaitMs);
        });
        await Promise.race([ended, patience]);
        clearTimeout(giveUp);
    }

    private start(model: EmbeddingModel): Entry {
        const worker = new Worker(this.options.workerUrl, { workerData: { modelId: model.id } });
        const entry: Entry = { model, worker, pending: new Map(), nextId: 0, inflated: false, lastUsed: Date.now() };
        this.entries.set(model.id, entry);
        this.created += 1;
        worker.on('message', (reply: EmbedReply | ModelWorkerStarted) => this.onReply(entry, reply));
        worker.on('error', (err) => { entry.lastError = err; });
        worker.on('exit', (code) => this.onExit(entry, code));
        return entry;
    }

    private onReply(entry: Entry, reply: EmbedReply | ModelWorkerStarted): void {
        const call = entry.pending.get(reply.id);
        if (!call) return;
        if ('started' in reply) {
            entry.loaded = true;
            for (const other of entry.pending.values()) clearTimeout(other.loadTimer);
            call.timer = setTimeout(
                () => this.onTimeout(entry, `an embedding request did not answer within ${this.options.requestTimeoutMs} ms`),
                this.options.requestTimeoutMs,
            );
            call.timer.unref();
            return;
        }
        clearTimeout(call.timer);
        clearTimeout(call.loadTimer);
        entry.pending.delete(reply.id);
        entry.lastUsed = Date.now();
        if ('error' in reply) call.reject(new Error(reply.error));
        else call.resolve(reply.vectors);
        if (entry.pending.size === 0) this.arm(entry);
    }

    private onExit(entry: Entry, code: number): void {
        clearTimeout(entry.timer);
        if (this.entries.get(entry.model.id) === entry) this.entries.delete(entry.model.id);
        const cause = entry.lastError ? `: ${entry.lastError.message}` : '';
        for (const call of entry.pending.values()) {
            clearTimeout(call.timer);
            clearTimeout(call.loadTimer);
            call.reject(new Error(`the ${entry.model.id} model worker exited with code ${code}${cause}`));
        }
        entry.pending.clear();
    }

    /** One stuck worker is one timeout; its replacement starts only once this thread has ended. */
    private onTimeout(entry: Entry, cause: string): void {
        if (entry.stuck) return;
        entry.stuck = true;
        this.timeouts += 1;
        entry.lastError = new Error(cause);
        const ended = this.terminate(entry);
        this.ending.set(entry.model.id, ended);
        void ended.finally(() => {
            if (this.ending.get(entry.model.id) === ended) this.ending.delete(entry.model.id);
        });
    }

    private arm(entry: Entry): void {
        const seconds = entry.inflated ? this.options.inflatedIdleSec : this.options.modelIdleSec;
        entry.timer = setTimeout(() => {
            this.evicted += 1;
            void this.terminate(entry);
        }, seconds * 1000);
        entry.timer.unref();
    }

    private async terminate(entry: Entry): Promise<void> {
        clearTimeout(entry.timer);
        if (this.entries.get(entry.model.id) === entry) this.entries.delete(entry.model.id);
        await entry.worker.terminate();
    }
}
