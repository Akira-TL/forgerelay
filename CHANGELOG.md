# Changelog

All notable ForgeRelay changes are documented here.

## [Unreleased]

### Added

- `forgerelay serve` 与 `forgerelay init` 显示升级提醒：每个实例在状态目录的 `run-version.json` 中记录上次运行的版本，启动时列出跨过的版本登记的升级说明、本次实际执行的状态数据库迁移，以及降级警告；启用 `externalProviderSessions.claude` 但解析不到 `@anthropic-ai/claude-agent-sdk` 时每次启动都会提示。

### Changed

- `forgerelay serve` 的启动输出改为分组、对齐的报告（地址、访问控制、运行环境、功能、提醒），仅在终端中使用颜色与符号并遵守 `NO_COLOR`。就绪行 `forgerelay listening on http://<host>:<port>/mcp` 保持原格式；原先的 `client-facing base url:`、`allowed roots:` 等散行不再输出，`FORGERELAY_ALLOWED_HOSTS=*` 警告改为写入 stdout 的提醒部分。

### Fixed

- 端口被占用时 `forgerelay serve` 不再先打印就绪行再以状态 0 退出，而是报告监听失败并以状态 1 退出。

### Removed

- 移除 `node dist/server.js` 直接启动服务的旧入口。它没有运行租约、权限检查和版本记录；请改用 `forgerelay serve`。`dist/server.js` 仍作为模块导出 `createServer`。

## [1.4.0-beta.1] - 2026-12-18

### Added

- 外部 provider 会话（External Provider Session）控制：`subagent.session` 新增 `discover`、`read`、`deliver`、`bind`、`stop_external`，按提供方用 `externalProviderSessions` 开启，取值 `off`（默认）、`read`、`write`。被其他进程持有的会话只接受投递和读取，不会被 ForgeRelay 续接；未被持有的会话可以绑定为 Subagent Session，之后沿用现有生命周期。决定与边界见 ADR-0010。
  - Claude Code：用 `claude agents --json` 判定持有与忙闲，经会话收件套接字投递（只对已验证的 `peerProtocol` 投递），后台会话可用 `claude stop` 停止。
  - Codex：持有状态来自本机 app-server 守护进程，经 `codex queue` 向守护进程已加载的线程投递；绑定在 Linux/WSL 上用 `/proc/locks` 预检线程写锁，执行时由 Codex 自身写锁仲裁，冲突报告为 `subagent.external_session_held`（需要 Codex 0.147.0 及以上）。
  - OpenCode 无法可靠判定持有状态，发现与绑定会拒绝；Cursor、Copilot 不提供该能力。
- Subagent Run 事件：`subagent.session` 新增 `events`，按游标读取 ForgeRelay 执行的 Run 中归一化后的消息、工具调用、工具结果和错误；每个 Session 只保留最新一次 Run 的事件，并有大小上限。目前 Claude Code 提供事件。
- 可选的 `@anthropic-ai/claude-agent-sdk`：读取 Claude 会话记录、列出与绑定未被持有的 Claude 会话需要它。它是可选 peer 依赖，不随 ForgeRelay 安装；未安装时 `discover` 仍列出被持有的会话并带 `incomplete.reason`，`read` 返回不支持并说明需要安装。

### Changed

- Claude Code 子 Agent 改用 `--output-format stream-json --verbose` 运行，以便产出运行事件。
- ForgeRelay 启动的 `claude` 会去掉从父会话继承的宿主代管凭据标记（`CLAUDE_CODE_HOST_AUTH_ENV_VAR`、`CLAUDE_CODE_PROVIDER_MANAGED_BY_HOST`），改为使用用户自己的 Claude Code 配置（例如 `~/.claude/settings.json` 中的网关）。
- 本地状态数据库新增迁移 20–23；检查点状态升级为版本 2，写入后旧版本 ForgeRelay 无法读取，不支持降级。

### Fixed

- 子 Agent 提示词此前从未写入提供方的标准输入，自 0.10.0 起所有真实的 Codex、Claude、OpenCode 子 Agent 执行都会停在运行中；现在写入后关闭标准输入。
- 非英文区域设置（例如中文）下，`open_workspace` 打开非 Git 目录时无法识别 Git 的本地化报错而失败；现在以 C 区域设置调用 `git rev-parse`。
- 会话健康统计“检查点之后的轮次”改用单调的 Host Turn 序号，系统时间回跳时不再多算；复合工作区活动列表在每个来源内保持记录顺序。
- MCP HTTP 请求体上限从 express 默认的 100 KB 提高到与 MCP SDK 一致的 4 MB，较大的工具调用不再报 `PayloadTooLargeError`。

## [1.3.6-beta.2] - 2026-11-06

### Fixed

- 语言服务连接、请求类型和取消令牌统一从协议包取得，移除独立的通信库直接依赖，避免 npm 新安装解析出不同版本后初始化失败。
- 初始化请求同步抛错时也移除子进程退出监听器，避免失败清理发送 `SIGTERM` 后产生未处理的 Promise 拒绝并使主进程退出；文件修改仍保留，诊断失败按警告返回。

## [1.3.6-beta.1] - 2026-11-05

### Fixed

- 语言服务回收前重新检查服务归属、活动请求和最近使用时间，避免并发文件修改重新使用服务后，清理任务仍按旧名单关闭它；服务整体关闭时等待已开始的操作完成。
- Pyright 互操作验证直接使用真实语言服务器协议请求，避免因不支持 `--version` 而被误跳过。

### Added

- 默认在实例状态目录的 `logs/runtime.jsonl` 持久记录语言服务启动、关闭原因、信号发送位置、操作异常和主进程未捕获异常；同步写入、限制大小并轮换保存，不依赖终端滚屏。
- 支持 beta 补丁版本，经现有发布验证后发布到 npm `next` 通道并标记为 GitHub 预发布。

## [1.3.5] - 2026-11-04

### Fixed

- OAuth Dynamic Client Registration 默认不再绑定 ChatGPT 等厂商 redirect host 名单：现在接受任意 HTTPS callback 以及 localhost / 127.0.0.1 / ::1 的 HTTP/HTTPS loopback callback；显式 `FORGERELAY_OAUTH_ALLOWED_REDIRECT_HOSTS` 继续作为可选收紧策略。Gemini Connected Apps 等标准 MCP Host 可以通过 `/register` 获取 ForgeRelay 签发的 `forgerelay-<uuid>` client ID，同时未知 client ID、未注册 redirect URI、PKCE 与 Owner OAuth 校验保持不变。

## [1.3.4] - 2026-10-29

### Added

- 新增只读 `workspace.conversation-health` Capability：仅使用 ForgeRelay 可观察的 Host Turn、持久 Workspace checkpoint、Task 与 Git 状态给出 `healthy`、`checkpoint-recommended` 或 `rotation-recommended` 建议，不推测 Host token、上下文窗口利用率或模型内部状态。
- 默认策略在当前对话作用域与 Workspace 累积 12 个 Host Turn 时建议建立 checkpoint，在 24 个 Host Turn 时建议轮换到新对话；checkpoint 创建后的 8 个 Host Turn 内视为近期恢复边界。交接信息保持有界，只包含未完成 Task 头部、最新 checkpoint 元数据和 Git 摘要；Relay 与 Composite 显式 member 路径保持同样语义。

## [1.3.3] - 2026-10-15

### Fixed

- `open_workspace` 现在明确区分 Host 顶层 Core tool、`capabilityCatalog` 与 `capabilityFingerprint`：`minimal` / `full` 的核心工具仍由 Host 当前 `tools/list` snapshot 决定，不再允许仅因 fingerprint/catalog 未列出 `write`、`edit` 或 `bash` 就把 ForgeRelay 判断为只读；模型可见标签也改为明确的 Capability catalog 与 semantic feature fingerprint 表述。

## [1.3.2] - 2026-10-08

### Security

- 现在对所有 Activity App 查询校验 Host Turn 的对话归属，阻止知道其他会话 `turnId` 的调用者通过 `activity_snapshot`、`activity_index`、`activity_detail` 或 `activity_output` 读取跨会话操作历史、命令内容及输出。
- Workspace Relay 网关在转发 Activity 查询前验证会话与远端 Turn 的归属关系；即使远端尚未升级，也不能通过已知的跨会话 Turn 路由读取历史。为本地、Relay 和重启路径补充回归覆盖。

### Fixed

- 修复 Bash 进程的非交互等待轮询可能过早返回或被高频零等待查询绕过的问题；有界等待及带缓存输出的行为由确定性测试覆盖，同时保留交互输入的短等待行为。
- Workspace Relay 现在为较长的进程等待窗口留出请求截止时间余量，并与本地进程等待共享计算规则，避免在远端等待刚到边界时请求提前超时。
- Shell 工作流指令在 MCP server instructions 中继续保持可见；重复打开 Workspace 时强化调用 `activity_panel` 建立 Host Turn 的提醒，但不自动创建 Panel，也不改变现有显式面板生命周期。

## [1.3.1] - 2026-09-18

### Fixed

- 并发的重复 `open_workspace` 现在会按 Workspace 合并 context rebuild，避免重叠请求互相清空或重复追加 Workspace instruction 状态。

## [1.3.0] - 2026-09-18

### Added

- 新的 domain-first CLI 将运行职责收敛到 `serve`、`init`、`config`、`connect` 与 `system`：`config` 统一 General / Agent Context / External MCP / Hooks / Language Servers / Subagent Profiles 的读取、修改与 provenance 操作，`connect relay` / `connect mcp` 负责运行时连接关系，`system` 负责诊断与维护。
- `serve` 支持仅当前进程生效的 host、port、allowed root 与 public URL override，不会把调试或多实例参数写回持久配置。
- Agent context source 现在是 Config System v2 的正式配置：`systemInstructionsPath`、`instructionNames` 与 `skillPaths` 支持 runtime / Project Local / Project / User / built-in precedence、source inspection 和 live refresh。

### Changed

- 裸 `forgerelay` 现在只显示帮助，不再隐式启动服务器；脚本和服务启动应显式使用 `forgerelay serve`。旧 `start`、`hooks`、`auth`、`mcp`、`maintenance` 与 `agents` 路由继续作为不出现在公共 help 中的兼容入口。
- Agent context built-in defaults 收敛为 `~/.agents/AGENTS.md`、Project instruction basename `AGENTS.md`，以及 `~/.agents/skills` / `./.agents/skills`；ForgeRelay 不再隐式维护 `~/.forgerelay/skills` 或 Project `.forgerelay/skills` 作为 Agent Skill 默认来源。
- ForgeRelay-owned legacy Config source 继续兼容读取，但 1.3 的 deprecation diagnostic 现在明确显示计划在 `1.4.0` 移除，并继续提供 canonical replacement 路径。

### Fixed

- `forgerelay serve --help` 现在返回专用 serve usage/options，而不是把 `--help` 当成未知启动参数；`system status` 在尚未运行 `init`、没有 Owner credential 的全新环境里也保持只读并报告 `Instance: not initialized` / `Runtime: not running`。
- `config` domain adapters 现在统一使用 stable resource names、原子 schema-valid mutation 与一致的 Project / global scope 语义；Subagent Profile 名称与各 domain `get` / `set` / `unset` / `remove` contract 保持一致。
- 带 public base path 的交互式 debug server 现在打印真实 mounted health URL，例如 `/forgerelay/debug/healthz`，而不是错误的 root `/healthz`。

## [1.2.5] - 2026-09-16

### Changed

- Config v2 现在把监听端口的支持范围统一为 `1`–`65535`，并让 JSON Schema、环境变量、`init --advanced`、持久化写入、迁移与运行时使用同一验证约束；External MCP OAuth `callbackPort` 继续保持独立的 `1024`–`65535` 范围。
- 初始化只持久化用户真正选择的网络 override；HTTPS proxy 场景不再重复写入可从 loopback bind 与 public URL 安全推导的 `trustedProxies: ["loopback"]`。

### Fixed

- `config.json` 写入与 legacy migration 现在会在持久化前通过 Config v2 schema 校验，避免 CLI 或迁移先写出运行时随后拒绝的非法配置；迁移遇到非法 General Config 时会在创建 canonical target 或 backup 之前失败。
- 明确 `host` / `port`、`publicBaseUrl`、`allowedHosts` 与 `trustedProxies` 的配置权威关系：显式用户值始终优先，派生值只在对应 override 缺失时生效。

## [1.2.4] - 2026-09-15

### Added

- Managed worktrees can now start from arbitrary Git commit-ish refs while keeping their integration target branch independent, so a pinned historical baseline no longer has to be a local branch.

### Changed

- Release verification now splits more independent CI work in parallel and reuses pinned npm / packaged shell runtime state where safe, reducing repeated setup in the cross-platform release matrix.

### Fixed

- Pinned-base managed worktrees now preserve their baseline metadata across reuse, reopen, recovery, rebase, and close, while still integrating into the configured target branch; pinned workspaces with different immutable baselines no longer collapse onto one reuse identity.
- Workspace Panel long paths now wrap instead of truncating important Root / checkout details, and Workspace identity color is shared consistently between pretty logs and Panel SVG icons. The identity palette now uses 14 normal/bright terminal color slots, avoids duplicates for the first 14 distinct Workspace names in one process, and normalizes both POSIX and Windows-style paths consistently.

## [1.2.3] - 2026-09-14

### Fixed

- MCP App 静态资源现在在 API Origin validation 之前进入专用静态资源路由，使 ChatGPT `*.web-sandbox.oaiusercontent.com` iframe 可以跨域加载 JavaScript/CSS；MCP、OAuth 与其他 API 路由仍继续拒绝未授权 Origin，不扩大 API 信任边界。
- 交互式 `7677` debug 实例现在复用生产 ForgeRelay 的 Skill source（默认 `~/.forgerelay/skills`），同时继续隔离 debug 的 config、auth、state 与端口，使 Activity Panel / Workspace Skill 展示与生产发现语义一致。

## [1.2.2] - 2026-09-13

### Fixed

- 修复带路径前缀的 `publicBaseUrl` 在 MCP SDK v2 下被 Origin 校验错误拒绝的问题；ForgeRelay 现在只从 canonical public URL 派生允许的 Origin hostname，同时继续拒绝 foreign / malformed Origin。
- OAuth authorization callback 现在带回 metadata 中公布的 `iss`，使 routed public URL 的现代 OAuth 流程保持 issuer 一致。
- MCP App 的 CSP `resourceDomains` / `connectDomains` 现在使用 URL Origin，而不是包含部署路径的完整 `publicBaseUrl`，避免 path-prefix 部署下 Activity Panel 只停留在 `Waiting for Activity Panel state.`。
- Skill 默认发现范围收敛为 Project `.agents/skills`、Project `.forgerelay/skills` 与 active ForgeRelay config `skills`；不再自动扫描全局 `~/.agents/skills` 或 `FORGERELAY_AGENT_DIR/skills`，显式 `FORGERELAY_SKILL_PATHS` 仍作为用户附加来源。

## [1.2.1] - 2026-09-13

### Fixed

- Reconstruct relayed and Composite Workspace Panel presentation from durable Workspace state across modern/stateless MCP requests, preventing the ChatGPT Activity Panel from remaining on `Waiting...` after a relayed `open_workspace`; closed Workspaces remain non-renderable.

### Changed

- Added Composite + Relay execution-context coverage to the authoritative `workspace-mcp` test shard, with Shell Instructions enabled explicitly where that opt-in behavior is under test.

## [1.2.0] - 2026-09-13

### Changed

- Promoted the accepted Config System v2 release candidate to stable `1.2.0` without changing product behavior from `1.2.0-rc.1`; stable publication reuses the same cross-platform verified-artifact release path and moves the npm stable channel to `latest` only after fresh, upgrade, migration, and packaged-runtime acceptance pass.

## [1.2.0-rc.1] - 2026-09-13

### Added

- Added Config System v2 with generated v1 schemas, one definition/resolver model, explicit provenance, Project identity, machine-private Project Local configuration, and operator-facing `config check`, `config sources`, and `config explain` diagnostics.
- Added explicit `forgerelay config migrate` with dry-run, backups, atomic writes, and ForgeRelay-owned legacy normalization for External MCP, Language Servers, Lifecycle Hooks, and Subagent Profiles.
- Added packaged Config v2 product acceptance covering fresh setup, direct 1.1-style upgrade, explicit migration equivalence, reload/LKG, Project Local behavior, the project-execution trust seam, and isolated packaged server startup.

### Changed

- Unified precedence as `runtime > project-local > project > user > built-in`; External MCP, Language Servers, Hooks, and Subagent Profiles now use canonical Config v2 sources with content-fingerprint demand refresh, last-known-good fallback, and deletion semantics.
- Rebuilt setup so basic `init` asks only required roots and connection mode, while `init --advanced` owns common advanced options. Runtime Shell Instructions remain opt-in, and `init --force` no longer acts as an implicit migration path.
- Canonicalized Subagent Profile configuration under `subagents/`, kept ForgeRelay-owned Skills private to the ForgeRelay config directory, and routed legacy inputs through the same resolver instead of maintaining parallel old/new configuration architectures.
- Added configured-versus-applied reporting for restart-required General Config and generation retirement for long-lived runtime resources whose effective configuration changes.

### Compatibility

- Existing ForgeRelay-owned legacy configuration remains directly readable with deprecation diagnostics in v1.2.x, receives stronger removal warnings in v1.3.x, and is scheduled for parser/path removal in v1.4.0. Startup never rewrites legacy files automatically.
- Canonical configuration can coexist with legacy sources during migration; canonical same-scope sources shadow the corresponding legacy adapter so explicit migration preserves effective behavior.

### Security

- Separated allowed-root filesystem authority from Project Trust. Project Hooks, stdio External MCP, Project Language Servers, and Project Subagent Profiles now pass through one project-execution trust seam; v1.2.0 intentionally uses a compatibility-allow policy and does not claim a full interactive Project Trust approval UI.
- Kept credentials outside the ordinary Config Resolver, limited environment interpolation to definition-approved fields, and kept resolved sensitive values out of normal provenance and diagnostic output.

### Fixed

- Made generated Config schema freshness checks line-ending independent so Windows CRLF checkouts do not falsely report generated schemas as stale while real schema drift still fails the gate.
- Made Project-root regression and packaged-acceptance assertions use the same canonical realpath semantics as the runtime, covering macOS `/var` aliases and Windows short-path aliases such as `RUNNER~1` without changing Project identity behavior.
- Hardened cross-process `auth.json` updates on Windows by retrying only transient atomic-replace failures while the existing file lock remains held, preserving concurrent remote-auth records without weakening serialization.
- Updated optional LSP interoperability coverage to construct Code Intelligence through the Config v2 runtime seam, so installed servers such as `clangd` exercise the same resolver path as production.

## [1.1.2] - 2026-09-11

### Fixed

- Clarified Capability discovery so Agents use only `open_workspace.capabilityCatalog` names with the `capability` gateway; semantic `capabilityFingerprint.capabilities` entries and Capability Guide descriptors are no longer presented as callable capability names.
- Changed Agent Skill collision precedence so a Project's `.agents/skills` definition wins over the same-named global `~/.agents/skills` definition, keeping Project-local workflow customizations authoritative.

## [1.1.1] - 2026-09-10

### Added

- Added standalone global and Project External MCP registries in `mcp.json` with hot reload, Project-over-global precedence, explicit `disabled` masking, whole-source last-known-good behavior, and permanent discovery of the existing `mcp.external` Capability even when the registry starts empty.
- Added human-operated External MCP OAuth through `forgerelay mcp auth/logout`, including machine-private Project-scoped credentials, desktop loopback and masked headless callback flows, silent refresh with cross-process rotation protection, scope step-up, DCR compatibility, and optional CIMD client metadata for authorization servers that require it.
- Added `forgerelay mcp list/test` and passive External MCP `doctor` diagnostics for resolved source, authentication state, configuration health, negotiated MCP protocol, tool discovery, and actionable failure reporting.

### Changed

- Migrated ForgeRelay's MCP runtime to the split MCP SDK v2 and Apps SDK v2, supporting MCP 2026-07-28 modern stateless HTTP alongside the existing legacy sessionful Host path while preserving legacy External MCP and Workspace Relay interoperability.
- Modern stateless Host Turns now use stable Host conversation metadata when supplied and otherwise remain request-scoped instead of inferring conversation identity from transport or process lifetime. Legacy compatibility retains its bounded transport/session fallback behavior.
- `config.json.mcpServers` remains a deprecated compatibility source; new External MCP configuration uses `mcp.json`, and relayed External MCP configuration, credentials, refresh, process launch, and upstream calls remain owned by the Execution ForgeRelay.

### Security

- External MCP OAuth credentials stay in private `mcp-auth.json` state rather than Project files, are bound to their Project/global identity plus resource/issuer state, and are never exposed through normal diagnostics. Interactive authorization remains human-only; runtime refresh cannot open a browser, and headless callback input is masked.
- Project-defined stdio MCP servers are explicitly documented as executable project configuration, while static header/env secrets remain user-managed and External MCP paths, URLs, and resource references continue to be pass-through unless the Agent or an explicit Transform Hook acts on them.

## [1.1.0] - 2026-09-09

### Added

- Added first-class image transport to the existing `read` tool for PNG, JPEG, WebP, and GIF, with magic-byte detection, unchanged image bytes, mixed bulk Read support, and explicit rejection of text ranges on image targets.
- Added registered external MCP servers through the existing workspace-scoped `capability` surface, including direct upstream `ImageContent` forwarding without expanding the always-visible core tool list.
- Added opt-in `ExternalMcpBeforeForward` and `ExternalMcpAfterForward` transform Hooks for server/tool-specific request or result adaptation while keeping path/URL/resource references pass-through by default.

### Changed

- Workspace Relay now preserves MCP image content opaquely through Execution → Gateway routing and re-applies the Gateway media budget before Host delivery.
- Media payloads are transient MCP content rather than Artifacts: the default decoded-media budget is 20 MiB per tool result, aggregate media is bounded, and structured output, Activity/Audit, UI state, and logs retain metadata instead of image base64.

### Security

- External MCP errors, Hook transforms, Relay ingress, and image Reads now enforce bounded media validation without persisting raw image payloads or credentials, and external path/URL/resource results are never implicitly dereferenced by ForgeRelay.

## [1.0.1] - 2026-09-09

### Fixed

- Preserved Capability names/actions and Workspace lifecycle actions in default pretty tool-call logs instead of collapsing multiplexed operations to generic `ok` lines.
- Completed attributable tool-call logging for Composite member mutations, checkout/Composite close and delete paths, and Composite-owned `workspace.tasks` success/failure results without logging arbitrary capability arguments.
- Preserved deletion of closed checkout Workspaces through historical aliases while adding lifecycle logging, avoiding a regression in the existing close/reopen/delete contract.

## [1.0.0] - 2026-09-07

### Changed

- Declared ForgeRelay 1.0 as the stable baseline for the current MCP, CLI, persistent Workspace, managed-worktree, Relay/Composite, Code Intelligence, Hook, Task, Activity/Audit, recovery/checkpoint, and native cross-platform Command Shell Runtime contracts.
- Reworked the README and GitHub Wiki around first-run usage, added the ForgeRelay brand assets and Activity Panel preview, and kept upstream DevSpace provenance explicit through the existing MIT attribution and NOTICE.

## [0.10.5] - 2026-09-06

### Changed

- All discovered Skills remain visible to the Agent for model-side matching; legacy `disable-model-invocation` frontmatter is ignored instead of hiding a Skill from `open_workspace` discovery.

## [0.10.4] - 2026-09-06

### Added

- Added execution-owned Command Shell Runtime identity across Relay and Composite Workspaces so mixed-platform and mixed-shell operations expose the shell of the ForgeRelay instance that actually owns execution.

### Changed

- Made Doctor, Agent/tool descriptions, Workspace UI, Instructions state, and product documentation consistently shell-aware while preserving the public Core `bash` tool name for Host compatibility.
- Made explicit non-Bash POSIX selections report their compatibility boundary instead of silently implying Bash semantics.

### Fixed

- Completed real packaged Windows product acceptance for PowerShell 7, Windows PowerShell 5.1, and `cmd.exe`, including editable shell Instructions and elevated-startup protection, while hardening the acceptance harness against Windows native-module handle retention and host-specific fixture assumptions.

## [0.10.3] - 2026-09-06

### Added

- Added first-class `cmd.exe` execution for Agent commands and Hooks with explicit cmd shell identity, editable cmd Instructions, Windows-native quoting/escaping guidance, and package-level `.cmd` launcher acceptance.
- Added Windows cmd PTY/ConPTY lifecycle coverage for stdin, resize, background completion, timeout, interrupt, durable output, Unicode, exit codes, and child-process-tree cleanup without introducing a separate Windows Process Manager.

### Fixed

- Preserved raw `cmd.exe /S /C` command-line quoting through node-pty by using the Windows pre-escaped CommandLine path for interactive cmd sessions, preventing ConPTY from rewriting quoted commands and exit semantics.

## [0.10.2] - 2026-09-06

### Added

- Added first-class Windows PowerShell 5.1 (`powershell.exe`) execution for Agent commands, Hooks, pipe/PTY sessions, shell identity guidance, and packaged Windows acceptance while preserving PowerShell 5.1-specific syntax and quoting semantics.

### Fixed

- Hardened the Windows ConPTY lifecycle used by PowerShell runtimes: process-tree interruption no longer passes unsupported Windows signals, leaked ConPTY input/output resources are released after exit, and Windows PowerShell text I/O is normalized to UTF-8 so PTY completion, Unicode output, durable output, and child cleanup complete reliably.

## [0.10.1] - 2026-09-05

### Added

- Added native PowerShell 7 (`pwsh`) execution for Agent commands, Hooks, and PTY sessions with one versioned Command Shell Runtime, no-profile invocation, PowerShell-native command semantics, and Windows packaged-shim acceptance in cloud CI.
- Added an exact-release-tag PowerShell guidance Skill seeded into the ForgeRelay config Skills directory without bundling prompt templates into the npm package or overwriting user edits.

## [0.10.0] - 2026-09-05

### Added

- Added a first-class Command Shell Runtime identity with launch-shell/fallback selection, explicit pinned shell executable support, owner-visible diagnostics, and one shared shell contract for Agent commands and Hooks.
- Added editable ForgeRelay shell Instructions for PowerShell 7, Windows PowerShell 5.1, cmd, zsh, and fish. `forgerelay init` seeds exact-release-tag templates into the user config directory, preserves user edits, and projects loaded/disabled/unavailable state through the existing Workspace Instructions UI and context-delta path.

### Security

- ForgeRelay now refuses elevated root/Administrator/SYSTEM-equivalent runtime authority by default across supported platforms. Intentional elevated startup requires the invocation-scoped `--allow-elevated` acknowledgement and always exposes a mandatory Agent safety notice.

## [0.9.4] - 2026-09-04

### Added

- Added owner-facing `forgerelay maintenance inspect` and `forgerelay maintenance prune` for the 0.9.4 retention contract. Durable Activity/Audit, Host Turn, and Bash history remains unlimited by default; configured retention is explicit prune authorization, whole Host Turn cohorts protect recent/nonterminal/running Bash/active Subagent work, and persistent Workspace identity, aliases, Task Lists, named checkpoints, managed worktrees/branches, and non-empty private Workspace state remain protected.
- Added a runtime state lease so `serve` and destructive maintenance cannot operate on the same state directory concurrently. Retained Activity payloads sharing segments with pruned history are compacted before unreferenced old segments are removed, and repeat prune is idempotent.

### Fixed

- Made routed `publicBaseUrl` path prefixes real inbound MCP/OAuth/health/App deployment boundaries, split setup network modes into safe loopback proxy versus direct LAN binds, and replaced permissive proxy trust with explicit trusted proxy sources. This fixes reverse-proxy `X-Forwarded-For` failures without enabling spoofable global `trust proxy` behavior.

## [0.9.3] - 2026-09-04

### Added

- Extended `workspace.checkpoint` with `restore.preflight` and optimistic-concurrency-protected `restore`. Restore uses deterministic Git-visible working-tree snapshot identities, refuses stale preflight tokens before mutation, restores content without moving branch HEAD or rewriting history, leaves ignored files outside the restore model, does not reconstruct staged-versus-unstaged state, remains independent from managed-worktree recovery, and routes through the owning Execution ForgeRelay / explicit Composite member.

## [0.9.2] - 2026-09-04

### Added

- Added persistent Workspace-owned `workspace.checkpoint` create/list/inspect/delete operations backed by immutable Git-visible working-tree snapshots. Checkpoints preserve stable Workspace identity across restart, close/reopen, managed-worktree backing recreation, and ordinary idle GC; ignored files stay excluded, Relay execution remains owned by the Execution ForgeRelay, Composite use remains explicit-member scoped, and no Core MCP tool was added.

## [0.9.1] - 2026-09-04

### Added

- Added the low-frequency `workspace.recovery` Capability for ForgeRelay-managed worktrees. `status` reports the existing recovery model; `repair` can recreate missing active execution backing only from the surviving ForgeRelay managed branch; and Workspace-scoped `cleanup` removes only proven stale worktree registration or an already-integrated closed-Workspace managed branch. Workspace identity and Task state are preserved, active/unique/ambiguous Git state is never force-deleted, Relay executes recovery on the owning Execution ForgeRelay, and Composite use remains explicit-member scoped.

## [0.9.0] - 2026-09-04

### Added

- Added bounded read-only managed-worktree recovery diagnostics to `open_workspace` inventory and inspection, distinguishing healthy, recoverable, and manual-intervention states across missing backing/source/branches, stale Git worktree registration, and branch mismatches. Relayed inspection carries the sanitized diagnostic facts from the Execution ForgeRelay without mutating Git state.

### Changed

- Aligned current roadmap and product documentation with already-shipped first-class Subagent delegation, Hook-backed managed-worktree close verification, and explicitly authorized live managed TypeScript/Pyright installation. The 0.9 line is now defined as recovery diagnostics/repair, Workspace checkpoints/restore, and owner-facing retention maintenance.
- Added managed-worktree recovery/inventory tests to the regular release test suite so the diagnostic contract is exercised on every cloud platform.

### Fixed

- Canonicalized managed-worktree registration paths through their real filesystem location, preventing macOS `/var/...` and `/private/var/...` aliases (and equivalent symlink aliases) from being misreported as missing Git worktree registration.

## [0.8.10] - 2026-09-03

### Added

- Added user-controlled managed Language Server installation for TypeScript/JavaScript code intelligence, including private TypeScript SDK wiring, live runtime refresh, and post-mutation diagnostics without restarting ForgeRelay.
- Added explicit setup flows for local/SSH-only use versus network-exposed ForgeRelay deployments.

### Changed

- Workspace instructions and Skills now stream bounded live deltas after a Workspace is opened, while Agents are prompted to maintain `workspace.tasks` proactively for long-running work instead of querying Tasks mechanically on every open.
- Agent Bash execution now uses an isolated non-interactive shell environment, and SSH-assisted authentication no longer sources the user's interactive shell configuration.
- Retired the bundled `subagent-delegation` Skill; required delegation behavior remains in the Subagent capability contract and guide.

### Fixed

- Increased the default foreground process wait and stabilized cancellation/concurrency behavior around Language Server diagnostics.
- Fixed Windows `.cmd`/`.bat` Language Server launchers and kept ordinary external LSP interoperability independent of ForgeRelay's managed-LSP config directory.
- Preserved Windows `cmd.exe` command quoting for isolated Agent Bash execution, including commands whose executable path is already quoted.
- Hardened release verification with pinned publishing tooling and dedicated per-version release notes.

## [0.8.9] - 2026-09-02

### Changed

- Removed the remaining DevSpace-era runtime compatibility identifiers and migration aliases while retaining upstream MIT attribution in `LICENSE`, `NOTICE.md`, and release provenance checks.
- Removed bundled Codex, Claude, OpenCode, and Pi executor packages; subagent providers now invoke user-installed external CLIs, while ForgeRelay keeps only protocol/runtime infrastructure it owns.
- Upgraded `better-sqlite3` to 13.0.3 and replaced Pi-owned file/Skill helpers with ForgeRelay implementations.

### Fixed

- Eliminated the install-time `prebuild-install` and `node-domexception` deprecation chains without dependency overrides.

## [0.8.8] - 2026-09-02

### Fixed

- Restored the full lightweight Workspace overview across fresh MCP connections and brought rich Read/Edit/Write Activity details back behind lazy per-Activity loading, without reintroducing heavy default polling payloads.

## [0.8.7] - 2026-09-02

### Changed

- `open_workspace(context="auto")` now tracks bootstrap delivery per component and returns only changed or removed AGENTS/nested-instruction, Skill/diagnostic, Capability-guide, and Subagent-profile domains after the first full delivery; `full`, `none`, Composite member, Relay, and legacy whole-fingerprint delivery behavior remain compatible.
- Bash guidance now requires long `yieldTimeMs` waits for long-running or wait-only process operations, explicitly noting that completion returns immediately before the feedback window expires so Agents do not short-poll every few seconds.

## [0.8.6] - 2026-09-02

### Added

- Added `release:push-ready` as the canonical release-ready branch push, atomically advancing the remote main/release refs and synchronizing the local `main` only after divergence safety checks pass.

### Changed

- Retired rename-era DevSpace public compatibility adapters that are well beyond the migration window: `DEVSPACE_*` environment fallbacks, automatic `~/.devspace` config/state/worktree reuse, `.devspace/agents` profile discovery, and old DevSpace package-path special cases. Persisted storage/protocol identifiers remain compatible where renaming them would orphan existing state.

### Fixed

- Reduced Activity Panel wire amplification with state-only collapsed polling, lazy revisioned Activity indexes, cursor-based Bash output, adaptive polling, and persistent Relay connections.
- Restored the Workspace overview without reintroducing large repeated payloads by keeping Skills, instructions, and agent presentation metadata bounded.

## [0.8.5] - 2026-08-31

### Added

- Added source-controlled GitHub Wiki pages with validation and publishing tooling.

### Changed

- Relayed checkout and managed-worktree Workspaces now preserve stable Gateway identity and Execution-owned Task/lifecycle semantics across close, reopen, delete, inspection, and Composite member routing.

### Fixed

- Task reminders and relayed/Composite runtime state now survive independent MCP transport sessions instead of resetting or presenting stale session-local state.
- Managed-worktree Relay acceptance now tolerates Git-native LF/CRLF checkout normalization, keeping the release matrix portable across Linux, macOS, and Windows.

## [0.8.4] - 2026-08-31

### Added

- Added `open_workspace(action="inspect", workspaceId=...)` for bounded read-only Workspace metadata, including safe Task summaries without opening, rebinding, or exposing bootstrap/remote-auth details.

### Changed

- `workspace.tasks` now discloses Task state progressively from List summaries to headers and one Task detail, with configurable forgotten-update reminders after meaningful Workspace work.

## [0.8.3] - 2026-08-31

### Added

- Added `workspace.tasks` with private file-backed Task Lists per persistent Workspace, preserving Task state across restart, close/reopen, managed-worktree backing replacement, and Composite close while keeping Task data out of project Git contents.

## [0.8.2] - 2026-08-31

### Changed

- Managed-worktree Workspace close now preserves the same identity for later reopen with fresh backing; explicit delete safely finalizes active work before removing ForgeRelay-owned state.
- Composite Workspace close now preserves identity and member topology for later reopen; explicit delete dissolves only the Composite relationship and leaves member Workspaces untouched.

## [0.8.1] - 2026-08-30

### Added

- `close_workspace(action="delete")` explicitly removes ForgeRelay-owned checkout Workspace state without deleting or mutating project files.

### Changed

- Checkout Workspace close is now reversible: it preserves the canonical identity for reopen by path or ID, closed Workspaces remain listable but non-executable, legacy aliases resolve canonically, and idle GC no longer deletes persistent identity.

## [0.8.0] - 2026-08-30

### Changed

- Workspace identity is now canonical per physical checkout or managed worktree, so different Host conversations reuse one persistent `workspaceId`; legacy duplicate IDs remain compatible aliases, and `newWorkspace` no longer creates same-target duplicates.

### Fixed

- Composite member bootstrap now preserves capability guides and subagent provider/profile context exposed by the underlying Workspace.
- Composite member `context="none"` now truthfully reports suppressed bootstrap instead of claiming it was already delivered.

## [0.7.4] - 2026-08-30

### Added

- Subagent Run restart reconciliation now preserves live owners and marks stale active Runs `interrupted` without replaying the old prompt.
- First-class Subagent Sessions now work through Workspace Relay and Composite explicit-member routing while keeping Session state on the Execution ForgeRelay.

### Fixed

- Composite Capability result remapping now preserves the declared output schema during relayed Subagent operations.

## [0.7.2] - 2026-08-30

### Added

- `subagent.session stop/delete` 提供真实 Run 取消和显式 ForgeRelay Session 清理；取消后可继续 resume，active Session 不能直接 delete。

### Changed

- `SubagentStart` / `SubagentStop` 按 Run 触发，只携带有界身份与状态元数据；不传 prompt、response 或 provider session ID。
- `delete` 只清理 ForgeRelay coordination/mailbox，provider-native conversation history 保持不变。

## [0.7.1] - 2026-08-30

### Added

- `subagent.session resume` 现在基于 provider-native continuation 继续已有 Session；Codex、Claude、OpenCode、Pi 支持真实 continuation，Cursor/Copilot 明确保持 start-only。

### Changed

- Session 固定创建时的 provider/profile/model/thinking，并严格限制在所属 Execution Workspace；busy resume、跨 Workspace 访问和不受支持的 continuation 都返回明确错误。

### Fixed

- Windows restart mailbox 测试在清理临时 SQLite state 前显式关闭 restored server，避免 `EBUSY`。

## [0.7.0] - 2026-08-30

### Added

- 新增 first-class `subagent.session` Capability tracer：Host 可通过现有 Capability Gateway 发现并启动 provider-backed Subagent Session、查询 `status`、列出当前 Execution Workspace 拥有的 Session，并通过有界单次 delivery mailbox 接收后台 Run 的最终结果；canonical Core MCP tool 仍保持九个。
- 为 ForgeRelay Subagent 引入稳定的 Session / Run identity 和 workspace-scoped coordination，使每次 delegated execution 都有明确的 Run 生命周期、Activity 关联和 provider continuation 映射，而无需经由 `bash -> forgerelay agents ...` CLI 间接执行。

### Changed

- 将 Claude Code、Codex、OpenCode、Pi 等 provider 的原生 session store 作为 conversation history 真源；ForgeRelay SQLite 停止写入 delegated prompt、profile body、final response、Hook report history 和 provider event/items，仅保留轻量 ownership、provider/profile/model/thinking 与 active/latest Run 协调元数据。
- Provider adapter contract 收敛为 continuation identity、final response 与必要执行元数据，provider streaming/messages/events 只瞬时消费；profile body 仅在 Session 首次启动时交给 provider，ForgeRelay 不保存正文副本。

## [0.6.2] - 2026-08-29

### Added

- Added Composite Workspace as a first-class Workspace kind on the existing `open_workspace` surface. A Composite Workspace has its own persistent `cws_...` identity, may start with zero members, and can mount named local, managed-worktree, or relayed Workspaces with Agent-facing purpose descriptions.
- Added explicit member routing across filesystem, capability, Bash/process, and Codex-compatible `apply_patch` / `exec_command` / `write_stdin` surfaces. The Composite Workspace ID remains Host-facing while each operation must name its execution member; ForgeRelay never selects or falls back to another member automatically.
- Added one Composite Host Turn / Activity presentation that aggregates local and remote member activity with member labels while keeping audit, process, filesystem, and remote execution facts owned by the actual member Workspace/Execution ForgeRelay.

### Changed

- `close_workspace` now dissolves a Composite Workspace without closing member Workspaces, finalizing managed worktrees, interrupting member processes, deleting files, or removing Workspace Relay routes.
- Interactive debug launchers now derive their displayed local endpoints from the selected `FORGERELAY_DEBUG_CONFIG_DIR/config.json`, allowing multiple isolated debug instances to use separate config/state/worktree directories and different ports such as 7677 and 6768.

### Fixed

- Routed Codex-compatible process and patch tools through the same Workspace Relay and Composite member resolution path as the canonical tool surface, including explicit no-fallback behavior for remote members.

## [0.6.1] - 2026-08-28

### Added

- Added Workspace Relay: register a remote ForgeRelay with `forgerelay auth`, then open a remote Workspace through the existing MCP surface with `open_workspace(..., relay="<alias>")`; direct targets and system-SSH-routed targets share the same authentication and MCP protocol.
- Added CLI remote authentication with hidden owner-token input, explicit `--token`, and SSH-assisted `--ssh-auth`; `-J` accepts one final SSH target or a full comma-separated jump route while the remote service target remains one independent `host:port`/URL value.
- Added remote routing for Workspace reads and mutations, Bash/process lifecycle and durable output, optional capabilities, Skills, Hooks, and Host Activity snapshot/detail/output queries while keeping execution facts owned by the execution ForgeRelay.
- Added restart-safe remote identity and Workspace routing: stable remote instance IDs survive alias/target changes, access tokens refresh through the existing token store, SSH tunnels are rebuilt on fresh random loopback ports, and relayed Workspace IDs remain stable across Gateway restarts.

### Changed

- Activity Panel bootstrap can reconstruct Workspace presentation from the execution instance across independent MCP connections, allowing relayed Host Turns and App-only Activity queries to follow the execution Workspace without requiring one long-lived transport session.
- ForgeRelay authentication and relayed-Workspace route files now use lock-protected read/modify/write updates with atomic replacement so concurrent CLI/server sessions do not overwrite each other.

### Security

- Remote targets, SSH routes, temporary tunnel ports, owner tokens, access tokens, refresh tokens, and execution-side Workspace IDs stay out of the model-facing relay contract; the Host sees the configured relay alias and Gateway `rws_...` identity instead.
- SSH-assisted authentication retrieves the remote owner token only into the initiating process, then reuses the normal CLI token exchange; runtime forwarding binds loopback only, and failed direct/SSH/remote operations never silently fall back to a local or different remote Workspace.

## [0.6.0] - 2026-08-27

### Added

- Added the unified ForgeRelay Panel for ChatGPT MCP App hosts: one Host Turn now keeps the Workspace Summary above a collapsible Activity Panel, groups live Activities, lazily loads detailed operation data, and streams durable Bash output without turning follow-up process control into duplicate top-level Activities.
- Added a local MCP Inspector debug host on the dedicated `127.0.0.1:7677` path so the real HTTP/OAuth/MCP App lifecycle can be inspected without touching the normal product port.
- Added release-candidate publication support: `vX.Y.Z-rc.N` tags run the normal release gate, publish npm packages on the `next` dist-tag, and create GitHub prereleases while stable releases continue to use `latest`.

### Changed

- Promoted the validated `0.6.0-rc.1` build to the stable 0.6 line without additional runtime changes.
- Skills are now advertised by name and loaded through the virtual `skills://<name>` namespace; real local Skill paths stay out of normal Agent-facing metadata, and files inside an activated Skill use `skills://<name>/<relative-path>`.
- `publicBaseUrl` may now be either one routed URL or an ordered list of routed public URLs. The first remains canonical, every configured hostname joins the Host allowlist, and the complete ordered list participates in MCP App resource identity and CSP metadata.
- Host Turn scoping now prefers Host conversation metadata, then the MCP transport session, then the current connection, preserving one Workspace-specific panel even on Hosts such as Inspector that do not provide OpenAI conversation metadata.
- When an Agent only needs to wait for an already running Bash process, `bash(action="process", processId=..., yieldTimeMs=...)` now acts as one bounded wait and reuses the same process ID if the window expires, reducing repeated short polling.

### Fixed

- Preserved routed public base paths through OAuth endpoints and local debug configuration instead of collapsing deployment URLs back to the origin.
- Preserved complete Workspace IDs in diagnostic logging and kept Activity Panel state attached across successive tool results.
- Explicit Bash process waits now honor `yieldTimeMs` even when the process has already produced buffered output, so continuously logging commands can still be efficiently awaited to completion.

## [0.6.0-rc.1] - 2026-08-27

### Added

- Added the unified ForgeRelay Panel for ChatGPT MCP App hosts: one Host Turn now keeps the Workspace Summary above a collapsible Activity Panel, groups live Activities, lazily loads detailed operation data, and streams durable Bash output without turning follow-up process control into duplicate top-level Activities.
- Added a local MCP Inspector debug host on the dedicated `127.0.0.1:7677` path so the real HTTP/OAuth/MCP App lifecycle can be inspected without touching the normal product port.
- Added release-candidate publication support: `vX.Y.Z-rc.N` tags run the normal release gate, publish npm packages on the `next` dist-tag, and create GitHub prereleases while stable releases continue to use `latest`.

### Changed

- Skills are now advertised by name and loaded through the virtual `skills://<name>` namespace; real local Skill paths stay out of normal Agent-facing metadata, and files inside an activated Skill use `skills://<name>/<relative-path>`.
- `publicBaseUrl` may now be either one routed URL or an ordered list of routed public URLs. The first remains canonical, every configured hostname joins the Host allowlist, and the complete ordered list participates in MCP App resource identity and CSP metadata.
- Host Turn scoping now prefers Host conversation metadata, then the MCP transport session, then the current connection, preserving one Workspace-specific panel even on Hosts such as Inspector that do not provide OpenAI conversation metadata.
- When an Agent only needs to wait for an already running Bash process, `bash(action="process", processId=..., yieldTimeMs=...)` now acts as one bounded wait and reuses the same process ID if the window expires, reducing repeated short polling.

### Fixed

- Preserved routed public base paths through OAuth endpoints and local debug configuration instead of collapsing deployment URLs back to the origin.
- Preserved complete Workspace IDs in diagnostic logging and kept Activity Panel state attached across successive tool results.
- Explicit Bash process waits now honor `yieldTimeMs` even when the process has already produced buffered output, so continuously logging commands can still be efficiently awaited to completion.

## [0.5.6] - 2026-08-17

### Fixed

- Repaired historical `bash_output_streams` SQLite schemas that had already recorded the Bash audit migration before later audit columns were added, preventing Bash completion from crashing ForgeRelay with `no such column: error` and avoiding ambiguous Host timeouts after commands had already executed.
- Made the background-completion retention regression wait for the process to actually finish before crossing its retention window, removing a Windows-only timing race from the release suite.

### Changed

- The `release-tag-local-ci` Hook now runs the full cloud-equivalent verification surface on an isolated Node 22.19 / npm 10.9.3 checkout before allowing a stable tag push, instead of only checking a previously recorded proof whose parity suite could omit server-level tests.

## [0.5.5] - 2026-08-15

### Added

- Added native multi-target `read`, `edit`, and `delete` operations so Agents can read several files or apply one validated edit/delete intent across multiple paths in a single interaction; bulk mutations preflight every target before the first filesystem change and report mutation-phase partial failures without claiming transactional rollback.
- Added the `batch.execute` capability for 1–100 heterogeneous Read/Write/Edit/Rename/Delete/Bash/Capability tasks with caller-controlled concurrency from 1–10, stable input-order results, continue-on-error execution, conflict-aware scheduling, conservative Bash/serial-Capability exclusivity, and Host cancellation that never invents Activities for queued work that did not start.
- Added durable parent/child Activity relationships and aggregate summaries for native bulk and Batch execution, while preserving lazy child detail, compact Bash responses plus stable `outputId`, and restart-safe local audit/query behavior.

### Changed

- Capability definitions now declare and advertise an explicit Batch policy (`parallel`, `serial`, or `unsupported`); `hooks.check` and `code.intelligence` are parallel, `review.changes` is serial, while Host-native artifact download and recursive `batch.execute` use are unsupported inside a Batch.
- Core work operations now share one internal execution seam so single MCP calls and Batch children use the same path validation, Hooks, Activity lifecycle, logging, cancellation, and result semantics instead of duplicating tool handlers.

## [0.5.4] - 2026-08-15

### Fixed

- Closed all Activity query SQLite handles before temporary-state cleanup so the backend acceptance suite also passes on Windows, where open database files cannot be unlinked.

## [0.5.3] - 2026-08-15

### Added

- Added durable Host Turn records and a stable Activity query projection backed by ForgeRelay's local SQLite audit history, with revision-based lightweight snapshots that remain queryable after ForgeRelay restarts.
- Added the production backend query contract for future MCP App UI: model-visible `activity_panel` establishes a Host Turn, while app-only `activity_snapshot`, `activity_detail`, and `activity_output` data sources expose summaries, selected lazy detail, and complete Bash output separately.

### Changed

- Activity snapshots now use an explicit summary whitelist: read bodies, write/edit patches, full Bash commands/output, and capability-heavy payloads stay out of normal snapshots; rename/delete include complete path targets and are summary-complete without detail requests.
- Late Bash completion records use the current Host Turn for delivery while preserving the original Bash Activity's immutable returned history and Workspace audit snapshot.

## [0.5.2] - 2026-08-15

### Added

- Added durable Bash output audit streams in ForgeRelay's local SQLite state: complete commands and original stdout/stderr/PTY output are retained under a stable `outputId`, can be retrieved after restart through regular Bash or Codex-compatible process tooling, and remain independent of the bounded in-memory process buffer.
- Background commands that were previously returned to the Host now produce a separate durable `bash_result` Activity exactly once when their completion is delivered, while the original Bash Activity remains historical `returned` state.

### Changed

- Normal Bash, `exec_command`, and process-control responses now keep Agent context compact by returning only the final 10 output lines plus the stable full-output identifier; explicit output lookup returns the complete persisted process output.

## [0.5.1] - 2026-08-14

### Added

- Routed ForgeRelay's top-level work operations through one persistent Activity lifecycle: read, write, edit, rename, delete, capability, Bash, and Codex-compatible execution/patch operations now record durable started/succeeded/failed/blocked/returned facts without relying on UI inference. Bash/exec process-control follow-ups remain part of the existing semantic operation instead of creating duplicate top-level Activities.

### Fixed

- Activity auditing now treats a shell process as `returned` only after its `processId` can actually be delivered to the Host; Host cancellation during post-tool delivery protection records a failed Activity and discards the undelivered process instead of leaving a false returned history entry.

## [0.5.0] - 2026-08-14

### Added

- Added the production local Activity audit foundation: append-only Audit Events persist in ForgeRelay's existing SQLite state, queryable Activity Records survive server restarts and Workspace cleanup, and success, failure, and Hook-blocked outcomes retain immutable Workspace/Host Turn execution context for later lifecycle and UI releases.

## [0.4.7] - 2026-08-11

### Added

- Added independent `bash` execution deadlines with optional `timeoutMs`; `yieldTimeMs` now remains purely a feedback window, including `yieldTimeMs: 0` for immediate background handoff to a canonical `processId`.

### Changed

- Regular `bash` now defaults to a 10-second feedback window instead of occupying a full 300-second Host request; Agent-selected waits can still be up to 300 seconds, while execution can continue without a ForgeRelay deadline when `timeoutMs` is omitted.
- Completed background processes keep full buffered output for five minutes, then compact to a bounded completion record deliverable for up to 24 hours. Completed results no longer block workspace close and are delivered with the close response when available.
- Local `release:verify` now records a proof for the committed release HEAD, while the stable-tag `BeforeTool` Hook performs only a fast proof/HEAD/version/tag check before the push instead of rerunning the multi-minute release gate inside one MCP request.

### Fixed

- Propagated Host request cancellation through lifecycle Hooks and shell process waits. If a Host cancels while a blocking `BeforeTool` Hook is still running, ForgeRelay terminates the Hook and does not execute the original tool side effect; cancellation of an initial shell run also terminates a process whose `processId` has not yet been delivered.
- Corrected `ProcessManager` yield bounding so a configured maximum also caps the default feedback window rather than only explicit `yieldTimeMs` values.
- Made the new release-proof and Hook-cancellation test harnesses use cross-platform Node path and shell invocation forms, covering Windows drive-letter paths and `cmd.exe` Hook execution as well as POSIX hosts.

## [0.4.6] - 2026-08-11

### Added

- Added published `npm run lsp:interop` acceptance for `typescript-language-server`, Pyright, `rust-analyzer`, `gopls`, and `clangd`: detected executables run through built-in discovery and real stdio LSP, while missing external servers are reported as explicit skips without automatic installation.
- Extended the real 7677 HTTP/OAuth/MCP acceptance path to execute all six `code.intelligence` v1 operations, normalized results, a stable error path, and Language-service `shutdown -> exit` behavior while keeping exactly nine Core MCP tools.

### Changed

- Cloud release CI now runs optional real-server interoperability after the normal deterministic fake-LSP test/build gate on Linux, macOS, and Windows. Executable preflight now distinguishes a runnable Language server from PATH shims/proxies that exist but fail to launch, so incomplete rustup components are skipped rather than misreported as installed servers.
- Local `release:verify` now includes an isolated Node 22.19.0 parity sandbox with its own `npm ci` and focused LSP/release regression suite; cloud CI and publication use the same Node 22.19.0 runtime to reduce local/cloud drift, while Windows test cleanup retries transient locked-directory removal.
- Completed the 0.4 LSP v1 user, configuration, roadmap, contributor, and explicit Language-server example documentation, and hardened cross-platform/concurrency acceptance timing exposed during final release validation.

## [0.4.5] - 2026-08-11

### Added

- Added Host-to-LSP cancellation propagation, bounded per-service semantic concurrency/queueing, and stable request timeout/cancellation/capacity errors without exposing arbitrary Agent-controlled timeout values.
- Added aggregate Language-service runtime telemetry for service/process/request/document/diagnostic/stderr retention without logging source contents or paths.

### Changed

- Language services now retry one unexpected server crash, enter a bounded cooldown after repeated crashes, and invalidate only affected services when the effective server-definition fingerprint changes.
- Language-service lifecycle now distinguishes truly idle services from cancellation-ignoring requests, evicts only the least-recently-used safe idle service at capacity, shares one service across logical workspaces on the same physical project, and releases managed-worktree services before finalization.
- Idle shutdown and repeated open/query/config/crash cycles now explicitly release and bound server processes, synchronized documents, diagnostic snapshots, request state, stderr tails, and service counts.

## [0.4.4] - 2026-08-11

### Added

- Added `code.intelligence` `diagnostics` with one normalized Agent-facing contract for traditional push diagnostics and LSP 3.17 pull diagnostics.
- Added bounded latest Diagnostic snapshots with per-document freshness/version metadata, replacement/clear semantics, and no historical accumulation.

### Changed

- Pull diagnostics are preferred when a Language server advertises `diagnosticProvider`; ForgeRelay sends the previous `resultId`, handles `unchanged` reports, and keeps pull state independent from asynchronous push snapshots on mixed-capability servers.
- Diagnostic collections reuse the 100 default / 1000 hard request limit while runtime caches independently bound document count and retained diagnostics per document. Filesystem synchronization makes stale push snapshots explicit and pull reports fresh against the synchronized document version.

## [0.4.3] - 2026-08-11

### Added

- Added `documentSymbols` code intelligence with hierarchy-preserving normalization for LSP `DocumentSymbol` trees and flat handling for legacy `SymbolInformation` responses.
- Added bounded `workspaceSymbols` semantic search over one selected Language service, with normalized flat symbol metadata and External location handling.

### Changed

- Symbol collection limits reuse the 100 default / 1000 hard maximum budget. Document-symbol limits count tree nodes while preserving required ancestors; workspace-symbol results expose `returned`, `truncated`, and known `total` like references.
- Workspace-symbol requests use a workspace-relative `path` to select and synchronize the Language project/service before applying the project-wide `query`; ForgeRelay does not silently merge nested Language services.

## [0.4.2] - 2026-08-11

### Added

- Added bounded `code.intelligence` `references` support through the shared Language-service path, using the same normalized location contract as definition results.

### Changed

- References default to 100 returned locations, accept an explicit limit up to 1000, and report `returned`, `truncated`, and the real `total` when the complete Language-server response is known.
- Shared semantic-location normalization now preserves External code location metadata for both definition and references without expanding ForgeRelay file authority.
- Split Language-service management from the protocol runtime so later code-intelligence operations can grow without concentrating lifecycle and request logic in one module.

## [0.4.1] - 2026-08-11

### Added

- Added `code.intelligence` `hover` support through the same shared Language-service and filesystem synchronization path as definition lookup.

### Changed

- Hover responses now normalize Markdown/plaintext `MarkupContent` and supported legacy `MarkedString` payloads into a stable Agent-facing `contents` value with optional language and normalized range metadata.
- Language Servers that do not advertise hover return `code.operation_unsupported` without invalidating the shared Language service.

## [0.4.0] - 2026-08-11

### Added

- Added `code.intelligence` as a Capability Gateway-only LSP code-intelligence surface. ForgeRelay 0.4.0 ships the first complete `definition` tracer bullet without changing the canonical nine Core MCP tools.
- Added Language-server definitions with project (`.forgerelay/language-servers.json`), global (`~/.forgerelay/config.json`), and built-in discovery precedence. Common built-ins cover TypeScript/JavaScript, Pyright, rust-analyzer, gopls, and clangd when those executables are already installed.
- Added a deterministic child-process fake LSP server and MCP-level regression seam covering initialize/shutdown, document synchronization, definition normalization, shared Language-service identity, capacity limits, and server-initiated edit rejection.

### Changed

- Code-intelligence positions use ForgeRelay's 1-based line and Unicode code-point column contract and are converted internally to the position encoding negotiated with the Language Server.
- Language services are shared by canonical Language project root plus effective server-definition fingerprint rather than logical workspace ID, remain capacity/idle bounded, and use structured no-shell process launch over Microsoft's `vscode-jsonrpc` / `vscode-languageserver-protocol` substrate.
- Language-server configuration can explicitly disable built-in discovery; nested Language projects resolve by walking ancestors of the requested source path instead of recursively scanning the Workspace.

### Fixed

- External LSP definition targets are marked as informational external locations without expanding ForgeRelay file-read authority, including symlink-escape protection and canonical Workspace-root handling.
- Language-server startup failure/timeout, unsupported operations, invalid positions, configuration ambiguity, capacity exhaustion, and other policy failures now use stable ForgeRelay `code.*` errors instead of leaking raw JSON-RPC failures.

## [0.3.7] - 2026-08-10

### Added

- Added debug-only runtime resource telemetry for RSS/V8 heap, MCP transport count, running/completed process counts, cached workspaces, and review checkpoint state so long-running deployments can identify which resource class is growing.

### Changed

- Background `bash` completion state is now retained for at most five minutes, completed process handles are released immediately, completed notices are globally bounded, active processes have a global concurrency budget, and per-process retained output is smaller. High-output head/tail truncation no longer materializes whole strings as Unicode code-point arrays, sharply reducing transient heap growth and GC pressure.
- Abandoned MCP transport sessions and in-memory review checkpoint states now have hard capacity limits. Review state is also released when its logical workspace closes, while persisted Git checkpoint refs remain available for reconstruction.
- Workspace instruction discovery is now bounded and demand-driven: `open_workspace` scans only the workspace root and direct child directories, while deeper `AGENTS.md` / `CLAUDE.md` files are discovered along paths as the Agent first accesses them. Reads surface newly discovered instructions inline; mutation and shell calls stop before side effects and require a retry after newly discovered local instructions are applied.
- Workspace/session activity timestamps now use a small in-process write-behind cache. Hot `lastUsedAt` touches are coalesced and flushed to SQLite in one transaction at most every five minutes, with an explicit final flush during normal shutdown; semantic create/close/status writes remain immediate.

### Fixed

- Expired, never-redeemed OAuth authorization codes are opportunistically evicted and cleared on provider shutdown instead of remaining in memory for the lifetime of the server.

## [0.3.6] - 2026-08-10

### Added

- `open_workspace(action="list")` now provides paginated logical-workspace inventory without adding a tenth Core tool. Inventory entries include a compact `project/workspaceId` label, persisted status, derived lifecycle state, checkout/worktree backing metadata, creation/last-used timestamps, idle duration, root validity, current-conversation selection, and filters for workspace ID, status, state, mode, root, and stale-only views.

### Changed

- Workspace bootstrap context is now deduplicated by conversation scope, canonical workspace target, and a content fingerprint instead of by logical `workspaceId`. `context="auto"` remains the default, `context="full"` forces a refresh, and `context="none"` opens or resumes a workspace without returning the full AGENTS/Skills/guide/profile bootstrap.
- Context-delivery state is persisted independently from logical-workspace selection, so switching or closing one logical handle does not make the same conversation forget already-delivered project context. Changes to loaded instruction contents or relevant Skill, guide, profile, diagnostic, or nested-instruction metadata change the fingerprint and cause `auto` to deliver the refreshed context again.
- Workspace inventory is read-only with respect to workspace activity timestamps and runs the existing idle-session GC before listing. Persisted `status="active"` continues to mean the session has not been explicitly closed, while the derived `state` distinguishes currently active, stale-but-valid, invalid/missing-root, and closed records.

## [0.3.5] - 2026-08-10

### Changed

- Regular `minimal` and `full` MCP modes now expose the same canonical 9-tool surface: `open_workspace`, `capability`, `close_workspace`, `read`, `write`, `edit`, `rename`, `delete`, and `bash`. Search and directory inspection use shell commands through `bash`; `full` remains only as a configuration-compatibility value.
- `review.changes` and `artifact.download` are now Capability Gateway-only workflows. Their dedicated top-level compatibility aliases have been removed, while review cards identify themselves as `capability` results with `capabilityName="review.changes"`.
- Capability fingerprints now report semantic runtime capabilities such as `review.changes` instead of implementation-shaped search/review tool names, and current Guides/docs/bootstrap instructions use the final Core Surface + Capability Gateway model.

### Removed

- Removed the regular dedicated `grep`, `glob`, `ls`, aggregate-review, and native-artifact MCP adapters after their canonical workflows moved to `bash` or the Capability Gateway.

### Fixed

- Successful `report: true` lifecycle Hook reports are now mirrored into the model-readable structured result as well as MCP text content, so Hosts that surface only structured tool results still expose the Hook outcome to the Agent.

## [0.3.4] - 2026-08-10

### Changed

- Regular MCP tool modes now use one `bash` interface for both command start and long-process interaction. `action="run"` preserves normal shell execution while `action="process"` polls/waits, writes input, resizes PTYs, or interrupts an existing workspace-owned `processId`; top-level `write_stdin` is no longer exposed in regular modes.
- `close_workspace` is now the single public Workspace close operation. Checkout-backed workspaces release their logical handle, while managed-worktree-backed workspaces require `commitMessage` and run the existing Hook/commit/fast-forward/cleanup lifecycle; top-level `close_worktree` is no longer exposed.
- Shell/process and managed-worktree Capability Guides, Host instructions, configuration docs, debugging acceptance, and workflow docs now use the unified process and Workspace lifecycle model.

## [0.3.3] - 2026-08-10

### Added

- Added `review.changes` and `artifact.download` as registered Capability Gateway actions. Review preserves the existing Git-backed checkpoint and diff-card metadata; native artifact ingress preserves Host-native file transport, workspace-relative no-overwrite publication, size limits, and `AfterFileChange` lifecycle reporting.

### Changed

- The Capability catalog now advertises only capabilities that are actually available in the current runtime. Explicit calls to known-but-disabled capabilities still return stable `capability_unavailable` diagnostics.
- `show_changes` and `download_artifact` remain compatibility aliases for the 0.3.3 migration window, but the artifacts/review guide now treats the Capability Gateway as the canonical Agent workflow.

## [0.3.2] - 2026-08-10

### Added

- Added a ForgeRelay-owned Capability Registry and the single `capability` MCP gateway with `describe` / `run`, stable dotted names, runtime availability, validated input contracts, guide metadata, and stable diagnostic error codes.
- `open_workspace` now returns a lightweight Capability catalog on every open. The first tracer capability, `hooks.check`, validates active global/project Hook configuration without requiring Agents to route through shell or the CLI.

### Changed

- Server instructions now direct Agents to use the Capability catalog for low-frequency actions, describing and reading only an unfamiliar capability's advertised guide before first use instead of preloading all low-frequency instructions.

## [0.3.1] - 2026-08-10

### Changed

- Release-tag Hooks now treat `commandRegex` as a command extractor as well as a filter: a matching substring becomes Hook `payload.command`, while a different full shell request is preserved as `payload.originalCommand`. This lets stable tag pushes trigger local release gates even when an Agent wraps them in a compound shell command.
- GitHub Release pages now use the matching `CHANGELOG.md` version section as their release notes instead of relying only on generated compare notes.

### Fixed

- MCP App resources now advertise a unique `_meta.ui.domain` derived from the resolved public deployment origin while preserving existing CSP, content-hashed template identity, and legacy/historical compatibility resources.
- `forgerelay doctor` now reports the resolved MCP runtime shape, including public base URL, tool/widget modes, proxy trust, and optional artifact/subagent/Skill capability switches.

## [0.3.0] - 2026-08-10

### Added

- `open_workspace` now reports a lightweight ForgeRelay version/capability fingerprint on every open, allowing Agents to distinguish a stale Host tool-schema snapshot from a missing server capability.
- ForgeRelay-owned capability guides can be loaded explicitly with the normal `read` tool. Built-in guides cover lifecycle Hooks, managed worktrees, subagents, artifact/change review, Host/OAuth/MCP App integration, and long-running shell/PTY/process behavior; optional guides are advertised only when their feature is enabled.

### Changed

- MCP bootstrap context now keeps low-frequency operational detail out of server instructions while `tools/list` remains the source of truth for the real callable tool surface. Artifact/review feature flags no longer inflate the core instruction payload.
- New setups no longer auto-seed or auto-inject the historical bundled `subagent-delegation` Skill; ForgeRelay's own subagent workflow is documented by the on-demand `subagents` capability guide. Existing user-authored or previously seeded Skills remain supported.
- Shell capability instructions now explicitly permit persistent external device or hardware mutations only when the user's current request asks for the actual device-changing operation; checks, audits, probes, backups, verification, dry-runs, and build-only requests do not implicitly authorize a later hardware write.

### Fixed

- Loopback deployments behind a public tunnel/reverse proxy now trust exactly one upstream proxy hop by default, preventing MCP SDK OAuth rate limiting from emitting `ERR_ERL_UNEXPECTED_X_FORWARDED_FOR`; explicit proxy trust also no longer maps to Express's unsafe blanket `trust proxy = true` mode.
- Local checkout builds now restore the executable bit on `dist/cli.js`, so `npm run build && npm install -g .` produces a runnable `forgerelay` command on POSIX systems.

## [0.2.6] - 2026-08-10

### Changed

- Running shell commands now expose canonical `processId` handles; `write_stdin` accepts `processId`, while the former process `sessionId` remains a deprecated compatibility alias throughout 0.2.x.
- ForgeRelay now names protocol-level MCP state as a transport session in internal/debug terminology. Workspace identity remains `workspaceId`, one-request tracing remains `requestId`, and third-party provider session identifiers are unchanged.
- Process elapsed time now uses a monotonic clock, preventing negative `wallTimeMs` values when the operating-system wall clock is adjusted while a long-running command or release Hook is executing.

## [0.2.5] - 2026-08-10

### Changed

- Human-facing `pretty` logs are workspace-first: normal tool and hook lines no longer show transient MCP transport session IDs, MCP session create/close lifecycle events are debug-only, and project names receive stable per-project terminal colors while the logical `ws_...` identifier remains visible.
- MCP App tool metadata now uses a content-hashed UI resource URI derived from the built JavaScript/CSS, advertises both `model` and `app` visibility, and includes the ChatGPT `openai/outputTemplate` compatibility alias. Legacy `ui://forgerelay/workspace-app.html` and historical `workspace-app-*.html` pointers continue to resolve to the current template so stale ChatGPT metadata snapshots do not fail with a missing resource. Debug logs now distinguish current, legacy, and historical template reads, and real acceptance exercises current/compatibility resources plus the referenced JavaScript asset.
- `~/...` paths are expanded before allowed-root resolution, so advertised skills rendered with home-relative paths can be read directly instead of being interpreted as a literal `~` directory under the workspace.
- Successful MCP session shutdown and idle-cleanup lifecycle logs moved to `debug`; individual session close failures remain visible as warnings.

## [0.2.4] - 2026-08-09

### Added

- Conversation-scoped logical workspace handles: the same conversation keeps a stable `workspaceId`, different conversations normally receive separate IDs for the same physical checkout/worktree, `open_workspace` can explicitly resume a known ID or allocate a user-requested fresh logical handle, and workspaces idle for more than two days are reported for user-directed resumption or cleanup.
- `close_workspace` releases a logical workspace handle without deleting checkout files; the last handle anchoring a physical worktree remains protected for `close_worktree`.

### Changed

- `bash` now uses ForgeRelay's process-session runtime instead of the Pi bash executor. It waits in the foreground for at most 300 seconds and, if still running, returns a `sessionId` without killing the process. `write_stdin` is available in regular tool modes to poll, wait, interact, or interrupt, and asynchronous completion is delivered once on a later tool result for the same workspace ID.

### Security

- Background-process ownership and completion delivery are scoped to the logical `workspaceId`; logical workspace cleanup is refused while that ID owns a running or unconsumed process completion, and idle-session scanning does not refresh stale activity timestamps.

## [0.2.3] - 2026-08-09

### Changed

- Shell tools no longer carry a blanket prohibition against commands that modify files. `bash` and Codex `exec_command` may update ordinary project files when that is a natural part of the user's requested development task, including package managers, generators, and formatters.

### Security

- The Agent shell contract continues to prohibit mutation of security- or privilege-sensitive operating-system files and credential material such as `/etc/sudoers`, `/etc/passwd`, `/etc/shadow`, authentication policy, and SSH private keys; configuration-file changes through shell require an explicit user request.

## [0.2.2] - 2026-08-09

### Added

- First-class `rename` and `delete` MCP tools for files and directories in workspace or OS-temp file roots, including direct availability in minimal, full, and Codex tool modes.

### Security

- `rename` validates both source and destination canonical roots and refuses existing destinations; `delete` refuses allowed roots themselves and requires explicit `recursive: true` for non-empty directory trees.

## [0.2.1] - 2026-08-09

### Changed

- Local console logging now defaults to a compact Loguru-style `pretty` format focused on Agent operations: short timestamps, workspace/session context, tool or Hook action, target, and `ok`/`error` or shell exit status. HTTP request logging is off by default in human mode, while explicit `json` mode keeps the previous request-on and shell-command-off machine defaults.

### Fixed

- File and search tools can access and modify files in the operating system temporary directory without making that directory an implicit workspace root; Codex `apply_patch` supports absolute OS-temp paths while workspace patch paths remain relative.

### Security

- 文件工具在 workspace 与 OS temp 边界内都会校验 canonical path，阻止通过 symlink 跳转到任意文件系统位置；shell cwd 与 workspace-open allowed roots 不随 temp 文件访问而扩大。

## [0.2.0] - 2026-08-09

### Added

- A checked-in `127.0.0.1:7677` local debug environment with reproducible OAuth/MCP acceptance scripts, isolated runtime state, and Hooks v1 lifecycle recording.
- 用户或 Agent 可写的生命周期 Hook，覆盖 workspace、MCP tool、明确文件变更、managed-worktree close 与本地 subagent 生命周期。
- 首选的一 Hook 一文件配置：全局 `hooks/<hook-name>.json` 与项目 `.forgerelay/hooks/<hook-name>.json` 自动组合，文件名直接作为 Hook 名并按文件名稳定排序；旧 inline/聚合格式继续兼容。
- 独立 Hook 的 `event + matcher + command`、bounded timeout 与 `report` 配置；可报告结果进入 Agent 可见返回，阻断失败始终可见。
- 只读的 `forgerelay hooks list` / `hooks check` CLI，用于查看实际加载规则和在不执行 Hook 的情况下校验全局/项目配置。
- `BeforeTool` 与 `BeforeWorktreeClose` 阻断语义，以及不会伪装回滚已完成操作的 observational after-events。
- 通过 `FORGERELAY_HOOK_*` 和 workspace 环境变量提供生命周期上下文，同时避免暴露 native-file credentials 或 subagent prompts。
- 异步 subagent Hook report 的 session 持久化与 `agents show` 展示。

### Fixed

- MCP `initialize` now reports the package version from `package.json` instead of a stale hardcoded `0.1.0` server version.
- Hook commands on Windows preserve quoted arguments when executed through `cmd.exe`, fixing release-gate and other Hook commands that reference absolute paths.

### Security

- 项目 Hook 作为 allowed-root 内项目执行约定自动生效，不需要批准；Hook 文件只能声明生命周期规则，不能扩大 allowed roots、修改认证配置或覆盖全局规则。
- 无效项目 Hook 配置会作为 Agent 可见 diagnostic 返回，同时保持工具可用；独立目录中的坏文件会被跳过，其他有效 Hook 继续加载，避免 Agent 因写坏单个规则而无法修复。

## [0.1.1] - 2026-08-09

### Changed

- GitHub CI is now release-only: ordinary branch pushes, pull-request updates, and manual dispatches do not start cloud CI; the reusable CI workflow is invoked only by the stable `vX.Y.Z` tag release workflow.
- Release automation now triggers only for stable `vX.Y.Z` version tags, waits for cloud CI to pass, then publishes; ordinary branch pushes never enter the CI or publication workflows.
- Global system instructions now come from exactly one configured file, defaulting to `~/.agents/AGENTS.md`; `FORGERELAY_AGENT_DIR` remains a skill-compatibility path rather than an instruction source.

### Fixed

- Symbolic-link system instruction entries now follow their configured target even when the canonical source lives outside the runtime instruction directory.
- Project instruction aliases that resolve to the same file are loaded once, preventing duplicate `AGENTS.md` context on case-insensitive filesystems such as default macOS and Windows checkouts.

## [0.1.0] - 2026-08-09

### Added

- Initial ForgeRelay release, independently maintained by Akira-TL and based on the MIT-licensed DevSpace project by Waishnav.
- Reusable workspace identity based on the actual checkout or worktree directory rather than request or conversation identity.
- Branch-backed managed worktrees with explicit source, target-branch, and branch metadata.
- `close_worktree` lifecycle that commits remaining worktree changes, requires safe fast-forward integration, and cleans up the managed worktree and branch.
- Persistent worktree branch and target-branch metadata in the workspace store.
- Local coding-agent profiles and provider adapters for Codex, Claude, OpenCode, Pi, Cursor, and Copilot integrations already supported by the runtime.
- Tag-triggered GitHub Actions publishing for npm and GitHub Releases.
- Release metadata validation, package inspection, attribution checks, and standard SemVer release helpers.
- `NOTICE.md` and release-time attribution checks preserving the upstream MIT copyright and provenance.

### Changed

- Product identity is now ForgeRelay, published as `@akira-tl/forgerelay` with the `forgerelay` CLI.
- Versioning now follows independent stable SemVer beginning at `0.1.0` instead of the temporary `X.Y.Z-akira.N` fork version format.
- New managed worktrees use dedicated `forgerelay/*` branches instead of detached HEADs or the earlier `devspace/*` prefix.
- Worktree creation is reserved for explicitly requested isolated or parallel work; ordinary work continues in the user's checkout.
- New configuration prefers `FORGERELAY_*` variables and `~/.forgerelay` while retaining legacy DevSpace configuration compatibility.
- New default state and worktree directories use ForgeRelay naming when no legacy state needs to be reused.
- MCP lifecycle instructions direct agents to reuse directory workspaces and close completed managed worktrees safely.
- Project file modifications are directed through dedicated edit/write capabilities rather than shell-based file mutation.

### Compatibility

- Existing `DEVSPACE_*` environment variables remain accepted as fallbacks while `FORGERELAY_*` takes precedence.
- Existing `~/.devspace` configuration is reused automatically when `~/.forgerelay` does not yet exist.
- Existing DevSpace state directories and managed worktree metadata remain readable so upgrades do not orphan active work.
- Legacy internal persistence identifiers such as the existing SQLite schema names and review Git refs are intentionally retained where renaming would break stored state.
- Existing `@akira-tl/devspace` and upstream `@waishnav/devspace` install paths remain recognized by Pi PATH cleanup logic.

### Fixed

- Reopening the same directory no longer creates a different workspace solely because the request came from another conversation.
- Worktree reuse resolves the actual target branch instead of treating the string `HEAD` as a stable reuse identity.
- Managed worktree close refuses dirty, wrong-branch, or diverged source checkouts instead of putting the source checkout into a merge-conflict state.
- Pi subagent PATH handling correctly removes ForgeRelay's own `node_modules/.bin` entry after the package rename.
