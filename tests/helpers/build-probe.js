/**
 * Runs a probe script in a child process against the compiled build, with its
 * own HOME so ~/.aidex/global.db is a scratch database.
 *
 * `AIDEX_TEST_BUILD_URL` points the probe at another build directory; a test
 * file written against this helper can then be run against any other build.
 */

import { spawnSync } from 'child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'fs';
import { dirname, join } from 'path';
import { tmpdir } from 'os';
import { fileURLToPath, pathToFileURL } from 'url';

import { resolveAidexNode } from './node-interpreter-guard.js';

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));

export const BUILD_URL = process.env.AIDEX_TEST_BUILD_URL
    ?? pathToFileURL(join(REPO_ROOT, 'build') + '/').href;

const NODE_BIN = resolveAidexNode();

/**
 * Runs `source` (an ES module) and returns the JSON it prints after
 * `PROBE_RESULT `. `hooksSource`, when given, is a module-customization hooks
 * module registered before the probe runs. `work` is a scratch directory the
 * probe may use; `home` is its HOME.
 */
export function runProbe(source, { hooksSource, env = {}, timeoutMs = 60000 } = {}) {
    const work = mkdtempSync(join(tmpdir(), 'aidex-probe-'));
    try {
        const home = join(work, 'home');
        mkdirSync(home);
        writeFileSync(join(work, 'probe.mjs'), source);

        const args = [];
        if (hooksSource) {
            writeFileSync(join(work, 'hooks.mjs'), hooksSource);
            writeFileSync(
                join(work, 'register.mjs'),
                `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(join(work, 'hooks.mjs')).href)});\n`,
            );
            args.push('--import', pathToFileURL(join(work, 'register.mjs')).href);
        }
        args.push(join(work, 'probe.mjs'));

        const r = spawnSync(NODE_BIN, args, {
            encoding: 'utf-8',
            timeout: timeoutMs,
            env: {
                ...process.env,
                HOME: home,
                USERPROFILE: home,
                AIDEX_BUILD_URL: BUILD_URL,
                PROBE_WORK: work,
                ...env,
            },
        });
        if (r.status !== 0) {
            throw new Error(`probe failed (${r.status}): ${r.stderr}\n${r.stdout}`);
        }
        const line = r.stdout.split('\n').find(l => l.startsWith('PROBE_RESULT '));
        if (!line) throw new Error(`probe printed no result: ${r.stdout}${r.stderr}`);
        return JSON.parse(line.slice('PROBE_RESULT '.length));
    } finally {
        rmSync(work, { recursive: true, force: true });
    }
}
