/**
 * Registry of fire-and-forget work started by a tool call and not awaited by it
 * (embeddings refresh after an index write). A host that must not stop or
 * recycle the process while such work is running waits on `pendingBackground()`.
 */

const pending = new Set<Promise<void>>();

export function trackBackground(task: Promise<unknown>): void {
    const settled: Promise<void> = task.then(
        () => undefined,
        () => undefined,
    ).finally(() => {
        pending.delete(settled);
    });
    pending.add(settled);
}

/** Resolves once no tracked task is left, including tasks added while waiting. */
export async function pendingBackground(): Promise<void> {
    while (pending.size > 0) {
        await Promise.all([...pending]);
    }
}
