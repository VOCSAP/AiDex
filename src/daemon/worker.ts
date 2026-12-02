/**
 * A tool worker: runs the tool calls the daemon sends it, one at a time in the
 * pool and several at once in the search and host workers, and says when the
 * background work a call left behind is over.
 */

import { isMainThread, parentPort, threadId, workerData, type MessagePort } from 'worker_threads';
import type { ToolCallOptions } from '../server/tools.js';
import { portEmbedSend, remoteEmbedderFactory, watchEmbedPort } from './remote-embedder.js';

export interface WorkerBoot {
    /** Port to the ModelManager of the daemon, when the embeddings go through it. */
    models?: MessagePort;
}

export type ToWorker =
    | { type: 'call'; id: number; name: string; args: Record<string, unknown>; options: ToolCallOptions; busyMs: number | null }
    | { type: 'ping'; n: number };

export type FromWorker =
    | { type: 'ready'; threadId: number }
    | { type: 'result'; id: number; result: { content: Array<{ type: string; text: string }> } }
    | { type: 'background'; id: number }
    | { type: 'pong'; n: number; threadId: number };

const errorResult = (err: unknown) => ({
    content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }],
});

async function main(): Promise<void> {
    const port = parentPort;
    if (isMainThread || !port) throw new Error('the tool worker runs in a worker thread');
    const boot = (workerData ?? {}) as WorkerBoot;

    process.on('unhandledRejection', (reason) => {
        console.error(`aidex daemon worker ${threadId}: unhandled rejection:`, reason);
    });

    if (boot.models) watchEmbedPort(boot.models);
    const { handleToolCall } = await import('../server/tools.js');
    const { runInBackgroundScope } = await import('../commands/background-tasks.js');
    const { runWithBusyTimeout } = await import('../db/busy-timeout.js');
    if (boot.models) {
        const models = boot.models;
        const { setEmbedderFactory } = await import('../embeddings/embedder.js');
        setEmbedderFactory(remoteEmbedderFactory((model) => portEmbedSend(models, model.id)));
    }

    const post = (message: FromWorker) => port.postMessage(message);

    async function runCall(message: Extract<ToWorker, { type: 'call' }>): Promise<void> {
        let settled: (() => Promise<void>) | undefined;
        try {
            const scoped = runWithBusyTimeout(message.busyMs, () =>
                runInBackgroundScope(() => handleToolCall(message.name, message.args, message.options)));
            settled = scoped.settled;
            post({ type: 'result', id: message.id, result: await scoped.result });
        } catch (err) {
            post({ type: 'result', id: message.id, result: errorResult(err) });
        }
        await settled?.();
        post({ type: 'background', id: message.id });
    }

    port.on('message', (message: ToWorker) => {
        if (message.type === 'ping') post({ type: 'pong', n: message.n, threadId });
        else if (message.type === 'call') void runCall(message);
    });
    post({ type: 'ready', threadId });
}

await main();
