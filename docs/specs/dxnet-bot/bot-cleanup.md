# Bot 好友连接池与清理逻辑（Friendship Lease Pool）

本文描述当前 PostgreSQL 17 架构下 Bot 好友关系的生命周期、租约借用与单写者两阶段驱逐逻辑。

## 数据模型（Single Source of Truth）

相关表由 `backend/src/common/pg/migrations/0015_bot_friendships.sql` 定义，ORM 见 `backend/src/common/pg/schema/ops.ts`：

- `bot_friendships(bot_friend_code, user_friend_code)`
  - `kind`: `cabinet_temp`（已绑定机台 `cabinet_user_id`，可随时通过 SDGB `addRival` 重建）或 `manual`（未绑定机台，需靠用户手工加好友）
  - `state`: 显式有限状态机 `absent -> adding -> active -> evicting -> absent`
  - `cooldown_until`: 空闲保活到期时间（`cabinet_temp` 默认 4 分钟，`manual` 默认 7 天）
  - `last_used_at` / `last_confirmed_at` / `evicting_since`
- `bot_friendship_leases(job_id)`
  - 按 `job_id` 幂等记录正在占用某条 `(bot_friend_code, user_friend_code)` 连接的任务租约，带 `expires_at`（默认 10 分钟安全上限，防任务崩溃泄漏）。

## 路由借用与坏连接自愈

1. **借用热连接**：`JobService.resolveV2UpdateScoreAssignment()` 优先调用 `BotFriendshipPoolService.tryAcquireActiveBot()`（`FOR UPDATE SKIP LOCKED`），仅借用 `state = 'active'` 的连接（严格跳过 `evicting` / `absent` / `adding`），可让连续同步在 4 分钟窗口内零 `addRival` 复用。
2. **坏连接自愈**：若 `update_score` 在首张谱面命中 `FriendVsFriendshipUnconfirmedError`（例如用户在手机端手动删了 Bot），Worker 触发一次 `prepareCabinetFriendship({ force: true })` 重连后重试；若任务最终仍以 `not_friend_with_bot` 失败，Backend 在 `releaseLease(..., { markAbsent: true })` 时立即把该连接标记为 `absent`。
3. **心跳快照对齐**：Worker 上报 `POST /api/v1/workers/bots/status` 时，Backend 调用 `BotFriendshipPoolService.syncSnapshot()` 同步真实 DXNet 好友列表，同时保护进行中的 `evicting` 栅栏、拒绝过时快照复活已删除的 `absent` 行，并在用户从 `manual` 升级绑定机台为 `cabinet_temp` 时按 `last_used_at + 4m` 立即收紧冷却时间。

## 单写者两阶段 CAS 驱逐（CleanupService）

`update_score` 完成后只释放租约并更新 `cooldown_until`（后台 `auto_update` 设为立即过期可驱逐，手动 `user_sync` / `qr_login` 保留 4 分钟温复用），不再行内调用 `removeFriend`。所有好友删除由 `worker/src/common/bots/background-tasks/cleanup-friends.ts` 统一按周期（默认 1 分钟，`CLEANUP_INTERVAL_MS` 可配）执行：

1. 拉取当前 Bot 的已发送好友请求、待接受好友请求和完整好友列表（当好友数 `>= 50` 时提升请求优先级至 `REQUEST_PRIORITY_EMERGENCY_CLEANUP`，防止被后台自动更新饿死）。
2. 调用 `GET /api/v1/workers/dxnet/bots/:botUserFriendCode/active-friend-codes` 清理不在活跃任务中的过期好友请求。
3. **阶段一（CAS 上锁栅栏）**：调用 `POST /api/v1/workers/dxnet/bots/:botUserFriendCode/friendships/claim-evictions`，Backend 在事务内清理过期租约、收敛超时 `evicting`（> 2 分钟）、查齐活跃任务与进行中的 QR 登录 `rivalName`，由 `selectPoolEvictions()`（`backend/src/modules/bots/services/bot-friendship-pool.policy.ts`）选出可驱逐候选并原子更新为 `state = 'evicting'` 后返回。
4. **阶段二（执行删除并提交/回滚）**：Worker 逐个调用 DXNet `removeFriend(friendCode)`，再调用 `POST /api/v1/workers/dxnet/bots/:botUserFriendCode/friendships/complete-eviction` 上报结果 —— 成功收敛为 `absent`，失败回滚为 `active`。

### 驱逐优先级规则（`selectPoolEvictions`）

| 条件 | 结果 |
| --- | --- |
| 存在未过期租约或活跃任务 | 保留 |
| 好友名命中进行中的 QR 登录 `rivalName` | 保留 |
| 新建中的 `adding` 行（`< 90s` 宽限期） | 保留 |
| 未知用户（`users` 表查无此人） | 驱逐 |
| `cabinet_temp` 空闲超过 4 分钟 | 驱逐 |
| `manual` 冷却到期且 `lastActiveAt` 超过 7 天（或为空） | 驱逐 |
| 基础清理后仍超过软上限 **35** | 按 LRU 淘汰空闲连接，优先回收 `cabinet_temp`，再回收 `manual` |
