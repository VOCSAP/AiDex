/**
 * Frame layer of the daemon protocol: the length prefix counts the type byte
 * and the payload, a frame is delivered only once whole, and a length above
 * the cap is refused as soon as its header is read.
 */

import { BUILD_URL } from './helpers/build-probe.js';

const { FrameReader, FrameType, MAX_PAYLOAD, PRE_AUTH_MAX_PAYLOAD, ProtocolError, encodeFrame } =
    await import(new URL('daemon/protocol.js', BUILD_URL).href);
const { codeRoot8 } = await import(new URL('daemon/state-file.js', BUILD_URL).href);

const frame = (type, payload) => {
    const body = Buffer.from(payload, 'utf-8');
    const head = Buffer.alloc(5);
    head.writeUInt32LE(body.length + 1, 0);
    head[4] = type;
    return Buffer.concat([head, body]);
};

describe('state file name', () => {
    test('the code root of the relay vector gives the root8 the relay computes', () => {
        // Same vector as root_id_vector in relay/src/paths.rs.
        expect(codeRoot8('C:\\Users\\x\\AiDex\\build')).toBe('9096ec6b');
    });
});

describe('frame encoding', () => {
    test('the length prefix counts the type byte and the payload', () => {
        const bytes = encodeFrame(FrameType.MCP, '{"a":1}');
        expect(bytes.readUInt32LE(0)).toBe(8);
        expect(bytes[4]).toBe(FrameType.MCP);
        expect(bytes.subarray(5).toString('utf-8')).toBe('{"a":1}');
    });

    test('an empty payload is a one-byte body', () => {
        const bytes = encodeFrame(FrameType.PING);
        expect([...bytes]).toEqual([1, 0, 0, 0, FrameType.PING]);
    });

    test('a payload above the maximum is refused', () => {
        expect(() => encodeFrame(FrameType.MCP, Buffer.alloc(MAX_PAYLOAD + 1))).toThrow(ProtocolError);
    });
});

describe('frame reassembly', () => {
    test('one frame split over three chunks is delivered once, whole', () => {
        const reader = new FrameReader(MAX_PAYLOAD);
        const bytes = frame(FrameType.MCP, '{"jsonrpc":"2.0","id":1}');
        expect(reader.push(bytes.subarray(0, 2))).toEqual([]);
        expect(reader.push(bytes.subarray(2, 9))).toEqual([]);
        const frames = reader.push(bytes.subarray(9));
        expect(frames).toHaveLength(1);
        expect(frames[0].type).toBe(FrameType.MCP);
        expect(frames[0].payload.toString('utf-8')).toBe('{"jsonrpc":"2.0","id":1}');
    });

    test('several frames in one chunk come out in order', () => {
        const reader = new FrameReader(MAX_PAYLOAD);
        const chunk = Buffer.concat([frame(FrameType.PING, ''), frame(FrameType.MCP, 'x'), frame(FrameType.BYE, '{}')]);
        expect(reader.push(chunk).map((f) => f.type)).toEqual([FrameType.PING, FrameType.MCP, FrameType.BYE]);
    });

    test('a frame cut short is never delivered', () => {
        const reader = new FrameReader(MAX_PAYLOAD);
        const bytes = frame(FrameType.MCP, 'a payload that never completes');
        expect(reader.push(bytes.subarray(0, bytes.length - 1))).toEqual([]);
    });

    test('a complete frame followed by the start of another delivers only the first', () => {
        const reader = new FrameReader(MAX_PAYLOAD);
        const next = frame(FrameType.MCP, 'second');
        const out = reader.push(Buffer.concat([frame(FrameType.MCP, 'first'), next.subarray(0, 3)]));
        expect(out.map((f) => f.payload.toString('utf-8'))).toEqual(['first']);
        expect(reader.push(next.subarray(3)).map((f) => f.payload.toString('utf-8'))).toEqual(['second']);
    });
});

describe('frame size limits', () => {
    test('a zero length is a protocol violation', () => {
        const reader = new FrameReader(MAX_PAYLOAD);
        expect(() => reader.push(Buffer.alloc(4))).toThrow(ProtocolError);
    });

    test('before authentication a length above 64 KiB is refused on its header alone', () => {
        const reader = new FrameReader();
        const head = Buffer.alloc(5);
        head.writeUInt32LE(PRE_AUTH_MAX_PAYLOAD + 2, 0);
        head[4] = FrameType.AUTH;
        expect(() => reader.push(head)).toThrow(ProtocolError);
    });

    test('a pre-authentication frame of exactly 64 KiB is accepted', () => {
        const reader = new FrameReader();
        const bytes = encodeFrame(FrameType.AUTH, Buffer.alloc(PRE_AUTH_MAX_PAYLOAD, 0x61));
        expect(reader.push(bytes)).toHaveLength(1);
    });

    test('raising the cap after authentication admits a larger frame', () => {
        const reader = new FrameReader();
        reader.maxPayload = MAX_PAYLOAD;
        const bytes = encodeFrame(FrameType.MCP, Buffer.alloc(PRE_AUTH_MAX_PAYLOAD + 1000, 0x61));
        expect(reader.push(bytes)).toHaveLength(1);
    });
});
