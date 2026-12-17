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
