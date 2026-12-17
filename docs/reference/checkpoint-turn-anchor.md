# 检查点的 Host Turn 锚点

`workspace.conversation-health` 的 `turnsSinceLatestCheckpoint` 表示“最近一个持久检查点之后，本 Host conversation 在该 Workspace 上又开始了多少个 Host Turn”。“之后”按 Host Turn 的记录顺序判断，不比较系统时间戳。系统时间可能往回跳（例如 WSL2 周期性校时会让时间回退一秒多），按时间戳比较会把检查点之前记录的 Host Turn 算到检查点之后，或者反过来（议题 #352）。

## Host Turn 序号

每个 ForgeRelay 状态目录有一个 SQLite 状态库 `forgerelay.sqlite`。Host Turn 记录在其中的 `activity_host_turns` 表：

- `turn_sequence` 列保存该 Host Turn 的序号；
- `activity_host_turn_sequence` 表只有一行（`id = 1`），保存这个状态库已经分配出去的最大序号。

`HostTurnStore.begin` 在同一个写事务里把计数加一，并把新值写入新 Host Turn 的 `turn_sequence`。序号因此严格递增，与系统时钟无关；删除 Workspace 的 Activity 历史或按保留期清理 Host Turn 都不会让计数回退。

没有直接使用 SQLite 的 `rowid`：`activity_host_turns` 以 `turn_id` 为主键、没有 `AUTOINCREMENT`，删掉序号最大的若干行之后，新行会重用这些 `rowid`；按保留期清空全部历史后，`rowid` 会从 1 重新开始。

数据库迁移 22（`activity-host-turn-sequence`）为已有 Host Turn 按 `rowid`（即原插入顺序）回填 `turn_sequence`，并把计数初始化为回填后的最大值。

## 检查点状态格式

检查点状态文件 `<stateDir>/workspaces/<workspaceId>/checkpoints.json` 的格式版本升级为 2。版本 2 的每个检查点可以带一个内部字段 `turnAnchor`：创建检查点时，同一状态目录下状态库的 Host Turn 计数值。统计时，`turn_sequence > turnAnchor` 的 Host Turn 算作检查点之后。

`turnAnchor` 只在 ForgeRelay 内部使用，不出现在 `workspace.checkpoint` 的 `create`、`list`、`inspect`、`restore.preflight` 结果中，也不出现在 `workspace.conversation-health` 结果的 `latestCheckpoint` 中。

### 旧版本状态的读取规则

- 版本 1 的文件照常读取，不报错，也不改写。其中的检查点没有 `turnAnchor`。
- 统计时，没有 `turnAnchor` 的检查点退回到旧规则：`created_at > checkpoint.createdAt` 的 Host Turn 算作检查点之后。
- 下一次写入（创建或删除检查点）时文件以版本 2 写回；旧检查点仍然没有 `turnAnchor`，新检查点带 `turnAnchor`。

选择回退而不是在读取或迁移时补算锚点，理由是：

1. 补算只能根据时间戳推断“检查点创建时已有哪些 Host Turn”，依据和旧规则相同，同样受时钟回跳影响，并不更准确；
2. 检查点文件和状态库是两个独立存储，补算需要在读取检查点时跨存储写回，增加失败面；
3. 只有最近一个检查点参与统计，用户创建下一个检查点后，旧检查点就不再影响结果。

写入版本 2 之后，旧版 ForgeRelay 不能再读取这个检查点状态文件。

## 复合工作区的远端成员

复合工作区（Composite Workspace）的成员可以是经工作区中继（Workspace Relay）接入的远端工作区。对这样的成员调用 `workspace.conversation-health` 时：

1. 网关 ForgeRelay 把调用转发给远端执行 ForgeRelay，远端用自己的状态目录得出 Task、检查点和 Git 状态；
2. 网关再用自己状态库里、以复合工作区 ID 记录的 Host Turn 重新计算 `hostTurnCount` 和 `turnsSinceLatestCheckpoint`（`src/mcp/server/workspace/runtime/conversation-health-relay.ts`）。

远端检查点的 `turnAnchor` 是远端状态库的 Host Turn 序号，网关的 Host Turn 序号来自另一个状态库，两者不能比较；远端也不会把 `turnAnchor` 返回给网关。原来的时间戳比较在这里同样不可靠：检查点的 `createdAt` 来自远端主机的时钟，Host Turn 的 `created_at` 来自网关主机的时钟。

因此网关为经它中继创建的远端检查点另外记录一个本地锚点：

- 经网关转发的 `workspace.checkpoint` `create` 成功返回后，网关把“执行工作区 ID + 检查点 ID → 网关状态库当前的 Host Turn 计数”写入网关状态库的 `activity_host_turn_checkpoint_anchors` 表（数据库迁移 23）。执行工作区 ID 是网关上代表该远端工作区的 ID；锚点和它所比较的 Host Turn 在同一个状态库里。
- 重新计算时，网关用远端返回的 `latestCheckpoint.id` 查这张表。查到时按 `turn_sequence > 锚点` 统计；查不到时（检查点不是经这个网关创建的，例如直接在远端主机上创建，或在升级前创建）退回到 `created_at > checkpoint.createdAt` 的旧规则。
- 普通中继工作区（不经复合工作区）不做重新计算，统计完全在远端执行 ForgeRelay 上进行，使用远端检查点自己的 `turnAnchor`。网关仍会记录本地锚点，这样之后把该远端工作区加入复合工作区时也能使用。
- 删除执行工作区的 Activity 历史时，网关一并删除该工作区的本地锚点。
