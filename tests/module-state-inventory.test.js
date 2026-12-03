/**
 * A process that serves several sessions keeps every module-level variable for
 * its whole life. Each one found in src/ is listed here with how it is treated,
 * so a state added by a merge or a feature cannot reach a shared process unseen.
 *
 * The scan is textual and has blind spots; the scanner documents them and the
 * last test pins them.
 */

import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath } from 'url';
import { describe, expect, test } from '@jest/globals';

import { scanModuleState } from './helpers/module-state-scan.js';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const SRC_ROOT = process.env.AIDEX_TEST_SRC_ROOT ?? join(REPO_ROOT, 'src');

const PER_ISOLATE = 'per isolate: each worker keeps its own, nothing shared across workers';
const HOST_WORKER = 'host worker only: viewer, Log Hub and progress server run in one worker';
const SET_AT_WORKER_BOOT = 'knob set by the host at worker start or per call';

const INVENTORY = {
    'commands/background-tasks.ts:pending': 'registry read by the host before it recycles a worker',
    'commands/global/global-query.ts:cacheEnabled': SET_AT_WORKER_BOOT,
    'commands/global/global-query.ts:queryCache': 'per isolate; switched off in a shared process, where one isolate cannot invalidate another',
    'daemon/remote-embedder.ts:portStates': 'per isolate; one entry per embedding port, keyed weakly by the port',
    'db/busy-timeout.ts:busyTimeoutMs': SET_AT_WORKER_BOOT,
    'embeddings/embedder.ts:embedderFactory': SET_AT_WORKER_BOOT,
    'embeddings/embedder.ts:embedders': 'per isolate; a shared process swaps createEmbedder for a remote embedder',
    'embeddings/index.ts:_instance': PER_ISOLATE,
    'embeddings/store.ts:_db': 'per isolate connection to global.db, closed at shutdown',
    'embeddings/store.ts:_dbBusyTimeout': 'wait last applied to _db, so a changed setting reaches the open connection',
    'embeddings/store.ts:_vecLoaded': PER_ISOLATE,
    'llm/index.ts:_instance': PER_ISOLATE,
    'llm/index.ts:_upgradeAttempted': 'reset when the real module fails to load, so one failure is not permanent',
    'loghub/log-server.ts:blobs': HOST_WORKER,
    'loghub/log-server.ts:controlStore': HOST_WORKER,
    'loghub/log-server.ts:insertStmt': HOST_WORKER,
    'loghub/log-server.ts:logBuffer': HOST_WORKER,
    'loghub/log-server.ts:logConfig': HOST_WORKER,
    'loghub/log-server.ts:logDb': HOST_WORKER,
    'loghub/log-server.ts:logServer': HOST_WORKER,
    'loghub/log-server.ts:panelStore': HOST_WORKER,
    'parser/tree-sitter.ts:parsers': PER_ISOLATE,
    'viewer/progress.ts:doneCount': 'not Node state: JavaScript of the progress page inside a template string (scan false positive); also holds skipCount and errCount',
    'viewer/progress.ts:progressServer': HOST_WORKER,
    'viewer/progress.ts:sseClients': HOST_WORKER,
    'viewer/server.ts:fileWatcher': HOST_WORKER,
    'viewer/server.ts:servedProjectPath': HOST_WORKER,
    'viewer/server.ts:server': HOST_WORKER,
    'viewer/server.ts:startQueue': HOST_WORKER,
    'viewer/server.ts:viewerDb': HOST_WORKER,
    'viewer/server.ts:viewerDbPath': HOST_WORKER,
    'viewer/server.ts:wsDropCounts': HOST_WORKER,
    'viewer/server.ts:wss': HOST_WORKER,
};

function inventoryDrift(found, listed) {
    const known = new Set(listed);
    const seen = new Set(found);
    return {
        unlisted: found.filter(s => !known.has(s)),
        stale: listed.filter(s => !seen.has(s)),
    };
}

function sourceTree(files) {
    const root = mkdtempSync(join(tmpdir(), 'aidex-state-scan-'));
    for (const [name, text] of Object.entries(files)) {
        const file = join(root, name);
        mkdirSync(dirname(file), { recursive: true });
        writeFileSync(file, text);
    }
    return root;
}

describe('module-level state inventory', () => {
    test('every module-level state in src/ is listed with its treatment, and every entry still exists', () => {
        const drift = inventoryDrift(scanModuleState(SRC_ROOT), Object.keys(INVENTORY));
        expect(drift).toEqual({ unlisted: [], stale: [] });
    });

    test('a new state outside the list is reported', () => {
        const root = sourceTree({
            'feature/cache.ts': [
                'let lastResult = null;',
                'export var counter = 0;',
                'const seen = new Set<string>();',
                'export const byProject: Map<string, number> = new Map();',
                'const queue: string[] = [];',
                'const options: Record<string, string> = {};',
                '',
            ].join('\n'),
        });
        try {
            const found = scanModuleState(root);
            expect(found).toEqual([
                'feature/cache.ts:byProject',
                'feature/cache.ts:counter',
                'feature/cache.ts:lastResult',
                'feature/cache.ts:options',
                'feature/cache.ts:queue',
                'feature/cache.ts:seen',
            ]);
            expect(inventoryDrift(found, Object.keys(INVENTORY)).unlisted).toEqual(found);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('an entry whose state was removed is reported as stale', () => {
        const drift = inventoryDrift(scanModuleState(SRC_ROOT), [...Object.keys(INVENTORY), 'gone/file.ts:cache']);
        expect(drift.stale).toContain('gone/file.ts:cache');
    });

    test('indented declarations and constants built with content are not module state', () => {
        const root = sourceTree({
            'a.ts': [
                'const KEYWORDS = new Set([\'a\', \'b\']);',
                'const LIMITS = { max: 3 };',
                'function f() {',
                '    let local = 0;',
                '    const cache = new Map();',
                '}',
                '',
            ].join('\n'),
        });
        try {
            expect(scanModuleState(root)).toEqual([]);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });

    test('known blind spots stay blind: the scan is not a proof of absence', () => {
        const root = sourceTree({
            'blind.ts': [
                'export const hub = new Hub();',
                'const store = createStore();',
                'const filled = new Map([[1, 2]]);',
                'let first = 1, second = 2;',
                'class K { static shared = new Map(); }',
                '',
            ].join('\n'),
        });
        try {
            expect(scanModuleState(root)).toEqual(['blind.ts:first']);
        } finally {
            rmSync(root, { recursive: true, force: true });
        }
    });
});
