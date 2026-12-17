# ForgeRelay

ForgeRelay is the local development execution and control context between an MCP
host and the user's real development environment.

## Language

**Host**:
The MCP client that owns the conversation, reasoning, and top-level orchestration. ForgeRelay's product UI target is the ChatGPT Web plugin / Apps SDK Host; local MCP clients are protocol-development aids and do not replace ChatGPT Web UI acceptance.
_Avoid_: Agent runtime, ForgeRelay agent, local plugin runtime

**Workspace**:
A persistent ForgeRelay work identity for one checkout, one managed-worktree work
unit, or one Composite Workspace. Host conversations bind to and reuse a Workspace;
they do not create alternate Workspace identities for the same physical checkout.
A Workspace can be active or closed without losing its identity or durable local
coordination state.
_Avoid_: Allowed root, repository, conversation handle, disposable session

**Closed Workspace**:
A persistent Workspace that is not currently available for ordinary execution but
can be reopened through the normal Workspace open lifecycle. Closing preserves the
Workspace identity and durable coordination state; deletion is the distinct action
that permanently removes ForgeRelay-owned Workspace state.
_Avoid_: Deleted Workspace, stale Workspace, invalid Workspace

**Managed worktree**:
A branch-backed Git worktree created and lifecycle-managed by ForgeRelay for
isolated or parallel work. The physical Git worktree is execution backing for a
persistent Workspace and may be finalized and removed while the Workspace remains
closed and reopenable.
_Avoid_: Sandbox, temporary checkout, Workspace identity

**Task List**:
A persistent, lightweight checklist owned by one Workspace. A Workspace may have
multiple Task Lists for different bodies of work. Task Lists survive Host Turns,
conversation changes, and Workspace close; they are not execution queues, agent
sessions, or Activity history.
_Avoid_: Queue, Goal, Subagent Session, Activity

**Task**:
One work requirement inside a Task List. A Task records the work the Agent needs to
remember and its lightweight progress state; it is not pre-bound by ForgeRelay to
a Subagent, Run, process, worktree, or execution schedule.
_Avoid_: Subagent Run, queue item, Activity, autonomous job

**Hook event**：
ForgeRelay 生命周期中的命名触发点。规则在对应事件发生前后自动求值。
_Avoid_: Plugin event, Git hook

**Hook rule**：
绑定到一个 Hook event 的自动规则。首选形式是一条规则一个独立 Hook file；全局规则与项目规则可以同时生效。
_Avoid_: Permission prompt, approval rule

**Hook file**：
一个独立命名的 `<hook-name>.json` 生命周期规则文件。文件名就是日志和 Agent-visible report 中的 Hook 名。
_Avoid_: Plugin manifest, hook bundle

**Hook handler**：
规则命中后由 ForgeRelay 自动执行的本地命令。handler 可以决定执行结果是否需要向 Agent 报告。
_Avoid_: Plugin, extension

**Hook report**：
一次 Hook handler 执行后返回给 Host/Agent 的结果，用于让 Agent 感知触发、通过或阻断状态。
_Avoid_: Approval, user confirmation

**受治理操作意图（Governed Operation Intent）**：
ForgeRelay 对一次 staging / production 候选操作解析并规范化后冻结得到的不可变对象，绑定 Project 身份、目标与环境引用、操作种类、版本或制品身份以及规范化参数。Agent 可以发起候选操作，但不能修改已经冻结的操作意图，也不能批准它。
_Avoid_: 泛化部署权限、可变工具参数、approval grant

**生产授权（Production Authorization）**：
仅在受治理风险策略要求人工确认时，由用户针对一个精确受治理操作意图作出的独立授权决定。它与 Project execution trust 是不同安全边界；Project 已受信不授予生产权限，一次生产授权也不提升或改变 Project Trust。
_Avoid_: Project Trust、工具权限、Agent approval、所有 production 操作的固定前置步骤

**受治理操作执行器（Governed Operation Executor）**：
ForgeRelay 内部把一个已冻结、已授权的受治理操作意图映射到预先配置执行后端的边界。Agent 只能选择命名操作并提供该操作声明的类型化参数，不能在执行时选择命令、可执行文件、工作目录、环境变量、External MCP server/tool 或其他后端入口。
_Avoid_: 任意 shell、普通 `mcp.external call`、provider-specific deploy API

**受治理环境（Governed Environment）**：
一个 Project 内稳定命名的逻辑环境边界，用于组织受治理目标和后续风险/审批策略；它不是网络地址、credential 或具体执行后端。其身份由 Project ID 与环境 key 共同确定。
_Avoid_: Target、provider endpoint、Workspace

**受治理目标（Governed Target）**：
一个 Project 内稳定命名、且隶属于恰好一个受治理环境的逻辑执行目的地。其身份由 Project ID 与目标 key 共同确定；机器或 provider 侧实际绑定由有效配置解析得到，而不是目标身份本身。
_Avoid_: Environment、raw URL、credential、executor

**受治理风险策略（Governed Risk Policy）**：
Execution ForgeRelay 在操作意图冻结后、执行前应用的 operator-owned policy，直接决定该 Intent 是可自动执行、需要人工生产授权，还是拒绝执行。Project shared config 可以定义操作能力，但不能把 operator policy 从需要确认或拒绝降级成自动执行。
_Avoid_: 固定 production prompt、Agent 自评风险、通用 low/medium/high 标签

**受治理审批界面（Governed Approval Surface）**：
仅在风险策略要求人工生产授权时由 ForgeRelay 返回的 MCP App Review UI。它展示冻结后的安全 Intent 投影，并通过仅 UI 可见的服务端工具提交批准或拒绝；没有可用审批界面的 Host 必须 fail closed，不能退化成 Agent 自批或普通文本确认。
_Avoid_: ChatGPT 原生 tool approval、Activity Panel 提醒、独立授权 token

**受治理执行尝试（Governed Execution Attempt）**：
ForgeRelay 为一个冻结后的受治理操作意图创建的服务端执行记录。副作用提交前可以安全重试 preflight；一旦进入 ForgeRelay 无法证明“尚未产生副作用”的边界，同一 Intent 不得再启动第二次执行，崩溃或断联后的未知结果记为 uncertain 而不是自动重放。
_Avoid_: shell process session、Agent retry loop、authorization grant

**Transform Hook**：
一种使用显式 versioned structured stdin/stdout contract、只修改当前调用数据的 Hook handler。当前仅用于已配置 `mcp.external` 的 request arguments 或 returned MCP result；它不能改写已选择的 server/tool，也不会把 Hook command 自身的文件或网络访问解释为 ForgeRelay 自动权限。
_Avoid_: Automatic dereference, plugin adapter, arbitrary Hook stdout rewrite

**Subagent**:
A bounded provider-backed local coding worker delegated a task and coordinated by
the host through ForgeRelay-owned lifecycle state.
_Avoid_: Host-native subagent, autonomous workflow

**Subagent Session**:
A persistent ForgeRelay identity for one provider-backed Subagent continuation,
bound to the actual Workspace and Execution ForgeRelay that own its execution.
A Subagent Session may receive multiple delegated prompts sequentially, with at
most one active execution at a time. Its Workspace ownership and effective
provider/profile configuration remain stable for the Session's lifetime. A
Session is created by `start`, or by binding an External Provider Session that no
other process holds. It is not a Host conversation, Activity, Task, or long-term
memory record.
_Avoid_: Provider session, Host Turn, Task, conversation

**Subagent Run**:
One bounded execution of one delegated prompt within a Subagent Session. A Run
has its own identity and lifecycle and may succeed, fail, be cancelled, or be
interrupted without terminating the Session. A Run may be observed by an
Activity, but the Run and Activity are distinct concepts.
_Avoid_: Subagent Session, Activity, Task, provider session

**External Provider Session**:
A provider-persisted session that ForgeRelay did not create, such as a Claude Code
conversation or a Codex thread, whose working directory lies within the current
Workspace. While no other process holds it, it may be bound to a Subagent Session
and then continues through the Subagent Session lifecycle. While another process
holds it, ForgeRelay may only deliver messages to it and read its status and
record; such deliveries are not Subagent Runs. Held or not held is re-evaluated on
every operation. See ADR-0010.
_Avoid_: Subagent Session, Host conversation, peer session, provider-internal session object

**Review checkpoint**:
Stored Git-backed state representing a coherent review baseline for workspace
changes.
_Avoid_: Memory, conversation checkpoint

**Media content**:
A transient MCP content payload that ForgeRelay delivers to the Host as part of one tool result, such as an image returned by `read` or relayed from another MCP source. Media content has no independent durable ForgeRelay identity or lifecycle unless it is explicitly materialized into another owned object.
_Avoid_: Artifact, Activity state, Workspace context, persisted binary payload

**Core tool surface**:
The small, stable set of MCP tools ForgeRelay keeps visible for ordinary workspace coding regardless of optional capabilities.
_Avoid_: Minimal tools, default tools

**Capability**:
A ForgeRelay-owned non-core ability that can be discovered after opening a workspace and invoked only when relevant.
_Avoid_: Plugin, hidden tool

**Capability catalog**:
The lightweight workspace-scoped list of available Capabilities returned by `open_workspace`, containing discovery metadata rather than full operating instructions.
_Avoid_: Tool list, capability guide

**Capability guide**:
Version-bound ForgeRelay documentation that explains how to use a Capability correctly, read on demand when the Agent needs the detailed contract.
_Avoid_: Skill, tool description

**Capability gateway**:
The single MCP entry point named `capability` used to inspect and execute registered non-core Capabilities without expanding the always-visible tool surface.
_Avoid_: Plugin runtime, arbitrary RPC

**External MCP configuration**:
The user-owned registry of external MCP servers that ForgeRelay may expose through the `mcp.external` Capability. External MCP configuration can have machine-wide and Workspace-project scope; project scope may refine or override the machine-wide registry without creating new top-level MCP tools. Configuration changes are expected to become usable without restarting ForgeRelay.
_Avoid_: Capability catalog, plugin registry, Host MCP configuration

**External MCP authentication**:
The credentials and authorization state used by one configured external MCP server. A server may require no authentication, user-managed static credentials, or interactive OAuth authorization. OAuth authorization is an explicit human action rather than an Agent-initiated side effect.
_Avoid_: ForgeRelay Host OAuth, Remote Authentication, automatic login

**External MCP credential scope**:
The ownership scope of interactive OAuth credentials for configured external MCP servers. A server declared in the global ForgeRelay MCP configuration owns a global credential identity and is available to Projects through that global configuration. A server declared in a Project MCP configuration owns an independent Project credential identity; copying the same server definition into another Project does not preserve or infer credential identity and requires independent authorization. ForgeRelay does not provide cross-Project OAuth credential sharing.
_Avoid_: Workspace identity, inferred server identity, implicit shared login, static header configuration

**Code intelligence**:
Workspace-aware semantic code information provided through ForgeRelay Capabilities and backed by configured/discovered language servers or, when the user explicitly enabled managed installation, ForgeRelay-private TypeScript/Pyright runtimes.
_Avoid_: Code search, automatic language-server installation

**Language service**:
A ForgeRelay-managed semantic-code service for one canonical language project root and one language-server definition. Logical workspaces that refer to the same physical language project share the same service; distinct managed worktrees or nested language projects naturally use distinct services.
_Avoid_: Workspace process, language-server installation, logical-workspace server

**Language project**:
The nearest language-specific project boundary containing a source path, such as a TypeScript project or Python project nested inside a larger ForgeRelay Workspace.
_Avoid_: Workspace, repository, allowed root

**Language-server definition**:
The ForgeRelay configuration or built-in discovery description that identifies one language-server executable source and the languages/project markers it can serve. The executable may be project/global configured, discovered on `PATH`, or one of the explicitly authorized ForgeRelay-managed TypeScript/Pyright runtimes.
_Avoid_: Language service, installed server, Capability

**External code location**:
A code-intelligence result that points outside the current ForgeRelay Workspace, such as dependency source, a standard library, or a toolchain-provided declaration. It is informative and does not expand ForgeRelay file-access authority.
_Avoid_: Allowed root, mounted dependency, readable external file

**Diagnostic snapshot**:
The latest bounded set of language-server diagnostics ForgeRelay associates with one document at a known freshness point.
_Avoid_: Build log, permanent diagnostic history, Workspace state

**Host Turn**:
One top-level Host execution cycle for project work in a selected Workspace, beginning when the Host starts handling that user input and ending when it produces its final response or the user interrupts the cycle. ForgeRelay associates a Host Turn with a stable Host-provided conversation scope plus `workspaceId` when such a scope exists. A cooperative Host may provide a ForgeRelay-specific conversation scope when the base protocol does not define one. Stateless Hosts that provide no stable conversation identity are intentionally request-scoped; ForgeRelay does not infer a conversation from a connection, transport, or process lifetime. Legacy stateful protocol paths may retain their bounded transport-session compatibility behavior.
_Avoid_: Agent session, provider session, transport session, connection, conversation

**ForgeRelay Panel**:
The single Host-rendered ForgeRelay view associated with one Workspace and one current Host Turn. A different Workspace identity means a different Panel. The Panel keeps Workspace Summary visible above a separately collapsible Activity Panel.
_Avoid_: Workspace Lifecycle App, conversation dashboard, generic tool card

**Workspace Summary**:
The always-visible Workspace context portion of a ForgeRelay Panel. It identifies the selected Workspace and presents the project context relevant to operating in it.
_Avoid_: Workspace Lifecycle App, Activity Panel, workspace selector

**Activity**:
One semantic top-level ForgeRelay operation performed during a Host Turn. Follow-up control calls for the same operation, such as polling a running Bash process, update the existing Activity rather than creating additional Activities.
_Avoid_: RPC call, log line, Hook execution

**Activity Panel**:
The collapsible Activity portion of a ForgeRelay Panel for one Host Turn. It appears only after that Host Turn has at least one Activity; an empty Host Turn has no Activity section or activation indicator. It presents ForgeRelay-owned Activity state but is not an independent App identity or the source of that state.
_Avoid_: Activity, ForgeRelay Panel, conversation dashboard, generic tool card

**Audit Event**:
An immutable local record of one execution fact observed by ForgeRelay, such as an Activity starting, returning control, failing, or a background process later completing.
_Avoid_: Activity, Activity Record, UI event

**Activity Record**:
The queryable representation of one Activity derived from its Audit Events, including the state and detail needed for inspection without making the Activity Panel authoritative.
_Avoid_: Audit Event, Activity Panel, tool response

**复合工作区（Composite Workspace）**：
一种与普通 Workspace 使用相同打开入口、但内部类型不同的 ForgeRelay 工作区。它可以独立存在，并由零个或多个彼此独立、具名且具有明确用途定义的成员 Workspace 组成。复合工作区不直接代表某个挂载工作目录，也不合并成员工作区的文件系统、版本控制状态、进程、钩子、技能、语言服务或活动事实。同一 Host/conversation 工作区绑定中，复合工作区与其成员 Workspace 不能同时作为顶层打开工作区存在；接手复合工作区时，成员只作为该复合工作区内部可选择的执行目标存在。
避免混用：普通 Workspace、文件同步、共享目录、远端工作区

**复合工作区成员（Composite Workspace Member）**：
复合工作区中的一个具名成员，引用一个实际 ForgeRelay Workspace，并带有在复合工作区定义时显式声明的用途说明，帮助 Host/Agent 区分不同执行环境，例如 `code`、`compute`、`dataset`。用途定义只提供 Agent-facing 语义，不产生隐式自动路由、权限或故障转移；实际文件、进程与活动事实仍属于成员引用的 Workspace 及其 Execution ForgeRelay。
避免混用：Workspace、Forge alias、设备、角色权限

**工作区接力（Workspace Relay）**：
一个锻造中继（ForgeRelay）实例把某个工作区的实际执行委托给另一个已经完成远端认证的锻造中继实例，同时保留原宿主连接和对外工作区句柄。工作区接力描述执行位置，不描述如何抵达或认证远端实例。
避免混用：远端认证（Remote Authentication）、文件同步、故障转移

**发起实例（Gateway ForgeRelay）**：
直接连接宿主（Host）、接收模型工具调用，并向模型暴露工作区句柄的锻造中继实例。对于接力工作区，它只负责路由与宿主侧呈现，不拥有远端工作区的执行事实。
避免混用：执行实例（Execution ForgeRelay）、反向代理

**执行实例（Execution ForgeRelay）**：
实际拥有接力工作区的文件系统、版本控制状态、进程、钩子、技能、语言服务以及活动审计状态的远端锻造中继实例。
避免混用：发起实例（Gateway ForgeRelay）、文件副本

**远端认证（Remote Authentication）**：
用户通过命令行（CLI）连接远端锻造中继服务的命令行认证路由，并以现有所有者令牌（owner token）换取后续模型上下文协议（MCP）访问所需访问令牌和刷新令牌的过程。`forgerelay auth` 可以通过 `--token` 显式接收所有者令牌；省略时在交互终端隐藏输入。若同时提供安全外壳链（SSH route）与 `--ssh-auth`，则最终目标机上的固定锻造中继（ForgeRelay）子命令只负责读取该机所有者令牌并通过安全外壳（SSH）的标准输出返回发起进程；发起进程随后仍通过已经建立的服务连接调用与直连完全相同的命令行认证路由。该所有者令牌只允许短暂存在于发起进程内存中，不写入参数、日志、活动审计或远端实例持久化记录。`--ssh-auth` 与 `--token` 互斥，且没有 `-J` 时不得使用。远端认证成功即建立或更新本机的远端实例记录，不再存在独立的“添加远端”步骤。
避免混用：宿主开放授权（OAuth）、工作区接力（Workspace Relay）、网络自动探测

**远端服务目标（Remote Service Target）**：
命令行（CLI）认证中唯一必需的网络目标，可写成主机与端口或完整服务地址。没有安全外壳链（SSH route）时从本机解释并直接访问；存在安全外壳链时从最终安全外壳目标机器解释，并由安全外壳端口转发（SSH Port Forwarding）映射到本机随机高位端口。
避免混用：锻造中继别名（Forge alias）、安全外壳链（SSH route）、工作区路径

**安全外壳链（SSH route）**：
`forgerelay auth` 的可选 `-J` 参数表示完整安全外壳连接链。最后一个节点是最终安全外壳目标，之前的节点按照安全外壳跳板（ProxyJump）顺序使用；只有一个节点时直接连接该节点。锻造中继只把这条链转换为系统安全外壳（SSH）的现有连接与端口转发能力，不实现自己的跳板协议。
避免混用：远端服务目标（Remote Service Target）、工作区接力（Workspace Relay）、多级锻造中继

**锻造中继别名（Forge alias）**：
发起实例本地保存的、用户可修改且在该实例内唯一的远端执行实例名称。工作区接力只通过这个名称选择目标，不暴露远端服务地址、安全外壳目标、网络拓扑或认证材料。
避免混用：安全外壳别名（SSH alias）、实例标识、工作区名称

**命令行认证路由（CLI Authentication Route）**：
锻造中继为命令行（CLI）远端认证提供的无网页认证入口。它与聊天宿主（ChatGPT）使用的开放授权（OAuth）网页流程分离，但签发的访问令牌进入同一令牌校验体系，并用于访问同一个模型上下文协议（MCP）入口。
避免混用：开放授权页面、模型上下文协议入口、接力专用端点
