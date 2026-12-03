/**
 * Lists module-level mutable state in the TypeScript sources, at column 0 only:
 * let/var, `const x = new Map()|Set()|WeakMap()|WeakSet()` with no argument,
 * and `const x = []|{}`.
 *
 * Column-0 text inside a template string (a page script) is scanned like code.
 *
 * Not seen: state behind a call or a class instance (`createStore()`,
 * `new Hub()`), containers built with content (`new Set([...])`), static class
 * fields, closure state, `globalThis`/`process` mutation, indented declarations,
 * and anything that is not `*.ts` under the scanned root.
 */

import { readdirSync, readFileSync } from 'fs';
import { join, relative } from 'path';

const LET_OR_VAR = /^(?:export\s+)?(?:let|var)\s+([A-Za-z_$][\w$]*)/;
const EMPTY_CONTAINER = /^(?:export\s+)?const\s+([A-Za-z_$][\w$]*)(?::\s*.+?)?\s=\s(?:new\s+(?:Map|Set|WeakMap|WeakSet)(?:<.*>)?\(\s*\)|\[\]|\{\})/;

function* sourceFiles(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) yield* sourceFiles(full);
        else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) yield full;
    }
}

/** Sorted `relative/path.ts:name` for every module-level mutable state found. */
export function scanModuleState(srcRoot) {
    const found = [];
    for (const file of sourceFiles(srcRoot)) {
        const rel = relative(srcRoot, file).split('\\').join('/');
        for (const line of readFileSync(file, 'utf-8').split(/\r?\n/)) {
            const match = LET_OR_VAR.exec(line) ?? EMPTY_CONTAINER.exec(line);
            if (match) found.push(`${rel}:${match[1]}`);
        }
    }
    return found.sort();
}
