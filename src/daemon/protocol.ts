/**
 * Frames exchanged between a relay (or the CLI) and the daemon.
 *
 * A frame is a u32 little-endian length that counts the type byte and the
 * payload, one type byte, then the payload.
 */

export const FrameType = {
    CHALLENGE: 0x01,
    AUTH: 0x02,
    AUTH_OK: 0x03,
    HELLO: 0x04,
    WELCOME: 0x05,
    MCP: 0x10,
    BYE: 0x12,
    PING: 0x13,
    PONG: 0x14,
    ERROR: 0x15,
    CONTROL: 0x20,
} as const;

export const PROTO_MIN = 1;
export const PROTO_MAX = 1;

export const MAX_PAYLOAD = 16 * 1024 * 1024;
/** Largest payload accepted from a peer that has not yet proven the shared key. */
export const PRE_AUTH_MAX_PAYLOAD = 64 * 1024;

export type ErrorCode =
    | 'proto_mismatch'
    | 'hello_invalid'
    | 'session_limit'
    | 'shutting_down'
    | 'control_invalid';

export interface Frame {
    type: number;
    payload: Buffer;
}

export class ProtocolError extends Error {}

export function encodeFrame(type: number, payload: Buffer | string = ''): Buffer {
    const body = typeof payload === 'string' ? Buffer.from(payload, 'utf-8') : payload;
    if (body.length > MAX_PAYLOAD) {
        throw new ProtocolError(`frame payload of ${body.length} bytes exceeds ${MAX_PAYLOAD}`);
    }
    const head = Buffer.alloc(5);
    head.writeUInt32LE(body.length + 1, 0);
    head[4] = type;
    return Buffer.concat([head, body]);
}

export function encodeJson(type: number, value: unknown): Buffer {
    return encodeFrame(type, JSON.stringify(value));
}

/**
 * Reassembles frames from a byte stream. A length above `maxPayload` is
 * refused as soon as the header is read, before any of the body is buffered.
 */
export class FrameReader {
    private chunks: Buffer[] = [];
    private buffered = 0;

    constructor(public maxPayload: number = PRE_AUTH_MAX_PAYLOAD) {}

    push(chunk: Buffer): Frame[] {
        this.chunks.push(chunk);
        this.buffered += chunk.length;
        const frames: Frame[] = [];
        while (this.buffered >= 4) {
            if (this.chunks[0]!.length < 4) this.collapse();
            const length = this.chunks[0]!.readUInt32LE(0);
            if (length === 0 || length - 1 > this.maxPayload) {
                throw new ProtocolError(`frame length ${length} outside 1..${this.maxPayload + 1}`);
            }
            if (this.buffered < 4 + length) break;
            this.collapse();
            const all = this.chunks[0]!;
            frames.push({ type: all[4]!, payload: all.subarray(5, 4 + length) });
            const rest = all.subarray(4 + length);
            this.chunks = rest.length > 0 ? [rest] : [];
            this.buffered = rest.length;
        }
        return frames;
    }

    private collapse(): void {
        if (this.chunks.length > 1) this.chunks = [Buffer.concat(this.chunks)];
    }
}
