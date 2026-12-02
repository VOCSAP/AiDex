/**
 * Wait SQLite applies to a locked database. Unset, better-sqlite3's own
 * default applies. Per-call connections read it when they open; the one
 * long-lived connection (embeddings store) re-reads it on every use.
 *
 * A wait set by `runWithBusyTimeout` belongs to that call and what it awaits,
 * and wins over the module-wide one, so calls running together keep their own.
 */

import { AsyncLocalStorage } from 'async_hooks';

export const DEFAULT_BUSY_TIMEOUT_MS = 5000;

let busyTimeoutMs: number | null = null;
const perCall = new AsyncLocalStorage<number | null>();

function checked(ms: number | null): number | null {
    if (ms !== null && !(Number.isInteger(ms) && ms >= 0)) {
        throw new RangeError(`busy timeout must be an integer >= 0 or null, got ${String(ms)}`);
    }
    return ms;
}

/** `null` restores the default. Throws RangeError on anything but an integer >= 0. */
export function setBusyTimeout(ms: number | null): void {
    busyTimeoutMs = checked(ms);
}

/** Runs `fn` with its own wait; `null` gives it the default. */
export function runWithBusyTimeout<T>(ms: number | null, fn: () => T): T {
    return perCall.run(checked(ms), fn);
}

/** SQLite wait of the work a call starts without awaiting it: embedding writes to global.db. */
export const BACKGROUND_WRITE_BUSY_MS = 1000;

/**
 * Runs `fn` under the background write wait when the caller has a wait of its
 * own, so an embedding started by a 250 ms read still waits 1 s on global.db.
 * Without a per-call wait (the direct server), the module-wide setting stays.
 */
export function runAsBackgroundWrite<T>(fn: () => T): T {
    return perCall.getStore() === undefined ? fn() : perCall.run(BACKGROUND_WRITE_BUSY_MS, fn);
}

function effective(): number | null {
    const own = perCall.getStore();
    return own === undefined ? busyTimeoutMs : own;
}

export function currentBusyTimeout(): number {
    return effective() ?? DEFAULT_BUSY_TIMEOUT_MS;
}

export function busyTimeoutOptions(): { timeout?: number } {
    const ms = effective();
    return ms === null ? {} : { timeout: ms };
}
