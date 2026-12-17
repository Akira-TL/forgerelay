# 外部 provider 会话（External Provider Session）实现说明

本文记录 ADR-0010 在代码中的落点，供后续实现读取、投递、绑定、停止等操作时沿用。术语以 `CONTEXT.md` 为准。

## 模块划分

| 位置 | 职责 |
| --- | --- |
| `src/subagents/providers/external-sessions.ts` | 提供方适配器契约中的外部会话能力，以及 `off` / `read` / `write` 访问级别类型。 |
| `src/subagents/providers/adapters/claude-external-sessions.ts` | Claude Code 的发现、持有状态判定与投递入口。 |
| `src/subagents/providers/adapters/claude-inbox-delivery.ts` | Claude Code 收件套接字的消息帧、`peerProtocol` 版本门控与写入结果判定。 |
| `src/subagents/sessions/external-session-schema.ts` | `subagent.session` 上外部会话操作的输入 schema 与类型守卫。 |
| `src/subagents/sessions/external-sessions.ts` | 核心策略：访问级别门控、不支持判定、Workspace 归属过滤、结果形状；按操作分发。 |
| `src/subagents/sessions/external/deliver.ts` | 投递操作的核心处理：目标归属与持有判定、错误映射、结果形状。 |
| `src/subagents/sessions/capability.ts` | 只做分发：外部会话操作交给上面的核心模块。 |
| `src/subagents/sessions/mcp/audit.ts` | 外部会话操作的 Activity 审计摘要。 |

核心模块不出现提供方名称、命令或文件格式；提供方机制只在适配器中。新增外部会话操作时，在 schema 模块加输入、在核心模块加处理，`capability.ts` 与 `capability-registry.ts` 无需再改。

## 适配器契约

`SubagentProviderAdapter.externalSessions` 是可选的 `ExternalProviderSessionCapability`，其中五个部分分别可选：

- `discover`：列出与给定 Workspace 相关的会话，返回每个会话的提供方会话 ID、工作目录、名称、持有状态与忙闲状态；
- `holderStatus`：判定单个会话当前是否被持有、是否忙；
- `deliver`：向被持有的会话投递一条消息，返回 `delivered`、`held`、`refused` 或 `unsupported`，可附提供方原因与投递后观察到的持有状态；
- `readRecord`、`stop`：留给后续议题实现。

核心按“部分是否存在”判定支持与否，缺失时返回 `subagent.external_session_unsupported`，不返回空列表。适配器无法判定持有状态时抛出 `ExternalProviderSessionHolderUnknownError`，核心转换为 `subagent.external_session_holder_unknown` 并拒绝操作；投递时目标已不被任何进程持有，适配器抛出 `ExternalProviderSessionNotHeldError`，核心转换为 `subagent.external_session_not_held`。

## 访问级别

用户配置 `externalProviderSessions.<provider>` 取 `off`（默认）、`read`、`write`，`write` 包含 `read`。核心先判定提供方是否支持该操作，再判定访问级别；级别不足时返回 `subagent.external_session_disabled`，错误信息写明需要修改的配置键。该设置只来自用户级配置，修改后需重启。

## 发现操作

`subagent.session` 的 `discover` 操作需要 `provider` 参数，按次只查询一个提供方。

- Workspace 归属由核心判定：会话工作目录与 Workspace 根目录都先解析真实路径，再做包含判断，因此同名前缀目录和指向 Workspace 外部的符号链接都会被排除。在复合 Workspace 上调用时必须指定成员，调用路由到该成员 Workspace，按成员各自判定。
- 持有与忙闲状态每次调用都向适配器重新取得，只出现在返回结果中，不写入 Subagent Session 记录，也不创建 Subagent Session。
- 每次调用（包括被拒绝的调用）都作为一条 `capability` Activity 记录。请求摘要含 `operation` 与 `provider`；成功结果只记录提供方、访问级别以及每个会话的提供方会话 ID、持有状态和忙闲状态，不记录会话名称与工作目录。

返回结果中的 `status` 为 `busy`、`idle` 或 `unknown`；提供方给出其他状态值时为 `unknown`，原值放在 `providerStatus`。

## 投递操作

`subagent.session` 的 `deliver` 操作参数为 `provider`、`providerSessionId` 与 `message`（1 至 1,000,000 个字符，超限由输入 schema 以 `invalid_arguments` 拒绝），只在 `write` 级别可用。核心处理顺序：

1. 适配器缺少 `deliver` 或 `discover` 时返回 `subagent.external_session_unsupported`；
2. 访问级别低于 `write` 时返回 `subagent.external_session_disabled`；
3. 重新执行一次发现，目标不在结果中或工作目录不在当前 Workspace 内时返回 `subagent.external_session_not_found`；目标未被持有时返回 `subagent.external_session_not_held`；
4. 调用适配器投递，返回 `outcome`、提供方原因 `reason`（如有）与投递后观察到的 `observed`（`held`、`status`，以及必要时的 `providerStatus`）。

投递只是发送：不创建 Subagent Session，不创建 Subagent Run，结果中没有 Session 或 Run ID。对未被持有的会话不提供投递，也不以续接作为退路；ForgeRelay 不重试被扣留或被拒绝的消息。

每次调用（包括被拒绝的调用）记为一条 `capability` Activity。请求摘要含 `operation`、`provider`、`providerSessionId` 与 `messageLength`，不含消息正文；结果摘要含 `outcome`、`reason` 与观察到的 `held`、`status`。

## Claude Code

- 被持有的会话来自 `claude agents --json`（命令可用 `CLAUDE_COMMAND` 覆盖）。列表中的会话均视为被持有，`status` 直接对应 `busy` / `idle`。命令失败或输出不是 JSON 数组时，持有状态视为无法判定。
- 未被持有的会话来自 `$CLAUDE_CONFIG_DIR/projects/<编码后的 Workspace 根目录>/` 下的 `<sessionId>.jsonl` 文件名（默认目录 `~/.claude/projects/`），只读文件名，不读内容；已出现在 `claude agents --json` 中的会话不重复列出。目录编码规则为把路径中非字母数字字符替换为 `-`。
- 已知局限：
  - 编码有损，只能可靠地把 Workspace 根目录本身对应的目录归属到该 Workspace，因此未被持有的会话只列出工作目录恰为 Workspace 根目录的会话；工作目录在子目录中的未持有会话需要读取会话元数据才能判定，留给引入 Agent SDK 的 #344。
  - 两个不同路径编码后可能相同（例如 `/a/b-c` 与 `/a/b/c`），此时未持有会话的归属可能误判；Claude Code 对超长路径的截断编码也未处理。#344 改用 Agent SDK 的会话信息后可以消除这两点。

### 投递

- 目标会话的进程 ID 来自 `claude agents --json`；不在列表中时视为未被持有。随后读取 `$CLAUDE_CONFIG_DIR/sessions/<pid>.json`（默认 `~/.claude/sessions/`）中的 `sessionId`、`peerProtocol` 与 `messagingSocketPath`。不读取同目录下的 `.key` 文件，也不读取 `CLAUDE_CODE_MESSAGING_TOKEN`。
- 以下情形返回 `unsupported` 并给出原因，不写入任何内容：原生 Windows（收件套接字要求认证行，令牌只导出给会话自己的子进程）；列表未给出进程 ID；进程记录缺失、不是 JSON 对象或属于另一个会话；`peerProtocol` 不在已验证版本中（目前只有 `1`）；没有 `messagingSocketPath`；编码后的消息行超过 Claude Code 收件行上限 1,048,576 个字符；套接字无法连接。
- 写入的内容是一行 `{"type":"user","session_id":"<目标会话 ID>","message":{"role":"user","content":"<文本>"}}` 加换行。不发送认证行、发送方权限类别（`from_mode`）、回复地址（`from`）或消息 ID。该帧格式没有官方文档，依据见 `docs/research/2026-12-external-provider-sessions.md` R2，因此由 `peerProtocol` 门控。
- 写入后在连接上等待 250 ms。期间收件端关闭连接（例如要求认证或行超长）时报告 `refused`，原因中附带收件端回传的内容（如有）；否则结束连接并报告 `delivered`。
- **`delivered` 表示消息已写入会话的收件套接字，不表示会话已经处理它。** 从 Claude Code 2.1.311 可执行文件中的实现看，收件端不在这条连接上回传处理结果，扣留、拒绝、过期等状态只发往发送方自己的回复地址，而 ForgeRelay 没有回复地址。因此 `delivered` 的消息仍可能被会话的入站控制扣留（绕过权限模式下等待用户批准，`dialogExpiry` 后丢弃）、被 `crossSessionInbound: refuse` 拒绝，或因队列已满被丢弃。Claude Code 适配器目前不会报告 `held`。是否已处理需读取会话记录或观察状态回到空闲。
- 投递后再执行一次 `claude agents --json` 得到 `observed`；此次查询失败时省略 `observed`，不影响投递结果。
