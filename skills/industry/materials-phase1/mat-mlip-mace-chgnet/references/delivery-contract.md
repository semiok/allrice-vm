# 机器学习原子势推断与松弛（MACE / CHGNet）（MAT08/MAT10）交付契约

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

- `results/metrics.json` — 模型名称/版本/权重 SHA-256/许可档、能量（eV/atom）、最大原子力（eV/Å）、净合力误差、平移不变性误差与松弛收敛步数/终止原因
- `results/relaxation_trace.csv` — 逐松弛步 `step, model, energy_eV_per_atom, fmax_eV_per_Ang, volume_Ang3`
- `results/mlip_relaxation.svg` — 能量与 $F_{\max}$ 随松弛步数收敛曲线（标出 `fmax` 目标线与模型名称）
- `results/report.md` — 权重许可合规声明（确认不含 MACE-OFF23 商用违规）、适用域与微调状态说明

## 3. 核心 `results/metrics.json` 字段示例

```json
{
  "skill": "mat-mlip-mace-chgnet",
  "matId": "MAT08/MAT10",
  "device": "cpu",
  "finetuned": false,
  "models": [
    {
      "name": "mace-mp-0-small",
      "license": "MIT",
      "weightsSha256": "sha256:...",
      "energyPerAtomEv": -5.42,
      "netForceNormEvPerAng": 1.2e-6,
      "relaxedSteps": 5,
      "finalFmaxEvPerAng": 0.004,
      "stopReason": "converged"
    }
  ],
  "referenceComparison": {
    "observable": "Diamond Si equilibrium lattice constant (5.431 A exp / ~5.46 A PBE)",
    "literatureValue": 5.431,
    "unit": "Angstrom"
  }
}
```

## 4. 质检门禁与科研评审板对接规则

- 硬阻断：张量出现 NaN/Inf、净合力 `> 1e-3 eV/Å` 或未达力阈值仍报告 `stopReason: converged`。
- 硬阻断：共享商用交付引用 `MACE-OFF23`（ASL B 档）权重或未记录权重 SHA-256。
- 评审板锚点：按松弛曲线步数区间与 `relaxation_trace.csv` 帧号锚定批注。
- **版本只增不改**：评审板批注回流并重新计算后产生新 `versionId` 与 `parentVersionId`，严禁覆盖旧版图谱、参数或收据。
- **L1 引用与数值核验**：报告中的文献基准值须带 DOI/出处标识，供后端宿主代理 L1 引用核验；图表数值与 `metrics.json`/CSV 同源可复算。
