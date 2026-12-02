/**
 * MCP Server implementation for AiDex
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
    CallToolRequestSchema,
    ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { registerTools, handleToolCall } from './tools.js';
import { PRODUCT_NAME, PRODUCT_NAME_LOWER, PRODUCT_VERSION } from '../constants.js';

export interface McpServerOptions {
    /** AIDEX_TOOLS_DISABLE as the session holds it: `null` when not defined, left out to read the environment. */
    toolsDisable?: string | null;
    /** Runs a tool call in place of calling the handler directly; `signal` fires when the client cancels the request. */
    callTool?: (name: string, args: Record<string, unknown>, signal: AbortSignal) => ReturnType<typeof handleToolCall>;
}

/** An SDK Server with the AiDex tool handlers, not yet bound to a transport. */
export function buildMcpServer(options: McpServerOptions = {}): Server {
    const server = new Server(
        {
            name: PRODUCT_NAME_LOWER,
            version: PRODUCT_VERSION,
        },
        {
            capabilities: {
                tools: {},
            },
        }
    );

    // Register tool list handler
    server.setRequestHandler(ListToolsRequestSchema, async () => {
        return {
            tools: registerTools(options.toolsDisable),
        };
    });

    // Register tool call handler
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
        const args = request.params.arguments ?? {};
        return options.callTool
            ? options.callTool(request.params.name, args, extra.signal)
            : handleToolCall(request.params.name, args);
    });

    return server;
}

export function createServer() {
    const server = buildMcpServer();

    return {
        async start() {
            const transport = new StdioServerTransport();
            await server.connect(transport);
            console.error(`${PRODUCT_NAME} MCP server started`);
        },
    };
}
