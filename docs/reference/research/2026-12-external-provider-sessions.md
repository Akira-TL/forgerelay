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

## 尚未验证的事项

| 事项 | 影响 | 验证方式 |
|---|---|---|
| 对被持有的 Claude 交互式会话执行 `-p --resume` 的实际表现 | 目前只有文档证据，结论偏保守 | 命令行登录后，在一次性会话上实验 |
| ForgeRelay 进程（非子进程）向其他会话投递时的送达与扣留表现 | 决定结果中各状态的报告方式 | 用一次性会话分别在需确认权限和绕过权限两种模式下实验 |
| `codex queue` 对未接入 daemon 的会话是否有效 | 决定 Codex 被持有会话的覆盖范围 | 一次性 Codex 会话实验 |
| Claude 消息帧格式在后续版本的变化 | 决定版本门控策略 | 跟踪发布说明，并在集成测试中覆盖 |

## 实验残留

`claude -p` 登录失败的一次尝试在 `~/.claude/projects/-home-Akira-Projects-forgerelay/` 下留下了会话记录 `881c79a7-b883-43b7-ac44-c2bbc7f0e531.jsonl`（只有一条“未登录”的错误），没有删除。探测消息只投递给了调研所在会话自己，没有触碰其他会话。
