# Quantum ESPRESSO DFT 收敛与基础算例（MAT01）交付契约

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

- `results/metrics.json` — 赝势文件名与 SHA-256、截断能扫描与 k 点扫描能量表、相邻能差（eV/atom）、是否达标（`5 meV/atom` 阈值）与 SCF 终止状态
- `results/convergence.csv` — 逐轮 `scan_type, ecutwfc_Ry, ecutrho_Ry, kmesh, energy_Ry, energy_eV_per_atom, delta_meV_per_atom, scf_steps, converged`
- `results/convergence_curves.svg` — 双联收敛图（左：`ecutwfc` 收敛曲线；右：k 点网格收敛曲线；虚线标出 `5 meV/atom` 验收门限）
- `results/report.md` — 赝势校验、单位口径（Ry → eV）、收敛结论与未收敛留痕

## 3. 核心 `results/metrics.json` 字段示例

```json
{
  "skill": "mat-qe-dft-convergence",
  "matId": "MAT01",
  "solver": "Quantum ESPRESSO pw.x",
  "pseudopotential": {
    "file": "Si.pbe-n-rrkjus_psl.1.0.0.UPF",
    "sha256": "sha256:...",
    "functional": "PBE"
  },
  "thresholdMeVPerAtom": 5.0,
  "cutoffDeltaMeVPerAtom": 0.81,
  "kmeshDeltaMeVPerAtom": 1.585,
  "cutoffConverged": true,
  "kmeshConverged": true,
  "referenceComparison": {
    "observable": "Si PBE cutoff convergence delta (36->48 Ry, SSSP Efficiency)",
    "literatureValue": 5.0,
    "unit": "meV/atom (upper bound)",
    "passed": true
  }
}
```

## 4. 质检门禁与科研评审板对接规则

- 硬阻断：任意有效扫描点缺失 `convergence has been achieved` / `JOB DONE.` 仍标为 `converged: true`。
- 硬阻断：USPP/PAW 赝势未显式声明 `ecutrho` 或能量单位混用 Ry 与 eV。
- 评审板锚点：按收敛曲线子图坐标区间与 `convergence.csv` 扫描点行号锚定批注。
- **版本只增不改**：评审板批注回流并重新计算后产生新 `versionId` 与 `parentVersionId`，严禁覆盖旧版图谱、参数或收据。
- **L1 引用与数值核验**：报告中的文献基准值须带 DOI/出处标识，供后端宿主代理 L1 引用核验；图表数值与 `metrics.json`/CSV 同源可复算。
