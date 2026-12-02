/**
 * One authenticated relay connection is one MCP session: an SDK Server bound
 * to a transport that speaks MCP frames.
 */

import { setMaxListeners } from 'events';
import { isAbsolute } from 'path';
import type { Server } from '@modelcontextprotocol/sdk/server/index.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import { JSONRPCMessageSchema, type JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { buildMcpServer } from '../server/mcp-server.js';
import { FrameType, MAX_PAYLOAD, type ErrorCode, type Frame } from './protocol.js';
import type { Router } from './router.js';

export const MAX_IN_FLIGHT = 32;
const REQUEST_REFUSED = -32000;
const INTERNAL_ERROR = -32603;

export interface Hello {
    proto: number;
    code_root: string;
    cwd: string;
    tools_disable: string | null;
    pid?: number;
    relay_version?: string;
}

export type HelloResult = { ok: true; hello: Hello } | { ok: false; code: ErrorCode; message: string };

/** Checks a HELLO payload against what the authentication settled. */
export function parseHello(payload: Buffer, expected: { proto: number; codeRoot: string }): HelloResult {
    const refuse = (code: ErrorCode, message: string): HelloResult => ({ ok: false, code, message });
    let body: unknown;
    try {
        body = JSON.parse(payload.toString('utf-8'));
    } catch {
        return refuse('hello_invalid', 'HELLO is not JSON');
    }
    if (typeof body !== 'object' || body === null || Array.isArray(body)) {
        return refuse('hello_invalid', 'HELLO is not an object');
    }
    const h = body as Record<string, unknown>;
    if (h.proto !== expected.proto) {
        return refuse('proto_mismatch', `HELLO proto ${String(h.proto)} differs from the authenticated ${expected.proto}`);
    }
    if (h.code_root !== expected.codeRoot) {
        return refuse('hello_invalid', 'HELLO code_root is not the code root of this daemon');
    }
    if (typeof h.cwd !== 'string' || !isAbsolute(h.cwd)) {
        return refuse('hello_invalid', 'HELLO cwd is not an absolute path');
    }
    if (h.tools_disable !== null && typeof h.tools_disable !== 'string') {
        return refuse('hello_invalid', 'HELLO tools_disable is neither null nor a string');
    }
    return {
        ok: true,
        hello: {
            proto: h.proto,
            code_root: h.code_root,
            cwd: h.cwd,
            tools_disable: h.tools_disable,
            pid: typeof h.pid === 'number' ? h.pid : undefined,
            relay_version: typeof h.relay_version === 'string' ? h.relay_version : undefined,
        },
    };
}

const idKey = (id: unknown): string => JSON.stringify(id);

/**
 * Carries JSON-RPC messages as MCP frames. Requests in flight are indexed by
 * their `id` and capped: a cancellation removes its request, because the SDK
 * answers a cancelled request with nothing.
 */
export class RelayTransport implements Transport {
    onclose?: () => void;
    onerror?: (error: Error) => void;
    onmessage?: (message: JSONRPCMessage) => void;

    private readonly inFlight = new Set<string>();
    private closed = false;

    constructor(
        private readonly write: (json: string) => void,
        private readonly maxInFlight: number = MAX_IN_FLIGHT,
    ) {}

    get inFlightCount(): number {
        return this.inFlight.size;
    }

    async start(): Promise<void> {}

    async send(message: JSONRPCMessage): Promise<void> {
        if (this.closed) return;
        const isResponse = 'id' in message && !('method' in message);
        if (isResponse) this.inFlight.delete(idKey(message.id));
        let json = JSON.stringify(message);
        if (Buffer.byteLength(json, 'utf-8') > MAX_PAYLOAD) {
            if (!isResponse) {
                this.onerror?.(new Error(`a message of ${Buffer.byteLength(json, 'utf-8')} bytes exceeds the frame limit and was dropped`));
                return;
            }
            json = JSON.stringify({
                jsonrpc: '2.0',
                id: message.id,
                error: { code: INTERNAL_ERROR, message: 'aidex daemon: response exceeds 16 MiB' },
            });
        }
        this.write(json);
    }

    async close(): Promise<void> {
        if (this.closed) return;
        this.closed = true;
        this.inFlight.clear();
        this.onclose?.();
    }

    /** One MCP frame payload, as the relay forwarded it. */
    receive(raw: string): void {
        let message: JSONRPCMessage;
        try {
            message = JSONRPCMessageSchema.parse(JSON.parse(raw));
        } catch (err) {
            this.onerror?.(err instanceof Error ? err : new Error(String(err)));
            return;
        }
        if ('method' in message && 'id' in message) {
            const key = idKey(message.id);
            if (!this.inFlight.has(key) && this.inFlight.size >= this.maxInFlight) {
                this.write(JSON.stringify({
                    jsonrpc: '2.0',
                    id: message.id,
                    error: {
                        code: REQUEST_REFUSED,
                        message: `aidex daemon: ${this.maxInFlight} requests already in flight on this session; this call was NOT executed, retry`,
                    },
                }));
                return;
            }
            this.inFlight.add(key);
        } else if ('method' in message && message.method === 'notifications/cancelled') {
            const target = (message.params as { requestId?: unknown } | undefined)?.requestId;
            if (target !== undefined) this.inFlight.delete(idKey(target));
        }
        this.onmessage?.(message);
    }
}

export class Session {
    readonly transport: RelayTransport;
    private readonly server: Server;
    /** Cancels the calls of this session still waiting for a lane once the connection is gone. */
    private readonly closing = new AbortController();

    constructor(
        readonly id: string,
        readonly hello: Hello,
        private readonly send: (type: number, payload?: string) => void,
        router: Router,
        maxInFlight?: number,
    ) {
        this.transport = new RelayTransport((json) => this.send(FrameType.MCP, json), maxInFlight);
        setMaxListeners((maxInFlight ?? MAX_IN_FLIGHT) + 1, this.closing.signal);
        this.server = buildMcpServer({
            toolsDisable: hello.tools_disable,
            callTool: (name, args, signal) => this.callOnce(router, name, args, signal),
        });
    }

    /**
     * One controller per call, aborted by the client's cancel or by the session
     * closing. AbortSignal.any is avoided: on a long-lived signal it keeps one
     * entry per call (nodejs/node#55351).
     */
    private async callOnce(router: Router, name: string, args: Record<string, unknown>, signal: AbortSignal) {
        const own = new AbortController();
        const abort = () => own.abort();
        if (signal.aborted || this.closing.signal.aborted) own.abort();
        signal.addEventListener('abort', abort, { once: true });
        this.closing.signal.addEventListener('abort', abort, { once: true });
        try {
            return await router.call(name, args, { cwd: this.hello.cwd, signal: own.signal });
        } finally {
            signal.removeEventListener('abort', abort);
            this.closing.signal.removeEventListener('abort', abort);
        }
    }

    get inFlight(): number {
        return this.transport.inFlightCount;
    }

    async open(): Promise<void> {
        await this.server.connect(this.transport);
    }

    handleFrame(frame: Frame): void {
        switch (frame.type) {
            case FrameType.MCP:
                this.transport.receive(frame.payload.toString('utf-8'));
                break;
            case FrameType.PING:
                this.send(FrameType.PONG);
                break;
            default:
                break;
        }
    }

    async close(): Promise<void> {
        this.closing.abort();
        await this.server.close();
    }
}
