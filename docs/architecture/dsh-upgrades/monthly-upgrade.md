# DSH 月度升级流程

每月由升级负责人发起一次盘点，每个拟发布候选绑定仓库 SHA、Git tree 和制品摘要。出现阻断项时保留原始证据和现行发布版本，下次复核继续沿用同一验收口径。

## 1. 版本盘点

固定现行代和候选代的上游版本、源码提交及归档摘要。对照 [版本事实源](../../../apps/worker/dsh/distribution.json) 盘点 DSH、Cordis、Node、workspace 依赖和 lockfile，逐一核对 Worker、Web、Principal、Guest 与 Person VM 的实际入口、运行代、Journal 合同及封签。读回上游发布说明、Bundle 装配和公开接口，核对 [差异台账](../../../apps/worker/dsh/patch-ledger.json) 中的保留项与退场依据。

## 2. 四份差异报告

对现行安装和候选实际安装运行 `pnpm dsh:precheck`，传入固定的 `--baseline`、`--candidate`、采集 `--evidence` 和证据目录 `--out`。归档同一次执行生成的四份原始报告。

| 报告                         | 核对内容                                                            |
| ---------------------------- | ------------------------------------------------------------------- |
| `distribution-diff.json`     | 版本来源、依赖、导出和锁文件                                        |
| `plugin-profile-diff.json`   | 上游默认项、实际 Cordis Patch、生效的插件及工具、命令、快捷键和 RPC |
| `outbound-surface-diff.json` | 目的地、字段、启用条件、已有授权和禁用能力的零外发                  |
| `runtime-contract-diff.json` | 公私接口、协议和日志合同、制品封签及差异退场                        |

按 [生产迁移验收基线](0.3-production-migration-checklist.md) 逐条关闭阻断和待复核项。核对 [生产 Cordis Patch](../../../packages/dsh-web-composition/cordis.patch.yml)，在隔离候选中逐项移除和重开必禁项，确认预检均会拒绝。

## 3. 隔离装配与黄金回放

在隔离环境用实际候选制品启动已发布的各 Profile，采集原始运行图、工具与 RPC 观测、网络出站证据和完整回执。用同一运行标识关联采集结果、启用条件、Bundle、Patch 和制品摘要，并验证启动及正常轮次终态。执行 `pnpm dsh:verify`、`pnpm dsh-ui:verify` 和 `pnpm dsh:golden-replay`。复用冻结样本和完整授权路径，对比旧会话重载、续轮、工具结果配对、附件、调度、未知回执和最终交付，保留失败原件。

## 4. 存量兼容边和 retention manifest

在隔离快照分别清点旧原生绑定和 4.0 D-entry 绑定。核对有效会话、身份及存储根、执行包与 pin、附着磁盘、Journal 版本和高水位。将生产 retention manifest 与真实来源及摘要逐项对账，经过停写窗口后按同一口径再次校验。参照 [存量检查入口](../../../scripts/dev-release/verify-native-retention.mjs)。

只要还有存量会话，就在 [兼容表](../../../apps/worker/dsh/compatibility.json) 保留各不可变出生代直达当前运行代的单向兼容边，按 Profile 和出生／目标 Journal 合同附逐边回放证据。逐条验证旧出生代能直接重载并在候选续轮，不能以相邻版本的兼容关系推导跨代可用。兼容边的退场须有该出生代存量已清零的核对证据。

## 5. 回滚演练

固定并验证上一代可启动制品、备份和恢复点。用同一隔离快照分别演练候选未写入与已产生新回执两种情况。检查写入者排水和隔离、存量兼容判定、原操作回执以及恢复后的数据与会话读回。已对外确认的写入须全部对账，旧代无法接管时走已核定的恢复路径。记录实际恢复耗时和每一步的执行结果。

## 6. 发布验收

提交定档测试、首轮 CI、固定 SHA 独立评审、逐代兼容与回滚证据。发布负责人取得本次授权后，按发布规程执行停写前和停写后的存量复核，再切换制品。发布后在实际入口检查版本、旧会话续聊、新会话终态、文件交付及受管能力，记录时间、操作者、制品摘要和实测结果。
