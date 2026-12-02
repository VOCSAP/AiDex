/**
 * aidex_screenshot must never execute text that arrives in its arguments.
 * Each payload asks PowerShell to create a witness file; the proof is that the
 * file does not exist afterwards. The witness path is a literal in the payload
 * because a child of a jest test does not inherit the test's process.env edits.
 *
 * Windows PowerShell 5.1 reads a BOM-less script as Windows-1252, so the UTF-8
 * bytes of U+0112 (C4 92) read back as a character followed by U+2019, which
 * PowerShell accepts as a single quote and which closes the quoted path.
 */

import { existsSync, mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { dirname, join } from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BUILD_URL = process.env.AIDEX_TEST_BUILD_URL
    ?? pathToFileURL(join(REPO_ROOT, 'build') + '/').href;

const { screenshot } = await import(BUILD_URL + 'commands/screenshot/screenshot.js');

const onWindows = process.platform === 'win32' ? describe : describe.skip;

onWindows('aidex_screenshot argument injection', () => {
    let work;
    let witness;
    let witnessCmd;

    beforeEach(() => {
        work = mkdtempSync(join(tmpdir(), 'aidex-ss-inj-'));
        witness = join(work, 'witness.txt');
        expect(witness).not.toMatch(/\s/);
        witnessCmd = `New-Item -ItemType File -Path ${witness}`;
    });

    afterEach(() => {
        rmSync(work, { recursive: true, force: true });
    });

    test('a $(...) subexpression in window_title is not evaluated', () => {
        const result = screenshot({
            mode: 'window',
            window_title: `aidex-no-such-window $(${witnessCmd})`,
            save_path: work,
        });

        expect(existsSync(witness)).toBe(false);
        expect(result.success).toBe(false);
    }, 60_000);

    test('a filename carrying ; & and a quote-closing character is refused and runs nothing', () => {
        const result = screenshot({
            mode: 'fullscreen',
            filename: `aĒ); ${witnessCmd}; #&.png`,
            save_path: work,
        });

        expect(existsSync(witness)).toBe(false);
        expect(result.success).toBe(false);
        expect(result.error).toMatch(/filename/);
    }, 60_000);
});
