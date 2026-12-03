/**
 * The viewer start awaits the git status of the project: every git process it
 * runs must be killed when it stays silent, or one stuck git holds the host lane.
 */

import { runProbe } from './helpers/build-probe.js';

const SIMPLE_GIT_STUB = `
export function simpleGit(path, options) {
  (globalThis.__gitOptions ??= []).push(options ?? null);
  return {
    checkIsRepo: async () => true,
    revparse: async () => path,
    status: async () => { throw new Error('stub: no status'); },
    getRemotes: async () => [],
  };
}
`;

const HOOKS = `
const stub = ${JSON.stringify(SIMPLE_GIT_STUB)};
export async function resolve(specifier, context, next) {
  if (specifier === 'simple-git') return { url: 'data:text/javascript,' + encodeURIComponent(stub), shortCircuit: true };
  return next(specifier, context);
}
`;

const PROBE = `
const B = process.env.AIDEX_BUILD_URL;
const { getGitStatus, isGitRepo, GIT_BLOCK_TIMEOUT_MS } = await import(B + 'viewer/git-status.js');
await isGitRepo(process.env.PROBE_WORK);
await getGitStatus(process.env.PROBE_WORK).catch(() => undefined);
console.log('PROBE_RESULT ' + JSON.stringify({ options: globalThis.__gitOptions ?? [], block: GIT_BLOCK_TIMEOUT_MS }));
`;

describe('git processes started for the viewer', () => {
    test('every one of them is killed after 10 s without output', () => {
        const r = runProbe(PROBE, { hooksSource: HOOKS });
        expect(r.block).toBe(10_000);
        expect(r.options.length).toBeGreaterThanOrEqual(3);
        for (const options of r.options) expect(options?.timeout?.block).toBe(r.block);
    });
});
