# Subagent Run 事件

ForgeRelay 自己执行的 Subagent Run 在运行期间产出与提供方无关的归一化事件，Host 通过 `subagent.session` 的 `events` 操作按游标读取，不必只等最终结果。来源规格见议题 #342 的 Run observation 部分与 ADR-0010 调研结论第 5 条；实现议题为 #350。

## 分层

- **事件契约**（`src/subagents/providers/events/run-events.ts`）：定义四类事件与每个 provider 是否产出结构化事件的声明。
  - `message`：`role`（`assistant` 或 `user`）与 `text`；
  - `tool_call`：可选 `callId`、`name`、可选 `input`；
  - `tool_result`：可选 `callId`、`isError`、可选 `output`；
  - `error`：`message`。
- **适配器**：从 provider 的结构化输出归一化出上述事件，经 `SubagentRunInput.onEvent` 交给核心。provider 协议细节只出现在适配器中。
- **核心**（`src/subagents/sessions/events/run-events.ts`）：只接收、限界、存储和提供上述事件，不解析任何 provider 输出。

`SubagentRunInput` 在提供方契约中只新增了一个可选字段 `onEvent`。`ExternalCommandRequest` 新增可选的 `onStdoutLine`，让适配器在子进程运行期间逐行收到标准输出。

## Claude 适配器

Claude 以 `--print --output-format stream-json --verbose` 运行。每一行 JSON 记录按以下规则归一化：

| `stream-json` 记录 | 归一化事件 |
| --- | --- |
| `assistant` 中的 `text` 块 | `message`（`assistant`） |
| `assistant` 中的 `tool_use` 块 | `tool_call`，`callId` 取 `id` |
| `user` 中的 `tool_result` 块 | `tool_result`，`callId` 取 `tool_use_id`；纯文本块数组合并为字符串 |
| `assistant` 且 `is_api_error_message` 为真 | `error`，消息为 `error` 字段与文本 |
| `result` 且为错误结果 | `error` |
| `system`、`thinking` 块和其他记录 | 不产出事件 |

最终回复和 provider 会话 ID 仍从同一输出中的 `result` 与 `session_id` 读取。适配器测试使用两份输出：`claude-stream-auth-error.jsonl` 是 Claude Code 2.1.311 的真实录制（未登录时的失败运行，`system/init` 记录已删去本机路径、插件和技能等无关字段）；`claude-stream-tool-run.jsonl` 是 Claude Code 2.1.311 以 `--print --output-format stream-json --verbose --dangerously-skip-permissions --model haiku` 运行的真实录制，覆盖思考块、一次成功的 Bash 调用、一次失败的 Read 调用和最终回复；录制后把工作目录替换为 `/tmp/claude-record`，`system/init` 只保留会话 ID、模型、权限模式、版本等字段并把工具列表缩减为 `Bash`、`Read`，思考块的签名替换为 `redacted`。真实输出中同一条助手消息的文本块与工具调用块分属不同的 `assistant` 记录，工具结果的 `content` 是字符串，失败结果没有 `<tool_use_error>` 包裹。

其他 provider 当前声明为不产出结构化事件，读取时返回 `availability: "unavailable"` 和原因，而不是空列表。

## 存储、限界与保留

- 事件写入状态数据库的 `subagent_run_events` 表（迁移版本 20），按 Run 编号 `sequence` 从 1 递增。存储与执行所在进程无关，因此后台进程执行的 Run 和按请求创建的 MCP 服务实例都能读到同一份事件。
- 写入前经过 Activity 审计使用的 `normalizeAuditValue` 归一化（函数被丢弃、日期转为 ISO 字符串、错误对象只保留名称与消息、二进制转 base64）。
- 每条事件的 `text`、`message` 上限 8 KiB；`input`、`output` 序列化后上限 8 KiB，超出时以截断后的 JSON 文本保存；标识符上限 256 字节。发生截断的事件带 `truncated: true`。
- 每个 Run 最多保存 1000 条事件，之后的事件被丢弃，读取结果中 `limitReached` 为真。
- 每个 Subagent Session 只保留最新一个 Run 的事件：新 Run 开始记录时删除同一 Session 其他 Run 的事件；删除 Session 时通过外键级联删除。事件不写入 Activity 审计，也不是 provider transcript 的副本。

## 读取

`events` 操作读取当前 Workspace 中一个 Session 的 active Run，没有 active Run 时读取 latest Run；也可以显式给出 `runId`，但只接受该 Session 的 active 或 latest Run，其他值返回 `subagent.run_not_found`。`cursor` 是上次返回的 `nextCursor`（首次省略或为 0），`limit` 默认 50、上限 200。返回值包含 Run 状态，Host 在 Run 结束且 `hasMore` 为假时即可停止读取。

`events` 的响应不会阻止该 Run 的完成结果随同一响应交付（其他携带 `run` 的操作会把本 Run 排除在当次交付之外）。Activity 审计只记录 `sessionId`、Run、`availability`、事件条数与 `nextCursor`，不记录事件内容。
