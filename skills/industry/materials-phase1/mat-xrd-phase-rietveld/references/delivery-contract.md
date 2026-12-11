# 粉末 XRD 物相鉴定与 Rietveld 精修（MAT17/MAT18）交付契约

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

- `results/metrics.json` — 波长（Å）、$2\theta$ 范围与步长、物相候选与未匹配峰列表、分阶段精修指标（`Rwp`, `Rp`, `R-bkg`, `wR-bkg`, `GOF`）、晶胞 `value(esd)` 与辩证审查止损状态
- `results/peaks.csv` — 寻峰与 Bragg 换算表 `two_theta_deg, d_spacing_Ang, intensity, fwhm_deg, candidate_phase, matched`
- `results/fit.csv` 与 `results/residual.csv` — 逐 $2\theta$ 点的 `obs, calc, bkg, residual` 数据表
- `results/xrd_overlay.svg` — 经典 Rietveld 叠图（上部：观测谱/计算谱/背景；中部：Bragg 峰位短竖线；下部：差值残差曲线 $I_{\text{obs}}-I_{\text{calc}}$）
- `results/report.md` — 仪器标定声明、cell/Zero 分支敏感性表、辩证审查结论与证据边界

## 3. 核心 `results/metrics.json` 字段示例

```json
{
  "skill": "mat-xrd-phase-rietveld",
  "matId": "MAT17/MAT18",
  "wavelengthAng": 1.540598,
  "radiation": "Cu K-alpha",
  "twoThetaRangeDeg": [20.0, 80.0],
  "rwpPct": 4.2,
  "rpPct": 3.1,
  "gof": 1.15,
  "unexplainedPositivePeaks": 0,
  "dialecticalGatePassed": true,
  "referenceComparison": {
    "observable": "Si (111) Cu K-alpha main reflection 2-theta (NIST SRM 640f: 28.441 deg)",
    "literatureValue": 28.441,
    "unit": "deg (2-theta)"
  }
}
```

## 4. 质检门禁与科研评审板对接规则

- 硬阻断：报告使用含糊的 `Rb`/`wRb` 标签、存在显著未解释正残差峰却宣称单相完全精修、或原始谱校验和不匹配。
- 硬阻断：未经标定自由放开 $U/V/W$ 出现负峰形或参数相关系数 `>= 95%` 未拦截。
- 评审板锚点：按 $2\theta$ 区间与具体峰位 ID 锚定批注。
- **版本只增不改**：评审板批注回流并重新计算后产生新 `versionId` 与 `parentVersionId`，严禁覆盖旧版图谱、参数或收据。
- **L1 引用与数值核验**：报告中的文献基准值须带 DOI/出处标识，供后端宿主代理 L1 引用核验；图表数值与 `metrics.json`/CSV 同源可复算。
