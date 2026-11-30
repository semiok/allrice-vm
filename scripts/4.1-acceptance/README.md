# 4.1 阶段 A 验收与压测套件

`run.mjs` 在一个已分配的隔离环境内验证每个场景。`preflight` 和 `self-check.mjs` 可在当前集成分支上离线运行。真实场景使用 A8 总装后的账号工作台、受管 Guest 和发布控制面的实测读回。

```sh
node scripts/4.1-acceptance/run.mjs preflight
node --test scripts/4.1-acceptance/self-check.mjs
python3 -B scripts/4.1-cutover/rehearse.py --matrix
```

## 固定头实测

使用 Node 22，在包含本套件的最终固定 checkout 上执行。先由验收负责人准备独占的合成账号、个人盘和真实 A8 集成环境。四个场景分别分配实例。每轮指定自己的绝对证据目录，目录须尚不存在。

```sh
node scripts/4.1-acceptance/run.mjs "$SCENARIO" --live \
  --candidate "$FINAL_SHA" --lease "$QA_LEASE" \
  --driver "$QA_DRIVER" --out "$NEW_EVIDENCE_DIR"

node scripts/4.1-acceptance/matrix.mjs --candidate "$FINAL_SHA" \
  "$OUT_4" "$OUT_15" "$OUT_LIFECYCLE" "$OUT_GUEST"
```

| 场景                          | 实测通过口径                                                                                                                                                                                                                                                                                                                                                                |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `workbench-4`、`workbench-15` | 每个员工一条现有会话，输入不同的合成草稿。空闲和两条真实原生任务在途各执行 100 次交错热切。测真实 DOM 点击至行选中、目标编辑器可用的 p50/p95，检查草稿、焦点、一份文档、零 iframe、固定的一条 mux 和单 DSH Host。两任务使用专用的额外会话。Node 脚本按约 600ms 节拍操作，稳态至少 55s、12 个样本。                                                                          |
| `lifecycle`                   | 同一物理 VM 内对已启动并接受合成执行的 rc.2 managed job 注入一次 `SIGKILL`。仅读观察自动替代。原 writer 被拒绝，原执行、Session 和 inbox ID 一致，新增 prompt 为 0。用连续 spawn/exit 原件验证峰值 1。合成活动结清后使用真实单调时钟，19:59 物理 VM 仍运行，20 分钟后取得原绑定整机停机记录及盘脱载读回。                                                                   |
| `guest`                       | M1 系列 Apple Silicon 真 Linux ARM64 Guest，两个非 root 员工经实际受管 Shell 运行探针。双向共享读取、自己目录写回、对方目录写拒绝，四类合成私密哨兵在两个路径下均被遮蔽，宿主侧复核原哨兵摘要。两只读 ext4 按封签绑定保存态、运行态、Guest 可见挂载 ID 和块设备，核对字节并用无修改的写打开确认 `EROFS`。检查旧根身份、摘要、实际挂载、发现、调度范围和新旧目录的正反查询。 |

延迟使用同一浏览器时钟，采样轮询间隔约 4ms。RFC 建议值用 `rfcTimingTarget` 单列，原始数值和目标结果均保留。M1 `ps` 从确切进程读 VMM 及 Chromium 进程树 RSS 和 CPU，Guest 探针从 `/proc` 读 Linux 使用内存、DSH RSS、CPU 和 OOM 计数。内存项分别记录，CPU 用每段累积计数差除以墙钟间隔，单位为等效占用核数。2 GiB 指 MSB 真正声明的 VM 内存配置，Guest 可能有内核保留。计数回退、进程换代、样本空档不足或收尾未证均判失败。

## A8 总装桥接

当前基线提供了 A0/A1、A2、A3、A6、A7 和 A8-cutover 组件。A8 总装将用它们提供以下 QA 适配接口。适配器私有留在实例目录，只接合成夹具和实际控制链。`preflight` 只核对当前源码入口及版本。

### 归属与证据

租约和驱动模块均为调用者所有的 `0600` 常规文件，路径是绝对且规范化的。租约由隔离实例分配方出具，包含 `kind: 'stage-a-disposable'`、`repository: 'semiok/allrice-vm'`、`candidate`、`scenario`、`runId`（`qa-a8-` 前缀）、`vmId`、`personId`、`receipt`、`origin`（带端口的数字 loopback 源）、`expiresAtMs` 和驱动字节的 `driverSha256`。保留充足的场景及收尾时间。驱动的依赖和测试制品由发布负责人一并绑定到固定头。

适配器导出 `async connect(lease, signal)`。`connect` 和 `ownership` 仅读回匹配实例，确认前不启动、停止、改数据或打开浏览器。`ownership(signal)` 返回租约身份，加上 `syntheticAccount: true` 和 `sharedDev: false`。`cleanup(signal)` 使用原租约清退所拥有的浏览器、进程和转发端口，停 VM 并读回盘已脱载。返回 `{ runId, vmId, vm, diskDetached, liveJobs, forwardedPorts }`。`vm` 只接收确定的 `stopped` 或 `absent`。每个异步端口收到 `AbortSignal`，正常或出错均须确认本次操作已 join 后返回。`cleanup` 使用独立信号。所有保存的观察仅含合成身份、计数、状态、摘要和批准的 errno。

### 工作台与进程读回

- `openWorkbench(n, signal)` 返回 `{ page, roster, entryPath, muxPath }`。`page` 是只具有合成账号登录上下文、尚未导航的 Playwright 页面。`roster` 每项提供精确的 `employee`、业务 `thread` 和原生 `session` ID。`expandRoster(page, signal)` 使用实际侧栏，使目标会话行可选择。
- `setWorkload('quiet' | 'two-active', signal)` 在真实原生生命周期下准备同样负载，返回已观察的 `active` 数量。有在途任务时应使用受控模型夹具与实际 DSH 调度，保留真实任务的准入及终态。
- `currentHost(signal)` 读取已认证同 VM 的 `{ vmId, version, jobId, generation, pid, birth }`。`resourceTarget(signal)` 从实际 owner、MSB 运行态和 Guest 命名空间读回 `{ vmId, jobId, generation, liveDsh, activeWork, vmMemoryBytes, vmm, chromium, guestPid, guestBirth, guestTicksPerSecond }`。`vmm` 和 `chromium[]` 各项均有本机 `{ pid, birth }`，`birth` 使用 `LC_ALL=C ps -o lstart=` 的空白归一形式。`guestBirth` 为内核进程启动 tick 的十进制字符串。`resourceProbe({ code, input }, signal)` 让受管 Guest 控制命令以 `resources` 模式执行固定探针，返回 `{ vmId, exitCode, receipt, stdout }`。
- `hostJournal(signal)` 从实际进程监督审计返回无丢失的 `{ complete: true, startSeq, events }`。首个事件是该场景第一代 Host 的真实启动，`seq` 连续。每条事件含 `{ seq, atMs, kind, jobId, generation, pid, birth, signal, vm }`。`kind` 是 `spawn` 或 `exit`，进程出场和实际收掉分别登记，`exit` 的 `signal` 来自真实 wait。控制端必须在启动可能发生前启用采集。快照轮询无法证明单活峰值。

### 崩溃与闲置

- `armAcceptedExecution(host, signal)` 用正常提交登记一次可续接的合成执行，经实际 native inbox 读回 `{ generation, executionId, sessionId, inboxId }`。
- `sigkillOwnedHost(original, signal)` 在精确 VM lease 和 Guest job 身份校验后，对该原生 job 施加一次 `SIGKILL`。`awaitReplacement(original, signal)` 仅读监督器的已就绪替代。`observeRecovery(pending, replacement, signal)` 读回上述三个 ID、替代 `generation`、`freshPromptCount`，并用原 writer 做一次无副作用拒绝核对，返回 `oldWriterRejected`。
- `beginIdleObservation(replacement, signal)` 让真实合成活动结清，返回 `{ active: 0, binding, observedAtMs }`。`observedAtMs` 由本 Node 单调时钟标记终态确认。`readPhysicalState(binding, signal)` 和 `awaitIdleStop(binding, signal)` 都只读该物理实例，无页面预热或主动 stop。停机回执包含 `binding`、`idleMs`（生产 lastActivity 到实际停机判定的差值）、`stopId`、`native`、`diskDetached`。

### Guest 与切换读回

- `prepareGuest(signal)` 提供本轮独有哨兵的真实基线，返回 `vmId`、`hostPlatform`、`hostArch`、`hostHardware`、两名 `employees[]`（`actor`、`uid`、`publication`、`beforeDigest`、`sharedDigest`）、双方目录中同名 `marker`、四类 `privateDigests` 和两个 `volumes[]`。每张盘声明 `target`（`/mnt/qa-a8-*`）、`artifactSha256`、`sourceId`、`markerSha256`，包含 `stage-a-acceptance.marker`。员工路径里的合成文件名以 `qa-a8-` 开头。
- `employeeProbe({ code, input }, signal)` 必须走正常员工授权和 A2 受管 Shell，以 `employee` 模式运行固定脚本，返回 `vmId`、`exitCode`、`receipt`、`entry: 'native-shell'` 和经过大小限制的 `stdout`。`readGuestFixtures(signal)` 从受管私有侧读回 `vmId`、`privateDigests` 和顺序对应的 `employeeDigests`。
- `volumeProbe({ code, input }, signal)` 在 MSB 承认的同一运行实例和初始挂载命名空间执行 `volumes` 模式。返回 `vmId`、`receipt`、`exitCode`、`stdout`，以及 A7 `saved`/`running` 原件投影（每项 `target`、`artifactSha256`、`sourceId`、`readonly`，运行态附 `guestDevice`、`guestMountId`）。原始静态 A7 探针的 serial／设备／statx 可见 mount ID 应另外随验收封存。
- `readCutover(signal)` 仅读切换回执和实际命名空间，不触发真实封存或清零动作。回传 `vmId`、`receipt`、`state`、`oldGeneration`、`newGeneration`、`generationRoot`、`archive`（规范根 `{ path, device, inode }`）、两次 archive SHA-256、`oldWriters`、`oldSchedules`、`catalogGenerations`，及 `activeRoots.mounts/discovery/scheduler` 的 `{ path, device, inode, generation }`。对任务、会话、计划的合成 ID 查到 `{ old: 'not_found', current: 'found' }`，放在 `catalogProbes.tasks/sessions/plans`。用 `preflight` 记录的 `engine.py` 实际合同对接，不使用模拟的 cutover wrapper 充当正式证据。

驱动输出视为验收原件的受信投影，须另存相应的原始受管进程、PG、MSB、物理停机和切换读回日志。凭据与合成输入不写入框架的 NDJSON。框架出口 2 为前置拒绝，1 为场景或回收失败，0 表示当前场景与其资源回收通过。每次 `result.json` 绑定候选 SHA 和 `observations.ndjson` 摘要。隔离环境复盘沿第一份原件定位。
