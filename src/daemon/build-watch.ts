/**
 * `build/.build-id`: the identifier a running daemon compares with the one it
 * started with, to learn that `npm run build` replaced the build it loaded.
 */

import { readFile } from 'fs/promises';
import { join } from 'path';

/** The identifier of a build that carries none. */
export const NO_BUILD_ID = 'unknown';

/** Waits between reads of a file Windows refuses to open while it is renamed over: about 0.9 s in all. */
const RETRY_DELAYS_MS: readonly number[] = [1, 2, 4, 8, 16, 32, ...Array<number>(13).fill(64)];

async function readId(buildDir: string): Promise<string> {
    return (await readFile(join(buildDir, '.build-id'), 'utf-8')).trim();
}

/**
 * The identifier to remember at startup, `NO_BUILD_ID` when there is none. A file
 * another process is on is waited for without blocking the thread, then its
 * failure is thrown; any other failure is thrown at once.
 */
export async function readStartBuildId(buildDir: string): Promise<string> {
    for (let attempt = 0; ; attempt += 1) {
        try {
            return (await readId(buildDir)) || NO_BUILD_ID;
        } catch (err) {
            const { code } = err as NodeJS.ErrnoException;
            if (code === 'ENOENT') return NO_BUILD_ID;
            if ((code !== 'EPERM' && code !== 'EBUSY') || attempt === RETRY_DELAYS_MS.length) throw err;
        }
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAYS_MS[attempt]));
    }
}

/**
 * Remembers that a look found another build: from then on the answer is true
 * without looking. `onReplaced` is called once, after the callers of that look
 * have had their answer.
 */
export function buildLatch(look: () => Promise<boolean>, onReplaced: () => void): () => Promise<boolean> {
    let replaced = false;
    return async () => {
        if (!replaced && await look() && !replaced) {
            replaced = true;
            setImmediate(onReplaced);
        }
        return replaced;
    };
}

/**
 * Whether the disk names another build than `startedWith`, from a single read. A
 * file that is absent, held, unreadable or empty says nothing: the next look
 * decides.
 */
export async function buildWasReplaced(buildDir: string, startedWith: string): Promise<boolean> {
    let onDisk: string;
    try {
        onDisk = await readId(buildDir);
    } catch {
        return false;
    }
    return onDisk !== '' && onDisk !== startedWith;
}
