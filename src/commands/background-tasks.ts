/**
 * Registry of fire-and-forget work started by a tool call and not awaited by it
 * (embeddings refresh after an index write). A host that must not stop or
 * recycle the process while such work is running waits on `pendingBackground()`.
 */

import { AsyncLocalStorage } from 'async_hooks';
import { runAsBackgroundWrite } from '../db/busy-timeout.js';

const pending = new Set<Promise<void>>();
const scopes = new AsyncLocalStorage<Set<Promise<void>>>();

export function trackBackground(task: Promise<unknown>): void {
    const own = scopes.getStore();
    const settled: Promise<void> = task.then(
        () => undefined,
        () => undefined,
    ).finally(() => {
        pending.delete(settled);
        own?.delete(settled);
    });
    pending.add(settled);
    own?.add(settled);
}

/** Starts and tracks a background write; it runs under the background SQLite wait, not the caller's. */
export function startBackgroundWrite(task: () => Promise<unknown>): void {
    trackBackground(runAsBackgroundWrite(task));
}

/** Resolves once no tracked task is left, including tasks added while waiting. */
export async function pendingBackground(): Promise<void> {
    while (pending.size > 0) {
        await Promise.all([...pending]);
    }
}

/**
 * Runs `fn` with a scope of its own: `settled()` resolves once every task that
 * `fn` tracked, directly or through what it awaited, has finished.
 */
export function runInBackgroundScope<T>(fn: () => T): { result: T; settled: () => Promise<void> } {
    const own = new Set<Promise<void>>();
    const result = scopes.run(own, fn);
    return {
        result,
        settled: async () => {
            while (own.size > 0) {
                await Promise.all([...own]);
            }
        },
    };
}
