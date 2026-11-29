// The Spinbox extension (spin-stack/vscode-spinbox), which owns the spin CLI and every word a
// person reads of its failures: the resolver runs the CLI Spinbox runs and updates, and hands
// Spinbox what that CLI reported. The contract between them is Spinbox's exports, which each side
// declares for itself.

import * as vscode from 'vscode';
import { SpinRefusal } from './refusal';

const SPINBOX_EXTENSION = 'spin-stack.spinbox';

/** What `spin vscode install` installs: Spinbox and Spinbox Remote, of one spin release. */
const INSTALL = '\'spin vscode install\'';

/** Spinbox's exports, as its activate returns them. */
export interface SpinboxApi {
    /** The contract's version: a Spinbox with another is refused, to be updated. */
    readonly apiVersion: 1;

    /**
     * The spin CLI Spinbox runs: spinbox.cliPath, or else the copy its VSIX carries, which
     * `spin update` replaces. Rejects with an Error saying why there is none.
     */
    cliPath(): Promise<string>;

    /**
     * Shows a failure the CLI reported, as its error envelope, the way Spinbox shows its own, and
     * does what the person picks. True when the command is worth running again now: signed in,
     * the CLI updated, the key added, Retry picked. Never rejects.
     */
    showCliError(envelope: unknown): Promise<boolean>;
}

function isSpinboxApi(exports: unknown): exports is SpinboxApi {
    return typeof exports === 'object' && exports !== null && (exports as { apiVersion?: unknown }).apiVersion === 1;
}

/**
 * Spinbox, activated: here, never in this extension's activate, since Spinbox's route() activates
 * this extension, and each activating the other there would wait on itself.
 */
export async function spinbox(): Promise<SpinboxApi> {
    const ext = vscode.extensions.getExtension<unknown>(SPINBOX_EXTENSION);
    if (!ext) {
        throw new SpinRefusal({
            code: 'spinbox_missing',
            message: `the Spinbox extension (${SPINBOX_EXTENSION}), whose spin CLI opens workspaces, is not installed. `
                + `Install it with ${INSTALL} and open the workspace again.`,
        });
    }
    const unusable = (why: string) => new SpinRefusal({
        code: 'spinbox_unusable',
        message: `the Spinbox extension (${SPINBOX_EXTENSION}) ${why}. `
            + `Update Spinbox and Spinbox Remote with ${INSTALL} and open the workspace again.`,
    });
    let exports: unknown;
    try {
        exports = await ext.activate();
    } catch (e) {
        throw unusable(`did not start (${e instanceof Error ? e.message : String(e)})`);
    }
    if (!isSpinboxApi(exports)) {
        throw unusable(`is at ${ext.packageJSON.version}, a release this Spinbox Remote does not work with`);
    }
    return exports;
}
