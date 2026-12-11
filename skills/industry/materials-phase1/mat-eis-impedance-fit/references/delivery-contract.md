# 电化学阻抗谱等效电路拟合（EIS）（MAT26）交付契约

本技能遵循 AllRice 科研工作对象契约，默认交付对象类型为 **`research-characterization-bundle`**。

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

- `results/metrics.json` — 频率范围（Hz）、虚部符号约定、剔除感性点数、Lin-KK 残差统计、等效电路字符串、拟合参数与置信区间、留出频点复数相对残差与加权方式
- `results/parameters.csv` — 元件参数表 `param_name, value, conf_stderr, unit, initial_guess`
- `results/fit.csv` 与 `results/residual.csv` — 逐频点 `freq_Hz, z_real_ohm, z_imag_ohm, fit_real_ohm, fit_imag_ohm, rel_res_real, rel_res_imag`
- `results/nyquist_bode.svg` — 三联图（左：Nyquist 图 $-Z''$ vs $Z'$；中：Bode 模量/相位图；右：实/虚部相对残差图）
- `results/report.md` — Lin-KK 有效性评价、初猜稳健性核查与物理解释边界

## 3. 核心 `results/metrics.json` 字段示例

```json
{
  "skill": "mat-eis-impedance-fit",
  "matId": "MAT26",
  "imagSignConvention": "capacitive_negative_Z_imag_plotted_as_minus_Z_imag",
  "weightByModulus": true,
  "circuit": "R0-p(R1,C1)",
  "linKKMaxRelativeResidualPct": 0.5,
  "holdoutComplexRelativeResidualPct": 0.8,
  "fittedParameters": {
    "R0": {"value": 4.2, "unit": "ohm"},
    "R1": {"value": 31.0, "unit": "ohm"},
    "C1": {"value": 0.0011, "unit": "F"}
  },
  "referenceComparison": {
    "observable": "Synthetic Randles RC ground truth (R0=4.2 ohm, R1=31.0 ohm, C1=1.1 mF) / impedance.py example R0=0.0164 ohm",
    "passed": true
  }
}
```

## 4. 质检门禁与科研评审板对接规则

- 硬阻断：未声明虚部符号约定、仅拟合实部或虚部单分量、参数含 NaN/负阻值或 CPE $\alpha > 1$。
- 硬阻断：未运行 Lin-KK 或等价测量模型残差检验即报告等效电路参数为物理真值。
- 评审板锚点：按 Nyquist 半圆区段 / Bode 频段与参数表行号锚定批注。
- **版本只增不改**：评审板批注回流并重新计算后产生新 `versionId` 与 `parentVersionId`，严禁覆盖旧版图谱、参数或收据。
- **L1 引用与数值核验**：报告中的文献基准值须带 DOI/出处标识，供后端宿主代理 L1 引用核验；图表数值与 `metrics.json`/CSV 同源可复算。
