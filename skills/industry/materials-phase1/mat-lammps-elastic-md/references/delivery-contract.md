# LAMMPS 分子动力学与弹性模拟（MAT05）交付契约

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
- **L1 引用与数值核验**：报告中的文献基准值须带 DOI/出处标识，供后端宿主代理 L1 引用核验；图表数值与 `metrics.json`/CSV 同源可复算。
