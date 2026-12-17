# ForgeRelay Subagent

当任务需要委派给另一个本地 coding agent、获取第二意见、并行调查，或用户明确点名 Subagent/provider 时读取本指南。

## 委派策略与透明性

- 只在用户明确要求委派、点名 Subagent/provider、要求第二意见或并行调查，或任务本身明确需要另一个独立 coding agent 时使用 Subagent；不要因为 profile 存在就静默委派普通工作。
- 使用 Subagent 时应让用户知道正在委派给哪个 profile/provider；不要隐藏 Subagent 的参与。
- 不要通过 `bash` 直接启动 `codex`、`claude`、`opencode`、`pi`、`cursor-agent` 或 `copilot` 来绕过 ForgeRelay 的 Session ownership、审计与结果交付。正常 Host 委派使用 `subagent.session`。
- delegated prompt 必须自包含：说明目标、相关 Workspace/文件、关键约束与验收标准。Subagent 不会自动继承主 Agent 未显式传递的隐含上下文。
- `reviewer` 适合第二意见/风险/测试缺口，`explorer` 适合只读调查，`implementer` 只在用户允许委派写入工作时使用。
- Subagent 返回值不是已经验证的最终答案。主 Agent 必须核对关键事实；写入任务检查真实 diff 并运行相关测试，只读调查核对关键路径/符号证据。最终向用户说明使用的 profile/provider、结论、已做验证与剩余风险。

## 当前接口

启用 Subagent 后，`open_workspace` 会在 `capabilityCatalog` 中公开 `subagent.session`，同时返回紧凑的 provider/profile 元数据。不要为 Subagent 寻找或假设额外的 Core MCP tool；长期可见 Core tool surface 保持不变。

通过统一 `capability` gateway 调用：

```text
name = subagent.session
action = run
```

当前支持十二个 operation：

- `start`：创建 Subagent Session，并立即启动第一个 Subagent Run；
- `resume`：在支持真实 continuation 的 provider 上继续现有 Session；
- `status`：读取当前 Workspace 中一个 Session 的协调状态；
- `list`：列出当前 Workspace 拥有的 Session 摘要；
- `stop`：取消当前 active Run，但保留 Session；
- `delete`：显式删除 idle Session 的 ForgeRelay coordination state；
- `discover`：列出当前 Workspace 内某个 provider 的 External Provider Session（外部 provider 会话）；
- `bind`：把一个未被其他进程持有的 External Provider Session 绑定为新的 Subagent Session；
- `read`：读取一个 External Provider Session 的近期记录，默认返回摘要；
- `events`：按游标读取 active Run 或 latest Run 的归一化事件；
- `deliver`：向一个被其他进程持有的 External Provider Session 投递一条消息；
- `stop_external`：在 provider 提供公开停止接口时，停止一个被其他进程持有的 External Provider Session。

`subagent.session` 不支持 `batch.execute`。

## start

使用 profile：

```json
{
  "operation": "start",
  "target": "reviewer",
  "prompt": "检查当前改动的并发与错误处理。"
}
```

也可以把 ForgeRelay 支持的 provider 名直接作为 `target`。创建新 Session 时可以显式给出 `model` / `thinking`；profile 已有默认值时通常无需重复覆盖。

返回值包含：

- `session.id`：ForgeRelay 的 Subagent Session identity；
- `session.status`：`running` 或 `idle`；
- `run.id`：本次 delegated execution 的 Subagent Run identity；
- provider/profile/model 等紧凑协调元数据。

首次 `start` 使用当时有效的 profile body 作为 provider-native conversation 的初始 instructions。ForgeRelay 不把 profile body 复制进自己的 Session SQLite。

## resume

已有 Session 完成一次 Run 后，可发送新的 delegated prompt：

```json
{
  "operation": "resume",
  "sessionId": "agt_...",
  "prompt": "继续检查测试覆盖。"
}
```

`resume` 只接受 `sessionId + prompt`，不能改变 model/thinking。Session 创建时确定的 provider/profile/model/thinking 在整个 Session 生命周期中保持固定；resume 不重新读取或注入当前 profile body，而是使用 provider-native continuation history。

同一个 Session 最多只有一个 active Run；Session 正在执行时再次 resume 会返回 `subagent.busy`，不会排队或并发执行。Codex、Claude、OpenCode、Pi 支持真实 continuation；Cursor/Copilot 当前明确标记为 start-only，resume 返回 `subagent.continuation_unsupported`，不会伪装成新 provider session。

## status / list

查询一个 Session：

```json
{
  "operation": "status",
  "sessionId": "agt_..."
}
```

列出当前 Workspace 的 Session：

```json
{
  "operation": "list"
}
```

Session 受实际 Execution Workspace 所有权约束；Session ID 不是跨 Workspace 的访问凭证。`status` / `resume` 都只能访问当前实际 Execution Workspace 拥有的 Session，`list` 也只返回当前 Workspace 的紧凑摘要。

Session 返回中会给出 `continuationSupported` 与 `resumable`；`open_workspace` 的 provider metadata 也会明确给出 `continuationSupported`。不要用新的 Core MCP tool 绕过 Capability Gateway。

## events

Run 进行中或结束后，可以按游标读取它的归一化事件，跟进进度而不必只等最终结果：

```json
{
  "operation": "events",
  "sessionId": "agt_...",
  "cursor": 0
}
```

- 默认读取 active Run，没有 active Run 时读取 latest Run；可用 `runId` 指定，但只接受这两个 Run，其他 Run 返回 `subagent.run_not_found`。
- 事件类型为 `message`、`tool_call`、`tool_result`、`error`，每条带递增的 `sequence` 和时间 `at`；内容按条限界，被截断的事件带 `truncated: true`。
- 把返回的 `nextCursor` 作为下一次的 `cursor`；`limit` 默认 50、上限 200。`hasMore` 为真时还有已存储的事件可读；`limitReached` 为真表示该 Run 的事件已达上限，之后的事件未保存。
- 返回值中的 `run.status` 不再是 `running` 且 `hasMore` 为假时，可以停止读取。
- provider 不产出结构化输出时返回 `availability: "unavailable"` 和 `reason`，不返回事件列表。当前只有 Claude 产出事件。

和 `status` 一样，用有节制的间隔读取，不要高频短轮询。

## stop / delete

`stop` 只取消当前 active Run，并等待 provider execution 真正观察取消后才返回。取消完成后 Run 状态为 `cancelled`，Session 回到 `idle`；如果已有 provider continuation identity，之后仍可 `resume`。对 idle Session 调用 `stop` 是幂等的。

`delete` 只允许 idle Session。它只删除 ForgeRelay 的 Session mapping、尚未领取的 delivery mailbox 和保留的 Run 事件，不删除或修改 Claude Code、Codex、OpenCode、Pi、Cursor/Copilot 等 provider-native conversation/session history。ForgeRelay 不自动清理 Subagent Session；只有显式 `delete` 才删除协调状态。

## discover：外部 provider 会话

External Provider Session 是 provider 自己保存、但不是 ForgeRelay 创建的会话，例如用户在终端或桌面端打开的 Claude Code 会话或 Codex 线程。只有用户在配置中把该 provider 的 `externalProviderSessions.<provider>` 设为 `read` 或 `write` 后才能发现；默认 `off`。

```json
{
  "operation": "discover",
  "provider": "claude"
}
```

返回 `provider`、生效的 `access` 级别和 `sessions` 列表。每个条目包含：

- `providerSessionId`：provider 自己的会话 ID；
- `name`（provider 提供时）、`cwd`：会话名称与工作目录；
- `held`：当前是否有其他进程持有该会话；
- `status`：`busy`、`idle` 或 `unknown`，provider 的原始状态值不属于前两者时另给 `providerStatus`；
- `startedAt`（provider 提供时）。

结果带 `incomplete: { reason }` 时，列表不完整：`sessions` 只含 provider 能列出的会话（被持有的会话总是完整列出），未被持有的会话没有列出。不要据此告诉用户“没有其他会话”，而是转述 `reason`，其中写明缺少什么、需要用户做什么。Claude Code 在用户没有安装可选包 `@anthropic-ai/claude-agent-sdk` 时就是这种情况；不要自行安装它。

只返回工作目录位于当前 Workspace 内的会话；复合 Workspace 需指定成员，按成员各自判定。`held` 与 `status` 是调用时的即时观察，不写入 Subagent Session，下一次操作前需要重新 `discover`。`discover` 不创建 Subagent Session，也不在 `list` 中出现。

错误：

- `subagent.external_session_unsupported`：该 provider 不支持发现外部会话（当前 Claude Code、Codex 与 OpenCode 提供发现；Cursor、Copilot 不支持）；不要把它当作“没有会话”。
- `subagent.external_session_disabled`：该 provider 的设置为 `off`。告知用户需要在 ForgeRelay 用户配置中开启，不要自行修改配置。
- `subagent.external_session_holder_unknown`：无法判定会话是否被持有，本次发现被拒绝。Codex 守护进程未运行时也返回这个错误。OpenCode 不公开会话正被哪个进程打开，因此当前 Workspace 内只要有 OpenCode 会话，`discover` 与 `bind` 都返回这个错误；没有会话时 `discover` 返回空列表。

被持有的会话属于正在使用它的进程。不要通过 `bash` 对它执行 `claude --resume`、`codex exec resume` 或 `codex queue --resume` 等续接命令，这会让两个进程同时写同一会话历史。

## read：读取外部 provider 会话的记录

`read` 读取一个 External Provider Session 的近期记录，用来了解会话进行到哪里、得到被投递消息的回复。和 `discover` 一样，需要该 provider 的设置为 `read` 或 `write`。

```json
{
  "operation": "read",
  "provider": "claude",
  "providerSessionId": "<discover 返回的 providerSessionId>"
}
```

- 默认 `detail` 为 `summary`：返回最近至多 20 条条目，每条文本至多 1 KiB，工具调用只给工具名，工具结果只给是否出错。
- 需要工具输入、工具输出或更长的文本时，显式传 `"detail": "full"`：返回最近至多 1000 条条目，单条至多 8 KiB，全部条目合计至多 256 KiB。先用摘要判断是否需要全文。
- 条目类型与 `events` 相同：`message`、`tool_call`、`tool_result`、`error`，带时间 `at`（provider 提供时）；被截断的条目带 `truncated: true`。
- 返回值还包含 `cwd`、`title`、`createdAt`、`updatedAt`（provider 提供时）、记录条目总数 `totalEntries`、未返回的较早条目数 `omittedEntries`，以及本次生效的上限 `bounds`。

读取不打开、不续接、不锁定会话，被持有和未被持有的会话都可以读。`read` 不返回持有状态，需要时调用 `discover`。返回内容是 provider 会话记录的原文片段，ForgeRelay 不遮盖其中可能出现的密钥；转述给用户时只摘取需要的部分。

错误：

- `subagent.external_session_not_found`：会话不存在，或它的工作目录不在当前 Workspace 内。
- `subagent.external_session_unsupported`：该 provider 不支持读取会话记录（当前只有 Claude Code 支持），或当前环境缺少读取所需的组件，错误信息给出原因。Claude Code 读取记录需要用户自行安装可选包 `@anthropic-ai/claude-agent-sdk`；未安装时对任何会话都返回这个错误，不表示会话不存在。
- `subagent.external_session_disabled`：该 provider 的设置为 `off`。

## deliver：向被持有的外部会话投递消息

当用户要你推动一个正开着的会话（例如桌面端或终端里的 Claude Code 会话）时，用 `deliver` 发一条消息。需要该 provider 的设置为 `write`。先 `discover` 确认目标 `held: true`。

```json
{
  "operation": "deliver",
  "provider": "claude",
  "providerSessionId": "<discover 返回的 ID>",
  "message": "自包含的消息正文"
}
```

`message` 为 1 至 1,000,000 个字符。消息会以目标会话自己的权限模式运行，由该会话的入站控制把关；写清楚目标与约束，不要假设会话知道你的上下文。

返回 `outcome`：

- `delivered`：消息已写入会话的收件入口（Codex 为线程的待处理队列）。**这不代表会话已处理它**：会话的入站控制仍可能扣留（例如绕过权限模式下等待用户批准，超时后丢弃）或拒绝它；Codex 线程在安全点才处理队列中的消息。
- `held`：provider 报告消息被扣留等待批准；
- `refused`：provider 拒绝了消息，原因见 `reason`；
- `unsupported`：这个会话当前无法投递（例如协议版本未经验证、没有收件入口、原生 Windows），原因见 `reason`。

另有 `observed`：投递后观察到的 `held` 与 `status`。结果中没有 Subagent Session 或 Run ID；投递不创建 Session 或 Run，也不出现在 `list` 中。回复需要之后读取会话记录或重新 `discover` 看状态是否回到空闲。

不要重试 `held`、`refused` 或 `unsupported` 的消息，也不要改用 `bash` 续接该会话；把结果如实告诉用户。

错误：

- `subagent.external_session_disabled`：设置不是 `write`。告知用户，不要自行修改配置。
- `subagent.external_session_unsupported`：该 provider 不支持投递（当前 Claude Code 与 Codex 支持）。
- `subagent.external_session_not_found`：当前 Workspace 内没有这个会话。
- `subagent.external_session_not_held`：没有进程持有该会话。投递只面向被持有的会话，ForgeRelay 不会为投递而续接它。
- `subagent.external_session_holder_unknown`：无法判定持有状态，本次投递被拒绝。

## stop_external：停止被持有的外部会话

只有用户要求结束一个正在运行、且被其他进程持有的外部会话时才使用。需要该 provider 的设置为 `write`。先 `discover` 确认目标 `held: true`。

```json
{
  "operation": "stop_external",
  "provider": "claude",
  "providerSessionId": "<discover 返回的 ID>"
}
```

`stop_external` 与 `stop` 是两个操作：`stop` 以 `sessionId` 取消 ForgeRelay 自己的 Subagent Run；`stop_external` 以 `provider` 与 `providerSessionId` 指向 provider 自己的会话。已绑定的 Session 用 `stop`。

返回 `outcome`：

- `stopped`：provider 的公开停止接口已执行成功；`observed` 给出停止后观察到的 `held` 与 `status`。
- `unsupported`：这个会话没有公开的停止接口，原因见 `reason`。Claude Code 只有后台会话可以停止，桌面端或终端里的交互式会话返回 `unsupported`。**会话仍在运行**，不要改用 `bash` 结束它的进程，把结果如实告诉用户。

停止不删除 provider 的会话或会话记录，之后仍可以 `read`；结果中没有 Subagent Session 或 Run ID，停止不创建 Session 或 Run。

错误：

- `subagent.external_session_disabled`：设置不是 `write`。告知用户，不要自行修改配置。
- `subagent.external_session_unsupported`：该 provider 不支持停止外部会话（当前只有 Claude Code 支持）。
- `subagent.external_session_not_found`：当前 Workspace 内没有这个会话。
- `subagent.external_session_not_held`：没有进程持有该会话，无需停止。
- `subagent.external_session_holder_unknown`：无法判定持有状态，本次停止被拒绝。
- `execution_failed`：provider 的停止命令失败，消息中带有 provider 的错误输出；不要重试到成功为止，先 `discover` 看会话当前状态。

## bind：绑定未被持有的外部会话

需要 `externalProviderSessions.<provider>` 为 `write`。

```json
{
  "operation": "bind",
  "provider": "claude",
  "providerSessionId": "<discover 返回的 providerSessionId>",
  "target": "reviewer"
}
```

`target` 可省略，省略时等同于把 provider 名作为 `target`；给出 profile 时，该 profile 的 provider 必须与 `provider` 一致。也可以像 `start` 一样给出 `model` / `thinking`。

`bind` 只创建 Subagent Session，不启动 Subagent Run，也不注入 profile body。返回的 `session` 处于 `idle`，带有 `externalProviderSessionId`；之后用普通的 `resume`、`status`、`stop`、`delete`、`list` 操作它。绑定时确定的 provider/profile/model/thinking 在整个 Session 生命周期中保持不变，每次执行都使用 ForgeRelay profile 的权限，不继承外部会话原来的权限模式。

对已绑定 Session 的 `resume`：ForgeRelay 在启动前重新判定持有状态。会话已被其他进程打开时返回 `subagent.external_session_held`，不启动任何执行；这与 `subagent.busy`（ForgeRelay 自己的 Run 仍在执行）是两种情况。之后可在对方释放后再次 `resume`。`start` 创建的 Session 不做这项判定。

判定之后、执行之前，其他进程仍可能打开该会话。provider 在执行时拒绝第二个写入者（当前为 Codex 的线程写锁）时，这次 Run 以 `failed` 交付，但错误以 `subagent.external_session_held:` 开头：会话在执行时被其他进程持有，什么都没有执行，ForgeRelay 不重试、不派生副本。不要把它当作模型或任务失败，也不要改用 `bash` 续接；告知用户，等对方释放后再 `resume`。

绑定不等于独占：ForgeRelay 只在自己的 Run 执行期间占用会话，两次 Run 之间用户仍可以在原来的客户端里继续使用它。

Codex 线程：守护进程未加载的线程，ForgeRelay 在 Linux（包括 WSL）上按 Codex 0.147.0 及以后的线程写锁判定持有状态，未被持有即可绑定；在 macOS、Windows、更早的 Codex 版本上，或无法读取写锁状态时，返回 `subagent.external_session_holder_unknown`。

`delete` 已绑定的 Session 只删除 ForgeRelay 的记录，provider 自己的会话与记录保持不变，之后可以重新 `bind`。

错误（另见 discover 的错误说明）：

- `subagent.external_session_disabled`：设置不是 `write`（`bind`，以及已绑定 Session 的 `resume`）。
- `subagent.external_session_not_found`：当前 Workspace 内找不到该会话。
- `subagent.external_session_unsupported`：provider 不支持绑定；或 `discover` 的结果不完整（带 `incomplete`），目标不在可列出的会话中，因而无法确认并绑定，错误信息给出原因。Claude Code 未安装可选包 `@anthropic-ai/claude-agent-sdk` 时，未被持有的会话都会这样报告。
- `subagent.external_session_held`：会话正被其他进程持有，绑定或续接被拒绝。
- `subagent.external_session_holder_unknown`：无法判定持有状态，操作被拒绝。
- `subagent.external_session_already_bound`：该会话已经绑定为某个 Subagent Session；同一 Workspace 内会给出该 Session ID。
- `subagent.continuation_unsupported`：该 provider 不支持续接，因而不能绑定。

## 后台完成与结果交付

`start` 接受执行后会尽快把 Session/Run identity 返回给 Host，Subagent Run 在后台继续执行。

Run 完成后：

- ForgeRelay 创建一个 linked `subagent_result` Activity，只记录 Session/Run/provider/status 等有界元数据；
- final response 放入有界 delivery mailbox，等待同一 Workspace 的后续 ForgeRelay 调用领取；
- 成功领取后 mailbox 条目立即删除，同一个 completion 不重复交付；
- 未领取 completion 可以跨正常 ForgeRelay 进程重启保留。

ForgeRelay 只为 active Run 持久化最小 execution-owner 元数据（owner identity / PID），不保存 delegated prompt。后续 Session 操作会先做 restart reconciliation：能够证明 owner 仍存活的 Run 保持 `running`；无法证明仍有执行 owner 的 Run 一次性转为 `interrupted`，Session 回到 `idle`。ForgeRelay 绝不自动 replay 被中断 Run 的旧 prompt；如果 provider continuation 仍有效，由 Host 显式 `resume` 新 prompt。

如果需要等待结果，使用 `status` 进行有节制的后续查询；不要高频短轮询。

## 数据所有权

Claude Code、Codex、OpenCode、Pi 等 provider 自己的 session store 是 conversation history 的真源。ForgeRelay 只保存恢复、Workspace ownership 和执行协调所需的小型元数据。

ForgeRelay 不把以下内容保存进 Subagent Session SQLite 或 Activity Audit：

- delegated prompt；
- profile body；
- provider transcript/messages/events/items 原文；
- final response 正文；
- 完整 Hook report 历史；
- 完整 Subagent Run 历史。

Activity 只保留操作摘要；delivery mailbox 只用于尚未交付的 bounded completion，不是 conversation/history store。

`events` 读取的是适配器从 provider 结构化输出归一化、再经限界的 Run 事件，不是 provider transcript 副本。每个 Session 只保留最新一个 Run 的事件，新 Run 开始时替换，删除 Session 时一并删除；这些事件不写入 Activity Audit。

## Hooks

`SubagentStart` / `SubagentStop` 在每一次 Subagent Run 生命周期中触发。Hook payload 使用 Session/Run/profile/provider/model/thinking/status 等协调元数据，不包含 delegated prompt 或 final response。

## CLI 兼容

`forgerelay agents` 仍可用于本地诊断和兼容性操作，但 Host 正常委派优先使用 `subagent.session` Capability，不要通过 `bash -> forgerelay agents ...` 实现 first-class Subagent。

## 验证责任

Subagent 返回不是自动验证过的最终结论。收到结果后仍应按照任务类型验证：

- 写入型任务检查真实 diff，并运行相关测试；
- 只读调查核对关键结论对应的仓库事实；
- 向用户说明使用的 profile/provider、核心结论、已做验证与剩余风险。
