# MongoDB 迁移 PostgreSQL（含冷热分离）可行性调研报告

> **调研日期**：2026-12-05  
> **数据来源**：Server 5（`175.178.13.169`，4 vCPU / 7.5 GiB RAM / 60 GB SSD）生产库 `maimai_web` 实时采数（`mongo:7`，uptime `4.94 天 / 426,940s`）、`backend-redis-1` 运行状态、容器资源快照，以及 `backend/src/modules/` 全量代码查询形态审计。  
> **数据采集方式**：严格只读采样（`db.stats`、`collStats`、`serverStatus`、`$indexStats`、索引覆盖计数与慢查询日志聚合），未对生产库做任何写操作。

---

## 一、核心结论（TL;DR）

1. **当前阶段不建议为“现状性能”仓促切 PG**：线上用户侧读流量极低（`syncs` 仅 **0.21 QPS**），慢查询 90%+ 来自后台任务表的终态全索引扫描，用户端打开页面并非数据库瓶颈。
2. **若忽略迁移成本，PG 是明显更优的长期底座，但绝不能 1:1 照搬现状**：
   - 线上 70%+ 的写入集中在 3 张高频翻转状态的小/中表（合计 **~133 ops/s**，其中 5,006 行的 `auto_update_probe_states` 独占 **56.1 ops/s**）。原样搬进 PG 会直接踩中 **MVCC 死元组膨胀 + 非 HOT 更新 + Autovacuum 抖动**的软肋。
   - 同时，将 `syncs` 拆成 1,385 万行后，若不加读缓存，单次拉取用户全量成绩（1,100~5,600 行）会比 Mongo 单文档点查更慢、更耗 CPU。
3. **最优目标架构是「轻冷热分离 + PostgreSQL」**（复用 Server 5 现有 Redis 7，不新增中间件）：
   - **Redis（热层）**：当前仅用 **26.26 MB / 512 MB（5.1%）**，闲置余量充足；承接**高频调度心跳/计时器**与**单人全量成绩读缓存**。
   - **PostgreSQL（唯一事实源 / 温层）**：承接强一致核心实体、行级 `user_scores`（1,385 万行）、**按月分区**的 `score_changes`（890 万行，月增 ~180 万）、**按周分区 + Partial Index** 的轻量任务表（去除大 payload）。
   - **冷归档 / 可观测层**：历史冷月分区在 PG 内保持只读冻结（几乎不占内存）；大体积调试包/图片走文件与 artifact 服务；管理大盘长周期聚合走独立可观测栈，不扫 OLTP 表。
4. **近期（未切 PG 前）高 ROI 动作**：先把 `jobs.result` 存量清理/等待 TTL 过期回收（目前占 1.92 GB）、给任务表活跃状态补 `partialFilterExpression`、适当放宽 Mongo WT 缓存，即可低成本扛住未来 6~12 个月。**一旦明确要做“单曲全服榜/百分位/好友对比”或“账号合并/付费等跨表强一致业务”，或 `score_changes` 索引突破 1.5~2 GB，即到达切 PG 的明确触发点。**

---

## 二、Server 5 线上数据库与查询实测画像（2026-12-05）

### 2.1 主机与容器资源基线

| 维度 / 容器 | 实测值 | 限制 / 总量 | 说明 |
| :--- | :--- | :--- | :--- |
| **宿主机内存** | `3.4 GiB` used / `4.1 GiB` available | `7.5 GiB` RAM + `4.0 GiB` Swap (`353 MiB` used) | 内存余量充足 |
| **宿主机磁盘** | `39 GB` used / `22 GB` avail | `60 GB` SSD (`65%`) | 磁盘空间需要控碎片 |
| **`backend-mongo-1`** | **`2.029 GiB`** (`81.15%`) / CPU `1.76%` | `2.5 GiB` cap，WT Cache `0.75 GB (768 MB)` | **接近容器上限**，非 cache 开销 ~1.4 GiB |
| **`backend-redis-1`** | **`26.26 MB`**（RSS `36.92 MiB`）/ CPU `0.78%` | `512 MB` maxmemory（`1,270` keys，`76 ops/s`） | **95% 闲置余量** |
| **`backend-backend` ×2** | `309.9 MiB` + `291.2 MiB` / CPU `3.4%` | 无硬限制 | 负载很轻 |
| **`backend-nginx-1`** | `9.6 MiB` / CPU `0.34%` | 无硬限制 | 极轻 |
| **Observability** | 当前无运行中的 ClickHouse 容器 | `/srv/maimai-observability/` 仅剩配置目录 | 已释放/外迁 |

### 2.2 全库规模与 Top 集合分布

`maimai_web` 总计 **30 个集合、10,266,998 篇文档**，原始 BSON `10.77 GB`，实际占盘 **`5.06 GB`**（数据文件 `3,926.3 MB` + 索引 **`1,129.7 MB`**）。

> **关键矛盾**：全库索引总计 **`1,129.7 MB`**，已显著超过当前 `wiredTigerCacheSizeGB = 0.75`（**`768 MB`**），导致 WiredTiger 4.94 天内发生 `7,365,673` 次缓存页读入、`21,655,155` 次脏页写出、`16,214,291` 次脏页驱逐。

| 集合 | 文档数 | 均大小 | 原始数据 (MB) | 占盘存储 (MB) | 空洞可复用 (MB) | 索引大小 (MB) | 索引数 | 近 24h 新增 |
| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `score_changes` | **8,904,190** | 0.7 KB | 6,044.6 | **1,430.3** | 33.1 | **852.6** | 5 | 60,605 |
| `jobs` | 22,722 | **88.5 KB** | 1,956.2 | **1,558.9** | **1,051.8 (67.5%)** | 7.2 | 13 | 3,073 |
| `syncs` | 12,326 | **177.3 KB** | 2,134.1 | 497.7 | 9.9 | 4.4 | 6 | 2,443 merged / 2,012 changed |
| `prober_export_jobs` | 53,081 | 0.8 KB | 43.0 | **237.8** | **222.9 (93.7%)** | **111.3** | 10 | 9,147 |
| `auto_update_tasks` | 915,192 | 0.3 KB | 302.9 | 111.4 | 9.7 | 91.1 | 4 | 299,117 |
| `sdgb_jobs` | 299,618 | 0.9 KB | 250.4 | 67.2 | 7.6 | 55.2 | 12 | 299,579 |
| `auto_update_probe_states` | 5,006 | 1.1 KB | 5.2 | 6.2 | 3.1 | 1.3 | 7 | — |
| `userentities` | 14,555 | 0.8 KB | 11.8 | 6.2 | 1.9 | 1.2 | 5 | — |
| `prober_export_states` | 8,569 | 0.9 KB | 7.4 | 5.0 | 2.1 | 1.8 | 5 | — |
| 其余 21 个集合合计 | ~29,500 | <2 KB | ~8.5 | ~5.6 | — | ~3.6 | — | — |

**上面这张表直接暴露出 4 个结构性事实**：

1. **核心业务实体极小**：`userentities`（6.2 MB）、`musics`（0.7 MB）、`music_aliases`（1.2 MB）、`auth_sessions`（0.4 MB）等全部加起来不足 20 MB。
2. **`jobs` 存储几乎全是已完成任务的 `result` 大字段 + TTL 空洞**：
   - `update_score (completed)` 共 `21,678` 条，占 `1,954.9 MB`，其中 **`result` 单字段就占 `1,918.9 MB`（98.16%）**；其余全部 job 类型加起来不到 `1.5 MB`。
   - 此外 `jobs` 有 **`1,051.8 MB`（67.5%）**、`prober_export_jobs` 有 **`222.9 MB`（93.7%）** 是 WiredTiger 未归还给 OS 的空闲块（TTL/高频删改碎片）。
3. **4 张任务/队列表 99.9%+ 都是历史终态，却全部挂在普通索引上**：
   | 队列集合 | 活跃任务 (`queued`/`processing`) | 历史终态 (`completed`/`failed`/`canceled`) | 终态占比 | 保留期 |
   | :--- | ---: | ---: | ---: | :--- |
   | `sdgb_jobs` | **15** (`13 + 2`) | 299,596 | **99.995%** | 1 天 TTL |
   | `auto_update_tasks` | **72** (`72 + 0`) | 915,119 | **99.992%** | 3 天 TTL |
   | `jobs` | **14** (`9 + 5`) | 22,708 | **99.938%** | 7 天 TTL |
   | `prober_export_jobs` | **0** | 53,081 | **100.000%** | 近期刚加 7 天 TTL |
4. **`score_changes` 是唯一无界增长的“定时炸弹”**：
   - 2026-07-18 上线至今仅 4.6 个月已达 **890 万行**，按月分布：
     | 月份 | 新增记录数 |
     | :--- | ---: |
     | `2026-07`（7/18 起半月） | 763,417 |
     | `2026-08` | 2,429,541 |
     | `2026-09` | 1,945,028 |
     | `2026-10` | 1,960,465 |
     | `2026-11` | 1,580,470 |
     | `2026-12`（前 5 天） | 225,269（近 24h `60,605`/天） |
   - 按当前 **~180 万行/月（~2,160 万行/年）** 推算，1 年后该单表将达 **~3,000 万行**，仅索引就将膨胀至 **~2.8~3.0 GB**，远超 `backend-mongo-1` 整容器 `2.5 GB` 内存限额。
   - 其 `852.6 MB` 索引明细中，最大的一条反而是极低频读索引：
     - `friendCode_1_musicId_1_chartIndex_1_type_1_observedAt_-1__id_-1`：**`381.3 MB`（44.7%）**，4.94 天仅命中 `4,000` 次（**0.009 QPS**）
     - `source_chart_unique`：**`170.6 MB`（20.0%）**，命中 `235,057` 次（写入幂等校验）
     - `_id_`：**`129.9 MB`（15.2%）**，命中 `0` 次
     - `friend_timeline`：**`115.9 MB`（13.6%）**，命中 `9,227` 次（**0.02 QPS**）
     - `daily_changed_users`：**`54.8 MB`（6.4%）**，命中 `8` 次

### 2.3 `syncs` 体积分位与写放大实测

`syncs` 共 `12,326` 篇文档，内嵌谱面总数 **`13,849,242` 条**（均 `1,123.6` 条/人）：

| 分位 | 文档体积 | 内嵌谱面数 |
| :--- | ---: | ---: |
| **P50** | `151.9 KB` | `1,057` |
| **Mean** | `177.3 KB` | `1,124` |
| **P90** | `331.1 KB` | `2,015` |
| **P95** | `424.7 KB` | `2,587` |
| **P99** | `725.9 KB` | `4,334` |
| **Max** | `971.5 KB` | `5,579` |

- **写放大实测**：近 24h 有 `2,443` 名活跃用户执行了 `sync` 合并，其中 `2,012` 名有实际成绩变动（**17.6% 为无成绩变化的纯观测时间戳写入**），24h 总计产生 `60,605` 条谱面变化，即**平均每名活跃用户每天仅变动 ~30 个谱面（单次出勤/单 PC 仅 1~4 个谱面）**。
- 而在 [sync.service.ts](file:///d:/maimaidx-prober-proxy-updater/backend/src/modules/sync/services/sync.service.ts#L451-L493) 中，无论变动 0 个还是 3 个谱面，都需要通过 `__v` CAS 将整篇 **`152~971 KB`** 的 `scores` 数组完整重写落盘，写放大高达 **35x ~ 300x**。

### 2.4 流量结构、热点索引与慢查询实测

**`serverStatus.opcounters`（4.94 天 / 426,940s 平均）**：

| 操作类型 | 4.94 天累计 | 平均 QPS | 占比 |
| :--- | ---: | ---: | ---: |
| `update` | 43,586,145 | **102.09 /s** | **62.9%** |
| `query` | 18,248,244 | 42.74 /s | 26.4% |
| `command` | 4,202,203 | 9.84 /s | 6.1% |
| `insert` | 3,095,513 | 7.25 /s | 4.5% |
| `getmore` | 114,885 | 0.27 /s | 0.2% |
| `delete` | 845 | ~0 /s | <0.1% |

**`$indexStats` Top 热点（4.94 天累计命中）**：

| 排名 | 集合 & 索引 | 累计命中 | 折合 QPS | 业务本质 |
| :---: | :--- | ---: | ---: | :--- |
| 1 | `auto_update_probe_states.friendCode_1` | 23,944,300 | **56.1 /s** | 5,006 人高频探活状态翻转 |
| 2 | `sdgb_jobs.id_1` | 18,448,449 | **43.2 /s** | 机台协议任务状态机流转 & 轮询 |
| 3 | `prober_export_states.friendCode_1` | 14,456,904 | **33.9 /s** | 8,569 人查分器导出版本水位扫描与更新 |
| 4 | `music_aliases` 唯一复合索引 | 2,396,226 | 5.6 /s | 定时 30 分钟批量 upsert 同步 |
| 5 | `auto_update_tasks.id_1` | 1,554,693 | 3.6 /s | 自动更新任务写入/状态更新 |
| 6 | `jobs.id_1` | 1,322,432 | 3.1 /s | DXNet 任务流转 |
| 7 | `userentities.friendCode_1` | 793,243 | 1.9 /s | 鉴权与 `lastActiveAt` 更新 |
| — | `syncs.by_fc_recent`（用户核心读） | 88,492 | **0.21 /s** | 前端拉成绩 / 合并前置读取 |

**慢查询日志统计（`backend-mongo-1` 最近 10,000 行日志，共 249 条 >100ms 慢查）**：

| 次数 | 最大耗时 | 集合与操作 | 执行计划与根因 |
| ---: | ---: | :--- | :--- |
| **155x** | `575 ms` | `sdgb_jobs` `aggregate` | `COUNT_SCAN { status: 1 }`，为统计 15 条活跃任务扫了 **301,577** 条索引键 |
| **53x** | `415 ms` | `prober_export_jobs` `getMore` | `IXSCAN { status: 1, updatedAt: -1 }`，单批扫取 `9,202` 行 / `1.3 MB` |
| **19x** | `208 ms` | `jobs` `aggregate` | `COUNT_SCAN { status: 1, botUserFriendCode: 1, executing: 1 }`，扫 `22,153` 条键 |
| **6x** | `695 ms` | `auto_update_tasks` `aggregate` | `IXSCAN { type: 1, status: 1, runAt: 1 }`，扫 `7,400` 行 |
| **2x** | `5,053 ms` | `syncs` / `jobs` `aggregate` | 全表 `COLLSCAN`（如公开统计 `/api/v1/statistics`） |

### 2.5 代码侧查询形态审计（`backend/src/modules/`）

全仓库静态扫描结果：
- **0 次 `$lookup`**、**0 次 `$unwind`**、**0 次 `startSession` / `withTransaction`**；
- **34 处 `findOneAndUpdate`**（集中在状态机 CAS、队列抢锁、会话续期）；
- **14 处 `aggregate`**（集中在 Admin 监控大盘统计、队列快照、用户成绩日历聚合）；
- **100% 业务关系已高度规整**：20 个 Mongoose Schema 中，90% 以上字段是定型关系列，仅 `jobs.result`、`jobs.context`、`users.profile`、`prober_export_jobs.result` 属于半结构化 JSON。

---

## 三、MongoDB vs PostgreSQL 深度对照

> 为避免把“重新设计表结构”的红利误算成“换数据库引擎”的红利，下表对比的是 **「优化建模后的 PG」 vs 「同样调优后的 MongoDB」**。

### 3.1 切到 PG 的**结构性硬收益**（MongoDB 难以低成本复制）

| 维度 | MongoDB 现状局限 | PostgreSQL 方案与量化收益 |
| :--- | :--- | :--- |
| **1. 跨表强一致 ACID** | 单机 Mongo 无多文档事务；[sync.service.ts](file:///d:/maimaidx-prober-proxy-updater/backend/src/modules/sync/services/sync.service.ts#L360-L520) 靠 8 次 `__v` CAS + `recordScoreChangesBestEffort` 祈祷 + `profileRatingScoreVersion` fence，存在静默数据漂移窗口 | 单事务原子更新 `user_scores` + `score_changes` + `users.rating` + `prober_export_states`，彻底消灭补偿代码与漂移风险；原生外键、数值/枚举约束（去掉 `score: string`） |
| **2. 历史与队列表分区治理** | 单机无声明式分区；`score_changes` 1 年后索引奔 ~3 GB 撑爆内存；TTL 逐行删产生 `67%~94%` 存储碎片（`jobs` 1.05 GB、`prober_export_jobs` 223 MB 空洞） | `PARTITION BY RANGE`：`score_changes` 按月分区（热月仅 ~180 万行、热索引 ~120 MB 常驻内存，历史月冻结只读）；任务表按天/周分区，过期直接 `DROP PARTITION` 毫秒还盘、**零碎片** |
| **3. 活跃队列 Partial Index + 抢锁** | 需靠 `partialFilterExpression` 逐表维护，队列抢锁需手写 CAS；监控聚合仍受限于 BSON 管道 | `CREATE INDEX ... WHERE status IN ('queued','processing')` 索引仅存几十条活跃行（几 KB，575ms 慢查归零）；`SELECT ... FOR UPDATE SKIP LOCKED` 为成熟队列原语 |
| **4. 谱面级查询 & 低写放大** | `syncs` 单文档 177~971 KB，改 1 首歌重写整文档（35x~300x 写放大）；无法做单曲榜/百分位/按定数联查；即使在 Mongo 拆成 1,385 万文档，BSON 每行重复字段名仍占 ~2.8 GB + 巨型索引 | `user_scores` 定长行存（~70~90 B/行，1,385 万行约 ~1.1 GB 紧凑存储），改 1 首歌只 `UPSERT` 1 行；天然支持单曲全服榜、窗口函数百分位、`JOIN musics` 多维筛选 |
| **5. 内存可控性与统计 SQL** | Mongo 7 非 cache 内存开销大（WT 768 MB 时容器已吃 2.03 GiB），历史上已多次 OOM | `shared_buffers` + OS Page Cache 模型在 8 GiB 机器上可预测性更高；复杂聚合（[admin-job-metrics.service.ts](file:///d:/maimaidx-prober-proxy-updater/backend/src/modules/admin/services/admin-job-metrics.service.ts)、[score-change-history.service.ts](file:///d:/maimaidx-prober-proxy-updater/backend/src/modules/sync/services/score-change-history.service.ts)）用 SQL `FILTER` + 窗口函数更简洁且优化器更强 |

### 3.2 PG 相比 MongoDB 的**真实短板 / 潜在退化点**（必须通过架构化解）

| 风险点 | 线上数据佐证 | 若原样搬迁 PG 的后果 | 应对手段 |
| :--- | :--- | :--- | :--- |
| **1. 高频小表 UPDATE 引发 MVCC 膨胀** | `auto_update_probe_states`（5,006 行）**56.1 ops/s**、`prober_export_states`（8,569 行）**33.9 ops/s**、`sdgb_jobs` **43.2 ops/s** | PG 每次 `UPDATE` 生成新元组，更新带索引的调度时间字段（`nextRivalProbeAt` / `nextMapProbeAt`）会破坏 HOT 更新，导致日产数百万死元组、索引膨胀与频繁 autovacuum 抖动 | **热层下沉 Redis**（ZSET 调度到期队列 + HASH 易变心跳）；PG 仅存低频配置与里程碑，并配 `fillfactor=70` |
| **2. 单人全量成绩读取变慢** | `syncs` 单人 P50 `1,057` 行、P95 `2,587` 行、Max `5,579` 行 | Mongo 单次主键点查 ~1ms；PG 拆行后每次扫 1,100~5,600 行 + ORM 水合可能升至 15~50ms 并增加 Node GC | **Redis 整包读缓存**（按 `friendCode` + `score_version` 缓存序列化 JSON + HTTP `ETag/304`）；DB 访问层选用轻量 SQL/Query Builder（Drizzle/Kysely/raw SQL）避开重型 ORM 水合 |
| **3. 终端用户现状体感无明显加速** | `syncs` 读仅 **0.21 QPS** | 仅看现有页面，用户感受不到数据库切换带来的速度变化 | 明确迁移目标是为了**一致性、治理能力和新产品能力**，而非“给现有首页提速” |

---

## 四、推荐目标架构：轻冷热分离 + PostgreSQL

在 Server 5 单机 4C8G 条件下，**不引入任何新中间件**，直接基于现有的 **Redis 7 + PostgreSQL 16/17 + 文件/Artifact + 独立可观测栈** 做好三层分工：

```mermaid
flowchart TB
  Client["Frontend / Workers / Schedulers"] --> API["NestJS Backend (2 Replicas)"]

  subgraph Hot["热层：Redis 7 (现仅用 26MB / 512MB)"]
    R1["调度计时器 ZSET & 探活心跳 HASH\n(吸收 ~90 ops/s 高频翻转)"]
    R2["单人全量成绩读缓存\nsync:scores:{fc} (按 score_version 失效)"]
    R3["BullMQ 队列 & 短命结果缓存\n(sdgb 临时结果 / 分布式锁)"]
  end

  subgraph Warm["温层 (唯一事实源 SoT)：PostgreSQL 16/17"]
    P1["核心实体表 (~20MB 常驻内存)\nusers / auth / musics / aliases"]
    P2["规范化成绩表 user_scores (~1,385万行)\nPK(friend_code, music_id, chart_index)"]
    P3["按月分区表 score_changes (~180万行/月)\n热月索引 ~120MB / 历史月 FREEZE 只读"]
    P4["按周分区轻量任务表 + Partial Index\njobs / sdgb_jobs / prober_export_jobs\n(不含 88KB 大 result payload)"]
  end

  subgraph Cold["冷层 & 分析层"]
    C1["文件 / Artifact Service\n(原始抓取调试包 / stats_card 图片)"]
    C2["独立可观测栈 (VLG / ClickHouse)\n(Admin 大盘 / 成功率趋势 / 日志)"]
  end

  API <--> Hot
  API <--> Warm
  API -. "终态指标 / 大对象" .-> Cold
```

### 4.1 全量集合落位与改造清单

| 数据类别 | 现有 Mongo 集合 | 目标落位 | 关键设计要点 |
| :--- | :--- | :--- | :--- |
| **高频调度运行态** | `auto_update_probe_states`（动态计时字段）、`bot_statuses`、`sdgb_worker_status` | **Redis（热）+ PG（配置）** | `nextRivalProbeAt` / `nextMapProbeAt` / `backoffUntil` / 在线心跳进 Redis `ZSET`/`HASH`；PG 仅保留 `enabled`、`cabinet_user_id`、`tier`、`last_score_changed_at` 等低频字段（写 QPS 下降 >95%） |
| **用户全量成绩读视图** | `syncs`（读路径） | **Redis 缓存 + PG 兜底** | 事务提交 `user_scores` 后异步/同步刷新 `sync:scores:{friendCode}`（带 `score_version` 与 `ETag`），单人全量读保持亚毫秒级；按活跃用户数估算，缓存 3,000 活跃用户 gzip 后仅 ~60~80 MB |
| **用户当前成绩事实源** | `syncs.scores[]`（1,385 万条） | **PG `user_scores`** | `PRIMARY KEY (friend_code, music_id, chart_index)`；`score` 存整型 `INT`（如 `1005000` 表示 `100.5000%`）；按需加二级索引 `(music_id, chart_index, score DESC)` 支撑单曲榜/百分位 |
| **成绩变更历史** | `score_changes`（890 万行） | **PG 按月分区表** | `PARTITION BY RANGE (observed_at)`；保留最近 1~2 月热索引在内存（~120~240 MB）；历史旧月分区只读 `VACUUM FREEZE`，无需拆库即可低成本支持任意历史查询 |
| **核心业务实体** | `userentities`、`auth_sessions`、`passkey_credentials`、`qr_login_attempts`、`musics`、`music_aliases`、`android_app_releases`、`prober_export_states`（低频水位） | **PG 普通表** | 强类型外键 + 部分唯一索引（如 `username WHERE username IS NOT NULL`）；总计不足 30 MB，100% 命中 `shared_buffers` |
| **任务与导出流水** | `jobs`、`sdgb_jobs`、`prober_export_jobs`、`auto_update_tasks`、`auto_update_runs` | **PG 按天/周分区表** | 1) **彻底禁止将 88KB `jobs.result` 落入任务表**；2) 活跃状态建 Partial Index `WHERE status IN ('queued','processing')`；3) 定时任务 `DROP PARTITION` 清理过期分区；4) 高频纯探活 `sdgb_jobs` 尽量走 Redis 临时状态，仅异常/关键任务落 PG |
| **大对象与后台大盘** | `stats_card_artifacts`、调试 payload、Admin 趋势聚合 | **Artifact/本地存储 + 可观测栈** | 二进制卡片与原始抓取包不进数据库；Admin 统计指标不扫 PG 历史分区 |

### 4.2 Server 5（4C8G）目标资源预算测算

切到「轻冷热分离 + PG」后，Server 5 的预期存储与内存分布：

| 组件 | 现状实测 | 目标方案预估 | 变化 |
| :--- | :--- | :--- | :--- |
| **数据库磁盘总占盘** | **5.06 GB**（含 ~1.92 GB `jobs.result` + ~1.3 GB 碎片，且年增 ~3 GB） | **~2.5~3.0 GB**（`user_scores` ~1.1 GB + `score_changes` 半年 ~1.2 GB + 紧凑任务分区 <150 MB，零 TTL 碎片） | 盘空间降 ~45%，且老分区可一键归档 |
| **数据库常驻内存** | Mongo 容器 **`2.03 GiB`**（仅 768 MB cache，已达限额 81%） | PG `shared_buffers = 1.5 GB` + `work_mem = 16 MB`，总容器限额 **`2.5 GiB`**，热索引（~350 MB）完全常驻内存 | 缓存命中率大幅提升，告别 OOM 焦虑 |
| **Redis 内存** | **`26.3 MB`** / `512 MB` | **~120~180 MB** / `512 MB`（调度状态 <10 MB + 活跃用户成绩缓存 ~80~120 MB） | 充分利用闲置内存 |
| **OLTP 写 QPS** | `102 updates/s` + `7 inserts/s` | **~10~20 writes/s**（高频探活心跳与导出水位扫描剥离到 Redis） | PG 写压力下降 ~80%，WAL & Autovacuum 极轻 |

---

## 五、决策阈值：什么时候值得正式启动迁移？

### 5.1 不切 PG 时，先在 MongoDB 上能拿到的低成本红利（半天~1 天工时）

如果未来 3~6 个月**暂无跨用户谱面榜单或跨表强一致业务需求**，先做这 4 件事即可显著缓解当前 Mongo 压力：

1. **验证 `jobs.result` 清理生效并回收碎片**：`jobs` 存量 7 天窗口过期后（1.92 GB → <40 MB），择低峰做一次 `compact` 回收 `jobs`（1.05 GB）与 `prober_export_jobs`（223 MB）空洞。
2. **给 4 张队列集合的活跃状态加 `partialFilterExpression`**：覆盖 `{ status: { $in: ['queued', 'processing'] } }`，直接消灭日志中 `155x`（575ms）和 `19x`（208ms）的终态 `COUNT_SCAN`。
3. **调高 Mongo 内存配额**：宿主机还有 `4.1 GiB` 可用内存，可将 `wiredTigerCacheSizeGB` 从 `0.75` 提升至 `1.5`（容器 `mem_limit` 放宽至 `3.5g`），先装下全库 `1.13 GB` 索引。
4. **砍掉高频无效写入**：落实 [high-roi-improvements-2026-12.md](file:///d:/maimaidx-prober-proxy-updater/docs/operations/high-roi-improvements-2026-12.md) 中的 `sdgb_jobs` 去 500ms 轮询、`lastActiveAt` 节流、`syncs` 无变化跳过整包重写。

### 5.2 明确触发迁 PG 的 4 个硬信号（满足任意 1 条即可启动）

1. **产品信号（最强）**：决定上线**全服单曲榜、谱面达成率/DX 分百分位、好友同曲对比、按定数/版本多维交叉筛选**等跨用户查询功能。
2. **业务一致性信号**：引入**账号合并/换绑、付费/额度、赛事报名、社交关注**等需要多表 ACID 强一致的业务。
3. **容量信号**：`score_changes` 突破 **1,500~2,000 万行**（预计 4~6 个月内），全库索引突破 **1.8~2.0 GB**，单机 Mongo 缓存和备份耗时开始明显劣化。
4. **写放大信号**：自动更新/机台直连覆盖用户从 5,000 人扩展至 **15,000+ 人**，`syncs` 整文档覆写开始持续打满磁盘 IOPS。

---

## 六、若决定推进：渐进式迁移路线（零大爆炸重写）

建议分 4 个低风险阶段，每阶段独立上线、可回滚：

- **Phase 0 — 先做 Redis 热层解耦（与 Mongo/PG 无关，先干先收益）**
  - 把 `auto_update_probe_states` 的到期调度队列/心跳和 `prober_export_states` 的高频扫描水位迁移到 Redis；
  - 为 `sync/latest` 加上按 `scoreVersion` 管理的 Redis 缓存与 `ETag/304`。
  - *收益*：即便暂不换库，Mongo 写 QPS 也会立刻暴跌 70%+；同时为切 PG 扫清 MVCC 最大障碍。
- **Phase 1 — PG 底座上线 + 核心用户/曲库/成绩双写校验**
  - Server 5 拉起 `postgres:16/17`（独立 Docker 卷 + `pg_dump`/WAL 备份）并建好 `users`、`musics`、`music_aliases`、`user_scores`、`score_changes`（按月分区）；
  - 通过离线回填脚本迁入历史数据，Backend 开启“Mongo 主写 + PG 影子写 + 抽样对账”；
  - 对账 0 差异后，先切 `score_changes` 查询与新产品功能（单曲榜/统计）读 PG，再切主写至 PG 单事务提交。
- **Phase 2 — 认证与任务表迁移**
  - 将 `auth_sessions`、`passkey_credentials`、`prober_export_jobs`、`jobs`、`auto_update_tasks`、`sdgb_jobs` 切至 PG（周分区 + Partial Index，仅保留轻元数据，大 payload 不落库）。
- **Phase 3 — 下线 MongoDB 与资源回收**
  - 保留只读归档快照后下线 `backend-mongo-1`，将回收的 2.5 GiB 内存全部让渡给 PG `shared_buffers` 与 OS Page Cache。
