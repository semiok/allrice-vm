# 拉曼光谱基线校正与峰位拟合（MAT20）交付契约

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

- `results/metrics.json` — 激发波长、拟合窗口（$\text{cm}^{-1}$）、宇宙射线剔除点、AsLS 参数（$\lambda, p$）、Voigt 峰位/标准误/FWHM/面积、$R^2$、reduced $\chi^2$ 及基线敏感度对照
- `results/peaks.csv` — 拟合峰表 `peak_id, center_cm_inv, center_stderr, fwhm_cm_inv, area_au, model_type`
- `results/fit.csv` 与 `results/residual.csv` — 逐波数 `wavenumber_cm_inv, raw_intensity, baseline, corrected, fit_intensity, residual`
- `results/raman_overlay.svg` — 双联谱图（上部：原谱/基线/去基线谱/Voigt 拟合；下部：残差曲线与 $0$ 参考线）
- `results/report.md` — 校准标样、基线敏感度讨论、合成/实测数据声明与复算命令

## 3. 核心 `results/metrics.json` 字段示例

```json
{
  "skill": "mat-raman-spectroscopy",
  "matId": "MAT20",
  "laserWavelengthNm": 532,
  "fitWindowCmInv": [490.0, 550.0],
  "cosmicRaySpikesRemoved": 1,
  "baselineMethod": "pybaselines.asls",
  "baselineParams": {"lam": 100000.0, "p": 0.01},
  "peakModel": "Voigt",
  "primaryPeakCenterCmInv": 520.5,
  "primaryPeakStderrCmInv": 0.01,
  "rSquared": 0.9995,
  "referenceComparison": {
    "observable": "Monocrystalline Si optical phonon Raman peak (520.5 cm^-1 standard)",
    "literatureValue": 520.5,
    "unit": "cm^-1"
  }
}
```

## 4. 质检门禁与科研评审板对接规则

- 硬阻断：将缺测值（`NA`）替换为 `0`、未记录基线参数 $\lambda, p$ 或未报告拟合窗口与残差。
- 硬阻断：存在明显未去除的宇宙射线单点尖峰扭曲 Voigt 峰位拟合。
- 评审板锚点：按拉曼位移窗口（$\text{cm}^{-1}$）与峰位 ID 锚定批注。
- **版本只增不改**：评审板批注回流并重新计算后产生新 `versionId` 与 `parentVersionId`，严禁覆盖旧版图谱、参数或收据。
- **L1 引用与数值核验**：报告中的文献基准值须带 DOI/出处标识，供后端宿主代理 L1 引用核验；图表数值与 `metrics.json`/CSV 同源可复算。
