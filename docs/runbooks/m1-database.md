# M1 处置手册 5：数据库不可用

对应告警：`postgres`（数据库不可用）、`backup`（每日备份异常）。总览见 [m1-monitor.md](m1-monitor.md)。

## 影响

4.0 的独立 PostgreSQL 17（本机 5434，`allrice40_dev`）挂了，Web 和 Worker 全部不可用，告警里通常同时有 `web`、`worker`。数据库不可用时，监控不判断业务巡检和订阅（保持原状），告警写不进事件表的会先存本地，恢复后补写。

## 第一步

```bash
/opt/homebrew/bin/pg_isready -h 127.0.0.1 -p 5434
tail -50 ~/allrice40-dev/.local/postgres/server.log
df -h ~                       # 磁盘满是最常见的原因之一
```

## 处理

1. **服务停了**：由发布负责人按 4.0 部署交接记录启动独立 5434 集群，等 `pg_isready -h 127.0.0.1 -p 5434` 返回 accepting connections。
2. **起不来**：看日志里的 `FATAL`/`PANIC`。磁盘满先按 [m1-disk-space.md](m1-disk-space.md) 腾空间；有 `postmaster.pid` 残留且确认没有 postgres 进程（`pgrep -l postgres`）时才删它。不要删数据目录里的任何别的文件，不要 `pg_resetwal`。
3. **连接数用满**（日志 `too many clients`）：`select application_name, state, count(*) from pg_stat_activity group by 1,2 order by 3 desc` 看是谁，通常是卡住的测试；只停自己的。
4. 数据库恢复后，Web 和 Worker 通常自己重连；就绪接口仍不 ready 时，由发布负责人重启（`deploy-lock run`）。**数据库断开过之后，单次定时控制器可能停在 `blocked`**（就绪接口 503、`detail: native_once_blocked`），它不会自己恢复，要重启 Worker，见 [m1-worker-crash.md](m1-worker-crash.md#定时控制器卡住)。Worker 运行中数据库被停掉时，它多半来不及写下定时分区的关闭证明：重启后的 Worker 一直 `cold`、照样 ready，监控报 `scheduler_takeover`，按 [手册 8“接管被拒”](m1-schedule-not-fired.md#接管被拒)恢复。重启 Worker 之后一律跑 `~/allrice40-dev/bin/smoke-test --dev --only reminder`。
5. 数据坏了需要恢复备份，或者迁移之后要退回迁移前：见下面的[恢复备份或迁移前快照](#恢复备份或迁移前快照)。

## 恢复备份或迁移前快照

只由发布负责人做，先问用户：备份或快照之后写进 Dev 的数据都会丢。两种来源格式相同，恢复步骤只有这一套：

**自动恢复或 `--recover` 被迁移、日志契约门禁拒绝时，服务保持停止，两个 plist 会移到 `~/allrice40-dev/qa/deploy-disabled/`**，下次登录或重启不会再从 LaunchAgents 拉起旧版本；原始恢复副本仍在 `~/allrice40-dev/qa/deploy-inflight/`。若脚本提示移动失败，发布负责人须先把残留 plist 移出 LaunchAgents，再注销或重启。显式 `--rollback` 在停服前被拒绝时，当前服务和 plist 不变。

恢复快照后运行 `~/allrice40-dev/bin/deploy-dev --release-manager --recover`。工具检查保存的 4.0 发布版本，放回原始 plist，启动并核对版本。若选择往前修，先把 `~/allrice40-dev/qa/deploy-inflight` 移到另一个位置保留现场，**保留 `deploy-disabled`**。确认两个停放的 plist 指向同一已封存 4.0 发布，再用 `~/allrice40-dev/bin/deploy-dev --release-manager --ref <修好的提交>`。若停放配置指向不同发布，先用一致的保留副本和匹配的快照恢复，再继续发布。

停放时 `--status` 会明确显示 `PARKED`；重试停放的同一提交也会重新部署，无需加 `--force`。往前修成功后不会把停放版本设为默认回滚目标，部署记录的 `from*` 仍保留实际配置来源。`qa-instance`、`schedule-recover`、`backup-daily`、`cloud-autostart` 和 `smoke-test --dev` 都可读取停放配置；读取配置不会恢复 Dev 登录项，未加载的 Worker 也不会被 `schedule-recover` 拉起。停放期间不要退回不认识 `deploy-disabled` 的旧工具；先用当前工具完成恢复或往前修。

| 来源                                                                                              | 位置                                                                                                                                                          | 说明                                                                                                       |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| 每日备份（04:00，保留 7 天）                                                                      | `~/allrice40-backups/db/allrice40_dev-<日期>.sql.gz`、`~/allrice40-backups/files/<日期>/`                                                                     | Dev 运行时做的，数据库和文件不是同一时刻，恢复后以数据库为准                                               |
| 迁移前快照（`deploy-dev` 在候选版本带未执行的迁移、或加了 `--force-snapshot` 时做，保留最近两份） | `~/allrice40-dev/qa/pre-migrate/<发布名>/`：`allrice40_dev.sql.gz`、状态目录（`storage`、`dsh-runtime-m1` 等）、`env`、迁移前的 `web.plist` 和 `worker.plist` | 两个服务都停着时做的，数据库和文件是同一时刻。数据库和状态目录要一起恢复，否则日志和库里的契约高水位对不上 |

下面 `$S` 是快照目录，`$T` 是当前时间，只用数字和下划线（它会成为库名的一部分），例如 `20261027_0930`。用每日备份时，导出文件换成 `~/allrice40-backups/db/allrice40_dev-<日期>.sql.gz`，状态目录和 launchd 文件在 `~/allrice40-backups/files/<日期>/`。

1. 先恢复到一个新库核对，不动 Dev。根据**备份时数据库是否已经应用 `0225_function_search_path.sql`**选择下面一种方式；当前代码版本不能改变旧备份内的函数定义。

   `backup-daily` 和 `deploy-dev` 的迁移前快照都是 `pg_dump -Fp` 生成的 plain SQL，再用 gzip 压缩。先解压并检查迁移登记行；下面输出 `1` 表示备份包含 0225，输出 `0`（grep 退出码 1）按旧备份处理。**首次部署 0225 时自动生成的迁移前快照还没有应用 0225，必须走“0225 之前”的旧办法。**

   ```bash
   export S=<快照目录> T=<时间>
   umask 077
   gunzip -c "$S/allrice40_dev.sql.gz" > "$S/restore-original.sql"
   # 若来源是 custom 格式，用下一行代替 gunzip 来检查登记记录：
   # pg_restore --no-owner --no-privileges --file="$S/restore-original.sql" <备份.dump>
   grep -c '^0225_function_search_path\.sql[[:space:]]' "$S/restore-original.sql"
   ```

   **0225 之后的备份**：迁移只为 CHECK 恢复求值所需的五个函数固定了函数级 `search_path = pg_catalog, public`；标准恢复清空会话 search_path 后仍可求值 CHECK。plain SQL 直接用 `psql` 恢复，不改 dump、不禁用触发器或约束、不跳过表：

   ```bash
   createdb -h 127.0.0.1 -p 5434 "allrice40_dev_restore_$T"
   psql -h 127.0.0.1 -p 5434 -X -q -v ON_ERROR_STOP=1 -d "allrice40_dev_restore_$T" -f "$S/restore-original.sql"
   # 若来源是 custom 格式，也可用下一行代替 psql，直接恢复原归档：
   # pg_restore -h 127.0.0.1 -p 5434 --exit-on-error --no-owner --no-privileges --dbname="allrice40_dev_restore_$T" <0225之后.dump>
   psql -h 127.0.0.1 -p 5434 -X "allrice40_dev_restore_$T" -c 'select count(*), max(name) from allrice_schema_migrations'
   ```

   **0225 之前的旧备份**：仍按下面的头部改写办法恢复。0207 的 `allrice_native_calendar_control_valid` 和 0208 的会话快照校验等函数依赖会话 search_path；标准恢复会在 COPY 的 CHECK 求值时报函数不存在。B2 第 13 步已验证恢复时需要 `public, pg_catalog`：先生成 SQL，**只替换 dump 头部完整的一行** `SELECT pg_catalog.set_config('search_path', '', false);`，再用 `psql -X -v ON_ERROR_STOP=1 -f` 执行；不禁用触发器、约束或跳过表。**不能全局替换**：COPY 业务正文和函数体也可能包含相同文字，改写后仍可能是合法 SQL/JSON，`ON_ERROR_STOP` 不会发现数据已被改变。下面只扫描由注释、空行、`SET` 和 `\restrict` 组成的头部，遇到第一个其他语句（包括 CREATE / COPY）就停止；断言头部恰好有一条目标语句后才写文件，其余字节原样复制。

   ```bash
   # 使用上面已解压的原始 SQL；S、T 已 export，后面的持锁 shell 也会用到。
   python3 - "$S/restore-original.sql" "$S/restore-public.sql" <<'PY'
   import re
   import shutil
   import sys

   old = b"SELECT pg_catalog.set_config('search_path', '', false);"
   new = b"SELECT pg_catalog.set_config('search_path', 'public, pg_catalog', false);"
   with open(sys.argv[1], 'rb') as source:
       header, matches = [], []
       for line in source:
           header.append(line)
           statement = line.rstrip(b'\r\n')
           if statement == old:
               matches.append(len(header) - 1)
           elif not (not statement.strip() or statement.startswith(b'--') or
                     re.fullmatch(rb'SET [a-z_]+ = [^;\r\n]+;|\\restrict [A-Za-z0-9]+', statement)):
               break
       if len(matches) != 1:
           raise SystemExit(f'Expected exactly one search_path statement in dump header, found {len(matches)}; stop and inspect')
       i = matches[0]
       header[i] = new + header[i][len(old):]
       with open(sys.argv[2], 'wb') as target:
           target.writelines(header)
           shutil.copyfileobj(source, target)
   PY
   diff -u "$S/restore-original.sql" "$S/restore-public.sql"   # 差异只能是上述 search_path
   createdb -h 127.0.0.1 -p 5434 "allrice40_dev_restore_$T"
   psql -h 127.0.0.1 -p 5434 -X -q -v ON_ERROR_STOP=1 -d "allrice40_dev_restore_$T" -f "$S/restore-public.sql"
   psql -h 127.0.0.1 -p 5434 -X "allrice40_dev_restore_$T" -c 'select count(*), max(name) from allrice_schema_migrations'
   ```

2. 决定切换后，在持部署锁的 shell 里做（在第 1 步那个 shell 里运行 `~/allrice40-dev/bin/deploy-lock run restore -- /bin/bash`，`S`、`T` 才会带进去）：
   1. 先确认变量和恢复库都在，没打出 `ok` 就停下，什么都别动（否则下面的改名会把 `allrice40_dev` 改走却换不回来）：

      ```bash
      [ -n "${S:-}" ] && [ -n "${T:-}" ] && [ -d "$S" ] \
        && [ "$(psql -h 127.0.0.1 -p 5434 -X -Atc "select count(*) from pg_database where datname = 'allrice40_dev_restore_$T'" postgres)" = 1 ] && echo ok
      ```

   2. 停 Web 和 Worker（`launchctl bootout gui/$(id -u)/ai.bplabs.allrice40-dev-web`，Worker 同理），Worker 要等进程退完（做法见下面“重启或停库”第 1 步）。
   3. 改名换库，原库保留下来查原因、不删。巡检每 4 分钟连一次库，所以先断开连接再改名；改名报 `is being accessed by other users` 就把这两句重跑一次：

      ```bash
      psql -h 127.0.0.1 -p 5434 -X postgres -c "select pg_terminate_backend(pid) from pg_stat_activity where datname = 'allrice40_dev' and pid <> pg_backend_pid()"
      psql -h 127.0.0.1 -p 5434 -X postgres -c "alter database allrice40_dev rename to allrice40_dev_failed_$T"
      psql -h 127.0.0.1 -p 5434 -X postgres -c "alter database allrice40_dev_restore_$T rename to allrice40_dev"
      ```

   4. 状态目录：`~/allrice40-dev/.local/` 里和 `$S` 同名的目录先改名保留（`mv storage storage.failed-$T`），再从 `$S` 拷回（快照用 `cp -c -pR`，每日备份用 `rsync -a`）。Web 和 Worker 的 launchd 环境都须把 `ALLRICE_STORAGE_ROOT` 指向这个根下的 `storage`。Worker 的 `ALLRICE_EXECUTION_ROOT`、`ALLRICE_DSH_RUNTIME_ROOT`、`ALLRICE_DSH_PLATFORM_HOME` 分别指向同根下的 `executions`、`dsh-runtime-m1`、`dsh-platform`。这些路径须以绝对路径写在 plist 内。定时控制器以生效的 `ALLRICE_NATIVE_ONCE_ENABLED` 和 `ALLRICE_NATIVE_RECURRING_ENABLED` 判定。启用的控制器从对应 `REFERENCE` 取得 `stateRoot`，分别使用同根下的 `native-once-control-m1` 与 `native-recurring-control-m1`。从 `.env` 读取时填写字面值，plist 优先。**`dsh-platform` 默认不拷回**：它是模型订阅凭证，4.0 验收实例也在用，Dev 停着时它们可能刷新过 token，拷回旧的会让订阅失效；只有凭证本身坏了才恢复它。`bridge`、`project-preview`、`quality-evidence`、`repository-baselines` 不在快照和备份里，不动（它们会比恢复后的数据库新）。`env` 只在 `.env` 被改过时才拷回。
   5. 起服务：`~/allrice40-dev/qa/deploy-inflight/` 还在（部署没走完）时，退出这个 shell，运行 `~/allrice40-dev/bin/deploy-dev --release-manager --recover`，它会放回保存的 launchd 文件、起旧版本并核对。否则把 `$S` 里的 `web.plist`、`worker.plist` 拷回 `~/Library/LaunchAgents/`（文件名 `ai.bplabs.allrice40-dev-web.plist`、`-worker.plist`），先起 Worker 再起 Web（`launchctl bootstrap gui/$(id -u) <plist>`），等两个就绪接口都报 ready。两份 plist 须指向同一已封存 4.0 发布。快照按新版本命名，里面的 plist 却指向部署之前的发布目录。拷回前先确认 `WorkingDirectory` 还在，如已清理，用 `~/allrice40-dev/bin/deploy-dev` 重新部署那个版本。

3. `deploy-dev --status` 看两个服务的版本，跑 `~/allrice40-dev/bin/smoke-test --dev`；在 MET 卡上记下恢复到了哪个时刻、丢了哪段时间的数据。手工恢复后 `~/allrice40-dev/qa/.previous-release` 和 `deploys.jsonl` 不会自动更新：下一次回滚要用 `--rollback <发布目录>` 指定目标。

## 重启或停库

只由发布负责人做，持部署锁（`deploy-lock run <任务> -- …`），先在 MET 卡上说一声。

**先停 Worker，再动数据库；先起数据库，再起 Worker**（MET-210 #3：10-25 23:25 数据库在 Worker 运行时停掉，定时分区没有关闭证明，之后 12 小时没有任何定时任务触发）。Worker 正常退出时才会关掉两个定时分区、写下关闭证明。整个过程在一个持部署锁的 shell 里做，中间不会有部署插进来启动 Worker，监控也按维护处理（最长 45 分钟）：

```bash
~/allrice40-dev/bin/deploy-lock run pg-maint -- /bin/bash
```

在这个 shell 里依次（这里不能再用 `deploy-lock run` 和 `schedule-recover --execute`：锁已经被自己占着）：

1. 正常停 Worker（Web 不用停）。`bootout` 立刻返回，进程要几秒才退完，等到最后一行没有输出：

   ```bash
   W=ai.bplabs.allrice40-dev-worker
   /bin/launchctl bootout gui/$(id -u)/$W
   for i in $(seq 90); do pgrep -qf 'allrice40-dev/.env .*apps/worker' || break; sleep 1; done; pgrep -fl 'allrice40-dev/.env .*apps/worker'
   ```

2. 确认两个分区都已凭关闭证明关好：只读检查，两行都应是 `closed, ok`（Worker 刚停完时可能显示租约还没到期、退出码 4：等到提示的时间再看）：

   ```bash
   ~/allrice40-dev/bin/schedule-recover --dev
   ```

   有 `ORPHAN` 就先别动数据库：`exit` 退出这个 shell，按[手册 8“接管被拒”](m1-schedule-not-fired.md#接管被拒)恢复（Worker 停着时它不会替你启动 Worker），再从第 1 步重来，这时第 2 步会显示 `closed, ok`。

3. 按下面的做法重启或停库，等 `pg_isready -h 127.0.0.1 -p 5434` 返回 accepting connections。
4. 再起 Worker，等两个控制器变成 `active`（旧进程没退完时 `bootstrap` 会报 `5: Input/output error`）：

   ```bash
   /bin/launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/$W.plist && /bin/launchctl kickstart gui/$(id -u)/$W
   curl -s -m 5 http://127.0.0.1:3312/health/ready | /usr/bin/python3 -c 'import json,sys; d=json.load(sys.stdin); print(d["status"], d["nativeOnceControl"]["state"], d["nativeRecurringControl"]["state"])'
   ```

5. `exit` 退出 shell、释放锁，再跑提醒冒烟（**每次重启 Worker 之后都跑**：看到 `cold` 不等于正常，10-25 就是这样拖了 12 小时）：`~/allrice40-dev/bin/smoke-test --dev --only reminder`。

按 4.0 部署交接记录核对独立集群的 launchd 名称和数据目录，再停启该集群。保留现有 5432 Homebrew PostgreSQL 进程。

- 重启后看 Worker 就绪接口；`native_once_blocked` 就重启 Worker（见上面第 4 条），控制器一直 `cold` 见手册 8“接管被拒”。

## 资源耗尽

告警 `business.pg_resources`：日志里出现 `out of shared memory`（锁表满）或连接数用满。锁表是整个实例共用的，任何一个库把它挤满（例如多个会话同时跑数据库集成测试），共享 Dev 的普通查询也会失败。

```bash
grep -E "out of shared memory|too many clients" ~/allrice40-dev/.local/postgres/server.log | tail -20   # 每行带库名
/opt/homebrew/bin/psql -h 127.0.0.1 -p 5434 -At postgres -c "select datname, count(*) from pg_locks l join pg_database d on d.oid = l.database group by 1 order by 2 desc"
/opt/homebrew/bin/psql -h 127.0.0.1 -p 5434 -At postgres -c "select datname, application_name, state, count(*) from pg_stat_activity group by 1,2,3 order by 4 desc"
```

如果占用来自 `allrice40_qa_*`，停止自己的测试，联系其他任务的负责人处理其占用。调整独立集群的 `max_locks_per_transaction` 须由发布负责人安排重启。

## 账号 Worker 的 PG 读连接预算

同一主库、数据库角色和端点共用 `ALLRICE_ACCOUNT_PG_READER_WORKERS`。它是最多四个唯一读连接所有者 UUID 的逗号分隔名单。每个 Worker 用 `ALLRICE_ACCOUNT_PG_READER_OWNER` 标识自己的独占部署槽位。程序将主库读写池的四个名额分给名单内的槽位，把专用只读池的一个名额交给排序第一的槽位。名单内没有专用只读份额的 Worker 通过既有通用短读池取得账户 Host 的只读 SQL 快照，适用于正常挂接与普通库存。冻结采样使用既有独占读取。

M1 发布脚本和单 Worker Compose 配置分配整份预算。多 Worker 部署使用同一名单，每个 owner 的继任实例使用同一存储目录。Worker 持内核文件锁独占该 owner，并在 `ALLRICE_STORAGE_ROOT/.account-pg-readers/` 保留启动和退役凭据。短读调用者取消时立即离开尚在建连的等待，由读池继续确认启动或退役。正常关闭在查询确认结束、退役时限届满后清除本进程的退役凭据。

异常退出后，继任 Worker 核对原数据库、角色和 PostgreSQL 服务端，并检查 `allrice-<所有者 UUID>-admission-binding` 与 `allrice-<所有者 UUID>-account-dedicated` 均已退出。M1 上未确认的启动还须通过同一 `127.0.0.1` 直连端口的接收队列与认证进程核验。满足全部条件后，程序以 `.retired-*` 名称保留原回执并原子启用新回执。

`ACCOUNT_PG_READER_PREDECESSOR_ACTIVE` 表示前任仍持有 owner 或旧 backend 仍在。`ACCOUNT_PG_READER_PREDECESSOR_UNCONFIRMED` 表示原身份、前任退出或上游退役仍缺证据。存在代理、非本机上游、原身份变更或延迟建连无法排除时，保留回执与容量隔离。变更名单、迁移存储或人工解除隔离前，沿发布排空流程核实原 Worker 与原端点（含代理上游）的退出证据，再归档。

## 每日备份

`backup` 告警：launchd `ai.bplabs.allrice40-dev-backup` 每天 04:00 跑 `~/allrice40-dev/bin/backup-daily`。

```bash
tail -20 ~/allrice40-backups/logs/backup.err.log
tail -5 ~/allrice40-backups/logs/backup.log
launchctl print gui/$(id -u)/ai.bplabs.allrice40-dev-backup | grep -E "state|last exit"
ls -la ~/allrice40-backups/db | tail -3
```

常见原因：数据库当时不可用、磁盘满、M1 睡眠错过时间点（launchd 唤醒后会补跑）。修好原因后可以手动补一次：`~/allrice40-dev/bin/backup-daily`（会覆盖当天的备份，不影响服务）。

## 确认恢复

```bash
~/allrice40-dev/bin/monitor run --dry-run | grep -E "postgres|backup|business"
~/allrice40-dev/bin/smoke-test --dev --only chat
```
