// The `vscode` module for the unit tests, aliased in by vitest.config.ts: the real one exists only
// in the extension host. It holds what the extension calls, and records what it registers and
// shows, so a test asserts what a person would see.

export const version = '1.146.0';

export const env = {
    appCommit: undefined as string | undefined,
    isTelemetryEnabled: false,
};

/** Settings a test sets, by their whole id (spinbox.telemetry); the rest are their defaults. */
export const configOverrides = new Map<string, unknown>();

/** What a resolve said in its progress, in order. */
export const reported: string[] = [];

/** Whether a progress is cancelled by the person as soon as it says something, as one who reads it and gives up. */
export const progress = { cancelOnReport: false };

/** The resolvers activate registered, by authority. */
export const resolvers = new Map<string, unknown>();

export const workspace = {
    getConfiguration(section?: string) {
        return {
            get<T>(key: string, defaultValue?: T): T | undefined {
                const id = section ? `${section}.${key}` : key;
                return configOverrides.has(id) ? configOverrides.get(id) as T : defaultValue;
            },
        };
    },
    registerRemoteAuthorityResolver(authority: string, resolver: unknown) {
        resolvers.set(authority, resolver);
        return { dispose: () => resolvers.delete(authority) };
    },
};

/** The other extensions installed, by id: what extensions.getExtension finds. */
export const installed = new Map<string, { packageJSON: { version: string }; activate(): Promise<unknown> }>();

export const extensions = {
    getExtension(id: string) {
        return installed.get(id);
    },
};

class MockOutputChannel {
    public readonly lines: string[] = [];
    public constructor(public readonly name: string) { }
    public appendLine(value: string): void {
        this.lines.push(value);
    }
    public show(): void { }
    public dispose(): void { }
}

/** What window.showErrorMessage was asked to show: the message, the options, the buttons. */
export const shownErrors: unknown[][] = [];

/** The button picked in each error shown, in order: none, as one who closes it, once they run out. */
export const errorPicks: string[] = [];

export enum ProgressLocation {
    Notification = 15,
}

export const window = {
    createOutputChannel(name: string): MockOutputChannel {
        return new MockOutputChannel(name);
    },
    withProgress<T>(
        _options: unknown,
        task: (p: { report(value: { message?: string }): void }, token: { onCancellationRequested(listener: () => void): { dispose(): void } }) => Promise<T>,
    ): Promise<T> {
        const cancelled: (() => void)[] = [];
        const token = {
            onCancellationRequested(listener: () => void) {
                cancelled.push(listener);
                return { dispose() { } };
            },
        };
        return task({
            report: value => {
                if (value.message) {
                    reported.push(value.message);
                    if (progress.cancelOnReport) {
                        for (const listener of cancelled) {
                            listener();
                        }
                    }
                }
            },
        }, token);
    },
    showErrorMessage(message: string, ...items: unknown[]): Promise<unknown> {
        shownErrors.push([message, ...items]);
        return Promise.resolve(errorPicks.shift());
    },
};

/** The commands activate registered, by id. */
export const registeredCommands = new Map<string, () => unknown>();

/** What commands.executeCommand was asked to run: the id, then its arguments. */
export const executed: unknown[][] = [];

export const commands = {
    registerCommand(id: string, handler: () => unknown) {
        registeredCommands.set(id, handler);
        return { dispose: () => registeredCommands.delete(id) };
    },
    executeCommand(id: string, ...args: unknown[]): Promise<unknown> {
        executed.push([id, ...args]);
        return Promise.resolve(undefined);
    },
};

export class ResolvedAuthority {
    public constructor(public readonly host: string, public readonly port: number, public readonly connectionToken?: string) { }
}

export class RemoteAuthorityResolverError extends Error {
    private constructor(message: string, public readonly temporary: boolean) {
        super(message);
    }
    public static NotAvailable(message: string, _handled?: boolean) {
        return new RemoteAuthorityResolverError(message, false);
    }
    public static TemporarilyNotAvailable(message: string) {
        return new RemoteAuthorityResolverError(message, true);
    }
}
