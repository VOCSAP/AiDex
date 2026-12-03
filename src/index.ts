#!/usr/bin/env node
/**
 * AiDex - MCP Server Entry Point
 *
 * Provides persistent code indexing for Claude Code.
 *
 * Usage:
 *   node build/index.js                       - Start MCP server (default)
 *   node build/index.js scan <path>           - Scan for .aidex directories
 *   node build/index.js init <path>           - Index a project
 *   node build/index.js rebuild-index <path>  - Full rebuild, ignores the hash skip (operator-only)
 *   node build/index.js can <pattern> ...     - Coverage oracle: can AiDex answer this?
 *   node build/index.js global-init <path>    - Scan, index unindexed, register in global DB
 *   node build/index.js viewer <path>         - Open interactive Viewer in the browser
 */

// Node >=20 is required (better-sqlite3 v12 native bindings, fs.cpSync, etc.).
// npm only warns on `engines` mismatches — we enforce it at runtime so users
// on older Node versions get an immediate, actionable error instead of an
// opaque native-module crash later.
{
    const major = parseInt(process.versions.node.split('.')[0], 10);
    if (Number.isNaN(major) || major < 20) {
        process.stderr.write(
            `AiDex requires Node.js 20 or newer. You are running ${process.version}.\n` +
            `  macOS:  brew install node  (or: nvm install 20 && nvm use 20)\n` +
            `  Linux:  use your package manager or nvm (https://github.com/nvm-sh/nvm)\n` +
            `  Windows: https://nodejs.org/\n`
        );
        process.exit(1);
    }
}

// Only the constants are imported eagerly. Everything else loads on demand,
// because `can` runs once per candidate search command from a hook and pays for
// whatever this module pulls in at load time. Measured on this machine: static
// imports of the MCP server, the viewer, the log hub and the `commands` barrel
// cost 355 ms per spawn against 75 ms once the same branch loads only what it
// needs -- and the branch itself does 5 ms of real work.
import { PRODUCT_NAME, PRODUCT_NAME_LOWER, TOOL_PREFIX } from './constants.js';

async function runCliViewer(
    projectPath: string,
    initialTab?: string,
    start?: (projectPath: string, initialTab?: string) => Promise<string>
): Promise<void> {
    console.log(`Starting Viewer for: ${projectPath}`);
    const { startCliViewer } = await import('./cli/run-tool.js');
    let result: string;
    try {
        result = await (start ?? startCliViewer)(projectPath, initialTab);
        console.log(result);
    } catch (err) {
        console.error(`Error: ${err instanceof Error ? err.message : String(err)}`);
        process.exit(1);
    }

    // Port already in use: another viewer serves and the browser was just opened
    // on it. Exit 2 lets a launcher keep its window open to show the message;
    // the short delay lets the detached browser spawn complete first.
    if (result.includes('already in use')) {
        await new Promise(r => setTimeout(r, 400));
        process.exit(2);
    }

    console.log('Server runs until you close the browser tab or press Ctrl+C.');
    const { stopViewer } = await import('./viewer/server.js');
    const shutdownViewer = () => {
        try { console.log(stopViewer()); } catch { /* ignore */ }
        process.exit(0);
    };
    process.on('SIGINT', shutdownViewer);
    process.on('SIGTERM', shutdownViewer);
}

async function main() {
    const args = process.argv.slice(2);
    if (args[0] === 'coverage') args[0] = 'can';

    // CLI mode: can -- the coverage oracle. FIRST branch, and it imports exactly
    // one module, so the latency floor stays the Node process itself.
    //
    // Contract for a caller that decides whether to block a search:
    //   exit 0    -> stdout holds a verdict, negative verdicts included
    //   exit != 0 -> no verdict was produced; the caller must fail OPEN
    // A negative verdict is never encoded in the exit code, or it becomes
    // indistinguishable from the oracle being broken.
    if (args[0] === 'can') {
        const pattern = args[1];
        if (!pattern) {
            console.error(`Usage: ${PRODUCT_NAME_LOWER} can <pattern> [--project <dir>] [--path <file>]`);
            process.exit(2);
        }
        const projectFlag = args.indexOf('--project');
        const pathFlag = args.indexOf('--path');
        const projectPath = projectFlag !== -1 ? args[projectFlag + 1] : process.cwd();
        const target = pathFlag !== -1 ? args[pathFlag + 1] : undefined;

        try {
            const { can } = await import('./commands/coverage.js');
            console.log(JSON.stringify(can({ path: projectPath, pattern, target })));
            return;
        } catch (err) {
            console.error(JSON.stringify({
                covered: false,
                reason: 'oracle_error',
                error: err instanceof Error ? err.message : String(err),
            }));
            process.exit(2);
        }
    }

    // CLI mode: outline -- line-ranged plan of one file, read by a Read hook.
    //   exit 0 -> plan on stdout
    //   exit 3 -> no plan for this file (no index, not indexed, no symbols);
    //             stdout empty, reason on stderr, the caller stays silent
    //   exit 2 -> usage error
    if (args[0] === 'outline') {
        const file = args[1];
        const projectFlag = args.indexOf('--project');
        const project = projectFlag !== -1 ? args[projectFlag + 1] : undefined;
        const limitFlag = args.indexOf('--limit');
        const limit = limitFlag !== -1 ? parseInt(args[limitFlag + 1] ?? '', 10) : undefined;
        if (!file || file.startsWith('-')
            || (projectFlag !== -1 && (!project || project.startsWith('-')))
            || (limit !== undefined && !(limit > 0))) {
            console.error(`Usage: ${PRODUCT_NAME_LOWER} outline <file> [--project <dir>] [--limit <n>]`);
            process.exit(2);
        }
        const { outline, formatOutline } = await import('./commands/outline.js');
        const result = outline({ file, project, limit });
        if (result.status !== 'ok') {
            console.error(`no outline: ${result.reason} (${result.file})`);
            process.exit(3);
        }
        console.log(formatOutline(result));
        return;
    }

    // CLI mode: scan
    if (args[0] === 'scan') {
        const { toolSchema, parseOrExit } = await import('./cli/run-tool.js');
        const toolArgs = parseOrExit('scan', await toolSchema('scan'), ['path'], args.slice(1));
        const { scanParamsFromArgs } = await import('./server/tools.js');
        const { scan } = await import('./commands/scan.js');
        const result = scan(scanParamsFromArgs(toolArgs));

        if (!result.success) {
            console.error(`Error: ${result.error}`);
            process.exit(1);
        }

        console.log(`\n${PRODUCT_NAME} Indexes Found: ${result.projects.length}`);
        console.log(`Scanned: ${result.scannedDirs} directories\n`);

        if (result.projects.length === 0) {
            console.log('No indexed projects found.');
        } else {
            for (const proj of result.projects) {
                console.log(`${proj.name}`);
                console.log(`  Path: ${proj.path}`);
                console.log(`  Files: ${proj.files} | Distinct terms (case-folded): ${proj.items} | Methods: ${proj.methods} | Types: ${proj.types}`);
                console.log(`  Last indexed: ${proj.lastIndexed}`);
                console.log();
            }
        }

        return;
    }

    // CLI mode: init and rebuild-index. Flags come from the aidex_init schema
    // and reach init() through the mapping the MCP handler uses.
    //
    // rebuild-index adds `fresh: true`, a FULL rebuild that ignores the per-file
    // hash skip. It stays CLI-only so an agent cannot trigger it from a normal
    // flow. `fresh` clears `files` and `items` only; tasks, notes and metadata
    // survive. A run interrupted before its commit leaves the previous index in
    // place.
    if (args[0] === 'init' || args[0] === 'rebuild-index') {
        const subcommand = args[0];
        const rebuild = subcommand === 'rebuild-index';
        const { initParamsFromArgs, embeddingsSummary } = await import('./server/tools.js');
        const { toolSchema, parseOrExit } = await import('./cli/run-tool.js');
        const notes = rebuild ? ['Rebuilds the whole index from scratch, ignoring the per-file hash skip.'] : [];
        const toolArgs = parseOrExit(subcommand, await toolSchema('init'), ['path'], args.slice(1), notes);

        const params = initParamsFromArgs(toolArgs);
        console.log(rebuild ? `Rebuilding index (full, no hash skip): ${params.path}` : `Indexing: ${params.path}`);
        const { init, LINE_RANGES_SCHEMA } = await import('./commands/init.js');
        const result = await init(rebuild ? { ...params, fresh: true } : params);

        if (!result.success) {
            console.error(`Error: ${result.errors.join(', ')}`);
            process.exit(1);
        }

        console.log(`Done!`);
        if (!rebuild && result.literalCoverageUpgraded) {
            console.log(`  Literal coverage migrated: the index did not declare it, so every file was re-indexed.`);
        }
        if (!rebuild && result.lineRangesUpgraded) {
            console.log(`  Schema migrated: the index declared a schema older than ${LINE_RANGES_SCHEMA}, so every file was re-parsed once.`);
        }
        console.log(`  Files: ${result.filesIndexed}`);
        console.log(`  Term-file pairs (raw case): ${result.itemsFound}`);
        if (!rebuild) {
            console.log(`  Methods: ${result.methodsFound}`);
            console.log(`  Types: ${result.typesFound}`);
        }
        console.log(`  Time: ${result.durationMs}ms`);
        if (result.embeddings) {
            console.log(`  ${embeddingsSummary(result.embeddings)}`);
        }

        // Warnings print even on success: a file that failed would otherwise
        // hide behind "Done!" and a reduced Files count. Files with nothing to
        // index are a separate note, not a warning.
        try {
            const { printIndexWarnings, printEmptyFilesNote } = await import('./utils/cli-warnings.js');
            printIndexWarnings(result.errors);
            printEmptyFilesNote(result.filesEmpty);
        } catch {
            // A diagnostic printer must never turn a successful run into a failure.
        }

        return;
    }

    // CLI mode: global-init
    if (args[0] === 'global-init') {
        const { toolSchema, parseOrExit } = await import('./cli/run-tool.js');
        const toolArgs = parseOrExit('global-init', await toolSchema('global_init'), ['path'], args.slice(1));
        const { globalInitParamsFromArgs } = await import('./server/tools.js');
        const params = globalInitParamsFromArgs(toolArgs);

        console.log(`Scanning: ${params.path}${params.indexUnindexed ? ' (will index unindexed projects)' : ''}${params.showProgress ? ' (with progress UI)' : ''}`);
        const { globalInit } = await import('./commands/global/index.js');
        const result = await globalInit(params);

        if (!result.success) {
            console.error(`Error: ${result.error}`);
            process.exit(1);
        }

        console.log(`Done!`);
        console.log(`  Registered: ${result.registered}`);
        console.log(`  New: ${result.newProjects}`);
        console.log(`  Updated: ${result.updatedProjects}`);
        console.log(`  Removed: ${result.removedProjects}`);

        if (result.indexedResults && result.indexedResults.length > 0) {
            const ok = result.indexedResults.filter(r => r.success).length;
            const fail = result.indexedResults.filter(r => !r.success).length;
            console.log(`  Indexed: ${ok} succeeded, ${fail} failed`);
        }

        if (result.unindexedProjects.length > 0) {
            console.log(`\n  Unindexed projects found: ${result.unindexedProjects.length}`);
            for (const p of result.unindexedProjects) {
                console.log(`    ${p.name} (${p.path}) ~${p.estimatedFiles} files`);
            }
        }

        if (result.largeProjects && result.largeProjects.length > 0) {
            console.log(`\n  Large projects skipped (>500 files): ${result.largeProjects.length}`);
            for (const p of result.largeProjects) {
                console.log(`    ${p.name} (${p.path}) ~${p.estimatedFiles} files`);
            }
        }

        console.log(`\n  Totals: ${result.totals.projects} projects | ${result.totals.files} files | ${result.totals.methods} methods | ${result.totals.types} types`);
        return;
    }

    // The handler can only stop a viewer owned by this process.
    if (args[0] === 'viewer') {
        const { toolSchema, parseOrExit, printToolResponse } = await import('./cli/run-tool.js');
        const schema = await toolSchema('viewer');
        const cliSchema = {
            properties: {
                ...schema.properties,
                tab: { type: 'string', description: 'Tab to open first (e.g. settings)' },
            },
            required: [],
        };
        const stopNote = 'A viewer started by `aidex viewer` stops when its last browser tab closes, or with Ctrl+C in its terminal.';
        const toolArgs = parseOrExit('viewer', cliSchema, ['path'], args.slice(1), [stopNote]);
        const projectPath = (toolArgs.path as string | undefined) ?? process.cwd();

        if (toolArgs.action === 'close') {
            const { handleToolCall } = await import('./server/tools.js');
            const failed = printToolResponse(await handleToolCall(`${TOOL_PREFIX}viewer`, { path: projectPath, action: 'close' }));
            if (!failed) console.log(stopNote);
            return;
        }

        await runCliViewer(projectPath, toolArgs.tab as string | undefined);
        return;
    }

    // CLI mode: update -- reindex one or more files in a single process spawn.
    //
    // Exists because the dominant cost of reindexing from a hook (git post-commit,
    // Claude Code tool hook) is the Node process spawn and native-addon load, not
    // the indexing work itself -- so a hook that touches N files must be able to
    // pay that cost once, not N times. Wraps update()/remove() from
    // commands/update.ts as-is; no indexing logic lives here.
    //
    // Silent on success by default (a hook that talks on every commit is
    // unusable); --verbose/-v prints per-file results and a summary.
    // Always exits 0 from this branch: a post-commit hook must never look like
    // a failed commit, whatever happened to the files it was given.
    if (args[0] === 'update') {
        const projectPath = args[1];

        // `--` ends option parsing: everything after it is a literal file
        // argument, even if it looks like -v/--verbose. Without this, a file
        // genuinely named -v is silently swallowed as a flag.
        const rest = args.slice(2);
        const endOfOpts = rest.indexOf('--');
        const optsPart = endOfOpts === -1 ? rest : rest.slice(0, endOfOpts);
        const literalPart = endOfOpts === -1 ? [] : rest.slice(endOfOpts + 1);
        const verbose = optsPart.includes('--verbose') || optsPart.includes('-v');
        const fileArgs = optsPart.filter(a => a !== '--verbose' && a !== '-v').concat(literalPart);

        // A leading-dash projectPath (e.g. `update --verbose <proj> <files>`
        // where --verbose lands in argv[1] instead) must not be treated as a
        // real path: validateIndex() below would just fail to find an index
        // there and the branch would return as a "clean no-op", making a
        // misuse look like a success.
        if (!projectPath || projectPath.startsWith('-') || fileArgs.length === 0) {
            console.error(`Usage: ${PRODUCT_NAME_LOWER} update <project> <file...> [--verbose] [-- <file...>]`);
            process.exit(1);
        }

        const { validateIndex } = await import('./commands/shared.js');
        if (!validateIndex(projectPath)) {
            // No .aidex index at this project -- no-op. This is what makes a
            // global git hook safe to fire on every repo on the machine.
            if (verbose) console.log(`No ${PRODUCT_NAME} index at ${projectPath}, skipping.`);
            return;
        }

        const { update, remove } = await import('./commands/update.js');
        const path = await import('path');
        const { existsSync, realpathSync } = await import('fs');

        let updated = 0, removed = 0, skipped = 0, errors = 0;
        for (const rawFile of fileArgs) {
            try {
                // Single resolution: compute the project-relative path first
                // instead of trusting rawFile, then derive the absolute path
                // from it. A hook may pass repo-root-relative paths, absolute
                // paths, or a path that only differs by case on Windows --
                // all funnel through this one calculation, so the existsSync
                // check below and the join update()/remove() do internally
                // can never disagree.
                let relFile = (path.isAbsolute(rawFile)
                    ? path.relative(projectPath, rawFile)
                    : path.normalize(rawFile)
                ).replace(/\\/g, '/');

                // Escapes the project (../..) or never had a common root with
                // it (absolute path elsewhere, cross-drive, UNC share --
                // path.relative() returns the untouched absolute target when
                // there is nothing shared to relativize against). Sandboxing
                // to the project root also keeps exclude patterns meaningful.
                if (relFile === '..' || relFile.startsWith('../') || path.isAbsolute(relFile)) {
                    skipped++;
                    if (verbose) console.log(`skipped (outside project): ${rawFile}`);
                    continue;
                }

                let absFile = path.join(projectPath, relFile);

                // Windows filesystems are case-insensitive, so existsSync()
                // above would succeed regardless of case, but the index
                // stores whatever casing the caller handed us. A hook that
                // reports a different case than what's on disk (core.
                // ignorecase, a pure-case rename) would otherwise create a
                // second, stale entry for the same physical file. Only for
                // files that exist -- a deleted file has no on-disk casing
                // to resolve and must fall through to remove() below as-is.
                if (process.platform === 'win32' && existsSync(absFile)) {
                    try {
                        const realAbs = realpathSync.native(absFile);
                        const realRel = path.relative(projectPath, realAbs).replace(/\\/g, '/');
                        if (!realRel.startsWith('../') && !path.isAbsolute(realRel)) {
                            if (realRel !== relFile) {
                                // Casing actually changed (e.g. a pure
                                // case-rename src/foo.ts -> src/Foo.ts). The
                                // caller-provided casing is now stale and
                                // files.path has no COLLATE NOCASE, so it
                                // would otherwise survive as a duplicate row
                                // alongside the correctly-cased one below.
                                remove({ path: projectPath, file: relFile });
                            }
                            relFile = realRel;
                            absFile = path.join(projectPath, relFile);
                        }
                    } catch {
                        // Not worth failing the file over a realpath quirk;
                        // fall back to the caller-provided casing.
                    }
                }

                if (!existsSync(absFile)) {
                    const res = remove({ path: projectPath, file: relFile });
                    if (res.removed) {
                        removed++;
                        if (verbose) console.log(`removed: ${relFile}`);
                    }
                    continue;
                }

                const res = update({ path: projectPath, file: relFile });
                if (res.success) {
                    updated++;
                    if (verbose) console.log(`updated: ${relFile} (+${res.itemsAdded} -${res.itemsRemoved} items${res.error ? `, ${res.error}` : ''})`);
                } else if (res.error?.includes('Unsupported file type') || res.error?.includes('excluded by pattern')) {
                    skipped++;
                } else {
                    errors++;
                    if (verbose) console.error(`error: ${relFile}: ${res.error}`);
                    // update()/remove() from commands/update.ts catch their own
                    // DB errors internally and return them via res.error --
                    // this is the path SQLITE_BUSY/'database is locked'
                    // actually takes, never the catch block below. Every
                    // remaining file would block for the same busy_timeout
                    // and fail the same way -- stop paying that cost once
                    // per file.
                    if (res.error?.includes('database is locked') || res.error?.includes('SQLITE_BUSY')) break;
                }
            } catch (err) {
                // A single bad file (corrupted index.db, disk full, a native
                // ABI mismatch surfacing here instead of at import time...)
                // must never take the rest of the batch down with it -- this
                // runs from a global hook on every repo on the machine.
                errors++;
                const msg = err instanceof Error ? err.message : String(err);
                if (verbose) console.error(`error: ${rawFile}: ${msg}`);
                if (msg.includes('database is locked') || msg.includes('SQLITE_BUSY')) {
                    // Every remaining file would block for the same
                    // busy_timeout and fail the same way -- stop paying that
                    // cost once per file.
                    if (verbose) console.error('Database is locked, aborting remaining files in this batch.');
                    break;
                }
            }
        }

        if (verbose) console.log(`Done. Updated: ${updated}, Removed: ${removed}, Skipped: ${skipped}, Errors: ${errors}`);
        // Never let this branch look like a failed commit to the hook that
        // invoked it, regardless of what happened above or what the rest of
        // this file's error handling does.
        process.exitCode = 0;
        return;
    }

    if (args[0] === 'settings') {
        const { startSettingsCliViewer, toolSchema, parseOrExit } = await import('./cli/run-tool.js');
        const toolArgs = parseOrExit('settings', await toolSchema('settings'), ['path'], args.slice(1));
        if (toolArgs.open === true) {
            const path = toolArgs.path as string;
            await runCliViewer(path, 'settings', (projectPath) => startSettingsCliViewer(projectPath));
            return;
        }
    }

    const toolSubcommands: Record<string, { tool: string; positional: string[] }> = {
        'remove': { tool: 'remove', positional: ['path', 'file'] },
        'session': { tool: 'session', positional: ['path'] },
        'settings': { tool: 'settings', positional: ['path'] },
        'global-status': { tool: 'global_status', positional: [] },
        'global-refresh': { tool: 'global_refresh', positional: [] },
    };
    if (args[0] !== undefined && Object.hasOwn(toolSubcommands, args[0])) {
        const { tool, positional } = toolSubcommands[args[0]];
        const { runToolSubcommand } = await import('./cli/run-tool.js');
        await runToolSubcommand(args[0], tool, positional, args.slice(1));
        return;
    }

    // CLI mode: setup
    if (args[0] === 'setup') {
        if (args.includes('--help') || args.includes('-h')) {
            console.log(`Usage: ${PRODUCT_NAME_LOWER} setup`);
            return;
        }
        const { setupMcpClients } = await import('./commands/setup.js');
        setupMcpClients();
        return;
    }

    // CLI mode: unsetup
    if (args[0] === 'unsetup') {
        if (args.includes('--help') || args.includes('-h')) {
            console.log(`Usage: ${PRODUCT_NAME_LOWER} unsetup`);
            return;
        }
        const { unsetupMcpClients } = await import('./commands/setup.js');
        unsetupMcpClients();
        return;
    }

    if (args[0] === 'daemon') {
        if (args[1] === 'run') {
            const { runDaemon } = await import('./daemon/main.js');
            await runDaemon();
            return;
        }
        // A relay launches the next daemon, so a restart is a stop.
        if (args[1] === 'status' || args[1] === 'stop' || args[1] === 'restart') {
            const { runControlCommand } = await import('./daemon/control.js');
            process.exitCode = await runControlCommand(args[1] === 'status' ? 'status' : 'stop', args[2] === '--force');
            return;
        }
        console.error(`Usage: ${PRODUCT_NAME_LOWER} daemon run|status|stop|restart [--force]`);
        process.exit(2);
    }

    if (args[0] !== undefined) {
        console.error(`Unknown subcommand: ${args[0]}\nAvailable subcommands: can, coverage, outline, scan, init, rebuild-index, global-init, viewer, update, settings, remove, session, global-status, global-refresh, setup, unsetup, daemon`);
        process.exit(2);
    }

    // Default: Start MCP server
    const { createServer } = await import('./server/mcp-server.js');
    const { freeLogHub } = await import('./loghub/log-server.js');
    const { stopViewer } = await import('./viewer/server.js');
    const server = createServer();

    // Graceful shutdown handlers
    const shutdown = () => {
        freeLogHub();
        stopViewer();
        process.exit(0);
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);

    await server.start();
}

main().catch((error) => {
    console.error(`Failed to start ${PRODUCT_NAME}:`, error);
    process.exit(1);
});
