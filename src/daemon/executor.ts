/**
 * Where a routed call runs. The router decides when a call may start; an
 * executor runs it and says when its background work is over.
 */

import { runInBackgroundScope } from '../commands/background-tasks.js';
import { setBusyTimeout } from '../db/busy-timeout.js';
import { handleToolCall, type ToolCallOptions } from '../server/tools.js';

export type ToolResult = Awaited<ReturnType<typeof handleToolCall>>;

export interface RoutedCall {
    name: string;
    args: Record<string, unknown>;
    options: ToolCallOptions;
    /** SQLite wait for this call; `null` leaves the default. */
    busyMs: number | null;
}

export interface Execution {
    result: ToolResult;
    /** Resolves once the work the call started without awaiting it has finished. */
    background: Promise<void>;
}

export interface Executor {
    run(call: RoutedCall): Promise<Execution>;
    close(): Promise<void>;
}

/**
 * Runs calls on the thread that calls it. The SQLite wait is state of the
 * isolate, so it is exact only while one call runs at a time.
 */
export class InThreadExecutor implements Executor {
    constructor(private readonly handler: typeof handleToolCall = handleToolCall) {}

    async run(call: RoutedCall): Promise<Execution> {
        setBusyTimeout(call.busyMs);
        try {
            const scoped = runInBackgroundScope(() => this.handler(call.name, call.args, call.options));
            const result = await scoped.result;
            return { result, background: scoped.settled() };
        } finally {
            setBusyTimeout(null);
        }
    }

    async close(): Promise<void> {}
}
