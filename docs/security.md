# Security Model

ForgeRelay exposes local coding capabilities over MCP. Treat a connected client
as a trusted coding operator with access to the capabilities you expose.

## Allowed workspace roots

ForgeRelay only opens workspaces under configured roots. Keep the root list as
narrow as practical.

Example:

```text
~/personal,~/work
```

Do not use your entire home directory unless that is intentionally the access
boundary you want.

Opening a workspace still requires the path to be inside the configured allowed
roots. File and search tools additionally accept paths inside the operating
system temporary directory (for example `/tmp` on Linux) without treating that
directory as an allowed workspace root. Workspace paths remain confined to the
opened workspace, and shell working directories are not expanded by this temp
access.

Filesystem-oriented tools canonicalize existing path segments before access so
symlinks inside either the workspace or OS temp directory cannot escape to
arbitrary filesystem locations.

`read` has one narrow additional path class for explicitly advertised documents.
`open_workspace` may advertise a Skill entry file or a ForgeRelay capability
Guide outside the normal workspace/temp roots. Only that advertised entry file is
readable initially; after it is read, files inside that advertised document's
own directory may be read as supporting material. This does not expand write,
edit, rename, delete, shell working-directory, or workspace-open roots.

Capability Guides are ForgeRelay-owned, versioned package documentation. Their
paths are surfaced by the running server rather than guessed by the Agent. This
keeps progressive disclosure from becoming a general arbitrary-file read escape.

Allowed roots are filesystem/Workspace authority, not a Project Trust approval.
They determine which projects ForgeRelay may open; they do not by themselves mean
that executable project configuration has passed a separate trust prompt.

v1.2.0 routes executable Project Hooks, stdio External MCP entries, Project
Language Servers, and Project Subagent Profiles through one Project execution
trust seam. The initial policy is deliberately **compatibility-allow**: v1.2.0
does not ship a full interactive Project Trust approval UI. Later v1.2.x work can
strengthen approval/enforcement at this seam without giving each execution
subsystem a different trust model.

## Owner-password OAuth

New installations store local configuration in:

```text
~/.forgerelay/config.json
~/.forgerelay/auth.json
```

`auth.json` contains the Owner password and should remain private. When a client
connects, ForgeRelay presents an approval page where that password authorizes
the connection.

For environment-only deployments:

```bash
FORGERELAY_OAUTH_OWNER_TOKEN="$(openssl rand -base64 32)"
```

The token must be at least 16 characters.

## Public URL and tunnels

ForgeRelay needs `FORGERELAY_PUBLIC_BASE_URL` when an MCP client reaches it
through a public HTTPS origin.

Use the origin without `/mcp`:

```text
https://forge.example.com
```

The client connects to:

```text
https://forge.example.com/mcp
```

ForgeRelay does not manage the tunnel. Your tunnel or reverse proxy should point
to the local server, normally:

```text
http://127.0.0.1:7676
```

By default, ForgeRelay derives allowed Host headers from the local host and
configured public URL. `FORGERELAY_ALLOWED_HOSTS=*` disables that allowlist and
should only be used intentionally.

## Shell execution is not sandboxed

This boundary is important:

**Filesystem path containment is not a shell sandbox.**

ForgeRelay's file tools are scoped to the opened workspace, but shell commands
run with the authority of the local operating-system user that started
ForgeRelay. A shell command can therefore access resources that the local user
can access, including paths outside the workspace.

ForgeRelay intentionally does not add its own OS sandbox. Many development
workflows need compilers, package managers, system tools, credentials, external
repositories, local services, and other resources outside a narrow workspace
sandbox, and MCP currently does not provide a clean universal interaction model
for dynamically crossing such a boundary.

The Agent-facing shell contract therefore does not ban every command that can
change files. Commands may modify ordinary project files when that is a natural
part of the user's requested development task, including package managers,
generators, formatters, and similar tooling. Shell commands may also perform
external device or hardware mutations when the user's current request explicitly
asks for the actual device-changing operation. ForgeRelay does not assume a
particular flashing protocol, transport, device path, or firmware workflow. A
check, audit, probe, backup, verification, dry-run, or build-only request must not
be treated as authorization for a later persistent hardware write.

The contract does prohibit shell mutation of security- or privilege-sensitive
operating-system files and credential material such as `/etc/sudoers`,
`/etc/passwd`, `/etc/shadow`, PAM or authentication policy, SSH private keys, and
equivalent privileged targets. Configuration files may be changed through shell
only when the user's request explicitly calls for that configuration change
rather than merely making it a convenient implementation detail.

This is an Agent execution policy, not an OS-level sandbox or command parser.
Operators that need a stronger project-specific runtime gate can use blocking
`BeforeTool` Hooks around `bash` or `exec_command`.

The security model is therefore based on:

- strong authentication;
- narrow allowed project roots for filesystem tools;
- a trusted MCP client/model relationship;
- explicit tool calls and observable local execution;
- the user's existing OS/account permissions.

Do not describe ForgeRelay as a sandboxed coding environment.

Shell execution has a 300-second foreground wait ceiling, not a 300-second
process lifetime. When `bash` is still running after that window, ForgeRelay
returns a canonical `processId` and leaves the process alive. Regular tool modes
reuse `bash(action="process")` to poll, wait, write input, resize a PTY, or
explicitly interrupt that process. An asynchronously completed process
is reported on a later tool result for the same persistent Workspace ID, including
error-result paths, and is never broadcast to another Workspace ID. Reusing that
Workspace from another conversation intentionally shares the same completion scope
as well. Hook handlers keep their separate bounded timeout
policy because they are lifecycle gates rather than user-command execution.

## External MCP configuration and credentials

External MCP extends the same local-authority model rather than creating a sandbox. Machine-wide servers live in the ForgeRelay config directory's `mcp.json`; Project servers may live in `<workspace>/.forgerelay/mcp.json`, while Project Local servers stay under ForgeRelay-private `projects/<project-id>/mcp.json`. A Project stdio entry can launch a configured executable with the same operating-system user authority as ForgeRelay, so Project MCP configuration is executable project configuration. In v1.2.0 it passes through the shared Project trust seam under compatibility-allow; ForgeRelay does not add a second per-server prompt, and this must not be confused with a full Project Trust approval UX.

Static HTTP headers and stdio environment values are user-managed configuration. Do not commit secrets in Project `mcp.json`. Config v2 supports definition-controlled `${ENV_NAME}` references for supported sensitive fields, but it does not turn project-defined secrets into a general secret manager.

Interactive External MCP OAuth credentials are different. They are kept in the machine-private ForgeRelay config directory:

```text
~/.forgerelay/mcp-auth.json
```

Project OAuth credentials are keyed to the Project root but still stay in this private machine file; ForgeRelay does not write access tokens, refresh tokens, authorization codes, PKCE verifiers, or client secrets into the project. Callback URLs pasted in headless mode are masked in the terminal. Runtime token refresh is non-interactive; any fresh consent/authorization requires an explicit human `forgerelay mcp auth <server>` invocation.

External MCP configuration and OAuth state belong to the Execution ForgeRelay for relayed Workspaces. The Gateway does not receive or replicate those credentials merely because it forwards the Workspace operation.

External MCP result references are not implicitly dereferenced. Paths, URLs and MCP resource references returned by an upstream server remain references unless the Agent explicitly reads them or an explicitly configured External MCP transform Hook changes the result.

## External Provider Sessions

External Provider Session control is off per provider until the user sets `externalProviderSessions.<provider>` to `read` or `write`; enabling it is the one-time risk acknowledgement. Only sessions whose working directory is inside the current Workspace are visible or controllable.

Delivering a message to a held session makes that session act with the permission mode its user gave it, not with a ForgeRelay profile. ForgeRelay acts only as an undeclared sender: it does not forge a sender permission class, does not read session tokens or `.key` files to pose as the session's child process, does not send an authentication line, and does not retry held or refused messages. The provider's inbound controls (for Claude Code, `crossSessionInbound` and `dialogExpiry`) decide what happens to the message. ForgeRelay never resumes a held session, and delivery creates no Subagent Session or Subagent Run. Each delivery is an Activity audit fact recording the target, the message length and the outcome, not the message text.

## Lifecycle hooks

Hook command 是本地代码执行，使用与 ForgeRelay 相同的操作系统用户权限并继承进程环境。

Hooks v1.2 有三个 canonical scope：当前 ForgeRelay 配置目录中的 `hooks/<hook-name>.json` User 规则、Project 根目录的 `.forgerelay/hooks/<hook-name>.json`，以及 ForgeRelay-private `projects/<project-id>/hooks/<hook-name>.json` Project Local 规则。Project Hook 属于可执行项目配置；v1.2.0 通过统一 Project trust seam 后采用 compatibility-allow。Allowed roots 仍只是文件系统/Workspace authority，不能描述成 Project Trust approval。

每个独立 Hook 文件只声明一个 event、可选 matcher 和一个 command，以及 timeout/report。文件名只决定 Hook 名和排序，不能扩大 allowed roots、修改 OAuth 配置或删除全局规则。全局与项目规则采用组合关系。若某个项目 Hook 文件损坏，ForgeRelay 返回可见 diagnostic、跳过该无效文件并继续加载其他有效 Hook，同时保持工具可用，便于 Agent 修复。旧聚合格式仍兼容。

`BeforeTool` 和 `BeforeWorktreeClose` 是阻断点：命中的 handler 失败或超时后，待执行操作不会继续。其余事件用于观察已发生的生命周期结果，失败不会回滚已经完成的工作。`report:false` 可以隐藏成功的高频报告，但不能隐藏阻断失败。

Hook payload 刻意不携带文件正文、native-file credentials 或 subagent prompt。Shell tool 的 command metadata 仍可能包含敏感参数，因此 Hook 脚本自己的日志也应按敏感输入处理。

详见 [Configuration Reference](configuration.md#lifecycle-hooks)。

## Git and managed worktrees

Managed worktrees are branch-backed and visible in the source repository.
ForgeRelay refuses unsafe close operations when:

- the source checkout is dirty;
- the source checkout left the recorded target branch;
- source and worktree histories diverged;
- the managed worktree is on the wrong branch.

Integration is fast-forward-only, so a failed close does not intentionally put
the source checkout into a merge-conflict state.

## Native artifact download

When enabled, the registered `artifact.download` Capability accepts only the supported
native file value provided by the MCP host through the `capability` Gateway. It does
not accept arbitrary signed URLs, local paths,
embedded credentials, or base64 strings as substitutes.

Downloads are streamed, size-limited, created without overwrite, and published
as owner-only files. See [Native File Download](reference/artifact-exchange.md).

## Logging

ForgeRelay's default human-facing `pretty` logs focus on tool and Hook
operations; HTTP request records are off by default. Pretty mode includes a
truncated shell command preview so local operators can see what the Agent ran.
Command arguments can contain secrets, so disable previews when necessary:

```bash
FORGERELAY_LOG_SHELL_COMMANDS=0
```

Explicit `json` mode is intended for machine collection. Its default preserves
HTTP request records and omits shell command previews unless those settings are
overridden explicitly.

## Package provenance

ForgeRelay is derived from the MIT-licensed DevSpace project. Public releases
preserve the upstream copyright/license and include `NOTICE.md`. The release
check fails if required attribution is removed.

See [NOTICE.md](../NOTICE.md) and [LICENSE](../LICENSE).
