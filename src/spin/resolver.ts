// The `spin` remote authority: VS Code asks it for `spin+<workspace>`, and it answers with a
// local port carried to the workspace's server (open.ts), through the spin CLI Spinbox runs
// (spinbox.ts). What refuses is shown in VS Code with the one thing to do, never left in a log: a
// failure the CLI reported by Spinbox, which answers whether to open again, and a refusal of the
// resolver's own by the resolver.

import * as vscode from 'vscode';
import type Log from '../logger';
import { parseSpinAuthority, SPIN_AUTHORITY } from './authority';
import { SpinCli } from './cli';
import { openWorkspace, type OpenedWorkspace } from './open';
import { CliFailure, cliCannotRun, type Refusal, SpinRefusal } from './refusal';
import { spinbox } from './spinbox';
import { newTraceparent, traceIdOf } from './trace';

/** This editor's commit, whose server the workspace runs. A build from source has none. */
function editorCommit(): string {
    const commit = vscode.env.appCommit;
    if (!commit) {
        throw new Error('this VS Code names no commit: Spinbox opens workspaces in a released VS Code');
    }
    return commit;
}

export class SpinboxResolver implements vscode.RemoteAuthorityResolver, vscode.Disposable {
    private opened: OpenedWorkspace | undefined;

    constructor(private readonly logger: Log) { }

    async resolve(authority: string, context: vscode.RemoteAuthorityResolverContext): Promise<vscode.ResolvedAuthority> {
        const { workspace } = parseSpinAuthority(authority);
        this.logger.info(`Resolving Spinbox workspace '${workspace}' (attempt #${context.resolveAttempt})`);
        await this.close();
        const commit = editorCommit();
        const traceparent = traced() ? newTraceparent() : undefined;
        const trace = traceparent ? ` (trace ${traceIdOf(traceparent)})` : '';

        try {
            const api = await spinbox();
            const binary = await api.cliPath().catch((e: unknown) => {
                throw cliCannotRun(e instanceof Error ? e.message : String(e));
            });
            const cli = new SpinCli(binary, process.env, traceparent);
            for (;;) {
                try {
                    return await this.open(cli, workspace, commit);
                } catch (e) {
                    if (!(e instanceof CliFailure)) {
                        throw e;
                    }
                    this.logger.error(`Spinbox refused '${workspace}': ${e.error.code}${trace}`, e.message);
                    // VS Code tries a resolve it is told is temporary again by itself. On the
                    // window's first open it tries five times at once, which nothing temporary
                    // outlasts, so the person is asked there and Spinbox's Retry is the wait. On
                    // a reconnect it waits longer each time, and says it is reconnecting.
                    if (e.temporary && context.resolveAttempt > 1) {
                        throw vscode.RemoteAuthorityResolverError.TemporarilyNotAvailable(e.message);
                    }
                    if (!await api.showCliError(e.error.envelope)) {
                        throw vscode.RemoteAuthorityResolverError.NotAvailable(e.message, true);
                    }
                    this.logger.info(`Opening Spinbox workspace '${workspace}' again, as Spinbox answered for ${e.error.code}`);
                }
            }
        } catch (e) {
            await this.close();
            if (e instanceof vscode.RemoteAuthorityResolverError) {
                throw e;
            }
            if (e instanceof SpinRefusal) {
                this.logger.error(`Spinbox refused '${workspace}': ${e.refusal.code}${trace}`, e.message);
                void showRefusal(workspace, e.refusal);
                throw vscode.RemoteAuthorityResolverError.NotAvailable(e.message, true);
            }
            this.logger.error(`Opening Spinbox workspace '${workspace}' failed${trace}`, e);
            throw vscode.RemoteAuthorityResolverError.TemporarilyNotAvailable(e instanceof Error ? e.message : String(e));
        }
    }

    /** One open of the workspace, with its progress: the local port VS Code connects to, and the server's token. */
    private async open(cli: SpinCli, workspace: string, commit: string): Promise<vscode.ResolvedAuthority> {
        const cancelled = new AbortController();
        let opened: OpenedWorkspace;
        try {
            opened = await vscode.window.withProgress({
                location: vscode.ProgressLocation.Notification,
                title: `Opening Spinbox workspace ${workspace}`,
                // spin code waits up to ten minutes for a passkey that adds this computer's key.
                cancellable: true,
            }, (progress, token) => {
                token.onCancellationRequested(() => cancelled.abort());
                return openWorkspace({
                    cli, workspace, commit, version: vscode.version, start: true, signal: cancelled.signal,
                    log: line => this.logger.trace(line),
                    say: message => progress.report({ message }),
                });
            });
        } catch (e) {
            // The person ended it: VS Code, told it may pass, would run it again at once, the
            // passkey wait with it, up to five times.
            if (cancelled.signal.aborted) {
                throw vscode.RemoteAuthorityResolverError.NotAvailable(`opening ${workspace} was cancelled`, true);
            }
            throw e;
        }
        this.opened = opened;
        const localPort = await opened.connection.forwardLocal(opened.port);
        this.logger.info(`Spinbox workspace '${workspace}' (${opened.workspaceId}) open on 127.0.0.1:${localPort}`);
        return new vscode.ResolvedAuthority('127.0.0.1', localPort, opened.connectionToken);
    }

    /** Ends the last resolve's connection, its tunnel with it, so a reconnect holds one. */
    private async close() {
        const opened = this.opened;
        this.opened = undefined;
        await opened?.connection.close().catch(() => undefined);
    }

    dispose() {
        void this.close();
    }
}

export { SPIN_AUTHORITY };

/** Shows refusal where the person is looking, with its action as the one button. */
async function showRefusal(workspace: string, refusal: Refusal): Promise<void> {
    const action = refusal.action;
    const pick = await vscode.window.showErrorMessage(
        `Spinbox could not open ${workspace}: ${refusal.message}`,
        { modal: true },
        ...(action ? [action.title] : []),
    );
    if (action && pick === action.title) {
        await vscode.commands.executeCommand(action.command, ...action.args);
    }
}

/**
 * Whether a connection is traced: as VS Code's telemetry setting allows, which every extension
 * is asked to respect, and the Spinbox extension's own (spinbox.telemetry), which this one shares.
 */
function traced(): boolean {
    return vscode.env.isTelemetryEnabled
        && vscode.workspace.getConfiguration('spinbox').get<boolean>('telemetry', true) === true;
}
