# CLAUDE.md — open-remote-ssh (Spinbox Remote)

## What this is

`spin-stack/open-remote-ssh`, the extension `spin-stack.spinbox-remote` shown as Spinbox Remote:
the VS Code extension that resolves the
`spin+<workspace>` remote authority, which the Spinbox extension (spin-stack/vscode-spinbox)
opens workspaces through (spin-stack/vscode-spinbox#24). It began as a fork of
developerz-ai/open-remote-ssh-tmux, itself a fork of jeanp413/open-remote-ssh, and keeps only
what opening a Spinbox workspace uses: no `ssh-remote` resolver, ~/.ssh/config, password
prompts, server download, tmux terminals or clipboard bridge. The editor it targets is
Microsoft's VS Code, its current stable release (`engines.vscode`) and no older one: the server a
Spinbox installation publishes is Microsoft's. The Marketplace refuses an extension using a
proposed API, so a release is a signed VSIX on the GitHub release
(`.github/workflows/publish.yml`), which `spin vscode install` installs.

A feature lands here when the Spinbox path calls it, with a test that reaches it through that
path.

## Architecture

| File | Responsibility |
|------|----------------|
| `src/extension.ts` | Activation: the resolver registered for `spin`, the show-log command. |
| `src/logger.ts` | The output channel. |
| `src/spin/authority.ts` | `spin+<workspace>` parsed. |
| `src/spin/resolver.ts` | The VS Code resolver: this editor's commit, progress, the local port; a failure the CLI reported handed to Spinbox, which answers whether to open again, and a refusal of its own shown with its action. |
| `src/spin/spinbox.ts` | The Spinbox extension's exports, the contract between the two: the CLI it runs, and the failures of that CLI it shows. |
| `src/spin/open.ts` | The flow, with no VS Code in it so `test/e2e` drives it: the OpenSSH checked, `spin code`, `spin ssh-session`, ssh over `spin tunnel`, the server started. |
| `src/spin/cli.ts` | The spin CLI, the only client of an installation; one that cannot run refused, with the setting that names it. |
| `src/spin/contract.ts` | The CLI's JSON answers. |
| `src/spin/openssh.ts` | The ssh on the PATH held to OpenSSH 9.9 or newer: the one key exchange a workspace accepts, `mlkem768x25519-sha256`. |
| `src/spin/keys.ts` | The host key pinned to the launch claim's, as ssh-session answers it. |
| `src/spin/connection.ts` | The system `ssh`: a ControlMaster over `spin tunnel`, exec through it, and the loopback port to the server (`ssh -W`). |
| `src/spin/serverStart.ts` | The server from the extension disk, never downloaded, and its answer read. |
| `src/spin/refusal.ts` | What stops an open: the resolver's own refusals, with their action, and the CLI's failures, which Spinbox shows. |
| `src/typings/` | VS Code's proposed `resolvers` API, as Microsoft wrote it. |

## Conventions

- **Language:** TypeScript, `strict`. No `any`, no unused locals/params, explicit `override`.
  `tsconfig.json` typechecks `src/` and `test/` together; esbuild bundles (`esbuild.mjs`).
- **Indentation:** 4-space (`.editorconfig`). YAML 2-space, JSON tabs. LF, final newline.
- **Lint:** Biome (`biome.jsonc`), warnings fail; the formatter is off.
- **Comments:** say *why*. Don't narrate the obvious, and don't narrate what code replaced.
- **Tooling:** the stack's: Node 22, pnpm through Socket Firewall, go-tools' `task`
  (`Taskfile.yml`; `go install github.com/spin-stack/go-tools/cmd/task@latest` once, the
  `spin-stack/go-tools` action in a workflow), every CI step one task. `CONTRIBUTING.md` has the commands.

## Build & verify

```bash
task install     # pnpm through sfw
task lint        # biome
task typecheck   # tsc --noEmit
task test        # vitest
task package     # spinbox-remote.vsix
task ci          # what CI's Gate runs
task test:e2e SPIN=<spin checkout> VSCODE_COMMIT=<commit>   # against spin's e2e stack
```

Write the failing unit test first, then the code; prove a new test can fail by planting the bug.
`test/spin/resolve.test.ts` opens `spin+<workspace>` from activation to the server's answer;
a change to the flow runs `test:e2e` against a real stack too.

## Git / PR discipline

Branch off `main` (in a worktree under `.wt/`); never push to main. One pull request per
feature, merged by rebase once CI's Gate is green.

## Guardrails

The extension runs commands in a workspace and holds a connection authenticated by the person's
key: no logging of secrets (the server's token included), no weakening of the pinned host key,
no unquoted value in a command sent to the workspace.
