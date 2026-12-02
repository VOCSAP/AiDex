/**
 * Wait SQLite applies to a locked database. Unset, better-sqlite3's own
 * default applies. Per-call connections read it when they open; the one
 * long-lived connection (embeddings store) re-reads it on every use.
 */

export const DEFAULT_BUSY_TIMEOUT_MS = 5000;

let busyTimeoutMs: number | null = null;

/** `null` restores the default. Throws RangeError on anything but an integer >= 0. */
export function setBusyTimeout(ms: number | null): void {
    if (ms !== null && !(Number.isInteger(ms) && ms >= 0)) {
        throw new RangeError(`busy timeout must be an integer >= 0 or null, got ${String(ms)}`);
    }
    busyTimeoutMs = ms;
}

export function currentBusyTimeout(): number {
    return busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
}

export function busyTimeoutOptions(): { timeout?: number } {
    return busyTimeoutMs === null ? {} : { timeout: busyTimeoutMs };
}
