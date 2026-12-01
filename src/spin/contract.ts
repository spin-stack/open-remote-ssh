// What the spin CLI answers with `-o json` (spin-stack/spin#833): one JSON object on stdout and
// exit 0, or an error envelope on stdout and the exit status of its kind (`spin help exit-codes`).
// Keys are camelCase (spin#1605). `spin code` writes JSON Lines - a `{"preparing": ...}` line
// while the installation prepares the server, then its result - so its answer is its last line.

/** `spin code <workspace> --no-open --vscode-commit <commit> -o json`. */
export interface CodeResult {
    workspaceId: string;
    host: string;
    folderUri: string;
    /**
     * Where the workspace's server for that commit is: `carried` on the extension disk the
     * installation publishes, `downloaded` by an earlier client into $HOME, or `missing`.
     */
    server: 'carried' | 'downloaded' | 'missing';
    /** Why the installation could not give the workspace the server, when it could not. */
    notGiven?: string;
}

/**
 * `spin ssh-session <workspace> -o json` (cmd/cli/cmd/sshsession.go): a session into the
 * workspace's sshd, after the CLI held the guest's key to its launch's claim.
 */
export interface SessionResult {
    workspaceId: string;
    /** What `spin tunnel` carries, once: a name, never the relay's credential. */
    session: string;
    /** The OpenSSH certificate the workspace signed over the identity's public key, for root. */
    certificate: string;
    /** The only key the workspace's sshd may answer with, as an authorized_keys line holds it. */
    hostKey: string;
    /** The private key the certificate is for, which the CLI chose. */
    identity: string;
}

/**
 * A failure the CLI reported, in its error envelope `{ error: { code, message, action, ... } }`
 * (cmd/cli/cmd/errcode.go): the code and message the log and VS Code are told, and the envelope
 * as the CLI wrote it, which Spinbox shows as it shows its own.
 */
export interface CliError {
    code: string;
    message: string;
    envelope: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asCliError(value: unknown): CliError | undefined {
    if (!isRecord(value) || !isRecord(value.error)) {
        return undefined;
    }
    const e = value.error;
    if (typeof e.code !== 'string' || typeof e.message !== 'string' || typeof e.action !== 'string') {
        return undefined;
    }
    return { code: e.code, message: e.message, envelope: value };
}

/**
 * The last JSON object a command wrote, or undefined when it wrote none. `spin code` writes JSON
 * Lines and its envelope indented, so stdout is objects one after another, each of any number
 * of lines: they are told apart by their braces, outside strings.
 */
function lastObject(stdout: string): unknown {
    let last: unknown;
    let depth = 0;
    let start = -1;
    let inString = false;
    for (let i = 0; i < stdout.length; i++) {
        const c = stdout[i];
        if (inString) {
            if (c === '\\') {
                i++;
            } else if (c === '"') {
                inString = false;
            }
        } else if (c === '"') {
            inString = depth > 0;
        } else if (c === '{') {
            if (depth++ === 0) {
                start = i;
            }
        } else if (c === '}' && depth > 0 && --depth === 0) {
            try {
                last = JSON.parse(stdout.slice(start, i + 1));
            } catch {
                // Not JSON after all: what came before stands.
            }
        }
    }
    return last;
}

export type Answer<T> = { ok: T } | { error: CliError };

/**
 * Reads `spin code`'s answer. An envelope is the CLI's refusal; anything else that is not a
 * result is a CLI this extension does not understand, said with what it wrote on stderr.
 */
export function readCodeAnswer(stdout: string, stderr: string, exitCode: number | null): Answer<CodeResult> {
    const last = lastObject(stdout);
    const error = asCliError(last);
    if (error) {
        return { error };
    }
    if (exitCode === 0 && isRecord(last)
        && typeof last.workspaceId === 'string' && typeof last.host === 'string'
        && typeof last.folderUri === 'string'
        && (last.server === 'carried' || last.server === 'downloaded' || last.server === 'missing')) {
        const result: CodeResult = {
            workspaceId: last.workspaceId, host: last.host, folderUri: last.folderUri, server: last.server,
        };
        if (typeof last.notGiven === 'string') {
            result.notGiven = last.notGiven;
        }
        return { ok: result };
    }
    return { error: noAnswer('code', stderr, exitCode) };
}

/** Reads `spin ssh-session`'s answer, as readCodeAnswer reads `spin code`'s. */
export function readSessionAnswer(stdout: string, stderr: string, exitCode: number | null): Answer<SessionResult> {
    const last = lastObject(stdout);
    const error = asCliError(last);
    if (error) {
        return { error };
    }
    const fields = ['workspaceId', 'session', 'certificate', 'hostKey', 'identity'] as const;
    if (exitCode === 0 && isRecord(last) && fields.every(f => typeof last[f] === 'string' && last[f] !== '')) {
        const s = last as Record<(typeof fields)[number], string>;
        return { ok: { workspaceId: s.workspaceId, session: s.session, certificate: s.certificate, hostKey: s.hostKey, identity: s.identity } };
    }
    return { error: noAnswer('ssh-session', stderr, exitCode) };
}

/**
 * A command that answered neither a result nor an envelope: a CLI this extension does not
 * understand, in the envelope the CLI writes for a failure it did not expect.
 */
function noAnswer(command: string, stderr: string, exitCode: number | null): CliError {
    const said = stderr.trim().split(/\r?\n/).pop() || `it exited ${exitCode} and wrote no answer`;
    const error = { code: 'internal', action: 'details', message: `spin ${command}: ${said}` };
    return { code: error.code, message: error.message, envelope: { error } };
}
