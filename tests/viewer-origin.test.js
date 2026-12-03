/**
 * The viewer has no authentication. It answers only requests addressed to it by
 * a loopback name (a page rebinding DNS to this machine keeps its own name in
 * Host), and its websocket only pages it served: a browser names the page that
 * opens a websocket in Origin, and can neither omit nor forge it. A page of
 * another site loading a viewer address is reported in Sec-Fetch-Site.
 */

import { runProbe } from './helpers/build-probe.js';

const SPAWN_STUB = `export function spawn() { return { on() {}, unref() {} }; }`;
const SIMPLE_GIT_STUB = `export function simpleGit() { return { checkIsRepo: async () => false }; }`;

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

const FOREIGN_ORIGINS = [
    'foreignSite', 'foreignSiteOnViewerPort', 'localhostAsSubdomain', 'loopbackAsSubdomain',
    'otherLocalPort', 'localhostWithoutPort', 'loopbackWithoutPort', 'otherScheme',
    'notAsABrowserWritesIt', 'ipv6Loopback', 'opaque', 'empty', 'oldProtocolForeignSite',
];

const FOREIGN_HOSTS = [
    'foreignSite', 'foreignSiteOnViewerPort', 'localhostAsSubdomain', 'loopbackAsSubdomain',
    'otherLocalPort', 'localhostWithoutPort', 'loopbackWithoutPort', 'notAsABrowserWritesIt',
    'ipv6Loopback', 'empty', 'localhostTrailingDot', 'shortLoopback',
];

const PROBE = `
import { mkdirSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';

const B_URL = process.env.AIDEX_BUILD_URL;
const work = process.env.PROBE_WORK;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const logs = [];
console.error = (...args) => { logs.push(args.map(String).join(' ')); };
// A handler that goes on after its answer was sent rejects: the probe stays up to report it.
const unhandled = [];
process.on('unhandledRejection', (e) => { unhandled.push(String(e?.code ?? e)); });

const PORT = await new Promise((resolve) => {
  const s = createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); });
});
process.env.PROBE_PORT = String(PORT);

const { init } = await import(B_URL + 'commands/init.js');
const { GlobalDatabase } = await import(B_URL + 'db/global-database.js');
new GlobalDatabase().close();
const project = join(work, 'proj-private');
mkdirSync(join(project, 'src'), { recursive: true });
writeFileSync(join(project, 'src', 'secretFile.ts'), 'export function secretFile(): number { return 1; }\\n');
await init({ path: project });

const { startViewer, stopViewer, broadcastFocusTab } = await import(B_URL + 'viewer/server.js');
await startViewer(project);

const path = '/?project=' + encodeURIComponent(project.replace(/\\\\/g, '/'));

// A handshake written by hand: any header can be sent, and every byte the
// server answers after it is seen.
const handshake = (headers, version = '13') => new Promise((resolve) => {
  const req = request({
    host: '127.0.0.1', port: PORT, path,
    // Node would replace an empty Host header by its default one.
    setHost: !('Host' in headers),
    headers: { Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': version, 'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==', ...headers },
  });
  req.on('upgrade', async (_res, socket, head) => {
    const chunks = [head];
    socket.on('data', (d) => chunks.push(d));
    socket.on('error', () => {});
    await sleep(600);
    socket.destroy();
    const data = Buffer.concat(chunks).toString('utf-8');
    resolve({ upgraded: true, tree: data.includes('secretFile'), focus: data.includes('focusTab') });
  });
  req.on('response', (res) => { res.resume(); resolve({ upgraded: false, status: res.statusCode }); });
  req.on('error', (e) => resolve({ upgraded: false, error: e.code }));
  req.end();
});

const http = (method, url, host, extra = {}) => new Promise((resolve) => {
  const req = request({ host: '127.0.0.1', port: PORT, path: url, method, setHost: false, headers: { Host: host, Connection: 'close', ...extra } }, (res) => {
    let body = '';
    res.on('data', (d) => { body += d; });
    res.on('end', () => resolve({ status: res.statusCode, leaked: body.includes('proj-private') }));
  });
  req.on('error', (e) => resolve({ error: e.code }));
  req.end();
});
const withoutHost = () => new Promise((resolve) => {
  let answer = '';
  const socket = connect(PORT, '127.0.0.1', () => socket.write('GET / HTTP/1.0\\r\\n\\r\\n'));
  socket.on('data', (d) => { answer += d; });
  socket.on('close', () => resolve({ status: Number(answer.split(' ')[1]), leaked: answer.includes('proj-private') }));
});
// A page of the viewer left open, to see what a request pushes to it.
let pushed = 0;
const watch = () => new Promise((resolve, reject) => {
  const socket = new WebSocket('ws://127.0.0.1:' + PORT + path);
  socket.addEventListener('message', (e) => { if (JSON.parse(e.data).type === 'refresh') pushed += 1; });
  socket.addEventListener('open', resolve);
  socket.addEventListener('error', reject);
});
const visit = async (host, extra) => {
  const page = await http('GET', '/', host, extra);
  const pushedBefore = pushed;
  const logsBefore = logs.length;
  const refresh = await http('GET', '/refresh', host, extra);
  await sleep(200);
  const logged = logs.slice(logsBefore).some((l) => /Broadcast|Refresh/.test(l));
  return { page, refresh: refresh.status, pushed: pushed - pushedBefore, logged };
};

const own = 'http://localhost:' + PORT;
const origins = {
  foreignSite: 'http://evil.example',
  foreignSiteOnViewerPort: 'http://evil.example:' + PORT,
  localhostAsSubdomain: 'http://localhost:' + PORT + '.evil.example',
  loopbackAsSubdomain: 'http://127.0.0.1.evil.example:' + PORT,
  otherLocalPort: 'http://localhost:' + (PORT + 1),
  localhostWithoutPort: 'http://localhost',
  loopbackWithoutPort: 'http://127.0.0.1',
  otherScheme: 'https://localhost:' + PORT,
  notAsABrowserWritesIt: 'HTTP://LOCALHOST:' + PORT,
  ipv6Loopback: 'http://[::1]:' + PORT,
  opaque: 'null',
  empty: '',
};
const hosts = {
  foreignSite: 'evil.example',
  foreignSiteOnViewerPort: 'evil.example:' + PORT,
  localhostAsSubdomain: 'localhost:' + PORT + '.evil.example',
  loopbackAsSubdomain: '127.0.0.1.evil.example:' + PORT,
  otherLocalPort: 'localhost:' + (PORT + 1),
  localhostWithoutPort: 'localhost',
  loopbackWithoutPort: '127.0.0.1',
  notAsABrowserWritesIt: 'LOCALHOST:' + PORT,
  ipv6Loopback: '[::1]:' + PORT,
  empty: '',
  localhostTrailingDot: 'localhost.:' + PORT,
  shortLoopback: '127.1:' + PORT,
};
const sites = {
  crossSite: 'cross-site',
  otherLocalServer: 'same-site',
  empty: '',
  viewerPage: 'same-origin',
  typedByTheUser: 'none',
};

const out = { origins: {}, hosts: {}, sites: {}, accepted: {} };
broadcastFocusTab('settings');
for (const [name, Origin] of Object.entries(origins)) out.origins[name] = await handshake({ Origin });
out.origins.oldProtocolForeignSite = await handshake({ 'Sec-WebSocket-Origin': 'http://evil.example' }, '8');
for (const [name, Host] of Object.entries(hosts)) out.hosts[name] = { socket: await handshake({ Host, Origin: own }) };
out.rebound = await handshake({ Host: 'evil.example:' + PORT, Origin: 'http://evil.example:' + PORT });
out.noOriginForeignHost = await handshake({ Host: 'evil.example:' + PORT });
out.otherRoutes = { post: (await http('POST', '/', 'evil.example')).status, unknown: (await http('GET', '/nothing', 'evil.example')).status };
out.withoutHost = await withoutHost();

out.accepted.localhost = await handshake({ Host: 'localhost:' + PORT, Origin: own });
out.accepted.loopback = await handshake({ Origin: 'http://127.0.0.1:' + PORT });
out.accepted.noOrigin = await handshake({});

await watch();
for (const [name, Host] of Object.entries(hosts)) Object.assign(out.hosts[name], await visit(Host));
for (const [name, site] of Object.entries(sites)) out.sites[name] = await visit('localhost:' + PORT, { 'Sec-Fetch-Site': site });
out.accepted.localhostVisit = await visit('localhost:' + PORT);
out.accepted.loopbackVisit = await visit('127.0.0.1:' + PORT);
out.unhandled = unhandled;

stopViewer();
console.log('PROBE_RESULT ' + JSON.stringify(out));
process.exit(0);
`;

describe('who the viewer answers', () => {
    let r;
    const refusedSocket = { upgraded: false, status: 403 };
    const refusedVisit = { page: { status: 403, leaked: false }, refresh: 403, pushed: 0, logged: false };
    const servedVisit = { page: { status: 200, leaked: true }, refresh: 200, pushed: 1, logged: true };

    beforeAll(() => {
        r = runProbe(PROBE, { hooksSource: HOOKS });
    }, 90000);

    test.each(FOREIGN_ORIGINS)('a websocket of another origin is refused before any data: %s', (name) => {
        expect(r.origins[name]).toEqual(refusedSocket);
    });

    test.each(FOREIGN_HOSTS)('a request addressed to another host is refused before any processing: %s', (name) => {
        expect(r.hosts[name]).toEqual({ socket: refusedSocket, ...refusedVisit });
    });

    test('a page that rebinds its own name to this machine is refused', () => {
        expect(r.rebound).toEqual(refusedSocket);
        expect(r.noOriginForeignHost).toEqual(refusedSocket);
    });

    test('every route and method is closed to another host, and to a request naming none', () => {
        expect(r.otherRoutes).toEqual({ post: 403, unknown: 403 });
        expect(r.withoutHost).toEqual({ status: 403, leaked: false });
    });

    test('a refused websocket leaves the pending tab for the page of the viewer', () => {
        expect(r.accepted.localhost).toEqual({ upgraded: true, tree: true, focus: true });
    });

    test.each(['loopback', 'noOrigin'])('a websocket is served: %s', (name) => {
        expect(r.accepted[name]).toMatchObject({ upgraded: true, tree: true });
    });

    test.each(['localhostVisit', 'loopbackVisit'])('the pages are served under a loopback name: %s', (name) => {
        expect(r.accepted[name]).toEqual(servedVisit);
    });

    test.each(['crossSite', 'otherLocalServer', 'empty'])('a browser request made for a page of another origin is refused before any processing: %s', (name) => {
        expect(r.sites[name]).toEqual(refusedVisit);
    });

    test.each(['viewerPage', 'typedByTheUser'])('a browser request of the viewer or of its user is served: %s', (name) => {
        expect(r.sites[name]).toEqual(servedVisit);
    });

    test('no request goes on to a handler after its answer', () => {
        expect(r.unhandled).toEqual([]);
    });
});
