/**
 * One viewer per process, whatever the project: a start for another project
 * drops everything of the previous one and serves the new one on the same port.
 */

import { runProbe } from './helpers/build-probe.js';

const SPAWN_STUB = `
export function spawn(command, args) {
  (globalThis.__opened ??= []).push(args.at(-1));
  return { on() {}, unref() {} };
}
`;

// A project whose gate is armed holds its git check until the probe releases it.
// A broken project passes that check, then git cannot be opened for it.
const SIMPLE_GIT_STUB = `
export function simpleGit(path) {
  const broken = globalThis.__gitBroken?.get(path);
  if (broken && broken.opened++ > 0) throw new Error('stub: git cannot be opened');
  return {
    checkIsRepo: async () => {
      const gate = globalThis.__gitGates?.get(path);
      if (gate) { gate.held(); await gate.released; }
      return Boolean(broken);
    },
  };
}
`;

const HOOKS = `
const stubs = ${JSON.stringify({ child_process: SPAWN_STUB, 'simple-git': SIMPLE_GIT_STUB })};
export async function resolve(specifier, context, next) {
  const fromViewer = /\\/viewer\\/(server|git-status)\\.js$/.test(context.parentURL ?? '');
  if (fromViewer && Object.hasOwn(stubs, specifier)) {
    return { url: 'data:text/javascript,' + encodeURIComponent(stubs[specifier]), shortCircuit: true };
  }
  return next(specifier, context);
}
export async function load(url, context, next) {
  const loaded = await next(url, context);
  if (!/\\/viewer\\/server\\.js$/.test(url)) return loaded;
  const source = String(loaded.source);
  const patched = source.replace('const PORT = 3333;', 'const PORT = Number(process.env.PROBE_PORT);');
  if (patched === source) throw new Error('viewer port constant not found');
  return { ...loaded, source: patched };
}
`;

const PROBE = `
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import vm from 'node:vm';

const B_URL = process.env.AIDEX_BUILD_URL;
const work = process.env.PROBE_WORK;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const listenOn = (port) => new Promise((resolve) => {
  const s = createServer();
  s.once('error', () => resolve(null));
  s.listen(port, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
const PORT = await listenOn(0);
process.env.PROBE_PORT = String(PORT);

const logs = [];
console.error = (...args) => { logs.push(args.map(String).join(' ')); };
const waitFor = async (predicate, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (predicate()) return true; await sleep(10); }
  return false;
};

const { init } = await import(B_URL + 'commands/init.js');
const { task } = await import(B_URL + 'commands/task.js');
const { GlobalDatabase } = await import(B_URL + 'db/global-database.js');
new GlobalDatabase().close();

const projects = {};
for (const name of ['alpha', 'bravo', 'charlie']) {
  const dir = join(work, 'proj-' + name);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', name + '.ts'), 'export function ' + name + '(): number { return 1; }\\n');
  await init({ path: dir });
  projects[name] = dir;
}
const { alpha, bravo, charlie } = projects;
const later = {};
for (const name of ['delta', 'echo', 'foxtrot']) {
  const dir = join(work, 'proj-' + name);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', name + '.ts'), 'export function ' + name + '(): number { return 1; }\\n');
  await init({ path: dir });
  later[name] = dir;
}
const { delta, echo, foxtrot } = later;
const noIndex = join(work, 'proj-empty');
mkdirSync(join(noIndex, '.aidex'), { recursive: true });
const made = task({ path: bravo, action: 'create', title: 'bravo task' });
const bravoTask = () => task({ path: bravo, action: 'read', id: made.task.id }).task.status;

const viewer = await import(B_URL + 'viewer/server.js');
const { startViewer, stopViewer, isViewerServingProject, isViewerRunning, broadcastFocusTab } = viewer;

const forward = (p) => p.replace(/\\\\/g, '/');
const attempt = async (p) => { try { return { ok: await p }; } catch (e) { return { error: String(e) }; } };
const page = async () => {
  try { return await (await fetch('http://127.0.0.1:' + PORT + '/', { headers: { connection: 'close' } })).text(); }
  catch (e) { return 'unreachable: ' + e.message; }
};
const served = (html) => (html.match(/const CURRENT_PROJECT_PATH = ("[^"]*")/) ?? [])[1];
const clients = [];
const connect = async (project, onOpen) => {
  const query = project ? '/?project=' + encodeURIComponent(forward(project)) : '/';
  const ws = new WebSocket('ws://127.0.0.1:' + PORT + query);
  const c = { ws, messages: [], closed: false };
  ws.onmessage = (e) => c.messages.push(JSON.parse(e.data));
  ws.onclose = () => { c.closed = true; };
  ws.onerror = () => {};
  ws.onopen = () => onOpen?.(ws);
  clients.push(c);
  await waitFor(() => ws.readyState !== WebSocket.CONNECTING);
  return c;
};
const types = (c) => c.messages.map((m) => m.type);
const treeText = (c) => JSON.stringify(c.messages.filter((m) => m.type === 'tree' || m.type === 'refresh'));
const watching = async () => { const seen = logs.filter((l) => l.includes('Chokidar ready')).length; await waitFor(() => logs.filter((l) => l.includes('Chokidar ready')).length > seen); };

const out = { port: PORT, paths: { alpha: forward(alpha), bravo: forward(bravo), charlie: forward(charlie) } };

// Switch alpha -> bravo.
const ready0 = watching();
out.first = await attempt(startViewer(alpha));
await ready0;
const oldClient = await connect(alpha);
await waitFor(() => oldClient.messages.length > 0);
const ready1 = watching();
out.switched = await attempt(startViewer(bravo));
out.servesBravo = isViewerServingProject(bravo);
out.servesAlpha = isViewerServingProject(alpha);
out.pageAfterSwitch = served(await page());
out.oldClientClosed = await waitFor(() => oldClient.closed, 2000);

// A page naming no project, then a stale alpha page, reconnect before anyone else.
broadcastFocusTab('settings');
const writeAttempt = (ws) => {
  ws.send(JSON.stringify({ type: 'getTree' }));
  ws.send(JSON.stringify({ type: 'updateTaskStatus', taskId: made.task.id, status: 'done' }));
};
const unnamed = await connect(null, writeAttempt);
await sleep(700);
out.unnamed = { types: types(unnamed), closed: unnamed.closed, task: bravoTask() };
const stale = await connect(alpha, writeAttempt);
await sleep(700);
out.stale = { types: types(stale), closed: stale.closed, task: bravoTask() };

const fresh = await connect(bravo);
await waitFor(() => fresh.messages.some((m) => m.type === 'focusTab') && fresh.messages.some((m) => m.type === 'tree'), 2000);
out.fresh = { types: types(fresh).sort(), tree: treeText(fresh) };
fresh.ws.send(JSON.stringify({ type: 'updateTaskStatus', taskId: made.task.id, status: 'active' }));
await waitFor(() => bravoTask() === 'active', 2000);
out.writtenFromPage = bravoTask();

// The watcher of alpha is gone, the one of bravo is live.
await ready1;
let mark = logs.length;
fresh.messages.length = 0;
writeFileSync(join(alpha, 'src', 'late.ts'), 'export const late = 1;\\n');
await sleep(1500);
out.alphaAfterSwitch = { messages: types(fresh), events: logs.slice(mark).filter((l) => l.includes('Chokidar event')).length };
writeFileSync(join(bravo, 'src', 'live.ts'), 'export const live = 1;\\n');
out.bravoRefresh = await waitFor(() => fresh.messages.some((m) => m.type === 'refresh' && JSON.stringify(m).includes('live.ts')), 5000);
await sleep(700);

// A debounce of bravo is pending when the viewer switches.
mark = logs.length;
writeFileSync(join(bravo, 'src', 'pending.ts'), 'export const pending = 1;\\n');
const sawEvent = await waitFor(() => logs.slice(mark).some((l) => l.includes('Chokidar event') && l.includes('pending.ts')));
const ready2 = watching();
await attempt(startViewer(alpha));
const switchedAt = logs.length;
const onAlpha = await connect(alpha);
await sleep(1500);
const afterSwitch = logs.slice(switchedAt);
out.pendingDebounce = {
  sawEvent,
  firedAfterSwitch: afterSwitch.some((l) => l.includes('Broadcasting after debounce')),
  reindexed: afterSwitch.filter((l) => l.includes('Re-index')).length,
  messages: types(onAlpha),
};

// A tree broadcast of alpha is in flight when the viewer switches.
await ready2;
const realNow = Date.now;
Date.now = () => realNow() + 60000;
let release, held;
const isHeld = new Promise((r) => { held = r; });
(globalThis.__gitGates ??= new Map()).set(alpha, { held: () => held(), released: new Promise((r) => { release = r; }) });
const refresh = fetch('http://127.0.0.1:' + PORT + '/refresh', { headers: { connection: 'close' } }).then((r) => r.text()).catch(() => 'dropped');
const wasHeld = await Promise.race([isHeld.then(() => true), sleep(3000).then(() => false)]);
Date.now = realNow;
globalThis.__gitGates.delete(alpha);
const inFlightSwitch = await attempt(startViewer(bravo));
const onBravo = await connect(bravo);
await waitFor(() => onBravo.messages.some((m) => m.type === 'tree'), 2000);
release?.();
await Promise.race([refresh, sleep(3000)]);
await sleep(300);
out.inFlight = { wasHeld, switched: inFlightSwitch, messages: types(onBravo) };

// An index that cannot be opened leaves the current project served.
out.broken = await attempt(startViewer(noIndex));
out.afterBroken = { servesBravo: isViewerServingProject(bravo), page: served(await page()) };

// Two starts at once.
const both = await Promise.all([attempt(startViewer(alpha)), attempt(startViewer(charlie))]);
out.concurrent = { both, servesCharlie: isViewerServingProject(charlie), page: served(await page()) };
out.again = await attempt(startViewer(charlie));

// The page names its project on every connection and reloads when told to.
const html = await page();
const script = html.slice(html.lastIndexOf('<script>') + '<script>'.length, html.lastIndexOf('</script>'));
const anything = () => new Proxy(function () {}, {
  get: (_t, key) => key === Symbol.toPrimitive ? () => '' : key === 'then' ? undefined : anything(),
  apply: () => anything(),
  construct: () => anything(),
  set: () => true,
});
const sockets = [];
const timers = [];
let reloads = 0;
const context = vm.createContext({
  WebSocket: class { static OPEN = 1; constructor(url) { this.url = url; sockets.push(this); } send() {} },
  location: { hash: '', reload: () => { reloads++; } },
  document: anything(), window: anything(), localStorage: anything(), navigator: anything(), hljs: anything(),
  setTimeout: (fn) => { timers.push(fn); return 0; }, clearTimeout() {}, setInterval() { return 0; }, clearInterval() {},
  requestAnimationFrame() {}, getComputedStyle: () => anything(), console: { log() {}, error() {}, warn() {} },
});
try {
  vm.runInContext(script, context);
  timers.length = 0;
  sockets[0].onclose();
  timers.shift()();
  sockets[1].onmessage({ data: JSON.stringify({ type: 'projectChanged' }) });
  out.pageScript = { urls: sockets.map((s) => s.url), reloads };
} catch (e) {
  out.pageScript = { error: String(e), urls: sockets.map((s) => s.url), reloads };
}

// Closing the viewer closes its clients and frees the port.
const last = await connect(charlie);
out.stopped = stopViewer();
out.lastClientClosed = await waitFor(() => last.closed, 2000);
out.portFree = (await listenOn(PORT)) === PORT;
out.stoppedAgain = stopViewer();
await sleep(300);
out.indexStillOpen = Object.entries(projects).filter(([, dir]) => {
  try { unlinkSync(join(dir, '.aidex', 'index.db')); return false; } catch (e) { return e.code; }
}).map(([name]) => name);

const holdGit = (project) => {
  let release, held;
  const isHeld = new Promise((r) => { held = r; });
  (globalThis.__gitGates ??= new Map()).set(project, { held: () => held(), released: new Promise((r) => { release = r; }) });
  return { isHeld, release: () => { globalThis.__gitGates.delete(project); release(); } };
};
const locked = (project) => {
  try { unlinkSync(join(project, '.aidex', 'index.db')); return false; } catch (e) { return e.code; }
};
const within = (promise, ms) => Promise.race([promise, sleep(ms).then(() => 'still pending')]);

// A close asked while a start is still pending.
const { handleToolCall } = await import(B_URL + 'server/tools.js');
const gate = holdGit(delta);
const pending = attempt(startViewer(delta));
await within(gate.isHeld, 3000);
const closing = handleToolCall('aidex_viewer', { path: delta, action: 'close' });
await sleep(100);
gate.release();
const started = await within(pending, 5000);
const closeReply = (await within(closing, 5000)).content?.[0]?.text;
await sleep(200);
out.closeDuringStart = { started, closeReply, running: isViewerRunning(), portFree: (await listenOn(PORT)) === PORT };
stopViewer();

// A start that throws once the index of its project is open.
await attempt(startViewer(delta));
(globalThis.__gitBroken ??= new Map()).set(echo, { opened: 0 });
const thrown = await within(attempt(startViewer(echo)), 5000);
out.throwingStart = { thrown, stillServes: isViewerServingProject(delta), indexStillOpen: locked(echo) };
globalThis.__gitBroken.delete(echo);
stopViewer();

// The exit of a viewer asked to leave with its last page.
const realExit = process.exit;
let exits = 0;
process.exit = () => { exits++; };
await attempt(startViewer(delta, undefined, { exitOnLastClientClose: true }));
await connect(delta);
await attempt(startViewer(foxtrot));
await sleep(2500);
out.exitAfterSwitch = { exits, servesFoxtrot: isViewerServingProject(foxtrot) };
stopViewer();
exits = 0;
await attempt(startViewer(delta, undefined, { exitOnLastClientClose: true }));
const leaving = await connect(delta);
const staying = await connect(delta);
leaving.ws.close();
await sleep(2500);
const withOnePageLeft = exits;
staying.ws.close();
await waitFor(() => exits > 0, 4000);
out.exitOnLastPage = { withOnePageLeft, afterLast: exits, running: isViewerRunning() };
process.exit = realExit;
stopViewer();

// A git status that settles leaves nothing armed.
const { getGitStatus } = await import(B_URL + 'viewer/git-status.js');
const armed = () => process.getActiveResourcesInfo().filter((kind) => kind === 'Timeout').length;
await sleep(100);
const armedBefore = armed();
await getGitStatus(delta);
out.timersLeftByGitStatus = armed() - armedBefore;

// A git status that never settles.
holdGit(foxtrot);
const since = Date.now();
mark = logs.length;
const settled = await within(Promise.all([attempt(startViewer(foxtrot)), attempt(startViewer(delta))]), 25000);
out.hungGit = { settled, ms: Date.now() - since, servesDelta: isViewerServingProject(delta), reported: logs.slice(mark).find((l) => l.includes('Git status:')) };

console.log('PROBE_RESULT ' + JSON.stringify(out));
process.exit(0);
`;

describe('viewer switching between projects', () => {
    let r;
    let url;

    beforeAll(() => {
        r = runProbe(PROBE, { hooksSource: HOOKS, timeoutMs: 90000 });
        url = `http://localhost:${r.port}`;
    }, 120000);

    const page = (path) => JSON.stringify(path);

    test('a start for another project serves it on the same port and returns its URL', () => {
        expect(r.switched).toEqual({ ok: `Viewer opened at ${url}` });
        expect(r.servesBravo).toBe(true);
        expect(r.servesAlpha).toBe(false);
        expect(r.pageAfterSwitch).toBe(page(r.paths.bravo));
    });

    test('the clients of the previous project are disconnected', () => {
        expect(r.oldClientClosed).toBe(true);
    });

    test('a page of the previous project that reconnects is told to reload and can neither read nor write', () => {
        expect(r.stale).toEqual({ types: ['projectChanged'], closed: true, task: 'backlog' });
    });

    test('a page naming no project is told to reload and can neither read nor write', () => {
        expect(r.unnamed).toEqual({ types: ['projectChanged'], closed: true, task: 'backlog' });
    });

    test('a page of the served project gets its tree and the pending tab the stale page did not take', () => {
        expect(r.fresh.types).toEqual(['focusTab', 'tree']);
        expect(r.fresh.tree).toContain('bravo.ts');
        expect(r.writtenFromPage).toBe('active');
    });

    test('only the files of the served project are watched', () => {
        expect(r.alphaAfterSwitch).toEqual({ messages: [], events: 0 });
        expect(r.bravoRefresh).toBe(true);
    });

    test('a change still being debounced for the previous project is dropped', () => {
        expect(r.pendingDebounce).toEqual({ sawEvent: true, firedAfterSwitch: true, reindexed: 0, messages: ['tree'] });
    });

    test('a tree broadcast in flight for the previous project reaches no client of the new one', () => {
        expect(r.inFlight).toEqual({ wasHeld: true, switched: { ok: `Viewer opened at ${url}` }, messages: ['tree'] });
    });

    test('a project whose index cannot be opened leaves the current one served', () => {
        expect(r.broken.error).toBeDefined();
        expect(r.afterBroken).toEqual({ servesBravo: true, page: page(r.paths.bravo) });
    });

    test('concurrent starts leave one server, serving the last project asked for', () => {
        expect(r.concurrent.both).toEqual([{ ok: `Viewer opened at ${url}` }, { ok: `Viewer opened at ${url}` }]);
        expect(r.concurrent.servesCharlie).toBe(true);
        expect(r.concurrent.page).toBe(page(r.paths.charlie));
        expect(r.again).toEqual({ ok: `Viewer already running at ${url}` });
    });

    test('the page names its project on each connection and reloads when the project changed', () => {
        const wsUrl = `ws://localhost:${r.port}/?project=${encodeURIComponent(r.paths.charlie)}`;
        expect(r.pageScript).toEqual({ urls: [wsUrl, wsUrl], reloads: 1 });
    });

    test('closing the viewer disconnects its clients and frees the port', () => {
        expect(r.stopped).toBe('Viewer stopped');
        expect(r.lastClientClosed).toBe(true);
        expect(r.portFree).toBe(true);
        expect(r.stoppedAgain).toBe('Viewer was not running');
    });

    test('a close asked during a start leaves the viewer stopped', () => {
        expect(r.closeDuringStart).toEqual({
            started: { ok: `Viewer opened at ${url}` }, closeReply: 'Viewer stopped', running: false, portFree: true,
        });
    });

    test('a start that throws closes the index it opened and leaves the current project served', () => {
        expect(r.throwingStart.thrown.error).toContain('git cannot be opened');
        expect(r.throwingStart.stillServes).toBe(true);
        expect(r.throwingStart.indexStillOpen).toBe(false);
    });

    test('a switched away viewer does not make the process exit for its disconnected pages', () => {
        expect(r.exitAfterSwitch).toEqual({ exits: 0, servesFoxtrot: true });
    });

    test('a viewer asked to exit with its last page does so only once the last one is gone', () => {
        expect(r.exitOnLastPage).toEqual({ withOnePageLeft: 0, afterLast: 1, running: false });
    });

    test('a git status that settles leaves no deadline armed', () => {
        expect(r.timersLeftByGitStatus).toBeLessThanOrEqual(0);
    });

    test('a git status that never settles is given up, and the next start goes through', () => {
        expect(r.hungGit.settled).toEqual([{ ok: `Viewer opened at ${url}` }, { ok: `Viewer opened at ${url}` }]);
        expect(r.hungGit.servesDelta).toBe(true);
        expect(r.hungGit.reported).toContain('no-repo no-remote 0');
        expect(r.hungGit.ms).toBeGreaterThanOrEqual(9000);
        expect(r.hungGit.ms).toBeLessThan(20000);
    });

    // Only Windows refuses to delete a file that is still open.
    test('no index of a project served in turn stays open', () => {
        expect(r.indexStillOpen).toEqual([]);
    });
});
