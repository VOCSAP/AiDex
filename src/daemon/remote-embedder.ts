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

/** The send function of an isolate that reaches the manager through `port`. */
export function portEmbedSend(port: MessagePort, modelId: string): EmbedSend {
    const waiting = new Map<number, { resolve: (v: Float32Array[]) => void; reject: (e: Error) => void }>();
    let next = 0;
    let closed = false;

    port.on('message', (reply: EmbedReply) => {
        const call = waiting.get(reply.id);
        if (!call) return;
        waiting.delete(reply.id);
        if ('error' in reply) call.reject(new Error(reply.error));
        else call.resolve(reply.vectors);
    });
    port.on('close', () => {
        closed = true;
        for (const call of waiting.values()) call.reject(new Error(PORT_CLOSED));
        waiting.clear();
    });

    return (texts) => new Promise((resolve, reject) => {
        if (closed) {
            reject(new Error(PORT_CLOSED));
            return;
        }
        next += 1;
        waiting.set(next, { resolve, reject });
        const request: EmbedRequest = { id: next, model: modelId, texts };
        port.postMessage(request);
    });
}
