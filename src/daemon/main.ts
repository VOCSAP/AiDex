/**
 * `aidex daemon run`: the shared daemon process. The native addons and every
 * module a session needs are loaded before the port is opened, so a relay that
 * sees the port can talk at once and a daemon that cannot serve never publishes.
 */

import { loadKey } from './auth.js';
import { buildLatch, buildWasReplaced, readStartBuildId } from './build-watch.js';
import type { StopCause } from './server.js';
import { canonicalCodeRoot, drainingFilePath, keyPath, ownBuildDir, stateFilePath } from './state-file.js';

/** Exit status that tells a relay the native addons do not load under this node. */
export const EXIT_ADDONS = 3;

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

    // Read before the code is loaded: a build that lands during the load must not pass for this one.
    const buildId = await readStartBuildId(buildDir);
    await loadNativeAddons();
    const { parseIdleDelay, startDaemonServer } = await import('./server.js');
    const { ModelManager } = await import('./model-manager.js');
    const { remoteEmbedderFactory } = await import('./remote-embedder.js');
    const { setEmbedderFactory } = await import('../embeddings/embedder.js');

    const { EphemeralExecutor, LaneExecutor, Pool, SharedWorkerExecutor, WorkerBootTimeout, parseWorkerCeiling } = await import('./pool.js');
    const { Router } = await import('./router.js');
    const { declaredTools } = await import('../server/tools.js');
    const { resolveLlmCreds } = await import('../llm/config.js');

    // Until the state file is published there is no daemon to leave, and the floor of the pool has to start.
    let published = false;
    const buildReplaced = buildLatch(
        async () => published && buildWasReplaced(buildDir, buildId),
        () => {
            console.error('aidex daemon: the build on disk was replaced, stopping');
            void stop('build_replaced');
        },
    );

    const models = new ModelManager({ buildReplaced });
    setEmbedderFactory(remoteEmbedderFactory((model) => (texts) => models.embed(model, texts)));

    const ceiling = parseWorkerCeiling(process.env.AIDEX_DAEMON_WORKERS);
    if (ceiling.warning) console.error(`aidex daemon: ${ceiling.warning}`);
    const idle = parseIdleDelay(process.env.AIDEX_DAEMON_IDLE_SEC);
    if (idle.warning) console.error(`aidex daemon: ${idle.warning}`);
    const workers = { connectModels: () => models.connect(), buildReplaced };
    const pool = new Pool({ max: ceiling.max, ...workers });
    const longCalls = new EphemeralExecutor(workers);
    const searchCalls = new SharedWorkerExecutor(workers);
    const hostCalls = new SharedWorkerExecutor(workers);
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

    /** The variable of the daemon's environment the global LLM key is read from, if it is. */
    const llmKeyFromEnv = async () => {
        const creds = await resolveLlmCreds();
        return creds?.envVarName ? { var: creds.envVarName, source: creds.source } : null;
    };

    let stopping = false;
    const stop = async (cause?: StopCause) => {
        if (stopping) return;
        stopping = true;
        router.beginStop();
        await server.drain(cause);
        await executor.close();
        await models.close();
        await server.close();
        process.exit(0);
    };
    const server = await startDaemonServer({
        key,
        codeRoot,
        buildId,
        buildReplaced,
        statePath: stateFilePath(codeRoot),
        startedAtMs: Math.round(Date.now() - process.uptime() * 1000),
        router,
        extraStatus: async () => {
            // Waited for together: one after the other, held workers outlast the wait of `daemon status`.
            const [poolThreads, searchThread, hostThread, llmEnv] = await Promise.all([
                pool.pingAll().catch(() => null),
                searchCalls.ping().catch(() => null),
                hostCalls.ping().catch(() => null),
                // A llm.json the resolution cannot digest must not take `daemon status` down with it.
                llmKeyFromEnv().catch(() => null),
            ]);
            return {
                pool: { ...pool.stats(), alive_threads: poolThreads },
                long_workers: { live: longCalls.liveCount, created: longCalls.created, timeouts: longCalls.timeouts },
                search_worker: { thread: searchThread, created: searchCalls.created, timeouts: searchCalls.timeouts, overdue: searchCalls.overdue() },
                host_worker: { thread: hostThread, created: hostCalls.created, timeouts: hostCalls.timeouts, overdue: hostCalls.overdue() },
                models: models.stats(),
                llm_env: llmEnv,
            };
        },
        onStopRequested: () => void stop('requested'),
        onRetired: () => void stop(),
        busy: () => executor.busy,
        limits: { idleMs: idle.idleMs },
        finishing: () => longCalls.finishing(),
        drainingPath: drainingFilePath(codeRoot, process.pid),
    });
    published = true;
    // The first signal stops like `daemon stop`; a second one waits for nothing.
    let signals = 0;
    const onSignal = () => {
        signals += 1;
        if (signals > 1) process.exit(1);
        void stop('signal');
    };
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
    console.error(`aidex daemon listening on 127.0.0.1:${server.port}, instance ${server.instance}`);
}
