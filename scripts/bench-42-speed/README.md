# 4.2 B0 隔离配对测速

从 Chromium 的实际发送按钮操作同代 DSH Web 和 AllRice 账号工作台。两侧使用同一 Chromium 二进制和配置，各自启动进程，避免一侧的页面加载改变另一侧的渲染状态。当前用例是普通聊天的短答和正常长度答复。工具集中在本目录，隔离环境的原生 inbox 与 provider 观测通过显式 Node preload 启用。

## 运行

在专用干净 worktree 安装锁定依赖，使用 Node 22.23.2、同一 Chromium 二进制和 PostgreSQL 17 加 pgvector。fixture 通过本机 OpenSSL 生成一次性 loopback TLS 证书。

```sh
pnpm exec vitest run scripts/bench-42-speed/bench-42-speed.test.ts
pnpm exec tsc -p scripts/bench-42-speed/tsconfig.json
pnpm exec eslint scripts/bench-42-speed --max-warnings=0

node --import tsx scripts/bench-42-speed/bench-42-speed.ts \
  --engine paired --case chat-short --warmup 1 --runs 3 --concurrency 1 \
  --person-vm-template "$HOME/allrice40-dev/qa/codex/TASK/isolated/person-vm-inputs.json" \
  --pg-bin /absolute/postgresql17/bin \
  --browser /absolute/chromium --out /absolute/new-evidence
```

原生单跑用 `--engine native-dsh`，AllRice 单跑用 `--engine allrice`。正式暖态档使用 `--warmup 30 --runs 200 --concurrency 1,4`。每档分别预热和测量。每个并发批次按 `--seed` 随机决定两边的先后，同批两边等宽，实际不足额的尾批单独统计。同一 seed 和用例的样本正文可复跑。并发 8 作为竞争组。短答和正常长度用 `--case chat-short` 或 `--case chat-normal` 分开运行。

## 隔离实例

原生侧由脚本启动锁定依赖里的 DSH CLI 和独立 profile。实际选择固定为 Codex SSE 的 `gpt-6.2-sol`、`high`，由 fixture 逐请求核验。M1 适配器在任务 worktree 启动候选 Web、Worker 和真实 Guest。工具自行初始化一次性 PG 集群。每轮只有 `qa-bench-<runId>@example.invalid` 能通过 PG 与 Web 登录读回进入测量。Chromium 直接访问各自的回环站点，其他连接交给本轮的拒绝代理。

M1 夹具每轮创建候选 SHA 的临时 checkout，从本机 pnpm store 离线安装锁定依赖，重新构建并封签 Web 和 Worker。配对时从同一次安装启动原生 CLI，并核对两侧的 DSH、模型适配器和 provider codec 版本。`--person-vm-template` 接收 `~/allrice40-dev/qa/codex/<任务>/isolated/` 下的 `0600` JSON。宿主二进制、只读盘及已封签的本地镜像缓存必须位于指定基础设施产物目录。可写磁盘、密钥、套接字、账号和凭据均逐轮分配。正常清理会移除临时 checkout 与封签；清理未确认时保留恢复路径。

每个样本在已启动的 Host 或 Guest 上使用独立空会话。标题生成在两侧的测试 profile 中关闭。准备会话和填写输入在计时窗口外完成，同批就绪后触发发送，并检查 Chromium 发出 prompt RPC 到收到原生终帧的区间确有重叠。`--heat cold` 保持主机和会话就绪，在每批发送前主动关闭 fixture 的连接并逐条确认新的物理 TCP 连接。TLS 恢复握手单独计数。

## 证据与判定

- `runs.jsonl` 和 `spans.jsonl` 记录每次实际操作。PG 的 A4 快照行和状态转移共用事务，事务提交后以快照行的 `xmin` 调用 `pg_xact_commit_timestamp`。回滚事件不可见，重新领取单列，最后与实际 arm 的 claim 对上。`guest.inbox.accepted` 记录 Worker 收到 Guest 请求成功回执的时刻，DSH 浏览器的原生 ACK 用同一 prompt RPC 的成功响应确认。
- provider 校验空会话的唯一合成 prompt、模型和 effort，回放相同 HTTPS SSE 时间线和固定 usage。夹具在 codec 编码前读取原生消息来源，按顺序比对实际请求的正文摘要。客户端首 body 写入使用 Undici 请求与真实 HTTP/1 socket 的关联点，fixture 分别记录收到请求 body、首响应 body、第一正文增量和 EOF。每条请求记录真实 TLS socket 的复用和握手恢复。原生环境投影的摘要、实际传输正文长度和解压后的长度分别记录。客户端发起、首 body 写入、fixture 受理与样本归属按请求逐侧对账。
- Chromium 以实际可信点击为零点。仅观察同一 native turn 的可见 assistant 正文，连续两帧确认首字和终帧。终点还要求 Chromium 收到对应的原生 completed，并看到正确全文、回合尾及可用编辑器。浏览器时延、同机 Node 单调时标和 PG 提交时标分别标注来源。
- `gate.json`、`paired.csv`、`summary.md` 给出每档计划样本数、成功率、每对的差值、最近秩 P50/P95 及 95% bootstrap 区间。重采样保留同批全部配对。失败、超时和缺腿计入成功率分母，正文失配与并发未确认会削减有效配对覆盖。已开始计时的超时端点使用浏览器实际观测时长作为下界，未发出 prompt RPC 的样本单列。每批完成或确认中止后才送下一批。暖态正式档要求成功率至少 99%，绝对和配对延迟都达标。计划样本的时延上下界或配对区间跨门限时进入复核。
- PostgreSQL 用同一隔离库的认证连接和断开日志计算物理连接，包括已存连接、期间新开、关闭和峰值，以 backend session ID 区分。只读标记连接从统计中排除。原生侧无 PG。`provider-connections.jsonl` 覆盖原始 TCP 建连、TLS 握手和断开，包括未完成握手或未发出 HTTP 请求的连接。报告绑定候选 SHA、tree、锁文件、DSH、codec、Chromium、机器与运行矩阵。首次样本失败会尽量留截图，所有样本留存固定技术状态和时标。

退出码 `0` 表示本档通过且资源回收已确认，`1` 表示失败或门限待复核，`2` 表示参数或产物错误。输出必须是新目录，原结果始终保留。
