# pycalphad 相平衡与相图计算（MAT25）交付契约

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

- `results/metrics.json` — TDB 文件名/评估文献/SHA-256、平衡条件（K, Pa, 摩尔分数）、活跃相列表、系联线端点、杠杆规则误差、`pdens` 加倍一致性校验
- `results/phase_equilibria.csv` — 逐温度/成分/相顶点行 `database, T_K, P_Pa, x_bulk, phase, phase_fraction_mol, x_phase, system_GM_J_per_mol`
- `results/phase_diagram.svg` — 相区平衡图或相分数-温度演化图（标明相区标签、系联线端点与单位 K / mol fraction）
- `results/report.md` — TDB 评估版本对比、文献实验值 vs 软件重算值对照与适用范围说明

## 3. 核心 `results/metrics.json` 字段示例

```json
{
  "skill": "mat-pycalphad-phase-diagram",
  "matId": "MAT25",
  "components": ["AL", "ZN", "VA"],
  "pressurePa": 101325.0,
  "massBalanceMaxError": 1.0e-7,
  "leverRuleMaxError": 1.0e-6,
  "pdensDoublingConsistent": true,
  "allChecksPassed": true,
  "referenceComparison": {
    "observable": "Ideal binary Gibbs mixing energy at 700 K, x=0.25 (analytic -3272.875 J/mol) / Al-Zn 500 K tie-line",
    "literatureValue": -3272.875,
    "unit": "J/mol"
  }
}
```

## 4. 质检门禁与科研评审板对接规则

- 硬阻断：相分数和偏离 1.0 超过 `1e-5`、杠杆规则误差超过 `1e-5` 或 `pdens` 加倍后未通过数值稳定校验。
- 硬阻断：未记录 TDB SHA-256 或混淆 wt% 与摩尔分数。
- 评审板锚点：按相图温区/成分坐标与 `phase_equilibria.csv` 行号锚定批注。
- **版本只增不改**：评审板批注回流并重新计算后产生新 `versionId` 与 `parentVersionId`，严禁覆盖旧版图谱、参数或收据。
- **L1 引用与数值核验**：报告中的文献基准值须带 DOI/出处标识，供后端宿主代理 L1 引用核验；图表数值与 `metrics.json`/CSV 同源可复算。
