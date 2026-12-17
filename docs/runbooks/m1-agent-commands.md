# M1 / M5 运维与测试命令手册

本文承接根目录 [AGENTS.md](../../AGENTS.md) 下沉的目录、工具链、数据库及命令行操作细则；全部红线、禁令与授权边界以 `AGENTS.md` 正文为准。

## 1. 目录、端口与工具链

### 1.1 M1 / M5 目录与端口

| 用途                | 位置                                               | 说明                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------- | -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 主仓库              | `~/allrice40-repo`                                 | `semiok/allrice-vm`（repo ID `1469490636`）canonical clone，commonDir `~/allrice40-repo/.git`。所有 worktree 从此建，保证本地分支可被 `qa-instance --ref` 使用。**主仓库不切分支、不改文件、不构建**。                                                                                                                                                                                                                                                                                                                                      |
| 任务代码            | `~/allrice40-worktrees/<任务名>`                   | `git -C ~/allrice40-repo fetch && git -C ~/allrice40-repo worktree add ~/allrice40-worktrees/<任务名> -b <分支> origin/main`。并行按 §1.2 实测资源与冲突；暂停任务在 worktree 根放 `.KEEP` 说明原因。                                                                                                                                                                                                                                                                                                                                       |
| 共享 Dev 发布       | `~/allrice40-dev-releases/<版本名>`                | 只由 `deploy-dev` 创建；清理时保留当前版本、上一版本及最近 3 个。                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 共享 Dev 数据和配置 | `~/allrice40-dev/.env`、`~/allrice40-dev/.local/`  | launchd：`ai.bplabs.allrice40-dev-web`（Web `3311`）/ `-worker`（Worker `3312`）/ `-postgres`（PG 17 `127.0.0.1:5434`，库 `allrice40_dev`）。公网 `allrice.bplabs.xyz` / `allrice-admin.bplabs.xyz`。均须在授权内维护，不复制 3.x `.env`、库或整份凭据。                                                                                                                                                                                                                                                                                    |
| 临时验收实例        | `~/allrice-qa/<任务名>/`                           | 含 `release/`、`.env`、`.local/`、`logs/`、`creds.json`、`instance.json`。端口 `3200–3299`（第 `n` 个实例 Web `3200+2n`、Worker `3201+2n`，由 `qa-instance` 分配）。                                                                                                                                                                                                                                                                                                                                                                        |
| 运维工具            | `~/allrice40-dev/bin/`（源码在仓库 `scripts/m1/`） | 由发布负责人用 `scripts/m1/install` 从已提交版本装入 `~/allrice40-dev/tools/<sha>/` 并检查后，持部署锁一次切换 `bin` 软链；版本号记于 `TOOLS_VERSION`（`deploy-dev --status` 可见）。含 `deploy-dev`、`qa-instance`、`smoke-test`、`deploy-lock`、`with-env web\|worker <命令>`（读不到环境即拒绝）、`backup-daily`、`monitor`（每 4 分钟巡检与告警，见 [m1-monitor.md](m1-monitor.md)）、`qa-bootstrap.mjs`、`m5-test`。**禁止直接修改 `~/allrice40-dev/bin/`**。                                                                          |
| M5 测试机           | `ssh m5`；M5 上 `~/allrice-test/`                  | 全由 `m5-test` 管理：`repo.git`、`slots/slot-<n>`（复用前清理）、`home/`（测试用 HOME）、`pg17/`、`dist/`（源码编译 PG 17 + pgvector）、`pnpm-store/`、`corepack/`、`results/allrice-vm/`（保留 7 天）、`limits`（预算）、`stopped.log`（休眠中止记录）；Node 在 `~/.local/opt/node-22.23.2`。M1 fallback worktree 在 `~/allrice40-worktrees/.m5-test-m1/`（运行中勿删，运行锁沿用共享 `~/allrice-worktrees/.m5-test-m1/locks/`），M1 日志在 `~/allrice40-dev/qa/m5-test/`（保留 14 天），唯一活租约在 `~/allrice-dev/qa/m5-test/leases/`。 |
| 备份                | `~/allrice40-backups/`                             | 含 `db/` 与发布前快照 `precutover-*`；4.0 每日自动备份获批启用 `ai.bplabs.allrice40-dev-backup` 后每天 04:00 备份 `5434/allrice40_dev`、数据目录与两份 launchd 文件，保留 7 天，不搬旧备份或覆盖旧 3.x 定时任务（`ai.bplabs.allrice-dev-backup`）。库与文件非同一时刻快照，恢复以库为准。                                                                                                                                                                                                                                                   |

- **`cloud-autostart`**：登录后拉起云端沙箱 VM（`allrice-cloud-arm`，常驻约 0.9G，上限 4G；共享 Dev 常驻约 0.8G，PG 约 0.5G，M1 16G/10 核、约 565G 磁盘可用），并等 Office 渲染容器健康与云端看门狗证明就绪；失败每分钟重试。发布负责人装完新版工具后用 `cloud-autostart install-agent` 装一次，`cloud-autostart status` 查状态。M1 开着 FileVault，无人值守重启后须有人登录，这些服务（含共享 Dev）才会启动。

### 1.2 固定工具链

- **M1**：**Node 必须为 `22.23.2`**（`~/.local/opt/node-22.23.2/bin`，禁止用 Homebrew Node 构建或运行 AllRice）；pnpm `10.33.3`；PostgreSQL 17 + pgvector；colima + arm64 gVisor；`cloudflared` 在 `~/.local/bin/cloudflared`；`gh` 在 `/opt/homebrew/bin/gh`（已登录，非交互 shell 须用完整路径）。
- **M1 并发**：仅独立业务域且无文件/共享协议冲突的任务可并行。逐项启动，前后记 `uptime`、`memory_pressure -Q` 与 `sysctl vm.swapusage`，比较全机负载和 Swap 增量。内存压力须正常且 free `>= 40%`，优先保 VM。各线 Vitest 显式 `--maxWorkers=1`，构建和浏览器计入同一负载。出现实压停止加并发并收缩本线，禁停他人任务或绕过共享锁、QA 三席及 M5 预算。主线外同时实施仍最多三条。
- **M5**：由发布负责人用 `m5-test setup` 在用户目录安装同版本 Node、pnpm（corepack 缓存 `~/allrice-test/corepack`）、PostgreSQL 17.11 + pgvector 0.8.7，**不动 Homebrew**（避免连带升级用户 `postgresql@16` 依赖）。浏览器测试用 `/Applications/Google Chrome.app`；Codex 用 `/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex`（复用用户既有登录）。

### 1.3 数据库清单

| 库                                 | 用途                                                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `allrice40_dev`                    | 4.0 共享 Dev（`127.0.0.1:5434`）。**禁破坏性测试**；各任务通过产品界面/接口操作自有账号；直接 SQL、改配置、跨任务维护仅由唯一发布负责人执行，改前备份并记 MET。                                                                                                                                                                                                                                                       |
| `allrice40_qa_<任务名>`            | 4.0 QA 验收库（`127.0.0.1:5434`），`qa-instance down` 删除，不连 3.x Dev 库。                                                                                                                                                                                                                                                                                                                                         |
| `allrice_b2`（角色 `a123`）        | M1 数据库集成测试（`ALLRICE_TEST_DATABASE_URL=postgres://a123@127.0.0.1:5432/allrice_b2`），各测试建随机 schema 可并行。                                                                                                                                                                                                                                                                                              |
| `allrice`（M5，`127.0.0.1:54329`） | M5 集成测试库，`m5-test` 自动设 `ALLRICE_TEST_DATABASE_URL=postgres://allrice:allrice@127.0.0.1:54329/allrice` 及 `PGHOST` 等（不带连接串的 `psql` 只连得到它，碰不到用户 PG 16）。参数与 CI 一致（见 `packages/database/src/runtime-fixture-database.ts`），仅监听 `127.0.0.1`，`shared_buffers` 4G、`max_connections` 400。无其他运行时自动清 `public` 外 schema 及 `allrice`/`postgres` 外库（含测试特意保留者）。 |
| `allrice_dev_snapshot_20261024`    | 迁移前 Dev 库只读副本，仅用于测试旧数据迁移。                                                                                                                                                                                                                                                                                                                                                                         |

---

## 2. 共享 Dev 部署与锁（`deploy-dev` / `deploy-lock` / `smoke-test`）

- **回收 M1 内存**：`scripts/m1/reclaim-dev-ram` 会停止共享 Dev Web、等待 Worker 正常退出并向核实后的残留 Dev VM 发 TERM。仅唯一发布负责人在已获用户授权且确认共享 Dev 空闲时执行；脚本自带部署锁，锁忙立即退出；业务线只用 `deploy-dev --status`、`deploy-lock status`、`qa-instance list` 及系统内存命令查看，严禁自行停共享 Dev。
- **权限与节奏**：仅唯一发布负责人取得用户当次同意后可执行 `deploy-dev`（目标节奏每日北京时间 12:00 / 18:00，**无自动触发**；MET 请求不替代当次同意；紧急修复边界相同）。未带 `--release-manager` 直接拒绝（退出码 `6`）。
- **核心命令**：
  ```bash
  ~/allrice40-dev/bin/deploy-dev --release-manager [--ref <分支或提交>] [--force] [--skip-smoke] [--force-snapshot]
  ~/allrice40-dev/bin/deploy-dev --release-manager --rollback [<发布目录>]
  ~/allrice40-dev/bin/deploy-dev --release-manager --recover
  ~/allrice40-dev/bin/deploy-dev --status
  ~/allrice40-dev/bin/smoke-test --dev [--only <项>]
  ~/allrice40-dev/bin/deploy-lock status
  ~/allrice40-dev/bin/deploy-lock run <任务> [--wait <秒>] -- <命令>
  ```
- **发布流程**（默认 `origin/main`，本地与 origin 同名取较新者）：
  1. 新目录构建（不加锁，不影响在跑 Dev）→ 切换前检查（`scripts/dev-release/verify-native-retention.mjs`，验证候选覆盖现有会话与定时控制器）；
  2. 加部署锁 → 若库中有候选不认识的迁移，或日志契约高水位 `> 1` 且候选不认识契约，则拒绝（Dev 不动）；
  3. 停 Web 和 Worker 并等进程完全退出 → 候选带未执行迁移（或 `--force-snapshot`）时做迁移前快照（库、状态目录、`.env`、两份 launchd，存 `~/allrice40-dev/qa/pre-migrate/<发布名>/`，留最近 2 份；恢复见 [m1-database.md](m1-database.md)）；
  4. `pnpm db:prepare`（迁移、同步平台内容、校验；停写避免旧代码边写边迁移）→ 切版本 → 依次启 Worker 与 Web 并核对双服务上报版本号 → 释锁 → 冒烟测试。
- **失败、中断与恢复**：切换中断或收 `INT/TERM/HUP` 时自动恢复原 launchd 并核对回原版；进度记于 `~/allrice40-dev/qa/deploy-inflight/`；被强杀后 `--status` 会提示，用 `--release-manager --recover` 恢复。**数据库迁移与日志契约均不回退**：旧版不认识已执行迁移或契约高水位时拒绝拉起旧版，服务保持停止并将两份 plist 移至 `~/allrice40-dev/qa/deploy-disabled/`，按 [m1-database.md](m1-database.md) 恢复快照或往前修。
- **回滚**：`--rollback` 停服前先核对目标版本是否认识已执行迁移（含 `archivedMigrationNames`）、是否认识当前日志契约高水位（带 `native-journal-contract-store.js`）、是否覆盖现有会话与定时控制器；持锁后复核前两项。回滚后再次切换须显式传 `--rollback <发布目录>`（非栈式回退）。
- **`--status` 与记录**：`--status` 显示配置版本、双服务实跑版本、执行包、工具版本、日志契约高水位、回滚兼容检查、锁状态、未完部署及近期记录。日志存 `~/allrice40-dev/qa/deploy-logs/`，事件记 `~/allrice40-dev/qa/deploys.jsonl`。构建/检查失败删构建目录；拿不到锁或构建期间换版则保留目录待重跑。
- **账户 VM 升级排水**：`deploy-dev` 先收旧 Web 连接，再请求旧 Worker 停止领取任务。现有任务有 30 秒收口；原 VM、Guest、磁盘和未结写入通过复核后，部署器消费绑定旧 boot 的退出回执，并确认原 PID 退出码为 `0`、监听端口释放。退出认领前被拒时，部署器恢复同版本 Web。认领后退出不明确时保留原发布记录，使用 `--recover` 核实。
- **升级维护**：在旧 Worker 的私有维护 socket 上以当前平台管理员身份调用 `POST /inspect-upgrade-blockers`、`POST /reconcile-upgrade-blockers` 或 `POST /handoff-confirmed-inactive`。请求提供 `X-AllRice-Worker-Boot`、`X-AllRice-Person-Id`、`X-AllRice-VM-Id`、`X-AllRice-Host-Generation`。审计记录请求对应的操作人、目标、原始证据和结果。已核实停止的历史尝试保留原票据和未知结果，由新版接管后继续核对。
- **冒烟前置检查**：启用登录态冒烟时，停服前检查 `qa/smoke-cred.json`、Chrome 和候选版本的 Playwright。缺凭据写 `NOT_RUN / MISSING_CREDENTIALS`，缺浏览器或配置无效也保留未执行回执。发布、就绪和登录态冒烟分别记账。首装排水修复仍由旧 Worker 签发回执，旧版拒绝时先用原有权威入口核对，再重试本次切换。
- **冒烟测试（`smoke-test --dev`）**：用真实模型跑 6 项（聊天、续聊[追问并查库确认新 Run 成功且 `native_root_origin` 未变，无前次会话时仅建会话记跳过]、Office 导出、数据分析、云端浏览器、定时提醒），约 6–9 分钟；结果与截图存 `~/allrice40-dev/qa/smoke/<时间>/`。起止各核对 Web/Worker 实跑版本与 `--expect-sha`，不符即不通过。**注意断言偏弱**（Office/数据分析只看回复含 `.docx`/`.png`，浏览器未核真实工具调用），仅作参考；失败不自动回滚。
- **已知限制**：
  1. 切换前检查按 DSH 代际、日志契约、存储根与定时控制日志可读性判定（同代执行包 ID 变化不阻断部署，执行由当前 primary 承担；封印完整性或定时 partition 不兼容仍停服前中止）。
  2. 切换前检查程序必须能在候选版本新迁移执行前运行（如现行检查仅依赖既有 schema）；若报 `relation … does not exist`，`deploy-dev` 停服前中止，应修检查程序而非跳过。
- **部署锁（`deploy-lock`）**：`deploy-dev` 与 `scripts/m1/install` 自带内核部署锁，**严禁再套 `deploy-lock run`**。`deploy-lock run` 仅限发布负责人用于部署外停服维护（如手工重启 Dev）；其他会话只跑 `deploy-lock status`。内核锁随命令及全部子进程退出自动释放，无过期和接管；卡住须人工介入；拿不到锁（退出码 `3`）立即停下说明，不循环重试。

---

## 3. 临时验收实例（`qa-instance`）

完整租期、回收与等待提醒规范见 [qa-instance-leases.md](qa-instance-leases.md)。

```bash
~/allrice40-dev/bin/qa-instance up <任务名> --owner <线名> --card <MET卡号> [--ref <分支或提交>] [--ttl 6h] [--wait]
~/allrice40-dev/bin/qa-instance list
~/allrice40-dev/bin/qa-instance renew <任务名> [--ttl 6h]
~/allrice40-dev/bin/qa-instance down <任务名>
~/allrice40-dev/bin/smoke-test --instance <任务名> [--only <项>]
```

- **构建与租期**：从 `~/allrice40-repo` 取已提交内容（未提交先 commit，不必 push；默认 `origin/main`，本地与 origin 分叉则报错须改传 SHA），自动构建、生成执行包、建库 `allrice40_qa_<任务名>`、启服并初始化租户（公司 `QA-<任务名>`、账号 `qa-<任务名>`，按该 ref 的 `scripts/m1/rice-standard.json` 发布 Rice，不用冻结模板）。4.0 租期记在 `repositoryCreatedAt` / `repositoryExpiresAt`，默认 `6h`（支持 `6`/`6h`/`30m`/`60s`，最长 `24h`）；`renew` 从当前续期并保留创建时间。无 owner/card/租期的旧实例标为 `legacy`，不续租不自动回收，用完 down 后重建。
- **名额与等待**：3.x 与 4.0 共用 `~/allrice-qa`、`.alloc.lock`、三席与 `3200–3299`（实例记录 repo name/ID，禁旧工具 down 新实例）。满额仅回收“属本仓、租期已过且确认全进程已停”的实例，先归档日志与非凭据 `instance.json` 至 `~/allrice40-dev/qa/codex/qa-reclaimed/`（不含 creds/`.env`/plist/软链）再 down；运行中/loaded/状态未知/操作中不回收。`up --wait` 每 15 秒重查最长 24h（不持分配锁，可 Ctrl-C），对超期不可回收实例向占用方 card 提醒（跨等待者每 30 分钟最多一次，需调用进程注入 `LINEAR_API_KEY`，失败记 `.reminders/<任务>.json`）。`up` 失败仍占名额，先 `down` 再重试；`down` 停服 90s 超时或删库失败则报错不删文件。
- **访问与能力边界**：本机访问 `http://localhost:<Web 端口>` 或 SSH 端口转发，账号在 `~/allrice-qa/<任务名>/creds.json`。**实例默认关闭云端执行**（去掉 Office 导出/数据分析/对账等沙箱工具，防误伤共享 Dev 容器；云端浏览器可验；沙箱类改动在共享 Dev 验）。模型订阅复用共享 Dev 凭证目录（`ALLRICE_DSH_PLATFORM_HOME`），不复制凭证。`smoke-test --instance` 默认跑聊天/续聊/浏览器/提醒四项，并核验实例独立构建身份（不授予发布准入）。

---

## 4. M5 重测试与补测（`m5-test`）

### 4.1 常用命令

```bash
~/allrice40-dev/bin/m5-test --on m5 --wait 0 --build 'pnpm typecheck' -- --help
~/allrice40-dev/bin/m5-test --on m5 --wait 0 --build 'pnpm lint' -- --help
~/allrice40-dev/bin/m5-test [<提交>] --on m5 --db -- packages/database/src/<名字>.integration.test.ts
~/allrice40-dev/bin/m5-test --on m5 --browser -- apps/web/app/chatflow/<名字>.browser.test.ts
~/allrice40-dev/bin/m5-test --on m5 --wait 0 --build 'pnpm --filter @allrice/contracts build && node --test --test-concurrency=1 scripts/ci-integration-tests.node.test.mjs' -- --help
~/allrice40-dev/bin/m5-test status
```

- **机制说明**：只测已提交内容（默认当前 worktree HEAD，可本地临时提交不必 push）。M5 任务显式传 `--on m5`，本机定向可直接跑或用 `--on m1`。开 PR 前禁在 16G M1 跑完整回归或拆批等价全量；L3 及部署前最终 main 的完整 M5 固定 `--on m5`，不可用标待跑。禁止 `--on auto` 自动回退 M1 执行全量，禁止用 CI 替代完整 M5。`--build` 后工具仍追加 `vitest run`，仅跑构建/静态检查时传原生 `-- --help` 立即退出，**勿用 `--version`**（仍会跑测试）。`--` 后参数原样传 `vitest run`（开关照 `.github/workflows/ci.yml`）；`--db`/`--browser` 开对应开关，`-e ALLRICE_RUN_<名>=<值>` 附加开关（值仅限字母/数字/`. _ , : -`）；默认先跑 `pnpm --filter @allrice/contracts build`，`--no-build` 跳过。
- **环境与 M1 例外**：`m5-test` 仅注入上述开关、测试库变量、`ALLRICE_NATIVE_ONCE_PROBE_MODULE_BASE`、`TSX_TSCONFIG_PATH`，且 `TMPDIR` 已取 `realpath`（`m5-test` 过不代表直接跑过 `/var` 别名）。需其他环境变量的测试在自有 M1 worktree 直接跑（`--maxWorkers=1`）：`native-schedule-calendar`/`native-schedule-monthly` 主机测试、`p27-assistant-fixture`、`ALLRICE_RUN_CLOUD_INTEGRATION` 云端沙箱或 Bridge native 测试。
- **后台运行与等待**：长耗时运行 Claude/规划线用 `run_in_background`，Codex 用 `nohup … &` 并看 `~/allrice40-dev/qa/m5-test/` 日志（调用方被杀即白跑）。发现 M5 离线或开批重检前在 `MET-244` 发一次 `[M5请求]`（哪条线/做什么/预计多久），在线不等回复，离线本轮最多等 30 分钟；完整 M5 标待跑，仅定向按 §1.2 转 M1 且显式限 `--maxWorkers=1`。`--wait 3600` 只等 slot/worker/内存，不等 `load1` 或 SSH 上线，须每 3–5 分钟用 `m5-test status` 复核。

### 4.2 退出码、名额与中断恢复

| 退出码  | 含义                                                     |
| ------- | -------------------------------------------------------- |
| `0`/`1` | 测试通过 / 失败（装依赖或构建失败原因见 `done on …` 行） |
| `2`     | 参数错误                                                 |
| `3`     | M1 亦无空位                                              |
| `4`     | 显式 `--on m5` 但 M5 不可用                              |
| `5`     | 取不回 Codex 补测报告与补丁                              |
| `75`    | 测试在 M1 上被信号终止                                   |
| `124`   | 在 M1 上 20 分钟（Codex 补测 60 分钟）无输出按卡住终止   |
| `130`   | 被中断                                                   |

- **不可用与中断**：M5 不在线（SSH 5 秒超时）、推送失败、环境或测试库/Codex 不可用、严重内存压力或等 `--wait`（默认 600s）无席时，`--on m5` 打印原因并退出 4。中途断线、20 分钟无输出或被信号结束记“M5 中断”，同样无测试结论；禁止借默认 `--on auto` 在 M1 重跑全量。
- **名额与 `limits` 五键**（M5 `~/allrice-test/limits`，仅发布负责人改，调高须用户同意）：已批五键 `MEMORY_GB=64`、`WORKERS_TOTAL=32`、`WORKERS_DEFAULT=8`、`WORKERS_MAX=12`、`RUNS=4`；其余 `PG_GB=6`、`GB_PER_WORKER=2`、`CODEX_WORKERS=4`。可用 worker 取 `min((MEMORY_GB-PG_GB)/GB_PER_WORKER, WORKERS_TOTAL)` = `min((64-6)/2, 32) = 29`（以 `m5-test status` 为准，**勿把配置 32 报成可用 32**，勿为凑 32 擅改预算）。`--maxWorkers` 范围 `1–12`（受份额包装约束），拿到一半以上份额且 `load1 < 16`、内存压力正常才开新批（警告减半、严重不开）；M1 fallback 两仓共用最多 2 批，脚本上限每批 2 worker，业务线定向执行须显式限 1。
- **租约、休眠监督与 `setup`**：活租约共用 `~/allrice-dev/qa/m5-test/leases/`；M5 新批会清已释租约的遗留测试进程（不碰用户终端），无其他运行时清测试库遗留 schema/库。M5 合盖后 M1 约 1–1.5 分钟察觉；固定 `--on m5` 时记录中断并退出。M5 唤醒若单调时钟休眠超 30 秒，监督进程立即终止该轮并记 `~/allrice-test/stopped.log`（运行中睡过结果一律不算）。环境由发布负责人空闲时跑 `m5-test setup` 维护，他人见“没配好”记 MET 通知发布负责人。

### 4.3 `m5-test codex` 补测

```bash
~/allrice40-dev/bin/m5-test codex <PR头提交> --on m5 --model gpt-6.2-sol --db -o ~/allrice40-dev/qa/codex/<任务名>-test.md -- "<测试说明>"
~/allrice40-dev/bin/m5-test codex <PR头提交> --on m1 --model gpt-6.2-sol --db --browser --full-access -o ~/allrice40-dev/qa/codex/<任务名>-test.md -- "<测试说明>"
```

- 补测说明须写清 MET/PR、验证行为与边界、可用资源（已设 `ALLRICE_TEST_DATABASE_URL`）、**只改测试不改产品代码、不 commit、不 push**；产出报告与 `<任务名>-test.patch`（含新文件），由作者收取并经独立复核。长说明经 stdin 传入（`< <说明文件>`），**严禁写入密码或令牌**。补测内直接跑 `pnpm exec vitest run`（M1 加 `--maxWorkers=1`），勿再调 `m5-test`。
- **权限与沙箱**：浏览器测试需 `--full-access`（Chrome 在 Codex 沙箱起不来），默认在 M1 跑；上 M5 给 `--full-access --on m5` 须用户明确同意，M5 带 `--browser` 不带 `--full-access` 会被拒绝；用 QA 实例或 Dev 测试账号加 `--on m1`。M5 补测采用 `workspace-write` + `network_access=true`、`allow_login_shell=false`、`HOME=~/allrice-test/home`、`--ephemeral`（不留记录到用户 `~/.codex`）。

---

## 5. 会话派活、复核、只读看护与 Dot 边界

- **`codex exec` 必须显式传 `-m`**（避免默认配置模型不可用报 `model_not_found`）：
  ```bash
  # 实施（gpt-6.2-sol max，独立 worktree；先复用原树，不在才从已推分支重建）
  ~/.local/bin/codex exec -C ~/allrice40-worktrees/<任务名> -m gpt-6.2-sol -c model_reasoning_effort=max -s danger-full-access -o ~/allrice40-dev/qa/codex/<任务名>-impl-<轮次>.md "<任务说明>" </dev/null

  # 线内独立复核（L2/L3 用 xhigh；L0 测试/CI、门禁及 L1 默认 high）
  ~/.local/bin/codex exec -C ~/allrice40-worktrees/<任务名> --model gpt-6.3-astra -c model_reasoning_effort=xhigh --sandbox read-only -o <结果文件> "<需求、范围、依据、基线与 exact SHA>" </dev/null

  # 线上只读诊断（gpt-6.2-sol max，不改代码和数据）
  ~/.local/bin/codex exec -C ~/allrice40-repo -m gpt-6.2-sol -c model_reasoning_effort=max -s read-only -o ~/allrice40-dev/qa/codex/diagnose-$(date +%m%d-%H%M).md "<只读诊断说明>" </dev/null
  ```
  - `-s danger-full-access` 仅给明确授权的实现或需跑测试任务（M1 上 `workspace-write` 连不上本机 PG/git 元数据/网络）；复核与诊断保持 `-s read-only`。派活方负责收取结果，不把子任务写的“等待”当后台继续。
- **Desktop 业务线程**：已授权的业务 PR 线程走 Codex Desktop 现有 `/Users/snow/.codex/app-server-control/app-server-control.sock`，`serviceName: "codex_desktop"`，启动/恢复固定 `cwd: "/Users/snow"`，业务实施 `gpt-6.2-sol`、`max`。复用任务的已授权线程，在任务说明中给确切 worktree，Git/测试指定该目录。socket 权限仅限用户授权的业务线程与看护，禁读改 `~/.codex` 配置或会话文件。禁自动归档或删除桌面线程，禁在桌面侧栏另开独审/盲审；在线内走上方只读 Astra，提供 exact SHA 与需求，勿传作者结论或测试报告。
- **`codex queue`**：规划线经 SSH 用 `codex queue --thread <会话UUID或确切名称> --message <内容>` 转发用户已批指令（同事项合并一条，并告知用户发给谁与内容；排队回执不等于已执行）。
- **M5 只读看护（`allrice-watch`）**：`~/.local/share/allrice-watch/allrice-watch` 由 launchd 每 5 分钟采集 PR、main CI、Dev 健康/版本、公网地址与 Codex session 状态；关机/睡眠时不采（PR/CI/结果事后补，Dev/公网变化靠 TG 告警）；不读 Linear（开会话后另查 `MET-244`）。
- **Dot 通知边界**：云端 Dot 只向用户推送 PR/CI/Dev 变化、卡片评论与进度摘要（时间见 `MET-240`）；不查 Codex 空闲、不 SSH M1、不读 `~/.codex`、不写 M1/M5、不发指令、不建 webhook、不加 M5 放行规则；Linear 写入仅限 `MET-244`（仅沟通通道，绝非指令或批准来源）。
- **CI 首败与复跑**：按 run ID、head SHA、checkout tree、attempt 留首次原件。明确外部基础设施故障才可用 `gh run rerun <run-id> --repo semiok/allrice-vm` 整次诊断。部分 `--failed` 可能缺 `ci-build-inputs-${attempt}` 等新 attempt 产物；严禁部分重跑、编辑 PR 标题/正文触发、空提交等洗绿。诊断复跑单列，首绿豁免须用户同意。
- **后台等待（`wake-when`）**：详见 [wake-when.md](wake-when.md)。沿用旧已安装 `wake-when` 等新仓 CI 时，须在 `gh run watch` 内显式传 `--repo semiok/allrice-vm --interval 60`（新候选亦支持同义顶层参数并拒绝冲突）。
