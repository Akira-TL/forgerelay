# Setup Guide

This guide is for users who want ChatGPT or another MCP host to work in local
projects through ForgeRelay.

## Requirements

- Node `>=22.19 <27`
- npm
- Git
- a supported Command Shell Runtime: Bash/zsh/POSIX sh on Unix-like systems, or PowerShell 7 / Windows PowerShell 5.1 / `cmd.exe` on Windows
- a public HTTPS URL when the MCP host cannot connect directly to localhost

ForgeRelay does not create the public tunnel for you. Use Cloudflare Tunnel,
ngrok, Pinggy, Tailscale Funnel, or your own HTTPS reverse proxy.

## Install and configure

Run:

```bash
npx @akira-tl/forgerelay init
```

Basic setup asks only for the allowed project roots and how clients reach this ForgeRelay instance (local, SSH relay, direct LAN, or HTTPS proxy/tunnel). It asks connection-specific details only when that mode requires them.

Use `npx @akira-tl/forgerelay init --advanced` for the small set of common advanced choices: port, Command Shell Runtime, Runtime Shell Instructions opt-in, ForgeRelay-managed Language Servers, and whether Agents may install managed Language Servers on demand. Runtime Shell Instructions are disabled unless explicitly enabled.

`init --force` updates setup-owned fields only. It does not migrate legacy configuration or erase unrelated advanced settings.

The optional package `@anthropic-ai/claude-agent-sdk` is not installed with ForgeRelay. Install it only if you enable Claude External Provider Sessions and need to read Claude session records or list and bind Claude sessions that no process holds; see [External Provider Sessions](configuration.md#external-provider-sessions).

### Project roots

Choose only the folders the connected MCP host should be able to open.

Examples:

```text
~/personal,~/work
```

```text
/Users/alice/dev,/Users/alice/work
```

```text
C:\Users\alice\dev,C:\Users\alice\work
```

### Local port

The default is `7676`.

```text
http://127.0.0.1:7676/mcp
```

### Public base URL

Point your tunnel or reverse proxy at:

```text
http://127.0.0.1:7676
```

Enter one or more public base URLs. Each URL may include its own route prefix;
the first URL is canonical:

```text
https://your-tunnel-host.example.com/forgerelay/main
```

For multiple public entries, separate them with commas during setup:

```text
https://forge.example.com/forgerelay/main, https://forge-alt.example.com/relay
```

Configure the MCP client with the canonical base URL plus `/mcp`:

```text
https://your-tunnel-host.example.com/forgerelay/main/mcp
```

## Start the server

```bash
npx @akira-tl/forgerelay serve
```

For a one-run public deployment override:

```bash
FORGERELAY_PUBLIC_BASE_URL="https://new-tunnel.example.com/forgerelay/main" \
npx @akira-tl/forgerelay serve
```

For multiple one-run URLs, use a comma-separated list:

```bash
FORGERELAY_PUBLIC_BASE_URL="https://forge.example.com/forgerelay/main,https://forge-alt.example.com/relay" \
npx @akira-tl/forgerelay serve
```

For a stable public deployment:

```bash
npx @akira-tl/forgerelay config set publicBaseUrl https://forge.example.com/forgerelay/main,https://forge-alt.example.com/relay
npx @akira-tl/forgerelay serve
```

### Startup output

After the server is listening, `serve` prints one report to stdout:

- the first line is `ForgeRelay <version>`;
- the second line is the ready line
  `forgerelay listening on http://<host>:<port><base-path>/mcp`. Its format is
  stable; scripts that wait for readiness (for example
  `scripts/ci/config-v2-product-acceptance.mjs`) match this line, and it never
  carries colour codes;
- grouped sections follow: **Addresses** (local MCP URL, client-facing MCP URLs,
  health check), **Access control** (allowed roots, allowed hosts,
  authentication, runtime privilege), **Runtime** (command shell, logging, state
  directory, runtime diagnostics file), and **Features** (subagent providers
  with the reason each unavailable provider is unavailable, External Provider
  Session access levels, and the optional Claude Agent SDK status when Claude
  external sessions are enabled);
- a final **Notices** section lists warnings and upgrade notes, for example the
  `FORGERELAY_ALLOWED_HOSTS=*` warning or a command-shell compatibility warning.

Labels are aligned, and lists with several entries (allowed roots, client-facing
URLs, unavailable providers) continue on indented lines. Colours and symbols are
used only when stdout is a terminal; `NO_COLOR` (any non-empty value) turns the
colours off. When stdout is a file, pipe, or service log, the output is plain
text with `warning:` and `notice:` prefixes so it stays stable for `grep`. The
report never contains the Owner password, OAuth tokens, or other credentials.

If the port cannot be bound, `serve` prints
`forgerelay could not listen on <host>:<port>: <reason>` to stderr, exits with
status 1, and prints no ready line.

### Upgrade notes

Each instance records which ForgeRelay version last ran in
`<stateDir>/run-version.json` (mode `0600`):

```json
{
  "schema": 1,
  "lastRunVersion": "1.4.0-beta.1",
  "highestRunVersion": "1.4.0-beta.1",
  "updatedAt": "2026-12-18T08:00:00.000Z"
}
```

`serve` rewrites the file only after the server is listening, so a failed start
keeps the previous record and the notes appear again on the next start.
`highestRunVersion` keeps the newest version that has used the state directory.
Because the file lives in the instance's state directory, instances with
separate state directories are tracked separately, and nothing is written into
user projects.

On each start ForgeRelay compares the current version with that record:

- **First install** (no record and no state database yet) and **same version**:
  no upgrade notes.
- **Upgrade**: the notes registered in `src/cli/serve/upgrade-notes.ts` whose
  introducing version `v` satisfies `highestRunVersion < v <= current` are
  listed under "Upgraded from X to Y".
- **State from a version without a record** (a state database exists but no
  record): every note up to the current version is listed once, because the
  previous version is unknown.
- **Downgrade** (`highestRunVersion` is newer than the current version): a
  warning explains that state written by newer versions may not be readable.
  The warning repeats on every start until the instance runs that version or a
  newer one again.

When a start applies local state database migrations to an existing database,
the notices state the exact migration numbers reported by the migration runner,
for example `Applied local state database migrations 20-23 during this start.`

Configuration-dependent notices appear on every start, not only after an
upgrade. When `subagents` is enabled and `externalProviderSessions.claude` is
`read` or `write`, but `@anthropic-ai/claude-agent-sdk` cannot be resolved,
`serve` warns which Claude operations are unavailable and how to install the
package. The check uses the same loader as the Claude adapter.

`forgerelay init` shows the same applicable upgrade notes and the Claude SDK
warning for the configuration it writes (or finds, when it is already
configured), plus the migrations the next `serve` will apply. `init` only reads
the record; it never updates it.

To add a note for a new version, append an entry with `introducedIn` and `text`
to `UPGRADE_NOTES` in `src/cli/serve/upgrade-notes.ts`. Do not add migration
notes there; migrations are reported from the runner.

## Approve the client

When ChatGPT, Claude, or another MCP client connects, ForgeRelay displays an
Owner-password approval page. Enter the Owner password printed during setup.

New installations use:

```text
~/.forgerelay/config.json
~/.forgerelay/auth.json
```

Keep `auth.json` private.

## Check the setup

```bash
npx @akira-tl/forgerelay doctor
npx @akira-tl/forgerelay config check
npx @akira-tl/forgerelay config sources
npx @akira-tl/forgerelay config explain <logical-path>
```

`doctor` reports the runtime and deployment summary. Config v2's `check`, `sources`, and `explain` commands validate the selected scope and show provenance without executing Hooks, starting Language Servers/stdio MCP servers, or exposing resolved sensitive values.

ForgeRelay never rewrites old configuration during startup. Preview an explicit migration with `forgerelay config migrate --dry-run --global` or `--project <path>` before applying it. ForgeRelay-owned legacy sources remain compatible in v1.2.x and are removed in v1.4.0.

## Running from a local checkout

For ForgeRelay development itself:

```bash
npm install --include=dev
npm run dev
```
