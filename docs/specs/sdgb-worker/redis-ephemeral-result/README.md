# `sdgb_jobs` 大结果 Redis 短期暂存（方案 B）与 MongoDB 内存减负设计

> 状态：Draft（方案定稿，待实现）  
> 基准数据采集时间：2026-11-30（Server 5 `175.178.13.169` 生产实测）

---

## 1. 问题与实测根因

2026-11-30 对 Server 5 MongoDB（`backend-mongo-1`，RSS `2,468 MB`，WiredTiger 上限 `1,536 MB`，磁盘 `13.19 GB`）进行逐集合缓存剖析，发现 **94% 以上的 WiredTiger 缓存与几乎全部 `tcmalloc` 内存碎片（`967 MB` free 未归还）来自短期任务表的大体积 `result` 吞吐**，而全部真正的核心业务表加起来仅占 **~60 MB** 缓存：

| 集合 | 实时 WT 缓存 | 占 WT 缓存 | 磁盘+索引 | 逻辑大小 | 根因 |
| :--- | ---: | :---: | ---: | ---: | :--- |
| **`sdgb_jobs`** | **754.2 MB** | **68.3%** | **5,648 MB** | **25.25 GB** | `createdAt` 24h TTL 内约 32.4 万条；其中 `get_rival_hash` ~20 万次/天，单条 `result` 平均 **127 KB**（每天写 25 GB 再删 25 GB！） |
| **`jobs`** | **176.7 MB** | **16.0%** | **1,568 MB** | **5.19 GB** | 7 天 TTL，`update_score` 完结后单条 `result` 平均 **215 KB**（实际成绩早已写入 `syncs`） |
| **`auto_update_tasks`** | **113.7 MB** | **10.3%** | 177 MB | 232 MB | 3 天 TTL，约 70 万条调度记录 |
| **`score_changes`** | **29.1 MB** | **2.6%** | **3,218 MB** | 5.89 GB | 极冷历史数据，**不吃内存**；但有 11 个索引（索引占 `1.83 GB`，含 3 个严格前缀冗余索引） |
| **`job_api_logs` + `worker_logs`** | 0.5 MB | 0.0% | **1,649 MB** | 10.07 GB | PR #8 早已废弃的历史僵尸表 |
| 其余核心业务表（`syncs`/`userentities`/`states` 等） | **~30 MB** | **2.7%** | ~520 MB | ~2.14 GB | 真正的热工作集极小 |

在 [sdgb-job.dispatcher.ts](file:///D:/maimaidx-prober-proxy-updater/backend/src/modules/sdgb-worker/services/sdgb-job.dispatcher.ts#L82-L104) 中，`get_rival_hash`、`get_user_map`、`scan_qr` 的大 `result` 被 `SdgbJobDispatcher.run()` 取出消费后，几毫秒后就再无任何代码读取，却在 MongoDB 中硬留 24 小时并持续冲刷 WiredTiger 缓存。

---

## 2. 方案 B 核心设计：`sdgb_jobs` 大 `result` 改走 Redis 短期暂存

### 2.1 适用范围

仅针对回传大载荷的短期 RPC 任务类型启用 Redis 外置结果：

| `jobType` | 实测 `result` 大小 | 方案 B 处理方式 |
| :--- | :---: | :--- |
| `get_rival_hash` | ~127 KB | **走 Redis**；Mongo 仅存紧凑摘要 `{ hash, musicCount }` |
| `get_user_map` | ~10 KB | **走 Redis**；Mongo 仅存紧凑摘要 `{ mapCount }` |
| `scan_qr` | ~169 KB | **走 Redis**；Mongo 仅存紧凑摘要 `{ cabinetUserId, hash, musicCount }` |
| `add_rival` | < 1 KB | 保持内联写 Mongo（体积极小，且常配合 `idempotencyKey`） |
| `get_music_score` | < 100 B | 保持内联写 Mongo（现行实现已只存 `{ syncId, scoreCount }`） |

### 2.2 写入、原子性与防覆盖设计（核心不变量）

为了避免并发 worker 重试时「输掉 Mongo CAS 的旧 worker 覆盖赢家结果」，Redis key **不直接绑定 `jobId`，而是绑定每次成功写入生成的唯一 `resultRef`**：

1. **Key 格式**：`{REDIS_KEY_PREFIX}sdgb:job-result:{jobId}:{resultRef}`（`resultRef` 为 `randomUUID()`）。
2. **TTL**：`300` 秒（5 分钟，远大于 `waitForTerminal` 默认 90 秒超时；即便调用方异常退出也不会泄漏内存）。
3. **严格写序（Redis 先写 → Mongo CAS 更新）**：
   - 在 `SdgbJobService.patch()`（[sdgb-job.service.ts](file:///D:/maimaidx-prober-proxy-updater/backend/src/modules/sdgb-worker/services/sdgb-job.service.ts#L371-L415)）通过 `workerPatchFilter()` 后，若满足：
     - `SDGB_REDIS_RESULT_ENABLED=true`
     - `body.status === 'completed'` 且 `body.result != null`
     - `existing.jobType` 属于大载荷集合（`get_rival_hash | get_user_map | scan_qr`）
   - **Step 1**：序列化 `JSON.stringify(body.result)` 写入 Redis：`SET key payload EX 300`。
   - **Step 2**：改造 `buildSdgbMongoPatch()`（[sdgb-job-patch.ts](file:///D:/maimaidx-prober-proxy-updater/backend/src/modules/sdgb-worker/services/sdgb-job-patch.ts#L46-L62)），向 Mongo 写入：
     - `status: 'completed'`
     - `result: null`（不再落大 JSON）
     - `resultStorage: 'redis'`
     - `resultRef: <uuid>`
     - `resultSummary: <compact summary>`（供 Admin 排障查看，体积 < 200 B）
   - **Step 3（CAS 失败清理）**：若 `findOneAndUpdate(filter, mongoUpdate)` 返回 `null`（被并发执行栅栏拦截），立刻异步 `DEL` 刚写入的 `resultRef` key 后按原逻辑抛 `ConflictException`。
   - **Redis 写入异常兜底**：由于生产 Redis 配置为 `--maxmemory 512mb --maxmemory-policy noeviction`，若 Redis `SET` 失败（断连或 OOM），记录 warning 日志并**自动回退为内联写 Mongo `result`**（`resultStorage: 'inline'`），保证业务不中断。

### 2.3 读取与消费即删

1. **Schema 扩展**（[sdgb-job.schema.ts](file:///D:/maimaidx-prober-proxy-updater/backend/src/modules/sdgb-worker/schemas/sdgb-job.schema.ts)）：
   - 新增可选字段：
     - `resultStorage?: 'inline' | 'redis' | null`（旧文档缺省视为 `'inline'`）
     - `resultRef?: string | null`
     - `resultSummary?: Record<string, unknown> | null`
2. **读取路径**（`SdgbJobService.resolveResult()` + `SdgbJobDispatcher.run()`）：
   - `waitForTerminal()` 仍按原逻辑轮询 Mongo 状态（每次仅拉 ~800 B 小文档，网络与反序列化反而大幅提速）。
   - 当 `finished.status === 'completed'` 且 `finished.resultStorage === 'redis'` 且存在 `finished.resultRef`：
     - 调用 `SdgbJobService.consumeRedisResult(jobId, resultRef, { deleteAfterRead })`：
       - 若调用方无 `idempotencyKey`（一次性 RPC，如 `get_rival_hash` / `get_user_map` / `scan_qr`）：使用 Redis **`GETDEL`** 原子读完即删，稳态下 Redis 额外内存占用 **< 2 MB**；
       - 若带 `idempotencyKey`（允许多个调用方复用同一 job 结果）：使用普通 **`GET`**，依赖 300s TTL 自动过期。
     - 若 Redis 返回 `null`（例如超过 5 分钟才来读导致过期），抛出明确错误 `SdgbJobResultExpiredError`（`SDGB_RESULT_EXPIRED`），不静默返回空对象。
3. **Admin 查询无影响**：
   - `SdgbJobAdminQueryService` 与 `toSdgbJobView()` 正常返回 `status`、`stage`、`error`、`resultSummary`，不再从 Mongo 拉出 127 KB `music[]`。

### 2.4 双副本零停机滚动发布步骤

由于生产运行 2 个 Backend 副本（`backend-141` / `backend-142`），发布必须分两步避免「新副本写 Redis、旧副本只读 Mongo」：

1. **发布 1（读兼容上线）**：部署代码，环境变量保持 `SDGB_REDIS_RESULT_ENABLED=false`。两台副本均具备读 Redis `resultRef` 能力，但仍按旧方式内联写 Mongo。
2. **发布 2（开启开关）**：在 Server 5 `backend/.env` 设置 `SDGB_REDIS_RESULT_ENABLED=true` 并滚动重启（或下一次发布生效）。开启后新任务立即切走 Redis，旧 24h 内未过期任务自然读 Mongo 内联字段并随 TTL 消亡。

### 2.5 内存与磁盘收益估算

- **MongoDB 写入吞吐**：`sdgb_jobs` 每日写入量从 **~25 GB/天 → ~250 MB/天（降低 99%）**。
- **MongoDB 内存**：24h 存量滚完后，`sdgb_jobs` WiredTiger 缓存从 **754 MB → ~20–40 MB**，`tcmalloc` 大文档碎片显著收敛。
- **Redis 内存增量**：稳态在途几十个 job，峰值占用 **< 5 MB**（当前 Redis 仅用 30 MB / 512 MB）。
- **磁盘空间**：24h 后 `sdgb_jobs` 逻辑数据从 **25.25 GB → ~250 MB**（如需立即把历史 5.65 GB 磁盘空间还给宿主机，可在稳定运行 24h 后执行一次 `compact`）。

---

## 3. 配套的 Server 5 MongoDB & Backend 减负项（建议分步顺手做完）

与方案 B 相互独立，按收益/风险排序，可逐项落地：

| 序号 | 优化项 | 目标文件 / 位置 | 预计收益 | 风险 |
| :---: | :--- | :--- | :--- | :---: |
| **1** | **DXNet `jobs` 消费后剥离 `result`** | `backend/src/modules/job/`（`update_score` 写入 `syncs` + `score_changes` 成功后 `$unset: { result: 1 }`，仅保留轻量 `resultSummary`） | 省 **~170 MB** WT 缓存 + **~1.5 GB** 磁盘 | 极低 |
| **2** | **删除 2 张已废弃僵尸表** | Server 5 Mongo：`db.job_api_logs.drop()`、`db.worker_logs.drop()`（先代码全库 grep 确认 0 读写引用） | 立省 **1.65 GB** 磁盘 | 零 |
| **3** | **清理 `score_changes` 3 个严格前缀冗余索引** | [score-change.schema.ts](file:///D:/maimaidx-prober-proxy-updater/backend/src/modules/sync/schemas/score-change.schema.ts#L39-L46) 移除 `friendCode` / `ownerUserId` / `observedAt` 上的单字段 `index: true`，并在生产 `dropIndex` | 省 **~400–600 MB** 磁盘 + 降写入开销 | 零（复合索引前缀完全等价） |
| **4** | **`prober_export_jobs` 增加 7 天 TTL** | `backend/src/modules/prober-export/schemas/prober-export-job.schema.ts` | 避免 90 万条历史记录无限增长（当前 398 MB） | 极低 |
| **5** | **下调 MongoDB WiredTiger 缓存上限** | [backend/docker-compose.yml](file:///D:/maimaidx-prober-proxy-updater/backend/docker-compose.yml#L17)：完成方案 B + 项 1 后，将 `--wiredTigerCacheSizeGB` 从 `1.5` 降至 `0.75`（容器 `mem_limit` 保持 `2.5G~3.5G`） | MongoDB RSS 从 **2.47 GB → ~0.8–1.1 GB（净省 1.3+ GB 内存）** | 极低（全部核心表热工作集仅 ~60 MB） |
| **6** | **Backend 原生堆与图片缓存收敛** | ① [backend/docker-compose.yml](file:///D:/maimaidx-prober-proxy-updater/backend/docker-compose.yml) 加 `MALLOC_ARENA_MAX=2`；<br>② [score-export.service.ts](file:///D:/maimaidx-prober-proxy-updater/backend/src/modules/score-export/services/score-export.service.ts#L681) `remoteImageCache` 从无界 `Map` 改为上限 100 条的 LRU | 省 **~200–300 MB** 内存，消除长期运行缓慢内存泄漏 | 极低 |
| **7** | **可选进阶（方案 C）**：`get_rival_hash` 携带 `previousHash` | `auto-update` + `sdgb-worker`：hash 未变时直接返回 `{ hash, unchanged: true }` | 进一步省去 95%+ 巡检的 127 KB HTTP 传输与 Redis 编解码 | 低（需同步发布 backend 与 sdgb-worker） |

---

## 4. 方案 B 单元测试与验收清单

- [ ] 单测覆盖：大载荷任务（`get_rival_hash` / `get_user_map` / `scan_qr`）开启开关后，Mongo `result` 为 `null`、`resultStorage === 'redis'`、`resultSummary` 正确写入、Redis 中存在带 TTL 的完整结果。
- [ ] 单测覆盖：`SdgbJobDispatcher.run()` 非幂等任务通过 `GETDEL` 读出完整结果并自动删除 Redis key；幂等任务使用 `GET` 不误删。
- [ ] 单测覆盖：并发 worker 输掉 Mongo CAS 时清理其孤立 `resultRef` key，不覆盖赢家结果。
- [ ] 单测覆盖：Redis `SET` 失败时优雅降级回内联写 Mongo `result`，任务正常完成。
- [ ] 线上两步滚动发布（先关开关部署读兼容 → 再开开关），期间 `get_rival_hash` / `get_user_map` / `get_music_score` 零报错。
- [ ] 开启 24h 后在 Server 5 复查：`sdgb_jobs` 实时 WiredTiger 缓存从 `754 MB` 降至 `< 50 MB`，Redis 内存增长 `< 15 MB`。
