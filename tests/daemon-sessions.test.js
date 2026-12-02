/**
 * Sessions of a real daemon process: one SDK Server per connection, the tool
 * filter each session brings in its HELLO, and the bounds on connections,
 * sessions and requests in flight.
 */

import { join } from 'path';

import { BUILD_URL, runProbe } from './helpers/build-probe.js';
import {
    FrameClient,
    INITIALIZE,
    TYPE,
    authenticate,
    control,
    helloBody,
    makeHome,
    openSession,
    removeHome,
    rpc,
    startDaemon,
} from './helpers/daemon-harness.js';
import { registerTools } from '../build/server/tools.js';

const names = (tools) => tools.map((t) => t.name).sort();
const listed = async (client, id) => names((await rpc(client, { id, method: 'tools/list' })).result.tools);

describe('sessions of one daemon', () => {
    let home;
    let daemon;

    beforeAll(async () => {
        home = makeHome();
        daemon = await startDaemon(home, { env: { AIDEX_TOOLS_DISABLE: 'none' } });
    }, 30000);

    afterAll(async () => {
        await daemon.stop();
        removeHome(home);
    });

    test('initialize is answered by an aidex Server', async () => {
        const { client } = await openSession(daemon);
        const answer = await rpc(client, INITIALIZE(1));
        expect(answer.result.serverInfo.name).toBe('aidex');
        expect(answer.result.capabilities.tools).toBeDefined();
        client.close();
    });

    test('tools/list follows the tools_disable of the session, not the daemon environment', async () => {
        const absent = await openSession(daemon, { hello: { tools_disable: null } });
        const empty = await openSession(daemon, { hello: { tools_disable: '' } });
        const some = await openSession(daemon, { hello: { tools_disable: 'aidex_query,aidex_status' } });

        expect(await listed(absent.client, 1)).toEqual(names(registerTools(null)));
        expect(await listed(empty.client, 1)).toEqual(names(registerTools('')));
        expect(await listed(some.client, 1)).toEqual(names(registerTools('aidex_query,aidex_status')));
        expect(names(registerTools(null))).not.toEqual(names(registerTools('')));
        for (const s of [absent, empty, some]) s.client.close();
    });

    test('two sessions using the same JSON-RPC id are answered independently, and one closing leaves the other', async () => {
        const a = await openSession(daemon, { hello: { tools_disable: null } });
        const b = await openSession(daemon, { hello: { tools_disable: '' } });
        a.client.sendJson(TYPE.MCP, { jsonrpc: '2.0', id: 7, method: 'tools/list' });
        b.client.sendJson(TYPE.MCP, { jsonrpc: '2.0', id: 7, method: 'tools/list' });
        const fromA = JSON.parse((await a.client.next()).payload.toString('utf-8'));
        const fromB = JSON.parse((await b.client.next()).payload.toString('utf-8'));
        expect(fromA.id).toBe(7);
        expect(fromB.id).toBe(7);
        expect(fromA.result.tools.length).toBe(registerTools(null).length);
        expect(fromB.result.tools.length).toBe(registerTools('').length);

        a.client.close();
        expect(await listed(b.client, 8)).toEqual(names(registerTools('')));
        b.client.close();
    });

    test('a tool call is executed and answered', async () => {
        const { client } = await openSession(daemon, { hello: { tools_disable: '' } });
        const answer = await rpc(client, {
            id: 3,
            method: 'tools/call',
            params: { name: 'aidex_status', arguments: { path: join(home, 'no-such-project') } },
        });
        expect(Array.isArray(answer.result.content)).toBe(true);
        client.close();
    });

    test('a request frame above 64 KiB is accepted once the peer has authenticated', async () => {
        const { client } = await openSession(daemon, { hello: { tools_disable: '' } });
        const path = join(home, 'x'.repeat(100 * 1024));
        const answer = await rpc(client, {
            id: 21,
            method: 'tools/call',
            params: { name: 'aidex_status', arguments: { path } },
        });
        expect(Array.isArray(answer.result.content)).toBe(true);
        client.close();
    });

    test('a request frame delivered in three pieces is executed once, whole', async () => {
        const { client } = await openSession(daemon);
        const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }), 'utf-8');
        const head = Buffer.alloc(5);
        head.writeUInt32LE(body.length + 1, 0);
        head[4] = TYPE.MCP;
        const bytes = Buffer.concat([head, body]);
        client.sendRaw(bytes.subarray(0, 3));
        await new Promise((r) => setTimeout(r, 40));
        client.sendRaw(bytes.subarray(3, 20));
        await new Promise((r) => setTimeout(r, 40));
        client.sendRaw(bytes.subarray(20));
        const first = await client.next();
        expect(JSON.parse(first.payload.toString('utf-8')).id).toBe(11);
        await expect(client.next(300)).rejects.toThrow(/no frame/);
        client.close();
    });

    test('PING is answered by PONG and BYE closes the connection', async () => {
        const { client } = await openSession(daemon);
        client.send(TYPE.PING);
        const pong = await client.next();
        expect(pong.type).toBe(TYPE.PONG);
        expect(pong.payload).toHaveLength(0);
        client.send(TYPE.BYE, JSON.stringify({ reason: 'stdin closed' }));
        expect(await client.closedWithin(3000)).toBe(true);
    });

    test('a session count in status follows opening and closing', async () => {
        const before = (await control(daemon, 'status')).body.sessions;
        const one = await openSession(daemon);
        const two = await openSession(daemon);
        expect((await control(daemon, 'status')).body.sessions).toBe(before + 2);
        one.client.close();
        two.client.close();
        await new Promise((r) => setTimeout(r, 200));
        expect((await control(daemon, 'status')).body.sessions).toBe(before);
    });

    describe('HELLO validation', () => {
        const refusedWith = async (extra) => {
            const client = await FrameClient.connect(daemon.state.port);
            const done = await authenticate(client, daemon.key);
            expect(done.ok).toBe(true);
            client.sendJson(TYPE.HELLO, helloBody(daemon.state, extra));
            const reply = await client.next();
            const closed = await client.closedWithin(3000);
            client.close();
            expect(reply.type).toBe(TYPE.ERROR);
            return { code: JSON.parse(reply.payload.toString('utf-8')).code, closed };
        };

        test('a code_root that is not the daemon\'s is hello_invalid', async () => {
            expect(await refusedWith({ code_root: `${daemon.state.code_root}-other` })).toEqual({ code: 'hello_invalid', closed: true });
        });

        test('a relative cwd is hello_invalid', async () => {
            expect((await refusedWith({ cwd: 'relative/dir' })).code).toBe('hello_invalid');
        });

        test('a tools_disable that is neither null nor a string is hello_invalid', async () => {
            expect((await refusedWith({ tools_disable: 5 })).code).toBe('hello_invalid');
        });

        test('a proto other than the authenticated one is proto_mismatch', async () => {
            expect((await refusedWith({ proto: 2 })).code).toBe('proto_mismatch');
        });
    });

    describe('CONTROL', () => {
        test('status answers over an authenticated connection', async () => {
            const reply = await control(daemon, 'status');
            expect(reply.type).toBe(TYPE.CONTROL);
            expect(reply.body).toMatchObject({
                ok: true,
                pid: daemon.child.pid,
                port: daemon.state.port,
                instance: daemon.state.instance,
                build_id: daemon.state.build_id,
            });
        });

        test('an unknown op is control_invalid', async () => {
            const client = await FrameClient.connect(daemon.state.port);
            await authenticate(client, daemon.key);
            client.sendJson(TYPE.CONTROL, { op: 'restart' });
            const reply = await client.next();
            expect(reply.type).toBe(TYPE.ERROR);
            expect(JSON.parse(reply.payload.toString('utf-8')).code).toBe('control_invalid');
            client.close();
        });

        test('a relay holding another key is not served', async () => {
            const reply = await control(daemon, 'status', { key: Buffer.alloc(32, 3) });
            expect(reply.authenticated).toBe(false);
        });
    });
});

describe('bounds', () => {
    let home;
    let daemon;

    beforeAll(async () => {
        home = makeHome();
        daemon = await startDaemon(home);
    }, 30000);

    afterAll(async () => {
        await daemon.stop();
        removeHome(home);
    });

    test('the 65th session is refused with session_limit and a slot frees when one closes', async () => {
        const open = [];
        for (let i = 0; i < 64; i += 1) open.push(await openSession(daemon));
        expect((await control(daemon, 'status')).body.sessions).toBe(64);

        const client = await FrameClient.connect(daemon.state.port);
        const done = await authenticate(client, daemon.key);
        expect(done.ok).toBe(true);
        client.sendJson(TYPE.HELLO, helloBody(daemon.state));
        const reply = await client.next();
        expect(reply.type).toBe(TYPE.ERROR);
        expect(JSON.parse(reply.payload.toString('utf-8')).code).toBe('session_limit');
        client.close();

        open.pop().client.close();
        await new Promise((r) => setTimeout(r, 300));
        const again = await openSession(daemon);
        expect(again.welcome.session_id).toBeDefined();
        again.client.close();
        for (const s of open) s.client.close();
    }, 60000);

    test('the 17th unauthenticated connection is dropped, and a silent one is closed after 9 s', async () => {
        const silent = [];
        for (let i = 0; i < 16; i += 1) {
            const c = await FrameClient.connect(daemon.state.port);
            expect((await c.next()).type).toBe(TYPE.CHALLENGE);
            silent.push(c);
        }
        const start = Date.now();

        const extra = await FrameClient.connect(daemon.state.port);
        expect(await extra.next(3000)).toBeNull();
        extra.close();

        const closedAt = await Promise.all(silent.map(async (c) => {
            expect(await c.closedWithin(14000)).toBe(true);
            return Date.now() - start;
        }));
        expect(Math.min(...closedAt)).toBeGreaterThan(7500);
        expect(Math.max(...closedAt)).toBeLessThan(12000);

        const after = await FrameClient.connect(daemon.state.port);
        expect((await after.next()).type).toBe(TYPE.CHALLENGE);
        after.close();
    }, 40000);
});

describe('responses above the frame limit', () => {
    test('a response above 16 MiB becomes an internal error with the same id, a response of exactly 16 MiB passes', () => {
        const result = runProbe(`
            const { RelayTransport } = await import(${JSON.stringify(new URL('daemon/session.js', BUILD_URL).href)});
            const { MAX_PAYLOAD } = await import(${JSON.stringify(new URL('daemon/protocol.js', BUILD_URL).href)});

            const out = [];
            const errors = [];
            const transport = new RelayTransport((json) => out.push(json));
            transport.onerror = (err) => errors.push(err.message);

            const empty = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { pad: '' } }).length;
            await transport.send({ jsonrpc: '2.0', id: 1, result: { pad: 'x'.repeat(MAX_PAYLOAD - empty) } });
            await transport.send({ jsonrpc: '2.0', id: 'two', result: { pad: 'x'.repeat(MAX_PAYLOAD - empty + 1) } });
            await transport.send({ jsonrpc: '2.0', method: 'notifications/message', params: { pad: 'x'.repeat(MAX_PAYLOAD) } });

            const refused = JSON.parse(out[1]);
            console.log('PROBE_RESULT ' + JSON.stringify({
                written: out.length,
                exactBytes: Buffer.byteLength(out[0], 'utf-8'),
                exactIsResult: JSON.parse(out[0]).result !== undefined,
                refused,
                dropped: errors.length,
                maxPayload: MAX_PAYLOAD,
            }));
            process.exit(0);
        `);
        expect(result.written).toBe(2);
        expect(result.exactBytes).toBe(result.maxPayload);
        expect(result.exactIsResult).toBe(true);
        expect(result.refused.id).toBe('two');
        expect(result.refused.error.code).toBe(-32603);
        expect(result.refused.error.message).toMatch(/response exceeds 16 MiB/);
        expect(result.refused.result).toBeUndefined();
        expect(result.dropped).toBe(1);
    }, 60000);
});

describe('requests in flight on one session', () => {
    test('the 33rd concurrent request is refused unexecuted, and a response or a cancellation frees a slot', () => {
        const sdk = (file) => new URL(`../node_modules/@modelcontextprotocol/sdk/dist/esm/${file}`, import.meta.url).href;
        const result = runProbe(`
            const { RelayTransport } = await import(${JSON.stringify(new URL('daemon/session.js', BUILD_URL).href)});
            const { Server } = await import(${JSON.stringify(sdk('server/index.js'))});
            const { CallToolRequestSchema } = await import(${JSON.stringify(sdk('types.js'))});

            const server = new Server({ name: 't', version: '0' }, { capabilities: { tools: {} } });
            const gates = new Map();
            let delivered = 0;
            server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
                delivered += 1;
                await new Promise((resolve) => gates.set(extra.requestId, resolve));
                return { content: [] };
            });
            const out = [];
            const transport = new RelayTransport((json) => out.push(JSON.parse(json)));
            await server.connect(transport);

            const call = (id) => transport.receive(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'x', arguments: {} } }));
            const settle = () => new Promise((r) => setTimeout(r, 50));
            const refusals = () => out.filter((m) => m.error && m.error.code === -32000).map((m) => m.id);

            for (let id = 1; id <= 32; id += 1) call(id);
            await settle();
            const afterFill = { delivered, inFlight: transport.inFlightCount };

            call(33);
            await settle();
            const afterOverflow = { delivered, refused: refusals() };

            gates.get(1)();
            await settle();
            const answeredOne = out.some((m) => m.id === 1 && m.result);
            call(34);
            await settle();
            const afterResponse = { delivered, refused: refusals(), inFlight: transport.inFlightCount };

            transport.receive(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } }));
            call(35);
            await settle();
            const afterCancel = { delivered, refused: refusals(), inFlight: transport.inFlightCount };

            call('3');
            await settle();
            const stringId = { delivered, refused: refusals(), inFlight: transport.inFlightCount };

            console.log('PROBE_RESULT ' + JSON.stringify({ afterFill, afterOverflow, answeredOne, afterResponse, afterCancel, stringId }));
            process.exit(0);
        `);
        expect(result.afterFill).toEqual({ delivered: 32, inFlight: 32 });
        expect(result.afterOverflow).toEqual({ delivered: 32, refused: [33] });
        expect(result.answeredOne).toBe(true);
        expect(result.afterResponse).toEqual({ delivered: 33, refused: [33], inFlight: 32 });
        expect(result.afterCancel).toEqual({ delivered: 34, refused: [33], inFlight: 32 });
        expect(result.stringId).toEqual({ delivered: 34, refused: [33, '3'], inFlight: 32 });
    }, 60000);
});
