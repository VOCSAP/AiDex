/**
 * No test file changes the working directory of the jest process.
 */

import { readdirSync, readFileSync } from 'fs';
import { dirname, join, relative } from 'path';
import { fileURLToPath } from 'url';

import { describe, expect, test } from '@jest/globals';

const SELF = fileURLToPath(import.meta.url);
const TESTS_DIR = dirname(SELF);

// Inside jest a second graceful-fs instance, for example when jest is launched
// from another checkout than its rootDir, leaves path.resolve on the launch
// directory after the call: code under test then writes there. A child process
// given a cwd has no such gap. The bare word is matched, so that aliases and
// indirect calls are caught: a false alarm is loud, a miss would be silent.
const CALL = /\bchdir\b/;

function sources(dir) {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return sources(path);
        return /\.[cm]?js$/.test(entry.name) ? [path] : [];
    });
}

describe('working directory of the test process', () => {
    test.each([
        'process.chdir(dir);',
        'const { chdir } = process; chdir(dir);',
        "process['chdir'](dir);",
    ])('the scan recognises %s', (source) => {
        expect(CALL.test(source)).toBe(true);
    });

    test('no other file under tests/ names that call', () => {
        const files = sources(TESTS_DIR);
        const offenders = files.filter((path) => path !== SELF && CALL.test(readFileSync(path, 'utf-8')));

        expect(files.length).toBeGreaterThan(1);
        expect(offenders.map((path) => relative(TESTS_DIR, path))).toEqual([]);
    });
});
