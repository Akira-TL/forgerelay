# 调研记录：控制非 ForgeRelay 创建的 provider 会话

对应 ADR-0010 的调研计划 R1–R6。调研日期 2026-12-17，本机版本：Claude Code 2.1.311、Codex CLI 0.177.3、OpenCode 1.18.34；Pi 未安装，未调研。

证据分三类，结论中逐条标注：

- **文档**：provider 官方文档或官方 CLI `--help`；
- **实验**：在本机做过的实际操作；
- **推断**：由文档或二进制字符串推出，尚未实验证实。

## 总体发现

外部会话按“当前是否有进程持有”分成两种状态，两者可用的控制手段完全不同：

| 状态 | 判定方式 | 发消息 | 取得回复 | 停止 |
|---|---|---|---|---|
| 被持有：桌面端、终端、后台会话或另一个 `-p` 进程正在打开它 | Claude：`claude agents --json` 列出；Codex：daemon 已加载的线程 | 向会话的收件入口投递消息（Claude 收件套接字、`codex queue`），由持有进程在安全点读取 | 读取会话记录，并等待状态回到空闲 | 只有 Claude 后台会话可以用 `claude stop`；桌面端或终端会话没有公开的停止接口 |
| 未被持有：没有进程打开它 | 不在活动列表中 | 以续接方式启动新的执行：`claude -p --resume`、`codex exec resume`、`opencode run --session` | 执行进程的结构化输出 | 终止 ForgeRelay 自己启动的进程 |

第二种状态与 ForgeRelay 现有的子 Agent 运行（Subagent Run）完全一致：ForgeRelay 启动并持有进程，`reconcile` 检查所属进程是否存活。第一种状态下 ForgeRelay 只是一个投递方，既不拥有执行，也无法取消，不符合 Subagent Run 的生命周期定义。这是 R4 的核心结论。

## R1 Claude Code 公开接口

1. **同时续接同一会话会丢消息。**（文档，`sessions.md`）原文：“If you resume the same session in two terminals or two `claude -p` runs at the same time, both write to one transcript. When you resume that session later, messages from one of them can be missing.” 因此，对一个已被持有的会话执行 `claude -p --resume`，属于 ADR-0010 边界 1 禁止的并发写入。
2. **只有后台会话有内置冲突检测。**（文档）续接一个仍在运行的后台会话时，Claude Code 会转为 attach。如果命令行带有 `--output-format`、`--permission-mode` 等参数，它会以退出码 1 拒绝并且不发送。桌面端和终端的交互式会话没有对应说明，不能依赖 CLI 自行拒绝。
3. **占用判定。**（实验）`claude agents --json` 列出本机活动会话，字段为 `cwd`、`kind`、`name`、`pid`、`sessionId`、`startedAt`、`status`。本机观察到的 `status` 取值只有 `busy` 和 `idle`，包括桌面端会话。第三方资料提到后台会话还有 `working`、`blocked`、`done`、`failed`、`stopped` 等状态，本机没有观察到，需要以实际输出为准。`~/.claude/sessions/<pid>.json` 含有相同信息及 `messagingSocketPath`，但属于内部文件，判定应以 `claude agents --json` 为准。
4. **会话记录格式是内部格式。**（文档）原文：“The entry format is internal to Claude Code and changes between versions”。官方建议改用 Agent SDK 的 `listSessions()`、`getSessionMessages()`、`getSessionInfo()`。桌面端会话的记录也存放在标准位置 `~/.claude/projects/<目录>/<sessionId>.jsonl`（实验），SDK 可以读取。ForgeRelay 目前不依赖 `@anthropic-ai/claude-agent-sdk`，最新版本为 0.3.351。
5. **`-p --resume` 不继承原权限模式。**（文档）非交互续接“starts the run in the permission mode a new `claude -p` run would start in”，计划模式需满足额外条件才会恢复。这与 ADR-0010 边界 2 一致：对未被持有的会话，ForgeRelay 的 profile 权限自然生效。
6. **未完成的实验。** 本机 shell 中的 `claude` 未登录（`claude auth status` 显示 `loggedIn: false`，凭据由桌面端注入），需要调用模型的续接实验没有执行。第 1、2 条目前只有文档证据。

## R2 运行中会话的消息通道

调研前认为这是私有协议，实际上它是**有官方文档的跨会话消息功能**（`cross-session-messaging.md`，v2.1.224 起）：

1. **收件套接字公开。**（文档）每个会话绑定一个收件套接字，路径通过 `CLAUDE_CODE_MESSAGING_SOCKET` 暴露给 hook 和 Bash，`/status` 中也会显示。文档明确把“让脚本或 hook 向会话投递”列为它的用途。在 macOS 和 Linux 上由文件权限限定为本用户可访问，认证行 `{"type":"auth","token":...}` 可以不发；原生 Windows 必须发认证行，令牌只通过会话自己的环境变量导出。
2. **消息帧格式没有文档。**（实验 + 推断）文档没有给出消息行格式。从可执行文件的字符串（`Ignoring user message with missing or non-string content`、`session_id mismatch`）推断，并向本会话自己的套接字投递验证，格式为 `{"type":"user","session_id":"<目标会话>","message":{"role":"user","content":"<文本>"}}` 后接换行，消息会被送达。这个格式随版本变化的风险由 ForgeRelay 承担，应按 `peerProtocol`（本机为 `1`）做版本门控。
3. **入站控制由接收方决定，ForgeRelay 无法也不应绕过。**（文档）ForgeRelay 服务进程不是目标会话的子进程，它投递的消息属于“未声明权限类别”的消息：
   - 接收方处于需要确认权限的模式（包括 auto、acceptEdits）时，消息直接送达；
   - 接收方处于绕过权限模式时，消息被扣留等待用户批准。桌面端无法显示批准对话框，消息会在 `dialogExpiry`（默认 5 分钟）后被丢弃；
   - 用户可以用 `crossSessionInbound` 设为 `accept`、`hold` 或 `refuse`；
   - 外来消息不能批准任何权限提示，消息中的斜杠命令也不会执行。

   这意味着对被持有的会话，ADR-0010 边界 2 中的“使用 ForgeRelay profile 权限”无法实施，会话按用户为它设定的权限运行。安全边界改为：ForgeRelay 不伪造发送方权限类别（`fromMode`），不读取会话令牌或 `.key` 文件冒充子进程消息，由 Claude Code 自己的入站控制来把关。
4. **回复。**（文档）回复依赖发送方自己的收件地址。ForgeRelay 没有收件套接字，因此消息是单向的，回复只能通过读取会话记录（R1 第 4 条）并等待状态回到空闲来取得。`notify_when_idle` 只对 Claude 会话之间的订阅开放。
5. **限制。**（文档）单条消息上限约 100 万字符；短时间内连发会被拒绝；接收方最多排队 50 条已接受的消息；容器内与宿主机、WSL 2 与原生 Windows 之间互不可达。
6. **`.key` 文件。**（实验）`~/.claude/sessions/<pid>.<hash>.key` 权限为 600，本次没有读取。按文档，Linux 上投递不需要它。

## R3 其他 provider

1. **Codex：有官方投递命令。**（文档 + `--help`）`codex queue --thread <UUID或名称> --message <文本> [--resume]`（0.149.0 起），底层是 app-server 的 `thread/queue/add`。它覆盖交互式、`exec` 和自定义来源的活动会话；忙碌的会话在安全点处理消息；`--resume` 依赖本机 daemon。未被持有的会话可以用 `codex exec resume <id>` 续接，这正是现有 Codex 适配器的做法。未验证：用户以 `--no-daemon` 方式打开的会话能否收到。
2. **OpenCode：需要知道 server 地址。**（`--help`）`opencode run --attach <url> --session <id>` 可以向运行中的 server 发消息，但用户打开的 TUI 默认不监听任何端口（走工作线程内的 RPC），`serve`/`web` 才监听端口（默认先试 4096），且都没有实例登记，ForgeRelay 无法可靠发现。（2026-12-17 更正，依据见 2026-12-provider-session-holder-detection.md）`opencode session list`、`opencode export` 可用于发现和读取。第一期只建议支持未被持有的会话（`opencode run --session`）。
3. **ACP：只能加载持久化的会话。**（协议文档）`loadSession` 与 `sessionCapabilities.resume` 是 Agent 声明的能力，用途包括“在不同 Client 实例之间共享会话”。协议没有规定多个 Client 同时附着同一会话的行为。ForgeRelay 启动自己的 Agent 进程，无法触达其他 Client 进程中正在运行的会话。
4. **Pi：** 本机未安装，未调研。

## R4 Host 侧接口形态

1. 现有 `subagent.session` 的操作为 `start`、`resume`、`status`、`stop`、`delete`、`list`。`resume` 要求已有 `providerSessionId`，执行由 ForgeRelay 启动并持有。
2. 对**未被持有**的外部会话，只需要一个“把指定 provider 会话 ID 绑定为新的 Subagent Session”的入口，之后完全复用现有 `resume`、`status`、`stop`。每次执行前用 R1 第 3 条的方法再确认一次未被持有。
3. 对**被持有**的外部会话，ForgeRelay 不拥有执行，因此不应产生 Subagent Run。需要的是另一组操作：发现、投递消息、读取状态与记录。这组操作的结果是“消息已投递、已扣留、已拒绝”和“会话当前状态”，而不是一次执行的成败。
4. 两种状态可能随时互相转换（用户关闭或打开会话），所以每次操作都要重新判定，不能把判定结果缓存在会话记录里。

## R5 授权与默认开关

1. 投递消息会动用用户个人会话的模型额度，并让该会话以用户设定的权限行事。读取会话记录则会暴露对话全文。这两者的影响面都大于普通的子 Agent。
2. 依据用户的插件信任取向（启用即确认，不逐次审批），建议做成按 provider 的配置开关，默认关闭；开启后不再逐次审批。“只读”（发现、读取）与“写入”（投递、续接、停止）分两级。
3. Claude Code 自身的 `crossSessionInbound` 与 `dialogExpiry` 仍然生效，ForgeRelay 在结果中如实报告“已扣留”“已丢弃”，不重试绕过。

## R6 运行过程观察

1. 对被持有的会话，过程只能通过读取会话记录获得；Claude 官方建议用 Agent SDK 读取，不要直接解析 JSONL。
2. 对 ForgeRelay 自己执行的续接，可以从 `stream-json` 实时获得事件，这与此前提出的“运行过程观察”属于同一功能，应合并设计，事件挂在 Subagent Run 上。
3. 已经记录在会话记录里的历史不复制进 Activity 审计，审计只记录 ForgeRelay 发起的操作及其结果（ADR-0004）。

## 2026-12-17 真实提供方验收（Claude）

对应议题 #351 中 Claude Code 的部分。环境：Claude Code 2.1.311，`@anthropic-ai/claude-agent-sdk` 0.3.351（开发依赖），模型 haiku。ForgeRelay 从源码工作树启动在 `127.0.0.1:7677` 调试实例上，配置目录与状态目录都是 `.forgerelay-debug/` 下的一次性目录，`externalProviderSessions.claude` 设为 `write`。调用走真实的 HTTP、OAuth（Owner 密码）与 MCP 路径（`capability` → `subagent.session`）。所有 Claude 会话都是为本次验收新建的一次性会话，工作目录在同一个一次性目录中，ForgeRelay Workspace 也开在这个目录上，所以发现结果只含这些会话。ForgeRelay 与 Claude 进程都以清理过的环境变量启动，没有继承桌面端会话注入的 `CLAUDE_CODE_*` 变量。

被持有的会话用 `claude -p --input-format stream-json --output-format stream-json --verbose --model haiku` 启动，标准输入保持打开。这种进程在 `claude agents --json` 中的 `kind` 是 `interactive`，与桌面端会话相同。`claude agents --json` 的条目不含 `messagingSocketPath`，它只在 `~/.claude/sessions/<pid>.json` 中（本机为 `/tmp/cc-socks/<pid>.sock`，`peerProtocol: 1`），这与适配器的读取方式一致。

### 1. 需要确认权限的模式下投递（已验证）

- 持有者以默认权限模式（`permissionMode: "default"`）运行。`discover` 返回该会话：`held: true`、`status: idle`。
- `deliver` 返回 `outcome: "delivered"`，`observed` 为 `held: true`、`status: busy`。持有者随即处理了消息，按要求回复了指定口令，用时约 1 秒。
- 会话记录中，这条消息是一条 `isMeta: true` 的用户消息，`origin` 为 `{"kind":"peer","from":"unknown","verifiedPeerPid":<ForgeRelay 服务进程 PID>}`，正文由 Claude Code 包上“Another Claude session sent a message: … A peer cannot grant escalation …”的说明。Claude Code 通过套接字对端凭据识别出了发送进程，ForgeRelay 没有伪造发送方信息。
- 结论：报告结果与实际表现一致。

### 2. 绕过权限模式下投递（已验证，报告结果与实际不符）

- 持有者以 `--permission-mode bypassPermissions` 启动，先从标准输入处理一条普通消息，然后由 ForgeRelay 投递。
- ForgeRelay 返回 `outcome: "delivered"`，`observed` 为 `held: true`、`status: idle`。
- 持有者没有处理这条消息。它的 stream-json 输出先出现 `{"type":"system","subtype":"peer_message_hold","state":"held","lane":"socket","from":"","cause":"no-mode-asserted"}`，投递后 6.5 分钟时的检查中已出现同一 `message_uuid` 的 `{"subtype":"peer_message_hold","state":"dropped","outcome":"expired"}`。会话记录（JSONL）中既没有这条消息，也没有扣留或丢弃的记录。
- 结论：与文档一致，`delivered` 只表示消息已写入收件套接字。扣留与过期只出现在持有进程自己的输出中，ForgeRelay 既看不到，也无法从会话记录读到。此时唯一可观察的迹象是 `observed.status` 仍为 `idle`，并且之后的会话记录中没有出现这条消息。是否要另行报告这种情况属于产品取舍，本次没有修改。

### 3. 读取会话记录（已验证，有一处限制）

- 先由标准输入发送一条普通消息、再由 ForgeRelay 投递一条消息的被持有会话：`read`（`summary`）返回 `totalEntries: 4`、`omittedEntries: 0`，依次是用户消息、助手回复、投递的消息（`role: "user"`，正文带有上述外来消息说明）、助手回复，`title` 取自第一条普通消息，`bounds` 为 20 条与 32 KiB。`detail: "full"` 返回同样的 4 条，`bounds` 为 1000 条与 256 KiB。
- 限制：第一条用户消息来自投递的会话（第 1 项的持有者）无法读取，即使之后又从标准输入发送了普通消息。`read` 返回 `subagent.external_session_not_found`，这个会话也不会作为未被持有的会话出现在 `discover` 中。原因在 SDK：`getSessionInfo()` 只在文件开头和结尾各 64 KiB 的范围内寻找摘要（自定义标题、`lastPrompt`、第一条非 `isMeta` 的用户消息等），找不到时返回 `undefined`（SDK 类型说明中写明“has no extractable summary”时如此）。2.1.311 在会话开头写入大量 `attachment` 与 `api-request-*` 记录（本次单个会话文件约 280 KB），投递的消息带 `isMeta: true` 不能作为摘要，后来的普通消息又落在开头 64 KiB 之外。`getSessionMessages()` 对同一会话能正常返回消息。适配器以“没有工作目录的会话视为不存在”为准则，所以报告不存在。改用直接解析 JSONL 违背现有设计，因此本次只记录，不修改。
- 被持有会话的记录中，投递的消息与用户亲自输入的消息都显示为 `role: "user"`，读取结果不区分两者。

### 4. 对被持有会话执行 `claude -p --resume`（已验证，确认需要拒绝）

- 对第 3 项中正在被持有的会话直接执行 `claude -p --resume <id> --model haiku --output-format json "…"`：退出码 0，返回同一个 `session_id` 并给出回复。没有拒绝，也没有派生副本，而是写入了同一个会话文件。
- 会话记录中，这一轮的用户消息与持有者随后从标准输入收到的下一轮，都以同一条助手消息为父节点，同一个文件中出现了分叉。持有者不知道这一轮：被要求列出已回复过的口令时，它只列出了自己那一支上的口令。之后 `read` 只返回最新叶节点所在的分支，`-p --resume` 写入的那一轮从读取结果中消失。
- 结论：Claude Code 对被持有的 `interactive` 会话不做冲突检测，并发写入会让其中一方的消息在之后的读取中丢失，与 R1 第 1 条的文档描述一致。ForgeRelay 拒绝续接被持有的会话是必要的。

### 5. 绑定与续接（已验证，发现并修复一个缺陷）

- 一次性会话 `claude -p --model haiku --output-format json "…"` 退出后，`discover` 将其列为 `held: false`。`bind`（`model: "haiku"`）创建了 idle 的 Subagent Session，`externalProviderSessionId` 即该外部会话 ID。
- 第一次 `resume`：Run 在 4 秒后 `failed`，`events` 为空。交付中的错误是 Claude Code 的 `Warning: no stdin data received in 3s, proceeding without it` 与 `Error: No deferred tool marker found in the resumed session …`。原因是 `src/subagents/providers/runtime/external-command.ts` 声明了 `stdin` 参数，却从不写入子进程，也不关闭其标准输入，所以 Claude、Codex、OpenCode 适配器经标准输入传递的提示词都到不了提供方。这影响所有真实的 `start` 与 `resume`；单元测试使用替身执行器，因此没有暴露出来。已在提交 `69be4bc4e` 中修复（启动后写入提示词并关闭标准输入），并补充了用真实子进程验证提示词经标准输入到达的测试。
- 重启调试实例后再次 `resume`：Run `succeeded`，最终回复 `LEMON-5521 FIG-7070`（前半部分是外部会话中原有的口令，说明续接的确实是原会话）。`events` 返回一条 `message` 事件。Session 记录中的 `provider_session_id` 仍是外部 ID，`~/.claude/projects/` 下没有新增会话文件，这一轮追加在原会话文件中。
- 另外两项拒绝路径：对被持有的会话执行 `bind` 返回 `subagent.external_session_held`。已绑定的会话被另一个 `claude -p --resume` 进程打开后（该进程一启动就以原会话 ID 出现在 `claude agents --json` 中，不必等第一条消息），`resume` 返回 `subagent.external_session_held` 且没有启动 Run。

### 6. 停止后台会话（已验证）

- `claude --bg` 要求工作目录已被信任：在本身是 Git 仓库根目录的一次性目录中，它以退出码 1 报“Workspace not trusted”。移走这个一次性目录的 `.git` 后，工作目录归入上层仓库，命令成功并输出短 ID。本次没有修改 Claude Code 的信任配置。
- `claude agents --json` 中该条目为 `kind: "background"`、`id: "0f457782"`、`sessionId` 是以该短 ID 开头的 UUID、`status: "idle"`，另有文档未提到的字段 `state: "done"`（回复完成后）。
- `stop_external` 返回 `outcome: "stopped"`，`observed` 为 `held: false`、`status: idle`。同一时刻 `~/.claude/daemon.log` 记录 `bg settled 0f457782 (killed)`，随后后台服务因 5 秒内没有客户端自行退出。后台进程已退出，默认的 `claude agents --json` 列表中不再有它，`claude agents --json --all` 中仍有它（`state: "done"`，不是 `stopped`），会话文件保留。
- 对 `interactive` 会话执行 `stop_external` 返回 `unsupported`，原因说明只有后台会话有公开的停止接口，持有进程未受影响。

### 7. stream-json 工具调用录制（已验证）

用 ForgeRelay 实际使用的参数（`--print --output-format stream-json --verbose --dangerously-skip-permissions --model haiku`，提示词经标准输入传入）录制了一次真实运行，包含一次 Bash 调用和一次读取不存在文件的 Read 调用。现有归一化代码能正确处理真实格式，没有发现缺陷。真实格式与原手写数据的差异：同一条助手消息的思考块、文本块与工具调用块分属不同的 `assistant` 记录；工具结果的 `content` 是字符串；失败结果没有 `<tool_use_error>` 包裹，而是附带当前工作目录的提示；`system/init` 之前还有 `hook_started` / `hook_response` 记录。去掉本机路径与无关字段后，录制替换了 `claude-stream-tool-run.jsonl`（提交 `922552d6c`）。

### 与文档不一致或文档未覆盖之处

- 文档说 `stop` 后会话进入 stopped 状态。本机在 `claude stop` 之后看到 `--all` 列表中的 `state` 是 `done`。被停止的会话在停止前已经回复完毕，这可能影响取值，没有再做对照实验。
- `claude agents --json` 的后台会话条目带有 `state` 字段，`claude -p` 持有者的 `kind` 是 `interactive`，文档都没有提到；它们不影响适配器的判定。
- 第 3 项的读取限制，以及第 2 项中扣留状态只出现在持有进程输出中，现有参考文档都没有写明。

### 仍未验证

- 桌面端会话作为持有者时的投递表现。按约束，本次没有触碰用户现有的任何会话。
- `crossSessionInbound: refuse` 与收件队列已满时的表现。
- 正在执行一轮的（`busy`）后台会话被停止时的表现。

## 尚未验证的事项

| 事项 | 影响 | 验证方式 |
|---|---|---|
| 对被持有的 Claude 交互式会话执行 `-p --resume` 的实际表现（2026-12-17 已验证：不拒绝，同一文件内并发写入并分叉，见“真实提供方验收（Claude）”第 4 项） | 确认 ForgeRelay 拒绝续接被持有会话是必要的 | 命令行登录后，在一次性会话上实验 |
| ForgeRelay 进程（非子进程）向其他会话投递时的送达与扣留表现（2026-12-17 已验证：需确认权限的模式下被处理，绕过权限模式下被扣留并过期，ForgeRelay 均报告 `delivered`，见第 1、2 项） | 决定结果中各状态的报告方式 | 用一次性会话分别在需确认权限和绕过权限两种模式下实验 |
| `codex queue` 对未接入 daemon 的会话是否有效 | 决定 Codex 被持有会话的覆盖范围 | 一次性 Codex 会话实验 |
| Claude 消息帧格式在后续版本的变化 | 决定版本门控策略 | 跟踪发布说明，并在集成测试中覆盖 |

## 实验残留

`claude -p` 登录失败的一次尝试在 `~/.claude/projects/-home-Akira-Projects-forgerelay/` 下留下了会话记录 `881c79a7-b883-43b7-ac44-c2bbc7f0e531.jsonl`（只有一条“未登录”的错误），没有删除。探测消息只投递给了调研所在会话自己，没有触碰其他会话。

2026-12-17 的 Claude 验收结束后，持有者会话、后台会话与 7677 调试实例都已停止；后台会话用 `claude rm` 移出了列表，一次性目录及其在 `~/.claude/projects/` 下的会话记录都已删除。`claude --bg` 首次运行时创建的 `~/.claude/daemon/` 与 `~/.claude/daemon.log` 属于 Claude Code 自己的状态，予以保留。
