/**
 * The daemon's state file, `~/.aidex/daemon/<root8>.json`: how a relay finds
 * the port and the instance to expect. Written atomically; removed only by the
 * daemon that wrote it.
 */

import { createHash } from 'crypto';
import { mkdirSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync } from 'fs';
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

export function writeStateFile(path: string, state: DaemonState): void {
    mkdirSync(dirname(path), { recursive: true });
    const staging = `${path}.${process.pid}.tmp`;
    writeFileSync(staging, JSON.stringify(state));
    renameSync(staging, path);
}

export function readStateFile(path: string): DaemonState | null {
    let text: string;
    try {
        text = readFileSync(path, 'utf-8');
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
 * Removes the file when it still names this daemon. Reading then removing is
 * not atomic: a daemon that publishes between the two loses its file.
 */
export function removeOwnStateFile(path: string, own: { pid: number; instance: string }): boolean {
    const current = readStateFile(path);
    if (current === null || current.pid !== own.pid || current.instance !== own.instance) {
        return false;
    }
    try {
        unlinkSync(path);
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
        throw err;
    }
    return true;
}
