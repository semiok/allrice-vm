# ASE 结构格式与超胞变换（MAT12）交付契约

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
- **L1 引用与数值核验**：报告中的文献基准值须带 DOI/出处标识，供后端宿主代理 L1 引用核验；图表数值与 `metrics.json`/CSV 同源可复算。
