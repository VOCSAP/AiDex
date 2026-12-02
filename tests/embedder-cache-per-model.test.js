/**
 * The embeddings model is chosen per project (projects.embedding_model_id).
 * Alternating between two projects on two models must create each model once,
 * for query search and for indexing alike.
 *
 * The probe runs in a child process with its own HOME, so ~/.aidex/global.db
 * is a scratch database, and with @xenova/transformers replaced by a stub that
 * logs each pipeline() call: one call is one createEmbedder().
 */

import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath, pathToFileURL } from 'url';
import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';

import { resolveAidexNode } from './helpers/node-interpreter-guard.js';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BUILD_URL = pathToFileURL(join(REPO_ROOT, 'build') + '/').href;
const NODE_BIN = resolveAidexNode();

const JINA = 'jinaai/jina-embeddings-v2-base-code';
const NOMIC = 'nomic-ai/nomic-embed-text-v1.5';

const STUB_SOURCE = `
import { appendFileSync } from 'node:fs';
export const env = {};
export async function pipeline(task, huggingfaceId) {
    appendFileSync(process.env.EMBEDDER_STUB_LOG, huggingfaceId + '\\n');
    if (process.env.EMBEDDER_STUB_FAIL_ONCE && !globalThis.__failed) {
        globalThis.__failed = true;
        throw new Error('stub load failure');
    }
    await new Promise(resolve => setTimeout(resolve, 30));
    return async texts => ({
        data: new Float32Array(texts.length * 768).fill(huggingfaceId.length),
        dims: [texts.length, 768],
    });
}
`;

const HOOKS_SOURCE = `
const STUB_SOURCE = ${JSON.stringify(STUB_SOURCE)};
export async function resolve(specifier, context, next) {
    if (specifier === '@xenova/transformers') {
        return { url: 'aidex-stub:transformers', shortCircuit: true };
    }
    return next(specifier, context);
}
export async function load(url, context, next) {
    if (url === 'aidex-stub:transformers') {
        return { format: 'module', source: STUB_SOURCE, shortCircuit: true };
    }
    return next(url, context);
}
`;

const REGISTER_SOURCE = `
import { register } from 'node:module';
register(process.env.EMBEDDER_STUB_HOOKS_URL);
`;

const PROBE_SOURCE = `
const build = process.env.AIDEX_BUILD_URL;
const { GlobalDatabase } = await import(build + 'db/global-database.js');
const { createRealModule } = await import(build + 'embeddings/pipeline.js');
const { runSearch } = await import(build + 'embeddings/search.js');
const { _closeEmbeddingsDb } = await import(build + 'embeddings/store.js');

const scenario = process.env.EMBEDDER_SCENARIO;
const [dirA, dirB] = [process.env.PROJECT_A, process.env.PROJECT_B];
const stats = { files: 1, items: 1, methods: 0, types: 0, sizeBytes: 1, languages: [], lastIndexed: null };

const globalDb = new GlobalDatabase();
globalDb.registerProject(dirA, 'a', stats);
globalDb.registerProject(dirB, 'b', stats);
globalDb.close();

const mod = createRealModule();
await mod.enable(dirA, { model: 'jina-code' });
await mod.enable(dirB, { model: 'nomic-text' });

const search = dir => runSearch({ query: 'q', path: dir, mode: 'semantic', llm: 'off' });
const out = {};

if (scenario === 'alternate-search') {
    await search(dirA); await search(dirB); await search(dirA); await search(dirB);
} else if (scenario === 'alternate-indexing') {
    await mod.getEmbedder('jina-code'); await mod.getEmbedder('nomic-text');
    await mod.getEmbedder('jina-code'); await mod.getEmbedder('nomic-text');
    out.statusModelId = (await mod.status()).modelId;
    const firstValue = async id => (await (await mod.getEmbedder(id)).embed(['x']))[0][0];
    out.vectorMarkers = { jina: await firstValue('jina-code'), nomic: await firstValue('nomic-text') };
} else if (scenario === 'search-then-indexing') {
    await search(dirA); await search(dirB);
    await mod.getEmbedder('jina-code'); await mod.getEmbedder('nomic-text');
} else if (scenario === 'concurrent') {
    await Promise.all([search(dirA), search(dirA), mod.getEmbedder('jina-code'), search(dirB), search(dirB)]);
} else if (scenario === 'retry-after-failure') {
    out.first = await search(dirA).then(() => 'ok', e => e.message);
    out.second = await search(dirA).then(() => 'ok', e => e.message);
}

_closeEmbeddingsDb();
console.log('PROBE_RESULT ' + JSON.stringify(out));
`;

let work;

beforeAll(() => {
    work = mkdtempSync(join(tmpdir(), 'aidex-embedder-cache-'));
    writeFileSync(join(work, 'hooks.mjs'), HOOKS_SOURCE);
    writeFileSync(join(work, 'register.mjs'), REGISTER_SOURCE);
    writeFileSync(join(work, 'probe.mjs'), PROBE_SOURCE);
});

afterAll(() => {
    rmSync(work, { recursive: true, force: true });
});

function runProbe(scenario, extraEnv = {}) {
    const home = mkdtempSync(join(work, 'home-'));
    const projectA = join(home, 'project-a');
    const projectB = join(home, 'project-b');
    mkdirSync(projectA);
    mkdirSync(projectB);
    const log = join(home, 'pipeline-calls.log');
    writeFileSync(log, '');

    const r = spawnSync(NODE_BIN, ['--import', pathToFileURL(join(work, 'register.mjs')).href, join(work, 'probe.mjs')], {
        encoding: 'utf-8',
        env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            AIDEX_BUILD_URL: BUILD_URL,
            EMBEDDER_STUB_HOOKS_URL: pathToFileURL(join(work, 'hooks.mjs')).href,
            EMBEDDER_STUB_LOG: log,
            EMBEDDER_SCENARIO: scenario,
            PROJECT_A: projectA,
            PROJECT_B: projectB,
            ...extraEnv,
        },
    });
    if (r.status !== 0) throw new Error(`probe ${scenario} failed (${r.status}): ${r.stderr}\n${r.stdout}`);

    const line = r.stdout.split('\n').find(l => l.startsWith('PROBE_RESULT '));
    if (!line) throw new Error(`probe ${scenario} printed no result: ${r.stdout}${r.stderr}`);
    return {
        pipelineCalls: readFileSync(log, 'utf-8').split('\n').filter(Boolean),
        ...JSON.parse(line.slice('PROBE_RESULT '.length)),
    };
}

describe('per-model embedder table', () => {
    test('alternating searches over two projects on two models create each model once', () => {
        const { pipelineCalls } = runProbe('alternate-search');
        expect(pipelineCalls.slice().sort()).toEqual([JINA, NOMIC].sort());
    });

    test('alternating indexing-side requests create each model once and status reports the last model used', () => {
        const { pipelineCalls, statusModelId, vectorMarkers } = runProbe('alternate-indexing');
        expect(pipelineCalls.slice().sort()).toEqual([JINA, NOMIC].sort());
        expect(statusModelId).toBe('nomic-text');
        expect(vectorMarkers).toEqual({ jina: JINA.length, nomic: NOMIC.length });
    });

    test('search and indexing share one embedder per model', () => {
        const { pipelineCalls } = runProbe('search-then-indexing');
        expect(pipelineCalls.slice().sort()).toEqual([JINA, NOMIC].sort());
    });

    test('concurrent requests for the same model share one creation', () => {
        const { pipelineCalls } = runProbe('concurrent');
        expect(pipelineCalls.slice().sort()).toEqual([JINA, NOMIC].sort());
    });

    test('a failed creation is not remembered: the next request creates the model again', () => {
        const { pipelineCalls, first, second } = runProbe('retry-after-failure', { EMBEDDER_STUB_FAIL_ONCE: '1' });
        expect(first).toContain('stub load failure');
        expect(second).toBe('ok');
        expect(pipelineCalls).toEqual([JINA, JINA]);
    });
});
