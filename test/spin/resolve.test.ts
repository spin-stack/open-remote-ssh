import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as http from 'http';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type * as vscodeTypes from 'vscode';
import { activate } from '../../src/extension';
import {
    configOverrides, env, errorPicks, executed, installed, progress, reported, ResolvedAuthority, RemoteAuthorityResolverError, resolvers, shownErrors,
} from '../mocks/vscode';
import { keygen, type Sshd, startSshd } from '../sshd';

// `spin+<workspace>` from the extension's activation to a request answered by the workspace's
// server, with Spinbox, the CLI and the workspace standing in: a Spinbox that names the CLI and
// answers for the person each failure it is handed, a spin that answers `code` and
// `ssh-session`, and carries `tunnel` to OpenSSH's sshd, set up as a workspace's (test/sshd.ts),
// whose every exec answers the server start as the workspace would. The ssh is this machine's,
// through a wrapper that records what it was run with and logs in as this user, the only one a
// test's sshd lets in. What the real CLI and workspace do is test/e2e's.

const COMMIT = '69047191fc427f2f92828279aae1d90d8eeda7ab';
const TOKEN = 'the-servers-token';
const SESSION = 'ORWU6TGORHKIKCHPMWRLHNZSR4';

let dir: string;
let home: string;
let fixture: string;
let sshd: Sshd;
let codeServer: http.Server;
const saved = { HOME: process.env.HOME, PATH: process.env.PATH };

function listen(server: net.Server): Promise<number> {
    return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve((server.address() as net.AddressInfo).port)));
}

// The spin CLI as the resolver runs it: what it was asked is logged in calls, what `code` and
// `ssh-session` answer is code.json and session.json.
const FAKE_SPIN = `#!/usr/bin/env node
const fs = require('fs'), net = require('net'), path = require('path');
const fixture = process.env.FAKE_SPIN_FIXTURE;
const [cmd, ...args] = process.argv.slice(2);
fs.appendFileSync(path.join(fixture, 'calls'), JSON.stringify([cmd, ...args]) + '\\n');
if (cmd === 'code' || cmd === 'ssh-session') {
    const a = JSON.parse(fs.readFileSync(path.join(fixture, cmd === 'code' ? 'code.json' : 'session.json'), 'utf8'));
    for (const line of a.before ?? []) { process.stdout.write(JSON.stringify(line) + '\\n'); }
    if (a.hang) { setInterval(() => undefined, 1000); return; }
    process.stdout.write(JSON.stringify(a.answer, null, 2) + '\\n');
    process.exit(a.exit);
} else if (cmd === 'tunnel' && args[0] === '${SESSION}') {
    const s = net.connect(Number(fs.readFileSync(path.join(fixture, 'port'), 'utf8')), '127.0.0.1');
    process.stdin.pipe(s);
    s.pipe(process.stdout);
    s.on('close', () => process.exit(0));
} else {
    process.stderr.write('no session ' + args[0] + '\\n');
    process.exit(1);
}
`;

// The ssh the resolver runs: this machine's, recording its arguments, as this user rather than
// root. The rotation keeps every argument as one word.
const sshWrapper = (real: string) => `#!/bin/sh
[ "$1" = -V ] || printf '%s\\036' "$*" >> "$FAKE_SPIN_FIXTURE/ssh-calls"
for a; do shift; case "$a" in root@*) set -- "$@" "$TEST_SSH_USER@\${a#root@}";; *) set -- "$@" "$a";; esac; done
exec ${real} "$@"
`;

// The workspace's every exec: the server start's answer, for the id the script names, and what it
// was asked kept in said.
const FORCE_COMMAND = (codePort: number) => `#!/bin/sh
printf '%s\\n' "$SSH_ORIGINAL_COMMAND" >> "${fixture}/said"
id=$(printf '%s\\n' "$SSH_ORIGINAL_COMMAND" | sed -n 's/.*echo "\\(spinbox-[0-9a-f]*\\): start".*/\\1/p' | head -n 1)
printf '%s: start\\nexitCode==0==\\nlisteningOn==%s==\\nconnectionToken==%s==\\n%s: end\\n' "$id" ${codePort} ${TOKEN} "$id"
`;

// Spinbox as the resolver finds it (src/spin/spinbox.ts): the CLI it names, the test's spin
// unless a test names another, and each failure it is handed kept in shown and answered from
// answers - as the person dismissing it, once there are none - after onShow, which a test sets
// to what the person did, such as sign in.
const spinbox = {
    cliPath: (): Promise<string> => Promise.resolve(path.join(fixture, 'spin')),
    shown: [] as unknown[],
    answers: [] as boolean[],
    onShow: undefined as (() => void) | undefined,
    activations: 0,
};
const namesTheTestSpin = spinbox.cliPath;

const spinboxApi = {
    apiVersion: 1,
    cliPath: () => spinbox.cliPath(),
    showCliError(envelope: unknown): Promise<boolean> {
        spinbox.shown.push(envelope);
        spinbox.onShow?.();
        return Promise.resolve(spinbox.answers.shift() ?? false);
    },
};

function installSpinbox(activated: () => Promise<unknown> = () => Promise.resolve(spinboxApi)) {
    installed.set('spin-stack.spinbox', {
        packageJSON: { version: '0.9.0' },
        activate: () => {
            spinbox.activations++;
            return activated();
        },
    });
}

/** How many times activating this extension activated Spinbox. */
let activatedByActivate: number;

const CARRIED = { workspace_id: 'w1', host: 'spin.unit-ws', folder_uri: 'vscode-remote://spin+unit-ws/root', server: 'carried' };

function answerCode(answer: unknown, exit = 0, before: unknown[] = [], hang = false) {
    fs.writeFileSync(path.join(fixture, 'code.json'), JSON.stringify({ answer, exit, before, hang }));
}

function answerSession(answer: unknown, exit = 0) {
    fs.writeFileSync(path.join(fixture, 'session.json'), JSON.stringify({ answer, exit }));
}

/** ssh-session's answer when it opened a session: the fixture's certificate, host key and identity. */
let opensSession: () => void;

function calls(): string[][] {
    return fs.readFileSync(path.join(fixture, 'calls'), 'utf8').trim().split('\n').map(l => JSON.parse(l) as string[]);
}

/** Each run of ssh, its arguments in a line - the server's start a script of several - ended by \x1e. */
function sshCalls(): string[] {
    return fs.readFileSync(path.join(fixture, 'ssh-calls'), 'utf8').split('\x1e').filter(Boolean);
}

beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spin-resolve-'));
    home = path.join(dir, 'home');
    fixture = path.join(dir, 'fixture');
    fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
    fs.mkdirSync(path.join(fixture, 'bin'), { recursive: true });
    const identity = path.join(home, '.ssh', 'id_ed25519');
    const user = os.userInfo().username;
    keygen('-t', 'ed25519', '-N', '', '-f', identity);
    keygen('-t', 'ed25519', '-N', '', '-f', path.join(fixture, 'ca'));
    keygen('-t', 'ed25519', '-N', '', '-f', path.join(fixture, 'host'));
    // For this user, whom the wrapper logs in as: a workspace's certificate names root.
    keygen('-s', path.join(fixture, 'ca'), '-I', 'spin-test', '-n', user, '-V', '+5m', `${identity}.pub`);
    fs.renameSync(`${identity}-cert.pub`, path.join(fixture, 'user-cert.pub'));
    opensSession = () => answerSession({
        workspace_id: 'w1', session: SESSION, identity,
        certificate: fs.readFileSync(path.join(fixture, 'user-cert.pub'), 'utf8').trim(),
        host_key: fs.readFileSync(path.join(fixture, 'host.pub'), 'utf8').trim().split(' ').slice(0, 2).join(' '),
    });

    codeServer = http.createServer((req, res) => {
        res.writeHead(req.url === `/version?tkn=${TOKEN}` ? 200 : 403).end(COMMIT);
    });
    const codePort = await listen(codeServer);
    fs.writeFileSync(path.join(fixture, 'workspace.sh'), FORCE_COMMAND(codePort), { mode: 0o755 });
    sshd = await startSshd(fixture, 'sshd', { forceCommand: path.join(fixture, 'workspace.sh') });
    fs.writeFileSync(path.join(fixture, 'port'), String(sshd.port));

    const real = execFileSync('sh', ['-c', 'command -v ssh'], { encoding: 'utf8' }).trim();
    fs.writeFileSync(path.join(fixture, 'bin', 'ssh'), sshWrapper(real), { mode: 0o755 });
    const spin = path.join(fixture, 'spin');
    fs.writeFileSync(spin, FAKE_SPIN, { mode: 0o755 });
    env.appCommit = COMMIT;
    installSpinbox();
    process.env.HOME = home;
    process.env.PATH = `${path.join(fixture, 'bin')}:${saved.PATH}`;
    process.env.FAKE_SPIN_FIXTURE = fixture;
    process.env.TEST_SSH_USER = user;
    // Each test asserts on its own resolve: the subscriptions are disposed in afterAll.
    activate(context);
    activatedByActivate = spinbox.activations;
}, 30_000);

const context = { subscriptions: [] as { dispose(): unknown }[] } as unknown as vscodeTypes.ExtensionContext;

afterEach(() => {
    for (const f of ['calls', 'ssh-calls']) {
        fs.rmSync(path.join(fixture, f), { force: true });
    }
    shownErrors.length = 0;
    errorPicks.length = 0;
    executed.length = 0;
    reported.length = 0;
    spinbox.cliPath = namesTheTestSpin;
    spinbox.shown.length = 0;
    spinbox.answers.length = 0;
    spinbox.onShow = undefined;
    installSpinbox();
    progress.cancelOnReport = false;
    env.isTelemetryEnabled = false;
    configOverrides.delete('spinbox.telemetry');
});

afterAll(async () => {
    for (const s of context.subscriptions) {
        s.dispose();
    }
    process.env.HOME = saved.HOME;
    process.env.PATH = saved.PATH;
    delete process.env.FAKE_SPIN_FIXTURE;
    delete process.env.TEST_SSH_USER;
    configOverrides.clear();
    installed.clear();
    sshd?.process.kill();
    codeServer?.close();
    fs.rmSync(dir, { recursive: true, force: true });
});

function resolver() {
    const r = resolvers.get('spin') as vscodeTypes.RemoteAuthorityResolver | undefined;
    expect(r, 'activate registers the spin authority').toBeDefined();
    return r!;
}

/** A resolve as VS Code asks for it: resolveAttempt counts the window's resolves, its first open the first. */
function resolve(authority: string, resolveAttempt = 1) {
    return resolver().resolve(authority, { resolveAttempt } as vscodeTypes.RemoteAuthorityResolverContext) as Promise<ResolvedAuthority>;
}

/** What VS Code was thrown by a resolve that failed. */
async function failure(authority: string, resolveAttempt = 1): Promise<RemoteAuthorityResolverError> {
    const failed = await resolve(authority, resolveAttempt).catch((e: unknown) => e);
    expect(failed).toBeInstanceOf(RemoteAuthorityResolverError);
    return failed as RemoteAuthorityResolverError;
}

function get(port: number, urlPath: string): Promise<{ status?: number; body: string }> {
    return new Promise((done, fail) => {
        http.get({ host: '127.0.0.1', port, path: urlPath }, res => {
            let body = '';
            res.on('data', (d: Buffer) => { body += d.toString(); }).on('end', () => done({ status: res.statusCode, body }));
        }).on('error', fail);
    });
}

describe('spin+<workspace>', () => {
    it('resolves to a local port that reaches the workspace\'s server, with its token', async () => {
        answerCode(CARRIED);
        opensSession();
        const resolved = await resolve('spin+unit-ws');

        expect(resolved.host).toBe('127.0.0.1');
        expect(resolved.connectionToken).toBe(TOKEN);
        expect(await get(resolved.port, `/version?tkn=${TOKEN}`)).toEqual({ status: 200, body: COMMIT });
        // The workspace was asked for this editor's server, the CLI opened the session, and the
        // tunnel carried it by its name: no credential on a command line, no file read.
        expect(calls()).toEqual([
            ['code', 'unit-ws', '--no-open', '--vscode-commit', COMMIT, '-o', 'json', '--vscode-version', '1.146.0', '--start'],
            ['ssh-session', 'unit-ws', '-o', 'json'],
            ['tunnel', SESSION],
        ]);
        const said = fs.readFileSync(path.join(fixture, 'said'), 'utf8');
        expect(said).toContain(`/run/spin-stack/vsc-${COMMIT.slice(0, 12)}/servers/${COMMIT}/server/bin/code-server`);
        // Every ssh - the login, the server's start, the request's way in - asked for ML-KEM alone
        // and held the workspace to the claim's key.
        const ran = sshCalls();
        expect(ran.length).toBeGreaterThanOrEqual(3);
        for (const run of ran) {
            expect(run).toContain('-o KexAlgorithms=mlkem768x25519-sha256');
            expect(run).toContain('-o StrictHostKeyChecking=yes');
        }
        expect(ran.some(r => /-W 127\.0\.0\.1:\d+ root@/.test(r)), 'the request went through ssh -W').toBe(true);
    }, 30_000);

    // A connection is one trace: what the CLI does for it - the workspace readied, the session
    // opened, the tunnel carried - is found in Admin → Traces under one id. Off as VS Code's
    // telemetry is, or Spinbox's own setting.
    for (const tc of [
        { name: 'with telemetry on', telemetry: true, spinbox: true, traced: true },
        { name: 'with VS Code\'s telemetry off', telemetry: false, spinbox: true, traced: false },
        { name: 'with Spinbox\'s telemetry off', telemetry: true, spinbox: false, traced: false },
    ]) {
        it(`traces the connection's CLI commands as one ${tc.name}`, async () => {
            env.isTelemetryEnabled = tc.telemetry;
            configOverrides.set('spinbox.telemetry', tc.spinbox);
            answerCode(CARRIED);
            opensSession();
            await resolve('spin+unit-ws');

            const asked = calls();
            expect(asked.map(c => c[0])).toEqual(['code', 'ssh-session', 'tunnel']);
            const parents = asked.map(c => {
                const i = c.indexOf('--traceparent');
                return i < 0 ? undefined : c[i + 1];
            });
            if (!tc.traced) {
                expect(parents, 'a command was traced with telemetry off').toEqual([undefined, undefined, undefined]);
                return;
            }
            expect(parents[0]).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
            expect(parents, 'the connection\'s commands are not one trace').toEqual([parents[0], parents[0], parents[0]]);
        }, 30_000);
    }

    // A first connection from this computer waits for the person's passkey to add its key
    // (spin#1253): the wait is said where they look, not left as a progress that does not move.
    it('says, while this computer\'s key waits for a passkey, what to do', async () => {
        answerCode(
            CARRIED,
            0,
            [{ confirming_key: { url: 'https://app.example/settings/keys?add=k', fingerprint: 'SHA256:x', name: 'laptop' } }],
        );
        opensSession();
        await resolve('spin+unit-ws');
        expect(reported).toEqual(['Confirm with your passkey, in the browser page spin opened, that laptop connects to your workspaces']);
    }, 30_000);

    // spin code waits ten minutes for a passkey; a person who will not give one ends the open
    // rather than wait them out.
    it('ends the open, and spin code with it, when the person cancels it while the key waits', async () => {
        answerCode(
            CARRIED,
            0,
            [{ confirming_key: { url: 'https://app.example/settings/keys?add=k', fingerprint: 'SHA256:x', name: 'laptop' } }],
            true,
        );
        progress.cancelOnReport = true;
        const failed = await resolve('spin+unit-ws').then(() => undefined, (e: unknown) => e);
        expect(failed).toBeInstanceOf(RemoteAuthorityResolverError);
        // Told temporary, VS Code would run spin code, and its passkey wait, again at once.
        expect((failed as RemoteAuthorityResolverError).temporary, 'a cancel VS Code tries again').toBe(false);
        expect(calls().map(c => c[0]), 'the open went on past its cancel').toEqual(['code']);
    }, 30_000);

    it('refuses a workspace that answers with another host key than the session\'s', async () => {
        answerCode(CARRIED);
        opensSession();
        const answer = JSON.parse(fs.readFileSync(path.join(fixture, 'session.json'), 'utf8')) as { answer: Record<string, string> };
        answerSession({ ...answer.answer, host_key: fs.readFileSync(path.join(fixture, 'ca.pub'), 'utf8').trim().split(' ').slice(0, 2).join(' ') });

        await expect(resolve('spin+unit-ws')).rejects.toBeInstanceOf(RemoteAuthorityResolverError);
        expect(calls().map(c => c[0])).toEqual(['code', 'ssh-session', 'tunnel']);
    }, 30_000);

    // Spinbox's route() activates this extension to learn whether it opens workspaces: activating
    // Spinbox in turn would have each wait on the other.
    it('activates Spinbox to open a workspace, never when it is activated', () => {
        expect(activatedByActivate).toBe(0);
    });

    const keyNotEnrolled = {
        error: {
            code: 'key_not_enrolled', message: 'this machine\'s key is not enrolled', action: 'add_key',
            url: 'https://app.example/settings/keys', next: [{ says: 'Add this machine\'s key with your passkey' }],
        },
    };
    const notSignedIn = { error: { code: 'not_signed_in', message: 'not logged in: run \'spin login\'', action: 'login' } };
    const cliOutdated = { error: { code: 'cli_outdated', message: 'this spin is 1.0.0 and the installation runs 1.1.0', action: 'update', release: '1.1.0' } };

    // Spinbox shows what the CLI reported the way it shows its own, from the envelope as the CLI
    // wrote it: the resolver shows none of it.
    it.each([
        ['spin code', 'code', ['code']],
        ['spin ssh-session', 'session', ['code', 'ssh-session']],
    ])('hands Spinbox a failure of %s as the CLI wrote it, and ends the open when the person dismisses it', async (_name, refuses, ran) => {
        answerCode(refuses === 'code' ? keyNotEnrolled : CARRIED, refuses === 'code' ? 1 : 0);
        answerSession(keyNotEnrolled, 1);
        const failed = await failure('spin+unit-ws');

        expect(failed.temporary).toBe(false);
        expect(spinbox.shown).toEqual([keyNotEnrolled]);
        expect(shownErrors, 'the resolver showed a failure Spinbox shows').toEqual([]);
        expect(calls().map(c => c[0])).toEqual(ran);
    }, 30_000);

    // Spinbox did what the failure asked - signed the person in, updated its CLI, added the key -
    // and answers that the open is worth running again: it runs, in the same resolve.
    it('opens again, and connects, when Spinbox answers that the person did what it asked', async () => {
        answerCode(notSignedIn, 1);
        spinbox.answers.push(true);
        spinbox.onShow = () => {
            answerCode(CARRIED);
            opensSession();
        };
        const resolved = await resolve('spin+unit-ws');

        expect(await get(resolved.port, `/version?tkn=${TOKEN}`)).toEqual({ status: 200, body: COMMIT });
        expect(spinbox.shown).toEqual([notSignedIn]);
        expect(calls().map(c => c[0])).toEqual(['code', 'code', 'ssh-session', 'tunnel']);
        expect(shownErrors).toEqual([]);
    }, 30_000);

    it('hands Spinbox each failure of an open it ran again, until the person dismisses one', async () => {
        answerCode(cliOutdated, 1);
        spinbox.answers.push(true, false);
        const failed = await failure('spin+unit-ws');

        expect(failed.temporary).toBe(false);
        expect(spinbox.shown).toEqual([cliOutdated, cliOutdated]);
        expect(calls().map(c => c[0])).toEqual(['code', 'code']);
    }, 30_000);

    // The installation moved to a release this spin is behind while the window was open: Spinbox
    // updates the CLI it runs, which is the one the resolver runs, and the reconnect goes through.
    it('hands Spinbox a failure that is not temporary on a reconnect too, and reconnects', async () => {
        answerCode(cliOutdated, 1);
        spinbox.answers.push(true);
        spinbox.onShow = () => {
            answerCode(CARRIED);
            opensSession();
        };
        const resolved = await resolve('spin+unit-ws', 7);

        expect(resolved.connectionToken).toBe(TOKEN);
        expect(spinbox.shown).toEqual([cliOutdated]);
    }, 30_000);

    // VS Code tries a resolve it is told is temporary again by itself: on the window's first open
    // five times at once, which no shortage of room outlasts, so there the person is asked and
    // Spinbox's Retry is the wait; on a reconnect waiting longer each time, while it says it is
    // reconnecting, so there it is left to.
    it.each(['no_capacity', 'unreachable', 'unavailable', 'timed_out'])('hands Spinbox %s on the first open, and leaves it to VS Code on a reconnect', async code => {
        const temporary = { error: { code, message: `the CLI's words for ${code}`, action: 'retry' } };
        answerCode(temporary, 1);
        const first = await failure('spin+unit-ws');
        expect(first.temporary, 'VS Code was told to try again a failure the person dismissed').toBe(false);
        expect(spinbox.shown).toEqual([temporary]);

        const reconnect = await failure('spin+unit-ws', 2);
        expect(reconnect.temporary).toBe(true);
        expect(spinbox.shown, 'a reconnect VS Code tries again asked the person').toEqual([temporary]);
        expect(shownErrors).toEqual([]);
    }, 30_000);

    it('hands Spinbox a CLI answer it does not understand, as the internal failure it is', async () => {
        answerCode({ answered: 'something else' }, 2);
        const failed = await failure('spin+unit-ws');

        expect(failed.temporary).toBe(false);
        expect(spinbox.shown).toEqual([{ error: { code: 'internal', action: 'details', message: 'spin code: it exited 2 and wrote no answer' } }]);
    }, 30_000);

    // Opening a workspace is Spinbox's CLI, and its words for what fails: without it, nothing is
    // run and VS Code is told not to try again.
    it('refuses, saying to install it, when Spinbox is not installed', async () => {
        installed.delete('spin-stack.spinbox');
        const failed = await failure('spin+unit-ws');

        expect(failed.temporary).toBe(false);
        expect(shownErrors).toEqual([[
            'Spinbox could not open unit-ws: the Spinbox extension (spin-stack.spinbox), whose spin CLI opens workspaces, is not '
            + 'installed. Install it with \'spin vscode install\' and open the workspace again.',
            { modal: true },
        ]]);
        expect(fs.existsSync(path.join(fixture, 'calls'))).toBe(false);
    });

    it.each([
        ['exports nothing', () => Promise.resolve(undefined), 'is at 0.9.0, a release this Spinbox Remote does not work with'],
        ['exports another contract', () => Promise.resolve({ ...spinboxApi, apiVersion: 2 }), 'is at 0.9.0, a release this Spinbox Remote does not work with'],
        ['does not activate', () => Promise.reject(new Error('its CLI is for another platform')), 'did not start (its CLI is for another platform)'],
    ])('refuses, saying to update it, when Spinbox %s', async (_name, activated, why) => {
        installSpinbox(activated);
        const failed = await failure('spin+unit-ws');

        expect(failed.temporary).toBe(false);
        expect(shownErrors).toEqual([[
            `Spinbox could not open unit-ws: the Spinbox extension (spin-stack.spinbox) ${why}. `
            + 'Update Spinbox and Spinbox Remote with \'spin vscode install\' and open the workspace again.',
            { modal: true },
        ]]);
        expect(fs.existsSync(path.join(fixture, 'calls'))).toBe(false);
    });

    // No try again runs a CLI that is not there, and the setting that names the CLI Spinbox runs
    // is the way out, a button away.
    it.each([
        ['is not there', () => path.join(dir, 'gone', 'spin'), 'does not exist'],
        ['cannot be executed', () => {
            const p = path.join(dir, 'spin-not-executable');
            fs.writeFileSync(p, FAKE_SPIN, { mode: 0o644 });
            return p;
        }, 'is not executable'],
    ])('refuses a CLI that %s, with the setting that names it', async (_name, made, why) => {
        const binary = made();
        spinbox.cliPath = () => Promise.resolve(binary);
        errorPicks.push('Open Settings');
        const failed = await failure('spin+unit-ws');

        expect(failed.temporary, 'VS Code was told to try again a CLI that cannot run').toBe(false);
        expect(shownErrors).toEqual([[
            `Spinbox could not open unit-ws: the spin CLI Spinbox runs, ${binary}, ${why}. `
            + 'Set spinbox.cliPath to a spin CLI, or clear it to run the one Spinbox carries.',
            { modal: true },
            'Open Settings',
        ]]);
        await vi.waitFor(() => expect(executed).toEqual([['workbench.action.openSettings', 'spinbox.cliPath']]));
        expect(spinbox.shown).toEqual([]);
    }, 30_000);

    it('refuses, with the setting that names one, when Spinbox has no CLI to run', async () => {
        spinbox.cliPath = () => Promise.reject(new Error('Spinbox carries no spin CLI for linux-riscv64: set spinbox.cliPath to one.'));
        errorPicks.push('Open Settings');
        const failed = await failure('spin+unit-ws');

        expect(failed.temporary).toBe(false);
        expect(shownErrors).toEqual([[
            'Spinbox could not open unit-ws: Spinbox carries no spin CLI for linux-riscv64: set spinbox.cliPath to one.',
            { modal: true },
            'Open Settings',
        ]]);
        await vi.waitFor(() => expect(executed).toEqual([['workbench.action.openSettings', 'spinbox.cliPath']]));
        expect(fs.existsSync(path.join(fixture, 'calls'))).toBe(false);
    });

    it('refuses an ssh older than OpenSSH 9.9 before running anything, and says why', async () => {
        const old = path.join(dir, 'old');
        fs.mkdirSync(old, { recursive: true });
        fs.writeFileSync(path.join(old, 'ssh'), '#!/bin/sh\necho \'OpenSSH_9.6p1 Ubuntu-3ubuntu13.20, OpenSSL 3.0.13 30 Jan 2024\' >&2\n', { mode: 0o755 });
        const path_ = process.env.PATH;
        process.env.PATH = `${old}:${saved.PATH}`;
        try {
            expect((await failure('spin+unit-ws')).temporary).toBe(false);
        } finally {
            process.env.PATH = path_;
        }
        expect(shownErrors).toEqual([[
            'Spinbox could not open unit-ws: ssh is OpenSSH 9.6 (OpenSSH_9.6p1 Ubuntu-3ubuntu13.20); a workspace needs OpenSSH 9.9 or newer. '
            + 'Its sshd accepts only the post-quantum key exchange mlkem768x25519-sha256, which OpenSSH added in 9.9, and refuses older '
            + 'clients. Update OpenSSH (on macOS, \'brew install openssh\') and open the workspace again.',
            { modal: true },
        ]]);
        expect(fs.existsSync(path.join(fixture, 'calls')), 'the CLI was asked for a workspace this ssh cannot reach').toBe(false);
    }, 30_000);

    it('refuses an authority that is not a workspace before running anything', async () => {
        await expect(resolve('spin+../etc')).rejects.toThrow(/not a Spinbox workspace/);
        expect(fs.existsSync(path.join(fixture, 'calls'))).toBe(false);
    });
});
