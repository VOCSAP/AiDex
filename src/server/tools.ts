/**
 * MCP Tool definitions and handlers for AiDex
 */

import { Tool } from '@modelcontextprotocol/sdk/types.js';
import { existsSync } from 'fs';
import { join } from 'path';
import { init, type InitParams, type InitResult, query, edges, signature, signatures, update, remove, summary, tree, describe, link, unlink, listLinks, scan, files, note, getSessionNote, session, formatSessionTime, formatDuration, task, tasks, screenshot, listWindows, globalInit, globalStatus, globalQuery, globalSignatures, globalRefresh, globalGuideline, log, can, noticeFor, globalNotice, type QueryMode, type QueryKind, type EdgeDirection, type TaskAction, type ScreenshotMode, type ScreenshotColors, type SignatureKind, type GuidelineAction, type LogAction, type LogLevel } from '../commands/index.js';
import type { TaskRow } from '../db/index.js';
import { openDatabase } from '../db/index.js';
import { cliCommand } from '../commands/shared.js';
import { LITERAL_COVERAGE_SCHEMA, LITERAL_RULE_ID, LITERAL_RULE_VERSION } from '../coverage/rule.js';
import { LINE_RANGES_SCHEMA } from '../commands/init.js';
import { startViewer, closeViewer } from '../viewer/index.js';
import { PRODUCT_NAME, PRODUCT_NAME_LOWER, PRODUCT_VERSION, INDEX_DIR, TOOL_PREFIX } from '../constants.js';

/**
 * Tools dropped from tools/list by default.
 *
 * The tools/list payload is injected into the context of every session that
 * mounts this server, so a tool nobody calls is a permanent tax, paid in full
 * even when the client defers loading it.
 *
 * Override with AIDEX_TOOLS_DISABLE. An explicit comma-separated list replaces
 * this set entirely; an empty value or "none" advertises every tool.
 */
export const DEFAULT_DISABLED_TOOLS: readonly string[] = [
    // Zero calls measured across the whole trace.
    'global_query',
    'global_signatures',
    'global_guideline',
    'describe',
    'tasks',
    'link',
    'unlink',
    'links',
    // Redundant with tooling the operator already uses elsewhere.
    'task',
    'log',
    'note',
    // Index administration and session tracking: 1 to 70 agent calls each over
    // four months, each replaced by a CLI subcommand.
    'init',
    'global_init',
    'coverage',
    'settings',
    'global_status',
    'scan',
    'global_refresh',
    'viewer',
    'remove',
    'session',
];

/** Drop the tool prefix, lowercase and trim, so both spellings compare equal. */
function normalizeToolName(name: string): string {
    const trimmed = name.trim().toLowerCase();
    return trimmed.startsWith(TOOL_PREFIX) ? trimmed.slice(TOOL_PREFIX.length) : trimmed;
}

/**
 * Filter the advertised tool list.
 *
 * Purely subtractive on tools/list: every case arm of handleToolCall stays
 * reachable, so a client that invokes a filtered tool by name still works.
 *
 * `raw` is the value of AIDEX_TOOLS_DISABLE: left out it is read from the
 * environment, `null` means the variable is not defined.
 */
export function applyToolFilter(
    tools: Tool[],
    raw: string | null | undefined = process.env.AIDEX_TOOLS_DISABLE,
): Tool[] {
    let disabled: string[];

    if (raw === undefined || raw === null) {
        disabled = [...DEFAULT_DISABLED_TOOLS];
    } else if (raw.trim() === '' || raw.trim().toLowerCase() === 'none') {
        return tools;
    } else {
        disabled = raw.split(',').map(normalizeToolName).filter((n) => n.length > 0);
    }

    const declared = new Set(tools.map((t) => normalizeToolName(t.name)));
    const unknown = disabled.filter((n) => !declared.has(n));
    if (unknown.length > 0) {
        // stdout carries the MCP protocol; diagnostics belong on stderr only.
        console.error(
            `[${PRODUCT_NAME_LOWER}] AIDEX_TOOLS_DISABLE: unknown tool(s) ignored: ${unknown.join(', ')}`
        );
    }

    const disabledSet = new Set(disabled);
    return tools.filter((t) => !disabledSet.has(normalizeToolName(t.name)));
}

/**
 * Every declared tool, before the tools/list filter.
 */
export function declaredTools(): Tool[] {
    return [
        {
            name: `${TOOL_PREFIX}init`,
            description: `Initialize ${PRODUCT_NAME} indexing: scans source files, builds an index of identifiers, methods, types, signatures.`,
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: 'Absolute path to the project to index',
                    },
                    name: {
                        type: 'string',
                        description: 'Project name (default: directory name)',
                    },
                    exclude: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Glob patterns to exclude (e.g., ["**/test/**"])',
                    },
                    store_bodies: {
                        type: 'boolean',
                        description: 'Store full method bodies (required for embeddings, ~10-20 MB/project, persisted).',
                    },
                    embeddings: {
                        type: 'boolean',
                        description: 'Enable embeddings (implies store_bodies=true); semantic vectors, jina-code by default.',
                    },
                    llm_endpoint: {
                        type: 'string',
                        description: 'LLM endpoint URL (https://api.anthropic.com / https://api.openai.com/v1 / https://openrouter.ai/api/v1 / http://localhost:11434 for Ollama) (persisted)',
                    },
                    llm_model: {
                        type: 'string',
                        description: 'LLM model for the endpoint (e.g. "claude-haiku-4-5", "gpt-4o-mini", "llama3.1:8b")',
                    },
                    llm_send_code: {
                        type: 'boolean',
                        description: 'PRIVACY SWITCH: true sends code/doc snippets to the LLM for reranking; false (default) sends only paths/names/query. Non-sensitive projects only.',
                    },
                },
                required: ['path'],
            },
        },
        {
            name: `${TOOL_PREFIX}query`,
            description: `Search terms/identifiers in the ${PRODUCT_NAME} index; returns file locations. Prefer over Grep/Glob for known-name search (functions, classes, variables) when ${INDEX_DIR}/ exists.`,
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the indexed project`,
                    },
                    term: {
                        type: 'string',
                        description: 'The term to search for',
                    },
                    mode: {
                        type: 'string',
                        enum: ['exact', 'contains', 'starts_with'],
                        description: 'Search mode (default: exact)',
                    },
                    file_filter: {
                        type: 'string',
                        description: 'Glob to filter files (e.g., "src/commands/**")',
                    },
                    type_filter: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'LINE type filter: code, comment, method, struct, property, string. Not `kinds` (index dimension).',
                    },
                    kinds: {
                        type: 'array',
                        items: { type: 'string', enum: ['symbol', 'literal'] },
                        description: 'Index dimension (default ["symbol"]); "literal" only populated after a literal-coverage rebuild. Zero result != absence unless AiDex CLI `aidex can <pattern>` confirms.',
                    },
                    item_offset: {
                        type: 'number',
                        description: 'Matching TERMS to skip; a broad `contains` can exceed one call, this reads the next slice.',
                    },
                    item_limit: {
                        type: 'number',
                        description: 'Matching TERMS to examine (default 1000); distinct from `limit` (result LINES).',
                    },
                    modified_since: {
                        type: 'string',
                        description: 'Lines modified after this time: "2h", "30m", "1d", "1w", or ISO date',
                    },
                    modified_before: {
                        type: 'string',
                        description: 'Lines modified before this time; same format as modified_since',
                    },
                    limit: {
                        type: 'number',
                        description: 'Max results (default: 100)',
                    },
                },
                required: ['path', 'term'],
            },
        },
        {
            name: `${TOOL_PREFIX}edges`,
            description: 'Query syntax-derived project-local import and direct-call candidate edges. '
                + 'Use for likely callers, importers, and impact reconnaissance. '
                + 'Every result is candidate evidence, not compiler-grade proof; an empty result never proves semantic absence.',
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: 'Path to the indexed project',
                    },
                    file: {
                        type: 'string',
                        description: 'Optional indexed file path used as the relationship endpoint',
                    },
                    symbol: {
                        type: 'string',
                        description: 'Optional source or target symbol name',
                    },
                    direction: {
                        type: 'string',
                        enum: ['incoming', 'outgoing', 'both'],
                        description: 'Relationship direction relative to file (default: both)',
                    },
                    kind: {
                        type: 'string',
                        enum: ['import', 'call'],
                        description: 'Optional relationship kind',
                    },
                    limit: {
                        type: 'number',
                        description: 'Maximum edges (default 100, maximum 1000)',
                    },
                },
                required: ['path'],
            },
        },
        {
            name: `${TOOL_PREFIX}coverage`,
            description: `Check whether ${PRODUCT_NAME} can actually answer a search BEFORE trusting a zero result from aidex_query. `
                + `Returns {covered, reason, advice}. \`covered: true\` means both the symbol and literal dimensions are indexed `
                + `for that pattern and path -- only then is an empty aidex_query result proof of absence. `
                + `Any other reason means "ask something else" (grep), never "the term is absent". `
                + `Reindexing is manual, run by the operator via \`${PRODUCT_NAME_LOWER} rebuild-index <path>\`.`,
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the indexed project`,
                    },
                    pattern: {
                        type: 'string',
                        description: 'The exact string you are about to search for',
                    },
                    target: {
                        type: 'string',
                        description: 'Optional file the search is scoped to. Checks it is indexed AND not stale.',
                    },
                },
                required: ['path', 'pattern'],
            },
        },
        {
            name: `${TOOL_PREFIX}status`,
            description: `Get ${PRODUCT_NAME} server status and statistics for an indexed project`,
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Indexed project path (optional; omit for server-wide status)`,
                    },
                },
                required: [],
            },
        },
        {
            name: `${TOOL_PREFIX}signature`,
            description: 'Get a file\'s signature (header comments, types, method prototypes) without reading it whole. Use instead of Read when you only need to know what exists in the file.',
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the indexed project`,
                    },
                    file: {
                        type: 'string',
                        description: 'Relative file path (e.g., "src/Core/Engine.cs")',
                    },
                },
                required: ['path', 'file'],
            },
        },
        {
            name: `${TOOL_PREFIX}signatures`,
            description: 'Get signatures for multiple files at once (glob pattern or file list). Returns types and method prototypes. Use instead of multiple Read calls when exploring codebase structure.',
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the indexed project`,
                    },
                    pattern: {
                        type: 'string',
                        description: 'Glob pattern to match files (e.g., "src/Core/**/*.cs", "**/*.ts")',
                    },
                    files: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Explicit list of relative file paths (alternative to pattern)',
                    },
                },
                required: ['path'],
            },
        },
        {
            name: `${TOOL_PREFIX}update`,
            description: `Re-index a single file after editing it. New files are added; unchanged files (same hash) are skipped.`,
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the indexed project`,
                    },
                    file: {
                        type: 'string',
                        description: 'Relative file path (e.g., "src/Core/Engine.cs")',
                    },
                },
                required: ['path', 'file'],
            },
        },
        {
            name: `${TOOL_PREFIX}remove`,
            description: `Remove a file from the ${PRODUCT_NAME} index. Use when a file has been deleted from the project.`,
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the indexed project`,
                    },
                    file: {
                        type: 'string',
                        description: 'Relative path to the file to remove (e.g., "src/OldFile.cs")',
                    },
                },
                required: ['path', 'file'],
            },
        },
        {
            name: `${TOOL_PREFIX}summary`,
            description: 'Get project summary including auto-detected entry points, main types, and languages. Also returns content from summary.md if it exists.',
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the indexed project`,
                    },
                },
                required: ['path'],
            },
        },
        {
            name: `${TOOL_PREFIX}tree`,
            description: 'Get the indexed file tree. Optionally filter by subdirectory, limit depth, or include statistics per file.',
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the indexed project`,
                    },
                    subpath: {
                        type: 'string',
                        description: 'Subdirectory to list (default: project root)',
                    },
                    depth: {
                        type: 'number',
                        description: 'Maximum depth to traverse (default: unlimited)',
                    },
                    include_stats: {
                        type: 'boolean',
                        description: 'Include item/method/type counts per file',
                    },
                },
                required: ['path'],
            },
        },
        {
            name: `${TOOL_PREFIX}describe`,
            description: 'Add or update a section in the project summary (summary.md). Use to document project purpose, architecture, key concepts, or patterns.',
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the indexed project`,
                    },
                    section: {
                        type: 'string',
                        enum: ['purpose', 'architecture', 'concepts', 'patterns', 'notes'],
                        description: 'Section to update',
                    },
                    content: {
                        type: 'string',
                        description: 'Content to add to the section',
                    },
                    replace: {
                        type: 'boolean',
                        description: 'Replace existing section content (default: append)',
                    },
                },
                required: ['path', 'section', 'content'],
            },
        },
        {
            name: `${TOOL_PREFIX}link`,
            description: `Link a dependency project to enable cross-project queries. The dependency must have its own ${INDEX_DIR} index.`,
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the current indexed project`,
                    },
                    dependency: {
                        type: 'string',
                        description: 'Path to dependency project to link',
                    },
                    name: {
                        type: 'string',
                        description: 'Optional display name for the dependency',
                    },
                },
                required: ['path', 'dependency'],
            },
        },
        {
            name: `${TOOL_PREFIX}unlink`,
            description: 'Remove a linked dependency project.',
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the current indexed project`,
                    },
                    dependency: {
                        type: 'string',
                        description: 'Path to dependency project to unlink',
                    },
                },
                required: ['path', 'dependency'],
            },
        },
        {
            name: `${TOOL_PREFIX}links`,
            description: 'List all linked dependency projects.',
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the indexed project`,
                    },
                },
                required: ['path'],
            },
        },
        {
            name: `${TOOL_PREFIX}scan`,
            description: `Scan a directory tree to find all projects with ${PRODUCT_NAME} indexes (${INDEX_DIR} directories). Use this to discover which projects are already indexed before using Grep/Glob - indexed projects should use ${TOOL_PREFIX}query instead.`,
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Root path to scan for ${INDEX_DIR} directories`,
                    },
                    max_depth: {
                        type: 'number',
                        description: 'Maximum directory depth to scan (default: 10)',
                    },
                },
                required: ['path'],
            },
        },
        {
            name: `${TOOL_PREFIX}files`,
            description: 'List all files/directories in the indexed project, with file type (code, config, doc, asset, test, other) and whether each is indexed for code search. Use modified_since to find files changed this session.',
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the indexed project`,
                    },
                    type: {
                        type: 'string',
                        enum: ['dir', 'code', 'config', 'doc', 'asset', 'test', 'other'],
                        description: 'Filter by file type',
                    },
                    pattern: {
                        type: 'string',
                        description: 'Glob pattern to filter files (e.g., "src/**/*.ts")',
                    },
                    modified_since: {
                        type: 'string',
                        description: 'Only files indexed after this time. Supports: "2h", "30m", "1d", "1w", or ISO date. Use to find files changed this session.',
                    },
                },
                required: ['path'],
            },
        },
        {
            name: `${TOOL_PREFIX}note`,
            description: `Read or write a session note for the project. Notes persist in the ${PRODUCT_NAME} database. When a note is overwritten or cleared, the old note is automatically archived. Use history/search to browse past notes.`,
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the indexed project`,
                    },
                    note: {
                        type: 'string',
                        description: 'Note to save. If omitted, reads the current note.',
                    },
                    append: {
                        type: 'boolean',
                        description: 'If true, appends to existing note instead of replacing (default: false)',
                    },
                    clear: {
                        type: 'boolean',
                        description: 'If true, clears the note (default: false)',
                    },
                    history: {
                        type: 'boolean',
                        description: 'If true, shows archived note history (newest first)',
                    },
                    search: {
                        type: 'string',
                        description: 'Search term to find in note history (case-insensitive)',
                    },
                    limit: {
                        type: 'number',
                        description: 'Max history/search entries to return (default: 20)',
                    },
                    summary: {
                        type: 'string',
                        description: 'One-sentence summary for the archived note (~150 chars). Provide when writing (old note gets archived with this summary) or clearing.',
                    },
                },
                required: ['path'],
            },
        },
        {
            name: `${TOOL_PREFIX}session`,
            description: `Start/check an ${PRODUCT_NAME} session: detects externally changed files, auto-reindexes them, and returns the session note + last-session times. Call at the start of a new chat session, or to answer "what did we do last session?".`,
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the indexed project`,
                    },
                },
                required: ['path'],
            },
        },
        {
            name: `${TOOL_PREFIX}viewer`,
            description: 'Open an interactive project tree viewer in the browser: click a file to see its signature (header comments, types, methods).',
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the indexed project`,
                    },
                    action: {
                        type: 'string',
                        enum: ['open', 'close'],
                        description: 'Action to perform: open (default) or close the viewer',
                    },
                },
                required: ['path'],
            },
        },
        {
            name: `${TOOL_PREFIX}task`,
            description: `Manage a single task in the project backlog. Actions: create (new task), read (get task + log), update (change fields), delete, log (add history note). Tasks persist in the ${PRODUCT_NAME} database. Completed tasks are preserved as documentation.`,
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the indexed project`,
                    },
                    action: {
                        type: 'string',
                        enum: ['create', 'read', 'update', 'delete', 'log'],
                        description: 'Action to perform on the task',
                    },
                    id: {
                        type: 'number',
                        description: 'Task ID (required for read/update/delete/log)',
                    },
                    title: {
                        type: 'string',
                        description: 'Task title (required for create)',
                    },
                    description: {
                        type: 'string',
                        description: 'Task description (optional details)',
                    },
                    summary: {
                        type: 'string',
                        description: 'One-sentence summary (~150 chars) shown in task list. Write on create, update on changes.',
                    },
                    priority: {
                        type: 'number',
                        enum: [1, 2, 3],
                        description: 'Priority: 1=high, 2=medium (default), 3=low',
                    },
                    status: {
                        type: 'string',
                        enum: ['backlog', 'active', 'done', 'cancelled'],
                        description: 'Task status (default: backlog)',
                    },
                    tags: {
                        type: 'string',
                        description: 'Comma-separated tags (e.g., "bug, viewer, parser")',
                    },
                    source: {
                        type: 'string',
                        description: 'Freetext origin (e.g., "code review of parser.ts:142")',
                    },
                    sort_order: {
                        type: 'number',
                        description: 'Sort order within same priority (lower = first, default: 0)',
                    },
                    note: {
                        type: 'string',
                        description: 'Log note text (required for log action)',
                    },
                    due: {
                        type: 'string',
                        description: 'Due date: ISO date ("2026-04-10") or relative from now ("30s", "12h", "3d", "1w"). Set to "" to clear.',
                    },
                    interval: {
                        type: 'string',
                        description: 'Repeat interval after trigger: "30s", "30m", "2h", "3d", "1w". Omit or "" for one-shot.',
                    },
                    task_action: {
                        type: 'string',
                        description: 'Action to perform when triggered',
                    },
                    auto_go: {
                        type: 'boolean',
                        description: 'If true, auto-execute the action on trigger. If false (default), just report.',
                    },
                },
                required: ['path', 'action'],
            },
        },
        {
            name: `${TOOL_PREFIX}tasks`,
            description: `List and filter tasks in the project backlog, grouped by status and sorted by priority.`,
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Path to the indexed project`,
                    },
                    status: {
                        type: 'string',
                        enum: ['backlog', 'active', 'done', 'cancelled'],
                        description: 'Filter by status (default: show all)',
                    },
                    priority: {
                        type: 'number',
                        enum: [1, 2, 3],
                        description: 'Filter by priority',
                    },
                    tag: {
                        type: 'string',
                        description: 'Filter by tag (matches any task containing this tag)',
                    },
                },
                required: ['path'],
            },
        },
        {
            name: `${TOOL_PREFIX}screenshot`,
            description: 'Take a screenshot. Returns a file path for Read. No index required. Start with scale=0.5 + colors=2 (smallest); raise colors/scale only if the result is unreadable.',
            inputSchema: {
                type: 'object',
                properties: {
                    mode: {
                        type: 'string',
                        enum: ['fullscreen', 'active_window', 'window', 'region', 'rect'],
                        description: 'Capture mode (default: fullscreen). window needs window_title; region is interactive; rect needs x/y/width/height.',
                    },
                    window_title: {
                        type: 'string',
                        description: 'Window title substring to match (required when mode="window"). Use aidex_windows to find titles.',
                    },
                    monitor: {
                        type: 'number',
                        description: 'Monitor index (0-based, default: primary). Only applies to fullscreen mode.',
                    },
                    delay: {
                        type: 'number',
                        description: 'Seconds to wait before capturing (e.g., 3 to give time to switch windows)',
                    },
                    filename: {
                        type: 'string',
                        description: 'Custom filename (default: aidex-screenshot.png). Overwrites if exists. Plain file name only (no path), extension .png/.jpg.',
                    },
                    save_path: {
                        type: 'string',
                        description: 'Existing directory to save in (default: system temp directory)',
                    },
                    x: {
                        type: 'number',
                        description: 'X coordinate of the capture rectangle (required when mode="rect")',
                    },
                    y: {
                        type: 'number',
                        description: 'Y coordinate of the capture rectangle (required when mode="rect")',
                    },
                    width: {
                        type: 'number',
                        description: 'Width of the capture rectangle in pixels (required when mode="rect")',
                    },
                    height: {
                        type: 'number',
                        description: 'Height of the capture rectangle in pixels (required when mode="rect")',
                    },
                    scale: {
                        type: 'number',
                        description: 'Scale factor 0.1-1.0 (e.g., 0.5 = half size), lowers token cost. Default: no scaling.',
                    },
                    colors: {
                        type: 'number',
                        enum: [2, 4, 16, 256],
                        description: 'Palette size: 2=B&W text, 4=text+shading, 16=UI-readable, 256=photo-quality. Default: full color.',
                    },
                },
                required: [],
            },
        },
        {
            name: `${TOOL_PREFIX}windows`,
            description: 'List all open windows with their titles, PIDs, and process names. Use this to find the exact window title for aidex_screenshot with mode="window". No project index required.',
            inputSchema: {
                type: 'object',
                properties: {
                    filter: {
                        type: 'string',
                        description: 'Optional substring to filter window titles (case-insensitive)',
                    },
                },
                required: [],
            },
        },
        // ============================================================
        // Global Tools
        // ============================================================
        {
            name: `${TOOL_PREFIX}global_init`,
            description: `Scan a directory tree, register ${PRODUCT_NAME}-indexed projects in the global DB (~/.aidex/global.db), and find unindexed ones (by .csproj/package.json/Cargo.toml markers). Enables cross-project search via aidex_global_query.`,
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: 'Root directory to scan for projects (e.g., "Q:/develop")',
                    },
                    max_depth: {
                        type: 'number',
                        description: 'Maximum directory depth to scan (default: 10)',
                    },
                    tags: {
                        type: 'string',
                        description: 'Tags to assign to all found projects (e.g., "privat,libs")',
                    },
                    exclude: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Directory names or absolute paths to exclude from scanning (e.g., ["llama.cpp", "Q:/develop/Repos/external"])',
                    },
                    index_unindexed: {
                        type: 'boolean',
                        description: 'Auto-index all unindexed projects with ≤500 estimated files. Large projects (>500 files) are skipped and listed separately for user decision.',
                    },
                    show_progress: {
                        type: 'boolean',
                        description: 'Open a browser window showing indexing progress (only with index_unindexed)',
                    },
                },
                required: ['path'],
            },
        },
        {
            name: `${TOOL_PREFIX}global_status`,
            description: `Show overview of all projects registered in the global ${PRODUCT_NAME} index. Lists project names, paths, file counts, languages, and last indexed times.`,
            inputSchema: {
                type: 'object',
                properties: {
                    tag_filter: {
                        type: 'string',
                        description: 'Only show projects with this tag',
                    },
                    sort: {
                        type: 'string',
                        enum: ['name', 'size', 'recent'],
                        description: 'Sort order: name (default), size (most files first), recent (most recently indexed first)',
                    },
                },
                required: [],
            },
        },
        {
            name: `${TOOL_PREFIX}global_query`,
            description: `Search for a term across ALL registered projects in the global ${PRODUCT_NAME} index. Returns matches grouped by project. Use this to find code across your entire codebase.`,
            inputSchema: {
                type: 'object',
                properties: {
                    term: {
                        type: 'string',
                        description: 'The term to search for',
                    },
                    mode: {
                        type: 'string',
                        enum: ['exact', 'contains', 'starts_with'],
                        description: 'Search mode: exact (default), contains, starts_with',
                    },
                    project_filter: {
                        type: 'string',
                        description: 'Glob pattern to filter project names (e.g., "Lib*")',
                    },
                    tag_filter: {
                        type: 'string',
                        description: 'Only search projects with this tag',
                    },
                    type_filter: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Filter by line type: code, comment, method, struct, property',
                    },
                    limit: {
                        type: 'number',
                        description: 'Max results per project (default: 20)',
                    },
                    limit_total: {
                        type: 'number',
                        description: 'Max results total across all projects (default: 100)',
                    },
                    no_cache: {
                        type: 'boolean',
                        description: 'Bypass session cache (default: false)',
                    },
                },
                required: ['term'],
            },
        },
        {
            name: `${TOOL_PREFIX}global_signatures`,
            description: `Search for methods and types by name across ALL registered projects. Returns method prototypes and type definitions grouped by project. Use to find "where is class X defined?" or "who has a method called Y?".`,
            inputSchema: {
                type: 'object',
                properties: {
                    term: {
                        type: 'string',
                        description: 'Method or type name to search for (case-insensitive, partial match)',
                    },
                    kind: {
                        type: 'string',
                        enum: ['method', 'class', 'struct', 'interface', 'enum', 'type'],
                        description: 'Filter by kind: method, class, struct, interface, enum, type. Omit to search all.',
                    },
                    project_filter: {
                        type: 'string',
                        description: 'Glob pattern to filter project names (e.g., "Lib*")',
                    },
                    tag_filter: {
                        type: 'string',
                        description: 'Only search projects with this tag',
                    },
                    limit: {
                        type: 'number',
                        description: 'Max results total (default: 50)',
                    },
                },
                required: ['term'],
            },
        },
        {
            name: `${TOOL_PREFIX}global_refresh`,
            description: `Refresh project statistics in the global ${PRODUCT_NAME} index. Updates file counts, method counts, etc. from each project's database. Removes projects whose paths no longer exist.`,
            inputSchema: {
                type: 'object',
                properties: {
                    project: {
                        type: 'string',
                        description: 'Refresh only this project (name or path). Omit to refresh all.',
                    },
                    tag_filter: {
                        type: 'string',
                        description: 'Only refresh projects with this tag',
                    },
                },
                required: [],
            },
        },
        {
            name: `${TOOL_PREFIX}global_guideline`,
            description: `Manage persistent guidelines in the global ${PRODUCT_NAME} database (~/.aidex/global.db): named key-value instructions applied across all projects (e.g. "review" -> checklist). Use \`list\` at session start to load active guidelines. Works without prior global_init.`,
            inputSchema: {
                type: 'object',
                properties: {
                    action: {
                        type: 'string',
                        enum: ['set', 'get', 'list', 'delete'],
                        description: 'set: create/overwrite | get: read one | list: all (optional filter) | delete: remove',
                    },
                    key: {
                        type: 'string',
                        description: 'Guideline key/name (required for set, get, delete). Use short slugs like "review", "release-prep".',
                    },
                    value: {
                        type: 'string',
                        description: 'Guideline content — the full instruction text (required for set)',
                    },
                    filter: {
                        type: 'string',
                        description: 'Substring filter for keys when listing (optional)',
                    },
                },
                required: ['action'],
            },
        },
        {
            name: `${TOOL_PREFIX}log`,
            description: `Universal Log Hub: receive and query logs from any external program (C#, Python, Node, etc.) via HTTP. Zero-cost when not used. See \`action\` for operations.`,
            inputSchema: {
                type: 'object',
                properties: {
                    action: {
                        type: 'string',
                        enum: ['init', 'free', 'status', 'query', 'clear', 'write', 'control_get', 'control_set'],
                        description: 'init: start server | free: stop server | status: stats | query: search logs | clear: reset buffer | write: inject entry | control_get: read all control values | control_set: set one control (id+value)',
                    },
                    port: {
                        type: 'number',
                        description: 'HTTP port (default: 3335, used with init)',
                    },
                    buffer_size: {
                        type: 'number',
                        description: 'Ring buffer size (default: 10000, used with init)',
                    },
                    persist: {
                        type: 'boolean',
                        description: 'Enable SQLite persistence (default: false, used with init)',
                    },
                    path: {
                        type: 'string',
                        description: 'Project path for DB persistence (required when persist=true)',
                    },
                    since: {
                        type: 'string',
                        description: 'Time filter for query: "30m", "2h", "1d", or ISO date',
                    },
                    level: {
                        type: 'string',
                        enum: ['debug', 'info', 'warn', 'error'],
                        description: 'Filter by log level (query/write)',
                    },
                    source: {
                        type: 'string',
                        description: 'Filter by source name (query)',
                    },
                    contains: {
                        type: 'string',
                        description: 'Filter by message substring (query)',
                    },
                    limit: {
                        type: 'number',
                        description: 'Max entries to return (default: 50, used with query)',
                    },
                    consume: {
                        type: 'boolean',
                        description: 'If true, removes returned entries from the buffer (poll without duplicates). Default: false. Used with query.',
                    },
                    message: {
                        type: 'string',
                        description: 'Log message text (required for write)',
                    },
                    data: {
                        type: 'string',
                        description: 'Optional JSON data (write)',
                    },
                    id: {
                        type: 'string',
                        description: 'Control id to change (required for control_set). The source defines which controls exist.',
                    },
                    value: {
                        type: ['number', 'string'],
                        description: 'New control value (required for control_set)',
                    },
                },
                required: ['action'],
            },
        },
        {
            name: `${TOOL_PREFIX}settings`,
            description: `Open the AiDex Settings tab in the viewer (where the user configures embeddings, LLM provider/key/model, and the privacy switch). Use this when the user asks to "open my AiDex settings", "show my LLM configuration", "configure embeddings", etc. Without 'open: true' the tool returns the current settings as JSON for inspection.`,
            inputSchema: {
                type: 'object',
                properties: {
                    path: {
                        type: 'string',
                        description: `Indexed project path (defaults to server's cwd if omitted)`,
                    },
                    open: {
                        type: 'boolean',
                        description: 'If true, open the viewer (if not already running) and switch to the Settings tab.',
                    },
                },
                required: ['path'],
            },
        },
        {
            name: `${TOOL_PREFIX}search`,
            description: `Semantic/hybrid search across embedded code, docs, workspace: natural-language intent when you don't know the identifier (aidex_query is for known names, aidex_signature for file structure). No embeddings -> empty result, no error.`,
            inputSchema: {
                type: 'object',
                properties: {
                    query: {
                        type: 'string',
                        description: 'Natural language for semantic, or a term for exact mode',
                    },
                    path: {
                        type: 'string',
                        description: 'Project path; required for scope:"current" (default when set)',
                    },
                    scope: {
                        type: 'string',
                        enum: ['current', 'all', 'linked'],
                        description: 'current: this project (default if path set). all: every embeddings-enabled project. linked: project + its linked deps.',
                    },
                    project_filter: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'Glob patterns over project paths (e.g. ["Q:/develop/**"]); combined with scope',
                    },
                    source_kinds: {
                        type: 'array',
                        items: { type: 'string', enum: ['code', 'docs', 'workspace'] },
                        description: 'Filter by content kind (default: all)',
                    },
                    source_types: {
                        type: 'array',
                        items: { type: 'string' },
                        description: 'source_type filter: method, type, doc-section, task, task-log, note, note-history',
                    },
                    mode: {
                        type: 'string',
                        enum: ['semantic', 'hybrid', 'exact'],
                        description: 'semantic: vector KNN. exact: identifier match (like aidex_query). hybrid (default): both, fused via RRF.',
                    },
                    k: {
                        type: 'number',
                        description: 'Number of results (default: 20)',
                    },
                    llm: {
                        type: 'string',
                        enum: ['auto', 'off', 'translate', 'rerank', 'expand+rerank'],
                        description: 'LLM strategy (default auto: translate + rerank if a key is set). off/translate/rerank/expand+rerank vary reranking depth; llm_send_code gates whether code is sent.',
                    },
                },
                required: ['query'],
            },
        },
    ];
}

/**
 * Register all available tools
 */
export function registerTools(toolsDisable?: string | null): Tool[] {
    return applyToolFilter(declaredTools(), toolsDisable);
}

/**
 * aidex_init arguments as init() parameters, shared by the MCP handler and the
 * CLI init and rebuild-index subcommands.
 */
export function initParamsFromArgs(args: Record<string, unknown>): InitParams {
    return {
        path: args.path as string,
        name: args.name as string | undefined,
        exclude: args.exclude as string[] | undefined,
        store_bodies: args.store_bodies as boolean | undefined,
        embeddings: args.embeddings as boolean | undefined,
        llm_endpoint: args.llm_endpoint as string | undefined,
        llm_model: args.llm_model as string | undefined,
        llm_send_code: args.llm_send_code as boolean | undefined,
    };
}

export function scanParamsFromArgs(args: Record<string, unknown>): Parameters<typeof scan>[0] {
    return {
        path: args.path as string,
        maxDepth: args.max_depth as number | undefined,
    };
}

export function globalInitParamsFromArgs(args: Record<string, unknown>): Parameters<typeof globalInit>[0] {
    return {
        path: args.path as string,
        maxDepth: args.max_depth as number | undefined,
        tags: args.tags as string | undefined,
        exclude: args.exclude as string[] | undefined,
        indexUnindexed: args.index_unindexed as boolean | undefined,
        showProgress: args.show_progress as boolean | undefined,
    };
}

export function embeddingsSummary(e: NonNullable<InitResult['embeddings']>): string {
    let line = `Embeddings: ${e.embedded} embedded`;
    if (e.skipped > 0) line += `, ${e.skipped} unchanged (skipped)`;
    if (e.removed > 0) line += `, ${e.removed} pruned`;
    return `${line} in ${e.durationMs}ms`;
}

/** Set by the host that runs the call, never by the MCP client: absent from every tool schema. */
export interface ToolCallOptions {
    /** aidex_query lists stale files instead of reindexing them. */
    skipStaleReindex?: boolean;
}

/**
 * Handle tool calls
 */
export async function handleToolCall(
    name: string,
    args: Record<string, unknown>,
    options: ToolCallOptions = {}
): Promise<{ content: Array<{ type: string; text: string }> }> {
    try {
        switch (name) {
            case `${TOOL_PREFIX}init`:
                return await handleInit(args);

            case `${TOOL_PREFIX}query`:
                return handleQuery(args, options);

            case `${TOOL_PREFIX}coverage`:
                return handleCoverage(args);

            case `${TOOL_PREFIX}status`:
                return await handleStatus(args);

            case `${TOOL_PREFIX}edges`:
                return handleEdges(args);

            case `${TOOL_PREFIX}signature`:
                return handleSignature(args);

            case `${TOOL_PREFIX}signatures`:
                return handleSignatures(args);

            case `${TOOL_PREFIX}update`:
                return handleUpdate(args);

            case `${TOOL_PREFIX}remove`:
                return handleRemove(args);

            case `${TOOL_PREFIX}summary`:
                return handleSummary(args);

            case `${TOOL_PREFIX}tree`:
                return handleTree(args);

            case `${TOOL_PREFIX}describe`:
                return handleDescribe(args);

            case `${TOOL_PREFIX}link`:
                return handleLink(args);

            case `${TOOL_PREFIX}unlink`:
                return handleUnlink(args);

            case `${TOOL_PREFIX}links`:
                return handleLinks(args);

            case `${TOOL_PREFIX}scan`:
                return handleScan(args);

            case `${TOOL_PREFIX}files`:
                return handleFiles(args);

            case `${TOOL_PREFIX}note`:
                return handleNote(args);

            case `${TOOL_PREFIX}session`:
                return handleSession(args);

            case `${TOOL_PREFIX}viewer`:
                return handleViewer(args);

            case `${TOOL_PREFIX}task`:
                return handleTask(args);

            case `${TOOL_PREFIX}tasks`:
                return handleTasks(args);

            case `${TOOL_PREFIX}screenshot`:
                return handleScreenshot(args);

            case `${TOOL_PREFIX}windows`:
                return handleWindows(args);

            case `${TOOL_PREFIX}global_init`:
                return await handleGlobalInit(args);

            case `${TOOL_PREFIX}global_status`:
                return handleGlobalStatus(args);

            case `${TOOL_PREFIX}global_query`:
                return handleGlobalQuery(args);

            case `${TOOL_PREFIX}global_signatures`:
                return handleGlobalSignatures(args);

            case `${TOOL_PREFIX}global_refresh`:
                return handleGlobalRefresh(args);

            case `${TOOL_PREFIX}global_guideline`:
                return handleGlobalGuideline(args);

            case `${TOOL_PREFIX}log`:
                return await handleLog(args);

            case `${TOOL_PREFIX}search`:
                return await handleSearch(args);

            case `${TOOL_PREFIX}settings`:
                return await handleSettings(args);

            default:
                return {
                    content: [
                        {
                            type: 'text',
                            text: `Unknown tool: ${name}`,
                        },
                    ],
                };
        }
    } catch (error) {
        return {
            content: [
                {
                    type: 'text',
                    text: `Error: ${error instanceof Error ? error.message : String(error)}`,
                },
            ],
        };
    }
}

/**
 * Handle init
 */
async function handleInit(args: Record<string, unknown>): Promise<{ content: Array<{ type: string; text: string }> }> {
    const path = args.path as string;
    if (!path) {
        return {
            content: [{ type: 'text', text: 'Error: path parameter is required' }],
        };
    }

    const result = await init(initParamsFromArgs(args));

    if (result.success) {
        let message = `✓ ${PRODUCT_NAME} initialized for project\n\n`;
        // Said before the counters, because it explains them: a run that
        // migrates reindexes every file and reports zero skipped, where the
        // caller expected an incremental pass.
        if (result.literalCoverageUpgraded) {
            message += `Literal coverage MIGRATED: the index did not declare it, so every file was `
                + `re-indexed and the index now answers for literals (schema ${LITERAL_COVERAGE_SCHEMA}, `
                + `rule ${LITERAL_RULE_ID}@${LITERAL_RULE_VERSION}). Query them with kinds: ["literal"].\n\n`;
        }
        if (result.lineRangesUpgraded) {
            message += `Schema MIGRATED: the index declared a schema older than ${LINE_RANGES_SCHEMA}, so every file was `
                + `re-parsed once; signatures and outlines now give end lines. Later runs are incremental again.\n\n`;
        }
        message += `Database: ${result.indexPath}/index.db\n`;
        message += `Files indexed: ${result.filesIndexed}`;
        if (result.filesSkipped > 0) {
            message += ` (${result.filesSkipped} unchanged, skipped)`;
        }
        message += `\n`;
        if (result.filesRemoved > 0) {
            message += `Files removed: ${result.filesRemoved} (now excluded)\n`;
        }
        message += `Term-file pairs found (raw case): ${result.itemsFound}\n`;
        message += `Methods found: ${result.methodsFound}\n`;
        message += `Types found: ${result.typesFound}\n`;
        message += `Duration: ${result.durationMs}ms`;

        if (result.embeddings) {
            message += `\n\n${embeddingsSummary(result.embeddings)}`;
        }

        if (result.errors.length > 0) {
            message += `\n\nWarnings (${result.errors.length}):\n`;
            message += result.errors.slice(0, 10).map(e => `  - ${e}`).join('\n');
            if (result.errors.length > 10) {
                message += `\n  ... and ${result.errors.length - 10} more`;
            }
        }

        return {
            content: [{ type: 'text', text: message }],
        };
    } else {
        return {
            content: [{ type: 'text', text: `Error: ${result.errors.join(', ')}` }],
        };
    }
}

/**
 * Candidate relationships are useful reconnaissance, not an absence oracle.
 */
function handleEdges(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;
    const direction = (args.direction as EdgeDirection | undefined) ?? 'both';
    const kind = args.kind as 'import' | 'call' | undefined;

    if (!path) {
        return { content: [{ type: 'text', text: 'Error: path parameter is required' }] };
    }
    if (!['incoming', 'outgoing', 'both'].includes(direction)) {
        return { content: [{ type: 'text', text: 'Error: direction must be incoming, outgoing, or both' }] };
    }
    if (kind && !['import', 'call'].includes(kind)) {
        return { content: [{ type: 'text', text: 'Error: kind must be import or call' }] };
    }

    const result = edges({
        path,
        file: args.file as string | undefined,
        symbol: args.symbol as string | undefined,
        direction,
        kind,
        limit: args.limit as number | undefined,
    });
    if (!result.success) {
        return { content: [{ type: 'text', text: `Error: ${result.error}` }] };
    }

    let message = '# Candidate edges\n\n'
        + 'Syntax-derived candidate relationships; an empty result does not prove semantic absence.\n';
    if (result.edges.length === 0) {
        message += '\nNo candidate edges found.';
    } else {
        for (const edge of result.edges) {
            const target = edge.target_file ?? '<unresolved>';
            const sourceSymbol = edge.source_symbol ? ` ${edge.source_symbol}` : '';
            const targetLine = edge.target_line ? `:${edge.target_line}` : '';
            message += `\n${edge.kind} ${edge.source_file}:${edge.source_line}${sourceSymbol}`
                + ` -> ${target}${targetLine} ${edge.target_symbol}`
                + ` [${edge.confidence}; ${edge.provenance}]`;
        }
    }
    return { content: [{ type: 'text', text: message }] };
}

/**
 * Handle coverage -- the oracle.
 *
 * Emits the raw verdict as JSON on purpose. A caller (a hook, a script, another
 * agent) branches on `reason`, and prose would force it to guess. `covered: true`
 * is the ONLY value that licenses treating an empty result as proof of absence.
 */
function handleCoverage(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;
    const pattern = args.pattern as string;

    if (!path || !pattern) {
        return {
            content: [{ type: 'text', text: JSON.stringify({ covered: false, reason: 'oracle_error', error: 'path and pattern parameters are required' }) }],
        };
    }

    try {
        return {
            content: [{ type: 'text', text: JSON.stringify(can({ path, pattern, target: args.target as string | undefined })) }],
        };
    } catch (err) {
        // Never a verdict: a caller must treat this as "could not answer" and
        // fall back to its own search, not as "not covered".
        return {
            content: [{ type: 'text', text: JSON.stringify({ covered: false, reason: 'oracle_error', error: err instanceof Error ? err.message : String(err) }) }],
        };
    }
}

/**
 * Handle query
 */
function handleQuery(args: Record<string, unknown>, options: ToolCallOptions): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;
    const term = args.term as string;

    if (!path || !term) {
        return {
            content: [{ type: 'text', text: 'Error: path and term parameters are required' }],
        };
    }

    const result = query({
        path,
        term,
        mode: (args.mode as QueryMode) ?? 'exact',
        fileFilter: args.file_filter as string | undefined,
        typeFilter: args.type_filter as string[] | undefined,
        kinds: args.kinds as QueryKind[] | undefined,
        itemOffset: args.item_offset as number | undefined,
        itemLimit: args.item_limit as number | undefined,
        modifiedSince: args.modified_since as string | undefined,
        modifiedBefore: args.modified_before as string | undefined,
        limit: args.limit as number | undefined,
        skipStaleReindex: options.skipStaleReindex === true,
    });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    if (result.matches.length === 0) {
        // Exactly ONE extra line: what is missing, and what to do. The
        // per-language coverage figures live in the tool description, read once,
        // not in every empty response of every session.
        // `kinds` rides on the existing header line: it costs no extra line, and
        // a response that states the query it answered stays correct if the
        // default ever moves.
        //
        // The teaser wins over the caveat when there IS something to point at:
        // "N of them exist, ask for them" beats a warning, and it is the whole
        // reason the default can stay narrow without hiding the other dimension.
        // ...but only when that re-run would be ANSWERED. On an index that does
        // not declare literal coverage the literal dimension is refused, so
        // pointing at it would hand the caller an instruction that fails; the
        // coverage notice, which names the schema and the rebuild command, is
        // the honest half of the same fact.
        const second = result.otherKindMatches > 0 && result.literalDimensionAvailable
            ? `${result.otherKindMatches} match(es) exist in other kinds -- re-run with kinds: ["literal"].`
            : noticeFor(path, term);
        const text = `No matches found for "${term}" (mode: ${result.mode}, kinds: ${result.kinds.join(',')})`
            + (second ? `\n${second}` : '');
        return { content: [{ type: 'text', text }] };
    }

    // Format results
    let message = `Found ${result.totalMatches} match(es) for "${term}" (mode: ${result.mode}, kinds: ${result.kinds.join(',')})`;
    if (result.truncated) {
        message += ` [showing first ${result.matches.length}]`;
    }
    // The TERM window, announced separately from the line limit above. They cut
    // at different stages: a term left out here contributes no line at all, so
    // staying silent about it would let a caller read a partial answer as the
    // whole of it.
    if (result.itemsTruncated) {
        const from = result.itemOffset + 1;
        const to = result.itemOffset + result.itemsReturned;
        message += `\nTerms ${from}-${to} of ${result.itemsTotal} examined`
            + ` -- re-run with item_offset: ${to} for the next slice.`;
    }
    const stale = new Set(result.staleFiles);
    if (stale.size > 0) {
        message += `\n${stale.size} file(s) changed on disk since indexing, line numbers may be off: re-run, or ${TOOL_PREFIX}update them.`;
    }
    message += '\n\n';

    // Group by file
    const byFile = new Map<string, Array<{ lineNumber: number; lineType: string }>>();
    for (const match of result.matches) {
        if (!byFile.has(match.file)) {
            byFile.set(match.file, []);
        }
        byFile.get(match.file)!.push({ lineNumber: match.lineNumber, lineType: match.lineType });
    }

    for (const [file, lines] of byFile) {
        message += `${file}${stale.has(file) ? ' [stale]' : ''}\n`;
        for (const line of lines) {
            message += `  :${line.lineNumber} (${line.lineType})\n`;
        }
    }

    return {
        content: [{ type: 'text', text: message.trimEnd() }],
    };
}

/**
 * Handle status
 */
async function handleStatus(args: Record<string, unknown>): Promise<{ content: Array<{ type: string; text: string }> }> {
    const path = args.path as string | undefined;

    if (!path) {
        return {
            content: [
                {
                    type: 'text',
                    text: JSON.stringify({
                        status: 'running',
                        version: PRODUCT_VERSION,
                        message: `${PRODUCT_NAME} MCP server is running. Index a project: ${cliCommand('init', ['<path>'])}`,
                    }, null, 2),
                },
            ],
        };
    }

    // Check if project has index
    const indexDir = join(path, INDEX_DIR);
    const dbPath = join(indexDir, 'index.db');

    if (!existsSync(dbPath)) {
        return {
            content: [
                {
                    type: 'text',
                    text: `No ${PRODUCT_NAME} index found at ${path}. Index it first: ${cliCommand('init', [path])}`,
                },
            ],
        };
    }

    // Open database and get stats
    const db = openDatabase(dbPath, true);
    const stats = db.getStats();
    const projectName = db.getMetadata('project_name') ?? 'Unknown';
    const schemaVersion = db.getMetadata('schema_version') ?? 'Unknown';
    db.close();

    // Best-effort: include embeddings breakdown if the global DB exists
    // and this project has embeddings enabled. Failures are silently ignored —
    // status must always succeed even when the embeddings module is unavailable.
    let embeddings: {
        enabled: boolean;
        modelId?: string;
        dim?: number;
        total?: number;
        byKind?: Record<string, number>;
        byType?: Record<string, number>;
    } = { enabled: false };
    try {
        const { isProjectEnabled, getProjectInfo, getProjectEmbeddingBreakdown, ensureEmbeddingsSchema } = await import(
            '../embeddings/store.js'
        );
        ensureEmbeddingsSchema();
        if (isProjectEnabled(path)) {
            const info = getProjectInfo(path);
            if (info) {
                const breakdown = getProjectEmbeddingBreakdown(info.id);
                embeddings = {
                    enabled: true,
                    modelId: info.modelId,
                    dim: info.dim,
                    total: breakdown.total,
                    byKind: breakdown.byKind,
                    byType: breakdown.byType,
                };
            }
        }
    } catch {
        // module unavailable or DB error → leave embeddings as { enabled: false }
    }

    // Rename items -> distinctTerms on the way out (card 740c6f5d): the items
    // table is COLLATE NOCASE, a globally-distinct count, unlike the raw-case
    // term-file pairs reported by aidex_init/aidex_scan under the same word.
    // Local relabel only -- getStats()'s field name stays "items" everywhere
    // else in the codebase.
    const { items: distinctTerms, ...restStats } = stats;

    return {
        content: [
            {
                type: 'text',
                text: JSON.stringify({
                    project: projectName,
                    schemaVersion,
                    statistics: { ...restStats, distinctTerms },
                    embeddings,
                    databasePath: dbPath,
                }, null, 2),
            },
        ],
    };
}

/**
 * Handle signature
 */
function handleSignature(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;
    const file = args.file as string;

    if (!path || !file) {
        return {
            content: [{ type: 'text', text: 'Error: path and file parameters are required' }],
        };
    }

    const result = signature({ path, file });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    // Format output
    let message = `# Signature: ${result.file}\n\n`;

    // Header comments
    if (result.headerComments) {
        message += `## Header Comments\n\`\`\`\n${result.headerComments}\n\`\`\`\n\n`;
    }

    // Types
    if (result.types.length > 0) {
        message += `## Types (${result.types.length})\n`;
        for (const t of result.types) {
            message += `- **${t.kind}** \`${t.name}\` (line ${lineSpan(t.lineNumber, t.endLine)})\n`;
        }
        message += '\n';
    }

    // Methods
    if (result.methods.length > 0) {
        message += `## Methods (${result.methods.length})\n`;
        for (const m of result.methods) {
            const modifiers: string[] = [];
            if (m.visibility) modifiers.push(m.visibility);
            if (m.isStatic) modifiers.push('static');
            if (m.isAsync) modifiers.push('async');
            const prefix = modifiers.length > 0 ? `[${modifiers.join(' ')}] ` : '';
            message += `- ${prefix}\`${m.prototype}\` (line ${lineSpan(m.lineNumber, m.endLine)})\n`;
        }
    }

    if (result.types.length === 0 && result.methods.length === 0 && !result.headerComments) {
        message += '_No signature data found for this file._\n';
    }

    return {
        content: [{ type: 'text', text: message.trimEnd() }],
    };
}

function lineSpan(start: number, end: number | null): string {
    return end !== null && end > start ? `${start}-${end}` : `${start}`;
}

/**
 * Handle signatures
 */
function handleSignatures(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;
    const pattern = args.pattern as string | undefined;
    const files = args.files as string[] | undefined;

    if (!path) {
        return {
            content: [{ type: 'text', text: 'Error: path parameter is required' }],
        };
    }

    if (!pattern && (!files || files.length === 0)) {
        return {
            content: [{ type: 'text', text: 'Error: either pattern or files parameter is required' }],
        };
    }

    const result = signatures({ path, pattern, files });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    if (result.signatures.length === 0) {
        const searchDesc = pattern ? `pattern "${pattern}"` : `files list`;
        return {
            content: [{ type: 'text', text: `No files found matching ${searchDesc}` }],
        };
    }

    // Format output - summary view
    let message = `# Signatures (${result.totalFiles} files)\n\n`;

    for (const sig of result.signatures) {
        if (!sig.success) {
            message += `## ${sig.file}\n_Error: ${sig.error}_\n\n`;
            continue;
        }

        message += `## ${sig.file}\n`;

        // Compact summary
        const parts: string[] = [];
        if (sig.types.length > 0) {
            const typesSummary = sig.types
                .map(t => t.endLine !== null
                    ? `${t.kind} ${t.name} :${lineSpan(t.lineNumber, t.endLine)}`
                    : `${t.kind} ${t.name}`)
                .join(', ');
            parts.push(`Types: ${typesSummary}`);
        }
        if (sig.methods.length > 0) {
            parts.push(`Methods: ${sig.methods.length}`);
        }

        if (parts.length > 0) {
            message += parts.join(' | ') + '\n';
        }

        // List methods compactly
        if (sig.methods.length > 0) {
            for (const m of sig.methods) {
                const modifiers: string[] = [];
                if (m.visibility) modifiers.push(m.visibility);
                if (m.isStatic) modifiers.push('static');
                if (m.isAsync) modifiers.push('async');
                const prefix = modifiers.length > 0 ? `[${modifiers.join(' ')}] ` : '';
                message += `  - ${prefix}${m.prototype} :${lineSpan(m.lineNumber, m.endLine)}\n`;
            }
        }

        message += '\n';
    }

    return {
        content: [{ type: 'text', text: message.trimEnd() }],
    };
}

/**
 * Handle update
 */
function handleUpdate(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;
    const file = args.file as string;

    if (!path || !file) {
        return {
            content: [{ type: 'text', text: 'Error: path and file parameters are required' }],
        };
    }

    const result = update({ path, file });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    // Check if file was unchanged
    if (result.error === 'File unchanged (hash match)') {
        return {
            content: [{ type: 'text', text: `File unchanged: ${result.file} (hash match, no update needed)` }],
        };
    }

    let message = `✓ Updated: ${result.file}\n`;
    message += `  Items: +${result.itemsAdded} / -${result.itemsRemoved}\n`;
    message += `  Methods: ${result.methodsUpdated}\n`;
    message += `  Types: ${result.typesUpdated}\n`;
    message += `  Duration: ${result.durationMs}ms`;

    return {
        content: [{ type: 'text', text: message }],
    };
}

/**
 * Handle remove
 */
function handleRemove(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;
    const file = args.file as string;

    if (!path || !file) {
        return {
            content: [{ type: 'text', text: 'Error: path and file parameters are required' }],
        };
    }

    const result = remove({ path, file });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    if (!result.removed) {
        return {
            content: [{ type: 'text', text: `File not in index: ${result.file}` }],
        };
    }

    return {
        content: [{ type: 'text', text: `✓ Removed from index: ${result.file}` }],
    };
}

/**
 * Handle summary
 */
function handleSummary(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;

    if (!path) {
        return {
            content: [{ type: 'text', text: 'Error: path parameter is required' }],
        };
    }

    const result = summary({ path });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    let message = `# Project: ${result.name}\n\n`;

    // Auto-generated info
    message += `## Overview\n`;
    message += `- **Files indexed:** ${result.autoGenerated.fileCount}\n`;
    message += `- **Languages:** ${result.autoGenerated.languages.join(', ') || 'None detected'}\n`;

    if (result.autoGenerated.entryPoints.length > 0) {
        message += `- **Entry points:** ${result.autoGenerated.entryPoints.join(', ')}\n`;
    }

    if (result.autoGenerated.mainTypes.length > 0) {
        message += `\n## Main Types\n`;
        for (const t of result.autoGenerated.mainTypes) {
            message += `- ${t}\n`;
        }
    }

    // User-provided summary content
    if (result.content) {
        message += `\n---\n\n${result.content}`;
    }

    return {
        content: [{ type: 'text', text: message.trimEnd() }],
    };
}

/**
 * Handle tree
 */
function handleTree(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;

    if (!path) {
        return {
            content: [{ type: 'text', text: 'Error: path parameter is required' }],
        };
    }

    const result = tree({
        path,
        subpath: args.subpath as string | undefined,
        depth: args.depth as number | undefined,
        includeStats: args.include_stats as boolean | undefined,
    });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    if (result.entries.length === 0) {
        return {
            content: [{ type: 'text', text: `No files found in ${result.root}` }],
        };
    }

    let message = `# File Tree: ${result.root} (${result.totalFiles} files)\n\n`;

    for (const entry of result.entries) {
        if (entry.type === 'directory') {
            message += `📁 ${entry.path}/\n`;
        } else {
            let stats = '';
            if (entry.itemCount !== undefined) {
                stats = ` [${entry.itemCount} items, ${entry.methodCount} methods, ${entry.typeCount} types]`;
            }
            message += `  📄 ${entry.path}${stats}\n`;
        }
    }

    return {
        content: [{ type: 'text', text: message.trimEnd() }],
    };
}

/**
 * Handle describe
 */
function handleDescribe(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;
    const section = args.section as string;
    const content = args.content as string;

    if (!path || !section || !content) {
        return {
            content: [{ type: 'text', text: 'Error: path, section, and content parameters are required' }],
        };
    }

    const validSections = ['purpose', 'architecture', 'concepts', 'patterns', 'notes'];
    if (!validSections.includes(section)) {
        return {
            content: [{ type: 'text', text: `Error: section must be one of: ${validSections.join(', ')}` }],
        };
    }

    const result = describe({
        path,
        section: section as 'purpose' | 'architecture' | 'concepts' | 'patterns' | 'notes',
        content,
        replace: args.replace as boolean | undefined,
    });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    return {
        content: [{ type: 'text', text: `✓ Updated section: ${result.section}` }],
    };
}

/**
 * Handle link
 */
function handleLink(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;
    const dependency = args.dependency as string;

    if (!path || !dependency) {
        return {
            content: [{ type: 'text', text: 'Error: path and dependency parameters are required' }],
        };
    }

    const result = link({
        path,
        dependency,
        name: args.name as string | undefined,
    });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    return {
        content: [{ type: 'text', text: `✓ Linked: ${result.name} (${result.filesAvailable} files)` }],
    };
}

/**
 * Handle unlink
 */
function handleUnlink(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;
    const dependency = args.dependency as string;

    if (!path || !dependency) {
        return {
            content: [{ type: 'text', text: 'Error: path and dependency parameters are required' }],
        };
    }

    const result = unlink({ path, dependency });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    if (!result.removed) {
        return {
            content: [{ type: 'text', text: `Dependency not found: ${dependency}` }],
        };
    }

    return {
        content: [{ type: 'text', text: `✓ Unlinked: ${dependency}` }],
    };
}

/**
 * Handle links
 */
function handleLinks(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;

    if (!path) {
        return {
            content: [{ type: 'text', text: 'Error: path parameter is required' }],
        };
    }

    const result = listLinks({ path });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    if (result.dependencies.length === 0) {
        return {
            content: [{ type: 'text', text: 'No linked dependencies.' }],
        };
    }

    let message = `# Linked Dependencies (${result.dependencies.length})\n\n`;

    for (const dep of result.dependencies) {
        const status = dep.available ? '✓' : '✗';
        const name = dep.name ?? 'unnamed';
        message += `${status} **${name}**\n`;
        message += `  Path: ${dep.path}\n`;
        message += `  Files: ${dep.filesAvailable}\n`;
        if (!dep.available) {
            message += `  ⚠️ Not available (index missing)\n`;
        }
        message += '\n';
    }

    return {
        content: [{ type: 'text', text: message.trimEnd() }],
    };
}

/**
 * Handle scan
 */
function handleScan(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;

    if (!path) {
        return {
            content: [{ type: 'text', text: 'Error: path parameter is required' }],
        };
    }

    const result = scan(scanParamsFromArgs(args));

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    if (result.projects.length === 0) {
        return {
            content: [{ type: 'text', text: `No ${PRODUCT_NAME} indexes found in ${result.searchPath}\n(scanned ${result.scannedDirs} directories)` }],
        };
    }

    let message = `# ${PRODUCT_NAME} Indexes Found (${result.projects.length})\n\n`;
    message += `Scanned: ${result.searchPath} (${result.scannedDirs} directories)\n\n`;

    for (const proj of result.projects) {
        message += `## ${proj.name}\n`;
        message += `- **Path:** ${proj.path}\n`;
        message += `- **Files:** ${proj.files} | **Distinct terms (case-folded):** ${proj.items} | **Methods:** ${proj.methods} | **Types:** ${proj.types}\n`;
        message += `- **Last indexed:** ${proj.lastIndexed}\n`;
        message += '\n';
    }

    return {
        content: [{ type: 'text', text: message.trimEnd() }],
    };
}

/**
 * Handle files
 */
function handleFiles(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;

    if (!path) {
        return {
            content: [{ type: 'text', text: 'Error: path parameter is required' }],
        };
    }

    const result = files({
        path,
        type: args.type as string | undefined,
        pattern: args.pattern as string | undefined,
        modifiedSince: args.modified_since as string | undefined,
    });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    if (result.files.length === 0) {
        const since = args.modified_since as string | undefined;
        const msg = since
            ? `No files modified since ${since}.\n\nNote: \`modified_since\` checks when each file was last (re-)indexed, not when it was last edited. Files whose content is unchanged keep their old \`last_indexed\` timestamp. Run \`aidex_update\` after editing, or ${cliCommand('init', ['<path>'])} to refresh the whole project.`
            : 'No files found in project.';
        return {
            content: [{ type: 'text', text: msg }],
        };
    }

    // Build summary
    let message = `# Project Files (${result.totalFiles})\n\n`;

    // Type statistics
    message += `## By Type\n`;
    for (const [type, count] of Object.entries(result.byType).sort()) {
        message += `- **${type}:** ${count}\n`;
    }
    message += '\n';

    // Group files by directory
    const byDir = new Map<string, typeof result.files>();
    for (const file of result.files) {
        const dir = file.path.includes('/') ? file.path.substring(0, file.path.lastIndexOf('/')) : '.';
        if (!byDir.has(dir)) {
            byDir.set(dir, []);
        }
        byDir.get(dir)!.push(file);
    }

    // List files (limit output for large projects)
    const MAX_ENTRIES = 200;
    let entriesShown = 0;

    message += `## Files\n`;
    for (const [dir, dirFiles] of [...byDir.entries()].sort()) {
        if (entriesShown >= MAX_ENTRIES) {
            message += `\n... and ${result.totalFiles - entriesShown} more files\n`;
            break;
        }

        // Show directory
        if (dir !== '.') {
            message += `\n📁 ${dir}/\n`;
            entriesShown++;
        }

        // Show files in directory
        for (const file of dirFiles) {
            if (entriesShown >= MAX_ENTRIES) break;

            const fileName = file.path.includes('/') ? file.path.substring(file.path.lastIndexOf('/') + 1) : file.path;
            const icon = file.type === 'dir' ? '📁' : '📄';
            const indexed = file.indexed ? ' ✓' : '';
            message += `  ${icon} ${fileName} (${file.type})${indexed}\n`;
            entriesShown++;
        }
    }

    return {
        content: [{ type: 'text', text: message.trimEnd() }],
    };
}

/**
 * Handle note
 */
function handleNote(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;

    if (!path) {
        return {
            content: [{ type: 'text', text: 'Error: path parameter is required' }],
        };
    }

    const result = note({
        path,
        note: args.note as string | undefined,
        append: args.append as boolean | undefined,
        clear: args.clear as boolean | undefined,
        history: args.history as boolean | undefined,
        search: args.search as string | undefined,
        limit: args.limit as number | undefined,
        summary: args.summary as string | undefined,
    });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    switch (result.action) {
        case 'clear':
            return {
                content: [{ type: 'text', text: '✓ Session note cleared (old note archived).' }],
            };

        case 'write':
            return {
                content: [{ type: 'text', text: `✓ Session note saved (old note archived):\n\n${result.note}` }],
            };

        case 'append':
            return {
                content: [{ type: 'text', text: `✓ Appended to session note:\n\n${result.note}` }],
            };

        case 'history':
        case 'search': {
            const entries = result.history ?? [];
            if (entries.length === 0) {
                const msg = result.action === 'search'
                    ? `No notes found matching "${args.search}".`
                    : 'No note history yet.';
                return { content: [{ type: 'text', text: msg }] };
            }

            const header = result.action === 'search'
                ? `🔍 Found ${entries.length} note(s) matching "${args.search}" (${result.historyCount} total in history):`
                : `📋 Note history (${entries.length} of ${result.historyCount} total, newest first):`;

            const lines = entries.map(e => {
                const date = new Date(e.created_at).toISOString().replace('T', ' ').slice(0, 19);
                const preview = e.note.length > 200 ? e.note.slice(0, 200) + '…' : e.note;
                if (e.summary) {
                    return `--- ${date} ---\n📋 ${e.summary}\n\n${preview}`;
                }
                return `--- ${date} ---\n${preview}`;
            });

            return {
                content: [{ type: 'text', text: `${header}\n\n${lines.join('\n\n')}` }],
            };
        }

        case 'read':
        default:
            if (!result.note) {
                return {
                    content: [{ type: 'text', text: 'No session note set for this project.' }],
                };
            }
            return {
                content: [{ type: 'text', text: `📝 Session Note:\n\n${result.note}` }],
            };
    }
}

/**
 * Handle session
 */
function handleSession(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;

    if (!path) {
        return {
            content: [{ type: 'text', text: 'Error: path parameter is required' }],
        };
    }

    const result = session({ path });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    let message = '';

    // Update banner — shown at the top once per version bump.
    if (result.embeddings?.updateBanner) {
        message += `> ${result.embeddings.updateBanner}\n\n`;
    }

    // Session status
    if (result.isNewSession) {
        message += '🆕 **New Session Started**\n\n';
    } else {
        message += '▶️ **Session Continued**\n\n';
    }

    // Last session info
    if (result.sessionInfo.lastSessionStart && result.sessionInfo.lastSessionEnd) {
        message += '## Last Session\n';
        message += `- **Start:** ${formatSessionTime(result.sessionInfo.lastSessionStart)}\n`;
        message += `- **End:** ${formatSessionTime(result.sessionInfo.lastSessionEnd)}\n`;
        message += `- **Duration:** ${formatDuration(result.sessionInfo.lastSessionStart, result.sessionInfo.lastSessionEnd)}\n`;
        message += `\n💡 Query last session changes with:\n\`${TOOL_PREFIX}query({ term: "...", modified_since: "${result.sessionInfo.lastSessionStart}", modified_before: "${result.sessionInfo.lastSessionEnd}" })\`\n\n`;
    }

    // External changes
    if (result.externalChanges.length > 0) {
        message += '## External Changes Detected\n';
        message += `Found ${result.externalChanges.length} file(s) changed outside of session:\n\n`;

        for (const change of result.externalChanges) {
            const icon = change.reason === 'deleted' ? '🗑️' : '✏️';
            message += `- ${icon} ${change.path} (${change.reason})\n`;
        }

        if (result.reindexed.length > 0) {
            message += `\n✅ Auto-reindexed ${result.reindexed.length} file(s)\n`;
        }
        message += '\n';
    }

    // Version update info
    if (result.updateInfo) {
        message += `## 🎉 Updated: v${result.updateInfo.previousVersion} → v${result.updateInfo.currentVersion}\n\n`;
        for (const highlight of result.updateInfo.highlights) {
            message += `- ${highlight}\n`;
        }
        message += `\nFull changelog: https://github.com/CSCSoftware/AiDex/blob/master/CHANGELOG.md\n\n`;
    }

    // Session note
    if (result.note) {
        message += '## 📝 Session Note\n';
        message += result.note + '\n';
    }

    // Embeddings status (only if enabled and has something to say)
    if (result.embeddings?.enabled) {
        const e = result.embeddings;
        const healthIcon = e.health === 'fresh' ? '🟢' : e.health === 'drifting' ? '🟡' : '🔴';
        message += `\n## 🧠 Embeddings\n`;
        message += `${healthIcon} ${e.totalEmbeddings} vectors · ${e.modelId} · ${e.health}\n`;
        if (e.hint) message += `_${e.hint}_\n`;
    }

    // Task Scheduler
    if (result.schedulerResult) {
        message += '\n## ⏰ Task Scheduler\n';
        if (result.schedulerResult.active) {
            message += 'Task-Scheduler active.\n';
            if (result.schedulerResult.dueTasks.length > 0) {
                const priorityIcon: Record<number, string> = { 1: '🔴', 2: '🟡', 3: '⚪' };
                message += `\n**${result.schedulerResult.dueTasks.length} task(s) due:**\n\n`;
                for (const dt of result.schedulerResult.dueTasks) {
                    const t = dt.task;
                    message += `- [${dt.projectName}] ${priorityIcon[t.priority]} **#${t.id}** ${t.title}\n`;
                    if (t.action) message += `  Action: ${t.action}\n`;
                    if (t.interval) message += `  Repeats: every ${t.interval}\n`;
                    if (dt.autoGo) message += `  ⚡ AUTO-EXECUTE\n`;
                }
            }
        }
        if (result.schedulerResult.errors.length > 0) {
            message += '\nScheduler warnings:\n';
            for (const err of result.schedulerResult.errors) {
                message += `- ⚠️ ${err}\n`;
            }
        }
    }

    return {
        content: [{ type: 'text', text: message.trimEnd() }],
    };
}

/**
 * Handle viewer
 */
async function handleViewer(args: Record<string, unknown>): Promise<{ content: Array<{ type: string; text: string }> }> {
    const path = args.path as string;
    const action = (args.action as string) || 'open';

    if (!path) {
        return {
            content: [{ type: 'text', text: 'Error: path parameter is required' }],
        };
    }

    // Check if index directory exists
    const indexPath = join(path, INDEX_DIR);
    if (!existsSync(indexPath)) {
        return {
            content: [{ type: 'text', text: `Error: No ${INDEX_DIR} directory found at ${path}. Index it first: ${cliCommand('init', [path])}` }],
        };
    }

    if (action === 'close') {
        const message = await closeViewer();
        return {
            content: [{ type: 'text', text: message }],
        };
    }

    try {
        const message = await startViewer(path);
        return {
            content: [{ type: 'text', text: `🖥️ ${message}` }],
        };
    } catch (error) {
        return {
            content: [{ type: 'text', text: `Error starting viewer: ${error instanceof Error ? error.message : String(error)}` }],
        };
    }
}

/**
 * Handle task (single task CRUD + log)
 */
function handleTask(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;
    const action = args.action as TaskAction;

    if (!path || !action) {
        return {
            content: [{ type: 'text', text: 'Error: path and action parameters are required' }],
        };
    }

    const result = task({
        path,
        action,
        id: args.id as number | undefined,
        title: args.title as string | undefined,
        description: args.description as string | undefined,
        summary: args.summary as string | undefined,
        priority: args.priority as 1 | 2 | 3 | undefined,
        status: args.status as 'backlog' | 'active' | 'done' | 'cancelled' | undefined,
        tags: args.tags as string | undefined,
        source: args.source as string | undefined,
        sort_order: args.sort_order as number | undefined,
        note: args.note as string | undefined,
        due: args.due as string | undefined,
        interval: args.interval as string | undefined,
        task_action: args.task_action as string | undefined,
        auto_go: args.auto_go as boolean | undefined,
    });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    const priorityLabel: Record<number, string> = { 1: '🔴 high', 2: '🟡 medium', 3: '⚪ low' };

    switch (result.action) {
        case 'create':
        case 'update': {
            const t = result.task!;
            let msg = `✓ Task #${t.id} ${result.action === 'create' ? 'created' : 'updated'}\n\n`;
            msg += `**${t.title}**\n`;
            if (t.summary) msg += `Summary: ${t.summary}\n`;
            msg += `Priority: ${priorityLabel[t.priority]} | Status: ${t.status}\n`;
            if (t.description) msg += `Description: ${t.description}\n`;
            if (t.tags) msg += `Tags: ${t.tags}\n`;
            if (t.source) msg += `Source: ${t.source}\n`;
            if (t.due) msg += `Due: ${new Date(t.due).toISOString()}\n`;
            if (t.interval) msg += `Interval: ${t.interval}\n`;
            if (t.action) msg += `Action: ${t.action}\n`;
            if (t.auto_go) msg += `Auto-execute: yes\n`;
            return { content: [{ type: 'text', text: msg.trimEnd() }] };
        }
        case 'read': {
            const t = result.task!;
            let msg = `# Task #${t.id}: ${t.title}\n\n`;
            if (t.summary) msg += `Summary: ${t.summary}\n`;
            msg += `Priority: ${priorityLabel[t.priority]} | Status: ${t.status}\n`;
            if (t.description) msg += `Description: ${t.description}\n`;
            if (t.tags) msg += `Tags: ${t.tags}\n`;
            if (t.source) msg += `Source: ${t.source}\n`;
            if (t.due) msg += `Due: ${new Date(t.due).toISOString()}\n`;
            if (t.interval) msg += `Interval: ${t.interval}\n`;
            if (t.action) msg += `Action: ${t.action}\n`;
            if (t.auto_go) msg += `Auto-execute: yes\n`;
            msg += `Created: ${new Date(t.created_at).toISOString()}\n`;
            if (t.completed_at) msg += `Completed: ${new Date(t.completed_at).toISOString()}\n`;
            if (result.log && result.log.length > 0) {
                msg += `\n## Log (${result.log.length})\n`;
                for (const entry of result.log) {
                    msg += `- [${new Date(entry.created_at).toISOString()}] ${entry.note}\n`;
                }
            }
            return { content: [{ type: 'text', text: msg.trimEnd() }] };
        }
        case 'delete':
            return { content: [{ type: 'text', text: `✓ Task #${args.id} deleted` }] };
        case 'log': {
            const t = result.task!;
            let msg = `✓ Log added to Task #${t.id}: ${t.title}\n\n`;
            msg += `## Log (${result.log!.length})\n`;
            for (const entry of result.log!) {
                msg += `- [${new Date(entry.created_at).toISOString()}] ${entry.note}\n`;
            }
            return { content: [{ type: 'text', text: msg.trimEnd() }] };
        }
        default:
            return { content: [{ type: 'text', text: 'Unknown action' }] };
    }
}

/**
 * Handle tasks (list/filter)
 */
function handleTasks(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const path = args.path as string;

    if (!path) {
        return {
            content: [{ type: 'text', text: 'Error: path parameter is required' }],
        };
    }

    const result = tasks({
        path,
        status: args.status as 'backlog' | 'active' | 'done' | 'cancelled' | undefined,
        priority: args.priority as 1 | 2 | 3 | undefined,
        tag: args.tag as string | undefined,
    });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    if (result.tasks.length === 0) {
        return {
            content: [{ type: 'text', text: 'No tasks found.' }],
        };
    }

    const priorityIcon: Record<number, string> = { 1: '🔴', 2: '🟡', 3: '⚪' };
    let msg = `# Task Backlog (${result.total})\n\n`;

    // Group by status
    const byStatus: Record<string, TaskRow[]> = { active: [], backlog: [], done: [], cancelled: [] };
    for (const t of result.tasks) {
        byStatus[t.status].push(t);
    }

    for (const [status, items] of Object.entries(byStatus)) {
        if (items.length === 0) continue;
        msg += `## ${status.charAt(0).toUpperCase() + status.slice(1)} (${items.length})\n`;
        for (const t of items) {
            msg += `- ${priorityIcon[t.priority]} **#${t.id}** ${t.title}`;
            if (t.summary) msg += ` — ${t.summary}`;
            if (t.due) {
                const isOverdue = t.due <= Date.now();
                const dueStr = new Date(t.due).toLocaleDateString();
                msg += isOverdue ? ` ⏰ OVERDUE:${dueStr}` : ` ⏰ ${dueStr}`;
                if (t.interval) msg += ` (every ${t.interval})`;
            }
            if (t.tags) msg += ` [${t.tags}]`;
            msg += '\n';
        }
        msg += '\n';
    }

    return {
        content: [{ type: 'text', text: msg.trimEnd() }],
    };
}

/**
 * Handle screenshot
 */
function handleScreenshot(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const result = screenshot({
        mode: args.mode as ScreenshotMode | undefined,
        window_title: args.window_title as string | undefined,
        monitor: args.monitor as number | undefined,
        delay: args.delay as number | undefined,
        filename: args.filename as string | undefined,
        save_path: args.save_path as string | undefined,
        x: args.x as number | undefined,
        y: args.y as number | undefined,
        width: args.width as number | undefined,
        height: args.height as number | undefined,
        scale: args.scale as number | undefined,
        colors: args.colors as ScreenshotColors | undefined,
    });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    let message = `Screenshot captured!\n\n`;
    message += `**File:** ${result.file_path}\n`;
    message += `**Mode:** ${result.mode}\n`;
    if (result.monitor !== undefined) {
        message += `**Monitor:** ${result.monitor}\n`;
    }
    if (result.scale !== undefined) {
        message += `**Scale:** ${Math.round(result.scale * 100)}%\n`;
    }
    if (result.colors !== undefined) {
        message += `**Colors:** ${result.colors}\n`;
    }
    if (result.original_size !== undefined && result.optimized_size !== undefined) {
        const saved = result.original_size - result.optimized_size;
        const pct = result.original_size > 0 ? Math.round((saved / result.original_size) * 100) : 0;
        message += `**Size:** ${formatBytes(result.original_size)} → ${formatBytes(result.optimized_size)} (${pct}% saved)\n`;
    }
    if (result.error) {
        message += `\n⚠️ ${result.error}\n`;
    }

    return {
        content: [{ type: 'text', text: message.trimEnd() }],
    };
}

function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Handle windows listing
 */
function handleWindows(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const result = listWindows({
        filter: args.filter as string | undefined,
    });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    if (result.windows.length === 0) {
        let msg = 'No windows found.';
        if (args.filter) msg += ` (filter: "${args.filter}")`;
        return {
            content: [{ type: 'text', text: msg }],
        };
    }

    let message = `# Open Windows (${result.windows.length})\n\n`;

    for (const w of result.windows) {
        message += `- **${w.title}**`;
        if (w.process_name) message += ` (${w.process_name})`;
        message += ` [PID: ${w.pid}]\n`;
    }

    return {
        content: [{ type: 'text', text: message.trimEnd() }],
    };
}

// ============================================================
// Global Handlers
// ============================================================

/**
 * Handle global init
 */
async function handleGlobalInit(args: Record<string, unknown>): Promise<{ content: Array<{ type: string; text: string }> }> {
    const path = args.path as string;
    if (!path) {
        return {
            content: [{ type: 'text', text: 'Error: path parameter is required' }],
        };
    }

    const result = await globalInit(globalInitParamsFromArgs(args));

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    let message = `# Global Index Updated\n\n`;
    message += `**Search path:** ${result.searchPath}\n\n`;
    message += `- **Registered:** ${result.registered} projects\n`;
    message += `- **New:** ${result.newProjects} projects\n`;
    message += `- **Updated:** ${result.updatedProjects} projects\n`;
    if (result.removedProjects > 0) {
        message += `- **Removed:** ${result.removedProjects} projects (path no longer exists)\n`;
    }

    // Show bulk indexing results
    if (result.indexedResults && result.indexedResults.length > 0) {
        const successCount = result.indexedResults.filter(r => r.success).length;
        const failCount = result.indexedResults.filter(r => !r.success).length;
        message += `\n## Bulk Indexed: ${successCount} OK` + (failCount > 0 ? `, ${failCount} failed` : '') + `\n\n`;
        for (const r of result.indexedResults) {
            if (r.success) {
                message += `- **${r.name}** — ${r.filesIndexed} files, ${r.methodsFound} methods\n`;
            } else {
                message += `- **${r.name}** — FAILED: ${r.error}\n`;
            }
        }
    }

    // Show large projects that need user decision
    if (result.largeProjects && result.largeProjects.length > 0) {
        message += `\n## Large Projects (${result.largeProjects.length}, >500 files estimated)\n\n`;
        for (const proj of result.largeProjects) {
            message += `- **${proj.name}** — \`${proj.path}\` (~${proj.estimatedFiles} files)\n`;
        }
        message += `\n**→ Ask the user** for each: index, skip, or permanently exclude its directory name?\n`;
    }

    // Show unindexed projects (only when NOT bulk indexing)
    if (result.unindexedProjects.length > 0) {
        const small = result.unindexedProjects.filter(p => p.estimatedFiles <= 500);
        const large = result.unindexedProjects.filter(p => p.estimatedFiles > 500);

        if (small.length > 0) {
            message += `\n## Not Indexed (${small.length} projects, ≤500 files)\n\n`;
            for (const proj of small) {
                message += `- **${proj.name}** — \`${proj.path}\` (${proj.markers.join(', ')}, ~${proj.estimatedFiles} files)\n`;
            }
        }

        if (large.length > 0) {
            message += `\n## Large Projects (${large.length}, >500 files estimated)\n\n`;
            for (const proj of large) {
                message += `- **${proj.name}** — \`${proj.path}\` (~${proj.estimatedFiles} files)\n`;
            }
        }

        message += `\n**→ Ask the user:** Should I index all ${small.length} smaller projects?`;
        if (large.length > 0) {
            message += ` Index the small ones FIRST, then come back and ask about the ${large.length} large one(s) — for each: index, skip, or permanently exclude its directory name?`;
        }
        message += `\n`;
    }

    message += `\n## Totals\n\n`;
    message += `| | Count |\n|---|---|\n`;
    message += `| Projects | ${result.totals.projects} |\n`;
    message += `| Files | ${result.totals.files} |\n`;
    message += `| Distinct terms (case-folded, summed) | ${result.totals.items} |\n`;
    message += `| Methods | ${result.totals.methods} |\n`;
    message += `| Types | ${result.totals.types} |\n`;

    return {
        content: [{ type: 'text', text: message.trimEnd() }],
    };
}

/**
 * Handle global status
 */
function handleGlobalStatus(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const result = globalStatus({
        tagFilter: args.tag_filter as string | undefined,
        sort: args.sort as 'name' | 'size' | 'recent' | undefined,
    });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    if (result.projects.length === 0) {
        return {
            content: [{ type: 'text', text: `No projects registered in global index. Register them first: ${cliCommand('global-init', ['<path>'])}` }],
        };
    }

    let message = `# Global ${PRODUCT_NAME} Index — ${result.projects.length} projects\n\n`;
    message += `| Project | Files | Methods | Types | Languages | Last Indexed | Tags |\n`;
    message += `|---------|-------|---------|-------|-----------|-------------|------|\n`;

    for (const p of result.projects) {
        const lastIndexed = p.lastIndexed ? formatRelativeTime(p.lastIndexed) : 'unknown';
        const available = p.available ? '' : ' (unavailable)';
        const tags = p.tags ?? '';
        const langs = p.languages ?? '';
        message += `| ${p.name}${available} | ${p.files} | ${p.methods} | ${p.types} | ${langs} | ${lastIndexed} | ${tags} |\n`;
    }

    message += `\n**Totals:** ${result.totals.projects} projects | ${result.totals.files} files | ${result.totals.methods} methods | ${result.totals.types} types\n`;
    message += `**Database:** ${result.globalDbPath}`;

    return {
        content: [{ type: 'text', text: message.trimEnd() }],
    };
}

/**
 * Handle global query
 */
function handleGlobalQuery(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const term = args.term as string;
    if (!term) {
        return {
            content: [{ type: 'text', text: 'Error: term parameter is required' }],
        };
    }

    const result = globalQuery({
        term,
        mode: args.mode as 'exact' | 'contains' | 'starts_with' | undefined,
        projectFilter: args.project_filter as string | undefined,
        tagFilter: args.tag_filter as string | undefined,
        typeFilter: args.type_filter as string[] | undefined,
        limit: args.limit as number | undefined,
        limitTotal: args.limit_total as number | undefined,
        noCache: args.no_cache as boolean | undefined,
    });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    if (result.totalMatches === 0) {
        let msg = `No matches for "${result.term}" (mode: ${result.mode}) across ${result.projectsSearched} projects.`;
        if (result.cached) msg += ' (cached)';
        // Coverage is per index and reindexing is manual, so a cross-project
        // zero spans a mix of states by design. One line saying so.
        const notice = globalNotice(result.term);
        if (notice) msg += `\n${notice}`;
        return {
            content: [{ type: 'text', text: msg }],
        };
    }

    let message = `# Global Search: "${result.term}" (${result.mode})\n\n`;
    message += `Found **${result.totalMatches}** matches in **${result.projectResults.length}** projects`;
    message += ` (searched ${result.projectsSearched})`;
    if (result.cached) message += ' *(cached)*';
    message += '\n';

    for (const pr of result.projectResults) {
        message += `\n## ${pr.project}\n`;
        message += `\`${pr.projectPath}\`\n\n`;

        for (const m of pr.matches) {
            message += `- ${m.file}:${m.lineNumber} [${m.lineType}]\n`;
        }
    }

    return {
        content: [{ type: 'text', text: message.trimEnd() }],
    };
}

/**
 * Handle global signatures
 */
function handleGlobalSignatures(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const term = args.term as string;
    if (!term) {
        return {
            content: [{ type: 'text', text: 'Error: term parameter is required' }],
        };
    }

    const result = globalSignatures({
        term,
        kind: args.kind as SignatureKind | undefined,
        projectFilter: args.project_filter as string | undefined,
        tagFilter: args.tag_filter as string | undefined,
        limit: args.limit as number | undefined,
    });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    const totalResults = result.totalMethods + result.totalTypes;
    if (totalResults === 0) {
        return {
            content: [{ type: 'text', text: `No methods or types matching "${result.term}" found across ${result.projectsSearched} projects.` }],
        };
    }

    let message = `# Global Signatures: "${result.term}"`;
    if (result.kind !== 'all') message += ` (kind: ${result.kind})`;
    message += `\n\nFound **${result.totalMethods}** methods and **${result.totalTypes}** types across **${result.projectResults.length}** projects\n`;

    for (const pr of result.projectResults) {
        message += `\n## ${pr.project}\n`;
        message += `\`${pr.projectPath}\`\n`;

        if (pr.types.length > 0) {
            message += `\n### Types\n`;
            for (const t of pr.types) {
                message += `- ${t.kind} **${t.name}** — ${t.file}:${t.lineNumber}\n`;
            }
        }

        if (pr.methods.length > 0) {
            message += `\n### Methods\n`;
            for (const m of pr.methods) {
                const mods: string[] = [];
                if (m.visibility) mods.push(m.visibility);
                if (m.isStatic) mods.push('static');
                if (m.isAsync) mods.push('async');
                const prefix = mods.length > 0 ? `[${mods.join(' ')}] ` : '';
                message += `- ${prefix}${m.prototype} — ${m.file}:${m.lineNumber}\n`;
            }
        }
    }

    return {
        content: [{ type: 'text', text: message.trimEnd() }],
    };
}

/**
 * Derive a one-line summary from a guideline's full text for the `list` view.
 * Picks the first non-empty, non-decorative line (skips markdown headings that
 * only repeat the key, separator rules, and block markers), strips markdown
 * noise, and truncates to keep the listing scannable.
 */
function summarizeGuideline(key: string, value: string): string {
    const lines = value.split('\n');
    for (const raw of lines) {
        let line = raw.trim();
        if (!line) continue;
        // Skip horizontal rules and decorative separators (---, ===, ──, ##).
        if (/^[#=\-─━*_>\s]*$/.test(line)) continue;
        // Strip leading markdown heading hashes / blockquote / list markers.
        line = line.replace(/^#{1,6}\s+/, '').replace(/^>\s+/, '').replace(/^[-*]\s+/, '');
        // Strip inline bold/italic/code markers.
        line = line.replace(/[*_`]/g, '').trim();
        if (!line) continue;
        // Skip a heading that just repeats the key (case-insensitive).
        if (line.toLowerCase() === key.toLowerCase()) continue;
        const max = 100;
        return line.length > max ? line.slice(0, max - 1).trimEnd() + '…' : line;
    }
    return '(no description)';
}

/**
 * Handle global refresh
 */
function handleGlobalGuideline(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const action = args.action as string;
    if (!action) {
        return { content: [{ type: 'text', text: 'Error: action parameter is required' }] };
    }

    const result = globalGuideline({
        action: action as GuidelineAction,
        key: args.key as string | undefined,
        value: args.value as string | undefined,
        filter: args.filter as string | undefined,
    });

    if (!result.success) {
        return { content: [{ type: 'text', text: `Error: ${result.error}` }] };
    }

    switch (result.action) {
        case 'set':
        case 'get': {
            const g = result.guideline!;
            const updated = new Date(g.updated_at).toLocaleString();
            const created = new Date(g.created_at).toLocaleString();
            let msg = `# Guideline: ${g.key}\n\n${g.value}\n\n`;
            msg += `*Created: ${created} | Updated: ${updated}*`;
            return { content: [{ type: 'text', text: msg }] };
        }

        case 'list': {
            const rows = result.guidelines!;
            if (rows.length === 0) {
                return { content: [{ type: 'text', text: 'No guidelines found.' }] };
            }
            // Keys + one-line summary only — the full text can be huge and
            // overflow the tool result. Fetch a guideline's body with `get`.
            let msg = `# Guidelines (${rows.length}) — keys + summary\n\n`;
            msg += `Use \`get\` with a key to read the full text.\n\n`;
            for (const g of rows) {
                const summary = summarizeGuideline(g.key, g.value);
                const updated = new Date(g.updated_at).toLocaleDateString();
                msg += `- **${g.key}** — ${summary}  _(updated ${updated})_\n`;
            }
            return { content: [{ type: 'text', text: msg.trimEnd() }] };
        }

        case 'delete':
            return {
                content: [{
                    type: 'text',
                    text: result.deleted
                        ? `Guideline "${args.key}" deleted.`
                        : `Guideline "${args.key}" not found.`,
                }],
            };
    }
}

function handleGlobalRefresh(args: Record<string, unknown>): { content: Array<{ type: string; text: string }> } {
    const result = globalRefresh({
        project: args.project as string | undefined,
        tagFilter: args.tag_filter as string | undefined,
    });

    if (!result.success) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    let message = `# Global Index Refreshed\n\n`;
    message += `- **Updated:** ${result.updated} projects\n`;

    if (result.removed > 0) {
        message += `- **Removed:** ${result.removed} projects (path no longer exists)\n`;
        for (const path of result.removedPaths) {
            message += `  - \`${path}\`\n`;
        }
    }

    message += `\n## Totals\n\n`;
    message += `${result.totals.projects} projects | ${result.totals.files} files | ${result.totals.methods} methods | ${result.totals.types} types`;

    return {
        content: [{ type: 'text', text: message.trimEnd() }],
    };
}

/**
 * Format a timestamp as relative time (e.g., "2 hours ago")
 */
function formatRelativeTime(timestamp: number): string {
    const diff = Date.now() - timestamp;
    const minutes = Math.floor(diff / 60000);
    const hours = Math.floor(diff / 3600000);
    const days = Math.floor(diff / 86400000);

    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes}m ago`;
    if (hours < 24) return `${hours}h ago`;
    if (days < 7) return `${days}d ago`;
    return `${Math.floor(days / 7)}w ago`;
}

// ============================================================
// Log Hub Handler
// ============================================================

async function handleLog(args: Record<string, unknown>): Promise<{ content: Array<{ type: string; text: string }> }> {
    const action = args.action as LogAction;

    if (!action) {
        return {
            content: [{ type: 'text', text: 'Error: action parameter is required' }],
        };
    }

    const result = await log({
        action,
        port: args.port as number | undefined,
        buffer_size: args.buffer_size as number | undefined,
        persist: args.persist as boolean | undefined,
        path: args.path as string | undefined,
        since: args.since as string | undefined,
        level: args.level as LogLevel | undefined,
        source: args.source as string | undefined,
        contains: args.contains as string | undefined,
        limit: args.limit as number | undefined,
        consume: args.consume as boolean | undefined,
        message: args.message as string | undefined,
        data: args.data as string | undefined,
        id: args.id as string | undefined,
        value: args.value as number | string | undefined,
    });

    if (!result.success && result.error) {
        return {
            content: [{ type: 'text', text: `Error: ${result.error}` }],
        };
    }

    const levelIcon: Record<string, string> = { debug: '⚪', info: '🔵', warn: '🟡', error: '🔴' };

    switch (action) {
        case 'init': {
            let msg = '✓ Log Hub initialized\n\n';
            if (result.stats) {
                msg += `Port: ${result.stats.port}\n`;
                msg += `Buffer: ${result.stats.bufferSize} entries\n`;
                msg += `Persistence: ${result.stats.persist ? 'enabled' : 'disabled'}\n`;
                msg += `\nHTTP endpoints:\n`;
                msg += `- POST http://localhost:${result.stats.port}/log — single entry\n`;
                msg += `- POST http://localhost:${result.stats.port}/logs — batch\n`;
                msg += `- GET  http://localhost:${result.stats.port}/health — status\n`;
            }
            return { content: [{ type: 'text', text: msg.trimEnd() }] };
        }

        case 'free':
            return { content: [{ type: 'text', text: '✓ Log Hub stopped, resources freed' }] };

        case 'status': {
            if (result.error) {
                return { content: [{ type: 'text', text: `ℹ️ ${result.error}` }] };
            }
            const s = result.stats!;
            let msg = `# Log Hub Status\n\n`;
            msg += `Port: ${s.port}\n`;
            msg += `Entries: ${s.entries} / ${s.bufferSize} (${s.bufferUsage})\n`;
            msg += `Persistence: ${s.persist ? 'enabled' : 'disabled'}\n`;
            if (s.entries > 0) {
                msg += `ID range: ${s.oldestId} — ${s.newestId}\n`;
                msg += `Sources: ${s.sources.join(', ')}\n`;
                msg += `Levels: ${Object.entries(s.levelCounts).map(([l, c]) => `${levelIcon[l] || ''} ${l}: ${c}`).join(' | ')}\n`;
            }
            return { content: [{ type: 'text', text: msg.trimEnd() }] };
        }

        case 'query': {
            const entries = result.entries ?? [];
            if (entries.length === 0) {
                return { content: [{ type: 'text', text: 'No log entries found matching the filters.' }] };
            }

            let msg = `# Log Entries (${entries.length})\n\n`;
            for (const e of entries) {
                const time = new Date(e.timestamp).toISOString().slice(11, 23);
                const icon = levelIcon[e.level] || '';
                msg += `${icon} \`${time}\` **[${e.source}]** ${e.message}`;
                if (e.data && e.data !== 'null') msg += ` \`${e.data}\``;
                msg += '\n';
            }
            return { content: [{ type: 'text', text: msg.trimEnd() }] };
        }

        case 'clear':
            return { content: [{ type: 'text', text: '✓ Log buffer cleared' }] };

        case 'write': {
            const e = result.entries?.[0];
            if (e) {
                return { content: [{ type: 'text', text: `✓ Log entry #${e.id} written (${e.level}: ${e.message})` }] };
            }
            return { content: [{ type: 'text', text: '✓ Entry written' }] };
        }

        case 'control_get':
        case 'control_set': {
            const controls = result.controls ?? {};
            const keys = Object.keys(controls);
            const setPrefix = action === 'control_set'
                ? `✓ Set ${args.id} = ${String(args.value)}\n\n`
                : '';
            if (keys.length === 0) {
                return { content: [{ type: 'text', text: setPrefix + 'No controls defined yet (the source defines them).' }] };
            }
            let msg = setPrefix + `# Controls (${keys.length})\n\n`;
            for (const k of keys.sort()) msg += `- \`${k}\` = ${String(controls[k])}\n`;
            return { content: [{ type: 'text', text: msg.trimEnd() }] };
        }

        default:
            return { content: [{ type: 'text', text: `Unknown action: ${action}` }] };
    }
}

/**
 * Handle aidex_settings — open Settings tab in viewer or report current config.
 */
async function handleSettings(args: Record<string, unknown>): Promise<{ content: Array<{ type: string; text: string }> }> {
    const path = args.path as string;
    if (!path) {
        return { content: [{ type: 'text', text: 'Error: path parameter is required' }] };
    }
    const open = args.open === true;

    try {
        const { getSettings, markVersionSeen } = await import('../llm/settings.js');
        const s = await getSettings(path);

        if (open) {
            // Start viewer if not running, with the Settings tab pre-selected via URL hash.
            const viewerMessage = await startViewer(path, 'settings');
            const { broadcastFocusTab, isViewerServingProject, isViewerRunning } = await import('../viewer/server.js');

            // The viewer is a single machine-wide instance, but each MCP server (Claude
            // Code, Claude Desktop, ...) is normally its OWN process — so "no viewer
            // running in THIS process" is the common case, not evidence of a mismatch.
            // Only skip the cross-process focus broadcast when this process POSITIVELY
            // knows the live viewer serves a different project.
            if (!isViewerRunning() || isViewerServingProject(path)) {
                // Mark the current version as seen so the update banner stops showing.
                markVersionSeen();

                // Always queue a focus-tab message — works for fresh start, replay
                // on first WS connect, or live broadcast if the browser is already there.
                broadcastFocusTab('settings');
            }

            const lines: string[] = [];
            lines.push(`✓ ${viewerMessage}`);
            lines.push('');
            lines.push('Current configuration:');
            lines.push(`  Embeddings: ${s.embeddings.enabled ? 'enabled' : 'disabled'}` +
                (s.embeddings.totalEmbeddings ? ` (${s.embeddings.totalEmbeddings} vectors)` : ''));
            lines.push(`  LLM: ${s.llm.active
                ? `${s.llm.active.backend} / ${s.llm.active.model} (${s.llm.active.source})`
                : 'no backend configured'}`);
            lines.push(`  Privacy (llm_send_code): ${s.llm.sendCode ? 'on (snippets sent)' : 'off (metadata only)'}`);
            lines.push('');
            lines.push('Use the Settings tab to change provider, key, model, and privacy.');
            return { content: [{ type: 'text', text: lines.join('\n') }] };
        }

        // Read-only mode: return JSON-ish summary.
        const lines: string[] = [];
        lines.push(`# Settings — ${path}`);
        lines.push('');
        lines.push(`**Embeddings:** ${s.embeddings.enabled ? `enabled (${s.embeddings.totalEmbeddings} vectors, model: ${s.embeddings.modelId})` : 'disabled'}`);
        lines.push(`**Model cached on disk:** ${s.embeddings.modelCached ? 'yes' : 'no'}`);
        lines.push(`**Embedding worker timeout:** ${s.embeddings.timeoutMinutes} minutes (embedding_timeout_minutes in ~/.aidex/llm.json)`);
        lines.push('');
        lines.push(`**LLM active:** ${s.llm.active ? `${s.llm.active.backend} / ${s.llm.active.model} (source: ${s.llm.active.source})` : '(none)'}`);
        lines.push(`**LLM file (~/.aidex/llm.json):** ${s.llm.file.hasKey ? 'has key' : 'no key'}` +
            (s.llm.file.endpoint ? `, endpoint: ${s.llm.file.endpoint}` : '') +
            (s.llm.file.model ? `, model: ${s.llm.file.model}` : ''));
        lines.push(`**Privacy switch (llm_send_code):** ${s.llm.sendCode ? '🔓 ON (code snippets are sent to LLM)' : '🔒 OFF (only metadata sent)'}`);
        lines.push('');
        lines.push(`**AiDex version:** ${s.currentVersion}` + (s.lastSeenVersion ? ` (last seen: ${s.lastSeenVersion})` : ' (first session)'));
        lines.push('');
        lines.push(`To open the Settings UI, run: ${cliCommand('viewer', ['<path>', '--tab=settings'])}`);
        return { content: [{ type: 'text', text: lines.join('\n') }] };
    } catch (err) {
        return { content: [{ type: 'text', text: `Error: ${err instanceof Error ? err.message : String(err)}` }] };
    }
}

/**
 * Handle aidex_search — semantic / exact / hybrid search across embeddings.
 */
async function handleSearch(args: Record<string, unknown>): Promise<{ content: Array<{ type: string; text: string }> }> {
    const query = args.query as string;
    if (!query) {
        return { content: [{ type: 'text', text: 'Error: query parameter is required' }] };
    }

    try {
        const { getEmbeddings } = await import('../embeddings/index.js');
        const e = getEmbeddings();

        const { hits, telemetry } = await e.searchWithTelemetry({
            query,
            scope: args.scope as 'current' | 'all' | 'linked' | undefined,
            path: args.path as string | undefined,
            projectFilter: args.project_filter as string[] | undefined,
            sourceKinds: args.source_kinds as Array<'code' | 'docs' | 'workspace'> | undefined,
            sourceTypes: args.source_types as Array<'method' | 'type' | 'doc-section' | 'task' | 'note' | 'note-history' | 'task-log'> | undefined,
            mode: args.mode as 'semantic' | 'hybrid' | 'exact' | undefined,
            k: typeof args.k === 'number' ? args.k : undefined,
            llm: args.llm as 'auto' | 'off' | 'translate' | 'rerank' | 'expand+rerank' | undefined,
        });

        const llmTags: string[] = [];
        if (telemetry.translateRan) llmTags.push(telemetry.translateFailed ? 'translate ✗' : 'translate ✓');
        if (telemetry.expandRan) llmTags.push(telemetry.expandFailed ? 'expand ✗' : 'expand ✓');
        if (telemetry.rerankRan) llmTags.push(telemetry.rerankFailed ? 'rerank ✗' : 'rerank ✓');
        const llmLine = llmTags.length > 0 ? `LLM: ${llmTags.join(', ')}` : null;
        const errLine = telemetry.lastError ? `LLM error: ${telemetry.lastError}` : null;
        const showRewrites = telemetry.queriesUsed.length > 1
            ? `Rewrites: ${telemetry.queriesUsed.map(q => `"${q}"`).join(', ')}`
            : null;

        if (hits.length === 0) {
            const parts = ['No matches.'];
            if (llmLine) parts.push(llmLine);
            if (errLine) parts.push(errLine);
            return { content: [{ type: 'text', text: parts.join('\n') }] };
        }

        const lines: string[] = [];
        const showProject = (args.scope === 'all' || args.scope === 'linked');
        lines.push(`# Search results (${hits.length})`);
        lines.push(`Query: "${query}"  ·  Mode: ${args.mode ?? 'hybrid'}`);
        if (llmLine) lines.push(llmLine);
        if (showRewrites) lines.push(showRewrites);
        if (errLine) lines.push(errLine);
        lines.push('');
        for (const h of hits) {
            const loc = h.sourcePath ? `${h.sourcePath}:${h.sourceLine ?? ''}` : '(workspace)';
            const head = `${h.rank}. [${h.sourceKind}/${h.sourceType}] ${h.sourceName ?? h.sourceAnchor ?? '(unnamed)'}`;
            const proj = showProject ? `  ·  ${h.projectName}` : '';
            const dist = h.distance > 0 ? `  ·  d=${h.distance.toFixed(3)}` : '';
            lines.push(`${head}${proj}${dist}`);
            lines.push(`   ${loc}`);
            if (h.sourceText) {
                const snippet = h.sourceText.replace(/\n/g, ' ').slice(0, 180);
                lines.push(`   ${snippet}${h.sourceText.length > 180 ? '…' : ''}`);
            }
            lines.push('');
        }

        return { content: [{ type: 'text', text: lines.join('\n').trimEnd() }] };
    } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        return { content: [{ type: 'text', text: `Error: ${msg}` }] };
    }
}
