/**
 * The daemon's state file, `~/.aidex/daemon/<root8>.json`: how a relay finds
 * the port and the instance to expect. Written atomically; removed only by the
 * daemon that wrote it.
 */

import { createHash } from 'crypto';
import { mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'fs';
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { dirname, join, resolve } from 'path';
import { fileURLToPath } from 'url';

export interface DaemonState {
    pid: number;
    started_at_ms: number;
    instance: string;
    port: number;
    code_root: string;
    build_id: string;
    proto_min: number;
    proto_max: number;
}

/** The `build` directory this code runs from. */
export function ownBuildDir(): string {
    return resolve(dirname(fileURLToPath(import.meta.url)), '..');
}

export function daemonHome(): string {
    return join(homedir(), '.aidex');
}

export function keyPath(): string {
    return join(daemonHome(), 'daemon.key');
}

export function stateDir(): string {
    return join(daemonHome(), 'daemon');
}

/** Canonical directory of `build/index.js`, spelled like the relay spells it. */
export function canonicalCodeRoot(buildDir: string): string {
    return realpathSync.native(buildDir);
}

/** First 8 hexadecimal characters of the SHA-256 of the code root. */
export function codeRoot8(codeRoot: string): string {
    return createHash('sha256').update(codeRoot, 'utf-8').digest('hex').slice(0, 8);
}

export function stateFilePath(codeRoot: string): string {
    return join(stateDir(), `${codeRoot8(codeRoot)}.json`);
}

/**
 * Where a daemon that stopped taking sessions records itself while it finishes
 * calls. A relay never reads it, so a successor can be launched meanwhile.
 */
export function drainingFilePath(codeRoot: string, pid: number): string {
    return join(stateDir(), `${codeRoot8(codeRoot)}.draining.${pid}.json`);
}

export function drainingFilePaths(codeRoot: string): string[] {
    let names: string[];
    try {
        names = readdirSync(stateDir());
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw err;
    }
    const record = new RegExp(`^${codeRoot8(codeRoot)}\\.draining\\.\\d+\\.json$`);
    return names.filter((name) => record.test(name)).map((name) => join(stateDir(), name));
}

/** Waits between attempts at a file another process is on: about 0.9 s in all. */
const RETRY_DELAYS_MS: readonly number[] = [1, 2, 4, 8, 16, 32, ...Array<number>(13).fill(64)];

const failedWith = (err: unknown, codes: readonly string[]) => codes.includes((err as NodeJS.ErrnoException).code ?? '');

/**
 * Windows refuses to rename over, unlink or open a file while some other handle
 * is on it. Runs `op` again while it fails with one of `codes`, blocking the
 * thread, then throws its last error.
 */
function retryWhileHeld<T>(codes: readonly string[], op: () => T): T {
    for (const delay of RETRY_DELAYS_MS) {
        try {
            return op();
        } catch (err) {
            if (!failedWith(err, codes)) throw err;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
    return op();
}

export function writeStateFile(path: string, state: DaemonState): void {
    mkdirSync(dirname(path), { recursive: true });
    const staging = `${path}.${process.pid}.tmp`;
    writeFileSync(staging, JSON.stringify(state));
    try {
        retryWhileHeld(['EPERM'], () => renameSync(staging, path));
    } catch (err) {
        rmSync(staging, { force: true });
        throw err;
    }
}

/**
 * `null` when there is no file or it is not JSON. A file that stays held by
 * another process throws: that says nothing about what the file holds.
 */
export function readStateFile(path: string): DaemonState | null {
    let text: string;
    try {
        text = retryWhileHeld(['EPERM', 'EBUSY'], () => readFileSync(path, 'utf-8'));
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw err;
    }
    try {
        return JSON.parse(text) as DaemonState;
    } catch {
        return null;
    }
}

/**
 * Whether the file names a daemon other than `own`, from a single read that does
 * not block the thread. A file that is absent, held or not a state names nobody:
 * a daemon on its way out removes its file, which appoints no successor.
 */
export async function namesAnotherDaemon(path: string, own: { pid: number; instance: string }): Promise<boolean> {
    let current: Partial<DaemonState> | null;
    try {
        current = JSON.parse(await readFile(path, 'utf-8')) as Partial<DaemonState> | null;
    } catch {
        return false;
    }
    if (typeof current?.pid !== 'number' || !Number.isInteger(current.pid) || current.pid <= 0 || typeof current.instance !== 'string') return false;
    return current.pid !== own.pid || current.instance !== own.instance;
}

/**
 * Removes the file when it still names this daemon. Reading then removing is
 * not atomic: a daemon that publishes between the two loses its file. A file
 * that stays held by another process is logged and left behind, so that a
 * shutdown goes on.
 */
export function removeOwnStateFile(path: string, own: { pid: number; instance: string }): boolean {
    try {
        const current = readStateFile(path);
        if (current === null || current.pid !== own.pid || current.instance !== own.instance) {
            return false;
        }
        retryWhileHeld(['EBUSY', 'EPERM'], () => unlinkSync(path));
    } catch (err) {
        if (failedWith(err, ['ENOENT'])) return false;
        if (!failedWith(err, ['EBUSY', 'EPERM'])) throw err;
        console.error(`aidex daemon: the state file ${path} is held by another process and was left behind: ${(err as Error).message}`);
        return false;
    }
    return true;
}
