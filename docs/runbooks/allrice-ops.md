# AllRice 独享宿主机运维

`allrice-ops` 面向一台独享安装。正式服务使用 V2 发布包和目标机签署的安装封签。M1 日常开发继续使用现有的 `deploy-dev` 与 V1 构建身份。

## 离线制品

在与目标一致的 ARM64 构建机上编译 Web、Worker、DB CLI 和两个 DSH Web profile。用干净的提交和锁定依赖生成制品。制造机准备以下输入目录。

- `native/node/bin/node`、`native/bin/msb`、`native/bin/agentd` 与平台的 `native/lib/libkrunfw.so` 或 `libkrunfw.5.dylib`。
- `guest/oci`、`guest/cache/<manifest-sha256>`、`guest/runtime/<disk-sha256>`、`guest/volumes/empty-work.ext4` 与 `guest/volumes/.mount-probe/<sha256>/volume.ext4`。保留运行时磁盘与工作盘模板的只读模式。
- `browsers` 内放入随 Worker 锁定的 Playwright Chromium 及 headless shell。`system` 内放入目标平台的基础系统依赖。另提供 SBOM 和第三方声明。
- 科研介质的每块卷位于 `<artifactId>/<sha256>/volume.ext4`。介质随独立封签保存在以 64 位十六进制摘要命名的目录。

```sh
node scripts/ops/release.mjs seal-media /absolute/media-input /absolute/manufacturing-key.pem
node scripts/ops/release.mjs manufacture /absolute/new-bundle /absolute/asset-input /absolute/manufacturing-key.pem sha256:<media-digest>
node scripts/ops/release.mjs verify /absolute/new-bundle /absolute/manufacturing-trust.pem
```

安装机配置制造公钥与独立的实例签名密钥。将经可信渠道取到的运维程序及其编译依赖安装到管理员所有的工具目录，服务从该目录调用启动器。客户侧使用签名发布包中的 Node 和 DB CLI。科研包启用时，`ALLRICE_MATERIALS_MEDIA_ROOT` 与 Host 的 `industryArtifactRoot` 指向同一个已验签的介质目录。

## 安装配置

在新建的管理员所有数据根放置 `site.json`。其中 `installation` 承载 UUID、`cloud` 或 `onprem`、宿主平台、Portal、VM 容量预算、管理员邮箱集合及能力清单。双域使用 `{mode:"split",employeeOrigin,adminOrigin}`，单域使用 `{mode:"single",origin}`。URL 必须是准确的 HTTPS origin。来宾资源从发布包复制到安装根的 `guest-artifacts/<64 位十六进制摘要>`。Host 的工作模板、探针和 OCI 私有缓存来源使用该稳定目录。单域的员工入口为 `/login`，平台管理员入口为 `/login?view=admin`。

`site.json` 包含 `servicePrefix`、`workerUser`、`webUser`、`workerUid`、`runtimeGid`、`operatorNode`、`environmentFile`、`releasePublicKey`、`instancePublicKey`、`instancePrivateKey`、`databaseAdminUrlFile`、`maintenanceTokenFile`、`scheduleRoot`、`tar` 和 `age`。路径均为规范绝对路径。备份配置使用 `backupRecipient`、`backupKeyRecipient`，恢复端另配 `backupSourcePublicKey`、`backupIdentityFile`、`backupKeyIdentityFile`。两个备份密钥分权保管。

`environmentFile` 是管理员私有 JSON 键值表。配置专属 PG 连接、Web 与 Worker 端口、对象存储、DSH 运行目录以及执行目录。首次安装每个发布时，运维工具把环境和配置保存在该发布的实例目录，回滚使用对应发布保存的值。发版前核对数据库和持久数据根属于同一安装。初始化使用 `ALLRICE_BOOTSTRAP_ADMIN_USERNAME`、`ALLRICE_BOOTSTRAP_ADMIN_EMAIL`、`ALLRICE_BOOTSTRAP_ADMIN_PASSWORD_FILE` 创建控制面账号。配置 TLS 反代，保留外部 Host 和 WebSocket 升级头，关闭 SSE 缓冲。Worker 和 Web 对反代仅监听 loopback。启用项目预览时需要独立预览域。

默认 Linux 安装需 ARM64 KVM、cryptsetup、XFS、e2fsprogs、sudo 和已安装的 PostgreSQL 17 + pgvector。安装管理员所有的 `/usr/local/libexec/allrice-storage-linux`，在管理员所有的 `/etc/allrice/storage.json` 配置 `diskRoot`、`workerUid`、`workerGid`、`capacityGiB`，只授权 Worker 用户以 sudo 调用该程序。服务用户需能打开 KVM。存储辅助进程与 VM 运行在同一 mount namespace。Worker 的同一 sudo 辅助程序也用于只读核验本机 PostgreSQL 的监听与 postmaster 身份。该动作只返回与已认证 backend 匹配的进程身份，不读取或返回进程环境和数据库内容。

## Linux ARM64 单公司免 KVM

在 `site.json` 的 `installation` 中显式配置 `"accountGuestRuntime": "single-company-namespaces"`。安装签名覆盖该字段，默认值为 `hardware-virtualization`。本模式使用 Ubuntu 24.04 的 cgroup v2、支持 idmapped mount 和 seccomp 的 runc 1.3，以及 AppArmor、bubblewrap、ACL 和常规 LUKS/XFS 工具。每个账号独享 mount、user、PID、IPC、UTS、network 和 cgroup namespace。Guest 网络只有 loopback，Worker 通过受管 Unix socket 提供出口，并在宿主 loopback 暴露受管端口。

在 Linux ARM64 发布构建机运行 `bash scripts/person-vm-image/build-namespace-agentd.sh <新目录>`，将产出的 `allrice-namespace-agentd` 放入发布资产的 `native/bin/`。在 Host 配置的 `native.namespaceAgentd` 中填写已签名发布里的可执行文件路径和 `sha256:` 校验和。继续配置签名的 OCI flat cache、DSH ext4 运行盘和账号 work disk。免 KVM 的 `egress.guestGatewayAddress` 为 `127.0.0.1`，`egress.listenAddress` 指向宿主现有受管出口监听地址。

按现有存储辅助程序的方式安装发布内 `scripts/ops/allrice-account-namespace` 至 `/usr/local/libexec/allrice-account-namespace`，只授权 Worker 账号以 sudo 调用。将发布中的同名 `.apparmor` 安装至 `/etc/apparmor.d/allrice-account-namespace`，以管理员身份加载 `apparmor_parser -r /etc/apparmor.d/allrice-account-namespace`。在管理员持有的 `/etc/allrice/storage.json` 内增加 `accountGuestNamespace` 对象，其中 `apparmorProfile` 取 `allrice-account-namespace`，`uidBase` 起算的 262144 个 UID/GID 须由该安装预留，`artifactRoots` 列出本安装的管理员所有发布目录、保留 Guest 制品目录及行业制品目录，`maximumMemoryMiB` 取该安装允许的单 Guest 上限。系统盘临时副本随账号加密盘挂载，停止 Guest 后回收。

首次初始化需要在私有 `environmentFile` 提供 `ALLRICE_BOOTSTRAP_ORG_SLUG` 和 `ALLRICE_BOOTSTRAP_ORG_NAME`。该公司与默认工作区承载已配置平台管理员的控制台登录。数据库用唯一索引将所有企业记录限制为一行，包含归档记录。Worker 和 `doctor` 分别验证企业数量与索引状态。已有两条企业记录的数据库返回 `OPS_SINGLE_COMPANY_MULTIPLE_ORGANIZATIONS`，缺少约束返回 `OPS_SINGLE_COMPANY_DATABASE_LOCK_MISSING`。安装模式随磁盘格式和数据库锁固定，常规发版或回滚要求同一模式。

免 KVM 初版支持沿用同一组签名 Guest 制品的本机发版、回滚与普通备份。DSH 运行盘换代需要适配免 KVM 重签流程。异机接管需要适配免 KVM 的保留磁盘格式，`restore` 和 `backup --retire-source` 会在接管或退役前返回 `OPS_ACCOUNT_NAMESPACE_DISASTER_RECOVERY_UNAVAILABLE`。

## 六个动作

```sh
allrice-ops --root /absolute/site init --bundle /absolute/bundle --host-config /absolute/host.json
allrice-ops --root /absolute/site deploy --bundle /absolute/candidate --host-config /absolute/candidate-host.json
allrice-ops --root /absolute/site rollback
allrice-ops --root /absolute/site backup --destination /absolute/new-backup
allrice-ops --root /absolute/new-site restore --bundle /absolute/bundle --host-config /absolute/new-host.json --source /absolute/backup
allrice-ops --root /absolute/site doctor
```

发版先关闭准入，再向已核对 PID 和 boot ID 的 Worker 领取排空回执。候选通过迁移兼容、物理退出、调度交接及双服务健康核验后开放准入。收到同一 Worker 的 Journal 与调度准入确认后，操作才记为完成。若开闸后确认中断，用相同参数重试原动作，运维工具会继续核验当前发布。回滚仍须通过迁移和 Journal 契约门禁。

`backup` 在停写后固化数据库、账号盘与库存、对象存储、运行目录、调度和独立封装的密钥。异机交接先从空目标安装的 `doctor` 输出中保存 `restoreTarget` 对象，再在源机执行 `backup --retire-source --restore-target /absolute/target.json`。源机将该目标写入有签名的退役回执，目标机在导入前按回执登记唯一接管。目标端使用同宿主格式、相同的服务 UID/GID、专用空库和隔离数据根。恢复保留原账号和 VM 标识，重绑实际磁盘身份。恢复前后核对同一发布摘要、调度摘要与数据库加密密钥。

普通灾备备份需要独立的接管授权。先在故障处置系统中对源安装执行持久隔离并记录凭据，确保源机重启或故障转移后也无法恢复写入。目标站点在 `site.json` 配置独立的 `disasterRecoveryPublicKey`。离线接管签名方把以下字段写入授权目录的 `authorization.json`。

- `version: 1` 和 `kind: "allrice-disaster-restore"`
- `backupDigest` 为备份原始 `backup.json` 文件的 `sha256:` 摘要
- `sourceInstallationId` 为备份中的安装 ID，`restoreTarget` 为目标机 `doctor` 输出的接管对象
- `sourceFenceReference` 为源安装持久隔离凭据的编号
- 如备份缺少源布局，可由接管签名方补充核实后的 `sourceLayout`。恢复包必须包含与备份匹配的发布版本，并通过 `allrice-restore-rebind-v4` 执行器协议核验。需要移动 DSH 描述符或运行盘候选文件时，源布局必须包含对应的签名制品证明。存量原生 VM 还需要源机签名的 Microsandbox 路径和根盘规格。长期停机的 VM 可保留同一源安装历史发布的二进制路径，恢复时统一重绑到目标发布

使用已验证发布包的 `node scripts/ops/release.mjs seal-disaster-restore /absolute/authorization /absolute/recovery-private-key.pem` 生成授权，然后在 `restore` 命令追加 `--disaster-authorization /absolute/authorization`。同一备份只应签发给一个目标安装。若恢复中断，重试完全相同的 `restore` 命令。恢复使用原操作 UUID，核对 PG 导入标记、目录 inode 和每个 VM 的重签阶段后继续。若服务已启动但准入仍关闭，恢复会停止候选服务并逐盘只读复核，再重新尝试放行。PG 恢复账号需能创建暂存库并将其改名为目标库。全局 Native Once 和 Recurring 控制分区的绝对 `stateRoot` 属于既有回执身份，目标机需在其本地存储保留同一规范路径。恢复前会核对该路径下的副本和关闭状态。

发版在继续关闭准入时由后继 Worker 验证调度账本。放行时要求最近一次定时至少还有两分钟，并检查后继 Worker 的调度证明仍然有效。已经超过窗口的发版保持关闭，进入原有回滚恢复流程。DSH 继续负责定时发生和持久化回执。长时间灾难停机后的周期补跑遵循 DSH 的原生语义。

源机已退役但备份目录尚未发布时，用原目标文件和原目的地重试同一条备份命令。运维工具核对原操作回执后发布已加密的备份。

`state/operation.json` 保存未完成动作和最近已确认阶段，完成回执按操作 UUID 落盘。遇到未知 writer、未确认挂载、调度无后继或未完成动作时保持准入关闭。用 `doctor` 读取当前指针、实际启动身份、PG 契约和部署锁状态。
