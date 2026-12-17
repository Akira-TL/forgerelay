# 外部 provider 会话（External Provider Session）实现说明

本文记录 ADR-0010 在代码中的落点，供后续实现读取、投递、绑定、停止等操作时沿用。术语以 `CONTEXT.md` 为准。

## 模块划分

| 位置 | 职责 |
| --- | --- |
| `src/subagents/providers/external/external-sessions.ts` | 提供方适配器契约中的外部会话能力，以及 `off` / `read` / `write` 访问级别类型。 |
| `src/subagents/providers/adapters/claude/claude-external-sessions.ts` | Claude Code 的发现、持有状态判定、会话记录读取、投递入口与后台会话停止。 |
| `src/subagents/providers/adapters/claude/claude-inbox-delivery.ts` | Claude Code 收件套接字的消息帧、`peerProtocol` 版本门控与写入结果判定。 |
| `src/subagents/providers/adapters/opencode/opencode-external-sessions.ts` | OpenCode 的会话列表读取与 Workspace 归属筛选；持有状态无法判定时拒绝。 |
| `src/subagents/providers/adapters/codex/codex-external-sessions.ts` | Codex 的发现、持有状态判定与 `codex queue` 投递。 |
| `src/subagents/providers/adapters/codex/codex-writer-lock.ts` | Codex 线程写锁的只读预检：解析 `CODEX_HOME` 与锁文件路径，读取 `/proc/locks` 比对 inode，以及 Codex 版本前提。 |
| `src/subagents/providers/adapters/codex/codex-app-server.ts` | 经 `codex app-server proxy` 连接本机 Codex app-server 守护进程的最小 JSON-RPC 客户端（WebSocket 帧编解码）。 |
| `src/subagents/sessions/external/external-session-schema.ts` | `subagent.session` 上外部会话操作的输入 schema 与类型守卫。 |
| `src/subagents/sessions/external/external-sessions.ts` | 核心策略：访问级别门控、不支持判定、Workspace 归属过滤、结果形状；按操作分发。 |
| `src/subagents/sessions/external/operations/deliver.ts` | 投递操作的核心处理：目标归属与持有判定、错误映射、结果形状。 |
| `src/subagents/sessions/external/operations/binding.ts` | 绑定操作，以及已绑定 Subagent Session 续接前的持有状态复查。 |
| `src/subagents/sessions/external/operations/stop.ts` | 停止操作的核心处理：目标归属与持有判定、错误映射、结果形状。 |
| `src/subagents/sessions/external/operations/record.ts` | 会话记录读取：摘要与全文的上限、内容规范化、Workspace 归属判定、结果形状。 |
| `src/subagents/sessions/external/workspace-containment.ts` | 按真实路径判断会话工作目录是否位于 Workspace 内。 |
| `src/subagents/sessions/capability/capability.ts` | 外部会话操作交给上面的核心模块；`resume` 前对已绑定的 Session 调用持有状态复查。 |
| `src/subagents/sessions/mcp/audit.ts` | 外部会话操作的 Activity 审计摘要。 |

核心模块不出现提供方名称、命令或文件格式；提供方机制只在适配器中。`src/subagents/providers/external/boundaries.test.ts` 检查核心模块不含提供方名称，并检查 `@anthropic-ai/claude-agent-sdk` 只被 Claude 适配器导入。核心侧新增的外部会话模块放在 `src/subagents/sessions/external/` 下。新增外部会话操作时，在 schema 模块加输入、在核心模块加处理，`capability.ts` 与 `capability-registry.ts` 无需再改。

## 适配器契约

`SubagentProviderAdapter.externalSessions` 是可选的 `ExternalProviderSessionCapability`，其中五个部分分别可选：

- `discover`：列出与给定 Workspace 相关的会话，返回每个会话的提供方会话 ID、工作目录、名称、持有状态与忙闲状态。只能列出其中一部分时（例如列出未被持有会话所需的组件缺失），返回已列出的会话并附 `incomplete: { reason }`，不得悄悄返回不完整的列表；`incomplete` 只用于说明未被持有的会话列不全，被持有的会话必须完整列出，否则应按持有状态无法判定处理；
- `holderStatus`：判定单个会话当前是否被持有、是否忙；绑定与已绑定 Session 的续接都依赖它；
- `readRecord`：按提供方会话 ID 读取会话记录，返回工作目录、标题、创建与更新时间、记录条目总数，以及最近的至多 `maxEntries` 条条目；会话不存在时返回 `undefined`；当前环境无法读取任何记录（例如所需组件未安装）时抛出 `ExternalProviderSessionUnsupportedError` 并写明原因，不得返回 `undefined`。条目沿用 Subagent Run 事件的形状（`message`、`tool_call`、`tool_result`、`error`），另带可选的时间 `at`；
- `deliver`：向被持有的会话投递一条消息，返回 `delivered`、`held`、`refused` 或 `unsupported`，可附提供方原因与投递后观察到的持有状态；
- `stop`：停止一个被持有的会话，返回 `stopped` 或 `unsupported`，可附提供方原因与停止后观察到的持有状态。提供方对该会话没有公开停止接口时返回 `unsupported`，不抛错；停止命令本身失败时抛出原始错误。停止不得删除提供方的会话或会话记录。

`SubagentProviderAdapter.run` 续接一个提供方会话时，若提供方以原子方式拒绝了这次续接、理由是该会话已有别的写入者，适配器抛出与提供方无关的 `SubagentProviderSessionHeldError`（`src/subagents/providers/contract.ts`）。适配器只在能可靠识别提供方的冲突输出时这样做，其他失败照常抛出原始错误。

核心按“部分是否存在”判定支持与否，缺失时返回 `subagent.external_session_unsupported`，不返回空列表。适配器无法判定持有状态时抛出 `ExternalProviderSessionHolderUnknownError`，核心转换为 `subagent.external_session_holder_unknown` 并拒绝操作；投递时目标已不被任何进程持有，适配器抛出 `ExternalProviderSessionNotHeldError`，核心转换为 `subagent.external_session_not_held`，错误信息附带适配器给出的原因；`readRecord` 抛出 `ExternalProviderSessionUnsupportedError` 时，核心转换为 `subagent.external_session_unsupported`，错误信息附带适配器给出的原因。

## 访问级别

用户配置 `externalProviderSessions.<provider>` 取 `off`（默认）、`read`、`write`，`write` 包含 `read`。核心先判定提供方是否支持该操作，再判定访问级别；级别不足时返回 `subagent.external_session_disabled`，错误信息写明需要修改的配置键。该设置只来自用户级配置，修改后需重启。

## 发现操作

`subagent.session` 的 `discover` 操作需要 `provider` 参数，按次只查询一个提供方。

- Workspace 归属由核心判定：会话工作目录与 Workspace 根目录都先解析真实路径，再做包含判断，因此同名前缀目录和指向 Workspace 外部的符号链接都会被排除。在复合 Workspace 上调用时必须指定成员，调用路由到该成员 Workspace，按成员各自判定。
- 持有与忙闲状态每次调用都向适配器重新取得，只出现在返回结果中，不写入 Subagent Session 记录，也不创建 Subagent Session。
- 每次调用（包括被拒绝的调用）都作为一条 `capability` Activity 记录。请求摘要含 `operation` 与 `provider`；成功结果只记录提供方、访问级别以及每个会话的提供方会话 ID、持有状态和忙闲状态，不记录会话名称与工作目录。

返回结果中的 `status` 为 `busy`、`idle` 或 `unknown`；提供方给出其他状态值时为 `unknown`，原值放在 `providerStatus`。适配器报告列表不完整时，结果另带 `incomplete: { reason }`，`sessions` 中只有被持有的会话（以及适配器能列出的其他会话）。

## 投递操作

`subagent.session` 的 `deliver` 操作参数为 `provider`、`providerSessionId` 与 `message`（1 至 1,000,000 个字符，超限由输入 schema 以 `invalid_arguments` 拒绝），只在 `write` 级别可用。核心处理顺序：

1. 适配器缺少 `deliver` 或 `discover` 时返回 `subagent.external_session_unsupported`；
2. 访问级别低于 `write` 时返回 `subagent.external_session_disabled`；
3. 重新执行一次发现，目标不在结果中或工作目录不在当前 Workspace 内时返回 `subagent.external_session_not_found`；目标未被持有时返回 `subagent.external_session_not_held`。发现结果带 `incomplete` 且目标不在结果中时，由于被持有的会话总是完整列出，目标必然未被持有，返回 `subagent.external_session_not_held`；
4. 调用适配器投递，返回 `outcome`、提供方原因 `reason`（如有）与投递后观察到的 `observed`（`held`、`status`，以及必要时的 `providerStatus`）。

投递只是发送：不创建 Subagent Session，不创建 Subagent Run，结果中没有 Session 或 Run ID。对未被持有的会话不提供投递，也不以续接作为退路；ForgeRelay 不重试被扣留或被拒绝的消息。

每次调用（包括被拒绝的调用）记为一条 `capability` Activity。请求摘要含 `operation`、`provider`、`providerSessionId` 与 `messageLength`，不含消息正文；结果摘要含 `outcome`、`reason` 与观察到的 `held`、`status`。

## 绑定操作

`bind` 需要 `provider` 与 `providerSessionId`，可选 `target`、`model`、`thinking`。依次判定：

1. 适配器同时提供 `discover` 与 `holderStatus`，否则 `subagent.external_session_unsupported`；
2. 访问级别为 `write`，否则 `subagent.external_session_disabled`；
3. 提供方支持续接，否则 `subagent.continuation_unsupported`；
4. `target`（默认取 provider 名）解析到的 profile 或 provider 与 `provider` 一致，否则 `invalid_arguments`；
5. 没有任何 Subagent Session 已经以同一提供方和同一外部 ID 作为 `providerSessionId`（跨 Workspace 也算），否则 `subagent.external_session_already_bound`。这同样阻止把 ForgeRelay 自己 `start` 产生的提供方会话再绑定一次；
6. 通过 `discover` 找到该会话，且其工作目录按发现操作的规则位于当前 Workspace 内，否则 `subagent.external_session_not_found`。发现结果带 `incomplete` 且目标不在结果中时，返回 `subagent.external_session_unsupported`，错误信息附带 `incomplete.reason`：此时无法确认该会话是否存在，但能确定它不在被持有的会话中；
7. 发现结果与 `holderStatus` 都显示未被持有，否则 `subagent.external_session_held`；适配器无法判定时 `subagent.external_session_holder_unknown`。

全部满足后创建 idle 的 Subagent Session：`providerSessionId` 为外部 ID，`profileName`、`provider`、`model`、`thinking` 取自解析结果并在此后保持不变。绑定不启动 Subagent Run，也不注入 profile body：外部会话已有自己的上下文，`resume` 本来就不重新注入 profile body。

Subagent Session 记录用 `external_provider_session` 列（迁移 21）标记“由绑定产生”，公开结果中以 `externalProviderSessionId` 字段体现。持有状态不写入记录。

## 已绑定 Session 的生命周期

- `resume`：只在 Session 由绑定产生且没有 active Run 时复查。复查要求访问级别仍为 `write`、适配器提供 `holderStatus`，再向适配器取得当前持有状态；被持有返回 `subagent.external_session_held`，无法判定返回 `subagent.external_session_holder_unknown`，两者都不创建 Run、不改动 Session。有 active Run 时照旧返回 `subagent.busy`，不做持有判定，因为此时持有者可能正是 ForgeRelay 自己的执行。`start` 产生的 Session 不做复查。
- 执行：沿用普通 Subagent Run 的执行路径，提供方续接参数与权限由 ForgeRelay 的适配器与 profile 决定。提供方返回的会话 ID 与外部 ID 不同时，视为提供方派生了副本：该 Run 记为 `failed`，Session 的 `providerSessionId` 保持外部 ID 不变。
- 执行时被持有：续接前的复查只是时点快照，复查之后、执行之前其他进程仍可能续接该会话。提供方在执行时以写入冲突拒绝续接（适配器抛出 `SubagentProviderSessionHeldError`）时，该 Run 记为 `failed`，但与普通失败可区分：交付与完成记录带 `errorCode: "subagent.external_session_held"`，错误信息以 `subagent.external_session_held: ` 开头，`subagent_result` Activity 的结果中也带同一 `errorCode`。ForgeRelay 不重试、不派生副本，Session 的 `providerSessionId` 不变，对方释放后可以再次 `resume`。只对由绑定产生的 Session 这样标记；`start` 产生的 Session 遇到同样的冲突时按普通失败报告，错误信息仍保留提供方的冲突说明。
- `status`、`list`、`stop`：与普通 Session 相同；`stop` 只取消 ForgeRelay 自己的 active Run。
- `delete`：只删除 ForgeRelay 的 Session 记录与未领取的交付，不调用适配器，不触碰提供方的会话与记录；删除后可以再次绑定。

## 审计

`bind` 与各类拒绝都作为 `capability` Activity 记录：请求摘要含 `operation`、`provider`、`providerSessionId`；成功结果记录提供方、外部 ID 与 Session 摘要；拒绝记录错误码与错误信息。已绑定 Session 的 `resume` 拒绝同样以错误码出现在该次调用的 Activity 中。

## 停止操作

`subagent.session` 的 `stop_external` 操作参数为 `provider` 与 `providerSessionId`，只在 `write` 级别可用。

操作名不用 `stop`：`stop` 已是 Subagent Session 的操作，以 `sessionId` 取消 ForgeRelay 自己的 active Run，对已绑定的 Session 也是如此；外部会话的停止以提供方会话 ID 为对象，作用于另一个进程持有的会话，语义和授权级别都不同。若合用一个操作名并按参数区分，输入 schema 不再能按 `operation` 唯一判别，Host 也容易把两者混用。

核心处理顺序与投递相同：

1. 适配器缺少 `stop` 或 `discover` 时返回 `subagent.external_session_unsupported`；
2. 访问级别低于 `write` 时返回 `subagent.external_session_disabled`；
3. 重新执行一次发现，目标不在结果中或工作目录不在当前 Workspace 内时返回 `subagent.external_session_not_found`；目标未被持有时返回 `subagent.external_session_not_held`（发现结果带 `incomplete` 且目标不在结果中时同样如此）；无法判定持有状态时返回 `subagent.external_session_holder_unknown`；
4. 调用适配器停止，返回 `outcome`（`stopped` 或 `unsupported`）、提供方原因 `reason`（如有）与停止后观察到的 `observed`。适配器抛出的其他错误按 Capability 通用规则成为 `execution_failed`，错误信息保留提供方输出。

停止不创建 Subagent Session，不创建 Subagent Run，结果中没有 Session 或 Run ID；未被持有的会话不提供停止，应绑定后用 `stop` 管理 ForgeRelay 自己的执行。

每次调用（包括被拒绝和失败的调用）记为一条 `capability` Activity。请求摘要含 `operation`、`provider` 与 `providerSessionId`；结果摘要与投递相同，含 `outcome`、`reason` 与观察到的 `held`、`status`。

## 读取操作

`subagent.session` 的 `read` 操作需要 `provider` 与 `providerSessionId`，可选 `detail`（`summary` 默认，`full` 需显式给出）。`read` 与 `write` 级别可用，`off` 时拒绝。

- 读取不判定也不改变持有状态：不打开、不续接、不锁定会话，不创建 Subagent Session 或 Subagent Run。被持有与未被持有的会话都可以读取；持有状态由 `discover` 提供。
- 会话不存在，或记录中的工作目录不在当前 Workspace 内时，都返回 `subagent.external_session_not_found`，不透露 Workspace 外会话是否存在。
- 上限由核心决定（`EXTERNAL_PROVIDER_SESSION_RECORD_BOUNDS`），适配器只按 `maxEntries` 返回最近的条目：

  | `detail` | 最多条目 | 单条文本上限 | 条目总大小上限 | 工具调用输入与工具结果输出 |
  | --- | --- | --- | --- | --- |
  | `summary` | 20 | 1 KiB | 32 KiB | 只保留工具名、调用 ID 与是否出错 |
  | `full` | 1000 | 8 KiB | 256 KiB | 保留，单条 8 KiB |

  超过总大小上限时从最早的条目开始舍弃；结果中的 `omittedEntries` 为未返回的较早条目数，被截断的条目带 `truncated: true`，`bounds` 给出本次生效的条目数与总大小上限。
- 内容规范化：每个条目经过与 Subagent Run 事件相同的 `boundSubagentRunEvent` 处理，其中文本与载荷经过 Activity 审计使用的 `normalizeAuditValue`（转为 JSON 值、去掉函数与循环引用、日期转为 ISO 字符串），再按字节截断。ForgeRelay 目前没有识别并遮盖密钥或令牌的脱敏规则，`normalizeAuditValue` 也不做这类遮盖；会话记录中出现的密钥会原样返回给 Host。
- 每次调用（包括被拒绝的调用）都作为一条 `capability` Activity 记录。请求摘要含 `operation`、`provider`、`providerSessionId` 与 `detail`；成功结果只记录提供方、访问级别、提供方会话 ID、`detail` 与条目计数（总数、返回数、省略数），不记录标题、工作目录或任何条目内容。

## Claude Code

- 被持有的会话来自 `claude agents --json`（命令可用 `CLAUDE_COMMAND` 覆盖）。列表中的会话均视为被持有，`status` 直接对应 `busy` / `idle`。命令失败或输出不是 JSON 数组时，持有状态视为无法判定。
- 未被持有的会话通过 `@anthropic-ai/claude-agent-sdk` 的 `listSessions()` 取得：SDK 读取 `$CLAUDE_CONFIG_DIR/projects/`（默认 `~/.claude/projects/`）下全部项目目录中的会话元数据，其中的 `cwd` 是会话真实的工作目录。适配器只保留工作目录位于 Workspace 根目录（按原路径与真实路径两种形式比较）之内的会话，已出现在 `claude agents --json` 中的会话不重复列出；核心层随后再做一次真实路径包含判断。名称取用户用 `/rename` 设置的标题，`startedAt` 取会话首条记录的时间。
- 因为归属按会话记录中的 `cwd` 判定，不再依赖编码后的项目目录名：工作目录在子目录中的未持有会话可以列出，编码相同的不同路径（例如 `/a/b-c` 与 `/a/b/c`）不会互相混淆，超长路径的截断编码也不影响归属。
- SDK 从进程环境变量 `CLAUDE_CONFIG_DIR` 读取配置目录，不使用适配器构造时传入的环境对象；ForgeRelay 运行时两者相同。
- `listSessions()` 不带目录参数时会扫描所有项目目录，每个会话文件只读取头尾元数据。会话数量很多时发现会相应变慢。
- 会话记录通过 SDK 的 `getSessionInfo()` 与 `getSessionMessages()` 读取，不直接解析 JSONL。`getSessionInfo()` 提供工作目录、标题（用户设置的标题，否则为 SDK 给出的摘要，通常是首条提示）、创建时间与最后修改时间；没有工作目录的会话视为不存在。`getSessionMessages()` 按会话链返回用户与助手消息，适配器用与 Subagent Run 事件相同的 `normalizeClaudeStreamRecord` 转成条目，并带上消息的 `timestamp`。提供方会话 ID 不是 UUID 时直接视为不存在，不交给 SDK。
- SDK 读取会话时总是读取并解析整个会话文件，`maxEntries` 只限制返回给核心的条目数，不限制读取量。
- `@anthropic-ai/claude-agent-sdk` 只在 Claude 适配器中按需动态导入；`src/subagents/providers/external/boundaries.test.ts` 断言其他源码文件都不导入它，且任何文件都不以静态方式（`import ... from`）在运行时加载它。该包通过可选依赖附带各平台的 Claude Code 可执行文件（linux-x64 约 303 MB）；`listSessions()`、`getSessionInfo()`、`getSessionMessages()` 直接读取会话文件，不需要启动它。

### 可选的 Claude Agent SDK

`@anthropic-ai/claude-agent-sdk` 是可选 peer 依赖（`peerDependencies` 加 `peerDependenciesMeta.optional`），安装 ForgeRelay 时默认不安装。本仓库的开发与测试通过 `devDependencies` 安装它。需要下列能力的用户自行把它安装到 ForgeRelay 能解析到的位置，然后重启 ForgeRelay：

- 全局安装的 ForgeRelay：`npm install -g @anthropic-ai/claude-agent-sdk`。Node 从 ForgeRelay 包目录逐级向上查找 `node_modules`，会找到同一全局前缀下的这个包；
- 通过 `npx` 运行：`npx -p @akira-tl/forgerelay -p @anthropic-ai/claude-agent-sdk forgerelay serve`，两个包装进同一个临时目录；
- 作为项目依赖安装：在同一项目中 `npm install @anthropic-ai/claude-agent-sdk`。

动态导入失败、错误码为 `ERR_MODULE_NOT_FOUND`（或 `MODULE_NOT_FOUND`）且错误信息指向 `'@anthropic-ai/claude-agent-sdk'` 本身时，适配器认定为“未安装”。SDK 已安装但其内部依赖缺失、或 SDK 运行时抛出的其他错误，仍作为原始错误报告。适配器通过构造参数接受 SDK 加载函数，测试据此模拟未安装，而不卸载这个包。

未安装时各操作的行为：

| 操作 | 行为 |
| --- | --- |
| `discover` | 仍通过 `claude agents --json` 列出被持有的会话；结果带 `incomplete.reason`，说明未被持有的会话无法列出以及需要安装的包。 |
| `read` | 对任何会话（被持有或未被持有）都返回 `subagent.external_session_unsupported`，错误信息写明需要安装 `@anthropic-ai/claude-agent-sdk`；不返回 `subagent.external_session_not_found`。 |
| `bind` | 被持有的会话照常返回 `subagent.external_session_held`；不在被持有会话中的 ID 返回 `subagent.external_session_unsupported` 并附原因，不返回 `subagent.external_session_not_found`。 |
| `deliver`、`stop_external` | 不依赖 SDK，行为不变；不在被持有会话中的 ID 返回 `subagent.external_session_not_held`。 |
| 已绑定 Session 的 `resume` 复查 | 只用 `claude agents --json`，不依赖 SDK。 |

### 投递

- 目标会话的进程 ID 来自 `claude agents --json`；不在列表中时视为未被持有。随后读取 `$CLAUDE_CONFIG_DIR/sessions/<pid>.json`（默认 `~/.claude/sessions/`）中的 `sessionId`、`peerProtocol` 与 `messagingSocketPath`。不读取同目录下的 `.key` 文件，也不读取 `CLAUDE_CODE_MESSAGING_TOKEN`。
- 以下情形返回 `unsupported` 并给出原因，不写入任何内容：原生 Windows（收件套接字要求认证行，令牌只导出给会话自己的子进程）；列表未给出进程 ID；进程记录缺失、不是 JSON 对象或属于另一个会话；`peerProtocol` 不在已验证版本中（目前只有 `1`）；没有 `messagingSocketPath`；编码后的消息行超过 Claude Code 收件行上限 1,048,576 个字符；套接字无法连接。
- 写入的内容是一行 `{"type":"user","session_id":"<目标会话 ID>","message":{"role":"user","content":"<文本>"}}` 加换行。不发送认证行、发送方权限类别（`from_mode`）、回复地址（`from`）或消息 ID。该帧格式没有官方文档，依据见 `docs/reference/research/2026-12-external-provider-sessions.md` R2，因此由 `peerProtocol` 门控。
- 写入后在连接上等待 250 ms。期间收件端关闭连接（例如要求认证或行超长）时报告 `refused`，原因中附带收件端回传的内容（如有）；否则结束连接并报告 `delivered`。
- **`delivered` 表示消息已写入会话的收件套接字，不表示会话已经处理它。** 从 Claude Code 2.1.311 可执行文件中的实现看，收件端不在这条连接上回传处理结果，扣留、拒绝、过期等状态只发往发送方自己的回复地址，而 ForgeRelay 没有回复地址。因此 `delivered` 的消息仍可能被会话的入站控制扣留（绕过权限模式下等待用户批准，`dialogExpiry` 后丢弃）、被 `crossSessionInbound: refuse` 拒绝，或因队列已满被丢弃。Claude Code 适配器目前不会报告 `held`。是否已处理需读取会话记录或观察状态回到空闲。
- 投递后再执行一次 `claude agents --json` 得到 `observed`；此次查询失败时省略 `observed`，不影响投递结果。

### 停止

- 依据 Claude Code 官方文档：`claude agents --json` 的每个条目都有 `kind`，取值为 `interactive` 或 `background`；后台会话另有短 ID 字段 `id`，可用于 `claude attach`、`claude logs` 与 `claude stop`（[agent view](https://code.claude.com/docs/en/agent-view.md) 的 “Manage sessions from the shell” 一节）；CLI 参考把 `claude stop <id>` 说明为 “Stop a background session”（[CLI reference](https://code.claude.com/docs/en/cli-reference.md)）。交互式会话没有 `id`，也没有其他公开停止接口。
- 适配器先执行 `claude agents --json`：目标不在列表中时抛出 `ExternalProviderSessionNotHeldError`；`kind` 不是 `background`（包括缺失）时返回 `unsupported`；`id` 缺失或不是以字母数字开头的 1 至 128 个字母数字、`_`、`-` 时也返回 `unsupported`，以免把异常取值当作命令选项传入。只有确认是后台会话才执行 `claude stop <id>`，宁可不停也不误停。
- 停止只调用 `claude stop`，不调用 `claude rm`、`claude kill` 或结束进程。官方文档说明 `stop` 后会话进入 stopped 状态，会话记录保留，仍可 `claude --resume` 或 `claude respawn`；`rm` 才会把会话移出列表（记录仍保留），ForgeRelay 不执行它。
- `claude stop` 退出码非零时，原始错误（含标准错误输出）交给核心，结果为 `execution_failed`，不报告 `stopped`。
- 成功后再执行一次 `claude agents --json` 得到 `observed`。默认列表不含已停止的后台会话，因此停止后通常观察到 `held: false`、`status: idle`；此次查询失败时省略 `observed`。
- 本机只观察到 `kind: interactive`，`background` 的取值与 `id` 字段以官方文档为准，尚未用真实后台会话验证。

## OpenCode

依据：本机 OpenCode 1.18.34 的 `--help` 与其可执行文件中打包的实现，未打开或改动任何真实会话。

- **会话列表。** `opencode session list --format json` 输出 JSON 数组，每项含 `id`、`title`、`updated`、`created`（毫秒时间戳）、`projectId` 与 `directory`（会话的工作目录）；没有会话时不输出任何内容。命令只列出当前目录所属 OpenCode 项目（Git 仓库按根提交识别，非 Git 目录归入全局项目）的根会话，不含子会话，按更新时间倒序，默认最多 100 条。适配器以 Workspace 根目录为工作目录执行 `opencode session list --format json --max-count 1000 --pure`（命令可用 `OPENCODE_COMMAND` 覆盖）：`--max-count` 放宽默认条数，`--pure` 不加载外部插件，避免列表命令触发插件副作用。随后按 `directory` 的原路径与真实路径保留位于 Workspace 内的会话。同一仓库的其他工作树中的会话也会出现在列表里，由这一步排除；Workspace 子目录中属于另一个 Git 仓库的会话不在列表里，不会被发现。
- **持有状态无法判定。** OpenCode 的会话忙闲状态（`SessionStatus`）只保存在打开该会话的 opencode 进程内存中，数据库中没有记录哪个进程打开了哪个会话；TUI 默认不监听任何端口（工作线程内 RPC），`serve`/`web` 监听的端口也没有实例登记，ForgeRelay 无法枚举持有者去逐个查询；1.18.34 也没有会话锁，多个进程可以同时写同一会话（见 `docs/reference/research/2026-12-provider-session-holder-detection.md`）。按规格“无法判定即拒绝”：
  - `discover`：Workspace 内没有 OpenCode 会话时返回空列表；有会话时抛出 `ExternalProviderSessionHolderUnknownError`，核心返回 `subagent.external_session_holder_unknown`，不列出任何会话，也不把它们标为未被持有；
  - `holderStatus`：总是抛出同一错误。因此 `bind` 在找到会话后返回 `subagent.external_session_holder_unknown`，找不到时返回 `subagent.external_session_not_found`；
  - 列表命令失败或输出不是 JSON 数组时作为普通错误返回，不归为持有状态无法判定。
- **续接。** 一旦持有状态可以可靠判定，已绑定 Session 的续接沿用现有的 `opencode run --session` 路径，无需改动核心。
- **不提供的部分。** 不声明 `deliver`：规格第一期不支持向被持有的 OpenCode 会话投递，而 `opencode run --attach <url>` 需要知道持有进程的 server 地址，同样无法可靠取得；核心因此返回 `subagent.external_session_unsupported`。做不到的部分不声明，而不是声明后返回 `unsupported` 结果：核心在访问级别和目标判定之前就如实报告；若声明 `deliver`，核心会先执行发现，因持有状态无法判定而得到 `holder_unknown`，掩盖“不支持投递”这一事实。也不声明 `readRecord` 与 `stop`，不在本期范围内。

## ACP 类提供方（Cursor、Copilot）

Cursor（`cursor-agent acp`）与 Copilot（`copilot --acp`）的适配器不声明 `externalSessions`，`discover`、`read`、`deliver`、`bind` 都返回 `subagent.external_session_unsupported`。依据：

- ACP 只有 Agent 自愿声明的会话能力：`session/list`（`sessionCapabilities.list`）、`session/load`（`loadSession`）与 `session/resume`（`sessionCapabilities.resume`）。ForgeRelay 使用的 `@agentclientprotocol/sdk` 1.1.0 支持这些方法，但本机没有安装 `cursor-agent` 与 `copilot`，无法确认它们是否声明这些能力、列表是否包含 ACP 之外创建的会话及其工作目录。
- 即使能列出会话，ACP 也不提供持有状态：协议没有规定多个 Client 同时附着同一会话的行为，ForgeRelay 启动的 Agent 进程无法得知编辑器或终端中的另一个 Client 是否正打开该会话。
- 现有适配器每次都新建 ACP 会话，`src/subagents/providers/continuation.ts` 把两者标为不支持续接，绑定后也无法沿用现有路径续接。

在这三点都有可靠手段之前，不为凑功能伪造列表或持有状态。


## Codex

依据：本机 Codex CLI 0.177.3 的 `--help`、`codex app-server generate-json-schema` 生成的协议 schema，OpenAI 官方命令文档（developer-commands），以及 2026-12-17 对本机守护进程执行的只读查询。

### 持有状态的来源

- Codex 没有非交互的活动会话列表命令：`codex agents` 是交互界面，官方命令文档也没有给出列表命令。持有状态因此取自本机 Codex app-server 守护进程：适配器启动 `codex app-server proxy`（命令可用 `CODEX_COMMAND` 覆盖），它把标准输入输出转接到守护进程的控制套接字。适配器不自己定位套接字，环境变量原样传给子进程，由 Codex 自己读取 `CODEX_HOME`；只有写锁预检会由适配器自己解析 `CODEX_HOME`（见下文）。
- 控制套接字使用 WebSocket。适配器在 `codex-app-server.ts` 中完成握手（校验 `Sec-WebSocket-Accept`）和帧编解码（客户端帧加掩码，处理分片、ping 与关闭帧），不新增依赖。连接后先发 `initialize` 与 `initialized`，再调用协议中的稳定方法（生成 schema 时不加 `--experimental` 也存在）：
  - `thread/loaded/list`：守护进程内存中已加载的线程 ID；
  - `thread/list`：带 `useStateDbOnly: true`、`limit: 100`、`sourceKinds: ["cli", "vscode", "exec", "appServer"]` 分页读取，最多 100 页；
  - `thread/read`（`includeTurns: false`）：单个线程的运行状态。
- 判定规则：线程在 `thread/loaded/list` 中，或其 `status.type` 不是 `notLoaded`，即视为被持有。`active` 对应 `busy`，有 `activeFlags`（如 `waitingOnApproval`）时 `providerStatus` 为 `active:<flags>`；`idle` 对应 `idle`；`systemError` 等其他值为 `unknown`，原值放在 `providerStatus`。已加载但 `thread/read` 失败时报告被持有、状态 `unknown`。
- 守护进程未运行时 `codex app-server proxy` 以非零码退出（“failed to connect to socket”），握手失败、超时（连续 15 秒无数据）或返回格式不符时同样处理：适配器抛出 `ExternalProviderSessionHolderUnknownError`，核心返回 `subagent.external_session_holder_unknown`。适配器不启动守护进程。
- **守护进程之外的持有者。** 守护进程只知道自己加载的线程。以 `--no-daemon` 打开的 TUI、自带 app-server 的编辑器扩展（本机观察到 VS Code 扩展运行独立的 `codex` 进程）、独立运行的 `codex exec` 持有的线程，在守护进程看来都是 `notLoaded`。对这类线程，适配器改用 Codex 自己的线程写锁判定，见下文“绑定：写锁预检与执行时仲裁”。投递只判定守护进程视图：未加载即 `subagent.external_session_not_held`。

### 绑定：写锁预检与执行时仲裁

依据：`docs/reference/research/2026-12-provider-session-holder-detection.md`（源码调研与 2026-12-17 在临时 `CODEX_HOME` 中的实验）与 ADR-0010 第一条边界的 2026-12-17 补充。

**Codex 的线程写锁。** Codex 在新建或续接线程时，对 `$CODEX_HOME/thread-writer-locks/<线程 ID>.lock` 加非阻塞排他 `flock`（Windows 为 `LockFileEx`），线程在某个进程中处于已加载状态的整个期间都持有它；加锁失败立即拒绝，不等待。TUI（无论是否使用守护进程）、`codex exec`、守护进程和编辑器扩展自带的 app-server 都经过同一个本地线程存储，因此同一 `CODEX_HOME` 下任一时刻只有一个写入者。按 ADR-0010 的补充，这把锁是“一次只有一个执行者”的最终确认。

**预检（`holderStatus` 与发现结果）。**

1. 守护进程已加载该线程：被持有，忙闲状态取自守护进程（与之前相同）。
2. 守护进程未加载：先执行 `codex --version`（命令可用 `CODEX_COMMAND` 覆盖），版本低于 0.147.0 或无法解析时为“无法判定”（见下文版本前提）。
3. 只在 Linux（包括 WSL）上读写锁：锁文件路径为 `$CODEX_HOME/thread-writer-locks/<线程 ID>.lock`，`CODEX_HOME` 取 ForgeRelay 进程环境中的值（为空时按 Codex 的默认值 `~/.codex`）。读锁文件的 inode，再只读地读取 `/proc/locks`，然后再读一次 inode。适配器不打开锁文件、不加锁，不影响 Codex。
   - 锁文件不存在：未被持有（Codex 只删除无人持有的锁文件）；此时不读 `/proc/locks`。
   - `/proc/locks` 中有一条记录的 inode 与锁文件相同：被持有，`status: unknown`，`providerStatus: writerLocked`。只比较 inode，不比较设备号：stat 与 `/proc/locks` 报告的设备号在 btrfs 子卷、overlayfs 等文件系统上可能不同，同 inode 号的无关文件只会造成误判为被持有，这个方向是安全的。
   - 没有匹配记录：未被持有，`status: idle`，`providerStatus: notLoaded`。
   - 无法判定：非 Linux 平台、`/proc/locks` 读取失败、`CODEX_HOME` 不是绝对路径、线程 ID 不能构成文件名、两次读到的 inode 不同（锁文件在检查期间被删除重建）。`holderStatus` 抛出 `ExternalProviderSessionHolderUnknownError`，核心返回 `subagent.external_session_holder_unknown`；发现结果中这类线程仍为 `held: false`、`status: unknown`、`providerStatus: notLoaded`。
4. 守护进程本身无法连接时，与之前一样整个操作为 `subagent.external_session_holder_unknown`，不退回到只看写锁。

**`/proc/locks` 的“无记录”不是证明。** 实验确认：加锁进程已退出、锁随继承的文件描述符留在子进程中，或持锁进程位于 ForgeRelay 看不到的 PID 命名空间时，Linux 不在 `/proc/locks` 中列出这条锁。Codex 在自己的进程中持锁，正常情况下记录可见；其余情况由执行时仲裁兜底。

**执行时仲裁。** 已绑定 Session 的每次执行仍是 `codex exec … resume <线程 ID>`。另一个写入者持有该线程时，Codex 0.177.3 的行为（实验确认）：

- 退出码 1，约 1 秒内退出，标准输出为空（没有 `thread.started` 等 JSON 事件）；
- 标准错误以 `Error: thread/resume: thread/resume failed: thread <线程 ID> already has an active writer (code -32600)` 结尾，之前还有两行 `thread-store conflict: thread <线程 ID> already has an active writer` 日志；
- 冲突发生在任何模型调用之前，线程历史不被写入。

适配器在命令以非零码退出、且标准错误中有一行包含 `thread <本次续接的线程 ID> already has an active writer` 时，抛出 `SubagentProviderSessionHeldError`，错误信息附上 Codex 的那一行原文；核心把这次 Run 报告为 `subagent.external_session_held`（见“已绑定 Session 的生命周期”）。只匹配本次续接的线程 ID，其他失败照常报告。错误文本不是 Codex 的公开契约，Codex 改变措辞时这次执行会退化为普通失败，但并发写入仍由 Codex 的锁阻止。

**绑定不等于整个绑定期独占。** ForgeRelay 只在执行 `codex exec resume` 的期间持有写锁。两次执行之间锁被释放，用户可以在 TUI 或编辑器中续接这个已绑定的线程；此时 ForgeRelay 的下一次 `resume` 会在复查时被拒绝（`subagent.external_session_held`），或在执行时被 Codex 拒绝并如实报告。任一时刻只有一个写入者，但绑定不阻止别人在两次执行之间使用该线程。

**版本前提。** 写锁覆盖全部线程历史始于 Codex 0.147.0（`openai/codex` #36389）。更早的版本不一定为每个线程加锁，锁文件不存在会被误读为“未被持有”，执行时也没有仲裁。因此本机 Codex 低于 0.147.0、或 `codex --version` 无法执行或解析时，写锁预检一律为“无法判定”：守护进程未加载的线程不能绑定，已绑定 Session 的 `resume` 在复查时返回 `subagent.external_session_holder_unknown`。升级 Codex 后无需其他操作。

**不覆盖的范围。** 使用其他 `CODEX_HOME` 的 Codex 进程在另一个锁命名空间中，预检与仲裁都看不到它，它也看不到 ForgeRelay 的执行；`CODEX_COMMAND` 指向的包装脚本若另设 `CODEX_HOME`，预检看的路径与 Codex 实际使用的路径不同。macOS 与原生 Windows 上没有只读预检手段，守护进程未加载的线程保持“无法判定”。网络文件系统上的 `flock` 行为未调研。

### 发现

- 只列出 `cli`、`vscode`、`exec`、`appServer` 来源的线程；子 Agent 派生的线程（`subAgent*`）与 `ephemeral` 线程不列出。归档线程不在 `thread/list` 默认结果中。
- 不加 `useStateDbOnly` 时本机每页需要约 16 秒（扫描 rollout 文件），加上后约 0.3 秒，因此只读 Codex 的索引元数据。尚未进入索引的旧会话（参见 `codex migrate-rollouts`）不会被发现。
- 工作目录取线程的 `cwd`，适配器先按 Workspace 根目录的原路径与真实路径做包含判断，核心层再做真实路径判断。名称取 `name`，`startedAt` 取 `createdAt`（秒）。
- 提供方会话 ID 是线程 ID（`id`），与 `codex exec --json` 的 `thread.started.thread_id` 和 `codex exec resume <id>` 使用的 ID 相同，因此绑定后的续接沿用现有 `codex exec resume` 路径。
- 守护进程未加载的线程按写锁预检给出 `held` 与 `status`（见上一节）；整次发现只读一次 `/proc/locks`、只执行一次 `codex --version`。

### 投递

- 投递前再取一次持有状态；守护进程没有加载该线程时抛出 `ExternalProviderSessionNotHeldError`，核心返回 `subagent.external_session_not_held`，错误信息写明该线程未被本机 Codex app-server 守护进程加载。被守护进程之外的写入者持有的线程（发现结果为 `held: true`、`providerStatus: writerLocked`）同样如此。这一步是必要的：2026-12-17 实测，`codex queue` 对守护进程未加载的线程（包括被 `codex exec` 或 `--no-daemon` 的 TUI 持有的线程）也以退出码 0 接受消息，但消息只进入持久队列，持有者不会处理，要等之后某个进程续接该线程时才被取出。
- 投递命令为 `codex queue --thread=<线程 ID> --message=<文本>`。使用 `--name=value` 形式，使以 `-` 开头的消息不会被解析成选项。**从不传 `--resume`**：该选项会在线程未加载时让守护进程续接它，等同于成为写入者。
- 消息通过命令行参数传递，因此受操作系统参数长度限制：非 Windows 平台 `--message=<文本>` 超过 131,000 字节、Windows 超过 30,000 个字符时直接返回 `unsupported` 并说明原因，不调用 `codex queue`（Linux 单个参数上限为 128 KiB）。
- 结果映射：
  - 退出码 0：`delivered`，表示 Codex 已把消息放入该线程的队列（底层为 `thread/queue/add`）；不表示已处理。实测空闲线程立即开始处理；忙碌线程的处理时机未实测。Codex 适配器不会报告 `held`。
  - 退出码 2 且标准错误以 `error:` 开头（命令行解析错误，例如 0.149.0 以前没有 `queue` 子命令的 Codex）：`unsupported`。
  - 其他非零退出码：`refused`，`reason` 为去掉 `WARNING:` 行和 `Error:` 前缀后的标准错误，例如 “No active session found matching '…'” 或 “thread/queue/add failed: …”；没有输出时为退出码说明。
  - 命令无法启动或被信号终止：`unsupported`，原因附带原始错误。
- 投递后再取一次持有状态作为 `observed`，失败时省略。
- `codex queue` 的退出码与输出格式没有官方文档；以上来自 `--help`、可执行文件字符串和对不存在线程的调用（使用临时 `CODEX_HOME`，未触及真实会话）：失败时退出码 1、标准错误为 `Error: …`。成功时的标准输出不参与判定。

### 未实现

- `readRecord`：协议有 `thread/read`（`includeTurns`，官方标为对分页线程已弃用）与 `thread/turns/list`、`thread/items/list`，本票未实现，`read` 对 Codex 返回 `subagent.external_session_unsupported`。
- `stop`：Codex 没有停止单个被持有线程的公开命令。

### 尚未验证

- 守护进程已加载、正在执行回合的线程收到 `codex queue` 后是否在安全点处理（空闲线程已于 2026-12-17 实测为立即处理）。
- 用户在 VS Code 扩展中另设 `CODEX_HOME` 时，它持有的线程不在预检与仲裁的范围内；本机观察到扩展未设置 `CODEX_HOME`、使用 `~/.codex`，与终端一致。

真实路径上的验收记录见 `docs/reference/research/2026-12-provider-session-holder-detection.md` 的“2026-12-17 真实提供方验收（Codex）”。
