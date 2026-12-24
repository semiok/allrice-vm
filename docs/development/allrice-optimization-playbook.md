# AllRice 工程方案选型与性能优化经验手册

> **铁律归铁律，经验归经验。**
> 强门禁与红线统一在 [AGENTS.md](../../AGENTS.md)（按 `R1–R9`、`C1–C5`、`D1–D4`［含 `D4.1–D4.8`］、`S1–S3` 与 `L0–L3`/`T1–T4`/`P1–P5` 编号维护）；本文只沉淀**为什么这么选型、正反代码怎么写、踩过哪些真实大坑、实测数据是多少**。遇到硬规矩只放编号链接，不重复原文防漂移。
>
> **时间跨度**：承接 PR `#274`（`bench-42-speed` 速度基线），覆盖 **4.2「对齐 DSH 原生速度」Wave 3/4（PR `#305`–`#359`）**、**PG 全仓并发治理与 `0279` 迁移（`#357`–`#373`）**、**体验/身份边界/BrandMedia 收口（`#349`–`#375`）** 以及 **新账号冷启动 Wave 1（`#366`、`#376`–`#380`）与 Wave 2（PR7 `#382` / `5d9f189d4`、PR6 `#383` / `01ed3e6b4`，均已合入 `main`）**，以及 **PR-8–PR-16（`#406–#468`）的并发、上下文、前端与运维收口**，以及 **5.0 / DSH 0.3.0-rc.4 工作台收口、MET-316 架构提纯与发布链路优化（`#496–#508`）**。
>
> **商业化背景**：商业化初期以少数互信企业为主，体验与响应速度直接决定成败；同时绝不能为了图快破坏会引发串户、炸库、死锁或连接池雪崩的底层红线。
>
> **状态标签**：`已验证` = 已合入且有实测/复核原件；`已合入待实测` = 已合入 `main` 并过 CI 与独立复核，共享 Dev 实测数据待下一轮部署后回填（绝不编造或提前预填毫秒数）；`待验证` = 已有排障路线，触发条件出现时再执行。

---

## 〇、新场景选型速查表（按症状反查）

| 遇到的场景 / 问题                                  | 第一步先查什么                                                  | 推荐写法与落点                                                                                                       | 绝对别做什么                                               |
| -------------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------- |
| 某条链路慢，不确定卡点                             | 加零行为变化的分段打点，**服务端 + 客户端都要**，合计误差 ≤ 1 s | 见 §四 经验 1（`[person-vm.startup]` / `[d-entry.client-timing]` / `Server-Timing`）                                 | 凭直觉砍；只测服务端推算客户端                             |
| 列表 / 面板 / 首屏冷读慢                           | 数清一次打开的 SQL 次数、PG 池队列与并发 RPC 数                 | `ANY($1)` 批量合并 + 复用短读会话 + 隔离缓存 + `O(1)` 实库断言（§二、§三）                                           | `for` 循环查库；全表捞进内存过滤                           |
| 大文件 / 多配置 / 安装包进沙箱                     | 分清“≤ 几十个受控文件”还是“GiB 级只读共享镜像”                  | 小批文件走先验父目录 → 单包注入 → `O_NOFOLLOW fstat` → `rename`；GiB 只读缓存先做无损实测，再按 §一 准入评估收据     | 先拷入再验路径（TOCTOU）；直接删哈希                       |
| 需要等 10–60 s 才就绪                              | 看上游是否有真实完成事件；确认连接池承压                        | HTTP 用零事务内存长轮询 + 等完重鉴权；进程内用 `settle` 竞态 + 晚于平均唤醒窗的兜底心跳 + `per-wait AbortController` | 固定 `200 ms` 轮询触发锁风暴；持 PG 事务等待               |
| 并发写入偶发 `23505` HTTP 500                      | 查表上是否同时有主键/部分唯一索引/次级 `UNIQUE`                 | **无目标 `ON CONFLICT DO NOTHING`** + 同事务 `SELECT` 回读核验归属与状态（§三.1）                                    | 在多约束表写带目标的 `ON CONFLICT (col)`                   |
| 并发操作出现 `40P01` 死锁                          | 画出涉及表的所有入口加锁顺序                                    | 对齐 §三.2 四域规范锁序；多行用 `unnest(...) WITH ORDINALITY ... ORDER BY` 一次加锁                                  | `for` 循环逐行 `FOR UPDATE`；靠进程内自动重试掩盖          |
| 事务内需要调 Guest RPC / 读磁盘                    | 检查是否持 `FOR UPDATE` 或借第二条连接                          | 两段提交：事务外带短 `AbortSignal` 完成 I/O/RPC，事务内只比版本号/`generation` 落盘（§三.3）                         | 持 PG 锁/事务等远端 RPC 或嵌套借连接                       |
| 偶发慢 SQL 撞 `1500 ms` 超时                       | 批量造数后先 `ANALYZE`；再开 `auto_explain` 看计划              | 区分 `jit=on` vs `join_collapse_limit` 计划退化；部分索引防止劫持无序 `ANY` 读（§三.5）                              | 调大 `statement_timeout` 掩盖                              |
| 新建行业包 / 工具插件接入                          | 对照 DSH 公开接缝 + 核对 6 步清单                               | 见 §五《新插件 / 新能力接入 6 步避坑清单》                                                                           | 直接改已发布历史 `OutputSchema`；漏升 `toolPromptProof`    |
| 流式工具参数引发堆上涨、事件循环卡顿或 Schema 拒收 | 查完整工具目录、增量边界、事件循环让出与 PG 通知量              | 同一响应/item 连续增量有界合批，语义通知去放大（§七.1）                                                              | 跨响应合并、截断 UTF-8、逐帧触发授权事务                   |
| 团队回递缺工具结果、个人记忆或模型在重复失败       | 核对真实来源、当前权限、出站提示与配对历史                      | 用同授权完成步骤的连续预算止损（§七.2）                                                                              | 从历史推断执行权、单步裁剪或按调用次数强停                 |
| 首发、取消或交付丢回执，VM/permit 卡在排水         | 按原操作号查原生收件、终态、挂载及租约                          | 区分在途、确认失活、结果未知（§七.3）                                                                                | 盲目重派、手改 VM 状态视为恢复                             |
| 新能力启用后干扰其他会话或模块                     | 核对公开接缝及无关能力的四项差分                                | 独立目录/注册/测试及组合回归（§七.4）                                                                                | 把业务塞进共享入口或改名挪到公共 helper                    |
| 新建/切页抖动、目录重复拉取、子会话终态滞后        | 对照原生 Composer、侧栏 frame、请求计数与授权投影               | 原生输入框稳态、目录 SWR、原生终态推送（§七.5、§八.7）                                                               | 静态浏览预建空会话、按全局选中变化触发拉取、用轮询代替推送 |
| M1 并发起压或 CI 部分复跑缺产物                    | 查 Swap 增量、全机负载及最初 run/attempt                        | 按实压控制预算，明确外部故障才整次诊断（§七.6）                                                                      | 停共享 Dev 腾资源、部分复跑或编辑 PR 洗绿                  |
| 侧栏固定导航随加载闪隐                             | 区分导航展示与执行授权                                          | 固定显示、授权后打开（§八.1）                                                                                        | 将加载完成当作展示资格                                     |
| 流式转发重复查库或迟到帧串流                       | 核对流代际、来源证明及最终发送点                                | 受信内部转发及 Web 最终核权（§八.2）                                                                                 | 普遍跳过发布核权、同 ID 抢开                               |
| 历史重演成本高                                     | 核对快照可变性、恢复需求及逐任务见证                            | 共享不可变证据（§八.3）                                                                                              | 跨授权复用披露结论                                         |
| VM 长期无法空闲                                    | 检查冷会话待办来源                                              | 精确通知分类和有界探针（§八.4）                                                                                      | 忽略所有 notice                                            |
| 安装或部署等待过长                                 | 区分测试输入、收据与停机阶段                                    | 收据复用及分段计时（§八.5）                                                                                          | 缺证据直接跳过测试                                         |
| Guest 缺模块或重启加载旧模块                       | 检查交付清单及保留盘重启                                        | 按实际入口交付并跑闭包用例（§八.6）                                                                                  | 依赖宿主隐式模块解析                                       |
| 原生空会话提前出现在历史                           | 核对创建意图、原生受理证据和侧栏条件                            | 真实 Composer 与首发后发布（§八.7）                                                                                  | 把创建回执当成首发受理                                     |
| 换号串草稿或撤权误清草稿                           | 核对原登录 ID 和被撤销的访问                                    | 登录桶隔离与活跃视图退场（§八.8）                                                                                    | 同登录资源撤权时清用户草稿                                 |
| 清盘后首发结果不明                                 | 按原请求 ID 查回执及清盘审计                                    | 人工确认后退休本地意图（§八.9）                                                                                      | 把未知当作未受理并重放                                     |

---

## 一、商业化双层约束：哪些死守、哪些有条件可权衡？

| 层次                       | 涵盖边界                                                                                                                                                                                                                                       | 准则                                                                                                        |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| **第一层：零妥协铁律**     | 完整锚定 [AGENTS.md](../../AGENTS.md) **`R1–R9`、`C1–C5`、`D1–D4`（含 `D4.1–D4.8`）、`S1–S3`** 全集（含人/租户隔离、鉴权、PG 锁序与事务内零 I/O、不删用户数据、UI 先设计稿、禁正则猜意图、未开放能力隐藏与不假成功、**已发布模块契约不可变**） | **任何场景下不让步**；高并发或跨登录下迟早暴露故障。规则全文见 [AGENTS.md](../../AGENTS.md)。               |
| **第二层：可权衡冗余校验** | **仅限**：同一受控宿主链路上、对**同一不可变静态/密文对象的内容完整性重算**（例如启动期对刚才后台刚核验落盘的文件再算一次哈希）                                                                                                                | **必须同时通过下方四重硬门槛**，才可用严密防伪收据 + Fail-Closed 回退换取提速；其余路径**一律禁入第二层**。 |

**第二层四重硬门槛（缺一不可）**：

1. **先实证、后权衡**：必须先跑不降级校验的无损实验并证实仍超目标阈值（如 PR5 `#379` 把 `verifyFile` 读缓冲从 `256 KiB` 提至 `2 MiB` 后，共享 Dev 实测 `cacheVerify` 仍为 `5,864 ms > 2 s`），禁止凭直觉跳过校验。
2. **仅限用户本人明确批准**：必须在代码注释与 PR 正文记录用户本人的批准时间与原话/工单依据（泛化授权与规划自审不代替批准）。
3. **绝对禁入第二层的黑名单（永不可用收据/TTL 替代）**：
   - 多租户/人/工作区隔离、登录态与实时撤权校验（如 PR4 `#376` 长轮询唤醒后必重鉴权、PR7 `#382` 禁跳过 `attestEntries()`、Web 终发包前发布闸核验）；
   - 跨状态跃迁边界校验（如 PR1 `#378` 保留写入 PR2 `#377` 57 个文件后、启动 Guest 前的第 3 道 `attest`）。
4. **Fail-Closed 自动回退 + 残余风险透明 + 反例实测**：
   - 收据必须涵盖目录树全集合与全部可观察系统变更（含 `O_NOFOLLOW` 同 fd `fstat({ bigint: true })` 的 `dev/ino/size/mtimeNs/ctimeNs/uid/mode/nlink===1n` 与当前封印摘要）；
   - **任何一丁点不符绝不报错也不放过，自动回退完整全量校验**并产生可观测计数（`cacheReceipt`：`hit` / `fallback-full`）；
   - 必须如实写明残余风险（如静默硬件位腐或绕过文件系统改底层密文块检不出），并用真实文件系统/实库覆盖 7 类以上反例测试（`utimes` 回拨、同大小改内容、`rename` 调包、硬链接、符号链接、多/少文件、截断恢复）。

---

## 二、对齐 DSH 原生速度核心经验（#274, #305–#359）

### 1. 方法：裸 DSH 逐跳对账 + `bench-42-speed` 防退化 `已验证`

- 用 `scripts/bench-42-speed` 把同一动作（发消息、切员工、开面板）在 AllRice 与裸 DSH 上各跑一遍，逐跳归因多余的**逻辑读次数、PG 会话数、Guest 回合读、首写重试、排队与关机开销**（#314, #324），从归因表最大项入手。4.2.5 新功能上线前同样做一遍对照。
- **锚点区分**：[`scripts/bench-42-speed/trace-probe.mjs`](../../scripts/bench-42-speed/trace-probe.mjs) 负责检验测速探针是否还对得上编译后源码形态（源码变了就报 `BENCH_TRACE_ANCHOR_CHANGED`），**不是**性能回归门禁；真正守住速度不退化靠 `bench-42-speed` 前后实测对比（`A6 workbench` 等）。

### 2. 读放大消除 + 分页下沉 + `0/1/8/50` O(1) SQL 断言 `已验证`

- 合并高频批量读：交付物授权、职业技能/工作流/插件面板、材料目录、私有文件流鉴权、定时目录、D-entry 发现与账号目录、Hub 与 MCP 读取、子代理/Team 冷读 SQL 均改为 `ANY($1)` / `WHERE IN` 批量化（#305, #316, #335–#339, #344, #347, #352, #357）；记忆与目录列表在 PG 内分页（#351）。
- 新接口开发完写实库 SQL 计数断言：**分别在 `0 / 1 / 8 / 50` 条数据规模下断言 SQL 语句数保持常数级 `O(1)`**（对应 `AGENTS.md` `D1`），彻底封死隐形 N+1。

### 3. 文件/资源传输防“gzip 分块打库放大”与 Web `max=5` 连接池撤回 `已验证`

- **防分块打库放大（#338, #356）**：Next.js 默认 `compress: true` 曾把 `600 KB` 文件 / `260 KB` bundle 切成 `16–64 KiB` 流块，导致 Web 发布闸按块反复开库检查（**单次预览轰出 `10–38` 次 PG 事务**）。**写法**：出口采用有界单块交接（常规 `34 MiB`、保留 `52 MiB` 附件合同）并显式下发 **`Cache-Control: private, no-store, no-transform`**，把预览/下载压回恒定 **1 次 Web PG 发布事务**；私有文件流鉴权合并到单次（#338）。
- **Web 极小连接池撤回（#354）**：Web PG 池仅 `max = 5`（Worker 为 `10`）。接口全链路透传 `request.signal` 到 `withQueuedDatabaseRead` 与退避重试，浏览器快切/断连在排队检出连接阶段即取消（修补 `postgres@3.4.9` 冷启关闭补丁 [`patches/postgres@3.4.9.patch`](../../patches/postgres@3.4.9.patch)，活请求恢复耗时压至 `4.64 ms`）；高频路径严禁私自 `createDedicatedDatabase()` 绕池直连（`PG-E02` 债务教训）。

### 4. 直通热路径、共享 Mux 单流隔离与事件释放 `已验证`

- **减少多余等锁与跳转**：复用精确 VM/Host 路由（#323），一个受控模型流只由一个 live admission owner 驱动（#326），预热 Native Inbox offer（#329），提前释放 Host 行锁与 PG 锁再等原生 ACK / Guest 回合（#313, #325, #344），摘除空闲 Worker 无用写锁（#340），`finally` 释放取消监听（#306）。
- **释放控锁铁序（#359，750 ms 导航租约 → 3.94 ms）**：**先在本地同步置位 `released = true` 彻底断绝后续写入，再向对端发释放帧**，同时保留原 `750 ms` 作为丢帧超时兜底。
- **共享 Mux 单流错隔与合批（#356）**：单条子流遇撤权/冻结**绝不能关整条共享 WebSocket**，只发 `{ type: 'cancel', streamId }` + 有界 `deniedStreams` 拦截尾随帧 + 仅返 1 帧 error；终端下行批合并 `sendBatch`（`32 帧 / 64 KiB`）降写 `5×`，空闲期做到 `0 SQL`（终端批量读见 #343）。

### 5. 作用域隔离缓存与防乱序覆写（可抄 TS 骨架）`已验证`

面板/设置/目录的只读缓存（#352、PR7 `#382`）按登录会话、资源归属与实例隔离。切号、切员工或权限失效时清受影响缓存、派生列表及在途结果。收到 `401/403/404` 时先核对请求的作用域和代次，再按影响范围清理，范围不明才清所属整域（`AGENTS.md` `D3`）。下例只演示在途合流，作用域的组成字段须编码后拼接，`signal` 由本次共享读取持有。

```ts
// 隔离缓存 + in-flight 合流 + 防乱序覆写骨架（禁用于写接口或跨租户复用）
type ScopeKey =
  `loginSessionId=${string}:orgId=${string}:workspaceId=${string}:hostRoot=${string}:instanceId=${string}`;
const inflight = new Map<string, Promise<unknown>>();
let currentScope: ScopeKey | null = null;
let scopeEpoch = 0;

export function switchScopeOrInvalidate(nextScope: ScopeKey | null) {
  currentScope = nextScope;
  scopeEpoch += 1; // 所有在途旧响应看到 epoch 不符一律丢弃
  inflight.clear();
}

export async function readScopedCached<T>(
  scope: ScopeKey,
  requestKey: string, // 必须包含 serialized sorted params / requestBody
  signal: AbortSignal,
  loader: (signal: AbortSignal) => Promise<Response>,
): Promise<T> {
  const fullKey = `${scope}|${requestKey}`;
  const capturedEpoch = scopeEpoch;
  function assertCurrentScope() {
    signal.throwIfAborted();
    if (!(capturedEpoch === scopeEpoch && currentScope === scope)) {
      throw new Error('SCOPE_STALE');
    }
  }

  assertCurrentScope();
  let pending = inflight.get(fullKey) as Promise<T> | undefined;
  if (!pending) {
    pending = (async () => {
      const res = await loader(signal);
      assertCurrentScope();
      if (res.status === 401 || res.status === 403 || res.status === 404) {
        switchScopeOrInvalidate(null); // 此骨架只能定位当前域，清当前域
        throw new Error(`HTTP_${res.status}`);
      }
      if (!res.ok) throw new Error(`HTTP_${res.status}`); // 错包绝不缓存
      const data = (await res.json()) as T;
      assertCurrentScope();
      return data;
    })().finally(() => {
      if (inflight.get(fullKey) === pending) inflight.delete(fullKey);
    });
    inflight.set(fullKey, pending);
  }
  return pending;
}
```

---

## 三、PostgreSQL 高并发工程正反范式（#357–#373，迁移 `0279`）

### 1. 多唯一约束热表：无目标 `ON CONFLICT DO NOTHING` + 同事务回读核验 `已验证`

- **机理**（对应 `AGENTS.md` `D4.5`）：表上除目标列外若还有次级 `UNIQUE` / 部分唯一索引，PostgreSQL 对非 arbiter 索引走 `UNIQUE_CHECK_YES` 会直接炸 `23505`（已修 5 处 4.2 多唯一约束热路径：`#361` 1 处 + `#362` 4 处多唯一约束热路径［另顺改 1 处 `allrice_employee_instance_revisions` 插入，共 5 条 SQL，涉及 `d-entry.ts` / `d-entry-employee-session.ts` / `execution-record.ts`］，外加 `#367` 6 处 P2）。
- **正反写法**：

```sql
-- ❌ 反例：碰上表上第二个 UNIQUE 约束直接抛 23505
INSERT INTO allrice_employee_instances (id, organization_id, employee_id, ...)
VALUES ($1, $2, $3, ...) ON CONFLICT (id) DO NOTHING;

-- ✅ 正例：同事务内无目标退让 + 回读核验归属与语义一致性
INSERT INTO allrice_employee_instances (id, organization_id, employee_id, ...)
VALUES ($1, $2, $3, ...) ON CONFLICT DO NOTHING;
-- 若未插入，同事务内立即 SELECT 并校验 organization_id / owner / 状态完全匹配，否则 fail-closed 抛冲突错
```

### 2. AllRice 四大核心域规范锁序速查表 `已验证`

| 业务域                     | 标准单向加锁顺序（禁止反转）                                                                                                               | 典型反例 / 已修坑                                                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| **任务队列（D-entry）**    | `VM -> Host -> Quotas -> Queue`（#363）                                                                                                    | 先锁 `allrice_d_entry_task_queue` 再改 `quotas` 必与 `editQueued` 互咬 `40P01`                                                                    |
| **员工与部署管理**         | `employee-deployments 咨询锁 -> employees -> assignments`（#364）                                                                          | 漏取咨询锁或先改 `assignments` 再改 `employees`（含漏清 `is_default=false`）炸 `23505`/`40P01`                                                    |
| **配额与 BrandMedia 导出** | `quota mutex (seed 42) -> scope/thread -> request (seed 0) -> binding -> sources (FOR SHARE NOWAIT) -> article -> storage objects`（#374） | 原误把 `storage_objects` 放 `article` 前导致反向死锁（见 [storage-quota-lock-order.md](../architecture/allrice-2.0/storage-quota-lock-order.md)） |
| **云浏览器授权准备**       | `targets / memberships FOR SHARE -> cloudGrantPrepareLockKey`（#364）                                                                      | 在高并发建桥/授信窗口先持粗锁再查成员关系导致阻塞反转                                                                                             |

- **多行有序加锁模板**（对应 `D4.1`、`D4.7`）：禁止 `for` 循环逐条 `SELECT ... FOR UPDATE`，用 `unnest(...) WITH ORDINALITY ... ORDER BY` 单条按序加锁；调用方依赖顺序的 `WHERE id = ANY($1)` 查询**必须显式写 `ORDER BY`**。
- **别拿重试当修复**（对应 `D4.3`）：`transaction-retries.ts` 中的进程内重试仅作观察手段，根治必须靠统一单向锁序。

### 3. 事务内“绝对三零”与两段提交 `已验证`

Worker PG 池仅 10 连接且带 `lock_timeout = '500ms'`。持 `FOR UPDATE` 事务内**严禁**（对应 `AGENTS.md` `D3`）：① 调 Guest RPC（真实踩坑：`workspace-enroll`、`goal-clear`、`assertPreset`/`sessions.inspect`、`schedule/catalog`、`read-ant-collab-preference`、`delivery-read/live`、`dispatch`，#358/#370/#373）；② 磁盘 I/O；③ 借用第二条 PG 连接。

- **正例（两段提交 / `seqlock`）**：事务外加带 `finally` 的局部 `AbortSignal` 完成 RPC/I/O → 入事务后纯 SQL 比对版本号/`generation` 并原子落盘，失配即 fail-closed 退回；仅在持外层咨询锁又确需与前台抢同一行时按需用 `FOR SHARE NOWAIT`（对应 `D4.2`）。

### 4. 确定性并发验证：写闸交错测试模板 `已验证`

修并发 bug 必附**确定性写闸集成测试**（对应 `AGENTS.md` `D4`）：在两个事务关键点用 barrier（`runAtWriteGate`）固定交替顺序，并用 `pg_blocking_pids` 验证无死锁/真拦截（撤掉测试闸门应稳定复现原故障）；单测加假锁或 `Promise.all` 盲跑不算并发证明。

### 5. 错误码映射例外与部分索引陷阱 `已验证`

- **Web 错误码映射与客户端防误踢例外（#367）**：
  - 路由层统一把 `40P01`/`55P03`/`40001`/`23505` 转结构化重试响应（具体 `409` vs `503` 口径待后续单开小卡对齐 [AGENTS.md](../../AGENTS.md) `D4.8` 与 [`apps/web/lib/execution/responses.ts`](../../apps/web/lib/execution/responses.ts)），且 **`401/403/404` 权限/业务异常判定优先级必须排在 PG SQLSTATE 之前**，防 `.cause` 包装的越权错被转成“503 请重试”。
  - **关键契约例外**：若前端已经把 HTTP `409` 绑定为“身份变更永久退权”（例如 [`apps/web/app/api/v1/me/native-task-queue/route.ts`](../../apps/web/app/api/v1/me/native-task-queue/route.ts) 第 179–193 行前端 `useNativeTaskQueue` 见 `409` 会当成 `identity_changed` 踢出），**并发冲突四类必须全部映为 `503 + Retry-After: 1`，严禁返回 `409`**！
- **部分索引踩坑（#367, #372）**：
  - 加条件部分索引后，`WHERE id = ANY(...)` 无序查询可能被特定部分索引（如 `delegation_run`）劫持改变物理返回顺序导致错乱——凡按顺序消费的查询必须加 `ORDER BY`；稀疏 JSONB GIN 索引必加 `IS NOT NULL`（对应 `D4.7`）。
  - **慢 SQL 诊断**：`readDEntryDelegationRoots`（`mode='status'` 涉及 11 张表，正常 n=50 11 条 SQL 合计 `82–137 ms`，CI 约 9% 偶发撞 `1500 ms` 护栏）已通过 `#372` 在造数后 `ANALYZE` 12 张表稳住（绝不放宽 `1500 ms`）；`auto_explain` 查 `jit=on` vs `join_collapse_limit=8` + `MATERIALIZED` CTE 目前标为 **`待验证`**（若再次复现超慢再按实证执行）。

---

## 四、全链路冷启动与长链路优化方法论（#366, #376–#380, #382–#383）

**Wave 1 共享 Dev 实测对比（`absDeltaMs <= 4 ms`；注意 PR0 `Hit n=1 / Miss n=2` 仅作方向参考，Wave 1 `Hit n=10 / Miss n=2`；Wave 2 `#382`/`#383` 已合入 `main`，共享 Dev ≥ 10 轮实测待下一轮部署后回填）**：

| 阶段指标                          |      PR0 基线（`4c0be7e8`） |               Wave 1 实测（`61b8b4a9`） | 变化与核心来源                                                         |
| --------------------------------- | --------------------------: | --------------------------------------: | ---------------------------------------------------------------------- |
| **Pool Hit — Worker**             |             `47.62 s` (n=1) |   P50 **`28.35 s`** (n=10, 27.2–29.4 s) | **-19.27 s (-40.5%)**：PR1 (~18.5 s) + PR2 + PR3                       |
| **Pool Hit — 端到端登录到可编辑** |             `56.44 s` (n=1) | P50 **`38.01 s`**, Max `39.43 s` (n=10) | **-18.44 s (-32.7%)**；客户端瓶颈转移到 `postNavToEditable` (`6.47 s`) |
| **Pool Miss — Worker / 端到端**   | `86.13 s` / `97.29 s` (n=2) |     **`68.86 s`** / **`77.96 s`** (n=2) | `-17.28 s` / `-19.33 s`                                                |
| **后台单块盘补充耗时**            |                 `204–222 s` |                           **`53–59 s`** | 提速 **~3.8×**（主要来自 16 MiB 批 `sync` + 并发优化）                 |

### 经验 1：先全链路毫秒对账，再靠实验证伪直觉 `已验证`

1. **端到端必须打通服务端+客户端两头，否则复核也会猜错**：PR0（`#366`）只打服务端点时客户端 `8.8–11.7 s` 是黑盒，当时估算“就绪后到可输入 ~3–4 s，其中 `create` 占 ~3 s”；PR4（`#376`）`[d-entry.client-timing]` 上线后实测 **`create` 仅 `562 ms`，真正最大的端到端剩余瓶颈是导航进入工作台后的 `postNavToEditable`（均值 `6,470 ms` / P50 `6,786 ms`）**。**复核擅长抓安全顺序和锁洞（PR2 的 P0 即复核抓到），但性能耗时必须靠全链路实测。**
2. **用低成本无损实验证伪假设**：怀疑读缓冲太小拖慢 `cacheVerify`（`5.84 s`），PR5（`#379`）把 `verifyFile` 从 `256 KiB` 调到 `2 MiB`（暖页缓存 2.62 GiB SHA-256 只花 `1.36 s`，约 1.9 GiB/s），但 Dev 冷态 `cacheVerify` 仍达 **`5,864 ms`**——立刻实证瓶颈是 **冷读加密盘镜像 I/O 与硬件加解密本身**（既不在读缓冲，也不在 SHA-256 哈希速度），换哈希算法无益，想再快只能安全少读（PR6 `#383` / `01ed3e6b4` 已合入 `main`）。
3. **落盘门槛**：以后做基线至少采 `3–5` 样本；凡优化超 3 秒链路，首张 PR 只做零行为改动的分段打点（和墙钟误差 `<= 1 s`）。

### 经验 2：冷启动“五刀实操选型”

1. **第一刀：同租约去重（PR1 `#378`，`已验证`）**
   - 同边界多次挂载/`imageinfo`/冗余 `ping` 合并（`checkCount` 3→2，保留 3 道 `attest` 不减）；单次合并探针失败必回退旧两步保持错误码一致；跳过复检凭证使用范围限定的 **`WeakMap`**（如 `PersonVmWorkDiskCustody` 或事务 `tx` 为 key，配 `finally` delete + abort），**禁传裸 `boolean`**。
2. **第二刀：小文件先验后单包投放（PR2 `#377`，`已验证`）**
   - 57 个文件从逐个复制收敛为“2 次 exec + 1 次 `msb cp`”（`stage` 1.66 s → 0.72 s）。**安全顺序不可颠倒**：必须先校验目标父目录链并建 `0700` 暂存目录再拷包，解压时以 `O_NOFOLLOW | O_NONBLOCK` 同一 fd 做 `fstat` 核对属主、`nlink`（注意 Node `fstat` 与 `bigint: true` 一致性：`0n / 1n` vs `0 / 1`）及全内容哈希，最后原子 `rename`。
3. **第三刀：热冷资源隔离与防后台抢占（PR5 `#379` + 池扩容，`已验证`）**
   - `targetReadyDisks=3` 实现连续 3 并发 9/9 命中；新账号首次入口成功后后台冷却 `20 s` 防抢占，但 **`ready === 0` 立即免冷却**、**累计推迟硬封顶 `60 s`**（注意：重叠长前台结束不能重置窗口起点，此 bug 系自审时间线发现）、冷却**不挡前台 `claim()` / `canPrepare()`**、`pause()` 传 `{ skipCooldown: true }`；大磁盘播种改 `16 MiB` 批采样+`sync` 并补尾块冲洗。
4. **第四刀：零事务长轮询与事件竞态替代高频短轮询（PR3 `#380`、PR4 `#376`，`已验证`）**
   - **PR4 HTTP 长轮询关键机理**：Next.js SSR `800 ms` 超时**只中止 Next.js 端观察等待，刻意保持对上游 Worker 的独立 `15 s` 请求不断开**以接管冷启（单次加载 Worker 端至多挂 1 个内存 8 s 等待、**0 PG 连接占用**）；轮询由 16–27 次降至 5–9 次，唤醒返回前强制重鉴权。
   - **PR3 事件唤醒教训**：主路径等 `reattaching/opening` settle 事件 + `per-wait AbortController` 清理防泄漏（`LEASE_CONFLICT=0`，`guestAuth` 4.36→3.66 s）；但记住**兜底心跳不是免费的**——`[1_000, 2_000]` 在 3 s 时正撞上平均 3.66 s 的 `guestAuth`，导致 11/12 轮多走一次 `acquire=4`。兜底轮询要么自身不抢锁，要么足够晚（PR7 `#382` / `5d9f189d4` 已合入 `main`，将心跳调为 `[2_000, 3_000]`，待下一轮 Dev 部署实测回填）。
5. **第五刀：Wave 2 降校验收据 + 静态/首屏缓存与子埋点（PR6 `#383` / `01ed3e6b4`、PR7 `#382` / `5d9f189d4`，`已合入待实测`，详见附录 A）**。

---

## 五、新插件 / 新能力接入 6 步避坑清单（#346, #357–#375）

未来开发 **`4.2.5 材料科研`** 或任何带新工具、新面板、新交付物的垂直模块，按这 6 步核对即可避开 4.2 踩过的全部大坑：

1. **先对 DSH 公开接缝 + 复核 UI**：页面弹窗、卡片、字号与 `390px` 亮暗双模 100% 复用 DSH 公开原语和语义 token（`#368`, `dsh-ui-style-gate`；对应 `AGENTS.md` `R2`、`R4`）；瞬态取消收敛（UX-1）必须在边界精确匹配特定错误码后静默撤回乐观状态与附件，**绝不吞掉通用 abort 或 `uncertain`**。
2. **已发布模块契约 Zod Schema 不可变（#374）`已验证`**：凡进到不可变版本构建计算 `sha256` 摘要的公共 Output/Storage Schema，**只读/存量结构体冻结不动**；表单或写接口要加更严校验，一律另拆独立 `*InputSchema`（如 `FooLinksSchema` vs `FooLinksInputSchema`），否则改一个 `.pipe()` 直接击穿历史模块校验。
3. **三层特性开关同源对齐（#365）`已验证`**：环境禁用某能力时，**前端/Prompt 工具广告层、后台执行授权层、停机清理层**必须共享同一谓词（如 `vocationalToolFeatureEnabled`），绝不允许“执行端禁了、但 Agent 面板还在亮工具”。参数前导错误坚持返回脱敏可自纠提示（#346，对应 `AGENTS.md` `S3`）。
4. **改 Guest 工具/提示词/协议必升 Proof + 跨回合稳住工具集（#360, #368）`已验证`**：
   - 修改 Guest 工具列表、权限裁剪或默认提示词，**必须递增 `accountEmployeeToolPromptProof`**（如 `v15→v16→v17`），否则存量常驻/保留的 Guest 不会重拉工具集；
   - 同角色会话工具表保持稳定防界面刷「移除/新增 N 个工具」及打碎 Prompt Cache（UX-2，对应 `AGENTS.md` `S2`）。
5. **历史归属 vs 活体登录分离 + 委托不越界（#370, #373, #375）`已验证`**：
   - 跨账号/重登换态时，“历史会话归属”与“当前活跃登录鉴权”分开校验（#370：`L1→L2` 切勿拿历史 `receipt.loginSessionId` 当活体登录校验，更别在当前登录过期时误把有效团队历史标记排除）；
   - `teamReturnToLead` 等委托回递回合，绝不能用普通非投影刷新误杀既有默认职业技能授权（#375 `D_ENTRY_ACCOUNT_GUEST_REVOKED`）；
   - 异步迟到终帧（如 `session-title` 在主回合 `succeeded` 后几百毫秒交付）须凭 `runId/executionId/callId/leaseEpoch` 精准放行终态交付且阻断 500/429 重试（#373）。
6. **交付下载链接与闭环验收（#369, #374）**：所有给用户点击的文件/成果下载 URL，严禁依赖不可靠相对路径或请求头 `Host`——基于受控环境变量 `ALLRICE_PUBLIC_URL` 仅对非代码块 Markdown AST 节点升级同源 URL，并对文件名 `(`/`)` 百分号编码，且配置 `no-transform` 防分块放大；E2E 沿着登录 → 操作 → 落库 → 交付面板真实点击预览走通全闭环。

---

## 六、测试、资源双轨与上线避坑

1. **对抗式自审用攻击时间线写（PR3、PR5 `已验证`）**：把边界条件写成“t=0 发生 X，t=20 s 并发发生 Y，t=35 s 结束 Z”的具体时间线，才能抓出跨窗重置等深层 P1。
2. **跨登录态公网 E2E + `continue-on-error`（#375 `已验证`）**：PR `#375` 回归时 CI 23/23 全绿，是公网 Scenario 03 换新登录态跑跨回合回传才抓住的；公网 E2E 每场景隔离跑完全程一次收齐所有故障（见 [AGENTS.md](../../AGENTS.md)）。
3. **测试清理脚本要走产品接口（Wave 1 实证）**：Wave 1 12 轮基准唯一出现的 2 次 `LEASE_CONFLICT` 与 1 次 `55P03` 均源自清理函数直接进 PG `for update` + `msb stop` 停合成 VM；清理走产品标准接口可避免污染线上审计信号。
4. **物理/CI 资源上限双轨解耦（#331, #353）`已验证`**：
   - 源码预算涨大时，CI 采集上限可放至 `128 MB`，但**零 Swap 沙箱容器解析上限必须锁在 `64 MB`**（复核实测 128 MB `JSON.parse(gunzipSync)` 峰值可达 `698–860 MiB` 击穿 `512/768 MiB` 容器，#353）；
   - 前台真人启动仅在 `critical` 内存压力拦截、`warning` 放行，防被后台保守门槛误伤（#331）。
5. **M5 多并发脏树假失败识别**：`8-worker` 全量门禁在 `build-web-entry.mjs` 偶发脏树竞争，须按“同头 `--maxWorkers=1` 单并发复跑”核清 0 回归后放行，其余遵循 [AGENTS.md](../../AGENTS.md) `attempt 1` 红线。
6. **默认版本 / 环境契约开关同步核验**：改动默认模型/版本常量、默认员工工作区契约或任何 `process.env.*` 开关时，必须同步核验 [`scripts/identity-http-smoke.mjs`](../../scripts/identity-http-smoke.mjs)（其内硬编码断言默认模型/工作区等引导契约，如 `ALLRICE_DSH_CODEX_MODEL` 默认值）并执行 `pnpm env:check`（对应 [`scripts/generate-env-example.mjs`](../../scripts/generate-env-example.mjs) 与 [`scripts/env-example-policy.yml`](../../scripts/env-example-policy.yml)，变动须走 `pnpm env:generate` 与源码哈希审核，严禁私刷哈希绕过）。
7. **发布切流与版本演进（#367, `4.2-dev-deploy` `已验证`）**：
   - **空闲长连接卡停服**：首次部署 `4c0be7e8` 因用户浏览器空闲标签经 Web 保活长连接报错 `services did not stop`，需先由管理员会话优雅卸载 Web 释放长连接再调 `deploy-dev`（停服收敛至 `40–41 s`）；
   - **迁移只增不改（expand-contract）**：`0279` 上线后 `deploy-dev --status` 即禁止回滚到不知晓 `0279` 的老版本，所有新迁移须向前兼容；
   - **排水后的已处理范围与剩余缺口（[#435](https://github.com/semiok/allrice-vm/pull/435)、[#444](https://github.com/semiok/allrice-vm/pull/444)、[#449](https://github.com/semiok/allrice-vm/pull/449)）**：`account-upgrade-drain.ts` 已区分进程内真实在途与可由原生记录收敛的队列旧状态，支持停接、关闭空闲长连接、PG 重启后核销旧 reader，及已确认失活的 Gateway permit 回收。可证明的非终态任务由原生终态对账，失联但仍缺证的任务、未收口的写入或 VM/出口清理仍阻塞排水，须按 §七.3 核对和补证。禁止批量清行、删用户数据或以等待超时推定失活。

---

## 七、并发稳定性、上下文安全、前端稳态与运维踩坑实录（PR-8–PR-16，#406–#468）

本章以 `main@52c3ffee` 的合入源码与回归用例为依据。浏览器集成、实库夹具与共享 Dev 的实测分别记环境、被测 SHA 和样本数。

### 7.1 流式事件循环与 Tool Schema 兼容

- **全目录 Schema 兼容（[#439](https://github.com/semiok/allrice-vm/pull/439)）**。单个工具的正则前瞻会让 OpenAI/Codex 拒收工具目录。用结构化字段及服务端参数校验表达业务限制。测试同时遍历 MCP 与受管工具定义，防止只修报错工具后换目录再失败。见 [MCP 目录测试](../../apps/worker/src/mcp/allrice-server.test.ts)、[Schema 转换](../../apps/worker/src/tool-broker/tool-json-schema.ts)。
- **Responses 增量沿物理流有界合批（[#441](https://github.com/semiok/allrice-vm/pull/441)）**。每个 tiny delta 都穿过 JS/原生边界会挤占事件循环，堆增长时取消也难及时落实。合批只限同一响应、同一 item/输出索引、同形事件及连续序号。保留首帧/首增量即时发出，遇异项、终态、间断序号或时间/字节预算即 flush。UTF-8 片段须跨读拼完整再解析，背压沿消费者需求，取消及时归还流；密集工作按预算协作让出事件循环。见 [Responses SSE 实现](../../packages/model-gateway/src/openai-responses.ts)、[分片、断边与取消回归](../../packages/model-gateway/src/openai-responses.test.ts)。该 PR 记录的隔离 SSE 对照使用 PiAi 1.1.0，候选 `3e6b6d9736298df718a384e2f122b31dd0162fd6`。在单组 128 KiB × 13 并发流时，进入 PiAi 的增量由 196,625 降至 774，13/13 工具终态正确。共享 Dev 的 Worker RSS 与整条业务链耗时另待实测。
- **PG 通知用作失效提示（[#442](https://github.com/semiok/allrice-vm/pull/442)）**。运行状态频繁刷新若都推动 `LISTEN/NOTIFY` 和逐监听者读锁，会把一次提交放大成一批短读，还会与长事务争锁。仅语义变更触发通知，同通知的并发读在借连接前合流；真正发布仍靠当前授权、提交证明和写入边界。用漏通知、连发通知及持锁确定性交错验证。见 [0275 语义触发器](../../packages/database/migrations/0275_d_entry_account_authority_hints.sql)、[账号授权短读](../../apps/worker/src/person-vm/model-authorization/authority-read.ts)、[A3 发布门卫](../../packages/person-vm/src/admission-host.ts)。

### 7.2 上下文裁剪对称、无进展预算与个人记忆归属

- **来源和修订缺一不可（[#406](https://github.com/semiok/allrice-vm/pull/406)、[#414](https://github.com/semiok/allrice-vm/pull/414)、[#427](https://github.com/semiok/allrice-vm/pull/427)）**。个人记忆的读写按真人输入、原生消息/回合归属、员工和当前登录权限核对。对草稿、委派及旧缺来源历史分别处理；删后以版本、来源和幂等键拒绝迟到写入，覆盖高密度写入与重连，防止复活被删记忆。见 [前端个人来源](../../apps/web/lib/memory/employee-memory-personal-source.ts)、[原生记忆运行接线](../../apps/worker/src/person-vm/production-native-memory.ts)、[记忆来源凭据](../../packages/database/src/memory-native-source.ts)。
- **委派/Team 同源核权（[#450](https://github.com/semiok/allrice-vm/pull/450)、[#454](https://github.com/semiok/allrice-vm/pull/454)、[#458](https://github.com/semiok/allrice-vm/pull/458)、[#461](https://github.com/semiok/allrice-vm/pull/461)）**。出站系统披露、可执行工具、历史调用与配对结果按来源、当前权限和用途分别核实。保留有效权限下的前轮交付和模型记忆帧；执行前拒绝的调用后续可按原生事件序号裁掉，留本轮脱敏修正反馈。团队回递可走原获批的 Office 交付，保留历史不授予个人记忆写权。真实组合回归要同时查出站帧、工具执行和成果交付。见 [工具披露](../../apps/worker/src/native-web/account-capabilities/tool-disclosure.ts)、[记忆上下文](../../apps/worker/src/person-vm/native-model-turn/memory-context.ts)、[团队回递权威回归](../../apps/worker/src/native-web/employee-task-queue.integration.test.ts)。
- **连续 12 个已完成步骤才按无进展止损（[#443](https://github.com/semiok/allrice-vm/pull/443)、[#450](https://github.com/semiok/allrice-vm/pull/450)、[#454](https://github.com/semiok/allrice-vm/pull/454)、[#458](https://github.com/semiok/allrice-vm/pull/458)、[#461](https://github.com/semiok/allrice-vm/pull/461)）**。`SKILL_ALREADY_LOADED` 之类可纠正结果交原生工具结果和重复调用提示。仅同授权下完整收尾的重复失败或裁剪后等价上下文计连续步；新输入、权限变化、中断或未完成批次断开序列。在 `step/end` 沿既有预算取消并保留 inbox，禁按单步裁剪、调用总数或技能名强杀。副作用未知立即阻断新派发，核对原操作。见 [account-tool-failure-budget.ts](../../apps/worker/src/native-web/account-tool-failure-budget.ts)、[技能历史](../../apps/worker/src/native-web/account-capabilities/skill-history.ts)。

### 7.3 权威回执、首写授权与生命周期收敛

- **回执丢失要先核原操作（[#432](https://github.com/semiok/allrice-vm/pull/432)、[#436](https://github.com/semiok/allrice-vm/pull/436)、[#442](https://github.com/semiok/allrice-vm/pull/442)、[#454](https://github.com/semiok/allrice-vm/pull/454)）**。首发跨标签、原生收件或重连超时时复用原 operation/request ID、attempt、owner 代际和对应原生收据。收到原生收件就按已受理推进，证实未接收才在现权下重派；未知结果暂停新派发，保留查询与后续恢复入口。见 [首发草稿协调](../../apps/web/lib/d-entry/account-first-prompt.ts)、[原生收件](../../apps/worker/src/native-web/account-host/inbox.ts)、[执行结果对账](../../packages/database/src/d-entry-task-queue/execution.ts)。
- **首写授权贯穿候选、写出、重试与续期（[#446](https://github.com/semiok/allrice-vm/pull/446)、[#448](https://github.com/semiok/allrice-vm/pull/448)、[#453](https://github.com/semiok/allrice-vm/pull/453)）**。核对同主体、会话、轮次、step、recipient/attempt 和到期边界，分段记录授权、建连/headers、请求体及 dispatch 卡点。同一步重试须有已认证的原生重试事件、证明原写无副作用并重新核权；并发续期合流，写出仍校验精确凭证，旧写效果未明不得重发。见 [模型出站传输](../../packages/model-gateway/src/transport.ts)、[首写检查](../../packages/model-gateway/src/owned-transport.ts)、[原生模型提供方](../../packages/model-gateway/src/dsh-provider.ts)。
- **排水碰到三类状态（[#412](https://github.com/semiok/allrice-vm/pull/412)、[#426](https://github.com/semiok/allrice-vm/pull/426)、[#435](https://github.com/semiok/allrice-vm/pull/435)、[#444](https://github.com/semiok/allrice-vm/pull/444)、[#449](https://github.com/semiok/allrice-vm/pull/449)）**。空闲浏览器连接不占业务在途，停接后关闭连接和 reader，PG 重连后账本凭原 boot/租约核销。已确认失活才回收 Host、Gateway permit 和可对账任务；正执行继续排水，缺原生终态或清理证明标未知并阻断换代。覆盖旧版恢复、已有任务收尾、空闲长连接、PG 重启，以及停止后迟到终态。见 [账号升级排水](../../apps/worker/src/person-vm/host-lifecycle/account-upgrade-drain.ts)、[PG reader 账本](../../packages/database/src/core/account-pg-reader-custody.ts)、[准入回收](../../packages/person-vm/src/admission-store.ts)、[队列升级结算](../../packages/database/src/d-entry-task-queue/upgrade.ts)。
- **硬重启后的 VM 优先用已有恢复路径（[#439](https://github.com/semiok/allrice-vm/pull/439)）**。用[崩溃恢复](../../apps/worker/src/person-vm/host-lifecycle/account-crash-recovery.ts)核实进程、挂载、出口与精确 VM 实例/租约，再由 [store.ts:1050–1135](../../packages/person-vm/src/store.ts#L1050-L1135) 复核在途、锁序、Host 同事务停止和审计。严禁盲改 `phase`/`egress_receipt`/`stopped_at` 三字段冒充恢复，`gateway_ports` 禁清空为 `[]`。精确 detached-crash 分支完成所有核对后才在事务内清收据并以 `clock_timestamp()` 打停机时间；清理失败时实现刻意保留前任 `egress_receipt` 供精确恢复，见 [person-vm.ts:2898–2901](../../packages/person-vm/src/person-vm.ts#L2898-L2901)。

### 7.4 模块物理隔离与反巨石治理

- **共享入口只做公共装配和核权（[#433](https://github.com/semiok/allrice-vm/pull/433)、[#461](https://github.com/semiok/allrice-vm/pull/461)、[#468](https://github.com/semiok/allrice-vm/pull/468)）**。团队开关、回递交付及科研目录的修复表明，挂在公共工具/请求路径上的垂直判断会串到普通会话。以独立目录、注册、测试和公开类型接口接入。首要拆解对象是 [account-employee-tool-guard.ts](../../apps/worker/src/native-web/account-employee-tool-guard.ts)（4,373 行）与 [allrice-native-web-owner.mjs](../../apps/worker/dsh/allrice-native-web-owner.mjs)（5,108 行），行数为本章基线快照。冻结新增垂直分支，公共 helper 同样受约束。
- **以四项差分证明隔离**。关闭或无关时，其他会话额外工具注入、业务 Hook 干预、历史改写及无关请求均为 0；开启后用团队回递 + Office 导出、切页 + 行业包变更等组合验证。公共鉴权和撤权防护在两边都要通过。对照 [能力注册表](../../apps/worker/src/native-web/account-capabilities/registry.ts)、[草稿与目录组合用例](../../packages/dsh-web-composition/tests/new-session-guide.browser-cases.ts)。

### 7.5 前端工作台稳态、统一草稿、取消终态与推送投影

- **新建与历史共用 DSH 原生 Composer**。#508 后，新建入口统一创建或恢复真实原生空会话。Host 权威受理首发后侧栏才显示历史，失败可恢复未发送内容。首发连续性、启动过场及草稿边界见 §八.7–§八.9。
- **选中变化、目录刷新与资格分开（[#434](https://github.com/semiok/allrice-vm/pull/434)、[#468](https://github.com/semiok/allrice-vm/pull/468)）**。侧栏沿用有效陈列，`reusableBlank()` 仍只在最新目录证明下决定空会话复用。自动化目录用同授权下的 SWR，成组发布员工/任务目录；写入或撤权使旧快照及迟到读取失效。禁止全局 `selection.subscribe` 因无关页面切换误拉 `industry-packs`，按行业包和权限变化刷新。在浏览器夹具挂起刷新，逐帧核侧栏与累加无关 GET；提案中的二次进入 `1,360→309 ms` 缺环境、SHA、样本数和原件，列待核。见 [自动化目录](../../apps/web/lib/d-entry/schedule-directory.ts)、[切页与请求计数](../../packages/dsh-web-composition/tests/account-selection-directory.browser-cases.ts)。
- **顶栏、抽屉和取消的稳定状态（[#451](https://github.com/semiok/allrice-vm/pull/451)、[#455](https://github.com/semiok/allrice-vm/pull/455)、[#462](https://github.com/semiok/allrice-vm/pull/462)、[#465](https://github.com/semiok/allrice-vm/pull/465)）**。沿用 DSH 过程行，顶栏固定占位消跳动，抽屉用单一加载态；可见/活动会话在 64 席保活压力下保留绑定。取消请求、受理、权威终态、侧栏投影分别验证，等待时保留状态，迟到帧不能覆盖已确认终态。见 [团队顶栏](../../packages/dsh-web-composition/src/employee-ant-collab.tsx)、[委派侧栏](../../packages/dsh-web-composition/src/employee-delegation-sidebar.tsx)、[会话保活](../../packages/dsh-web-composition/src/employee-session-keepalive.ts)、[取消回执迁移](../../packages/database/migrations/0289_d_entry_member_task_cancel_receipt.sql)。
- **子智能体终态按授权推送（[#467](https://github.com/semiok/allrice-vm/pull/467)）**。以原生 `projections()` 和实时事件在可见授权链上更新，零客户端轮询；并行子会话在抽屉未打开时也更新，断线重连后只应用仍有效的作用域与终态。见 [Principal 授权投影](../../packages/d-entry-principal/src/host.ts)、[并行子会话浏览器回归](../../packages/dsh-web-composition/tests/subagent-panel-browser.ts)。
- **换号恢复与入口状态卡（[#460](https://github.com/semiok/allrice-vm/pull/460)、[#466](https://github.com/semiok/allrice-vm/pull/466)）**。新登录清掉外账号 URL 参数，旧请求不能重新导航。入口状态按真实阶段显示对应可执行动作，避免重复按钮、无后续按钮和自动重试循环；重试和取消有明确终点。测试闸沿仓库当前 TS lib 用标准 `Promise`，`Promise.withResolvers()` 曾使 Web typecheck 失败。UI 文案仅展示，按类型/错误码分支，遵循 [用户原话门禁](user-text-regex-gate.md)。见 [入口过渡](../../apps/web/app/chatflow/4.0/employee-entry-transition.tsx)、[状态卡](../../apps/web/app/chatflow/4.0/employee-entry-status.tsx)、[入口浏览器回归](../../apps/web/app/chatflow/4.0/employee-entry-transition.browser.test.ts)。

### 7.6 M1 数据驱动并发与 CI 避坑

- **并发按实压逐项增减（[#463](https://github.com/semiok/allrice-vm/pull/463)）**。先确认业务域、文件和共享协议均可独立，记录启动前后负载、`memory_pressure -Q`（free `>= 40%`）及 Swap 增量。M1 各线 Vitest 用 `--maxWorkers=1`，浏览器和构建同计；出现实压先收缩本线。只有唯一发布负责人获准且确认共享 Dev 空闲时才可跑 [reclaim-dev-ram](../../scripts/m1/reclaim-dev-ram)，它会停服务并处理残留 Dev VM。业务线只读看状态。提案的 `68–77%` 缺同条件原始采样，列待核，不能当并发预算或扩席依据。
- **依赖镜像与 attempt 绑定（[#457](https://github.com/semiok/allrice-vm/pull/457)）**。Docker Hub 镜像切到 `mirror.gcr.io` 降低 429。CI 复用构建输入按 `ci-build-inputs-${attempt}`、run/source 身份和 artifact ID 核对，`--failed` 可能沿用旧前置 job 而缺新 attempt 产物。固定首轮原件（run ID、SHA、checkout tree、attempt、日志）；确认外部基础设施故障时整次诊断复跑并单列，禁部分重跑或通过 PR 文案/空提交制造首绿。见 [CI workflow](../../.github/workflows/ci.yml)、[构建输入校验](../../scripts/ci-build-inputs.sh)、[首绿与豁免规则](../../AGENTS.md#3-风险档位统一-ci-口径与测试pr-门禁)。

---

## 八、5.0 工作台收口、架构提纯与发布链路优化（#496–#508）

本章以 `main@c1a035236` 的合入源码与仓内回归用例为依据。#496–#499 收口了 5.0 / DSH 0.3.0-rc.4 工作台，后续在 MET-316 中继续收敛转发、历史证据与升级检查。部署耗时和共享 Dev 验收以对应环境、SHA、样本数及原始记录为准。

| 工作台收口                                                        | 合入变化                                                                  |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------- |
| [#496](https://github.com/semiok/allrice-vm/pull/496) `7e4f8aff2` | 切换 rc.4 工作台与根路径，对齐原生输入事实及 Guest 交付清单（见 §八.6）。 |
| [#497](https://github.com/semiok/allrice-vm/pull/497) `58499779e` | Steer 核对目标消息、原生输入来源与最终发布授权。                          |
| [#498](https://github.com/semiok/allrice-vm/pull/498) `2689b99a4` | 收敛首轮 Stop 回执与原生事件时序，修复设置退出生命周期并对齐系统主题。    |
| [#499](https://github.com/semiok/allrice-vm/pull/499) `f2c38e714` | 补齐 Office 导出冒烟证据，修复 follow claim 竞态并对齐工作台交互。        |

### 8.1 固定导航与异步授权解耦（#507）

- **固定位置先稳定，打开时核权。** 账号工作台的「自动化任务」导航独立于异步授权加载保持显示，实际打开及目录读取仍检查原生授权。回归用例挂起授权或目录响应，核对导航持续可见且授权未就绪时无越权打开。见[导航绑定](../../packages/dsh-web-composition/src/employee-automations.tsx)、[自动化侧栏浏览器用例](../../packages/dsh-web-composition/tests/automation-sidebar.browser-cases.ts)。
- **去掉冗余过场，保留可操作的故障反馈。** 员工详情去掉读插件加载灰条，保留失败、重试和空状态，核对实际展示与操作结果。见 [#507](https://github.com/semiok/allrice-vm/pull/507)、[员工详情插件](../../packages/dsh-web-composition/src/employee-detail-plugins.tsx)。

### 8.2 account-mux 流代际及最终发布核权（#500、#505）

- **明确批次归属和旧流的结束点。** #500 将权限增量统一为 `frames + streamId` 封包，Web 按流校验大批量恢复、撤权增量及终止帧。取消后的迟到帧由旧流代际隔离，同 `streamId` 重开等旧席位释放，避免旧流结束帧污染新流。见 [#500](https://github.com/semiok/allrice-vm/pull/500)、[Web 转发与复用测试](../../apps/web/server/d-entry-native.test.mjs)。
- **把普通根会话 follow 的最终核权集中到 Web 发送点。** #505 先认证 Web 内部发布通道。只有符合来源证明与帧条件的普通根会话 follow 转发才能省去 Worker 重复的 PG 发布授权读，Web 仍逐交付点复核。其他路径沿各自的发布闸。验证时在 Worker 拿到帧后、Web 发送前交错撤权，核对受保护帧交付为 0，再数 SQL、连接和锁深。见 [#505](https://github.com/semiok/allrice-vm/pull/505)、[Worker 转发](../../apps/worker/src/d-entry/account-workbench-http.ts)、[Web 发布闸](../../apps/web/server/d-entry-native.mjs)、[撤权竞态用例](../../apps/worker/test/authority-disclosure-races.integration.test.ts)。

### 8.3 不可变历史证据与逐任务升级见证（#501、#502、#506）

- **按回执和任务现状决定升级检查深度。** #501 缩小了已终结、受理证据一致且无待恢复事项的历史任务对 DSH 内部 occurrence 布局的重演依赖。非终态、恢复中、证据冲突或围栏未闭合的任务仍走严格校验。#506 要求每个符合条件的终态任务有自己的历史见证，不能拿同根其他任务的见证销账。保留回执、游标、历史和恢复检查。见 [#501](https://github.com/semiok/allrice-vm/pull/501)、[#506](https://github.com/semiok/allrice-vm/pull/506)、[升级检查](../../apps/worker/src/harness/dsh-native-release-check.ts)、[升级实库用例](../../apps/worker/test/p25/native-release-check.integration.test.ts)。
- **共享不可变输入的证据，逐处判断当前授权。** #502 在同一不可变历史上复用用户输入分类及模型披露证据，减少重复解析、复制。可变检查副本重新分类，当前权限与披露决策独立执行。#506 按已提交成功回执恢复历史委派结果，实时团队回递继续核对原始原生请求身份。见 [#502](https://github.com/semiok/allrice-vm/pull/502)、[#506](https://github.com/semiok/allrice-vm/pull/506)、[历史投影](../../apps/worker/src/native-web/account-capabilities/history-projection.ts)、[模型披露](../../apps/worker/src/native-web/account-capabilities/model-disclosure.ts)、[委派回递](../../apps/worker/src/native-web/account-host/delegation.ts)。

### 8.4 冷会话活动判断与有界并发采样（#503）

- **先分清待处理数据和真实在途。** 全账号活动检查原已排除 Schedule 变更通知。#503 新排除项限于冷会话 `next-step` 中等未来回合的原生重复工具提醒，真实输入、待处理任务及活跃会话仍参与忙闲判断。修复的是提醒残留造成的假繁忙，直接影响空闲判断、排水和换代。见 [#503](https://github.com/semiok/allrice-vm/pull/503)、[活动探针](../../apps/worker/src/native-web/activity.ts)。
- **用滑动窗口读取原生会话。** 最多六个原生读取并发，按会话预留两或三个读取名额。该会话的所有探针结束后即归还名额，有足够余量便接着采样下一会话。回归分别查冷态重复提醒、真实待办和慢读下的并发边界。见[活动用例](../../apps/worker/src/native-web/activity.test.ts)。

### 8.5 安装测试收据复用与部署停机分段计时（#504）

- **复用须核收据、输入和环境。** M1 安装器验证原测试收据及其来源，按输入与运行环境选择 `reused`（有效收据且输入一致）、`smoke`（仅指定冒烟输入发生可归类变化）或 `full`（其余变化或收据无效）。`smoke` 补跑受影响分片，其他结果维持原收据依据。见 [#504](https://github.com/semiok/allrice-vm/pull/504)、[安装选择与收据校验](../../scripts/m1/install-checks.py)、[安装测试](../../scripts/m1/test_install.py)。
- **把停机时间写进发布收据。** `deploy-dev` 记录 11 个停机阶段的 `downtimePhaseMs`，例如恢复信息、Web 停服、Worker 排水、原生验证、数据库准备、进程启用和就绪。比较发布耗时须把负载、环境与复用模式对齐，再调同阶段预算。见[部署阶段计时](../../scripts/m1/deploy-dev)、[部署测试](../../scripts/m1/test_deploy_dev.py)。

### 8.6 Account Guest 交付闭包与独立模块接入（#496）

- **按目标运行环境列交付入口。** #496 把 `native-inbox-facts.mjs` 同步加入 Owner 和 Host 完整交付清单。VM Stage A 启动只需 Linux 布局模块，账号 Host 启动重投完整闭包，保留盘也要换掉旧模块。契约子路径由宿主解析后按 Guest 目标路径交付。见 [#496](https://github.com/semiok/allrice-vm/pull/496)、[交付清单](../../apps/worker/src/native-web/account-guest-artifacts.ts)。
- **验证干净启动与保留盘重启两条路。** `guest-closure` 覆盖实际启动和旧模块替换。模块的运行时依赖须由清单明确交付或由 Guest 运行环境提供，纯类型导入单独核对。契约和数据库新能力可用 `./team-task-plugin` 一类 `exports` 子路径减少根入口竞争，再核共享注册、协议及迁移编号。见[闭包回归](../../apps/worker/src/native-web/account-capabilities/guest-closure.test.ts)、[contracts 导出](../../packages/contracts/package.json)、[database 导出](../../packages/database/package.json)。

### 8.7 真实原生会话、首发受理与侧栏发布（#508）

- **新建和恢复走真实 DSH Composer。** 侧栏 `+`、明确新建、零会话及员工已选定的自动化入口可立即创建或复用真实原生空会话。IndexedDB 留存创建意图与固定 UUID，回到原员工按会话和员工版本重新核权，普通空白复用还核最新目录及自动化资格。删除旧 `employee-session-draft.tsx` 仿制入口，由同一原生输入框承接新会话与历史。见 [#508](https://github.com/semiok/allrice-vm/pull/508)、[工作台入口](../../packages/dsh-web-composition/src/employee-account-workbench.ts)、[服务端创建](../../packages/database/src/d-entry-account-workbench.ts)。
- **落库与发布历史分两步。** 空会话可以先落库，`awaitingFirstPrompt` 时侧栏隐藏。Host 权威受理首发后才发布到历史，首发失败可恢复编辑内容与附件，回执不明按原请求核对。创建请求立即发出，等待超过 200 ms 时复用「正在启动工作空间」过场，输入与首发的布局保持连续。Chromium 用 1440/390 CSS px、亮暗主题和输入扩展检验几何与首发连续性。见[首发证据](../../packages/database/src/d-entry-first-prompt.ts)、[过场时序](../../apps/web/lib/d-entry/account-workbench-timing.ts)、[引导与首发回归](../../packages/dsh-web-composition/tests/new-session-guide.browser-cases.ts)。

### 8.8 跨登录存储隔离与同登录撤权边界（#508）

- **按 `loginSessionId` 分桶。** 草稿续接用 IndexedDB，续接记录的 TTL 为 24 小时。原生编辑器受管存储用 `sessionStorage`。两者都以登录 ID 隔离，再按工作区、员工或会话等实际键限定读写。恢复原会话前重新核权。见[草稿续接](../../apps/web/lib/d-entry/account-draft-handoff.ts)、[原生编辑器存储](../../packages/dsh-web-composition/src/employee-draft-storage.ts)。
- **登录失效只清退出的登录桶。** `401` 按失效请求的原登录清理。退出登录和改密绑定发起时的会话 ID，租户失权时也可核实原登录并走绑定登出（`204`）。迟到的绑定响应只处理原会话，不覆盖替换登录的 Cookie 和草稿。见[退出路由](../../apps/web/app/api/v1/auth/logout/route.ts)、[改密路由](../../apps/web/app/api/v1/auth/password/route.ts)、[入口登出用例](../../apps/web/app/chatflow/4.0/employee-entry-transition.browser.test.ts)。
- **跨标签切号分开判断旧文档退场和旧桶清理。** 普通表单与降级脚本登录都沿服务端回执发布变更，以 BroadcastChannel 和存储事件让旧文档退场。清理以明确撤销的登录 ID 为准。落地时用 `__allrice_login` 绑定预期登录，由账号入口核验实际 Cookie 对应的会话。见[普通登录](../../apps/web/app/login/login-form.tsx)、[降级脚本](../../apps/web/app/login/login-fallback-script.ts)、[广播与清理](../../apps/web/lib/d-entry/auth-authority-broadcast.ts)、[登录浏览器用例](../../apps/web/app/login/auth-submit.browser.test.ts)。
- **同一登录内撤销资源访问时保留未发送草稿。** 同 `loginSessionId` 的资源拒绝（`403 / 404 / 410 / WS 4403`）由服务端和发布闸按现权拒止，失权活跃视图退场，相关缓存和在途结果随权威状态失效。用户自己未发送的草稿仍留在该登录桶，后续恢复须重新核权。按 §4 收敛退场路径，禁用多级撤权响应头驱动本地草稿删除。见 [#508 合入源码](https://github.com/semiok/allrice-vm/commit/c1a035236e534e3d5406637b39578a48c2b489ad)、[工作台浏览器入口](../../apps/web/lib/d-entry/account-workbench-browser.ts)、[服务端发布授权](../../packages/database/src/d-entry-account-publication.ts)。

### 8.9 清盘后未知首发的人工确认与本地意图退场（#508）

- **按原首发请求 ID 区分三类回执。** 当前登录仍有权查询原请求，且旧根已有成功清盘审计、任务处于 `dispatching / recovering / uncertain / failed`、无原生消息 ID、无已受理或明确未受理证据时，符合清盘条件的未知结果返回 `purgedFailure`。只有 `nativeNotAccepted` 表示已有未受理证据。查询返回 `null` 只表示这次未取到该记录。见[首发回执查询](../../packages/database/src/d-entry-task-queue/intake.ts)、[清盘审计条件](../../packages/database/src/d-entry.ts)。
- **用户确认后再次核回执，仅退休本地创建意图。** 复核仍是 `purgedFailure` 才可让本地意图退场。原任务保留未知结果，按 `S3` 禁止自动重放、重复扣费或强放队头。用实库夹具覆盖四种状态及有/无清盘审计，带模拟 `fetch` 的工作台单测核对再次确认和原提交动作不重复。见[回执重读与意图退场](../../apps/web/lib/d-entry/account-workbench-browser.ts)、[队列回放实库用例](../../packages/database/src/d-entry-task-queue/queue-replay.integration.test.ts)、[工作台用例](../../apps/web/lib/d-entry/account-workbench-browser.test.ts)。

---

## 附录 A：Wave 2（PR6 + PR7）已合入架构基线与待回填 Dev 实测表（`Status: 已合入待实测`）

> PR6（`#383` / `01ed3e6b4`）与 PR7（`#382` / `5d9f189d4`）**均已按 §一 四重硬门槛与独立复核合入 `main`**，下文记录其真实已合入架构选型与正反防线。**共享 Dev 环境 Wave 2 ≥ 10 轮真实 P50/Max 毫秒实测数据尚待下一轮 Dev 部署后回填**（当前绝不编造或预填毫秒数；实测收官后回填真实数据并将状态升级为 `已验证`）。

| 项目（已合入 `main`）                                                                                         | 已合入架构选型与正反防线                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | 目标瓶颈（Wave 1 `61b8b4a9` 基线）                                                         | 共享 Dev ≥ 10 轮实测回填位                                                                                        |
| ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| **PR6 · OCI 缓存种子收据**<br>`#383` / `01ed3e6b4`<br>（用户 2026-12-10 明确批准）                            | **正向选型**：全量 SHA-256 + `output.sync()` 后、卸载前采集 `PublicImageCacheSeed`，以无损紧凑 `deflateRaw + base64url` 封入 `DiskPoolLedger` 的 `StockProof.cache`（严格 `≤ 4,096` 字符预算，解压上限 `64 KiB` 防 zip-bomb，超限优雅省略回退全量）；领盘同租约经数据库围栏 `withDEntryAccountWorkDisk` 调用 `readPreparedPublicImageCache` 核对 `mount.dev === nativeRoot.dev === cache.dev`、完整目录树条目集合、目录 `O_DIRECTORY \| O_NOFOLLOW`（含 `readdir` 前 `fstat`/`realpath`、后 `lstat`/`fstat` 及文件循环后 6 目录复核防 TOCTOU）、每文件同一 `O_RDONLY \| O_NOFOLLOW \| O_NONBLOCK` fd `fstat({ bigint: true })`（`dev/ino/size/mtimeNs/ctimeNs/uid/mode/nlink===1n`）与封印摘要（`image`/`manifestSha256`/`poolSource`/逐文件 `sha256` 与 `size`）（见 [`packages/person-vm/src/image-cache.ts`](../../packages/person-vm/src/image-cache.ts)、[`packages/person-vm/src/disk-pool-macos.ts`](../../packages/person-vm/src/disk-pool-macos.ts)）。<br>**负向防线 & Fail-Closed**：任意收据缺失/解码失败/条目或元数据偏差/硬链/符号链均自动 Fail-Closed 回退全量 SHA-256 重算并上报 `cacheReceipt: 'fallback-full'` + `reason` 计数；明确标注残余风险（不改元数据的静默位腐或离线裸块篡改仅全量 SHA-256 可检出）；已覆盖 **7 类真实文件系统反例**（`utimes`/`futimes` 回拨纳秒级 `mtimeNs`、同大小改内容、`rename` 调包单文件/子目录/根缓存目录、硬链接 `nlink > 1n`、文件/目录/悬空符号链接、多/少文件或目录、截断后扩展回原大小）及 zip-bomb/跨租户/未围栏拒绝。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | `cacheVerify` 均值 `5,864 ms`（冷读加密镜像）                                              | _（待下一轮共享 Dev 部署后 ≥ 10 轮真实实测回填：`cacheVerify` 均值/P50、`cacheReceipt` hit/fallback 计数）_       |
| **PR7 · 静态 parse 缓存 + 首屏只读 RPC 去重 + 心跳错峰 + `postNavToEditable` 子埋点**<br>`#382` / `5d9f189d4` | **正向选型**：<br>1. **静态解析缓存**（[`apps/worker/src/d-entry/released-profile.ts`](../../apps/worker/src/d-entry/released-profile.ts)）：按不可变 `(frozenRoot, manifestDigest)` 缓存本地静态 `validatedManifest`、`parsedEntries`、`parsedSourceMaps`、`sealedBatchesVerified` 及受控多模块 `combos`（LRU 上限：release `4`、entries/sourceMaps `256`、combos `8` 条且 `≤ 48 MiB`，单模块 `ids.length <= 1` 不入 `combos` 防重复占内存）；<br>2. **首屏只读 RPC 去重**（[`apps/web/lib/d-entry/account-workbench-browser.ts`](../../apps/web/lib/d-entry/account-workbench-browser.ts)）：仅对 `schedule/catalog`、`session/modelCatalog`、`settings/describe` 做 in-flight 合流 + `1_500 ms` 短窗（上限 `16` 条）去重，按完整隔离键 `(organizationId, viewerId, workspaceId, loginSessionId, accountId, vmId, endpoint, hostRoot, extraKey, canonicalArgs)` 隔离，逐调用方重写独立 `rpcId` 并返回独立 `Response`；<br>3. **心跳错峰**（[`apps/worker/src/native-web/account-runtime.ts`](../../apps/worker/src/native-web/account-runtime.ts)）：`ACTIVE_OPENING_HEARTBEAT_SCHEDULE_MS` 从 `[1_000, 2_000]` 调为 `[2_000, 3_000]`（依 Wave 1 `guestAuth` 均值 `3,664 ms` 避开 `t=3 s` 抢锁），保留本地 `adopt` settle `< 1 ms` 唤醒；<br>4. **细分埋点**（[`apps/web/lib/d-entry/account-workbench-http.ts`](../../apps/web/lib/d-entry/account-workbench-http.ts)、[`apps/web/lib/d-entry/account-workbench-timing.ts`](../../apps/web/lib/d-entry/account-workbench-timing.ts)）：`/chatflow/4.0/account` 200 HTML 下发零 PII `Server-Timing`（`auth`/`prepare`/`bootstrap`/`assets`/`appearance`/`ssr`），客户端 `[d-entry.client-timing]` 拆解 `postNavToEditable`（`workbench-init`/`ws-admitted`/`composer-editable`）。<br>**负向防线**：**严禁预跑 `holdReleasedProfile`、严禁跳过每 Guest 远程 HTTP `attestEntries()`**（磁盘 `readManifest` SHA-256、unsealed 重算、损坏自驱逐与独立 `Buffer` 全保留）；首屏 RPC 去重在 `hostRoot === undefined` 时不缓存/不合并；遇 `401/403/404/409/410`、写操作/上传、切员工或会话或 root、目录实质变化、重连或登出立即全域驱逐（`invalidateStartupReadRpcs`），`5xx`/`ok: false` 不入缓存并按影响键/端点驱逐，WebSocket mux 失效帧（`settings/document-updated`/`schedule/changed`/`api-session/status`/`modelSelection`）按端点驱逐；单调用方 abort 不影响同乘者（全员 abort 才中止上游）；`schedule/catalog` 仅在上游最新 revision（`revision === scheduleRead`）返回时发布 `publishScheduleDirectory` 并清空旧键缓存，缓存命中借 `canHitCache` 仅放行最新 revision 且不重复触发 `publishScheduleDirectory`（失败或过期 revision 不入缓存并立即按端点驱逐，防目录回退）。 | `postNavToEditable`（均值 `6,470 ms` / P50 `6,786 ms`）+ `acquireCount` 尾部（`~0.7–1 s`） | _（待下一轮共享 Dev 部署后 ≥ 10 轮真实实测回填：`postNavToEditable` 子阶段拆解、`acquireCount`、端到端 P50/Max）_ |
