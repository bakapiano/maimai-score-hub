# Auto-Update V2 详细设计方案

> 状态: 已定稿（本地留档，待拆 PR 实施）  
> 基线日期: `2027-01-02`  
> 目标架构: PostgreSQL 17 + Drizzle + Redis + NATS JetStream + `BotFriendshipPoolService` + `UpstreamCircuitService`  
> 核心目标: 基于已实测可用的上游接口，构建一套支持与 V1 线上并行共存、零风险灰度放量、验证稳定后平滑下线 V1 的新一代自动更新引擎。

---

## 1. 文档定位与背景（2027-01-02 线上实测基线）

当前线上自动更新已达到以下规模:
- 开启自动更新用户: **5,071** 人
- 开启查分器自动导出用户 (`prober_export_states`): **8,432** 人

基于 2027-01-02 对生产数据库与日志的全量挖掘，现有 V1 架构的核心痛点如下:

### 1.1 检出延迟与分层混合模型
对当日 **8,410 次** 真实成绩变动 (`hashChanged = true`) 实测:

| 分层 | 今日检出占比 | 实际周期 (P50 / P90) | 该层平均等待 | 该层 P90 等待 |
| --- | ---: | ---: | ---: | ---: |
| `hot`（连打中） | 77.8% (6,540) | `16.0 min` / `16.0 min` | `8.0 min` | `14.4 min` |
| `warm`（冷启动首把为主） | 20.6% (1,735) | `31.0 min` / `31.0 min` | `15.5 min` | `27.9 min` |
| `cold`（7 天未出勤） | 1.6% (135) | `61.0 min` / `61.0 min` | `30.5 min` | `54.9 min` |

合成混合分布延迟（仅轮询等待段，不含币内游玩时间）:
- 全口径: **P50 = `9.0 min` / Mean = `9.9 min` / P90 = `17.7 min` / P95 = `24.9 min`**
- 冷启动首把 (`warm`): **P50 = `15.5 min` / P90 = `27.9 min`**

### 1.2 夜间预算空转严重
近 14 天 **99,388 次** 真实分数变动按小时分布:
- 凌晨 `00:00 - 09:59`（占全天 **41.7%** 时间）仅贡献 **2.06%** 的真实打机活动（`04:00 - 07:59` 单小时仅 `0.00% - 0.06%`）；
- 白天黄金窗 `11:00 - 21:59`（11 小时）贡献 **91.1%** 的真实活动（峰值 `16:00 - 20:59` 每小时稳定在 `9.6% - 10.4%`）；
- 现有全天平铺策略将超过 40% 的 SDGB 探测配额消耗在低价值夜间时段。

### 1.3 个人作息规律与多波连打结构
近 30 天 **47,089 次** 会话、**3,610 名** 老用户（出勤 >= 4 次）实测:
- 个人 Top-4 高频小时覆盖率: **P25 = `64.3%` / P50 = `75.0%` / P75 = `90.0%`**（超过半数用户仅用 4 个小时窗口即可覆盖 75% 以上的开打时刻）；
- 多波连打会话占比: **76.2%**，持续时长 **P50 = `142 min` / P75 = `240 min`**；
- 相邻出勤间隔: **P50 = `1.09 天` / P75 = `2.95 天`**。

### 1.4 用户手动抢跑率
近 7 天内，已开启自动更新的用户主动发起 **578 次** 手动 `update_score`（涉及 249 人），其中 **347 次（60.0%）** 抢在自动更新前抓到了新成绩，说明用户对 8 - 15 分钟的等待窗口存在明显体感。

### 1.5 `GetUserMapApi` 跑图哨兵真实覆盖率（严格时序核验）
在「48 小时内有 `rival` 变动，且确认 `map` 探针在最后一次 `rival` 之后执行过」的 **2,552 名** 严格样本中实测:
- **`2,336` 人（91.54%）** 同期存在 `mapDistanceSum` 增长；
- 仅 **`216` 人（8.46%）** 正常执行了 `map_auxiliary_probe` 且分数确实更新（平均推分 `5.1` 波），但 `mapDistanceSum` 全程 0 变化（`map_frozen`）。

> 画像发现: `map_frozen` 用户的平均跑图总距离仅 `0.73 亿`，不到活跃用户（`1.77 亿`）的一半，说明多数并非全图毕业，而是跑完当前小区域终点后暂未切图。新版本开新图后即可恢复增长，验证了「`map_frozen_streak >= 2` 自动降级至 `rival` + 每 7 天顺检回切 `'map'`」的必要性。  
> 注: 早期按 7 天查询得出 `77.9%` 是受 `auto_update_tasks` 仅保留 2 - 3 天的影响（更早打机的用户被误计为无 `map` 变化）。

### 1.6 下游链路实测与二次导出 4 分钟延迟根因
近 12 小时端到端实测:

| 下游阶段 | 样本量 | P50 | P90 | 现状说明 |
| --- | ---: | ---: | ---: | --- |
| 检出 -> 水鱼/落雪拿到新达成率 | 6,317 | `1.7 s` | `6.2 s` | 即时唤醒正常 |
| 检出 -> 站内补齐 FC/FS (`fast_fcfs`) | 1,876 | `15.6 s` | `51.2 s` | DXNet 单难度快抓正常 |
| FC/FS 落库 -> 水鱼/落雪同步到 FC/FS | 1,475 | **`230.3 s`** | **`348.2 s`** | 存在额外约 4 分钟延迟 |

根因已在 `origin/main` 的 `backend/src/modules/prober-export/services/prober-export.service.ts` 确认:
- `ensureQueueDelivery` 使用固定 `msgID = auto-export-${hash}` 发布 NATS JetStream；
- 当 `rival` 检出后 10 秒内 `fast_fcfs` 补齐 FC/FS 再次调用 `ensureAutoExportWake` 时，命中 JetStream 默认 2 分钟 `duplicate_window` 被静默丢弃；
- 最终只能等待 `reconcile` 定时轮转全库 8,432 人（每 30s 扫 1,000 人 / 历史 500 人配置），产生约 4 分钟尾巴延迟。

### 1.7 DXNet 抓取效率拆解、尾部失败噪声与查分器脏配置

近 24 小时 DXNet 自动更新抓谱效率拆解:

| DXNet 任务类型 | 24h Job 数 | 实际抓出变动 | 有效命中率 | 平均抓难度数 | 估算抓谱页次（占比） |
| --- | ---: | ---: | ---: | ---: | ---: |
| `auto_update_fast_fcfs` | 3,512 | 1,979 | **`56.3%`** | 1.13 | ~3,968（**19%**） |
| `auto_update_settled_full_update` | 2,880 | 510 | **`17.7%`** | 2.49 | ~7,171（**34%**） |
| `auto_update_daily_full_update` | 1,642 | 51 | **`3.1%`** ❌ | 6.00 | **~9,852（47%）** |

结论: 凌晨 `daily` 吃掉近一半（47%）DXNet 请求却有 96.9% 纯空转；`settled` 占 34% 但 82.3% 白跑；`fast_fcfs` 仍有 43.7%（1,533 笔/天）空抓。V2 通过「取消 `daily` + `COOLING` 条件收口 + 派发前满灯/FC 概率剪枝」，预计将 DXNet 总抓谱页次直接砍掉 **`65% - 75%`**。

其他噪声:
- 最近 3 小时全部 21 笔 `cabinet_friendship_unconfirmed` 均集中在 4 个持续返回 `add_rival_rc_0_0` 的用户，每次推分都会触发 `fast_fcfs` 2 次 + `settled` 3 次空转重试，并在 `bot_friendships` 表残留 `state = 'adding'` 脏行；
- 查分器自动导出最近 3 小时 2,177 成功 / 27 失败（全部发生在落雪 `lxns`），主要为两类用户侧脏配置:
  1. 落雪返回 `404 player not found`（玩家未在落雪建档）；
  2. Token 中包含中文字符（如汉字「提」，码点 `25552`），构造 HTTP Header 时触发 `ByteString` TypeError。

### 1.8 V2 延迟目标 (SLO)

默认采用 **V2 甜点版（`burst 30s` + 高频 `IDLE 10m`）+ 分级 On-Demand Peek**。以下为计入排队滑窗、`10s` tick 抖动与单 Bot 偶发重加好友后的正式 P50 / P90 验收红线:

| 指标 | V1 线上实测 (`2027-01-02`) | V2 正式 SLO 目标 (P50 / P90) | 说明 |
| --- | ---: | ---: | --- |
| 连打中达成率进水鱼/落雪 | `8.0 min` (P50) | **`<= 30 s` / `<= 90 s`** | `burst` 命中理想态 `15 - 20 s` |
| 连打中完整 FC/FS 进水鱼/落雪 | `12.1 min` (P50) | **`<= 45 s` / `<= 2 min`** | 较 V1 提速约 16 倍 |
| 当日第 1 币冷启动（纯被动轮询） | `19.6 min` (P50) | **`<= 7 min` / `<= 18 min`** | 75% 命中 `10m` 高频窗 |
| 主动查分触发（QQ Bot / 刷新，含首币） | - | 见新分 **`<= 1 s`** / 完整 FC/FS **`<= 15 s`** | 给 `90ms map + 300ms rival` 留 RTT 余量 |
| 被动前台心跳（打开页面，含首币） | - | 见新分 **`<= 3 s`** / 完整 FC/FS **`<= 20 s`** | `204` 异步轻探，不阻塞首屏 |
| 下游: `命中 -> 导出1` | `1.7 s` / `6.2 s` | **`<= 3 s` / `<= 8 s`** | 纯内部可控，保持严标 |
| 下游: `命中 -> 站内 FC/FS` | `15.6 s` / `51.2 s` | **`<= 16 s` / `<= 40 s`** | 单 Bot 晚高峰并发实测校准 |
| 下游: `FC/FS -> 导出2` | `230.3 s` / `348.2 s` | **`<= 3 s` / `<= 10 s`** | PR 1 修复 JetStream 去重吞消息 |
| 自动更新用户手动抢跑率 | `60.0%` | **`< 30%`**（周抢跑人次降 **> 50%**） | 主观等待体感核心温度计 |

---

## 2. 协议可用性边界（SDGB 1.60 源码与线上实测结论）

所有调度设计严格限定在已实测可用的无状态或合法接口范围内，不依赖不可用接口:

| 接口 / 通道 | 无 auth / 无登录态可用性 | 实测耗时与体量 | 用途与限制 |
| --- | --- | --- | --- |
| `GetUserMapApi` | ✅ 可用 | ~90 ms / ~10.6 KB | 轻哨兵，一币结算跑图距离即涨；严格时序核验 **`91.54%`** 活跃用户有效，仅 `8.46%` 需自动降级 |
| `GetUserRivalMusicApi` | ✅ 可用 | ~250 - 500 ms / ~110 KB | 主拉分与兜底哨兵；含达成率/DX分，不含纯 FS 或未破分 FC |
| `DXNet Friend-VS` + `AddUserFriendApi` | ✅ 可用 | 好友命中 3 - 6 s / 重加 12 - 20 s | 补齐 FC/FS 及纯 FS 兜底；受单 Bot 100 好友上限与限流约束 |
| `GetUserPreviewApi` | ❌ 不可无 auth 调用 | - | 已核对 `UserPreviewRequestVO.cs` 与线上实测: 强校验扫码 `token`，空 token 返回 `errorId=1` 且 `lastLoginDate` / `lastPlayDate` / `isLogin` 全为 `null` |
| `GetUserCircleDataApi` | ❌ 不可无 auth 调用 | - | 实测 `{"userId": 10330503}` 无登录 Cookie 返回 HTTP 200 空包 `''`，与 `GetUserDataApi` 一致 |

关于机台续关行为的核查结论（基于 SDGB 1.60 反编译源码 `ContinueProcess.cs` / `PlInformationProcess.cs` / `PacketUserLogin.cs`）:
- 玩家打完一币点击继续游玩时，机台会复用本地缓存 token 重新发送 `UserLoginApi(isContinue = true, loginDateTime = Now)`，随后刷新 `LastLoginDate` 与 `userCircleData.lastLoginDate`；
- 虽协议语义上每一币都会刷新 `lastLoginDate`，但因无 auth 无法读取上述两个接口，V2 仅依赖 `GetUserMapApi` + `GetUserRivalMusicApi` + DXNet + 可选客户端心跳锚点。

---

## 3. V1 / V2 并行共存与零风险灰度方案

### 3.1 设计原则
1. **一人一引擎（严格互斥）**: 任一时刻每个 `friendCode` 只归属 V1 或 V2 之一，绝不双倍探测或并发派发 DXNet Job。
2. **共享底层设施**: 复用现有 `SdgbJobDispatcher`、`JobService`、`BotFriendshipPoolService`、`SyncService`、`ProberExportService`、`UpstreamCircuitService`，对外 REST API 和前端页面零破坏。
3. **秒级回滚**: V1 保留原逻辑不动，仅增加路由字段过滤；关闭 V2 开关后 1 分钟内全部流量退回 V1。

### 3.2 分流路由器 (`AutoUpdateCohortRouter`)
通过环境变量控制归属，优先级从高到低:

```env
AUTO_UPDATE_V2_ENABLED=false
AUTO_UPDATE_V2_ALLOWLIST=634142510810999
AUTO_UPDATE_V2_DENYLIST=
AUTO_UPDATE_V2_ROLLOUT_PERCENT=0
```

分流规则:
1. `AUTO_UPDATE_V2_ENABLED=false` -> 全量走 V1；
2. 命中 `DENYLIST` -> 强制走 V1；
3. 命中 `ALLOWLIST` -> 强制走 V2；
4. `sha256(friendCode) % 100 < ROLLOUT_PERCENT` -> 稳定分桶进入 V2；
5. 其余走 V1。

### 3.3 V1 最小侵入隔离与双向状态交接
- **V1 隔离**: 复用现有 `auto_update_probe_states.scheduler_version` 列。归属 V2 的用户在 V1 表中置为 `'v2-delegated'`，V1 所有 `rival` / `map` / `fast_fcfs` / `settled` / `daily` 调度查询统一限定 `scheduler_version = 'rival-first-v1'`（无需额外 JOIN）。
- **V1 -> V2 交接**: 首次迁入 `auto_update_v2_states` 时继承 V1 的 `last_rival_hash`、`map_fingerprint`、`map_distance_sum`，避免把历史成绩误判为新变化。
- **V2 -> V1 回滚**: 将 `auto_update_probe_states.scheduler_version` 切回 `'rival-first-v1'` 并回写最新的 `last_rival_hash` / `map_fingerprint` / `map_distance_sum`，V1 立即无缝接管。
- **运行时名册同步 (`reconcileRoster`)**: `backend-scheduler` 每 `5 min` 执行一次增量对账（读取 `users` 表 `auto_update = true AND cabinet_user_id IS NOT NULL`），自动处理新开启、关闭与换绑 `cabinet_user_id` 并同步维护 V1 `scheduler_version = 'v2-delegated'` 标记；用户在设置页开关自动更新时顺手触发一次即时同步。

### 3.4 部署形态: 同镜像双入口进程分离 (`backend` vs `backend-scheduler`)

**为什么不拆独立微服务（独立仓库 / 跨 RPC）**:
- V2 强依赖同库核心能力（`SyncService` 单 PG 事务锁、`JobService` 队列去重与路由、`BotFriendshipPoolService` 黏性视图、`ProberExportService`、`UpstreamCircuitService`）；
- Server 5 为 `4C 8G` 单机，硬拆独立微服务只会凭空增加跨服务鉴权/重试/版本契约，或退化成双服务共写同库的分布式单体，得不偿失。

**为什么推荐「同仓库 + 同镜像 + 双入口进程分离」**:
共用同一个 `backend` 代码库、同一个 Docker 镜像和同一套 PG / Redis / NATS 连接，仅新增一个约 30 行的 `scheduler.main.ts` 入口（编译为 `dist/scheduler.js`，不监听外部 HTTP 端口，仅暴露内网 `/metrics` 给 VictoriaMetrics）。

| 进程 | 副本数 | 核心职责 | 重启与发布边界 |
| --- | --- | --- | --- |
| `backend`（`dist/main.js`） | 2 副本（nginx LB） | 所有外部 / 前端 / Bot HTTP API、交互式 QR 登录与机台扫码抓分（`UserLoginApi` / `logout`）、接收 Worker 回调 | 严格走 2 副本滚动 + `120s` 排空，越少动越稳 |
| `backend-scheduler`（`dist/scheduler.js`） | 1 副本（无外网入口） | **一期核心**: Auto-Update V2 全套（10s 探测调度、事件直发 + 5s DXNet 补齐兜底）+ 内网 `/metrics` | 不接用户流量、不碰机台登录态，**调参发版 5 - 10 秒直接重启**，零小黑屋风险、零影响在线 API |

明确的红线（`backend-scheduler` 绝对不承担）:
- ❌ 不接任何外部 HTTP 流量（nginx 不指向它）；
- ❌ 不执行交互式 `UserLoginApi` / QR 扫码（小黑屋安全边界完全留在 `backend`）；
- ❌ 不拆独立数据库或引入跨服务 RPC。

**二期可选顺手迁入的现有后台任务**（当前均塞在 `backend` 双副本里靠 Redis Lease 抢锁运行）:
- `ProberExportWorkerService` + `reconcile`（查分器导出消费与巡检）
- `PgRetentionService`（10 分钟数据清理 + 凌晨 3 点月分区创建）
- `CatalogSyncService` / `MusicAliasSyncService`（定时同步曲库与别名）
- `JobQueueService` 队列超时清理、`DauService` 定时落盘

**演进策略（已定稿）**: Day 1 直接采用同镜像单副本 `backend-scheduler` 容器上线 V2（`dist/scheduler.js`）。`2027-01-02` 实测 Server 5 剩余可用内存 **`3,686 MiB`**（`backend` 双副本各约 `310 - 340 MiB`），新增单副本 `backend-scheduler` 预计仅占 `220 - 280 MiB`，余量充足。

**跨进程协调与运维规范（`backend` ↔ `backend-scheduler`）**:
1. **PG 唯一事实源 + 乐观并发控制**: `auto_update_v2_states` 的所有状态推进统一走行锁或乐观条件更新（`FOR UPDATE SKIP LOCKED` 或 `WHERE updated_at = $expected`），杜绝 `backend`（On-Demand Peek / 手动同步）与 `backend-scheduler`（10s tick）互相覆盖；
2. **跨进程实时唤醒走 NATS Core**: `backend` 收到被动心跳、手动同步成功或 DXNet Job 终态时发布轻消息（`au.v2.presence` / `au.v2.job_terminal`）通知 `backend-scheduler` 秒级推进；`backend` 同步 Peek 流量与 `backend-scheduler` 共享 Redis 滑动窗（或预留 `1 QPS`）；
3. **内网指标与独立发布**: `backend-scheduler` 监听内网 `:9051/metrics` 并同步加入 `deploy/observability/vlg/` VictoriaMetrics scrape target；`deploy.mjs` 新增 `deploy:scheduler` 目标（复用 `backend` 镜像，5 - 10s 秒级重启，零影响在线 HTTP API / QR 扫码）。

### 3.5 趁重构一并清理的 5 笔 V1 历史债

V2 采用独立模块 (`backend/src/modules/auto-update-v2/`) 和独立数据表，待 V1 灰度下线（PR 3）时可整块清除以下长期包袱:

1. **废弃的半小时窗口 FC/FS 代码与表**: 删除 `AutoUpdateFcfsWindowService`（800+ 行）、`auto_update_fcfs_staged` 表以及 `pending_fcfs_music_ids` / `pending_fcfs_window_*` 等已关闭（`fcfsEnabled=false`）却仍占 schema 的字段；
2. **废弃的 72h 好友封禁残留**: 移除 `dxnet_friend_blocked_until`（PR #138 已废除）及对应的旧错误处理分支；
3. **4 套重叠状态机与双定时器割裂**: 将 `rival` / `map` / `fast_fcfs` / `settled` / `daily` 各自维护的重试与错误计数彻底收敛为单表 3 状态机；
4. **`ProberExportService` NATS 2 分钟去重缺陷**: 在先行 PR 1 中修复，V1 与 V2 同时消除 4 分钟二次导出尾巴；
5. **`bot_friendships.adding` 脏行残留**: 持续加好友失败即归位 `absent`，不再长期悬挂脏状态。

---

## 4. PostgreSQL 17 数据模型设计（Migration `0016_auto_update_v2.sql`）

新增 **2 张完全独立的表**（经样本外回测砍掉 `auto_update_v2_habits`，零每日离线 SQL 负担），后续下线 V1 时零历史包袱。

### 4.1 `auto_update_v2_states`（热调度表，`fillfactor = 70`）

核心职责: 将 V1 分散在双探测时钟、`fast_fcfs`、`settled`、`daily`、`staged` 的多套状态收敛为单用户单行状态机。

```sql
CREATE TABLE auto_update_v2_states (
  friend_code                 text PRIMARY KEY,
  cabinet_user_id             bigint NOT NULL,
  enabled                     boolean NOT NULL DEFAULT true,

  -- 3 状态主状态机
  state                       text NOT NULL DEFAULT 'idle',        -- 'idle' | 'in_session' | 'cooling'
  probe_mode                  text NOT NULL DEFAULT 'map',         -- 'map' | 'rival'
  map_frozen_streak           smallint NOT NULL DEFAULT 0,         -- 连续 rival 变但 map 不变次数，>=2 切 rival

  -- 唯一探测时钟（替代 V1 的 next_rival + next_map）
  next_probe_at               timestamptz NOT NULL,
  last_probe_at               timestamptz,
  last_probe_kind             text,                                -- 'map' | 'rival'
  probe_error_count           integer NOT NULL DEFAULT 0,
  probe_backoff_until         timestamptz,

  -- 出勤会话与锁相环 (Credit-PLL)
  session_id                  text,
  session_started_at          timestamptz,
  last_credit_at              timestamptz,
  credit_count                integer NOT NULL DEFAULT 0,
  estimated_credit_ms         integer NOT NULL DEFAULT 720000,     -- 默认 12m，EMA 限幅 [9m, 45m]
  pll_phase                   text,                                -- 'dead_zone' | 'syncing' | 'burst' | 'queue_backoff'
  burst_started_at            timestamptz,
  session_had_map_only_credit boolean NOT NULL DEFAULT false,      -- 本场存在 map 涨但 rival 未涨（疑似纯 FS / 未破分）

  -- 统一 DXNet 补齐队列与独立退避
  dirty_diffs                 smallint[] NOT NULL DEFAULT '{}'::smallint[],
  enrich_priority             smallint NOT NULL DEFAULT 0,         -- 10 = 打机中快补，1 = 收工低优兜底
  enrich_due_at               timestamptz,
  active_dxnet_job_id         text,                                -- 单用户最多 1 笔在途 Job
  active_dxnet_started_at     timestamptz,                         -- 供 30s 孤儿锁回收判定超时 (> 5m)
  dxnet_error_count           integer NOT NULL DEFAULT 0,
  dxnet_backoff_until         timestamptz,                         -- 绝不阻塞 SDGB

  -- 快照基线
  last_rival_hash             text,
  last_map_fingerprint        text,
  last_map_distance_sum       double precision,
  last_map_recheck_at         timestamptz,
  last_full_enrich_at         timestamptz,
  last_activity_at            timestamptz,

  created_at                  timestamptz NOT NULL DEFAULT NOW(),
  updated_at                  timestamptz NOT NULL DEFAULT NOW(),

  CONSTRAINT au2_state_chk CHECK (state IN ('idle', 'in_session', 'cooling')),
  CONSTRAINT au2_probe_mode_chk CHECK (probe_mode IN ('map', 'rival')),
  CONSTRAINT au2_pll_phase_chk CHECK (
    pll_phase IS NULL OR pll_phase IN ('dead_zone', 'syncing', 'burst', 'queue_backoff')
  )
) WITH (fillfactor = 70);

-- 仅保留 3 个高频局部索引
CREATE INDEX idx_au2_due_probe
  ON auto_update_v2_states (next_probe_at)
  WHERE enabled = true;

CREATE INDEX idx_au2_due_enrich
  ON auto_update_v2_states (enrich_priority DESC, enrich_due_at ASC)
  WHERE enabled = true
    AND cardinality(dirty_diffs) > 0
    AND active_dxnet_job_id IS NULL;

CREATE INDEX idx_au2_in_session
  ON auto_update_v2_states (friend_code)
  WHERE enabled = true AND state = 'in_session';
```

### 4.2 `auto_update_v2_events`（调试与逐币下钻日志表，挂 `PgRetentionService` 保留 7 天）

```sql
CREATE TABLE auto_update_v2_events (
  id           bigserial PRIMARY KEY,
  friend_code  text NOT NULL,
  session_id   text,
  event_type   text NOT NULL,   -- 'probe_hit' | 'rival_diff' | 'dxnet_dispatched' | 'dxnet_done' | 'dxnet_failed' | 'heartbeat_boost' | 'mode_switched'
  probe_kind   text,            -- 'map' | 'rival'
  latency_ms   integer,
  payload      jsonb,
  created_at   timestamptz NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_au2_events_fc_created
  ON auto_update_v2_events (friend_code, created_at DESC);

CREATE INDEX idx_au2_events_created
  ON auto_update_v2_events (created_at);
```

---

## 5. 核心调度与执行算法

### 5.1 模块目录规划

```text
backend/src/modules/auto-update-v2/
├── auto-update-v2.module.ts
├── auto-update-v2.config.ts               # 集中配置与灰度参数
├── services/
│   ├── auto-update-cohort.router.ts       # V1/V2 确定性路由与状态交接
│   ├── auto-update-v2-schedule.policy.ts  # 双 24h 曲线 + 节假日/更新日感知 + 两档休眠衰减（纯函数，零 DB 表）
│   ├── auto-update-v2-pll.policy.ts       # 纯函数状态机（Credit-PLL + 退避 + 探针分流）
│   ├── auto-update-v2-probe.service.ts    # 10s 细粒度预算调度 + SDGB 哨兵/拉分执行
│   ├── auto-update-v2-enrich.service.ts   # 5s 统一 DXNet 补齐派发 + 结果回写
│   └── auto-update-v2-metrics.service.ts  # 核心大屏指标与排障日志上报
└── __tests__/
    ├── auto-update-v2-pll.policy.spec.ts
    └── auto-update-v2.dst.spec.ts         # 确定性随机仿真 (DST)
```

### 5.2 双 24h 营业曲线 + 节假日 / 更新日自动感知 (`AutoUpdateV2SchedulePolicy`)

#### 样本外回测结论（为什么砍掉个人画像表）
`2027-01-02` 基于前 21 天（`12-03 ~ 12-23`）训练、在后 10 天（`12-24 ~ 01-02`，**16,838 次未见首币**）上严格等预算（单人日均 48 次 = 等效 V1 `30 min`）进行 Walk-Forward PK:

| 模型（同等预算） | 全量均值等待 | 全量 P50 | 老用户 (>=4 次) P50 | 结论 |
| --- | ---: | ---: | ---: | --- |
| V1 静态平铺 (`30 min`) | `15.00 min` | `15.00 min` | `15.00 min` | 基线 |
| 原设计未平滑 48 桶公式 | `14.50 min` | `13.10 min` | `14.80 min` | ❌ 过拟合 + 截断未归一化，反而翻车 |
| **纯全局 24h 营业曲线** | **`11.15 min`** | **`9.59 min`** | **`9.59 min`** | ✅ 零 DB 表、零离线任务，吃掉 90% 红利 |
| 核平滑个人习惯（±1h + 预算归一化） | `10.54 min` | `9.45 min` | `9.08 min` | 比纯全局仅多省 8 - 36 秒，收益不抵复杂度 |

#### 21 天 / 30 天真实脉冲证据（工作日 vs 周末 / 节假日 / 新曲更新日）
- **工作日 vs 周末 / 节假日**: 普通周一到周四日活约 `950 - 1,100` 人（日均 `5,500` 事件），周六与元旦假期（`01-01`、`01-02`）飙至 **`1,710 - 1,770` 人（`8,700 - 9,800` 事件，+70%）**；
- **明显相位差**: 上午 `10:00 - 12:59` 周末占全天 **`15.2%`**（元旦 `13.2%`），为工作日 `9.4%` 的 **1.6 倍**（`10:00` 周末 `2.61%` - `2.7%` vs 工作日 `1.2%` - `1.30%`，翻倍）；晚间 `18:00 - 21:59` 工作日集中 **`40.3%`**（`20:00` `10.73%`）高于周末 `32.7%`（`20:00` `8.43%`）；普通周五白天偏工作日、晚间 `16:00 - 21:59` 追平周六；
- **新曲更新日与节前夜脉冲**: `2026-12-16`（周三更新日）飙至 **`1,382` 人（+33%）/ `8,255` 事件（+46%，`10:00 - 15:00` 白天 +68%）**；`2026-12-31`（周四跨年夜）冲至 21 天最高 **`1,841` 人（+73%）**。

#### 零 ML 实现: 2 条曲线 + 1 张日历 + 2 个自动触发器
1. **双 24h 全局静态曲线（CST 北京时间）**:
   - **`weekday` 曲线**: `00:00 - 09:59` 低谷 `60 - 75 min`（`04:00` 总 QPS 从 V1 `3.49` 降至 **`1.2`**）；`10:00 - 11:59` 与 `22:00 - 23:59` 过渡 `20 - 30 min`；重押晚间与午后黄金窗 `12:00 - 21:59`（甜点版默认 `10 min` 档，周五晚自然落高权重）；
   - **`holiday_weekend` 曲线**: 从 **`10:00`** 起提前拉高 `IDLE` 频次至 `10 - 15 min` 档，承接上午 1.6 倍早高峰。
2. **中国法定节假日与调休日历**: 直接静态 vendoring [`NateScarlet/holiday-cn`](https://github.com/NateScarlet/holiday-cn) 年度 JSON（已核实仓库持续活跃维护，`2027.json` 含完整 **34 条**官方放假/调休日期，零运行时外网依赖）；放假工作日自动切 `holiday_weekend`，调休上班的周末切回 `weekday`。每年 11 月国务院公告发布后更新一次即可。
3. **自动触发器 A（曲库更新联动）**: 复用现有 `CatalogSyncService` 定时同步任务——只要检出新增曲目 (`newMusicCount > 0`)，自动将当天与次日标记为 `boost_day`，直接切换至 `holiday_weekend` 曲线。
4. **自动触发器 B（实时在场人数反馈 + 滞回锁定）**: 在上午 `10:00 - 15:00` 实时监控全库 `in_session` 人数；若**连续 3 分钟** `in_session >= AUTO_UPDATE_V2_SURGE_IN_SESSION_THRESHOLD`（初始 `180`），立即锁定当天剩余时间为 `holiday_weekend` 曲线直至次日 `00:00 CST` 自动复位（防止阈值附近反复横跳）——无需人肉追日历，寒暑假、跨年夜及任意突发高峰均可在 10 分钟内自动跟上。

#### 两档用户休眠衰减与 Rating 段位冷启动倍率（基于 5,071 人实测分布）
1. **休眠衰减**: 当前开启自动更新用户休眠分布为 `<= 7d` **`73.3%`**（3,717 人）、`8 - 14d` `8.8%`（445 人）、`15 - 30d` `6.2%`（312 人）、**`> 30d` `11.7%`**（598 人，其中 `> 90d` 占 `4.1%`）:
   - **`15 - 30 天` 未出勤**: 间隔乘 **`1.5`**（封顶 `90 min`）；
   - **`> 30 天` 深度休眠**: 直接设为 **`120 min`**（配合 On-Demand Peek 回归打开即秒更，再省约 `10%` 白天额度）。
2. **Rating 段位 `IDLE` 先验倍率（新用户零历史冷启动）**: 近 14 天实测 `16000+`（950 人）活跃率 **`93.3%`** / 人均 **`4.85 天`**、`15000 - 15999`（2,003 人）`88.2%` / `4.23 天`、`13000 - 14999`（1,634 人）`76.1%` / `3.03 天`、`< 13000`（485 人）仅 **`52.2%`** / **`1.41 天`**（高低段差 **3.4 倍**）:
   - `rating >= 15000`: **`× 1.0`**
   - `13000 <= rating < 15000`: **`× 1.15`**
   - `rating < 13000`: **`× 1.5`**
   - 仅作用于 `IDLE` 态；一旦进入 `IN_SESSION` 或触发 On-Demand Peek 均 100% 满速。

#### 明确不做（Anti-Pattern）: 严禁加「收工后 6 - 12h 冷却降频」
- 近 30 天 **41,786 次** 会话间隔实测: 收工后 `3 - 6 小时` 当天杀回马枪占 **`11.5%`**（4,810 次），`6 - 12 小时` 回流占 **`6.9%`**（合计 **12 小时内回流高达 `18.4%`**，`12 - 24 小时` 次日再战占 `32.3%`）。
- 因此 `COOLING -> IDLE` 后必须直接按标准双 24h 营业曲线调度，**严禁人为叠加收工冷却惩罚**。

### 5.3 单用户 3 状态机与自适应锁相环 (`CreditPllPolicy`，纯函数)

```text
           ┌──── 哨兵命中 / On-Demand Peek 心跳 / 手动同步或扫码 ────┐
           ▼                                                         │
       [ IDLE ] ◄───── 收工无需兜底 / 低优收口入队完毕 ──── [ COOLING ]
           │                                                         ▲
           │ 命中下机 (t_k)                                          │ 超过 max(2*T_hat, 35m)
           ▼                                                         │ (上限 60m) 无新下机信号
    ┌────────────────────── IN_SESSION ──────────────────────────────┘
    │
    │  1. dead_zone:     0 ~ max(8m, T_hat - 2.5m)   -> 0 请求
    │  2. syncing:       第 1 -> 2 币未锁周期时      -> 低频探针直至捕获 T_hat
    │  3. burst:         已锁周期追尾窗 6m           -> 密集轻戳，命中更新 T_hat 回 dead_zone
    │  4. queue_backoff: 超窗未命中                  -> 退避轻戳，命中锁排队周期回 dead_zone
    └────────────────────────────────────────────────────────────────
```

核心参数表（定稿默认甜点版，保留保守回退与激进扩展档）:

| 参数 | **V2 甜点版（默认定稿）** | 保守回退档 | 可选激进档 | 说明 |
| --- | --- | --- | --- | --- |
| 默认首币周期 `T_hat` | `12 min` | `12 min` | `12 min` | 独享机台单币（3 - 4 首 + 选歌结算）典型耗时 |
| EMA 平滑更新 | `0.6 * T_hat + 0.4 * delta` | `0.6 * T_hat + 0.4 * delta` | `0.6 * T_hat + 0.4 * delta` | 仅当 `delta ∈ [9m, 45m]` 时更新，限幅 `[9m, 45m]` |
| `dead_zone` 静默期 | `max(8m, T_hat - 2.5m)` | `max(8m, T_hat - 2.5m)` | `max(8m, T_hat - 2.5m)` | 物理不可能下机窗口内零请求 |
| `syncing`（第 1 -> 2 币） | **`45 s`** | `120 s` | `45 s` | 尚未锁住当天排队周期前的过渡探测间隔 |
| `burst` 追尾窗（窗宽 `6m`） | **`30 s`** | `90 s` | `30 s` | 覆盖 `[T_hat - 2.5m, T_hat + 3.5m]`，等待中位数仅 `15 s` |
| `queue_backoff` 排队退避 | **`90 - 120 s`** | `240 s` | `90 - 120 s` | 超窗说明机厅排队中，抓到下一币后重锁排队周期 |
| `IDLE` `map` 高频下限 | **`9 - 10 min`** | `10 min` | `4 - 5 min` | `rival` 用户各档均保持 `8 - 10 min` 控带宽 |
| 收工判定 `COOLING` | `clamp(2 * T_hat, 40m, 60m)` | `clamp(2 * T_hat, 40m, 60m)` | `clamp(2 * T_hat, 40m, 60m)` | 按 40,450 次同会话波次间隔回测调高下限（`36 - 120m` 占 `20.6%`，`61 - 120m` 降至 `9.5%`） |

#### 5.3.1 分级 On-Demand Peek 心跳与状态转移
核心原则: **严格执行 Peek-and-Promote（无变化绝不升入 `IN_SESSION`）**，避免玩家在家刷网页看 B50 白白触发 40 分钟高频轮询。

两级触发入口:
1. **被动前台心跳**（Web / 小程序 / App 切回前台调用 `POST /api/v1/me/auto-update/presence`）:
   - Redis 按 `friendCode` 做 **`60 s` 防抖**；未开自动更新 / SDGB 退避 / 熔断时直接静默返回 `204 No Content`（耗时 `< 5 ms`）；
   - 不阻塞首屏，后台直接异步发 1 次轻探（`90 ms` `GetUserMapApi`；`map_frozen` 用户发 `GetUserRivalMusicApi`），不等 `10 s` 定时 tick。
2. **主动查分触发**（QQ Bot `/b50` / `/recent` / `/info` 或手动轻量刷新）:
   - Redis 按 `friendCode` 做 **`30 s` 防抖**；
   - 支持带 **`500 ms` 超时预算** 的同步轻探: 若 `90 ms` `map` 命中且 `300 ms` 拉完 `rival`，**本次查分直接返回最新成绩（`0.5 s` 见新分）**；超时或上游熔断则直接返缓存并转后台异步收尾，绝不拖慢主接口。

通过防抖后的状态转移表:

| 当前状态 | 心跳 / Peek 动作 | 快探命中变化 | 快探无变化 |
| --- | --- | --- | --- |
| `IDLE` | **不直接升态**，立即单次快探 1 次哨兵 | **立即升 `IN_SESSION`** + 拉分 + 直发 DXNet + 导查分器 | 留在 `IDLE`，原定探测计划不变（在家看分总成本仅 1 次 `90 ms` 请求） |
| `IN_SESSION` (`dead_zone`) | 距 `last_credit_at < 5m` 忽略；`>= 5m` 快探 1 次 | 入库 + 更新 `T_hat` + 重新进 `dead_zone` | 继续原有节奏 |
| `IN_SESSION` (`syncing` / `burst` / `queue_backoff`) | 立即快探 1 次，**不刷新 `last_credit_at`**（防止看页面拖死收工计时） | 入库 + 更新 `T_hat` + 回 `dead_zone` | 继续原有追尾 / 退避节拍 |
| `COOLING` | 立即快探 1 次 | **重燃 `IN_SESSION`**（说明仍在排队未离开） | 保持 `COOLING` 正常收口回 `IDLE` |

补充说明:
- 真实流量压测（`2027-01-02`）: 近 1 小时活跃自动更新 Web 用户仅 **`30` 人**（24h 共 `251` 人）；叠加晚高峰放大与 QQ Bot 查分后，在 `60s / 30s` 防抖下 On-Demand Peek 带来的额外 SDGB 负载 **`< 0.1 - 0.3 QPS`**，几乎零成本。
- 对现有手动 `update_score` 与扫码更新结果监听，若 `changedChartCount > 0` 则**直接升入 `IN_SESSION` + `8m dead_zone`**（无需多探一次）；若 `changedChartCount == 0` 则保持原状态不动。

哨兵探针自动分流与自愈:
- 初始迁入: 统一默认设为 `'map'`（严格时序核验 **`91.54%`** 活跃用户跑图有效，无需额外画像表预分类）；
- `probe_mode = 'map'` 时:
  - 常规探测只发 `90 ms` `GetUserMapApi`；
  - 一旦 `mapDistanceSum` 变化，立即连发一次 `GetUserRivalMusicApi` 拉分；
  - 若 `rivalHash` 未变，标记 `session_had_map_only_credit = true`（本币未破分，可能存在纯 FS 或同分 FC）；
  - 每次进入 `COOLING`（或每 24h）顺带执行 1 次 `rival` 校验；若发现 `rival` 有新分而 `map` 无增长，`map_frozen_streak++`，连续 2 次自动切至 `'rival'`；
- `probe_mode = 'rival'` 时: 每 7 天顺检一次 `map`，若恢复增长则自动切回 `'map'`。

收工条件兜底（取代 V1 固定 45m `settled` + 每日 `01:00` 全库 `daily`）:
- 近 48 小时 12,995 次 `map` 增长（2,396 名活跃用户）实测: 仅 **`8.7%`**（1,135 次）属于无 `rival` 变动的 `map-only` 对局，仅 **`30.3%`**（725 / 2,396）的用户出现过至少一次 `map-only`——**约 70% 的出勤会话无需全 6 难度 DXNet 收口**，预计直接砍掉约 **`35%`** DXNet 总任务量；
- 进入 `COOLING` 时，仅当满足以下任一条件才向 `dirty_diffs` 写入 `[0, 1, 2, 3, 4, 10]` 并以 `enrich_priority = 1` 排入低优全量兜底:
  1. `session_had_map_only_credit === true`；
  2. 正常 `map` 用户（约 **`91.5%`**，`probe_mode = 'map'`）距 `last_full_enrich_at > 7 天` 且本场有成绩变动；
  3. `map_frozen` 用户（约 **`8.5%`**，`probe_mode = 'rival'`，看不到无破分对局）距 `last_full_enrich_at > 3 天` 且本场有成绩变动。

### 5.4 细粒度预算调度与全局 SDGB QPS 硬顶棚 (`AutoUpdateV2ProbeService`)
- 执行周期: 每 **`10 s`** 运行一次轻量 tick（Redis Lease + 单例重入保护），消除 V1 分钟级 cron 带来的 `+1 min` 额外抖动，精确支撑 `30 s` 追尾窗；
- **全局 SDGB QPS 硬顶棚（防华立单 IP 风控）**: `bakapiano-101` 单机算力与网络跑 `8 - 12 QPS` 毫无压力（不到理论吞吐 10%），真正约束是华立单 IP 风控阈值。因此灰度期默认配置 **`AUTO_UPDATE_V2_MAX_SDGB_QPS=8`**，观察 1 - 2 周 RTT、异常率与路由器重启频率完全平稳后，再按需放宽至 **`10 - 12 QPS`**。消费严格按优先级排队:

```text
On-Demand Peek > burst / syncing > queue_backoff > IDLE 高频时段 > IDLE 夜间低频
```

- **10k 规模（2x）扩容预案**: 甜点版 1 万用户晚高峰约 `16 QPS`（其中重型 `rival` 仅 `~3.8 QPS`）；因 `GetUserMapApi` 探针完全无状态，若单台 `101` 出口逼近风控边际，可将部分 `map` 流量按哈希分片至第 2 台动态家宽节点或 `azure-3`，无架构瓶颈；
- 熔断保护: 上游熔断或降级时按 `UpstreamCircuitService.getTrafficPolicy('sdgb').backgroundScale` 自动削峰，绝不挤占用户交互式扫码请求。

#### 5,071 用户实测 vs 三档 V2 预期对比 (`2027-01-02`)

基于实测包体 `GetUserRivalMusicApi ≈ 110 KB`、`GetUserMapApi ≈ 10.6 KB`；`17:00` 晚高峰按并发 `400` 人 `in_session`、`1,800` 人处于个人高频窗口计算:

| 方案 | 晚高峰 `17:00` QPS (`rival` / `map` / **总计**) | 凌晨 `04:00` 总 QPS | 全天总调用量 | 全天总下行流量 | 连打中延迟 (P50) | 首币延迟 (P50) |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| V1 今日实测 | `2.93` / `1.63` / **`4.56`** | `3.49` | `33.6 万` | `24.7 GB` | `12.1m` | `19.6m` |
| V2 保守版 (`burst 90s` + 高频 `IDLE 10m`) | `1.5` / `4.7` / **`6.2`** | **`1.2`** | **`32.5 万`** | **`11.9 GB` (-52%)** | `1.2 - 1.5m` | `6.5 - 7.5m` |
| **V2 甜点版（定稿默认，`burst 30s` + 高频 `IDLE 10m`）** | `1.9` / `6.2` / **`8.1`** | **`1.2`** | **`37.0 万` (+10%)** | **`13.5 GB` (-45%)** | **`25 - 35s`** | `6.5 - 7.5m` |
| V2 激进版 (`burst 30s` + 高频 `IDLE 5m`) | `2.6` / `8.8` / **`11.4`** | **`1.2`** | `51.5 万` | `17.5 GB` (-29%) | **`25 - 35s`** | `2.5 - 3.0m` |

> 叠加 On-Demand Peek 后，甜点版在用户掏手机看分 / QQ Bot 查分时可做到 **`~0.5 s` 见新分 / `<= 10 s` 见 FC/FS**，几乎零额外常驻 QPS。甜点版相对 V1 重型 `rival` 请求量下降 **`35% - 55%`**、总下行流量下降 **`45%`**。

### 5.5 统一 DXNet 补齐管线 (`AutoUpdateV2EnrichService`)
- **派发前满灯跳过 + FC 概率剪枝**（复用现有 `auto-update-fc-probability.ts`，针对 `fast_fcfs` 当前 `43.7%` / 1,533 笔/天的空抓）:
  1. **已满灯 / 纯 DX 分跳过**: 该谱面库内已 `app + fsdp`，或达成率未变仅涨 `dxScore` 且已 `app` -> 直接跳过高优快抓（零误杀）；
  2. **低分远未达 FC 线剪枝**: 原无 FC 且分数变化远低于 FC 概率阈值 -> 跳过高优快抓（极小概率事件由 7 天 / 3 天兜底保底）；
  - 直接降低 DXNet 高优请求与单 Bot 晚高峰 20m 活跃人数，进一步提升热好友黏性复用率；
- **事件直发 + `5 s` 定时兜底**: `rival` 事务落库并经剪枝后仍有 `dirty_diffs` 时，直接调用 `enrichService.tryDispatchNow(friendCode)` 立即派发 DXNet Job（省掉 `2.5 - 5 s` 扫表等待）；`5 s` 扫描 `idx_au2_due_enrich` 退化为重试、背压恢复与崩溃兜底；
- 配合 `20 m` 热好友黏性，连打中「下机命中 -> FC/FS 进水鱼/落雪」全程压至 **`8 - 10 s`**；
- 并发与背压: 受 `UpstreamCircuitService.getTrafficPolicy('dxnet')` 与现有 Bot 漏桶背压约束；`active_dxnet_job_id IS NULL` 保证单用户同时最多 1 笔在途补齐 Job；
- **孤儿锁回收与 `dirty_diffs` 差集扣减**:
  - **30s 孤儿锁回收**: 兜底 `backend-scheduler` 重启丢 NATS `au.v2.job_terminal` 通知，每 `30 s` 扫描 `active_dxnet_job_id IS NOT NULL` 的行 JOIN `jobs` 表，凡已终态（`completed / failed / canceled`）或 `active_dxnet_started_at` 超过 `5 min` 的立即释放锁并推进状态；
  - **并集累积 / 差集扣减**: 在途期间 SDGB 检出新难度时用集合并集写入 `dirty_diffs`（如 `{3} -> {3, 4}`）；Job 终态回写时**仅做差集移除本次实际抓取的 `diffs_to_scrape`**（绝不粗暴清空 `'{}'`），确保连打并发零漏难度；
- 复用执行: 调用 `JobService.createJob({ jobType: 'update_score', diffsToScrape: state.dirtyDiffs, fcfsOnly: state.enrichPriority >= 10, context: { source: 'auto_update_v2_enrich', autoUpdateFcfs: ..., v2SessionId: ... } })`；
- 异常隔离（解决持续 `add_rival_rc_0_0` 噪声）:
  - 失败码为 `cabinet_friendship_unconfirmed` 时，**仅对 DXNet 通道做指数退避** `1h -> 2h -> 4h -> 8h -> 16h -> 24h`（写入 `dxnet_backoff_until`）；近 7 天全库 5,071 人实测仅 **8 名持续失败用户**（62 笔失败，**0 名偶发单次失败**），退避误伤率为 `0%`；
  - **SDGB 拉分与查分器自动导出完全不受影响**；
  - 失败后立即将 `bot_friendships` 对应的 `adding` 行归位为 `absent`，防止残留脏行；
  - 用户后续手动同步或加好友成功时，立即清零 `dxnet_error_count` 与 `dxnet_backoff_until`。

---

## 6. 底层配套增强（先行 PR 1 与共享设施）

### 6.1 PR 1: 根治 `ProberExportService` 4 分钟去重延迟与脏 Token
该修复独立先行上线，V1 和 V2 共同受益:
1. **版本号入 `msgID`**: `ensureAutoExportWake(friendCode, scoreVersion?)` 使用 `msgID = auto-export-${hash}-v${scoreVersion}`（未传版本时回退 10 秒时间桶），避免跨版本更新被 JetStream 2 分钟去重窗口吞掉；
2. **Worker 释放锁前自检 (Self-Recheck)**: 在 `processUnderLease` 完成 `publishStateResult` 后、释放 claim 前，重查 `sync_states.score_version`；若 `latestVersion > snapshot.scoreVersion`，立即补发一次 `ensureAutoExportWake(friendCode, latestVersion)`；
3. **脏配置拦截与退避**:
   - 保存水鱼 / 落雪 Token 时强制校验纯可打印 ASCII（`/^[\x21-\x7E]+$/`），根治中文字符引发 `ByteString` 异常；
   - 落雪返回 `404 player not found` 时将 `nextAttemptAt` 设为 24 小时后并提示用户检查档案，避免每次推分重复报错。

### 6.2 会话级好友黏性 (`BotFriendshipPoolPolicy`)
在 `backend/src/modules/bots/services/bot-friendship-pool.policy.ts` 的纯函数接口上做最小向后兼容扩展:
- `SelectPoolEvictionsInput` 新增可选参数 `inSessionFriendCodes?: ReadonlySet<string>`；
- 单 Bot 软水位 `FRIEND_POOL_SOFT_LIMIT` 由 `35` 调整为 **`45`**（硬上限维持 100，保留 55 个安全缓冲位），避免晚高峰刚入场的 `IN_SESSION` 玩家在下一币前被过早回收；
- 当临时好友 (`cabinet_temp`) 处于 `IN_SESSION` 时:
  - 基础 idle 保活时间从 `4 min` 放宽至 **`20 min`**（覆盖一币与常规排队）；
  - 超过 `softLimit` 触发 LRU 淘汰时，优先级调整为 `0: 普通 IDLE 临时好友` < `1: IN_SESSION 临时好友` < `2: manual`（优先回收已下机用户，绝不突破软水位护栏）；
- 预期收益与物理边界（基于近 3 天 `16:00 - 21:00` 并发回测）:
  - 晚高峰滚动窗口内需 DXNet 补齐的活跃人数: **`20 min` 窗口 P50 = `199` / P90 = `232` / Max = `316` 人**（`10 min` 窗口 P90 = `124.5` 人）；
  - 当前单台主 Bot（上限 100，软水位 `45`）在晚高峰 `20 min` 窗口内物理上最多兜住约 **`22%`** 的活跃用户（主要受益的是低峰期与短间隔连打），因此单 Bot 阶段 DXNet 补齐 P50 SLO 校准为 **`<= 16 s`**；
  - 若未来希望吃满晚高峰 `20 min` 热好友黏性（让第 2 - 10 币普遍 `3 - 6 s` 秒抓），需将 DXNet 活跃 Bot 扩至 **3 - 4 台** 并按 `friendCode` 哈希亲和路由。

---

## 7. Grafana 观测与告警设计

主看板按「一眼判断系统健康度」保持极简，仅保留 **5 块核心视图 + 2 条高信噪比告警**；算法调参和逐币排障信息全部下沉至日志/折叠区。

### 7.1 主看板 (`04-auto-update-v2.json`，5 块核心视图)
1. **在场与吞吐**: 实时 `in_session` 人数曲线 + 今日自动同步曲目/人次；
2. **更新延迟**: 冷启动首把 (`idle`) 与连打中 (`in_session`) 的估算延迟 P50 / P90 + 下机命中到水鱼/落雪完整落地的端到端耗时；
3. **手动抢跑率**: 开启自动更新用户中，主动手动同步/扫码且抢先抓出新分的比例；
4. **链路成功率**: SDGB 探测 / DXNet 补齐（剔除退避噪声） / 查分器导出（剔除用户 404 与无效 Token）三条曲线；
5. **上游承压**: SDGB 请求速率（`map` / `rival`）、单 Bot 实时好友水位、上游熔断器状态。

### 7.2 仅保留 2 条核心告警
1. **队列积压卡住告警**: `in_session` 到期探测积压持续 > 50（3 分钟），或待补齐队列最老任务等待 > 10 分钟；
2. **上游异常/熔断告警**: SDGB 探测错误率 > 5%（5 分钟），或任意上游熔断器进入非 `closed` 状态。

### 7.3 底层排障层（默认折叠 / VictoriaLogs，供研发 Debug）
- 低基数调试指标: `burst` 追尾窗命中率、命中相对预测中心点偏移直方图、实测两币间隔分布、`map_frozen` 降级人数、DXNet 独立退避人数、好友黏性复用率；
- 单用户逐币流水: VictoriaLogs / `auto_update_v2_events` 支持按 `$friend_code` 与 `session_id` 查询整场 `probe_hit -> rival_diff -> export1 -> enrich -> export2 -> cooling` 时间轴。

---

## 8. 测试验证、灰度节奏与 V1 下线计划

### 8.1 上线前验证（零线上风险）
1. **已完成离线回测与全量压测基线（`2027-01-02`）**: 已基于生产真实数据完成全部核心假设核验:
   - 个人习惯 vs 全局 24h 曲线（16,838 次样本外 PK，证实纯全局已吃掉 90% 红利）；
   - 21 天节假日 / 周末 / 新曲更新日 / 跨年夜脉冲验证（证实双曲线 + 自动感知价值）；
   - 5,071 人休眠分布验证（`> 30d` 占 `11.7%`）；
   - 严格时序 `GetUserMapApi` 覆盖率（`91.54%`，`map_frozen` 用户平均距离 `0.73 亿` vs `1.77 亿`）；
   - `COOLING` 条件收口降本验证（仅 `30.3%` 用户出现 `map-only`，约 70% 会话免全量 DXNet 收口）；
   - **DXNet 24h 抓谱页次效率审计**（`daily` 占 47% 页次仅 `3.1%` 命中、`settled` 占 34% 仅 `17.7%` 命中、`fast_fcfs` 占 19% 且 `43.7%` 空抓）；
   - **Rating 段位冷启动规律**（`16000+` vs `< 13000` 出勤差 3.4 倍）与 **41,786 次会话回流检验**（12 小时内回流高达 `18.4%`，排除收工冷却惩罚）；
   - 单 Bot 晚高峰并发物理边界（`20m` 窗口 199 - 316 人）、On-Demand Peek 真实流量（`< 0.3 QPS`）、DXNet 退避误伤率（`0%`）及 `COOLING` 同会话间隔分布。
   - **唯一无法离线验证的盲区**: 精确单币时长（`12m` vs `14m`）与 `30s burst` 真实命中率（因 V1 为 `16m` 定时采样，历史时间戳被量化在 16 分钟网格上），将在 **PR 2 白名单实测 2 - 3 天** 用真实下机偏移直方图校准；
2. **纯函数单测 + 确定性随机仿真 (`auto-update-v2.dst.spec.ts`)**: 跑 2,000+ 随机种子，覆盖独享 12m、排队 25m/38m、中途离开、`map` 跑满冻结、SDGB/DXNet 熔断与恢复、`(0,0)` 持续失败、手动刷新抢跑、V1/V2 热切与回滚；强制断言不变量: 零双引擎并发、DXNet 退避不阻塞 SDGB、零 `adding` 永久卡死、熔断期间零越界请求；
3. **本地 E2E 全链路集成测试**: 对接 PG 17 + Redis + NATS + Mock SDGB/DXNet，完整验证 `map 命中 -> rival 落库 -> export1 (<2s) -> dxnet 单难度补 FC -> export2 (<2s) -> cooling 收口`。

### 8.2 分阶段实施路线

| 阶段 | 范围 | 观察周期 | 验收门槛 |
| --- | --- | --- | --- |
| PR 1（先行） | 全量仅合入 `ProberExportService` 修复 | 1 天 | `fcfs -> export2` P50 从 `230s` 降至 `< 5s`，0 重复导出异常 |
| PR 2（V2 上线） | V2 甜点版并行引擎（`burst 30s` + `IDLE 10m`）+ 分级 On-Demand Peek + 离线回放 + DST + Grafana 04 看板（仅白名单） | 2 - 3 天 | 真实出勤达成 SLO: 连打中 `25 - 35s`、On-Demand Peek `0.5s` 见分、0 异常 |
| 灰度放量 A | `AUTO_UPDATE_V2_ROLLOUT_PERCENT=10`（约 500 人），稳守 `AUTO_UPDATE_V2_MAX_SDGB_QPS=8` 硬顶棚 | 7 - 14 天 | 手动抢跑率明显下降、RTT 与 101 路由器重启频率平稳、0 死锁 / 0 `adding` 残留（平稳后可按需放宽至 `10 - 12 QPS`） |
| 灰度放量 B | `50% -> 100%` | 7 天 | 全量稳态，熔断与夜间平滑表现符合预期 |
| PR 3（清理 V1） | 100% V2 稳定后 | 稳定 7 天后 | 移除 V1 调度服务与旧表 |

---

## 9. 已定稿的设计决策

以下 6 项关键决策已于 `2027-01-02` 结合线上回测数据定稿，作为后续拆 PR 实施基线:

1. **分级 On-Demand Peek 心跳**: **一期直接纳入，严格执行 Peek-and-Promote。**
   - 原因: 配合 `POST /api/v1/me/auto-update/presence`（被动前台 `60s` 防抖、`204` 异步轻探）与 QQ Bot / 手动轻刷新（主动查分 `30s` 防抖、`500ms` 超时预算同步轻探），玩家在机厅掏手机看分即可 `<= 1 s` 见新分、`<= 15 s` 见 FC/FS，同时无变化绝不升态，在家刷网页仅多 1 次 `90ms` 请求。
2. **取消凌晨 `01:00` 全库 `daily_full_update`**: **同意替换。**
   - 原因: 24h 审计实锤 `daily` 吃掉 **47%** DXNet 抓谱页次却仅 `3.1%` 命中、`settled` 占 34% 仅 `17.7%` 命中。改为 `COOLING` 条件收口（下限 `40m`）+ 派发前满灯/FC 概率剪枝后，预计砍掉 **`65% - 75%`** DXNet 总抓谱页次；其中 `map` 正常用户（`91.5%`）按 `session_had_map_only_credit` 或 7 天未全量且本场有变动时低优兜底，`map_frozen` 用户（`8.5%`，`probe_mode = 'rival'`）缩短为 3 天未全量且本场有变动时低优兜底。
3. **单 Bot 好友池黏性软水位**: **放宽至 `45`（硬上限维持 100），写实校准单 Bot 预期。**
   - 原因: 晚高峰 `20m` 活跃并发达 P50 `199` / P90 `232` / Max `316` 人，单台主 Bot 软水位 `45` 物理上最多兜住约 `22%` 并发，故单 Bot 阶段 DXNet 补齐 SLO 定为 `<= 16 s`；后续若要吃满晚高峰 `20m` 黏性，需扩至 3 - 4 台活跃 Bot 并按好友码哈希亲和路由。
4. **`backend-scheduler` 独立容器启动时机**: **Day 1 直接上线同镜像单副本 `backend-scheduler` 容器。**
   - 原因: 灰度期间需要高频微调参数与观测，直接分离入口（`dist/scheduler.js`）即可实现 5 - 10s 秒级重启，彻底隔离在线 HTTP API 与 QR 扫码 `120s` 排空，并天然免去双副本 Cron 抢锁（部署前在 Server 5 通过 `free -m` 确认剩余内存足够覆盖约 `220 MB`）。
5. **默认采用「V2 甜点版」与 `8 QPS` 灰度硬顶棚**: **定稿默认 `burst 30s` + `syncing 45s` + `queue_backoff 90 - 120s` + 高频 `IDLE 9 - 10m` + DXNet 事件直发；灰度期封顶 `AUTO_UPDATE_V2_MAX_SDGB_QPS=8`，稳态观察 1 - 2 周后可放宽至 `10 - 12 QPS`。**
   - 原因: 相对 V1 全天总调用量仅 `+10%`（`37.0 万` vs `33.6 万`），重型 `rival` 请求量反而砍掉 `35% - 55%`、总下行流量省 `45%`（`13.5 GB` vs `24.7 GB`），连打中完整 FC/FS 正式 SLO 定为 **P50 `<= 45 s` / P90 `<= 2 min`**。未来 10k 规模（约 `16 QPS`）可通过无状态 `map` 探针多节点哈希分片线性扩展。
6. **砍掉 `auto_update_v2_habits` 表与每日离线建模任务**: **改用「双 24h 静态营业曲线 + 节假日/更新日自动感知 + 两档休眠衰减 + Rating 段位冷启动倍率」。**
   - 原因: 10 天样本外（16,838 次未见首币）等预算回测证明纯全局曲线已拿走 90% 优化红利（P50 `15.0m -> 9.59m`）；21 天脉冲验证显示周末/节假日较工作日 `+70%` 且早高峰提前 2 - 3 小时、更新日白天 `+68%`、跨年夜 `+73%`，故采用 `weekday` / `holiday_weekend` 双曲线 + 法定节假日/调休静态日历 + `CatalogSyncService` 新曲日 `boost_day` 与上午实时 `in_session` 反馈双自动触发器，配 `15 - 30d` × `1.5`（封顶 `90m`）/ `> 30d` `120m` 休眠衰减及 Rating 段位 `IDLE` 倍率（`>=15000` `×1.0` / `13000-14999` `×1.15` / `<13000` `×1.5`）。同时基于 41,786 次会话回流数据（12h 内回流 `18.4%`），**明确禁止添加收工后 6 - 12h 冷却降频**。
