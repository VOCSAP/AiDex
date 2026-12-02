/**
 * Worker thread that owns one embedding model. The model loads on the first
 * request and stays until the daemon terminates this thread, which is the only
 * way its memory goes back to the system.
 */

import { parentPort, workerData, type MessagePort } from 'worker_threads';
import { createEmbedder, type Embedder } from '../embeddings/embedder.js';
import { getModel } from '../embeddings/model-registry.js';
import type { EmbeddingModel } from '../embeddings/model-registry.js';
import type { EmbedReply } from './remote-embedder.js';

/** Posted when the model is loaded and the inference of a request begins: its time bound starts here. */
export interface ModelWorkerStarted {
    id: number;
    started: true;
}

interface WorkerRequest {
    id: number;
    texts: string[];
}

function serve(port: MessagePort, model: EmbeddingModel): void {
    let loading: Promise<Embedder> | undefined;
    let queue: Promise<void> = Promise.resolve();

    async function answer(request: WorkerRequest): Promise<void> {
        try {
            const attempt = (loading ??= createEmbedder(model));
            let embedder: Embedder;
            try {
                embedder = await attempt;
            } catch (err) {
                if (loading === attempt) loading = undefined;
                throw err;
            }
            const started: ModelWorkerStarted = { id: request.id, started: true };
            port.postMessage(started);
            const vectors = await embedder.embed(request.texts);
            const reply: EmbedReply = { id: request.id, vectors };
            port.postMessage(reply, vectors.map((v) => v.buffer as ArrayBuffer));
        } catch (err) {
            const reply: EmbedReply = { id: request.id, error: err instanceof Error ? err.message : String(err) };
            port.postMessage(reply);
        }
    }

    port.on('message', (request: WorkerRequest) => {
        queue = queue.then(() => answer(request));
    });
}

serve(parentPort!, getModel((workerData as { modelId: string }).modelId));
