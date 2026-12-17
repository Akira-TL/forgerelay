# Host 可以控制非 ForgeRelay 创建的 provider 会话

状态：已接受方向；调研已完成（`docs/reference/research/2026-12-external-provider-sessions.md`），“调研结论”中的决定已据此确定，默认开关、消息帧格式与依赖已由用户确认（2026-12-17），概念命名定为 External Provider Session；全部决定已确认，可以进入实现。

ForgeRelay 允许 Host 发现并控制不是由 ForgeRelay 创建的本机 coding runtime 会话，例如用户在终端或 Claude 桌面端开着的 Claude Code 会话。控制包括：列出会话及其状态、读取会话内容、向会话发送消息并取得回复、停止会话中正在进行的执行。典型用途是让 Host 代替用户照看、推动或收尾若干已有会话，而不只是委派全新的 Subagent。

这个决定扩展了 `CONTEXT.md` 中 Subagent 与 Subagent Session 的含义：Subagent Session 不再只能由 ForgeRelay 的 `start` 产生，也可以对应一个先于 ForgeRelay 存在、由用户或其他程序创建的 provider 会话。这类会话在 `CONTEXT.md` 中定名为 External Provider Session（外部 provider 会话）：未被其他进程持有时可以绑定为 Subagent Session；被持有时 ForgeRelay 只能投递消息和读取状态与记录。

## 已确定的边界

以下约束不依赖调研结论，任何实施方案都必须满足：

1. **一次只有一个执行者。** 沿用 Subagent Session “同一时刻至多一个 active execution”的不变量。ForgeRelay 在每次发送前确认没有其他进程正在驱动该 provider 会话；无法确认或已被占用时返回 `subagent.busy` 一类的明确错误，不得静默派生会话副本、不得与正在运行的进程并发写同一会话历史。若 provider 自身在冲突时会创建副本，ForgeRelay 必须识别并拒绝这种结果，而不是把副本当作原会话报告给 Host。
   （2026-12-17 补充）若 provider 自身对同一会话的写入方提供原子、立即拒绝的仲裁，且该仲裁覆盖所有可能的写入方，则以它作为最终确认：ForgeRelay 先用可得的信号预检，执行时 provider 拒绝即如实报告为被持有，不重试、不派生副本。Codex 的线程写锁满足这一条件（`flock` 排他、非阻塞，覆盖同一 `CODEX_HOME` 下的 TUI、`codex exec` 与编辑器扩展，见 `docs/reference/research/2026-12-provider-session-holder-detection.md`）；OpenCode 1.18.34 没有会话锁，不满足。绑定不等于整个绑定期独占：两次执行之间其他写入方仍可以续接该会话，但任一时刻只会有一个写入方。
2. **不提升权限。** 由 ForgeRelay 自己启动执行时（续接未被持有的会话），使用 ForgeRelay 配置的 profile 权限，不继承外部会话原有的权限模式。向被其他进程持有的会话投递消息时，会话按用户为它设定的权限运行，由 provider 自身的入站控制把关；ForgeRelay 不伪造发送方的权限类别，不读取会话令牌或密钥文件冒充会话自身的子进程，不重试绕过被扣留或被拒绝的消息。（此条按调研 R2 修订）
3. **Workspace 归属。** 外部会话只在其工作目录位于当前 Workspace 内时可见、可控；不跨 Workspace、不越过 allowed root。Composite Workspace 按成员 Workspace 各自判定。
4. **不销毁用户数据。** 解除 ForgeRelay 对外部会话的控制、删除对应的 ForgeRelay 记录，都不得删除 provider 自己保存的会话记录、transcript 或 worktree，与“删除 checkout Workspace 不得删除用户项目目录”同理。
5. **provider 机制留在 adapter。** 各 provider 发现、占用判定、发送与停止的具体机制只存在于对应 adapter 中，以能力声明暴露给核心层；不支持某项操作的 provider 明确返回不支持，不用“停止后再续接”等组合动作冒充。
6. **不新增 Core tool。** 新操作挂在现有 `subagent.session` Capability 上，遵守 ADR-0002 的稳定核心工具面。
7. **可审计。** 外部会话的发现、内容读取、发送与停止都作为 Activity 审计事实记录（ADR-0004）。读取到的会话内容按现有 activity 脱敏规则处理，默认向 Host 返回摘要和状态，全文需要显式请求。

## 调研结论

1. **按“是否被其他进程持有”区分两种控制方式，每次操作都重新判定。**
   - 未被持有的会话：通过显式绑定成为 Subagent Session，之后复用现有 `resume`、`status`、`stop`，执行仍是 ForgeRelay 拥有的 Subagent Run。每次执行前再确认一次未被持有；无法确认时拒绝。
   - 被持有的会话：ForgeRelay 只是投递方，不产生 Subagent Run。提供发现、投递消息、读取状态与记录三类操作，结果如实报告“已送达、已扣留、已拒绝”和会话当前状态。不提供停止操作，provider 有公开停止接口的情形（如 Claude 后台会话的 `claude stop`）除外。
2. **对被持有的会话绝不续接。** Claude Code 文档说明，同一会话被两个进程同时续接时会丢消息。因此不能用 `-p --resume` 等续接命令代替投递。
3. **各 provider 的投递入口：** Claude Code 使用有官方文档的会话收件套接字（跨会话消息功能）；Codex 使用官方的 `codex queue`；OpenCode 和 ACP 类 provider 第一期只支持未被持有的会话。
4. **回复通过读取会话记录取得。** ForgeRelay 不实现 provider 的回复地址协议。Claude 会话记录是内部格式，读取时走官方接口，不直接解析 JSONL。
5. **运行过程观察与本 ADR 合并设计。** ForgeRelay 自己执行的续接，其事件挂在 Subagent Run 上；被持有会话的过程只从会话记录读取，不复制进 Activity 审计。
6. **默认关闭，按 provider 分两级开启。** 外部会话控制按 provider 在配置中开启，默认关闭；分“只读”（发现、读取状态与记录）与“写入”（投递、续接、停止）两级，写入级包含只读级。开启即视为用户确认风险，之后不逐次审批。provider 自身的入站控制（如 Claude Code 的 `crossSessionInbound`、`dialogExpiry`）照常生效。
7. **接受 Claude 消息帧格式依赖，并做版本门控。** 向 Claude 会话收件套接字投递时，使用调研得到的消息行格式。只在会话声明的 `peerProtocol` 属于 adapter 已验证的版本时投递，其他版本明确返回不支持；集成测试覆盖该格式。
8. **通过可选 peer 依赖 `@anthropic-ai/claude-agent-sdk` 读取 Claude 会话记录。** 该包在 `peerDependencies` 中标为可选，默认不随 ForgeRelay 安装，需要的用户自行安装：它通过可选依赖附带各平台的 Claude Code 可执行文件（linux-x64 约 303 MB），会使 ForgeRelay 的安装体积约增加一倍，而 ForgeRelay 只用其中直接读取会话文件的 `listSessions()`、`getSessionInfo()`、`getSessionMessages()`。依赖只在 Claude adapter 中动态导入，不进入核心领域模型。未安装时，读取 Claude 会话记录返回不支持并说明原因；发现仍列出被持有的会话，但结果标明未被持有的会话无法列出，因而这些会话也无法绑定；投递、停止与被持有会话的发现不依赖它。

## 调研计划

实施方案的取舍取决于下列问题。每个问题给出要回答什么、用什么证据回答、结论会影响哪项决定。调研实验只在临时目录中新建的一次性会话上进行，并只使用 7677/7678 调试实例，不触碰用户现有会话和 7676 正式实例。

### R1 Claude Code 公开接口的实际行为

- 对一个已在桌面端或终端打开、处于空闲状态的会话执行 `claude -p --resume <id>`，结果是续写同一历史、创建副本，还是与打开它的进程产生冲突？打开它的 UI 之后能否看到这次续写？
- `claude agents --json` 与 `~/.claude/sessions/<pid>.json` 中的 `status`、`pid` 能否可靠判定“正在被驱动”？进程崩溃后残留记录如何识别？
- `~/.claude/projects/<目录>/<sessionId>.jsonl` 会话记录的格式是否有公开说明，跨版本稳定到什么程度？
- 证据：Claude Code 官方文档与 `--help`、版本发布说明、临时会话上的实验。
- 影响：占用判定方式（边界 1）、发送操作对空闲会话是否可行、内容读取是否依赖私有格式。

### R2 Claude Code 运行中会话的私有消息通道

- `~/.claude/sessions/<pid>.json` 中的 `messagingSocketPath`、同目录 `.key`、`peerProtocol`、`peerFeatures` 的作用；是否有官方文档或公开承诺。
- 使用它需要读取的凭据范围；协议版本变化时能否可靠检测并拒绝。
- 证据：官方文档、发布说明、对一次性会话的只读观察。
- 影响：是否支持控制“正在运行的交互式会话”，以及该能力是否默认关闭、需要用户在配置中显式开启。

### R3 其他 provider 的外部会话能力

- Codex：app-server 的线程列表、恢复与运行中插话（turn steer）接口；本地会话存储；与正在运行的 TUI 并存时的行为。
- OpenCode：server 的会话列表与发送接口；能否接入用户已启动的 server，还是只能管理 ForgeRelay 自己启动的实例。
- ACP 类 provider：`session/list`、`session/load` 是否为协议能力，各实现的支持情况。
- Pi：会话文件与 RPC 模式下的恢复方式。
- 证据：各项目官方文档与协议规范。
- 影响：第一期覆盖哪些 provider，以及 adapter 能力声明需要哪些维度。

### R4 Host 侧接口形态

- 在 `subagent.session` 上新增哪些操作：发现外部会话、把外部会话纳入 ForgeRelay 管理、解除管理；已纳入的会话是否直接复用 `resume`、`status`、`stop`。
- 是否需要“纳入管理”这一显式步骤，还是允许 Host 直接对外部会话 ID 发送；两者在审计、占用判定和错误语义上的差别。
- 证据：现有 `subagent.session` 实现、ADR-0002、Capability guide 约定。
- 影响：MCP schema 与 Capability guide 的形态，以及外部会话概念的命名。

### R5 授权与默认开关

- 该能力默认开启还是需要在配置中启用；是否区分“只读发现”和“发送/停止”两级。
- 被控制的会话属于用户本人，参照插件信任取向，倾向于启用即视为确认，不逐次审批；需确认与现有 Hook、profile 权限的衔接。
- 证据：`docs/security.md`、现有配置结构、R2 的凭据结论。
- 影响：配置结构、`docs/security.md` 的边界说明。

### R6 运行过程观察

- 外部会话的执行过程（工具调用、消息）能否以与 ForgeRelay 自建 Subagent Run 相同的事件形式暴露；读取发生在 ForgeRelay 未驱动期间的历史时，如何避免与 Activity 审计重复。
- 证据：R1、R3 的事件输出格式。
- 影响：是否与“运行过程观察”功能合并设计。

## 交付

调研结论写入 `docs/` 下的独立调研记录，并据此更新本 ADR：把“待调研”部分替换为具体决定，补充 `CONTEXT.md` 术语，然后再进入实现。

## Considered Options

- 没有把外部会话控制限定为只读观察，因为用户的使用场景明确需要发送消息和停止执行。
- 没有为外部会话建立与 Subagent Session 平行的新领域对象和独立生命周期，未被持有时复用 Subagent Session 的生命周期，被持有时只作为投递对象（见“调研结论”第 1 条）。
- 没有允许在会话被其他进程占用时并发发送或自动派生副本，因为这会让会话历史分叉，Host 看到的结果与用户界面中的会话不一致。
- 没有在调研前决定是否使用 Claude Code 的私有消息通道，因为它涉及读取凭据和依赖无公开承诺的协议，需要 R2 的证据。
