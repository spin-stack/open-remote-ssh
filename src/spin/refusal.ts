// What stops a workspace opening, and who tells the person. A failure the CLI reported is
// Spinbox's to show, in the words and with the one thing to do it shows its own with
// (spinbox.ts). What the resolver refuses itself - this machine's ssh, the server, a CLI that
// cannot run - it shows, with its own words and button. None of the resolver's own passes by
// itself, so VS Code is told not to try them again.

import type { CliError } from './contract';

export interface Refusal {
    /** What the log names it by. */
    code: string;
    message: string;
    /** A button, and the VS Code command it runs. */
    action?: { title: string; command: string; args: unknown[] };
}

export class SpinRefusal extends Error {
    constructor(readonly refusal: Refusal) {
        super(refusal.message);
    }
}

/**
 * The CLI's codes for a failure that can pass with no one doing anything (errcode.go): no host
 * has room, the installation did not answer or said it is unavailable, a deadline passed.
 */
const TEMPORARY = new Set(['no_capacity', 'unreachable', 'unavailable', 'timed_out']);

/** A failure the CLI reported, for Spinbox to show. */
export class CliFailure extends Error {
    constructor(readonly error: CliError) {
        super(error.message);
    }

    /** Whether trying again as it is, later, can work. */
    get temporary(): boolean {
        return TEMPORARY.has(this.error.code);
    }
}

/**
 * The spin CLI Spinbox names cannot run, or Spinbox has none to name: spinbox.cliPath names the
 * one it runs, and the button opens it.
 */
export function cliCannotRun(message: string): SpinRefusal {
    return new SpinRefusal({
        code: 'cli_cannot_run',
        message,
        action: { title: 'Open Settings', command: 'workbench.action.openSettings', args: ['spinbox.cliPath'] },
    });
}
