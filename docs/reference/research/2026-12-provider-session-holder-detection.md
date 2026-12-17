# 调研记录：其他工具如何判断 Codex、OpenCode 会话正被其他进程使用

调研日期 2026-12-17。本机版本：Codex CLI 0.177.3、OpenCode 1.18.34。背景见 `docs/reference/external-provider-sessions.md` 的 Codex、OpenCode 两节：绑定未被持有的会话需要确认“此刻没有别的写入者”，目前两家的绑定一律拒绝。

证据分类：

- **源码确认**：读过对应源码，附固定提交的链接与行号；
- **文档说明**：官方文档或项目自身的设计文档、事后分析；
- **推断**：由源码或文档推出，尚未实验证实；
- **本机只读观察**：只读查看本机文件或内核锁表，未对任何真实会话执行写操作。

阅读的源码版本：

| 代码 | 提交 | 说明 |
|---|---|---|
| `openai/codex` 主干 | [`5d58056a`](https://github.com/openai/codex/tree/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d) | 写锁文件与 `rust-v0.177.3` 标签相比只有一次抽取函数的重构，语义相同（逐行对比过） |
| `sst/opencode` 标签 `v1.18.34` | [`aec0b9a6`](https://github.com/sst/opencode/tree/aec0b9a6d8898f68f923aaf08b7306d931fd9d76) | 与本机版本一致 |
| `sst/opencode` 主干（2.6.0） | [`8b9eb318`](https://github.com/sst/opencode/tree/8b9eb318f0d151c4dc30c956da1130b4646a39ad) | 仅用于说明 2.x 的变化，本机未安装 |
| `Waishnav/devspace` | [`55978128`](https://github.com/Waishnav/devspace/tree/559781284677e5b128aa44a2c95f8bdb0c72b7c0) | ForgeRelay 的上游 |
| `BloopAI/vibe-kanban` | [`09576b3e`](https://github.com/BloopAI/vibe-kanban/tree/09576b3e6589abe3ee11d090fc1abd506bc39272) | |
| `smtg-ai/claude-squad` | [`070eb938`](https://github.com/smtg-ai/claude-squad/tree/070eb9387cda2be2e64aa1a32ee81be160c457a1) | |

下文链接中 `C:` 代表 `https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/codex-rs/`，`O1:` 代表 `https://github.com/sst/opencode/blob/aec0b9a6d8898f68f923aaf08b7306d931fd9d76/packages/`，`O2:` 代表 `https://github.com/sst/opencode/blob/8b9eb318f0d151c4dc30c956da1130b4646a39ad/packages/`。

## 总体结论

1. **Codex 有真正的跨进程单写入者仲裁，OpenCode（1.18.34）没有。** Codex 在创建或续接线程时对 `$CODEX_HOME/thread-writer-locks/<线程 ID>.lock` 加非阻塞排他文件锁，加锁失败立即拒绝，不等待。TUI（无论是否使用守护进程）、`codex exec`、各类 app-server（包括编辑器扩展自带的）都走同一个本地线程存储，因此都受这把锁约束。OpenCode 1.18.34 的会话忙闲状态只在进程内存里，两个进程同时写同一会话都会成功，没有任何一方被拒绝。
2. **调研到的编排器都不判断“别人是否正在使用”。** 它们只续接自己创建、自己持有的会话，或者干脆分叉出新会话；并发冲突交给 Codex 自己的写锁报错。少数第三方工具（Windows Restart Manager、`lsof`）观察写锁文件的持有进程，用于展示或识别，而不是作为写入许可。
3. **对 ForgeRelay 的含义。** Codex 的绑定可以放开：以 Codex 的写锁作为最终仲裁，执行时冲突如实报告为“被持有”；绑定前的预检在 Linux 上可以零干扰地读内核锁表。OpenCode 1.18.34 没有可依赖的仲裁者，任何预检都存在竞态，维持拒绝是唯一满足“无法确认就拒绝”的做法；OpenCode 2.x 新增的共享后台服务登记可以覆盖一部分持有者，但仍不完整。

## 问题 1：其他工具如何判断会话正被使用

### Codex 官方 SDK

- **TypeScript SDK 不做持有判断。**（源码确认）`resumeThread(id)` 只是在下一次运行时给 `codex exec` 加上 `resume <id>` 参数（[`sdk/typescript/src/codex.ts` 第 36 行](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/sdk/typescript/src/codex.ts#L36)、[`sdk/typescript/src/exec.ts` 第 217 行](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/sdk/typescript/src/exec.ts#L217)）。冲突时由 `codex exec` 自己失败。
- **Python SDK 启动私有 app-server。**（源码确认）客户端以 `app-server --listen stdio://` 启动自己的子进程（[`sdk/python/src/openai_codex/client.py` 第 256 行](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/sdk/python/src/openai_codex/client.py#L256)），不连接守护进程，也不查询其他持有者；续接冲突同样由该 app-server 的线程存储报错。
- **VS Code 扩展**闭源，未调研其实现。它运行独立的 `codex` app-server 进程（见 `external-provider-sessions.md`），因此同样使用下文的本地线程存储与写锁（推断）。

### OpenCode 官方 SDK 与 `serve`、`attach`、`web`

- **JS SDK 自己起 server。**（源码确认）`createOpencodeServer()` 执行 `opencode serve --hostname=127.0.0.1 --port=4096`（[`O1:sdk/js/src/server.ts` 第 22–40 行](https://github.com/sst/opencode/blob/aec0b9a6d8898f68f923aaf08b7306d931fd9d76/packages/sdk/js/src/server.ts#L22-L40)），客户端只与这个 server 通信，不发现其他 server。
- **`attach` 需要调用方给出 URL。**（源码确认）`opencode run --attach <url>` 直接用给定地址建客户端（[`O1:opencode/src/cli/cmd/run.ts` 第 190–192、346–353 行](https://github.com/sst/opencode/blob/aec0b9a6d8898f68f923aaf08b7306d931fd9d76/packages/opencode/src/cli/cmd/run.ts#L190-L192)），没有发现机制。
- **服务器内部的忙碌拒绝只在同一进程内有效。**（源码确认）HTTP 接口会返回 `SessionBusyError`（[`O1:opencode/src/server/routes/instance/httpapi/handlers/session-errors.ts` 第 10–16 行](https://github.com/sst/opencode/blob/aec0b9a6d8898f68f923aaf08b7306d931fd9d76/packages/opencode/src/server/routes/instance/httpapi/handlers/session-errors.ts#L10-L16)），依据是该进程内存中的运行器表，见问题 3。

### 编排器

- **devspace（ForgeRelay 上游）**：（源码确认）Codex 驱动以 `codex app-server` 启动自己的子进程，用 `thread/resume` 或 `thread/start` 打开线程（[`src/local-agent-codex.ts` 第 124、187 行](https://github.com/Waishnav/devspace/blob/559781284677e5b128aa44a2c95f8bdb0c72b7c0/src/local-agent-codex.ts#L124)）；OpenCode 驱动启动自己的 `opencode serve`（[`src/local-agent-opencode-server.ts` 第 23–37 行](https://github.com/Waishnav/devspace/blob/559781284677e5b128aa44a2c95f8bdb0c72b7c0/src/local-agent-opencode-server.ts#L23-L37)）。只续接自己创建的会话，没有外部持有判断。
- **vibe-kanban**：（源码确认）后续回合不在原会话上续写，而是**分叉**：Codex 用 `thread/fork`（[`crates/executors/src/executors/codex.rs` 第 606–615 行](https://github.com/BloopAI/vibe-kanban/blob/09576b3e6589abe3ee11d090fc1abd506bc39272/crates/executors/src/executors/codex.rs#L606-L615)），OpenCode 用 `fork_session`（[`crates/executors/src/executors/opencode/sdk.rs` 第 271–281 行](https://github.com/BloopAI/vibe-kanban/blob/09576b3e6589abe3ee11d090fc1abd506bc39272/crates/executors/src/executors/opencode/sdk.rs#L271-L281)）。每个执行都写入自己新建的会话，从设计上回避了单写入者问题。
- **claude-squad**：（源码确认）每个实例是自己启动的 tmux 会话，“resume”指恢复自己暂停的实例（[`app/app.go` 第 770–775 行](https://github.com/smtg-ai/claude-squad/blob/070eb9387cda2be2e64aa1a32ee81be160c457a1/app/app.go#L770-L775)），不接管外部会话。
- **compozy**：（源码确认，引用其注释中的实测结论）经 `codex-acp` 执行 `session/load` 时，若源线程仍被分叉它的进程打开，会收到 “thread … already has an active writer”，compozy 把它当作加载失败处理（[`internal/session/derive_native_bind.go` 第 162–171 行](https://github.com/compozy/compozy/blob/HEAD/internal/session/derive_native_bind.go#L162-L171)）。
- **jetbrains-cc-gui**：（文档说明，该项目的根因分析）`codex exec resume` 与仍存活的上一个 `codex exec` 冲突时，报 `thread-store conflict: thread <id> already has an active writer` 并以退出码 1 退出；其实验显示强杀持有进程后锁随之释放，下一次续接会清理残留锁文件并成功。该文档还指出常驻 app-server 中**空闲**客户端也会继续持有写锁（[`docs/plans/2026-09-29-codex-stability-writer-lock-analysis.md`](https://github.com/zhukunpenglinyutong/jetbrains-cc-gui/blob/HEAD/docs/plans/2026-09-29-codex-stability-writer-lock-analysis.md)，当时版本 0.150.1）。修复方式是在客户端加并发守卫，并把这类错误归为“本地进程重叠、稍后重试”，而不是“线程失效”。
- **codex-provider-sync**：（源码确认）在 Windows 上用 Restart Manager 查询每个 `<UUID>.lock` 文件的持有进程，并复核进程创建时间与映像名为 `codex.exe`，统计“正在使用的会话”；明确不打开、不获取、不释放写锁，且该计数**不参与写入许可**；非 Windows 返回“不支持”（[`src/session-activity.js` 第 12–70、172–188 行](https://github.com/Dailin521/codex-provider-sync/blob/HEAD/src/session-activity.js#L12-L70)，设计说明见其 [ADR-0030](https://github.com/Dailin521/codex-provider-sync/blob/HEAD/docs/adr/0030-writer-owned-session-count.md)）。
- **con-terminal**：（源码确认）用 `lsof` 列出某个 Codex 进程打开的 `thread-writer-locks/<id>.lock` 来识别该终端当前的线程（[`crates/con-agent/src/handoff/codex/evidence.rs`](https://github.com/nowledge-co/con-terminal/blob/HEAD/crates/con-agent/src/handoff/codex/evidence.rs)）。其事后分析记录：TUI 在续接切换的过渡期会**同时持有新旧两把锁**，因此“持有锁”只说明该进程是这些线程的写入者，不能唯一标识“当前”线程（[`postmortem/2026-09-23-handoff-codex-multiple-locks.md`](https://github.com/nowledge-co/con-terminal/blob/HEAD/postmortem/2026-09-23-handoff-codex-multiple-locks.md)）。
- **未调研**：Conductor（闭源）、Sculptor、Terragon、Crystal、Zed 的 ACP 客户端。`zed-industries/codex-acp` 已归档；其行为只通过 compozy 的记录间接得知。

小结：没有任何被调研的项目自行实现“会话是否被他人持有”的判断来授予写入许可。对 Codex，大家依赖 Codex 自身的写锁拒绝；对 OpenCode，大家只操作自己启动的 server 中自己创建（或分叉出）的会话。

## 问题 2：Codex 线程写锁的真实语义

所有引用均为源码确认，除非另行标注。

### 锁的类型

- 实现位于 [`C:rollout/src/writer_lock.rs`](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/codex-rs/rollout/src/writer_lock.rs)。目录名 `thread-writer-locks`、协调文件 `.coordination.lock`（第 20–21 行）。
- 线程锁用 Rust 标准库 `File::try_lock()`（第 95 行），协调锁用 `try_lock()` / `try_lock_shared()`（第 50、60 行）。标准库文档说明：`try_lock` 目前在 Unix 上对应 `flock(LOCK_EX | LOCK_NB)`，在 Windows 上对应 `LockFileEx(LOCKFILE_EXCLUSIVE_LOCK | LOCKFILE_FAIL_IMMEDIATELY)`；锁随文件句柄关闭而释放（Rust 标准库 `std::fs::File::try_lock` 文档注释，[doc.rust-lang.org](https://doc.rust-lang.org/std/fs/struct.File.html#method.try_lock)）。因此它是 **`flock` 类整文件锁**，不是 `fcntl` 记录锁；在 Unix 上是建议性锁，只约束同样调用 `flock` 的进程。
- **本机只读观察**：`/proc/locks` 中两个线程锁文件的 inode 对应 `FLOCK ADVISORY WRITE` 记录，持有者 PID 16739，其命令行为 `codex … app-server --listen unix://`（本机守护进程）。锁文件本身为 0 字节。

### 获取时机

- `WriterLockCoordinator::acquire`（第 45–63 行）：先以共享方式取得协调锁（最多等待 30 秒，见第 154–173 行；进程内第一次获取时若能立即取得排他协调锁，则顺带清理无人持有的残留锁文件，第 49–58、175–222 行），然后对线程锁文件做**非阻塞**排他加锁（第 76–116 行）；函数返回时协调锁随 `File` 丢弃而释放，线程锁由返回的 `WriterLockGuard` 持有。
- 线程存储在以下时机调用 `acquire_writer_lock`（[`C:thread-store/src/local/mod.rs` 第 433–448 行](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/codex-rs/thread-store/src/local/mod.rs#L433-L448)）：
  - 新建线程：[`live_writer.rs` 第 71–74 行](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/codex-rs/thread-store/src/local/live_writer.rs#L71-L74)；附着式分叉还会同时取父线程的锁（第 59–63 行）；
  - **续接线程**：[`live_writer.rs` 第 93–99 行](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/codex-rs/thread-store/src/local/live_writer.rs#L93-L99)，在读取历史之前；
  - 回退、归档、删除：`revert_thread.rs` 第 37 行、`archive_thread.rs` 第 41 行等。
- 锁由线程的实时记录器持有，直到线程关闭：`shutdown_thread` 在第 368 行把记录器移出表，此时守卫被释放（[`live_writer.rs` 第 330–374 行](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/codex-rs/thread-store/src/local/live_writer.rs#L330-L374)）。因此**线程在某个进程中处于已加载状态的整个期间都持有锁，与是否正在执行回合无关**。app-server 在最后一个订阅者离开后默认再保留 60 秒才卸载线程（[`C:core/src/config/mod.rs` 第 4475–4476 行](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/codex-rs/core/src/config/mod.rs#L4475-L4476)，配置项 `thread_unload_delay_secs`）。
- 覆盖范围：生产代码通过 `ThreadStoreBuilder` 在默认配置 `ThreadStoreConfig::Local` 下构造 `LocalThreadStore`（[`C:core/src/thread_store_builder.rs` 第 60–70 行](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/codex-rs/core/src/thread_store_builder.rs#L60-L70)）。`codex exec` 通过进程内 app-server 运行（[`C:exec/src/lib.rs` 第 1163–1164 行](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/codex-rs/exec/src/lib.rs#L1163-L1164)），TUI 与守护进程同样使用 app-server，所以三者都经过同一把锁。锁的命名空间是 `CODEX_HOME`：使用不同 `CODEX_HOME` 的进程彼此不可见。
- 引入版本：提交 [`dc60dadc`（#36389，“Enforce single-writer ownership for all thread histories”）](https://github.com/openai/codex/commit/dc60dadce6)把写锁从分页历史扩展到全部线程历史，包含于 `rust-v0.147.0` 及以后（GitHub compare 显示 `rust-v0.146.0` 不包含、`rust-v0.147.0` 包含）。

### 第二个写入者：拒绝，不等待

- 线程锁 `try_lock` 返回 `WouldBlock` 时，立即返回 `ErrorKind::WouldBlock`，文本 `thread <id> already has an active writer`（[`writer_lock.rs` 第 95–101 行](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/codex-rs/rollout/src/writer_lock.rs#L95-L101)）。“failed to acquire thread writer lock …”只用于其他 I/O 错误（第 103–107 行），不是冲突。
- 线程存储把 `WouldBlock` 映射为 `ThreadStoreError::Conflict`（[`mod.rs` 第 433–448 行](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/codex-rs/thread-store/src/local/mod.rs#L433-L448)），会话初始化再映射为 `CodexErr::InvalidRequest`（[`C:core/src/session_rollout_init_error.rs` 第 17–19 行](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/codex-rs/core/src/session_rollout_init_error.rs#L17-L19)）。app-server 的 `thread/resume` 因此以 JSON-RPC 错误 `-32600` 返回（文档说明：jetbrains-cc-gui 的日志 `thread/resume failed: ... already has an active writer (code -32600)`）。
- 唯一的等待发生在协调锁上：持有排他协调锁的一方（清理残留锁或发布迁移结果）会让其他写入者最多等待 30 秒，超时报 “timed out waiting for the thread writer coordination lock”（第 154–173 行）。
- 上游测试直接验证了拒绝语义：`writer_locks_reject_competing_owners_and_release_their_files`（[`C:rollout/src/writer_lock_tests.rs` 第 15–73 行](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/codex-rs/rollout/src/writer_lock_tests.rs#L15-L73)）；跨两个 `LocalThreadStore` 的冲突测试见 [`mod.rs` 第 1940–1966 行](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/codex-rs/thread-store/src/local/mod.rs#L1940-L1966)。

### 是否有公开的查询方式

- **没有公开接口。** app-server 协议中没有查询写锁的方法；`thread/loaded/list` 与 `thread/read` 只反映被查询的那个 app-server 自己加载的线程。
- **Codex 内部有一个无竞态的探测写法**，可作为外部探测的参照：`try_acquire_for_publication` 先取**排他**协调锁，再对线程锁文件 `try_lock`，文件不存在视为空闲（[`writer_lock.rs` 第 118–136 行](https://github.com/openai/codex/blob/5d58056a79eaf1a714daf85a3fe4ee35eb35b44d/codex-rs/rollout/src/writer_lock.rs#L118-L136)）。注释说明：所有写入者都要先取协调锁再开线程锁，所以持有排他协调锁期间探测结果不会被并发写入者改变。持有排他协调锁时，其他 Codex 写入者是**等待**（最多 30 秒），不会因探测而失败。
- 锁文件是否存在不代表被持有：守卫释放时只有能立即取得排他协调锁才删除文件，否则留给下一个写入者清理（第 225–256 行）。本机即有残留文件的情况，必须看锁状态而不是看文件。

## 问题 3：OpenCode 的会话锁、实例登记与并发打开

### 1.18.34（本机版本）

- **没有会话锁。**（源码确认）OpenCode 有一个基于目录的进程间锁 `Flock`，锁目录为 `<state>/locks`（[`O1:core/src/util/flock.ts` 第 19–22 行](https://github.com/sst/opencode/blob/aec0b9a6d8898f68f923aaf08b7306d931fd9d76/packages/core/src/util/flock.ts#L19-L22)），但调用方只有 npm 安装、仓库缓存、配置、插件与 MCP 认证（`core/src/npm.ts`、`core/src/repository-cache.ts`、`opencode/src/config/config.ts`、`opencode/src/plugin/*.ts`、`opencode/src/mcp/auth.ts`），没有任何会话相关调用。本机只读观察：`~/.local/state/opencode/locks/` 为空目录。
- **忙闲状态只在进程内存。**（源码确认）`SessionRunState` 用进程内的 `Map<SessionID, Runner>` 判断忙碌并抛出 `BusyError`（[`O1:opencode/src/session/run-state.ts` 第 35–75 行](https://github.com/sst/opencode/blob/aec0b9a6d8898f68f923aaf08b7306d931fd9d76/packages/opencode/src/session/run-state.ts#L35-L75)）；`SessionStatus` 同样是内存 `Map`，空闲时删除条目（[`O1:opencode/src/session/status.ts` 第 26–48 行](https://github.com/sst/opencode/blob/aec0b9a6d8898f68f923aaf08b7306d931fd9d76/packages/opencode/src/session/status.ts#L26-L48)）。
- **没有实例登记。**（源码确认）
  - TUI 默认**不监听任何端口**：只有显式给出 `--port`、`--hostname` 或启用 mDNS 时才让工作线程启动 HTTP server，否则通过工作线程内的 RPC 调用（地址为虚拟的 `http://opencode.internal`）（[`O1:opencode/src/cli/cmd/tui.ts` 第 233–249 行](https://github.com/sst/opencode/blob/aec0b9a6d8898f68f923aaf08b7306d931fd9d76/packages/opencode/src/cli/cmd/tui.ts#L233-L249)）。这更正了 `external-provider-sessions.md` 与 `2026-12-external-provider-sessions.md` 中“TUI 默认在随机端口起 server”的说法：默认 TUI 根本没有可连接的 server。
  - `serve`、`web` 端口参数默认 0，0 表示先试 4096、失败再取随机端口（[`O1:opencode/src/cli/network.ts` 第 6–33 行](https://github.com/sst/opencode/blob/aec0b9a6d8898f68f923aaf08b7306d931fd9d76/packages/opencode/src/cli/network.ts#L6-L33)、[`O1:opencode/src/server/server.ts` 第 117–122 行](https://github.com/sst/opencode/blob/aec0b9a6d8898f68f923aaf08b7306d931fd9d76/packages/opencode/src/server/server.ts#L117-L122)）。
  - 唯一的发现机制是 mDNS（Bonjour，服务名 `opencode-<端口>`），默认关闭（[`O1:opencode/src/server/mdns.ts` 第 6–20 行](https://github.com/sst/opencode/blob/aec0b9a6d8898f68f923aaf08b7306d931fd9d76/packages/opencode/src/server/mdns.ts#L6-L20)、`network.ts` 第 17–21 行），而且只登记端口，不登记会话。
  - 进程只把自己的 PID 写入环境变量 `OPENCODE_PID`（[`O1:opencode/src/index.ts` 第 77 行](https://github.com/sst/opencode/blob/aec0b9a6d8898f68f923aaf08b7306d931fd9d76/packages/opencode/src/index.ts#L77)），不写 PID 或端口文件。
- **多个进程同时打开同一会话：都能写，不拒绝。**（源码确认 + 推断）数据库为 SQLite WAL，`busy_timeout` 5 秒（[`O1:core/src/database/database.ts` 第 27–29 行](https://github.com/sst/opencode/blob/aec0b9a6d8898f68f923aaf08b7306d931fd9d76/packages/core/src/database/database.ts#L27-L29)）。会话事件在事务中按 `最新序号 + 1` 追加（[`O1:core/src/event.ts` 第 238–349 行](https://github.com/sst/opencode/blob/aec0b9a6d8898f68f923aaf08b7306d931fd9d76/packages/core/src/event.ts#L238-L349)），所以序号表不会损坏；事件的 `owner_id` 只在远程工作区同步回放时使用（`strictOwner`，[`O1:opencode/src/server/routes/instance/httpapi/handlers/sync.ts` 第 51 行](https://github.com/sst/opencode/blob/aec0b9a6d8898f68f923aaf08b7306d931fd9d76/packages/opencode/src/server/routes/instance/httpapi/handlers/sync.ts#L51)），本地进程不声明所有者。由此推断：两个进程同时在同一会话上跑回合时，两边各自认为自己空闲，消息与工具结果交错写入同一会话，双方都不会报错。同步模块的设计文档写明“only one device is allowed to write”（[`O1:opencode/src/sync/README.md`](https://github.com/sst/opencode/blob/aec0b9a6d8898f68f923aaf08b7306d931fd9d76/packages/opencode/src/sync/README.md)），但这是设计前提，代码并未在本地进程之间强制执行。

### 2.x（主干 2.6.0，本机未安装）

- **新增共享后台服务与登记文件。**（源码确认 + 文档说明）后台服务把 `url`、`pid`、`version`、`password` 写入 `$XDG_STATE_HOME/opencode/service.json`（默认 `~/.local/state/opencode/service.json`，权限 0600），客户端只读该文件并做健康检查即可连接（[`O2:client/src/effect/service.ts` 第 14–30、141–158 行](https://github.com/sst/opencode/blob/8b9eb318f0d151c4dc30c956da1130b4646a39ad/packages/client/src/effect/service.ts#L14-L30)、[`O2:client/src/service-probe.ts` 第 43–45 行](https://github.com/sst/opencode/blob/8b9eb318f0d151c4dc30c956da1130b4646a39ad/packages/client/src/service-probe.ts#L43-L45)；官方排障文档 “Service files” 一节，[`services/site/src/docs/content/troubleshooting.mdx`](https://github.com/sst/opencode/blob/8b9eb318f0d151c4dc30c956da1130b4646a39ad/services/site/src/docs/content/troubleshooting.mdx)）。CLI 默认连接或自动启动这个共享服务（[`O2:cli/src/services/server-connection.ts` 第 27–67 行](https://github.com/sst/opencode/blob/8b9eb318f0d151c4dc30c956da1130b4646a39ad/packages/cli/src/services/server-connection.ts#L27-L67)）。
- **仍有不登记的 server。**（源码确认）`--standalone` 或在服务配置中禁用后台服务时，CLI 启动私有的 `serve --stdio --port 0` 子进程（[`O2:cli/src/services/standalone.ts` 第 17–33 行](https://github.com/sst/opencode/blob/8b9eb318f0d151c4dc30c956da1130b4646a39ad/packages/cli/src/services/standalone.ts#L17-L33)），`--server <url>` 则连接任意 server；这些都不出现在 `service.json` 中。
- **活跃会话可查询，但仅限该 server。**（源码确认）server 提供 `session.active`，返回该进程运行协调器中的会话（[`O2:server/src/handlers/session.ts` 第 219–223 行](https://github.com/sst/opencode/blob/8b9eb318f0d151c4dc30c956da1130b4646a39ad/packages/server/src/handlers/session.ts#L219-L223)）；协调器的 `isActive` 是进程内 `Map` 查询（[`O2:core/src/session/run-coordinator.ts` 第 76、132 行](https://github.com/sst/opencode/blob/8b9eb318f0d151c4dc30c956da1130b4646a39ad/packages/core/src/session/run-coordinator.ts#L132)）。
- **数据库中的执行声明不是互斥锁。**（源码确认）回合开始时把 `time_suspended` 写入会话行，作为崩溃后恢复回合的预写标记；已声明时再次声明是零行更新、不报错（[`O2:core/src/session/store.ts` 第 325–335 行](https://github.com/sst/opencode/blob/8b9eb318f0d151c4dc30c956da1130b4646a39ad/packages/core/src/session/store.ts#L325-L335)、[`O2:core/src/session/execution.ts` 第 100–107 行](https://github.com/sst/opencode/blob/8b9eb318f0d151c4dc30c956da1130b4646a39ad/packages/core/src/session/execution.ts#L100-L107)）。它能提示“有回合在进行或进程崩溃遗留”，但不能区分两者，也不阻止第二个进程。

## 问题 4：ForgeRelay 可采用的判定方案

### Codex

| 方案 | 做法 | 可靠性 | 代价与限制 |
|---|---|---|---|
| A. 以 Codex 写锁为最终仲裁 | 绑定后的续接照常执行 `codex exec resume <id>`；若 Codex 以非零码退出且错误含 `already has an active writer`，报告为“被持有”（`refused`/`held`），不重试、不归为模型失败 | 高。加锁是原子的非阻塞 `flock`/`LockFileEx`，覆盖同一 `CODEX_HOME` 下所有本地线程存储写入者（TUI、守护进程、编辑器扩展的 app-server、`codex exec`），Codex ≥ 0.147.0（源码确认） | 只在执行时才知道；错误文本不是公开契约，只能匹配标准错误；不覆盖使用其他 `CODEX_HOME` 的进程；网络文件系统上的 `flock` 语义未调研 |
| B1. Linux 只读预检 | 读 `/proc/locks`，若某条 `FLOCK … WRITE` 记录的设备号与 inode 等于 `<CODEX_HOME>/thread-writer-locks/<id>.lock`，则视为被持有，并可得到持有 PID；锁文件不存在或无记录则视为未被持有 | 高（同 A 的覆盖面），且完全不干扰 Codex：不打开、不加锁（本机只读观察已验证可行） | 仅 Linux（含 WSL）；结果是时点快照，探测后到执行前仍可能有人续接，因此仍需 A 兜底；读 `/proc/locks` 与 `stat` 之间锁文件可能被删除重建，需要前后各取一次 inode 比对 |
| B2. 跨平台主动探测 | 照搬 Codex 的 `try_acquire_for_publication`：排他取协调锁 → 对线程锁 `try_lock` → 立即释放两者 | 高，且无竞态（与 Codex 内部探测同构） | Node.js 没有内置 `flock`，需要原生模块或外部辅助程序（Linux 的 `flock` 命令可嵌套实现，macOS 默认没有该命令）；探测期间其他 Codex 写入者会等待（不会失败）；依赖 Codex 内部协议，升级可能变化；同样需要 A 兜底 |
| B3. 观察文件打开者 | Windows 用 Restart Manager、macOS/Linux 用 `lsof` 查谁打开了锁文件（codex-provider-sync、con-terminal 的做法） | 中。Codex 只在持锁期间保持锁文件打开，但清理残留锁、加锁失败时也会短暂打开 | 平台各异、需要外部进程；只适合展示，不适合作为写入许可 |
| C. 守护进程视图（现状） | `thread/loaded/list` | 只覆盖守护进程，不能判定“未被持有” | 保留用于投递与忙闲状态展示 |

**推荐：** 以 A 作为绑定后每次续接的硬性仲裁，这是唯一真正保证“同一时刻只有一个写入者”的手段，其他工具也都依赖它。绑定前的 `holderStatus` 组合使用：守护进程已加载 → 被持有（附忙闲状态）；否则在 Linux 上用 B1 判定写锁；在 B1 不可用的平台上返回“无法判定”。是否允许在“无法预检、但执行时 Codex 会原子拒绝”的平台上放开绑定，属于对 ADR-0010“无法确认就拒绝”的解释，需要产品决定。

**需要注意的语义缺口：** ForgeRelay 只在执行 `codex exec resume` 期间持锁。两个回合之间锁被释放，用户可以在 TUI 中续接这个已绑定的线程；下一次 ForgeRelay 续接会被 A 拒绝，不会产生并发写入，但“绑定”并不意味着在整个绑定期内独占。若要在绑定期内持续独占，ForgeRelay 需要自己长期加载该线程（例如保持一个自己的 app-server 进程），这会改变进程生命周期，属于产品决定。

### OpenCode

| 方案 | 做法 | 可靠性 | 代价与限制 |
|---|---|---|---|
| A. 维持拒绝（现状） | `holderStatus` 抛出“无法判定” | 满足规格 | 不能绑定 |
| B. 进程枚举的保守判定 | 枚举本机 `opencode` 进程（排除 ForgeRelay 自己启动的），任一存在且无法排除即“无法判定”，一个都不存在才视为未被持有 | 低到中。“没有任何 OpenCode 进程”是较强的否定证据（推断），但 OpenCode 没有任何仲裁者，探测后到执行前新启动的进程无法被阻止或发现，竞态无法消除 | 跨平台枚举进程与识别命令行；只要用户开着任何 OpenCode 窗口就无法绑定 |
| C. 2.x 服务登记 + `session.active` | 读 `service.json`，向共享服务查询活跃会话 | 中。覆盖默认使用共享服务的客户端，不覆盖 `--standalone`、禁用服务、连接其他 server 的客户端；只能看到正在跑回合的会话，空闲但已打开的会话不可见；同样没有仲裁 | 需要 OpenCode 2.x，适配器整体需要按 2.x 重写 |
| D. 改为分叉（vibe-kanban 做法） | “绑定”时分叉出 ForgeRelay 自有的新会话，在新会话上续接 | 高：从设计上没有第二个写入者 | 语义从“接管原会话”变为“基于原会话继续”，原会话不再收到后续内容；需要产品决定 |

**推荐：** 对本机的 OpenCode 1.18.34 维持拒绝。源码中既没有会话锁，也没有实例登记，任何预检都无法排除竞态，也没有 Codex 那样执行时的兜底拒绝。若产品上需要“对 OpenCode 会话继续工作”，可靠路径是 D（分叉），而不是判定持有状态。C 只有在决定支持 OpenCode 2.x 后才值得做，且仍需保留“无法判定”分支。

## 已确认：`codex exec resume` 的写锁冲突（实验，2026-12-17）

在临时 `CODEX_HOME`（位于 `.forgerelay-debug/` 下，用完删除，未触碰 `~/.codex`）中，以 Codex CLI 0.177.3 实验。模型请求指向本机一个只记录请求的假 Responses 端点（`config.toml` 中自定义 `model_provider`，`base_url` 为 `127.0.0.1`），由此可判断冲突前是否发生过模型调用。先用 `codex exec` 建出一个线程，再分两种方式制造第一个写入者：

- **辅助进程持锁**：`flock -x <CODEX_HOME>/thread-writer-locks/<id>.lock -c 'sleep 30'`；
- **真实 Codex 持锁**：另一个 `codex exec resume <id>` 正在等待（假端点挂起不响应）。

两种情况下第二个 `codex exec --json … resume <id>` 的结果相同：

- **退出码 1**，约 1 秒内退出，不等待；
- **标准输出为空**：不输出 `thread.started` 或任何 JSON 事件；
- **标准错误**（时间戳与线程 ID 为示例）：

  ```text
  2026-12-17T11:22:24.447848Z ERROR codex_core::session::session: failed to initialize thread persistence: thread-store conflict: thread <id> already has an active writer
  2026-12-17T11:22:24.447962Z ERROR codex_core::session: Failed to create session: thread-store conflict: thread <id> already has an active writer
  Error: thread/resume: thread/resume failed: thread <id> already has an active writer (code -32600)
  ```

- **冲突发生在任何模型调用之前**：第二个进程运行期间假端点没有收到请求；对照组（无持有者）的同一命令会发出 `POST /v1/responses`。
- 真实 Codex 持锁时，`/proc/locks` 中该锁文件 inode 对应一条 `FLOCK ADVISORY WRITE` 记录，PID 为持锁的 `codex` 进程；持锁进程退出后记录消失，下一次续接成功。

实验中还观察到 **`/proc/locks` 的一个盲区**：`flock` 命令加锁后其父进程被杀，锁随继承的文件描述符留在子进程 `sleep` 中，第二个续接仍然冲突，但 `/proc/locks` 已不再列出这条锁。Linux 内核在加锁进程已退出（或其 PID 在观察者的 PID 命名空间中不可见）时不显示该条记录（Linux `fs/locks.c` 的 `locks_show` 在转换后的 PID 为 0 时跳过，与实验现象一致）。Codex 在自己的进程中持锁，Rust 标准库默认以 `O_CLOEXEC` 打开文件（推断：锁描述符不会被它启动的命令继承），正常情况下记录可见；但在“加锁进程已退出而描述符被继承”或“持锁进程位于观察者看不到的 PID 命名空间”时，`/proc/locks` 的“无记录”不能证明未被持有。因此 `/proc/locks` 只作为预检，执行时的写锁冲突仍是最终仲裁。

## 2026-12-17 真实提供方验收（Codex）

对应议题 #351 中 Codex 的部分。以真实的 Codex CLI 0.177.3，通过 `127.0.0.1:7678` 调试实例的真实 HTTP、OAuth、MCP 路径调用 `subagent.session`，检验外部 provider 会话在真实路径上的表现。

**环境与隔离。**

- ForgeRelay 取 `main`（`92acbf1f6`）加本次修复，以 `src/cli.ts serve` 启动；配置目录与状态目录都在 `.forgerelay-debug/` 下的临时目录中，配置为 `subagents: true`、`externalProviderSessions.codex = "write"`。调试实例的环境里设置了临时 `CODEX_HOME`，未连接 7676 实例。
- 临时 `CODEX_HOME` 中的 `config.toml` 把模型请求指向本机的假 Responses 端点：它只记录请求（含 `session_id` 请求头，即线程 ID，以及最后一条用户消息），返回一个最小的合法 SSE 回复；最后一条用户消息含特定标记时挂起不响应，用来制造持锁的 `codex exec`。
- 守护进程为自己启动的 `codex app-server --listen unix://`。Codex 把控制套接字建在 `/tmp/codex-daemon-<uid>/<哈希>`，`$CODEX_HOME/app-server-control/app-server-control.sock` 是指向它的符号链接；哈希随 `CODEX_HOME` 不同，因此与用户守护进程的套接字路径不同，两者互不可见。“守护进程加载线程”由一个经 `codex app-server proxy` 调用 `thread/resume` 并保持连接的客户端完成。
- 调试实例的 `CODEX_COMMAND` 指向一个包装脚本：记录每次调用的参数后原样执行真实的 `codex`，不改 `CODEX_HOME`。下文“调用记录”即来自它。竞争实验中它在执行 `exec` 前等待 5 秒。
- 前后对比用户 `~/.codex/thread-writer-locks` 与 `~/.codex/sessions` 的文件列表（只列文件名），两者完全相同。

**1. 发现。** 三个线程 T1、T2、T3 由 `codex exec` 建出，T1 由自己的守护进程加载。`discover` 返回三个线程：T1 为 `held: true`、`status: idle`，不带 `providerStatus`；T2、T3 为 `held: false`、`status: idle`、`providerStatus: notLoaded`。另以挂起的 `codex exec resume` 持有 T2 时，T2 为 `held: true`、`status: unknown`、`providerStatus: writerLocked`，`/proc/locks` 中有该锁文件 inode 对应的 `FLOCK ADVISORY WRITE` 记录，PID 为持锁的 `codex`。与文档一致。`codex exec` 建出的线程没有名称，结果中不带 `name`。

**2. 投递。**

- 对守护进程已加载、空闲的 T1 投递：`outcome: delivered`。调用记录依次为 `app-server proxy`（核心的发现）、`--version`、`app-server proxy`（投递前的持有判定）、`queue --thread=<T1> --message=<文本>`、`app-server proxy`（投递后的观察），没有 `--resume`。约 0.1 秒内假端点收到一次 `session_id` 为 T1、最后一条用户消息为投递文本的请求：空闲线程立即开始处理队列消息。第一次投递的 `observed` 为 `held: true, status: busy`（回合进行中），第二次为 `idle`（假端点回复快，回合已结束），两者都是观察时点的真实状态。
- 对未加载的 T2 投递：`subagent.external_session_not_held`，调用记录中没有 `queue`。与文档一致。

**3. `codex queue` 对未接入守护进程的会话。**

- T2 由挂起的 `codex exec resume` 持有、守护进程未加载时，直接执行 `codex queue --thread=<T2> --message=…`：**退出码 0**，标准输出 `Queued message <消息 ID> for thread <T2>.`。消息写入 `$CODEX_HOME/queue_1.sqlite` 的 `queued_items`，持有线程的 `codex exec` 没有处理它（假端点没有收到）。
- T2 由 `codex --no-daemon resume <T2>`（伪终端中的 TUI，进程自己持有写锁）持有时结果相同：退出码 0，消息留在持久队列，TUI 没有处理。
- 持久队列中的消息会在之后某个进程续接该线程时被取出：结束上述 `codex exec` 后再执行一次 `codex exec resume <T2> <提示词>`，它先完成自己的回合，随后为排队的消息开启新回合，接着进程退出，这个回合记为 `turn_aborted`，没有发出模型请求；消息已从队列删除，只留在会话记录中。
- 结论：`codex queue` 的退出码 0 只表示消息进入了持久队列，不表示持有者会处理它。只有守护进程加载的线程才会立即处理。ForgeRelay 投递前要求守护进程已加载该线程，这一步是必要的；去掉它会把留在队列中的消息报告为 `delivered`。
- 经 ForgeRelay 对这类线程投递：发现结果为 `held: true`（`writerLocked`），投递返回 `subagent.external_session_not_held`，没有调用 `codex queue`。修复前错误信息写的是 “is not held by another process”，与发现结果矛盾（见下文“发现的缺陷”）。

**4. 绑定与续接。**

- 对未被持有、写锁空闲的 T3 执行 `bind`：成功，创建 idle 的 Subagent Session，`externalProviderSessionId` 为 T3。随后 `resume` 的调用记录为 `app-server proxy`、`--version` 两次、`exec --json --sandbox workspace-write --cd <Workspace> --config approval_policy="never" resume <T3>`；假端点收到一次 `session_id` 为 T3、内容为本次提示词的请求，Run 为 `succeeded`，T3 的会话记录中出现提示词与回复，会话文件总数不变（没有派生副本），Session 的 `providerSessionId` 仍为 T3。修复 stdin 缺陷之前，这次 Run 一直停在 `running`（见下文）。
- 另一个 `codex exec resume <T3>` 挂起持锁时 `resume`：复查即拒绝，`subagent.external_session_held`（“… is held by another process (status unknown) and cannot be resumed. Nothing was started.”），调用记录只有 `app-server proxy` 与 `--version`，ForgeRelay 没有执行 `exec`。
- 执行时仲裁：让包装脚本在 `exec` 前等待 5 秒，复查通过后、真正执行前启动另一个挂起的 `codex exec resume <T3>` 抢先持锁。ForgeRelay 只执行了一次 `exec`，Run 为 `failed`；交付记录为 `errorCode: "subagent.external_session_held"`，错误信息为 `subagent.external_session_held: Codex refused to resume thread <T3> because another Codex process holds its thread writer lock; nothing was run. Codex reported: Error: thread/resume: thread/resume failed: thread <T3> already has an active writer (code -32600)`；`subagent_result` Activity 的结果中带同一 `errorCode`。假端点没有收到这次提示词，T3 的会话记录中也没有；会话文件总数不变，Session 的 `providerSessionId` 不变。与文档一致。
- 预检：挂起的 `codex exec resume <T2>` 持锁期间 `bind` T2，`/proc/locks` 中有该锁文件 inode 的记录，绑定返回 `subagent.external_session_held`（“… (status unknown) and cannot be bound”）；持有者退出后再绑定成功。守护进程加载的 T1 绑定同样被拒绝，状态为 `idle`。

**5. 守护进程未运行。** 停止自己的守护进程后（Codex 删除了套接字与符号链接），`discover`、`bind`、已绑定 Session 的 `resume` 与 `deliver` 都返回 `subagent.external_session_holder_unknown`，错误信息保留 `codex app-server proxy` 的原文（`failed to connect to socket at <CODEX_HOME>/app-server-control/app-server-control.sock … No such file or directory`）。每次调用只执行了一次 `app-server proxy`，没有退回到只看写锁，`codex app-server proxy` 也没有自行启动守护进程。与文档一致。

**发现的缺陷（已修复）。**

- `runExternalCommand`（`src/subagents/providers/runtime/external-command.ts`）从不把 `request.stdin` 写入子进程，也不关闭标准输入。Codex、Claude Code、OpenCode 的适配器都通过标准输入传提示词，于是 `codex exec … resume <id>` 输出 “Reading prompt from stdin...” 后一直等待，Run 停在 `running`；同一命令在标准输入关闭时立即发出模型请求。Claude 验收中发现了同一缺陷并已修复（提交 `69be4bc4e`），本分支直接拣选该提交，修复后 `resume` 成功。
- 投递的 `subagent.external_session_not_held` 丢掉了适配器给出的原因，一律写 “is not held by another process”。被守护进程之外的写入者持有的 Codex 线程在发现结果中是 `held: true`，投递却报告“没有进程持有”。现在错误码不变，错误信息改为附上适配器原因，例如 “cannot receive a delivery: Codex thread <id> is not loaded by the local Codex app-server daemon.”。

**与文档不一致之处。** 除上面两个缺陷外，实测行为与 `docs/reference/external-provider-sessions.md` 的 Codex 一节一致。

**值得产品判断的观察（未改动）。**

- 发现结果的 `held` 与投递的可达性不是一回事：`held: true`、`providerStatus: writerLocked` 的线程不能投递。Host 只能从 `providerStatus` 区分。是否在发现结果中直接标明“可投递”，属于产品决定。
- 他人留在持久队列中的消息会被 ForgeRelay 自己的 `codex exec resume` 取出：已绑定 Session 的执行完成本次回合后，Codex 会为排队消息开启新回合并随进程退出而中止，消息从队列中消失，只留在会话记录中。

## 仍无法确认的事项

1. VS Code 扩展是否使用与终端相同的 `CODEX_HOME`：本机只读观察（2026-12-17）到扩展自带的 `codex` 进程环境中没有 `CODEX_HOME`，打开的是 `~/.codex` 下的数据库，与终端的默认值相同；用户在扩展中另设 `CODEX_HOME` 的情况未验证，那时它的线程与锁在另一个命名空间，方案 A、B1 都看不到。
2. macOS 与 Windows 上的预检手段未实测（B2、B3）；`flock` 在网络文件系统上的行为未调研。
3. OpenCode 1.18.34 两个进程并发在同一会话上跑回合的实际后果（交错写入）是由源码推断，未实验。
4. Conductor、Sculptor、Terragon、Crystal、Zed ACP 客户端未调研；`codex-acp` 的冲突行为只来自 compozy 的记录。
5. 守护进程已加载、正在执行回合（`busy`）的线程收到 `codex queue` 后，是否在安全点处理队列消息：验收只覆盖了空闲线程（立即处理）。
6. 编辑器扩展自带的 app-server 加载的线程收到 `codex queue` 后的行为未实测；推断与 `--no-daemon` 的 TUI 相同，消息只进入持久队列。
