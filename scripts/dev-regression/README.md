# AllRice Dev 模块化功能全回归套件 (`scripts/dev-regression/`)

面向共享 Dev 发布后的**两级树形功能回归测试体系（5 大一级模块 × 23 个二级子模块）**，专抓「控制台 0 报错、HTTP 200，但功能点不通 / 布局回退 / 跨模块授权静默丢失」的静默回归。

## 1. 两级模块全景（5 × 23）

| 一级模块     | 二级子模块数 | 说明与高危重点                                                                                                                                                                                                                                                             |
| ------------ | -----------: | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `core`       |            4 | `core.auth-entry`（后台新建成员免白名单直进 4.2 + 默认小 A + 2.5s/ChunkLoadError 兜底 + 首屏主题防闪）、`core.chat-queue`（短 `hi` 触发运行态实测 QueueDock 0ms 乐观/编辑/静默取消/插话）、`core.brandmedia-assets`、`core.reconnect-wait`（Wave 2 耗时与同源 Spinner）    |
| `base`       |            5 | **`base.team`（高危重点 · 别名 `team`）**、`base.automation`、`base.memory`、`base.deliverables`、`base.employees`                                                                                                                                                         |
| `vocational` |            3 | `vocational.catalog`（左栏吸顶）、`vocational.toggles`（三层同源）、`vocational.brandmedia-plugin`                                                                                                                                                                         |
| `materials`  |            7 | `packId: allrice.materials-science`：`admin-install`、`capability-toggle`、`mention`、`vm-volumes`（对齐 M1 本机 `~/allrice40-dev/science-packs` 26 块 `.ext4` / 1180 manifests）、`skills-smoke`（10 项一期材料技能），以及 **PR-2 门控** `review-board` 与 `citation-l1` |
| `mobile`     |            4 | `mobile.chat-sticky`（390×844 置顶与 0 横溢）、`mobile.sidebar-dualpage`（View B 与底栏唯一设置）、`mobile.hero-landscape`（740×360 零裁切）、`mobile.reconnect-spinner`                                                                                                   |

## 2. 常用命令

```bash
# 查看全部 5 大模块 x 23 个二级子模块（支持 --json）
node scripts/dev-regression/cli.mjs list

# 静态校验全部 module.json、JSON Schema、别名冲突、用例 1:1 对应、DAG 无环、源码锚点与安全红线
node scripts/dev-regression/cli.mjs validate

# 仅解析执行计划与拓扑依赖，不发请求
node scripts/dev-regression/cli.mjs run --dev --tier fast --modules team --dry-run

# 运行全量 fast 回归（默认 2-3 分钟）
node scripts/dev-regression/cli.mjs run --dev --tier fast --all

# 运行全量 full 深度回归（含 Wave 2 冷启探针、团队回传、真技能交付）
node scripts/dev-regression/cli.mjs run --dev --tier full --all

# 精确到二级子模块 / 短别名 / 标签 / 行业包插槽 / 排除项
node scripts/dev-regression/cli.mjs run --dev --modules core.auth-entry,base.team,mobile.chat-sticky
node scripts/dev-regression/cli.mjs run --dev --modules team
node scripts/dev-regression/cli.mjs run --dev --tag high-risk
node scripts/dev-regression/cli.mjs run --dev --pack allrice.materials-science
node scripts/dev-regression/cli.mjs run --public --all --exclude materials.vm-volumes,materials.skills-smoke

# 基于已有 result.json 重新生成离线 report.html 与 REPORT.md
node scripts/dev-regression/cli.mjs report --input ~/allrice40-dev/qa/dev-regression/<run>/result.json
```

## 3. 安全隔离护栏与零垃圾设计

1. **真实同事硬黑名单（`SAFETY_GUARD_ABORT`，退出码 `2`）**：`core/sandbox-tenant.mjs` 在运行期硬阻断任何修改受保护真实同事账号、`allrice-platform` 或未携带 `regression-` 前缀组织的尝试。
2. **固定轮换测试租户池（最多 2 槽）**：默认复用 `regression-fixed-slot-1` / `regression-fixed-slot-2`（硬上限 `MAX_FIXED_POOL_SLOTS = 2`），绝不每次新建无限组织并遗留 2.9 GB `warm/*.sparseimage`。
3. **100% 产品标准 HTTP API 清理**：取消排队/运行态、删除测试定时任务/记忆/文件、关闭行业包、停用临时探测新成员与登出全部走产品 HTTP API，严禁直连 PG 锁表或调用 `msb`/`hdiutil`。
4. **`continue-on-error` 一次收齐**：单点失败自动留存全页截图、Console/PageError、HTTP 5xx 列表、断言 Diff 与源码锚点后继续跑完其余模块，输出 `result.json`、`REPORT.md`、`report.html` 与 `wave2-timing.json`。
5. **M1 本机科学盘路径**：`materials.vm-volumes` 默认校验 `~/allrice40-dev/science-packs`（`M5-COPY-MANIFEST.json`、`26` 块 `.ext4`、`>= 1180` manifests 与 `/opt/science` vs `/opt/refdata` 挂载策略），支持 `--science-packs-dir` 或 `ALLRICE_SCIENCE_PACKS_DIR` 覆盖。
6. **PR-2 门控占位**：`materials.review-board` 与 `materials.citation-l1` 声明 `featureGate`，上线前经只读探针自动返回 `SKIP (gated: PR-2)` 绝不误红，部署上线后自动激活。

## 4. 如何新增功能回归点或新行业技能包

### 新增 1 个功能用例

1. 在目标子模块（如 `scripts/dev-regression/modules/base/submodules/team.mjs`）内新增 `await ctx.case('<case-id>', async (t) => { ... })`；
2. 在对应的 `module.json` 的 `cases` 数组中登记同一 `id`、`title`、`tier` 与真实 `sourceRefs`；
3. 执行 `node scripts/dev-regression/cli.mjs validate`，确保 Schema、用例 1:1 映射与安全红线全部通过。

### 新增 1 个行业技能包（如生物 `bio` / 化学 `chem` / 金融 `finance`）

1. 复制 `scripts/dev-regression/modules/materials/` 骨架为 `scripts/dev-regression/modules/<industry>/`；
2. 在 `module.json` 中设置唯一 `id`、`order` 与 `"packId": "allrice.<industry>"`；
3. 未上线子模块可先声明 `"featureGate": "<gate-name>"` 占位；
4. 运行 `node scripts/dev-regression/cli.mjs list` 与 `validate`——`core/registry.mjs` 自动发现注册，无需改动核心引擎。
