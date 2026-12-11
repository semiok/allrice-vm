# pymatgen 晶体结构与性质分析（MAT11）交付契约

本技能遵循 AllRice 科研工作对象契约，默认交付对象类型为 **`research-computation-bundle`**。

## 1. 标准交付包目录结构

```text
<series-id>/<version-id>/
  manifest.json            # 确定性 JSON 清单（所有入包文件大小、SHA-256、版本链与输入来源）
  inputs/                  # 原始结构、谱图、参数或外置只读盘制品引用与校验和
  environment/lock.json    # Guest 架构 (linux/arm64)、环境路径/摘要、求解器版本、线程与内存档位
  results/                 # 机器可读 JSON/CSV、可安全预览的 SVG/PNG 图与 Markdown/PDF 报告
  checks/receipt.json      # 复算指标、文献对照偏差、运行时长、峰值 RSS 与质检状态
  notices/                 # 软件、上游技能、参考数据与模型权重的完整许可及署名
```

## 2. 本技能必交付产物

- `results/metrics.json` — 原胞与常规胞空间群号、Hermann-Mauguin 符号、容差扫描表、StructureMatcher RMS 位移与密度（g/cm³）
- `results/symmetry_sweep.csv` — `symprec ∈ {0.001, 0.01, 0.1} Å` 与 `angle_tolerance = 5.0°` 下的空间群稳定性表
- `results/standardized_conventional.cif` 与 `results/standardized_primitive.cif` — 标准化晶体结构及 SHA-256
- `results/symmetry_comparison.svg` — 晶格常数、配位数与容差扫描摘要对照图
- `results/report.md` — 坐标模式、告警捕获记录、匹配结果与复算命令

## 3. 核心 `results/metrics.json` 字段示例

```json
{
  "skill": "mat-pymatgen-analysis",
  "matId": "MAT11",
  "formula": "NaCl",
  "spaceGroupNumber": 225,
  "spaceGroupSymbol": "Fm-3m",
  "symprecAng": 0.01,
  "angleToleranceDeg": 5.0,
  "structureMatcherFit": true,
  "matcherRmsDist": 0.0,
  "densityGcm3": 2.164,
  "parserWarnings": [],
  "referenceComparison": {
    "observable": "NaCl rocksalt density at a=5.6402 A (ICSD/COD standard)",
    "literatureValue": 2.165,
    "unit": "g/cm^3",
    "deviationAbs": 0.001,
    "deviationRelPct": 0.046
  }
}
```

## 4. 质检门禁与科研评审板对接规则

- 硬阻断：`SpacegroupAnalyzer` 未记录 `symprec`/`angle_tolerance`、存在未捕获 CIF 解析异常或使用 `pickle` 反序列化。
- 硬阻断：交付 JSON 或日志中出现任何 `MP_API_KEY` 凭据字样。
- 评审板锚点：绑定标准化 CIF 摘要与 `symmetry_sweep.csv` 容差行。
- **版本只增不改**：评审板批注回流并重新计算后产生新 `versionId` 与 `parentVersionId`，严禁覆盖旧版图谱、参数或收据。
- **L1 引用与数值核验**：报告中的文献基准值须带 DOI/出处标识，供后端宿主代理 L1 引用核验；图表数值与 `metrics.json`/CSV 同源可复算。
