/**
 * `aidex daemon run`: the shared daemon process. The native addons and every
 * module a session needs are loaded before the port is opened, so a relay that
 * sees the port can talk at once and a daemon that cannot serve never publishes.
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { loadKey } from './auth.js';
import { canonicalCodeRoot, drainingFilePath, keyPath, ownBuildDir, stateFilePath } from './state-file.js';

/** Exit status that tells a relay the native addons do not load under this node. */
export const EXIT_ADDONS = 3;

function readBuildId(buildDir: string): string {
    try {
        return readFileSync(join(buildDir, '.build-id'), 'utf-8').trim();
    } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') return 'unknown';
        throw err;
    }
}

async function loadNativeAddons(): Promise<void> {
    try {
        const { default: Database } = await import('better-sqlite3');
        new Database(':memory:').close();
        await import('../parser/tree-sitter.js');
    } catch (err) {
        console.error(
            `aidex daemon: a native addon does not load under ${process.execPath} (node ${process.version}): ${(err as Error).message}\n`
            + 'Set AIDEX_NODE to the node binary the addons were built for, or run npm rebuild.',
        );
        process.exit(EXIT_ADDONS);
    }
}

export async function runDaemon(): Promise<void> {
    const buildDir = ownBuildDir();
    const codeRoot = canonicalCodeRoot(buildDir);
    let key: Buffer;
    try {
        key = loadKey(keyPath());
    } catch (err) {
        console.error(`aidex daemon: cannot use the shared key: ${(err as Error).message}`);
        process.exit(1);
    }

    await loadNativeAddons();
    const { parseIdleDelay, startDaemonServer } = await import('./server.js');
    const { ModelManager } = await import('./model-manager.js');
    const { remoteEmbedderFactory } = await import('./remote-embedder.js');
    const { setEmbedderFactory } = await import('../embeddings/embedder.js');

    const { EphemeralExecutor, LaneExecutor, Pool, SharedWorkerExecutor, WorkerBootTimeout, parseWorkerCeiling } = await import('./pool.js');
    const { Router } = await import('./router.js');
    const { declaredTools } = await import('../server/tools.js');

    const models = new ModelManager();
    setEmbedderFactory(remoteEmbedderFactory((model) => (texts) => models.embed(model, texts)));

    const ceiling = parseWorkerCeiling(process.env.AIDEX_DAEMON_WORKERS);
    if (ceiling.warning) console.error(`aidex daemon: ${ceiling.warning}`);
    const idle = parseIdleDelay(process.env.AIDEX_DAEMON_IDLE_SEC);
    if (idle.warning) console.error(`aidex daemon: ${idle.warning}`);
    const connectModels = () => models.connect();
    const pool = new Pool({ max: ceiling.max, connectModels });
    const longCalls = new EphemeralExecutor({ connectModels });
    const searchCalls = new SharedWorkerExecutor({ connectModels });
    const hostCalls = new SharedWorkerExecutor({ connectModels });
    try {
        await pool.start();
    } catch (err) {
        const slow = err instanceof WorkerBootTimeout;
        console.error(slow
            ? `aidex daemon: the tool workers are too slow to start: ${(err as Error).message}`
            : `aidex daemon: the tool workers do not start under ${process.execPath} (node ${process.version}): ${(err as Error).message}\n`
                + 'Set AIDEX_NODE to the node binary the addons were built for, or run npm rebuild.');
        await pool.close();
        await models.close();
        process.exit(slow ? 1 : EXIT_ADDONS);
    }
    const executor = new LaneExecutor({ read: pool, write: pool, long: longCalls, search: searchCalls, host: hostCalls });
    const router = new Router(executor, { tools: declaredTools() });

    process.on('unhandledRejection', (reason) => {
        console.error('aidex daemon: unhandled rejection:', reason);
    });

    let stopping = false;
    const stop = async () => {
        if (stopping) return;
        stopping = true;
        router.beginStop();
        await server.drain();
        await executor.close();
        await models.close();
        await server.close();
        process.exit(0);
    };
    const server = await startDaemonServer({
        key,
        codeRoot,
        buildId: readBuildId(buildDir),
        statePath: stateFilePath(codeRoot),
        startedAtMs: Math.round(Date.now() - process.uptime() * 1000),
        router,
        extraStatus: async () => ({
            pool: { ...pool.stats(), alive_threads: await pool.pingAll().catch(() => null) },
            long_workers: { live: longCalls.liveCount, created: longCalls.created },
            search_worker: { thread: await searchCalls.ping().catch(() => null), created: searchCalls.created },
            host_worker: { thread: await hostCalls.ping().catch(() => null), created: hostCalls.created },
            models: models.stats(),
        }),
        onStopRequested: () => void stop(),
        onRetired: () => void stop(),
        busy: () => executor.busy,
        limits: { idleMs: idle.idleMs },
        finishing: () => longCalls.finishing(),
        drainingPath: drainingFilePath(codeRoot, process.pid),
    });
    // The first signal stops like `daemon stop`; a second one waits for nothing.
    let signals = 0;
    const onSignal = () => {
        signals += 1;
        if (signals > 1) process.exit(1);
        void stop();
    };
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
    console.error(`aidex daemon listening on 127.0.0.1:${server.port}, instance ${server.instance}`);
}
