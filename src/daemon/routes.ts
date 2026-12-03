/**
 * What the router knows about each tool: its lane, the SQLite wait it runs
 * under, and which arguments are paths relative to the session's cwd.
 */

import { isAbsolute, resolve } from 'path';
import type { Tool } from '@modelcontextprotocol/sdk/types.js';
import { TOOL_PREFIX } from '../constants.js';

export type Lane = 'read' | 'write' | 'long' | 'search' | 'host';

export interface Route {
    lane: Lane;
    /** SQLite wait for the call, in ms; absent leaves the default. */
    busyMs?: number;
    /** A long call that takes no project write lane. */
    noProjectLane?: boolean;
    /** A long call that runs alone in its lane. */
    exclusive?: boolean;
    /** A read that lists stale files instead of reindexing them while its project's write lane is busy. */
    skipStaleReindexWhenBusy?: boolean;
    /** A stop waits for this call to end instead of bounding it, and refuses it once begun. */
    finishOnStop?: boolean;
    /** Longest the call may run before its worker is stopped; absent leaves it unbounded. */
    timeoutMs?: number;
    /** A numeric argument, in seconds, the call waits on purpose: it is added to timeoutMs, up to `max`. */
    timeoutPlusSeconds?: { arg: string; max: number };
}

export const REINDEX_BUSY_MS = 250;
export const WRITE_BUSY_MS = 1000;
/** Above the interactive region selection (120 s) plus the post-processing steps (up to 70 s). */
export const SCREENSHOT_TIMEOUT_MS = 200_000;
export const WINDOWS_TIMEOUT_MS = 60_000;
/** The screenshot handler refuses a longer delay (MAX_DELAY_SECONDS); a test holds the two equal. */
export const SCREENSHOT_MAX_DELAY_SECONDS = 60;
/** Bounds a host call without ending the shared worker that keeps the viewer and the Log Hub. */
export const HOST_TIMEOUT_MS = 30_000;
/** Above the embedding bound (120 s) plus the rerank bound (10 s); translate and expand have none. */
export const SEARCH_TIMEOUT_MS = 150_000;

const read = (busyMs?: number): Route => ({ lane: 'read', busyMs });
const write: Route = { lane: 'write', busyMs: WRITE_BUSY_MS };

/** Keyed by tool name without its prefix. Total over `declaredTools()`: a test holds it to that. */
export const ROUTES: Readonly<Record<string, Route>> = {
    query: { ...read(REINDEX_BUSY_MS), skipStaleReindexWhenBusy: true },
    signature: read(),
    signatures: read(),
    summary: read(),
    tree: read(),
    files: read(),
    edges: read(),
    status: read(),
    coverage: read(),
    links: read(),
    global_query: read(),
    global_signatures: read(),
    global_status: read(),

    update: write,
    remove: write,
    describe: write,
    link: write,
    unlink: write,
    note: write,
    task: write,
    tasks: write,
    session: write,
    global_refresh: write,
    global_guideline: write,

    init: { lane: 'long', finishOnStop: true },
    global_init: { lane: 'long', exclusive: true, noProjectLane: true, finishOnStop: true },
    screenshot: {
        lane: 'long',
        noProjectLane: true,
        timeoutMs: SCREENSHOT_TIMEOUT_MS,
        timeoutPlusSeconds: { arg: 'delay', max: SCREENSHOT_MAX_DELAY_SECONDS },
    },
    windows: { lane: 'long', noProjectLane: true, timeoutMs: WINDOWS_TIMEOUT_MS },
    scan: { lane: 'long', noProjectLane: true },

    search: { lane: 'search', timeoutMs: SEARCH_TIMEOUT_MS },

    viewer: { lane: 'host', timeoutMs: HOST_TIMEOUT_MS },
    settings: { lane: 'host', timeoutMs: HOST_TIMEOUT_MS },
    log: { lane: 'host', timeoutMs: HOST_TIMEOUT_MS },
};

const UNKNOWN_TOOL: Route = write;

export function routeOf(toolName: string): Route {
    const short = toolName.startsWith(TOOL_PREFIX) ? toolName.slice(TOOL_PREFIX.length) : toolName;
    return Object.hasOwn(ROUTES, short) ? ROUTES[short]! : UNKNOWN_TOOL;
}

export function callTimeoutOf(route: Route, args: Record<string, unknown>): number | undefined {
    if (route.timeoutMs === undefined) return undefined;
    const plus = route.timeoutPlusSeconds;
    const extra = plus === undefined ? undefined : args[plus.arg];
    const seconds = plus !== undefined && typeof extra === 'number' && extra > 0 ? Math.min(extra, plus.max) : 0;
    return route.timeoutMs + seconds * 1000;
}

/** Path arguments that are not named `path`, by tool name without prefix. */
export const EXTRA_CWD_RELATIVE: Readonly<Record<string, readonly string[]>> = {
    coverage: ['target'],
    screenshot: ['save_path'],
    link: ['dependency'],
    unlink: ['dependency'],
};

/**
 * Path-like properties that are NOT relative to the cwd, with the reason each
 * one is left alone. Keyed `tool.property`, without the tool prefix.
 */
export const NOT_CWD_RELATIVE: Readonly<Record<string, string>> = {
    'init.name': 'a project name',
    'query.file_filter': 'a glob over indexed files',
    'edges.file': 'relative to the project',
    'edges.direction': 'an enum',
    'signature.file': 'relative to the project',
    'signatures.files': 'relative to the project',
    'update.file': 'relative to the project',
    'remove.file': 'relative to the project',
    'tree.subpath': 'relative to the project',
    'screenshot.filename': 'a file name, saved under save_path',
    'global_init.exclude': 'directory names or absolute paths, matched while scanning',
    'global_refresh.project': 'a project name or an absolute path',
    'search.scope': 'an enum',
    'search.project_filter': 'globs over absolute project paths',
    'log.value': 'a dashboard control value, number or string',
};

function shortName(tool: Tool): string {
    return tool.name.startsWith(TOOL_PREFIX) ? tool.name.slice(TOOL_PREFIX.length) : tool.name;
}

interface PropertySchema {
    type?: unknown;
    items?: PropertySchema;
    properties?: unknown;
    anyOf?: unknown;
    oneOf?: unknown;
    allOf?: unknown;
    description?: string;
}

function properties(tool: Tool): Record<string, PropertySchema> {
    return (tool.inputSchema.properties ?? {}) as Record<string, PropertySchema>;
}

/** Tool name (with prefix) to the arguments the router makes absolute, taken from the declared schemas. */
export function cwdRelativeArgs(tools: readonly Tool[]): Map<string, string[]> {
    const out = new Map<string, string[]>();
    for (const tool of tools) {
        const declared = properties(tool);
        const names = ['path', ...(EXTRA_CWD_RELATIVE[shortName(tool)] ?? [])].filter((n) => n in declared);
        if (names.length > 0) out.set(tool.name, names);
    }
    return out;
}

const PATH_LIKE_NAME = /path|dir|file|folder|target|root|cwd|dependency/i;
const PATH_LIKE_TEXT = /\b(paths?|director(y|ies)|folders?)\b/i;

const SCALARS = new Set(['number', 'integer', 'boolean']);

/** `strings` for a string or a flat array of strings, `other` for a scalar, `null` for a form the guard cannot read. */
function shape(schema: PropertySchema): 'strings' | 'other' | null {
    if (schema.anyOf !== undefined || schema.oneOf !== undefined || schema.allOf !== undefined) return null;
    if (schema.type === 'string') return 'strings';
    if (typeof schema.type === 'string' && SCALARS.has(schema.type)) return 'other';
    if (schema.type === 'array' && schema.items) {
        const item = shape(schema.items);
        return item === 'strings' || item === 'other' ? item : null;
    }
    return null;
}

/**
 * `tool.property` of every string property that looks like a path and is
 * neither made absolute nor listed in NOT_CWD_RELATIVE, and of every property
 * whose schema form the guard cannot read (union types, objects, combinators).
 */
export function undeclaredPathProperties(
    tools: readonly Tool[],
    routed: ReadonlyMap<string, readonly string[]> = cwdRelativeArgs(tools),
    exempt: Readonly<Record<string, string>> = NOT_CWD_RELATIVE,
): string[] {
    const found: string[] = [];
    for (const tool of tools) {
        for (const [name, schema] of Object.entries(properties(tool))) {
            const key = `${shortName(tool)}.${name}`;
            if (Object.hasOwn(exempt, key) || routed.get(tool.name)?.includes(name)) continue;
            const form = shape(schema);
            if (form === null) {
                found.push(`${key} (schema form not understood)`);
                continue;
            }
            if (form !== 'strings') continue;
            if (!PATH_LIKE_NAME.test(name) && !PATH_LIKE_TEXT.test(schema.description ?? '')) continue;
            found.push(key);
        }
    }
    return found;
}

const DRIVE_RELATIVE = /^[A-Za-z]:(?![\\/])/;

/**
 * A copy of `args` where each named argument holding a relative path is
 * resolved against `cwd`. Throws on a drive-relative path (`C:` or `C:src`):
 * it names the current directory of that drive in the daemon, not in the session.
 */
export function absolutize(args: Record<string, unknown>, names: readonly string[], cwd: string): Record<string, unknown> {
    let out = args;
    for (const name of names) {
        const value = args[name];
        if (typeof value !== 'string' || value === '') continue;
        if (DRIVE_RELATIVE.test(value)) {
            throw new Error(`${name} "${value}" is relative to the current directory of a drive; give an absolute path or one relative to the session directory`);
        }
        if (isAbsolute(value)) continue;
        if (out === args) out = { ...args };
        out[name] = resolve(cwd, value);
    }
    return out;
}

/** Queue key of a project: the resolved path, lowercased on Windows. */
export function projectKey(path: string): string {
    const resolved = resolve(path);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
