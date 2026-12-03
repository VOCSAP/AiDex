/**
 * Mutual HMAC-SHA256 authentication between a relay and the daemon.
 *
 * Both MACs cover the exact bytes of the CHALLENGE and AUTH payloads as they
 * travelled; a caller must hand over those bytes, never a re-serialisation.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'crypto';
import { readFileSync, statSync } from 'fs';

const MAC_PREFIX = 'aidex-daemon-v1';
const KEY_HEX = /^[0-9a-fA-F]{64}$/;
const NONCE_TEXT = /^[A-Za-z0-9_-]{43}$/;

export function mac(key: Buffer, role: 'relay' | 'daemon', parts: readonly string[]): string {
    return createHmac('sha256', key)
        .update(`${MAC_PREFIX}|${role}|${parts.join('|')}`)
        .digest('base64url');
}

export function transcriptHash(payload: Buffer): string {
    return createHash('sha256').update(payload).digest('base64url');
}

export function relayMac(
    key: Buffer,
    p: { daemonNonce: string; relayNonce: string; challenge: Buffer; protoMin: number; protoMax: number },
): string {
    return mac(key, 'relay', [
        p.daemonNonce,
        p.relayNonce,
        transcriptHash(p.challenge),
        String(p.protoMin),
        String(p.protoMax),
    ]);
}

export function daemonMac(
    key: Buffer,
    p: { relayNonce: string; daemonNonce: string; challenge: Buffer; auth: Buffer; proto: number },
): string {
    return mac(key, 'daemon', [
        p.relayNonce,
        p.daemonNonce,
        transcriptHash(p.challenge),
        transcriptHash(p.auth),
        String(p.proto),
    ]);
}

/** Constant-time comparison of two MAC texts. */
export function macEquals(expected: string, presented: unknown): boolean {
    if (typeof presented !== 'string') return false;
    const a = Buffer.from(expected, 'utf-8');
    const b = Buffer.from(presented, 'utf-8');
    return a.length === b.length && timingSafeEqual(a, b);
}

export function newNonce(): string {
    return randomBytes(32).toString('base64url');
}

/** True for the 43-character base64url text of 32 bytes. */
export function isNonce(text: unknown): text is string {
    return typeof text === 'string' && NONCE_TEXT.test(text);
}

/**
 * Reads the 32-byte key from its 64 hexadecimal characters. On POSIX a key
 * readable by group or others, or owned by another user, is refused; on Windows the relay guards the ACL.
 */
export function loadKey(path: string): Buffer {
    if (process.platform !== 'win32') {
        const stat = statSync(path);
        const mode = stat.mode & 0o777;
        if ((mode & 0o077) !== 0) {
            throw new Error(`${path} grants rights to group or others (mode ${mode.toString(8)})`);
        }
        if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
            throw new Error(`${path} is not owned by the current user`);
        }
    }
    const text = readFileSync(path, 'utf-8').trim();
    if (!KEY_HEX.test(text)) {
        throw new Error(`${path} does not hold 64 hexadecimal characters`);
    }
    return Buffer.from(text, 'hex');
}
