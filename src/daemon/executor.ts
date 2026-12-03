/**
 * Where a routed call runs. The router decides when a call may start; an
 * executor runs it and says when its background work is over.
 */

import { runInBackgroundScope } from '../commands/background-tasks.js';
import { runWithBusyTimeout } from '../db/busy-timeout.js';
import { handleToolCall, type ToolCallOptions } from '../server/tools.js';
import type { Lane } from './routes.js';

export type ToolResult = Awaited<ReturnType<typeof handleToolCall>>;

export interface RoutedCall {
    lane: Lane;
    name: string;
    args: Record<string, unknown>;
    options: ToolCallOptions;
    /** SQLite wait for this call; `null` leaves the default. */
    busyMs: number | null;
    /** Aborted when the client cancels the call or its session closes; a call still queued then never starts. */
    signal?: AbortSignal;
    /** The tool's own bound, for executors without a bound of their own. */
    timeoutMs?: number;
    /** A stop of the daemon waits for this call instead of ending its worker. */
    finishOnStop?: boolean;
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

/** Runs calls on the thread that calls it, several at a time, each with its own SQLite wait. */
export class InThreadExecutor implements Executor {
    constructor(private readonly handler: typeof handleToolCall = handleToolCall) {}

    async run(call: RoutedCall): Promise<Execution> {
        const scoped = runWithBusyTimeout(call.busyMs, () =>
            runInBackgroundScope(() => this.handler(call.name, call.args, call.options)));
        const result = await scoped.result;
        return { result, background: scoped.settled() };
    }

    async close(): Promise<void> {}
}
