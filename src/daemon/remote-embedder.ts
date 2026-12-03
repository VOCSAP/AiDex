/**
 * An Embedder that holds no model: it sends the texts to the worker the
 * daemon keeps for that model and returns the vectors it gets back.
 */

import type { MessagePort } from 'worker_threads';
import type { Embedder, EmbedderFactory } from '../embeddings/embedder.js';
import type { EmbeddingModel } from '../embeddings/model-registry.js';

export type EmbedSend = (texts: string[]) => Promise<Float32Array[]>;

export interface EmbedRequest {
    id: number;
    model: string;
    texts: string[];
}

const PORT_CLOSED = 'the daemon closed the embedding port';

export type EmbedReply = { id: number; vectors: Float32Array[] } | { id: number; error: string };

export class RemoteEmbedder implements Embedder {
    constructor(
        readonly model: EmbeddingModel,
        private readonly send: EmbedSend,
    ) {}

    embed(texts: string[]): Promise<Float32Array[]> {
        return this.send(texts);
    }

    /** The model belongs to the daemon and is shared by every isolate: nothing to free here. */
    async dispose(): Promise<void> {}
}

export function remoteEmbedderFactory(sendFor: (model: EmbeddingModel) => EmbedSend): EmbedderFactory {
    return async (model) => new RemoteEmbedder(model, sendFor(model));
}

interface PortState {
    waiting: Map<number, { resolve: (v: Float32Array[]) => void; reject: (e: Error) => void }>;
    next: number;
    closed: boolean;
}

const portStates = new WeakMap<MessagePort, PortState>();

/** Request ids and waiting calls are shared by every model that uses the port, so a reply reaches the call that asked. */
function stateOf(port: MessagePort): PortState {
    let state = portStates.get(port);
    if (state) return state;
    const own: PortState = { waiting: new Map(), next: 0, closed: false };
    portStates.set(port, own);
    state = own;
    port.on('message', (reply: EmbedReply) => {
        const call = own.waiting.get(reply.id);
        if (!call) return;
        own.waiting.delete(reply.id);
        if ('error' in reply) call.reject(new Error(reply.error));
        else call.resolve(reply.vectors);
    });
    port.on('close', () => {
        own.closed = true;
        for (const call of own.waiting.values()) call.reject(new Error(PORT_CLOSED));
        own.waiting.clear();
    });
    return own;
}

/**
 * Starts watching `port` for its close. A MessagePort reports its close only
 * to listeners already there, so an isolate calls this as soon as it holds the
 * port: a send after the daemon has closed it then rejects instead of hanging.
 */
export function watchEmbedPort(port: MessagePort): void {
    stateOf(port);
}

/** The send function of an isolate that reaches the manager through `port`. */
export function portEmbedSend(port: MessagePort, modelId: string): EmbedSend {
    const state = stateOf(port);
    return (texts) => new Promise((resolve, reject) => {
        if (state.closed) {
            reject(new Error(PORT_CLOSED));
            return;
        }
        state.next += 1;
        state.waiting.set(state.next, { resolve, reject });
        const request: EmbedRequest = { id: state.next, model: modelId, texts };
        port.postMessage(request);
    });
}
