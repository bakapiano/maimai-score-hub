# SDGB 子系统目标架构调研（基于 2026-12-05 线上实测数据）

> **调研日期**：2026-12-05  
> **数据来源**：Server 5（`175.178.13.169`）生产库 `maimai_web.sdgb_jobs` 实时只读采数（1 天 TTL 快照 ≈ 近 24h 真实流量）、`$indexStats`（4.94 天累计）、慢查询日志，以及 [sdgb-job.schema.ts](file:///d:/maimaidx-prober-proxy-updater/backend/src/modules/sdgb-worker/schemas/sdgb-job.schema.ts)、[sdgb-job.dispatcher.ts](file:///d:/maimaidx-prober-proxy-updater/backend/src/modules/sdgb-worker/services/sdgb-job.dispatcher.ts) 与 [multi-node-failover/01-architecture.md](file:///d:/maimaidx-prober-proxy-updater/docs/specs/sdgb-worker/multi-node-failover/01-architecture.md) 代码审计。  
> **配套文档**：数据库选型与全站冷热分离见 [pg-migration-feasibility-2026-12.md](file:///d:/maimaidx-prober-proxy-updater/docs/operations/pg-migration-feasibility-2026-12.md)。

---

## 一、核心结论（TL;DR）

1. **`sdgb` 的真实业务吞吐只有 ~3.4 任务/秒，不是“写库扛不住”，而是“架构放错了位置”**：
   - 全天 `292,676` 单中，**98.88%（289,399 单）**是入参仅 **32 字节**、无副作用的后台只读探活（`get_rival_hash` / `get_user_map`）；
   - 全天唯一真正需要持久化状态机（登录→分页拉取→崩溃兜底登出 `cleanup lease`）的 `get_music_score` 只有 **113 单（0.04%，平均 13 分钟 1 单）**。
2. **不建议给 `sdgb` 单独分库**：把 30 万/天一次性的远程函数调用搬进另一套数据库，只是“把 500ms 轮询和 12 个索引的 IO 搬到了隔壁屋”，不仅没消灭浪费，还引入多连接池、跨库断事务和双倍运维。
3. **无包袱下的定稿技术方案**：**Go `sdgb-worker` + NATS Core（TLS）+ Protobuf（变化数据 `zstd` 压缩）**，将 `sdgb-worker` 还原为“带熔断与限流的分布式协议出口网关”，把 **“无状态协议调用（99.96%）”** 与 **“有状态业务编排（0.04%）”** 彻底解耦：
   - **99.96% 的调用**（探活 + `add_rival` + `scan_qr`）走 **NATS Core 反向长连接 Request-Reply**，**0 次主库读写、0 次 HTTP 回调、0 次 500ms 轮询**，且天然兼容 Backend 双副本滚动发版与 101 NAT 穿透；
   - **探活分发采用“双优先级 Redis `ZSET` + Worker 主动 Pull 微批 + 边缘 Hash 比对”**：天然背压防雪崩、水平加机器零配置，95% 未变化仅回 20 字节 `{ unchanged: true }`，公网回传从 ~25 GB/天压到 **<1 GB/天**；
   - **仅 0.04%（~113 单/天）的 `get_music_score`** 留在主库（PG）的一张极轻会话表里管理登出兜底与状态审计；
   - **Worker 选 Go**：~12 MB 单静态二进制（彻底告别 101 代理 `npm install`）、15~30 MB 常驻内存、`net/http.Transport` + `Dialer.LocalAddr` 支持单机多拨多出口 IP、`context` + `x/time/rate` + `sub.Drain()` 写限流熔断极度干净。

---

## 二、线上 `sdgb_jobs` 24h 实测数据画像（2026-12-05）

### 2.1 按 `jobType` 与通道拆解（1 天 TTL 实时快照）

| `jobType` | 通道 (`lane`) | 完成 | 失败 | 活跃 | **24h 合计** | **占比** | 平均入参 | DB 内结果均长 | 业务本质 |
| :--- | :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | :--- |
| `get_rival_hash` | `probe` | 179,591 | 1,362 | 0 | **180,953** | **61.83%** | `32 B` | `8 B`（已走 Redis） | 纯只读探活（查玩家成绩 hash 是否变化） |
| `get_user_map` | `probe` | 107,701 | 738 | 7 | **108,446** | **37.05%** | `32 B` | `8 B`（已走 Redis） | 纯只读探活（查玩家地图进度是否变化） |
| `add_rival` | `interactive` | 3,057 | 0 | 2 | **3,059** | **1.05%** | `60 B` | `47 B` | 一次性短写操作（给 DXNet 准备好友，需幂等） |
| `get_music_score` | `interactive` | 85 | 28 | 0 | **113** | **0.04%** | `40 B` | `78 B` | **唯一长流程有状态会话**（登录→拉全量→登出兜底） |
| `scan_qr` | `interactive` | 85 | 20 | 0 | **105** | **0.04%** | `110 B` | `8 B` | 短同步交互（扫二维码拿 `cabinetUserId` 与初始成绩） |
| **合计** | — | **290,519** | **2,148** | **9** | **292,676** | **100%** | — | — | 活跃占比仅 **0.003%**，终态占比 **99.997%** |

### 2.2 失败归因分布（近 24h 共 2,148 次失败，整体成功率 `99.27%`）

| `jobType` | `failureClass` | `errorCode` | 24h 次数 | 占比 | 说明 |
| :--- | :--- | :--- | ---: | ---: | :--- |
| `get_rival_hash` | `network_error` | `RETRY_EXHAUSTED` | 1,172 | **54.6%** | 机台网络抖动 / 101 宽带断流重拨窗口 |
| `get_user_map` | `network_error` | `RETRY_EXHAUSTED` | 621 | **28.9%** | 同上（两者合计占全部失败的 **83.5%**） |
| `get_rival_hash` / `get_user_map` | `null` / `network_error` | `BULLMQ_JOB_FAILED` / `null` | 298 | 13.9% | BullMQ 投递超时或进程重启 |
| `get_music_score` | `null` | `QR_EXPIRED` / `GET_MUSIC_FAILED` | 28 | 1.3% | 用户侧二维码过期（正常业务错误） |
| `scan_qr` | `null` | `null` | 20 | 0.9% | 用户侧二维码无效/过期 |
| `get_rival_hash` / `get_user_map` | `timeout` | `BULLMQ_JOB_FAILED` / `RETRY_EXHAUSTED` | 9 | 0.4% | 单次调用超时 |

### 2.3 现状放大效应实测：3.4 tasks/s 如何被放大成全站最大负载

在 [sdgb-job.dispatcher.ts](file:///d:/maimaidx-prober-proxy-updater/backend/src/modules/sdgb-worker/services/sdgb-job.dispatcher.ts#L16-L21) 中，调用方的真实意图就是一句远程函数调用（*“call sdgb-worker like a function: enqueue + waitForCompletion in one shot”*），但当前架构强行让它穿过了 **6~8 次数据库与 HTTP 往返**：

1. **写入放大**：每天 29.3 万次入参仅 `32 B` 的调用全部落入 `sdgb_jobs`（`250 MB` 原始数据、`67 MB` 压缩存储、`55 MB` 索引），单次落盘维护 **12 个索引**（为照顾 113 单/天的长流程和复杂多节点 fencing，Schema 膨胀到 30+ 个字段）。
2. **读取放大**：`waitForTerminal()` 每 **500ms 轮询一次 MongoDB**，导致 `sdgb_jobs.id_1` 在 4.94 天内命中 **`18,448,449` 次（`43.2 ops/s`）**，每天产生约 **110 万次无效轮询读**。
3. **HTTP 放大**：BullMQ 仅传 `{ jobId, attempt }`，迫使 Worker 每单先发 HTTP `GET` 回查 32 字节入参，再发 `PATCH processing` 与 `PATCH completed`——仅这两条路由每天打掉 **~96 万次 HTTP 请求（占全站后端 HTTP 的 80%）**。
4. **带宽放大**：探活未下推 `previousHash` 且未统一压缩，95%+ 成绩无变化仍把 ~127 KB `music[]` 全量传回 Server 5，产生 **~25 GB/天** 无效公网入向流量。
5. **慢查放大**：29.96 万条终态记录滞留 24 小时，导致统计活跃任务（实际仅 **9~15 条**）的聚合扫描全部 30 万条索引键，在最近 1 万行 Mongo 日志中贡献了 **`155 / 249`（62.2%）** 的慢查询（最高 `575 ms`）。

---

## 三、为什么“给 `sdgb` 做分库”不是正解？

| 分库方案 | 性能隔离效果 | 引入的额外代价 | 结论 |
| :--- | :--- | :--- | :--- |
| **同 PG 实例内建逻辑 Database** | **几乎为零**（共享同一份 `shared_buffers`、WAL 日志流、checkpoint、autovacuum 与 SSD IOPS） | 连接池翻倍；`get_music_score` 与 `user_scores`/`jobs` 无法跨库事务 | **不推荐** |
| **同机（Server 5）独立 PG/Mongo 容器** | 仅隔离进程缓存、WAL 与 autovacuum | 仍共享同一块 SSD 与 4C8G；多占 300~500 MB 常驻内存 + 双套备份/监控；**没有消灭轮询、HTTP 回调与 12 索引写入，只是把垃圾流量挪到隔壁屋** | **治标不治本** |
| **独立云主机建 sdgb 专属库** | 完全隔离 | Backend 在 Server 5，每次调用跨公网多 30~80ms RTT + 额外云主机成本 | **过度设计**（真实业务率仅 3.4/s，离物理瓶颈差 2 个数量级） |

> **唯一的折中场景**：如果未来仍希望在 Admin 后台直接用 SQL 检索近 24h 的探活明细，也**不需要分库**——在主 PG 实例内将探活表建为 **`CREATE UNLOGGED TABLE sdgb_probe_jobs (...) PARTITION BY RANGE (created_at)`** 即可：
> - `UNLOGGED` 表**完全不写 WAL**，写入速度提升 3~10 倍且对主库事务日志零压力（仅异常断电后自动清空，对 1 天 TTL 探活无影响）；
> - 配合按天/6 小时分区（`DROP PARTITION` 零碎片）+ `WHERE status IN ('queued','processing')` 部分索引（几 KB）+ 去掉 500ms 轮询，即可在单库内拿到接近物理分库的隔离效果。

---

## 四、定稿目标架构：Go Worker + NATS Core + Protobuf

核心原则：**把 `sdgb-worker` 还原为“带熔断与限流的分布式协议出口探针”，彻底拆开“无状态协议调用（99.96%）”与“有状态业务流（0.04%）”。**

```mermaid
flowchart LR
  subgraph S5["Server 5 控制面"]
    BE["NestJS Backend ×2\n(零停机滚动副本)"]
    Redis["Redis 7\n双优先级 ZSET (playing/normal)\n+ Lua 原子租约领取"]
    PG["PostgreSQL\n仅 113单/天 get_music_score 会话表\n+ 玩家 last_rival_hash 事实水位"]
    NATS["NATS Core (:4222 TLS)\n~20MB RAM / 零状态路由总线"]
    Obs["可观测层\n(Metrics 计数器 + 失败日志)"]
  end

  subgraph Workers["Go sdgb-worker 集群 (单二进制主动外连，天然穿透 NAT)"]
    W101["101 (Recoverable)\n主 Probe Pull / 备 Interactive\n边缘 Hash 比对 + 重拨 Hook"]
    WN["102 / 多拨 / 边缘小盒子\n按本地 QPS 主动 Pull 线性扩容"]
    WAz["Azure (Stable)\n主 Interactive / 备 Probe\n严格限速令牌桶"]
  end

  BE <--> Redis
  BE <--> PG
  BE <== "NATS Client (Queue Group)" ==> NATS
  BE -. "QPS / P95 / 失败样本" .-> Obs

  W101 <== "TLS + Protobuf (zstd)" ==> NATS
  WN <== "TLS + Protobuf (zstd)" ==> NATS
  WAz <== "TLS + Protobuf (zstd)" ==> NATS
```

### 4.1 技术选型定稿与决策理由

#### 1. Worker 语言定稿：**Go（无框架，极简标准库）**
- **单二进制 2 秒发版，彻底告别 101 代理构建**：CI 交叉编译出 ~12 MB 静态二进制（或 ~15 MB `scratch` 镜像），直接推上节点即可运行，告别 101 每次发版需要配 Clash 代理 `npm install` 与 `docker compose build` 的痛点。
- **极致低资源占用，方便水平铺量**：常驻内存仅 **15~30 MB**（Node 通常 80~150 MB 起步），后续可轻松铺到 256 MB 内存的软路由、树莓派或廉价边缘小盒子上线性扩充出口 IP。
- **底层网络掌控力 + 单机多拨多出口**：线上 **83.5%** 失败是 `network_error`，Go 标准库 `net/http.Transport` + `net.Dialer` 对超时/连接池/死连接剔除精细可控；且通过 `Dialer.LocalAddr` 绑定不同出口网卡/源 IP，**1 个多拨主机上的单进程即可原生虚拟出 N 个独立出口 Worker**。
- **并发与生命周期控制天然一等公民**：`context.WithTimeout` 全链路透传到底层 Socket、`golang.org/x/time/rate` 官方令牌桶、`sub.Drain()` 优雅排空在途请求，核心逻辑清晰且极少第三方依赖（仅 `nats.go` + `protobuf` + `x/time/rate`）。
- **跨语言契约代价可控**：`sdgb` 对外接口窄且高度稳定（仅 5 个动作），用一份几十行的 `.proto` 即可同步 Go Worker 与 TS Backend 强类型，维护摩擦极低。

#### 2. RPC / 传输层定稿：**NATS Core（而非手写 gRPC 反向双向流）**

| 维度 | **NATS Core（定稿）** | 原生 gRPC 双向流 | BullMQ（现有 Redis） |
| :--- | :--- | :--- | :--- |
| **101 穿透 NAT** | ✅ Worker 主动出站连 `:4222` TLS | ⚠️ 需自建反向流与多路复用 | ✅ 已有 |
| **兼容 Backend 双副本滚动发版** | ✅ **核心优势**：Backend 随便重启不断 Worker | ❌ TCP 只落 1 副本，需额外部署独立 Gateway | ✅ 解耦 |
| **同步 RPC 语义** | ✅ 原生 1 行 `nc.request(subj, data, { timeout })` | ⚠️ 需手写 `reqId → Promise` 映射与超时 | ⚠️ 靠 `QueueEvents` 模拟 |
| **主备熔断自动切换** | ✅ 退订即 0ms 返回 `503 NO_RESPONDERS`，秒切备节点 | ⚠️ 需自维护连接池路由表 | ⚠️ 需 Control Plane + Lease |
| **同时支持 Push + Pull** | ✅ Interactive 走 Request、Probe 走 Worker 主动 Pull | ⚠️ 需自设计多帧流协议 | ⚠️ 微批 Pull 不够干净 |
| **运维成本** | 1 个 Go 写的 `nats-server` 容器（~20 MB RAM，零配置） | 需维护独立 Gateway 进程 | 0 新组件 |

### 4.2 Subject 路由与 `.proto` 协议契约

#### Subject 约定（共 4 条）

| Subject | 方向 | 模式 | 用途 |
| :--- | :--- | :--- | :--- |
| `sdgb.interactive.<class>.*` | Backend → Worker | **Request-Reply**（Queue Group） | `scan_qr`、`add_rival`、`login` 等高优即时调用（`<class>`=`stable`/`recoverable`） |
| `sdgb.worker.<workerId>.*` | Backend → 指定 Worker | **Request-Reply** | `get_music_score` 会话定向路由（保证同一会话的拉取/登出走同一出口 IP） |
| `sdgb.probe.pull` | Worker → Backend | **Request-Reply**（Queue Group） | Worker 空闲时主动拉取一批到期探活 `(uid, prevHash)` |
| `sdgb.probe.report` | Worker → Backend | **Request-Reply**（带 ACK） | Worker 回报探活结果（95% 为 `{ unchanged: true }`，5% 为 `zstd` 压缩变化数据） |

#### 最小化契约（`sdgb.proto`）

```protobuf
syntax = "proto3";
package sdgb.v1;

message RpcError {
  string code = 1;           // e.g. "QR_EXPIRED", "UPSTREAM_EMPTY"
  string failure_class = 2;  // "network_error" | "empty_response" | "timeout"
  string message = 3;
}

message AddRivalReq { int64 bot_uid = 1; int64 target_uid = 2; string idempotency_key = 3; }
message AddRivalResp { int32 return_code_1 = 1; int32 return_code_2 = 2; RpcError err = 3; }

message ProbePullReq { string worker_id = 1; string worker_class = 2; uint32 limit = 3; }
message ProbeTarget {
  string kind = 1;        // "rival_hash" | "user_map"
  int64 cabinet_uid = 2;
  string prev_hash = 3;   // ~32B，下推到 Worker 本地比对
}
message ProbePullResp { repeated ProbeTarget targets = 1; }

message ProbeItemResult {
  string kind = 1;
  int64 cabinet_uid = 2;
  bool unchanged = 3;     // 95% 为 true，后续载荷留空
  string new_hash = 4;
  bytes payload_zstd = 5; // 仅 5% 变化时携带 zstd 压缩数据
  RpcError err = 6;
}
message ProbeReportReq { string worker_id = 1; repeated ProbeItemResult items = 2; }
message ProbeReportResp { bool ok = 1; }
```

### 4.3 三大核心交互流与大流量探活分发

#### 1. Interactive 同步 RPC（`NO_RESPONDERS` 自动主备秒切）
- **Backend（TS）**：按优先级顺序 `[sdgb.interactive.stable, sdgb.interactive.recoverable]` 调 `nc.request(`${lane}.${method}`, reqBytes, { timeout: 15_000 })`。主节点离线或熔断退订时，NATS **0 ms 返回 `503 NO_RESPONDERS`**，调用方瞬间切到备节点，无需任何 Worker 注册表或心跳表。
- **Worker（Go）**：使用 `nc.QueueSubscribe("sdgb.interactive."+cfg.Class+".*", "sdgb-workers", handler)` 消费；过 `x/time/rate` 令牌桶调机台后直接 `m.Respond(respBytes)`。触发熔断（准备重拨换 IP）或收到 `SIGTERM` 时调 **`sub.Drain()`**——立刻停止接新单，等手头 1~2 个在途单 `Respond` 完再断开，零丢单。

#### 2. Probe 探活：高扩展背压分发 + 边缘 Hash 比对

```mermaid
sequenceDiagram
  autonumber
  participant W as Go Worker (101 / 102 / ...)
  participant N as NATS Core
  participant B as Backend ×2 (Queue Group)
  participant R as Redis (双优先级 ZSET)
  participant P as PostgreSQL

  W->>N: Request("sdgb.probe.pull", limit=10)
  N->>B: 均衡路由至任意健康副本
  B->>R: Lua 原子领取 (playing 优先, normal 其次) + 写 60s 租约
  R-->>B: 返回 10 个 (uid, prevHash)
  B-->>W: Respond(ProbePullResp)

  Note over W: 按本地令牌桶逐个打机台 & 本地计算 newHash

  W->>N: Request("sdgb.probe.report", results)
  N->>B: 均衡路由至任意健康副本
  alt 95% unchanged=true (仅 20B)
    B->>R: 仅推后 ZSET nextProbeAt + 指标计数 (0 次 PG 读写)
  else ~5% unchanged=false (zstd 压缩变化载荷)
    B->>P: 单事务写 user_scores + score_changes + last_rival_hash
    B->>R: 刷新成绩读缓存 + 推入 playing 高优 ZSET
  end
  B-->>W: Respond({ ok: true }) ACK
```

**玩家规模暴涨（5 千 → 5 万+）时的分发保障**：
- **天然全局背压**：Worker 按自身 QPS 节奏主动 Pull 微批（如每次 5~10 个），绝不由 Backend cron 定时全量 Push，无论玩家规模多大，在途请求永远可控、绝不积压雪崩。
- **零静态分片、即插即用**：不做 `uid % N` 分片；多挂 1 台 Go Worker（或单机多拨多出口）连上 NATS 即自动参与 Pull 分摊，任意节点重拨/宕机时其 60s 租约到期后自动被其他节点无缝接管。
- **三档动态周期 + 过载保热弃冷**：
  - `zset:probe:playing`（刚变过分 30 分钟内，3~5 分钟探一次）：Worker 拉批时**永远优先领取**，过载也不降频；
  - `zset:probe:normal`（常规活跃 15~30 分钟、结合 `habitMultiplier` 避开凌晨机厅关门时段、7~30 天沉默用户退避到 2~6 小时/天，用户打开页面可即时插队唤醒）：当队头延迟 `lag` 增大时自动调大 `loadMultiplier` 平滑降频。
- **回报带 ACK**：`sdgb.probe.report` 用 `Request` 而非 fire-and-forget `Publish`，确保 Server 5 真正落盘/推进 ZSET 后才确认，防止网络闪断静默丢变化。

#### 3. 有状态长流程 `get_music_score`（仅 113 单/天）
1. Backend 先在 PG `sdgb_score_sync_sessions` 表创建会话记录（`stage = 'login'`、`cleanup_status = 'pending'`）；
2. 通过 `sdgb.interactive.stable.login` 拿到执行该登录的 `workerId`（如 `azure-3`）和加密 session；
3. 后续 `get_music` 与 `logout` **定向发往 `sdgb.worker.azure-3.*`**，保证同一会话走同一出口 IP；
4. 若中途该节点宕机，PG 扫出超时的 `cleanup_status = 'pending'` 会话，经 `sdgb.interactive.*` 找任意存活节点执行兜底登出。

### 4.4 持久化边界与生产安全 4 件套

| 数据对象 | 24h 量级 | 目标存储 | 丢失/重启自愈机制 |
| :--- | ---: | :--- | :--- |
| **`get_music_score` 会话状态机** | **~113 单** | **PG 极轻表**（年增仅 4 万行） | 持久保存 `stage`、`cleanup_status` 与 AES-GCM 加密 session，崩溃重启后自动兜底登出 |
| **`sdgb_maintenance_runs`** | <5 单 | **PG 普通表** | 永久保留路由器重拨与故障审计记录 |
| **`add_rival` 幂等状态** | ~3,059 单 | **调用方 `jobs` 状态 + Redis 短时幂等键** | 隶属 DXNet 准备阶段，不单建工单表 |
| **`auto_update` 调度热状态** | ~56 ops/s | **Redis `ZSET`/`HASH`**（AOF `everysec`）；事实水位（`last_rival_hash`、`pending_full_update_at`）留 **PG**（<0.2/s） | Redis 极端清空时从 PG 拉 5,006 名 `enabled=true` 用户按随机 jitter 铺回 ZSET，几分钟无损自愈；**绝不丢待更新意图、不误触发全量同步** |
| **`probe` 探活执行与监控** | ~289,400 单 | **不落 OLTP 库** → **Metrics + 失败日志（~2,100 条/天）** | 飞行中探活丢失无害，60s 租约到期后自动重探 |

**生产必配 4 件套**：
1. **TLS + NKey/Token 最小权限 ACL**：每个 Worker 仅允许订阅 `sdgb.interactive.<class>.*`、`sdgb.worker.<workerId>.*` 和请求 `sdgb.probe.pull/report`，单台边缘家宽机器失陷不影响其他节点与控制面；
2. **NATS Header 透传**：透传 `X-Trace-Id`、`X-Idempotency-Key` 串联全链路日志与排错；
3. **消息大小与显式超时**：`nats-server` `max_payload` 调至 `4~8 MB`（容纳压缩全量成绩）；所有 `request` 强设超时（Probe `3~5s`、Interactive `15s`），利用 NATS Core 不落盘特性杜绝僵尸任务堆积；
4. **Redis 内存隔离**：当前 Redis 为 `512 MB + noeviction`（服务队列与锁）；若叠加 `sync:scores` 读缓存，需给缓存设严格 TTL/上限或拆独立 `redis-cache`（`256 MB + allkeys-lru`）。

---

## 五、新旧架构量化对比

| 维度 | 现状（TS Worker + DB 工单 + BullMQ + HTTP 回调） | 定稿架构（Go Worker + NATS Core + 边缘比对） | 改善幅度 |
| :--- | :--- | :--- | :--- |
| **每天写入主库行数** | ~292,676 行（每行 12 个索引） | **~113 行**（仅 `get_music_score`） | **-99.96%** |
| **每天 DB 读写操作** | ~370 万次/天（`43.2 ops/s`） | **< 1,000 次/天** | **-99.97%** |
| **Worker↔Backend HTTP 回调** | ~96 万次/天（占全站 HTTP 80%） | **0 次**（走复用长连接） | **-100%** |
| **探活公网入向回传流量** | ~25 GB/天（未压缩全量 `music[]`） | **< 1 GB/天**（边缘比对 + `zstd`） | **-95%+** |
| **队列聚合慢查询（>100ms）** | 155 次/1 万行日志（最高 `575 ms`） | **0 次** | **彻底消除** |
| **单次探活链路跳数** | 6~8 步（含 500ms 轮询等待） | **1 次 Request-Reply（1 RTT）** | 延迟大幅降低 |
| **Worker 运行与发版** | Node ~100MB+，101 需代理 `npm install` + Docker 构建 | **Go 单二进制 ~12MB，15~30MB 内存，2 秒直传发版** | 极轻、可任意铺边缘节点 |
| **多节点协调复杂度** | Registry + Lease + Epoch + BullMQ 停启 + DB 栅栏 | **NATS 订阅即在线 + `NO_RESPONDERS` 自动切备 + `sub.Drain()`** | 代码量与状态面大减 |

---

## 六、渐进演进路径（若需平滑落地而非一次性重写）

1. **Step 1（半天，零架构变更，先吃 95% 流量红利）**：
   - 在现有链路落地 **边缘 Hash 比对**（`get_rival_hash` / `get_user_map` 带 `previousHash`，无变化仅返 `{ unchanged: true }`）+ 请求体压缩；
   - `waitForTerminal()` 从 **500ms 轮询 Mongo** 改为监听 BullMQ `QueueEvents`（立砍 ~110 万次/天 DB 读）。
2. **Step 2（Server 5 上线 NATS Core + 独立 `sdgb.proto` 契约）**：
   - 在 Server 5 部署 `nats-server`（TLS + ACL）；
   - 新建 Go `sdgb-worker` 仓库（先跑通 5 个机台协议调用 + 令牌桶 + 熔断重拨 + NATS `pull/report` 与 `interactive` 订阅）。
3. **Step 3（灰度和切流）**：
   - 先切 `probe` 通道到 **Redis 双优先级 `ZSET` + NATS + Go Worker**（立砍 98.9% 旧链路流量）；
   - 再切 `interactive`（`scan_qr` / `add_rival` / `get_music_score`）到 NATS + PG 极轻会话表，下线旧 `sdgb_jobs` 与复杂 Control Plane Registry。
