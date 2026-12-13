# ASE 结构格式与超胞变换（MAT12）交付契约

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

- `results/metrics.json` — 变换矩阵 `supercell_matrix`、晶胞体积比、原子数、最小原子间距（Å）、CIF↔extxyz 往返误差与丢失字段清单
- `results/roundtrip_diff.csv` — 晶格常数 `a, b, c, alpha, beta, gamma` 与体积在原始/超胞/往返读回间的逐项对照表
- `results/si_2x2x1.extxyz` 与 `results/si_roundtrip.cif` — 转换后标准结构文件
- `results/structure_projection.svg` — 沿 [001] 方向的超胞原子投影与径向近邻分布图（标明 Å 单位与晶格边界）
- `results/report.md` — 变换矩阵、PBC、丢失字段说明与复算命令

## 3. 核心 `results/metrics.json` 字段示例

```json
{
  "skill": "mat-ase-structures",
  "matId": "MAT12",
  "formula": "Si32",
  "supercellMatrix": [[2, 0, 0], [0, 2, 0], [0, 0, 1]],
  "determinant": 4,
  "primitiveAtoms": 8,
  "supercellAtoms": 32,
  "volumeAng3": 640.427068,
  "volumeRatio": 4.0,
  "minInteratomicDistanceAng": 2.351259,
  "pbc": [true, true, true],
  "roundtripMaxLatticeDiffAng": 0.0,
  "lostFields": ["_symmetry_equiv_pos_as_xyz", "_atom_site_occupancy", "_atom_site_B_iso_or_equiv"],
  "referenceComparison": {
    "observable": "Si-Si nearest-neighbor distance (a*sqrt(3)/4, a=5.4307 A)",
    "literatureValue": 2.351562,
    "unit": "Angstrom",
    "deviationAbs": 0.000303,
    "deviationRelPct": 0.0129
  }
}
```

## 4. 质检门禁与科研评审板对接规则

- 硬阻断：`determinant * primitiveAtoms != supercellAtoms`、晶胞非右手系（`det(cell) <= 0`）、最小原子间距 `< 0.8 Å` 或往返晶格误差 `> 1e-4 Å`。
- 硬阻断：未声明 `lostFields` 或丢失 `pbc` 字段。
- 评审板锚点：按 `panelId`（晶胞投影/近邻分布）与 `roundtrip_diff.csv` 行号锚定批注。
- **版本只增不改**：评审板批注回流并重新计算后产生新 `versionId` 与 `parentVersionId`，严禁覆盖旧版图谱、参数或收据。
- **数值核对**：在交稿前做物理直觉自检，复核引用基准的实验条件、量级、误差口径与模型边界。图表数值与 `metrics.json`/CSV 同源可复算。
