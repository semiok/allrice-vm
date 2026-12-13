---
name: mat-raman-spectroscopy
description: "用 SciPy、pybaselines 与 lmfit 执行拉曼光谱宇宙射线去尖峰、AsLS 基线校正与 Voigt 峰位/峰宽拟合，保留原谱与残差并交付表征包。通用计算与中文绘图首选 /opt/science/materials-crystal/crystal/bin/python。spectra 只做光谱处理，回 crystal 绘图。"
metadata:
  displayName: "拉曼光谱基线校正与峰位拟合"
  version: "1.1.0"
  matId: "MAT20"
  packId: "materials-science-phase1"
  deliverableType: "research-characterization-bundle"
  memoryTierMiB: 4096
---

# 拉曼光谱基线校正与峰位拟合（MAT20）

本技能基于 `SciPy`、`pybaselines` 与 `lmfit` 完成拉曼光谱（Raman / SERS）的预处理与定量峰分析：涵盖单调波数轴与缺测值审计、宇宙射线尖峰识别、非对称最小二乘（AsLS）基线扣除、Voigt 峰形拟合以及跨批次峰位漂移与不确定度评估。

通用计算与中文绘图首选 `/opt/science/materials-crystal/crystal/bin/python`。spectra 只做光谱处理，回 crystal 绘图。只有光谱去基线与拟合才进 spectra。比较硅峰时标明激光波长、温度、校准与应变条件，叠加实测参考线并给出基线敏感度。

## 科学工作流与关键守则

1. **原始谱与仪器条件强制存证。** 读入拉曼光谱后先核查：波数单位（$\text{cm}^{-1}$）、轴单调性、激发光波长（如 `532 nm` / `785 nm`）、基底与激光功率、硅标样校准峰位（单晶 Si 主峰标准值 $520.5\text{ cm}^{-1}$，常用教学/仪器窗口 $490\text{–}550\text{ cm}^{-1}$）。缺测值（如跨实验室对齐谱中的 `NA`）必须原样保留为 `NaN/null`，**绝不填零**。
2. **宇宙射线尖峰（Cosmic Ray Spike）前置检测。** 拉曼 CCD 常见 1–3 个像素宽的极窄强尖峰，必须在基线扣除与拟合前用局部中值/修正 Z-score（Whitaker-Hayes 差分法）检出并记录被剔除像素坐标；严禁把窄尖峰误当材料特征峰。
3. **AsLS 基线参数透明与敏感度校验。** 使用 `pybaselines.Baseline.asls`（Eilers & Boelens 2005）或 `airpls` 扣除荧光背景时，必须明确记录平滑参数 $\lambda$（宽谱常用 `1e5`，窄窗如 `490–550 cm⁻¹` 实测需提高至 `1e6` 避免牵引 Lorentzian 峰翼）与不对称权重 $p$（如 `0.01`）。由于基线参数会显著改变峰面积（尤其是碳材料 $I_D/I_G$ 比值），凡涉及面积定量结论必须附一组基线参数敏感度对照，不把基线漂移误解为应力引起的峰位红/蓝移。
4. **物理峰形选择与统计残差。**
   - 仪器展宽主导呈 Gaussian，寿命/声子弛豫展宽主导呈 Lorentzian，拉曼主峰一般优先采用 **Voigt**（`lmfit.models.VoigtModel` 或 `PseudoVoigtModel`），并显式报告拟合窗口、中心波数 $\omega_0 \pm \sigma_{\omega_0}$、半高宽 FWHM、峰面积、reduced $\chi^2$ 与 $R^2$；
   - 碳材料分析需同时说明 532 nm / 633 nm / 785 nm 激光色散对 D 峰与 2D 峰的影响，区分峰高比 $I_D/I_G$ 与峰面积比 $A_D/A_G$。

## 离线运行与最小交付

同员工共享工作目录和只读卷。bash 断网，禁止 curl、pip、apt 探网。子代无 `web_search`、`materials_project_query`（MP）或 `present`。主员工按权限检索并落盘输入，子代查 `/opt/refdata/*`、离线计算和绘图。并发各用独立相对目录 `work/sub_<task>/`。每次 shell 都不继承 export 或 /tmp。派活时内联以下五行，换成实际目录和脚本，专用计算按下文换解释器。

```bash
set -eu
mkdir -p work/sub_task && cd work/sub_task
export MPLBACKEND=Agg MPLCONFIGDIR=/tmp/mpl PYTHONDONTWRITEBYTECODE=1 PYTHONUTF8=1
export FONT=/opt/refdata/materials-fonts/NotoSansCJKsc-Regular.otf
/opt/science/materials-crystal/crystal/bin/python plot.py
```

选配命令用 `shutil.which`、模块用 `importlib.util.find_spec` 判断。必需导入失败保留真实错误。每个绘图进程先执行

```python
import os
from matplotlib import font_manager as fm, rcParams
font = os.environ["FONT"]
fm.fontManager.addfont(font)
family = fm.FontProperties(fname=font).get_name()
assert fm.findfont(fm.FontProperties(family=family), fallback_to_default=False) == font
rcParams.update({"font.family": [family, "DejaVu Sans"], "axes.unicode_minus": True})
```

过程摘要、图题、坐标轴、图例默认中文，用户指定语言优先，保留公式、单位、专名和 DOI。对比图有同量纲同条件实验值时默认加参考线，标注条件与出处。主员工 `present` 前亲自读盘，核对 metrics.json/CSV 并复算关键值，回读 PNG，检查中文、−、Å、Ω、θ 和边界。多子图或密集图用 Pillow 局部裁剪，检查标注、误差棒和图例。仅当路由返回可见图像且实际看过才能称视觉复查，否则说明仅做程序检查，不凭口头汇总交付。

**交稿前 30 秒物理直觉自检。** 核对同激光波长、样品类型、应变和校准条件下的 2D FWHM。仅在 D 与 D′ 峰可分辨且条件可比时，用 $I_D/I_{D'}$ 辅助缺陷判别，注明峰高或峰面积与拟合不确定度。 检查符号、单位、量级与残差。偏离典型区间先核对数据和模型假设，保留不确定性与适用边界，勿仅凭拟合优度增加参数或推断机理。

正式数据分析、实验表征、计算模拟或文献综述默认按 [交付契约](references/delivery-contract.md) 交学术四件套。原生工作区用脚本产出真实嵌图的中文 DOCX、PNG 与矢量图、独立 CSV 和复现 ZIP。首版首件为主图，结构化引用按批进入 L1，配套 ZIP 最后一批。修订单沿用原成果类型。日常问答、概念查询、普通办公和用户限定的单件任务按原要求交付。

正式交付后用原生 Markdown 写 10 秒学术摘要。给结论及误差或置信区间、3–5 行核心指标对比表、1–2 句方法边界或物理提醒，以及一个可追问的下一步或评审板框选修订建议。误差无法估计时注明。完整推导留在报告。

中文图使用已注册字体渲染。单独运行数值夹具时 SVG 文字可能依赖阅读端字体，正式验收脚本使用可跨机显示的字形路径。SVG 可用 `rcParams["svg.fonttype"]="path"` 保存字形，回读确认。非正式任务按用户要求交付；依赖文献的非正式首版默认同批附极简 `sources.md`，按 `题名 — https://doi.org/<DOI>` 记真实 DOI，无 DOI 据实列出处。用户明确只要单张纯图就只交图。

## AllRice 运行环境与资源适配

- **专用环境路径（`role: 'env'`，`ro,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/science/materials-characterization-env/spectra/bin/python`（预装 `scipy`、`lmfit >= 1.3`、`pybaselines >= 1.2`、`numpy`）。此环境不预装 Matplotlib 或 Pillow。把紧凑 CSV/JSON 写入工作目录，回 crystal 绘图，禁止混拼 PYTHONPATH。
- **参考数据路径（`role: 'data'`，`ro,noexec,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/refdata/materials-raman-sers`（Zenodo 3572359 跨实验室 SERS 3,516 条实测谱）与 `/opt/refdata/materials-characterization`（合成硅拉曼标准夹具）。
  - 原始实验谱只读不可改，所有拟合曲线、参数表与残差落盘到任务可写目录。
- **推荐线程数与内存档位（4 GiB vs 8 GiB）**：

| 档位 | 适用规模 | 推荐环境变量 | 进程/内存护栏 |
| --- | --- | --- | --- |
| **4 GiB（默认轻中档，2 GiB 可跑）** | 单谱与中小批量拉曼谱（$\le 500$ 条，如常规硅片应力点测或 SERS 批次复核） | `OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1` | 单线程拟合稳定且无内存抖动，2 GiB 档即可运行标准算例，默认推荐 4 GiB |
| **8 GiB（扩容中档）** | 2D 拉曼面扫描高光谱成像（Raman mapping，$10{,}000\text{–}100{,}000$ 像素逐点基线与多峰 Voigt 拟合） | `OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1` | 按行分块拟合并增量写 HDF5/CSV，禁止把全部 `lmfit.ModelResult` 对象常驻内存 |

- **长计算提示与算力接力**：
  - 单条拉曼谱去基线与 Voigt 拟合耗时 `< 0.5 s`；若超大规模拉曼高光谱面扫批拟合超过 20 分钟，由 A3 受管执行 fence 保护并逐行落盘检查点。
  - 若面扫数据超出 8 GiB 或需全局贝叶斯 MCMC 峰分解，提示切换 8 GiB 临时档或经用户授权的 SSH 计算节点接力并归档完整回执。
- **标准化交付包与渲染规范**：
  - 交付对象类型为 `research-characterization-bundle`，完整契约见 [交付契约](references/delivery-contract.md)。
  - 完整复现包须产出 `manifest.json`、`environment/lock.json`、`checks/receipt.json`、`results/metrics.json`、`results/peaks.csv`、`results/fit.csv`、`results/residual.csv`、`results/raman_overlay.svg`（双联图：原始谱/AsLS 基线/Voigt 拟合叠图 + 拟合残差子图，标出拟合窗口与波数单位 $\text{cm}^{-1}$）及 `results/report.md`。
  - 随包提供只读可复现基准脚本 [基准脚本](scripts/benchmark.py)。

## 上游来源与许可

- **上游作者与仓库**：`matsci-skills` contributors，`https://github.com/axscience/matsci-skills`
- **固定提交 SHA**：`ac652c4de983c8fe74c8e6f191e492ad6acf53d9`
- **上游文件**：`spectroscopy/SKILL.md`（SHA-256: `ef14af9017e58a4359115d01a86dd18fab21ce455c2ba63e409f2d3d04420f9e`）与 `spectroscopy/references/raman.md`（SHA-256: `b9e1812cab93cb406c957c34c0fc1eaf2c65fd5bb01a7e75b88f7dfdabed92f1`）
- **许可证**：`MIT`（详见随包 [原版许可](references/LICENSE.upstream.txt)、[通用光谱上游](references/upstream.md) 与 [拉曼专条上游](references/upstream-raman.md)）
- **AllRice 适配修改说明**：移除 Claude `allowed-tools` 声明与跨技术未打包引用；融合拉曼宇宙射线检出、AsLS 参数敏感度检查与硅标样窗口校准规则；绑定 `/opt/science/materials-characterization-env` 与 `/opt/refdata/materials-raman-sers` 只读盘、4G/8G 档位及 `research-characterization-bundle` 交付契约。
