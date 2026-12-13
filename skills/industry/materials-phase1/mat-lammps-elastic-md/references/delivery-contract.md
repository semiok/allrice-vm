# LAMMPS 分子动力学与弹性模拟（MAT05）交付契约

本技能遵循 AllRice 科研工作对象契约，复现包的对象类型为 **`research-computation-bundle`**。

## 正式科研学术四件套

只为正式数据分析、实验表征、计算模拟或文献综述默认交付四件套。日常问答、概念查询、普通办公及用户限定的单件任务按原范围完成。

1. **主报告 `.docx`**。在当前原生工作区用脚本生成并回读真实嵌图（`workspace_export_create` 的正文仅支持文本型 DOCX）。中文优先，学术三线表、编号 Figure/Table 图注与完整参考文献。标题、表题和图注邻段用 `keepNext`，重复表头并防止关键行与段落拆分，长表可跨页。优先使用渲染端实测可用的 `Noto Sans CJK SC` 或其他开源中文字体。可渲染时只抽查 2–3 个含图表关键页（全文不足则查现有页），检查文字重叠、断表、图例遮挡和缺字。
2. **图谱 `.png` + 矢量 `.pdf`**。同数据与绘图脚本生成。PNG 默认 300 dpi，单边不超过 8192 px，作为首版 `present` 首批首件或图谱修订单主件。原生 `present` 的独立矢量副件用 PDF，可选 SVG 源图随复现包提供，供 Illustrator / Origin 精修。
3. **数据表 `.csv`**。同一计算脚本导出拟合参数、统计结果、晶格参数或相应指标，带单位和误差口径，与图谱和报告一致。独立 `present`，直接下载。
4. **可复现包 `.zip`**。作为配套成果时最后一批交付，收录实际脚本、原始数据或授权来源与校验值、环境记录、结构化引用及复算说明。下面的入包契约适用于复现包，ZIP 不能代替评审主图。

首版主图批和含引用的 DOCX 报告批各自带 `references.json`，供现有 L1 逐批核验。顶层 `references` 为对象数组，可用 `title`、`firstAuthor`、`year` 和真实 `doi`，无 DOI 的来源保留真实出处。单独交付且依赖引用的副件也应带结构化来源；复现包内保留同一清单，DOCX 正文保留完整参考文献。主报告、矢量图与 CSV 在首版主图后交付。根据可见的正式交付及 L1 状态说明结果，草稿、阻断或无法成件时如实记录。

带 `replacesFeedbackIds` 的修订单主批只 `present` 同目录修订主件与 `manifest.json`，不加第三件。主件沿用被修订成果的类型。图谱修订交更新的主图，报告或复现包修订交新版报告或复现包。清单沿用真实 `seriesId`、`parentVersionId` 和反馈 ID，DOI 写入顶层 `citations` 对象数组的 `doi` 字段。配套 DOCX、矢量图与 CSV 另批，配套 ZIP 最后一批。按回执确认交付，单文件要求与修订血缘冲突时先澄清。

文献以证据缺口为预算，优先权威原始研究、标准和高质量综述。比如题目要求至少 3 条 DOI，可精选 5–8 篇覆盖问题的代表作，核实元数据和条件后停止扩池。遇限流记录未核实项，勿反复请求 Crossref。

## 1. 标准交付包目录结构

```text
<series-id>/<version-id>/
  manifest.json            # 确定性 JSON 清单（所有入包文件大小、SHA-256、版本链与输入来源）
  references.json          # 与交付一致的结构化文献清单（如有引用）
  scripts/                 # 实际执行脚本与复算说明
  inputs/                  # 原始结构、谱图、参数或外置只读盘制品引用与校验和
  environment/lock.json    # Guest 架构 (linux/arm64)、环境路径/摘要、求解器版本、线程与内存档位
  results/                 # 机器可读 JSON/CSV、可安全预览的 SVG/PNG 图与 Markdown/PDF 报告
  checks/receipt.json      # 复算指标、文献对照偏差、运行时长、峰值 RSS 与质检状态
  notices/                 # 软件、上游技能、参考数据与模型权重的完整许可及署名
```

## 2. 本技能必交付产物

- `results/metrics.json` — 力场名称/类型/SHA-256、单位制 `metal`、体模量 $B_P$（压力斜率）与 $B_E$（能量曲率）、相对一致度与文献偏差
- `results/eos_strain.csv` — 各应变点 `strain, lattice_Ang, volume_per_atom_Ang3, pe_per_atom_eV, pressure_GPa`
- `results/eos_bulk_modulus.svg` — 双联图（左：单原子势能-体积曲线；右：静水压力-体积应变线性关系，标注 $B_P$ 与 $B_E$）
- `results/report.md` — 力场出处、弹性线性区说明、Born 稳定性与复算脚本入口

## 3. 核心 `results/metrics.json` 字段示例

```json
{
  "skill": "mat-lammps-elastic-md",
  "matId": "MAT05",
  "solver": "LAMMPS",
  "units": "metal",
  "potential": {
    "pairStyle": "eam",
    "file": "Al_jnp.eam",
    "sha256": "sha256:..."
  },
  "atomCount": 108,
  "bulkModulusPressureGPa": 74.428,
  "bulkModulusEnergyGPa": 74.3581,
  "pressureEnergyConsistencyPct": 0.094,
  "referenceComparison": {
    "observable": "FCC Al experimental bulk modulus (Kittel / Simmons-Wang, 76 GPa)",
    "literatureValue": 76.0,
    "unit": "GPa",
    "deviationAbs": 1.572,
    "deviationRelPct": 2.07
  }
}
```

## 4. 质检门禁与科研评审板对接规则

- 硬阻断：压力斜率体模量 $B_P$ 与能量曲率体模量 $B_E$ 相对偏差超过 `5%`。
- 硬阻断：未记录力场 SHA-256 或 `units` 与 `pair_style` 单位不匹配。
- 评审板锚点：按状态方程子图坐标与 `eos_strain.csv` 应变行锚定批注。
- **版本只增不改**：评审板批注回流并重新计算后产生新 `versionId` 与 `parentVersionId`，严禁覆盖旧版图谱、参数或收据。
- **数值核对**：在交稿前做物理直觉自检，复核引用基准的实验条件、量级、误差口径与模型边界。图表数值与 `metrics.json`/CSV 同源可复算。
