/**
 * The relay harness itself: rpc() must hand each JSON-RPC response to the call
 * that owns its id, whatever the arrival order, without stealing the frames
 * that other tests read with next(). Driven by a hand-fed socket, no daemon.
 */

import { EventEmitter } from 'events';

import { FrameClient, TYPE, rpc } from './helpers/daemon-harness.js';

class FakeSocket extends EventEmitter {
    constructor() {
        super();
        this.sent = [];
    }

    write(bytes) {
        const type = bytes[4];
        const body = bytes.subarray(5).toString('utf-8');
        this.sent.push({ type, body: type === TYPE.MCP ? JSON.parse(body) : body });
    }

    destroy() {
        this.emit('close');
    }
}

const frame = (type, value = '') => {
    const body = Buffer.from(typeof value === 'string' ? value : JSON.stringify(value), 'utf-8');
    const head = Buffer.alloc(5);
    head.writeUInt32LE(body.length + 1, 0);
    head[4] = type;
    return Buffer.concat([head, body]);
};

const reply = (id) => frame(TYPE.MCP, { jsonrpc: '2.0', id, result: { echo: id } });

const fixture = () => {
    const socket = new FakeSocket();
    return { socket, client: new FrameClient(socket) };
};

const settle = (promise) => promise.then((value) => ({ value }), (error) => ({ error: error.message }));

describe('rpc over one relay connection', () => {
    test('three concurrent calls answered 3, 1, 2 each resolve with their own response, quickly', async () => {
        const { socket, client } = fixture();
        const started = Date.now();
        const calls = [1, 2, 3].map((id) => settle(rpc(client, { id, method: 'tools/call' }, 2000)));
        expect(socket.sent.map((s) => s.body.id)).toEqual([1, 2, 3]);
        socket.emit('data', reply(3));
        socket.emit('data', reply(1));
        socket.emit('data', reply(2));
        const results = await Promise.all(calls);
        expect(results.map((r) => r.value?.result?.echo)).toEqual([1, 2, 3]);
        expect(Date.now() - started).toBeLessThan(1000);
    });

    test('replies packed in one chunk out of order are all delivered', async () => {
        const { socket, client } = fixture();
        const calls = [1, 2, 3].map((id) => settle(rpc(client, { id, method: 'tools/call' }, 2000)));
        socket.emit('data', Buffer.concat([reply(2), reply(3), reply(1)]));
        expect((await Promise.all(calls)).map((r) => r.value?.id)).toEqual([1, 2, 3]);
    });

    test('frames no pending call owns stay readable by next(), in arrival order', async () => {
        const { socket, client } = fixture();
        const call = settle(rpc(client, { id: 5, method: 'tools/call' }, 2000));
        socket.emit('data', Buffer.concat([frame(TYPE.PONG), reply(9), reply(5), frame(TYPE.BYE, 'bye')]));
        expect((await call).value.id).toBe(5);
        expect((await client.next(200)).type).toBe(TYPE.PONG);
        const foreign = await client.next(200);
        expect(foreign.type).toBe(TYPE.MCP);
        expect(JSON.parse(foreign.payload.toString('utf-8')).id).toBe(9);
        expect((await client.next(200)).type).toBe(TYPE.BYE);
    });

    test('a pending call rejects when the connection closes', async () => {
        const { socket, client } = fixture();
        const call = settle(rpc(client, { id: 1, method: 'tools/call' }, 2000));
        socket.destroy();
        expect((await call).error).toMatch(/closed/);
    });

    test('a call rejects at its timeout, and its late reply is left for next()', async () => {
        const { socket, client } = fixture();
        const call = settle(rpc(client, { id: 1, method: 'tools/call' }, 100));
        expect((await call).error).toMatch(/100 ms/);
        socket.emit('data', reply(1));
        expect(JSON.parse((await client.next(200)).payload.toString('utf-8')).id).toBe(1);
    });

    test('a second concurrent call with the same id is refused instead of misrouted', async () => {
        const { socket, client } = fixture();
        const first = settle(rpc(client, { id: 4, method: 'tools/call' }, 2000));
        const second = await settle(rpc(client, { id: 4, method: 'tools/call' }, 2000));
        expect(second.error).toMatch(/already pending/);
        expect(socket.sent).toHaveLength(1);
        socket.emit('data', reply(4));
        expect((await first).value.id).toBe(4);
    });
});
