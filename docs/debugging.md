# Local Debugging

ForgeRelay development uses a dedicated loopback server on port `7677`. The
normal product default remains `7676`; `7677` is reserved for this repository's
local debug and acceptance workflow so development does not collide with a
normally installed ForgeRelay instance.

## Start the debug server

```bash
npm run dev
```

`npm run debug:serve` is an explicit alias for the same command.

The interactive debug launcher uses one dedicated persisted configuration at:

```text
~/.forgerelay/debug/config.json
~/.forgerelay/debug/auth.json
```

That configuration is independent from the normal `~/.forgerelay` production
configuration. Keep the debug public URL, allowed Hosts, roots, runtime state,
and Owner password there instead of relying on launcher-generated overrides. The
launcher binds according to that config; the standard local debug setup uses:

```text
http://127.0.0.1:7677
```

Useful endpoints are:

```text
http://127.0.0.1:7677/healthz
http://127.0.0.1:7677/.well-known/oauth-protected-resource/mcp
http://127.0.0.1:7677/.well-known/oauth-authorization-server
http://127.0.0.1:7677/mcp
```

The debug server watches `src/` and restarts after source changes. Its Owner
password comes from `~/.forgerelay/debug/auth.json`, so stopping and restarting
7677 does not change Host credentials. If the debug endpoint should share the
production Owner password, copy that value once into the debug `auth.json`; the
launcher does not synchronize or rotate credentials implicitly.

To relocate the entire interactive debug config explicitly, use:

```bash
FORGERELAY_DEBUG_CONFIG_DIR=/path/to/debug-config npm run dev
```

The selected debug config is authoritative for its own `host` and `port`; the
launcher reports endpoints derived from that file instead of assuming `7677`.
This makes parallel isolated instances straightforward: give each instance its
own config, state, and worktree directories and configure different ports (for
example `7677` for a Gateway and `7678` for an Execution ForgeRelay), then launch
each with its own `FORGERELAY_DEBUG_CONFIG_DIR`.

## Run a local MCP Apps Host

Use MCP Inspector as the fast local Host for MCP App/resource iteration:

```bash
./scripts/debug/host/run.sh
```

This launcher starts two owned processes and stops both when it exits:

1. ForgeRelay on `127.0.0.1:7677`, using the persisted interactive debug Owner password while forcing the advertised public base URL back to loopback and enabling `widgets=full`;
2. MCP Inspector Web plus its MCP Apps sandbox, pinned by default to `@modelcontextprotocol/inspector@2.3.0`.

The launcher prints and, when supported, opens an Inspector deep link gated by the
per-run Inspector token. That deep link targets the local ForgeRelay `/mcp`
endpoint directly, so the browser can complete ForgeRelay OAuth and then inspect
App tools/resources without a public tunnel or ChatGPT refresh cycle. Inspector
tokens are redacted from `logs/debug-host-inspector.log`; the ForgeRelay side is
written to `logs/debug-host-server.log`.

The canonical ports are:

```text
ForgeRelay MCP        7677
Inspector Web         6274
Inspector App sandbox 6275
```

The launcher never kills or silently reuses an existing listener on those ports.
A temporary ForgeRelay collision can be avoided for an isolated local check with
`FORGERELAY_DEBUG_HOST_PORT=<port>`; the repository's canonical debug port remains
`7677`. Inspector ports can similarly be overridden with
`MCP_INSPECTOR_CLIENT_PORT` and `MCP_INSPECTOR_SANDBOX_PORT`.

MCP Inspector v2 requires Node `>=22.19`. On this development setup its Web client
can crash in the current Node 26 runtime through a native dependency, while Node
24 is stable. When the current Node major is 25 or newer, the launcher therefore
uses the newest installed NVM Node 24 runtime for Inspector when one is available;
ForgeRelay itself remains on the project's current Node runtime. Override this
selection explicitly with `MCP_INSPECTOR_NODE_DIR=/path/to/node/bin` when needed.

This local Host is the normal fast feedback path for MCP schema, OAuth, resources,
App rendering, and App-to-server tool calls. It does not replace final ChatGPT Web
acceptance for ChatGPT-specific iframe lifetime, caching, or Host notification
behavior.

## Run the end-to-end acceptance

The source instance serves MCP App widgets from `dist/ui/`, so build them first in a
fresh checkout or worktree; otherwise the template read fails with `ENOENT` on
`dist/ui/.vite/manifest.json`.

```bash
npm run build:app
npm run debug:accept
npm run debug:accept:modern
npm run debug:accept:relay
```

`debug:accept` starts its own fully isolated legacy/sessionful ForgeRelay fixture on
`127.0.0.1:7677`. `debug:accept:modern` exercises the MCP 2026-07-28 stateless Host
path on isolated `7678`, and `debug:accept:relay` exercises an isolated
7677 Gateway → 7678 Execution topology. Each runner owns its temporary config/state,
generates its own authentication material, and shuts down what it started.
It refuses to start when port `7677` is already occupied so it cannot
accidentally validate an older debug process.

The acceptance checks:

1. `/healthz`;
2. OAuth protected-resource and authorization-server discovery;
3. unauthenticated `/mcp` rejection;
4. dynamic OAuth client registration, PKCE Owner-password approval, and access-token exchange;
5. MCP `initialize`, including package/server version consistency and the shell mutation safety contract;
6. `tools/list` for the exact canonical 15-tool regular surface, including unified `close_workspace`, the single `capability` Gateway, canonical `bash` `action="run"` / `action="process"` plus `processId`, absence of retired dedicated aliases/search tools, the non-blanket shell mutation policy, workspace resume/stale-workspace schema, and MCP App tool metadata;
7. the full MCP App template chain: `resources/list`, `resources/templates/list`, current content-hashed `resources/read`, legacy/historical template compatibility reads, `text/html;profile=mcp-app`, the unique app domain plus CSP resource domains, and a non-empty inlined module script in the template;
8. a real Git checkout workspace with Capability catalog/describe/read/run, `review.changes`, `write`, `read`, `rename`, `delete`, foreground `bash`, `bash` long-process `run` → `processId` → `process`, and a deliberate failed `edit`; on Linux the catalog/describe path also verifies `artifact.download` native-file transport metadata;
9. OS temp-directory `write` → `read` → `edit` → `rename` → `delete` over the same real MCP transport session, plus rejection of an arbitrary path outside the workspace/temp roots;
10. a temporary Git repository with managed worktree creation, file modification, and `close_workspace` worktree finalization;
11. 本地 bare remote 上的 release-tag-push Hook：成功 Hook 必须先运行再允许 `v0.2.0` push，失败 Hook 必须在 remote mutation 前阻断 `v0.2.1`；
12. deterministic local subagent error path，不联系任何模型 provider；
13. debug hook recorder 覆盖全部九个 Hooks v1 lifecycle events。

`curl` must be available on `PATH` for this acceptance command. Node and Git are
already normal ForgeRelay development prerequisites.

## Debug ChatGPT template loading

The normal debug runtime keeps widgets off so source-only server iteration does
not accidentally serve stale UI assets. To debug the MCP App path, build first
and enable widgets explicitly:

```bash
npm run build
FORGERELAY_DEBUG_WIDGETS=full \
FORGERELAY_LOG_LEVEL=debug \
FORGERELAY_LOG_REQUESTS=1 \
FORGERELAY_LOG_ASSETS=1 \
npm run dev
```

At `debug` level, MCP requests include the JSON-RPC method and a safe target for
`resources/read` and `tools/call`, while transport session IDs remain out of
normal `info` tool logs. Successful template callbacks also emit `app template`
entries identifying `current`, `legacy`, or `historical` compatibility reads. A
successful ChatGPT template load should produce a sequence containing
`resources/list`, `resources/read ui://...`, an `app template ... -> ok` entry,
and then an HTTP `GET /mcp-app-assets/...` request. If `resources/read` never
arrives, inspect the client/developer-mode connection. If it arrives and fails,
inspect the MCP resource registration/build artifacts. If it succeeds but the
asset request fails, inspect the public base URL, CSP, asset route, and browser
console.

## Debug configuration

The checked-in acceptance-fixture configuration is:

```text
scripts/debug/config.json
```

It deliberately contains no Owner password. `debug:accept` generates an isolated
credential and passes it through the environment. Interactive `debug:serve` does
not use this fixture config; it uses `~/.forgerelay/debug` instead.

The acceptance fixture enables all Hooks v1 events with the local recorder at:

```text
scripts/debug/hook-recorder.mjs
```

The recorder keeps only useful lifecycle metadata such as event, workspace,
tool, paths, branch, status, and subagent identity. It does not copy arbitrary
hook payloads, shell commands, prompts, OAuth credentials, or native-file
credentials into the debug log.

## Generated state

All debug-only runtime state is written below:

```text
.forgerelay-debug/
```

That directory is gitignored. Typical contents include:

```text
.forgerelay-debug/state/
.forgerelay-debug/worktrees/
.forgerelay-debug/hooks.jsonl
.forgerelay-debug/acceptance/
```

Acceptance runner 每次都会重建自己的 `acceptance/` 子目录。除了临时 checkout/worktree，它还会建立一个本地 bare Git remote，用来验证 release tag Hook 的真实 `git push` 顺序；不会访问或修改 ForgeRelay 的远程仓库，也不会编辑 tracked project files。

## Scripts

The debug workflow is intentionally explicit rather than hidden in ad-hoc shell
commands:

- `scripts/debug/config.json` — isolated acceptance-fixture configuration and hook setup;
- `scripts/debug/runtime.mjs` — shared paths plus persisted interactive-debug and isolated acceptance environments;
- `scripts/debug/serve.mjs` — watched 7677 launcher that uses `~/.forgerelay/debug`;
- `scripts/debug/accept.mjs` — real HTTP/OAuth/MCP acceptance runner;
- `scripts/debug/hook-recorder.mjs` — sanitized JSONL lifecycle recorder.

When a bug only appears through the real HTTP transport, add the reproduction to
`debug:accept` (or a focused test derived from it) rather than relying on a
one-off local command that cannot be repeated later.
