/**
 * Model workers of the daemon: one worker thread per embedding model, shared by
 * every isolate through RemoteEmbedder, terminated after an idle delay and
 * never during an inference.
 *
 * Every scenario runs in a child process. An ESM resolve hook replaces
 * @xenova/transformers by a stub that logs each load, each inference and a
 * heartbeat per thread, so no real model is read.
 */

import { spawnSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';

import { BUILD_URL, runProbe } from './helpers/build-probe.js';

const STUB = `
import { appendFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { isMainThread, threadId } from 'node:worker_threads';

export const env = {};
let running = 0;
let maxRunning = 0;
const log = (entry) => appendFileSync(join(process.env.PROBE_WORK, 'stub.log'), JSON.stringify({ pid: process.pid, thread: threadId, main: isMainThread, ...entry }) + '\\n');

export async function pipeline(task, id) {
  const marker = join(process.env.PROBE_WORK, 'failed-once');
  if (process.env.STUB_FAIL_ONCE === '1' && !existsSync(marker)) {
    writeFileSync(marker, 'x');
    log({ event: 'load-failed', id });
    throw new Error('stub load failure');
  }
  log({ event: 'load', id });
  if (process.env.STUB_LOAD_MS) await new Promise((resolve) => setTimeout(resolve, Number(process.env.STUB_LOAD_MS)));
  setInterval(() => log({ event: 'alive' }), 100);
  const dim = id.includes('bge-small') ? 384 : 768;
  return async (texts) => {
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    log({ event: 'embed', n: texts.length, running, maxRunning });
    if (texts.includes('CRASH')) process.exit(3);
    const delay = texts.includes('SLOW') ? 1500 : Number(process.env.STUB_EMBED_MS || 0);
    if (delay > 0) await new Promise((resolve) => setTimeout(resolve, delay));
    const data = new Float32Array(texts.length * dim);
    texts.forEach((text, i) => {
      const seed = [...text].reduce((sum, ch) => sum + ch.charCodeAt(0), 0);
      for (let j = 0; j < dim; j += 1) data[i * dim + j] = ((seed + j) % 97) / 97;
    });
    running -= 1;
    return { data, dims: [texts.length, dim] };
  };
}
`;

const HOOKS = `
const stub = ${JSON.stringify(STUB)};
export async function resolve(specifier, context, next) {
  if (specifier === '@xenova/transformers') {
    return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true };
  }
  return next(specifier, context);
}
`;

const PRELUDE = `
import { readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';

const base =${JSON.stringify(new URL('./', BUILD_URL).href)};
const { ModelManager } = await import(base + 'daemon/model-manager.js');
const { setEmbedderFactory, getEmbedder } = await import(base + 'embeddings/embedder.js');
const { RemoteEmbedder, remoteEmbedderFactory, portEmbedSend } = await import(base + 'daemon/remote-embedder.js');
const { getModel } = await import(base + 'embeddings/model-registry.js');

const work = process.env.PROBE_WORK;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const lines = () => (existsSync(join(work, 'stub.log')) ? readFileSync(join(work, 'stub.log'), 'utf-8').trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const count = (event) => lines().filter((l) => l.event === event).length;
const jina = getModel('jina-code');
const nomic = getModel('nomic-text');
const bge = getModel('bge-small');
const settle = (promise) => promise.then((value) => ({ ok: true, value }), (error) => ({ ok: false, error: String(error.message) }));
writeFileSync(join(work, 'boot-wrapper.mjs'), [
  "import { appendFileSync } from 'node:fs';",
  "import { join } from 'node:path';",
  "import { workerData } from 'node:worker_threads';",
  "appendFileSync(join(process.env.PROBE_WORK, 'boot.log'), JSON.stringify({ model: workerData.modelId, t: Date.now() }) + '\\\\n');",
  'await import(' + JSON.stringify(base + 'daemon/model-worker.js') + ');',
].join('\\n'));
const workerUrl = pathToFileURL(join(work, 'boot-wrapper.mjs'));
const boots = () => (existsSync(join(work, 'boot.log')) ? readFileSync(join(work, 'boot.log'), 'utf-8').trim().split('\\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
const realTerminate = Worker.prototype.terminate;
const slowTerminate = (ms) => {
  Worker.prototype.terminate = function () { return new Promise((resolve) => setTimeout(() => resolve(realTerminate.call(this)), ms)); };
};
const restoreTerminate = () => { Worker.prototype.terminate = realTerminate; };
const finish = async (manager, result) => {
  if (manager) await manager.close();
  console.log('PROBE_RESULT ' + JSON.stringify(result));
  process.exit(0);
};
`;

const probe = (body, env = {}) => runProbe(PRELUDE + body, { hooksSource: HOOKS, env, timeoutMs: 90000 });

const ISOLATE = `
import { workerData, parentPort } from 'node:worker_threads';
const base = workerData.base;
const { setEmbedderFactory, getEmbedder } = await import(base + 'embeddings/embedder.js');
const { remoteEmbedderFactory, portEmbedSend, watchEmbedPort } = await import(base + 'daemon/remote-embedder.js');
const { getModel } = await import(base + 'embeddings/model-registry.js');
if (workerData.mode === 'junk') {
  const replies = [];
  workerData.port.on('message', (m) => replies.push(m));
  workerData.port.postMessage(null);
  workerData.port.postMessage({ model: 'jina-code', texts: ['x'] });
  workerData.port.postMessage({ id: 5, model: 'jina-code', texts: 'abc' });
  workerData.port.postMessage({ id: 6, model: 'jina-code', texts: ['ok', 3] });
  workerData.port.postMessage({ id: 7, texts: ['x'] });
  workerData.port.postMessage({ id: 8, model: 'jina-code', texts: ['fine'] });
  await new Promise((resolve) => setTimeout(resolve, 1000));
  parentPort.postMessage({ replies: replies.map((r) => ('error' in r ? { id: r.id, error: r.error } : { id: r.id, vectors: r.vectors.length })) });
} else if (workerData.mode === 'closed') {
  const send = portEmbedSend(workerData.port, 'jina-code');
  await send(['a']);
  parentPort.postMessage('first-done');
  await new Promise((resolve) => parentPort.once('message', resolve));
  const outcome = await Promise.race([
    send(['b']).then(() => 'resolved', (err) => 'rejected: ' + err.message),
    new Promise((resolve) => setTimeout(() => resolve('hung'), 1500)),
  ]);
  parentPort.postMessage({ outcome });
} else if (workerData.mode === 'closed-early') {
  watchEmbedPort(workerData.port);
  parentPort.postMessage('watching');
  await new Promise((resolve) => parentPort.once('message', resolve));
  const outcome = await Promise.race([
    portEmbedSend(workerData.port, 'jina-code')(['late']).then(() => 'resolved', (err) => 'rejected: ' + err.message),
    new Promise((resolve) => setTimeout(() => resolve('hung'), 1500)),
  ]);
  parentPort.postMessage({ outcome });
} else if (workerData.mode === 'two-models') {
  setEmbedderFactory(remoteEmbedderFactory((model) => portEmbedSend(workerData.port, model.id)));
  const jina = await getEmbedder(getModel('jina-code'));
  const bge = await getEmbedder(getModel('bge-small'));
  const [a, b] = await Promise.all([jina.embed(['alpha']), bge.embed(['beta'])]);
  parentPort.postMessage({ jinaDim: a[0].length, bgeDim: b[0].length });
} else if (workerData.mode === 'raw') {
  try {
    await portEmbedSend(workerData.port, 'no-such-model')(['x']);
    parentPort.postMessage({ rejected: false });
  } catch (err) {
    parentPort.postMessage({ rejected: true, message: err.message });
  }
} else {
  if (workerData.mode === 'remote') {
    setEmbedderFactory(remoteEmbedderFactory((model) => portEmbedSend(workerData.port, model.id)));
  }
  const embedder = await getEmbedder(getModel('jina-code'));
  const vectors = await embedder.embed(['alpha', 'beta']);
  parentPort.postMessage({ n: vectors.length, dim: vectors[0].length, isFloat32: vectors[0] instanceof Float32Array, head: Array.from(vectors[0].slice(0, 3)) });
}
`;

const ISOLATES = `
writeFileSync(join(work, 'isolate.mjs'), ${JSON.stringify(ISOLATE)});
const runIsolates = (manager, mode, howMany) => Promise.all(Array.from({ length: howMany }, () => new Promise((resolve, reject) => {
  const port = mode === 'local' ? undefined : manager.connect();
  const worker = new Worker(join(work, 'isolate.mjs'), { workerData: { base, mode, port }, transferList: port ? [port] : [] });
  worker.once('message', (m) => { resolve(m); worker.terminate(); });
  worker.once('error', reject);
})));
`;

describe('one model, many isolates', () => {
    test('isolates that reach the manager through a port cause a single model load', () => {
        const r = probe(`${ISOLATES}
            const manager = new ModelManager();
            const results = await runIsolates(manager, 'remote', 3);
            await finish(manager, { loads: count('load'), results, created: manager.stats().created });
        `);
        expect(r.loads).toBe(1);
        expect(r.created).toBe(1);
        for (const v of r.results) {
            expect(v).toMatchObject({ n: 2, dim: 768, isFloat32: true });
            expect(v.head).toEqual(r.results[0].head);
        }
    }, 120000);

    test('isolates that load the model themselves cost one load each', () => {
        const r = probe(`${ISOLATES}
            const results = await runIsolates(null, 'local', 3);
            await finish(null, { loads: count('load'), n: results.length });
        `);
        expect(r.loads).toBe(3);
    }, 120000);

    test('the main thread of the daemon gets a RemoteEmbedder and shares the worker with the isolates', () => {
        const r = probe(`${ISOLATES}
            const manager = new ModelManager();
            setEmbedderFactory(remoteEmbedderFactory((model) => (texts) => manager.embed(model, texts)));
            const embedder = await getEmbedder(jina);
            const own = await embedder.embed(['alpha', 'beta']);
            const others = await runIsolates(manager, 'remote', 2);
            await finish(manager, {
              isRemote: embedder instanceof RemoteEmbedder,
              loads: count('load'),
              sameVectors: others.every((o) => o.head.every((x, k) => x === own[0][k])),
              mainThreadLoads: lines().filter((l) => l.event === 'load' && l.main).length,
            });
        `);
        expect(r).toEqual({ isRemote: true, loads: 1, sameVectors: true, mainThreadLoads: 0 });
    }, 120000);

    test('a request for an unknown model id through the port is rejected, not lost', () => {
        const r = probe(`${ISOLATES}
            const manager = new ModelManager();
            const [answer] = await runIsolates(manager, 'raw', 1);
            await finish(manager, answer);
        `);
        expect(r.rejected).toBe(true);
        expect(r.message).toMatch(/Unknown embedding model/);
    }, 120000);
});

describe('a request that does not answer', () => {
    test('fails after its bound, the stuck worker is ended, and the next request loads the model again', () => {
        const r = probe(`
            const manager = new ModelManager({ requestTimeoutMs: 300 });
            const started = Date.now();
            const stuck = await settle(manager.embed(jina, ['SLOW']));
            const waited = Date.now() - started;
            const next = await settle(manager.embed(jina, ['fast']));
            await finish(manager, { stuck, waited, nextOk: next.ok, loads: count('load'), timeouts: manager.stats().timeouts });
        `);
        expect(r.stuck.ok).toBe(false);
        expect(r.stuck.error).toMatch(/did not answer within 300 ms/);
        expect(r.waited).toBeLessThan(1200);
        expect(r.nextOk).toBe(true);
        expect(r.loads).toBe(2);
        expect(r.timeouts).toBe(1);
    }, 120000);

    test('the bound starts when the inference starts: a slow model load does not fail the request', () => {
        const r = probe(`
            const manager = new ModelManager({ requestTimeoutMs: 800 });
            const first = await settle(manager.embed(jina, ['fast']));
            await finish(manager, { ok: first.ok, error: first.error ?? null, timeouts: manager.stats().timeouts });
        `, { STUB_LOAD_MS: '2000' });
        expect(r).toEqual({ ok: true, error: null, timeouts: 0 });
    }, 120000);

    test('two requests queued on a stuck worker count as one timeout', () => {
        const r = probe(`
            const manager = new ModelManager({ requestTimeoutMs: 300 });
            const both = await Promise.all([settle(manager.embed(jina, ['SLOW'])), settle(manager.embed(jina, ['SLOW']))]);
            await finish(manager, { both: both.map((b) => b.ok), timeouts: manager.stats().timeouts });
        `);
        expect(r).toEqual({ both: [false, false], timeouts: 1 });
    }, 120000);

    test('the replacement of a stuck worker starts only once the old thread has ended', () => {
        const r = probe(`
            const manager = new ModelManager({ requestTimeoutMs: 300, workerUrl });
            const t0 = Date.now();
            slowTerminate(700);
            const stuck = settle(manager.embed(jina, ['SLOW']));
            await sleep(450);
            const next = await settle(manager.embed(jina, ['fast']));
            await stuck;
            restoreTerminate();
            const starts = boots().map((b) => b.t - t0);
            await finish(manager, { nextOk: next.ok, starts });
        `);
        expect(r.nextOk).toBe(true);
        expect(r.starts).toHaveLength(2);
        expect(r.starts[1]).toBeGreaterThanOrEqual(900);
    }, 120000);

    test('the replacement of a stuck worker that is slow to end waits evictionWaitMs at most', () => {
        const r = probe(`
            const manager = new ModelManager({ requestTimeoutMs: 300, evictionWaitMs: 400, workerUrl });
            const t0 = Date.now();
            slowTerminate(3000);
            const stuck = settle(manager.embed(jina, ['SLOW']));
            await sleep(450);
            const next = await settle(manager.embed(jina, ['fast']));
            restoreTerminate();
            const starts = boots().map((b) => b.t - t0);
            await finish(manager, { nextOk: next.ok, starts });
        `);
        expect(r.nextOk).toBe(true);
        expect(r.starts).toHaveLength(2);
        expect(r.starts[1]).toBeGreaterThanOrEqual(750);
        expect(r.starts[1]).toBeLessThan(1800);
    }, 120000);

    test('a model that never finishes loading fails its request after the load bound and its worker is ended', () => {
        const r = probe(`
            const manager = new ModelManager({ loadTimeoutMs: 400 });
            const started = Date.now();
            const stalled = await settle(manager.embed(jina, ['fast']));
            const waited = Date.now() - started;
            await finish(manager, { stalled, waited, workers: manager.stats().workers.length, timeouts: manager.stats().timeouts });
        `, { STUB_LOAD_MS: '5000' });
        expect(r.stalled.ok).toBe(false);
        expect(r.stalled.error).toMatch(/jina-code model did not load within 400 ms/);
        expect(r.waited).toBeLessThan(2500);
        expect(r.workers).toBe(0);
        expect(r.timeouts).toBe(1);
    }, 120000);

    test('a load that fails at once leaves no load bound behind to stop the worker later', () => {
        const r = probe(`
            const manager = new ModelManager({ loadTimeoutMs: 400 });
            const failed = await settle(manager.embed(jina, ['a']));
            await sleep(700);
            await finish(manager, { failed: failed.ok, workers: manager.stats().workers.length, timeouts: manager.stats().timeouts });
        `, { STUB_FAIL_ONCE: '1' });
        expect(r).toEqual({ failed: false, workers: 1, timeouts: 0 });
    }, 120000);

    test('once the model has loaded, a request queued behind an inference is not failed by the load bound', () => {
        const r = probe(`
            const manager = new ModelManager({ loadTimeoutMs: 600, requestTimeoutMs: 5000 });
            const both = await Promise.all([settle(manager.embed(jina, ['a'])), settle(manager.embed(jina, ['b']))]);
            const slow = settle(manager.embed(jina, ['SLOW']));
            await sleep(100);
            const later = await Promise.all([slow, settle(manager.embed(jina, ['c']))]);
            await finish(manager, { both: both.map((b) => b.ok), later: later.map((l) => l.ok), timeouts: manager.stats().timeouts });
        `, { STUB_LOAD_MS: '300', STUB_EMBED_MS: '500' });
        expect(r).toEqual({ both: [true, true], later: [true, true], timeouts: 0 });
    }, 120000);

    test('an answer in time clears its timer', () => {
        const r = probe(`
            const manager = new ModelManager({ requestTimeoutMs: 400 });
            await manager.embed(jina, ['fast']);
            await sleep(700);
            await finish(manager, { workers: manager.stats().workers.length, timeouts: manager.stats().timeouts });
        `);
        expect(r).toEqual({ workers: 1, timeouts: 0 });
    }, 120000);
});

describe('a port the daemon closes before it is first used', () => {
    test('a send after the close rejects instead of hanging, once the isolate watches the port', () => {
        const r = probe(`
            ${ISOLATES}
            const manager = new ModelManager();
            const port = manager.connect();
            const worker = new Worker(join(work, 'isolate.mjs'), { workerData: { base, mode: 'closed-early', port }, transferList: [port] });
            await new Promise((resolve) => worker.once('message', resolve));
            await manager.close();
            await sleep(200);
            worker.postMessage('go');
            const answer = await new Promise((resolve) => worker.once('message', resolve));
            await worker.terminate();
            await finish(null, answer);
        `);
        expect(r.outcome).toBe('rejected: the daemon closed the embedding port');
    }, 120000);
});

describe('two models through one port', () => {
    test('each request gets the vectors of its own model, even when both are in flight', () => {
        const r = probe(`
            ${ISOLATES}
            const manager = new ModelManager();
            const [answer] = await runIsolates(manager, 'two-models', 1);
            await finish(manager, answer);
        `, { STUB_EMBED_MS: '150' });
        expect(r).toEqual({ jinaDim: 768, bgeDim: 384 });
    }, 120000);
});

describe('RemoteEmbedder', () => {
    test('disposing it leaves the daemon worker and its model in place', () => {
        const r = probe(`
            const manager = new ModelManager();
            const embedder = new RemoteEmbedder(jina, (texts) => manager.embed(jina, texts));
            await embedder.embed(['a']);
            await embedder.dispose();
            const again = await embedder.embed(['b']);
            await finish(manager, { loads: count('load'), workers: manager.stats().workers.length, again: again.length });
        `);
        expect(r).toEqual({ loads: 1, workers: 1, again: 1 });
    }, 120000);

    test('an empty list is answered without waking a worker', () => {
        const r = probe(`
            const manager = new ModelManager();
            const embedder = new RemoteEmbedder(jina, (texts) => manager.embed(jina, texts));
            const out = await embedder.embed([]);
            await finish(manager, { out, created: manager.stats().created, loads: count('load') });
        `);
        expect(r).toEqual({ out: [], created: 0, loads: 0 });
    }, 120000);
});

describe('idle eviction', () => {
    test('an idle worker is terminated, its thread really stops, and the next request reloads the model', () => {
        const r = probe(`
            const manager = new ModelManager({ modelIdleSec: 0.5 });
            await manager.embed(jina, ['a']);
            const before = manager.stats();
            await sleep(1500);
            const afterEviction = manager.stats();
            const heartbeatsA = count('alive');
            await sleep(600);
            const heartbeatsB = count('alive');
            await manager.embed(jina, ['b']);
            await finish(manager, { before, afterEviction, loadsAfterReload: count('load'), heartbeatStopped: heartbeatsA === heartbeatsB, createdAfterReload: manager.stats().created });
        `);
        expect(r.before.workers).toHaveLength(1);
        expect(r.afterEviction.workers).toHaveLength(0);
        expect(r.afterEviction.evicted).toBe(1);
        expect(r.heartbeatStopped).toBe(true);
        expect(r.loadsAfterReload).toBe(2);
        expect(r.createdAfterReload).toBe(2);
    }, 120000);

    test('a worker that served more than 8 texts is evicted on the short delay, one that served exactly 8 is not', () => {
        const r = probe(`
            const manager = new ModelManager({ modelIdleSec: 30, inflatedIdleSec: 0.5 });
            await manager.embed(jina, Array.from({ length: 9 }, (_, i) => 't' + i));
            await manager.embed(nomic, Array.from({ length: 8 }, (_, i) => 't' + i));
            const flagged = manager.stats().workers.map((w) => [w.model, w.inflated]);
            await sleep(1400);
            await finish(manager, { flagged, left: manager.stats().workers.map((w) => w.model) });
        `);
        expect(r.flagged).toEqual([['jina-code', true], ['nomic-text', false]]);
        expect(r.left).toEqual(['nomic-text']);
    }, 120000);

    test('a worker is not terminated while an inference runs, and a new request cancels the pending termination', () => {
        const r = probe(`
            const manager = new ModelManager({ modelIdleSec: 0.4 });
            await manager.embed(jina, ['a']);
            await sleep(200);
            const slow = settle(manager.embed(jina, ['SLOW']));
            await sleep(900);
            const during = manager.stats().workers.map((w) => ({ model: w.model, pending: w.pending }));
            const outcome = await slow;
            await sleep(1000);
            await finish(manager, { during, outcome: outcome.ok ? 'vectors' : outcome.error, afterIdle: manager.stats().workers.length, created: manager.stats().created });
        `);
        expect(r.during).toEqual([{ model: 'jina-code', pending: 1 }]);
        expect(r.outcome).toBe('vectors');
        expect(r.afterIdle).toBe(0);
        expect(r.created).toBe(1);
    }, 120000);

    test('closing terminates every worker, rejects what is pending and refuses new requests', () => {
        const r = probe(`
            const manager = new ModelManager();
            await manager.embed(jina, ['a']);
            const pending = settle(manager.embed(nomic, ['SLOW']));
            await sleep(300);
            await manager.close();
            const rejected = await pending;
            const heartbeatsA = count('alive');
            await sleep(500);
            const late = await settle(manager.embed(jina, ['b']));
            await finish(null, { workers: manager.stats().workers.length, pending: rejected.ok ? 'resolved' : rejected.error, heartbeatStopped: heartbeatsA === count('alive'), late: late.ok ? 'resolved' : late.error });
        `);
        expect(r.workers).toBe(0);
        expect(r.pending).toMatch(/exited/);
        expect(r.heartbeatStopped).toBe(true);
        expect(r.late).toMatch(/shut down/);
    }, 120000);
});

describe('worker limit', () => {
    test('a further model evicts the least recently used idle worker', () => {
        const r = probe(`
            const manager = new ModelManager({ maxModelWorkers: 2 });
            await manager.embed(jina, ['a']);
            await sleep(60);
            await manager.embed(nomic, ['a']);
            await sleep(60);
            await manager.embed(bge, ['a']);
            await finish(manager, { models: manager.stats().workers.map((w) => w.model).sort(), evicted: manager.stats().evicted });
        `);
        expect(r).toEqual({ models: ['bge-small', 'nomic-text'], evicted: 1 });
    }, 120000);

    test('with every worker busy the request is refused and the busy work completes', () => {
        const r = probe(`
            const manager = new ModelManager({ maxModelWorkers: 2 });
            const a = settle(manager.embed(jina, ['SLOW']));
            const b = settle(manager.embed(nomic, ['SLOW']));
            await sleep(300);
            const refused = await settle(manager.embed(bge, ['x']));
            const done = [await a, await b];
            await finish(manager, { refused: refused.ok ? 'resolved' : refused.error, done: done.map((d) => d.ok), workers: manager.stats().workers.length });
        `);
        expect(r.refused).toMatch(/limit reached/);
        expect(r.done).toEqual([true, true]);
        expect(r.workers).toBe(2);
    }, 120000);
});

describe('making room at the cap', () => {
    test('the replacement worker starts only after the evicted one has ended', () => {
        const r = probe(`
            const manager = new ModelManager({ maxModelWorkers: 1, workerUrl });
            await manager.embed(jina, ['a']);
            slowTerminate(600);
            const t0 = Date.now();
            await manager.embed(nomic, ['a']);
            const gap = boots()[1].t - t0;
            restoreTerminate();
            await finish(manager, { gap, models: manager.stats().workers.map((w) => w.model) });
        `);
        expect(r.models).toEqual(['nomic-text']);
        expect(r.gap).toBeGreaterThanOrEqual(550);
        expect(r.gap).toBeLessThan(1800);
    }, 120000);

    test('it does not wait longer than evictionWaitMs for a worker that is slow to end', () => {
        const r = probe(`
            const manager = new ModelManager({ maxModelWorkers: 1, evictionWaitMs: 400, workerUrl });
            await manager.embed(jina, ['a']);
            slowTerminate(3000);
            const t0 = Date.now();
            await manager.embed(nomic, ['a']);
            const gap = boots()[1].t - t0;
            restoreTerminate();
            await finish(manager, { gap });
        `);
        expect(r.gap).toBeGreaterThanOrEqual(350);
        expect(r.gap).toBeLessThan(1500);
    }, 120000);

    test('two new models arriving together at the cap never exceed it', () => {
        const r = probe(`
            const manager = new ModelManager({ maxModelWorkers: 1, workerUrl });
            await manager.embed(jina, ['a']);
            slowTerminate(300);
            const both = await Promise.all([settle(manager.embed(nomic, ['a'])), settle(manager.embed(bge, ['a']))]);
            restoreTerminate();
            await finish(manager, { ok: both.map((b) => b.ok), errors: both.map((b) => b.ok ? null : b.error), workers: manager.stats().workers.length, boots: boots().length });
        `);
        expect(r.ok.filter(Boolean)).toHaveLength(1);
        expect(r.errors.filter(Boolean)[0]).toMatch(/limit reached/);
        expect(r.workers).toBe(1);
        expect(r.boots).toBe(2);
    }, 120000);

    test('two requests for one new model during its creation share one worker', () => {
        const r = probe(`
            const manager = new ModelManager({ workerUrl });
            const both = await Promise.all([settle(manager.embed(jina, ['a'])), settle(manager.embed(jina, ['b']))]);
            await finish(manager, { ok: both.map((b) => b.ok), created: manager.stats().created, boots: boots().length });
        `);
        expect(r).toEqual({ ok: [true, true], created: 1, boots: 1 });
    }, 120000);

    test('closing while a replacement waits for the old worker starts no worker', () => {
        const r = probe(`
            const manager = new ModelManager({ maxModelWorkers: 1, workerUrl });
            await manager.embed(jina, ['a']);
            slowTerminate(800);
            const waiting = settle(manager.embed(nomic, ['a']));
            await sleep(200);
            await manager.close();
            const outcome = await waiting;
            await sleep(1200);
            restoreTerminate();
            await finish(null, { outcome: outcome.ok ? 'resolved' : outcome.error, boots: boots().length, workers: manager.stats().workers.length });
        `);
        expect(r.outcome).toMatch(/shut down/);
        expect(r.boots).toBe(1);
        expect(r.workers).toBe(0);
    }, 120000);

    test('a worker used more recently outlives one created earlier but used less recently', () => {
        const r = probe(`
            const manager = new ModelManager({ maxModelWorkers: 2 });
            await manager.embed(jina, ['a']);
            await sleep(60);
            await manager.embed(nomic, ['a']);
            await sleep(60);
            await manager.embed(jina, ['b']);
            await sleep(60);
            await manager.embed(bge, ['a']);
            await finish(manager, { models: manager.stats().workers.map((w) => w.model).sort() });
        `);
        expect(r.models).toEqual(['bge-small', 'jina-code']);
    }, 120000);
});

describe('requests arriving on a port', () => {
    test('invalid requests are answered with an error or dropped, never executed, and a valid one still works', () => {
        const r = probe(`${ISOLATES}
            const manager = new ModelManager();
            const port = manager.connect();
            const worker = new Worker(join(work, 'isolate.mjs'), { workerData: { base, mode: 'junk', port }, transferList: [port] });
            const answer = await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
            await finish(manager, { replies: answer.replies, loads: count('load'), embeds: count('embed') });
        `);
        const byId = Object.fromEntries(r.replies.map((x) => [x.id, x]));
        expect(r.replies).toHaveLength(4);
        expect(byId[5].error).toMatch(/array of strings/);
        expect(byId[6].error).toMatch(/array of strings/);
        expect(byId[7].error).toMatch(/names no model/);
        expect(byId[8]).toEqual({ id: 8, vectors: 1 });
        expect(r.embeds).toBe(1);
    }, 120000);

    test('after the manager closes the port, the next send is rejected at once', () => {
        const r = probe(`${ISOLATES}
            const manager = new ModelManager();
            const port = manager.connect();
            const worker = new Worker(join(work, 'isolate.mjs'), { workerData: { base, mode: 'closed', port }, transferList: [port] });
            await new Promise((resolve, reject) => { worker.once('message', resolve); worker.once('error', reject); });
            await manager.close();
            await sleep(300);
            worker.postMessage('go');
            const answer = await new Promise((resolve) => worker.once('message', resolve));
            await finish(null, answer);
        `);
        expect(r.outcome).toMatch(/^rejected: the daemon closed the embedding port/);
    }, 120000);
});

describe('failures', () => {
    test('a worker that dies fails what it was doing and the next request starts a new one', () => {
        const r = probe(`
            const manager = new ModelManager();
            const crashed = await settle(manager.embed(jina, ['CRASH']));
            const after = manager.stats();
            const next = await settle(manager.embed(jina, ['ok']));
            await finish(manager, { crashed: crashed.ok ? 'resolved' : crashed.error, workersAfterCrash: after.workers.length, next: next.ok, created: manager.stats().created });
        `);
        expect(r.crashed).toMatch(/jina-code model worker exited with code 3/);
        expect(r.workersAfterCrash).toBe(0);
        expect(r.next).toBe(true);
        expect(r.created).toBe(2);
    }, 120000);

    test('a model that fails to load is loaded again by the next request on the same worker', () => {
        const r = probe(`
            const manager = new ModelManager();
            const first = await settle(manager.embed(jina, ['a']));
            const second = await settle(manager.embed(jina, ['a']));
            await finish(manager, { first: first.ok ? 'resolved' : first.error, second: second.ok, failed: count('load-failed'), loaded: count('load'), created: manager.stats().created });
        `, { STUB_FAIL_ONCE: '1' });
        expect(r.first).toBe('stub load failure');
        expect(r.second).toBe(true);
        expect(r).toMatchObject({ failed: 1, loaded: 1, created: 1 });
    }, 120000);

    test('concurrent requests for one model run one inference at a time', () => {
        const r = probe(`
            const manager = new ModelManager();
            await Promise.all(Array.from({ length: 4 }, (_, i) => manager.embed(jina, ['t' + i])));
            await finish(manager, { maxRunning: Math.max(...lines().filter((l) => l.event === 'embed').map((l) => l.maxRunning)), embeds: count('embed'), loads: count('load') });
        `, { STUB_EMBED_MS: '120' });
        expect(r).toEqual({ maxRunning: 1, embeds: 4, loads: 1 });
    }, 120000);
});

describe('the daemon process', () => {
    test('installs the factory at startup, so its own embeddings run in a model worker', async () => {
        const result = await daemonSearchProbe();
        expect(result.searchAnswered).toBe(true);
        expect(result.daemonMainThreadLoads).toBe(0);
        expect(result.daemonWorkerThreadLoads).toBeGreaterThanOrEqual(1);
    }, 180000);
});

async function daemonSearchProbe() {
    const { existsSync, mkdirSync, mkdtempSync, writeFileSync } = await import('fs');
    const { tmpdir } = await import('os');
    const { pathToFileURL } = await import('url');
    const helpers = await import('./helpers/daemon-harness.js');

    const work = mkdtempSync(join(tmpdir(), 'aidex-model-daemon-'));
    const home = join(work, 'home');
    mkdirSync(join(home, '.aidex'), { recursive: true });
    const project = join(work, 'project');
    mkdirSync(project);
    writeFileSync(join(project, 'widget.ts'), 'export function renderWidget(name: string): string { return name.toUpperCase(); }\n');
    writeFileSync(join(work, 'hooks.mjs'), HOOKS);
    writeFileSync(join(work, 'register.mjs'), `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(join(work, 'hooks.mjs')).href)});\n`);

    const env = {
        NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --import ${pathToFileURL(join(work, 'register.mjs')).href}`.trim(),
        PROBE_WORK: work,
    };
    helpers.writeKey(home);
    writeFileSync(join(work, 'create-global-db.mjs'), `
        const { GlobalDatabase } = await import(${JSON.stringify(new URL('db/global-database.js', BUILD_URL).href)});
        const db = new GlobalDatabase();
        db.registerProject(${JSON.stringify(project)}, 'widget', { languages: ['typescript'], files: 1, items: 1, methods: 1, types: 0, sizeBytes: 1 });
        db.close();
    `);
    const created = spawnSync(helpers.NODE_BIN, [join(work, 'create-global-db.mjs')], {
        env: { ...process.env, HOME: home, USERPROFILE: home },
        encoding: 'utf-8',
    });
    if (created.status !== 0) throw new Error(`cannot create global.db: ${created.stderr}`);
    const daemon = await helpers.startDaemon(home, { env });
    try {
        const { client } = await helpers.openSession(daemon, { hello: { tools_disable: '' } });
        const call = (id, name, args) => helpers.rpc(client, { id, method: 'tools/call', params: { name, arguments: args } }, 120000);
        await call(1, 'aidex_init', { path: project, embeddings: true });
        const answer = await call(2, 'aidex_search', { path: project, query: 'render widget', mode: 'semantic' });
        client.close();
        const entries = existsSync(join(work, 'stub.log'))
            ? readFileSync(join(work, 'stub.log'), 'utf-8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
            : [];
        const loads = entries.filter((e) => e.event === 'load' && e.pid === daemon.child.pid);
        return {
            searchAnswered: Array.isArray(answer.result?.content),
            daemonMainThreadLoads: loads.filter((e) => e.main).length,
            daemonWorkerThreadLoads: loads.filter((e) => !e.main).length,
            answerText: JSON.stringify(answer).slice(0, 400),
        };
    } finally {
        await daemon.stop();
        helpers.removeHome(work);
    }
}
