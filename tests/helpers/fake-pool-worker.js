/**
 * A stand-in for the tool worker that speaks its protocol and does what the
 * call name says, so the pool can be exercised without the tool handlers.
 *
 *   aidex_echo        answers with its thread id and its arguments
 *   aidex_sleep       answers after args.ms
 *   aidex_hang        never answers
 *   aidex_crash       ends the worker thread
 *   aidex_background  answers at once, reports its background work over after args.ms
 *   aidex_never_ends  answers at once, never reports its background work over
 *
 * workerData.crashOnceFile: the first worker to create that file exits before ready.
 */

import { closeSync, existsSync, openSync } from 'node:fs';
import { parentPort, threadId, workerData } from 'node:worker_threads';

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

if (workerData.crashOnceFile) {
    let first = false;
    try {
        closeSync(openSync(workerData.crashOnceFile, 'wx'));
        first = true;
    } catch (err) {
        if (err.code !== 'EEXIST') throw err;
    }
    if (first) process.exit(9);
}
if (workerData.bootDelayMs) await wait(workerData.bootDelayMs);
if (workerData.bootCrash) process.exit(9);
if (workerData.bootCrashFile && existsSync(workerData.bootCrashFile)) process.exit(9);

const text = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });

parentPort.on('message', async (message) => {
    if (message.type === 'ping') {
        parentPort.postMessage({ type: 'pong', n: message.n, threadId });
        return;
    }
    const { id, name, args } = message;
    const answer = (value) => parentPort.postMessage({ type: 'result', id, result: text(value) });
    const done = () => parentPort.postMessage({ type: 'background', id });
    switch (name) {
        case 'aidex_sleep':
            await wait(args.ms);
            answer({ thread: threadId, slept: args.ms });
            done();
            break;
        case 'aidex_hang':
            break;
        case 'aidex_crash':
            process.exit(7);
        case 'aidex_background':
            answer({ thread: threadId });
            await wait(args.ms);
            done();
            break;
        case 'aidex_never_ends':
            answer({ thread: threadId });
            break;
        default:
            answer({ thread: threadId, args, busyMs: message.busyMs, models: Boolean(workerData.models) });
            done();
    }
});

parentPort.postMessage({ type: 'ready', threadId });
