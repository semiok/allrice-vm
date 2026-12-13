---
name: mat-xrd-phase-rietveld
description: "执行粉末 XRD 衍射峰提取、Cu Kα 晶面间距换算与 COD 物相候选初筛，以及 GSAS-II 分阶段 Rietveld 精修与残差辩证审查，交付标准表征包。通用计算与中文绘图首选 /opt/science/materials-crystal/crystal/bin/python。diffraction 只做精修，回 crystal 绘图。"
metadata:
  displayName: "粉末 XRD 物相鉴定与 Rietveld 精修"
  version: "1.1.0"
  matId: "MAT17/MAT18"
  packId: "materials-science-phase1"
  deliverableType: "research-characterization-bundle"
  memoryTierMiB: 4096
---

# 粉末 XRD 物相鉴定与 Rietveld 精修（MAT17 & MAT18）

本技能覆盖粉末 X 射线衍射（XRD）分析完整闭环：先执行原始衍射谱读入、寻峰、Bragg 晶面间距 $d = \lambda / (2\sin\theta)$ 换算与离线 COD 候选物相匹配（MAT17），再使用真实 `GSAS-II`（`GSASIIscriptable`）进行保守分阶段 Rietveld 精修、晶胞/零点敏感性分支对照及正残差峰审查（MAT18）。

通用计算与中文绘图首选 `/opt/science/materials-crystal/crystal/bin/python`。diffraction 只做精修，回 crystal 绘图。NaCl 等理论峰位用 crystal 模拟，注明波长、晶格参数和展宽。仅实测谱精修才进 diffraction。按 Bragg 定律反算峰位，标出有据可比的实验峰线，模拟谱不得称作精修。

## 科学工作流与关键守则

1. **原始谱与仪器参数前置校验。** 显式确认横轴为 $2\theta$（度）、步长均匀性、X 射线波长（如 Cu $K\alpha_1 = 1.540598\text{ Å}$、$K\alpha_2 = 1.544426\text{ Å}$ 或加权平均 $1.5406\text{ Å}$）以及仪器参数文件（`.instprm`）是否经过标样校准。绝不把模拟图谱冒充精修，也不静默替换未知仪器参数。
2. **物相候选初筛边界（MAT17）。** 提取主峰及次峰位置与半高宽（FWHM），换算晶面间距 $d$ 并对照离线 COD 参考相或用户提供的 CIF；明确列出已匹配峰与**未匹配峰**（同峰允许多个候选解释，初筛仅给出候选排序，不等于定量相含量证明）。对于主峰相近物相（如石英/紫水晶 $26.62^\circ$ 与石墨 $26.47^\circ$），必须结合次峰组与峰宽共同甄别。
3. **GSAS-II 保守分阶段精修（MAT18）。**
   - 锁定仪器峰形（$U, V, W$），首先仅精修比例因子与背景多项式（推荐对比两组背景阶数如 6 阶 vs 10 阶，确认背景未吞噬真实衍射峰）；
   - 从同一基线分支比较 `cell-only`、`Zero-only`、`cell+Zero`、`cell-then-Zero` 与 `Zero-then-cell` 路径敏感性，严禁一开始就同时放开强耦合参数（晶胞参数 + 零点 + 峰形 $U/V/W$ + 原子占位）；
   - 未经标样校准仪器参数时，自由精修 $U/V/W$ 仅作探索项，不得作为最终结构结论；无独立成分证据与约束时，严禁自由精修原子坐标、空位或掺杂占位度。
4. **Rwp 不是唯一目标——必须做辩证审查与止损。**
   - 规范报告 `Rwp`、`Rp`、`R-bkg`、`wR-bkg`、`RF`、`RF²`、`GOF` 及由协方差矩阵给出的 `value(esd)`（严禁使用含糊的 `Rb`/`wRb` 缩写）；
   - 触发以下任一止损条件必须停止宣称收敛并如实披露：存在显著未解释的正残差峰（$I_{\text{obs}} - I_{\text{calc}} > 0$）、相关系数 $\ge 95\%$、非物理负峰形参数、严重 SVD 告警或背景吞峰。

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

**交稿前 30 秒物理直觉自检。** 对照同温压、成分和相区的晶格常数及不确定性，检视单相掺杂的 Vegard 趋势。低残差须同时满足峰指认、占位与峰形参数的物理约束。 检查符号、单位、量级与残差。偏离典型区间先核对数据和模型假设，保留不确定性与适用边界，勿仅凭拟合优度增加参数或推断机理。

正式数据分析、实验表征、计算模拟或文献综述默认按 [交付契约](references/delivery-contract.md) 交学术四件套。原生工作区用脚本产出真实嵌图的中文 DOCX、PNG 与矢量图、独立 CSV 和复现 ZIP。首版首件为主图，结构化引用按批进入 L1，配套 ZIP 最后一批。修订单沿用原成果类型。日常问答、概念查询、普通办公和用户限定的单件任务按原要求交付。

正式交付后用原生 Markdown 写 10 秒学术摘要。给结论及误差或置信区间、3–5 行核心指标对比表、1–2 句方法边界或物理提醒，以及一个可追问的下一步或评审板框选修订建议。误差无法估计时注明。完整推导留在报告。

中文图使用已注册字体渲染。单独运行数值夹具时 SVG 文字可能依赖阅读端字体，正式验收脚本使用可跨机显示的字形路径。SVG 可用 `rcParams["svg.fonttype"]="path"` 保存字形，回读确认。非正式任务按用户要求交付；依赖文献的非正式首版默认同批附极简 `sources.md`，按 `题名 — https://doi.org/<DOI>` 记真实 DOI，无 DOI 据实列出处。用户明确只要单张纯图就只交图。

## AllRice 运行环境与资源适配

- **专用环境路径（`role: 'env'`，`ro,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/science/materials-characterization-env/diffraction/bin/python`（预装 Linux ARM64 源码编译 C/Fortran 核心的 `GSAS-II`、`scipy`、`numpy`）。此环境不预装 Matplotlib 或 Pillow。把紧凑 CSV/JSON 写入工作目录，回 crystal 绘图，禁止混拼 PYTHONPATH。
  - 确认可真实导入 `GSASIIscriptable` 或调用编译衍射核，不以 GUI 启动代替计算验证。
- **参考数据路径（`role: 'data'`，`ro,noexec,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/refdata/materials-powder-xrd`（Zenodo 20032690 紫水晶/石墨/方解石 Cu $K\alpha$ 实测粉末谱）与 `/opt/refdata/materials-cod`（CC0 实验晶体 CIF 源）。
  - 中间 `.gpx`、`.lst` 暂存文件置于任务可写 staging 目录，最终归档校验完成后清理无用中间态，绝不删除或修改原始 XRD/CIF 输入。
- **推荐线程数与内存档位（4 GiB vs 8 GiB）**：

| 档位 | 适用规模 | 推荐环境变量 | 进程/内存护栏 |
| --- | --- | --- | --- |
| **4 GiB（默认中档）** | 单相至三相常规实验室粉末 XRD（$2{,}000\text{–}10{,}000$ 扫描点）、物相寻峰与分支 Rietveld 精修 | `OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1` | 单线程最稳，避免 Fortran 扩展在多线程 BLAS 下争抢内存与锁 |
| **8 GiB（扩容中档）** | 高分辨同步辐射/中子衍射（$> 30{,}000$ 点）、4 相以上复杂体系、多温度原位 XRD 序列批精修 | `OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1` | 序列精修按帧流式写出摘要 JSON，避免在内存中常驻全部 GPX 对象 |

- **长计算提示与算力接力**：
  - 常规物相初筛与单谱分支精修通常耗时 5–60 秒；原位百谱序列精修若超过 20 分钟，由 A3 受管执行 fence 保护，每完成一帧立即落盘 `candidate_summary.json` 以便续跑。
  - 若需大规模全库 COD 全谱匹配或超复杂非公度结构精修，切入 8 GiB 临时档或经授权的 SSH 算力节点接力并回传 `.gpx`/`.lst`/CIF 与残差数据。
- **标准化交付包与渲染规范**：
  - 交付对象类型为 `research-characterization-bundle`，完整契约见 [交付契约](references/delivery-contract.md)。
  - 完整复现包须产出 `manifest.json`、`environment/lock.json`、`checks/receipt.json`、`results/metrics.json`、`results/peaks.csv`、`results/fit.csv`、`results/residual.csv`、`results/xrd_overlay.svg`（实测谱、拟合谱、差值残差曲线与标定 Bragg 峰位刻度图）及 `results/report.md`（含辩证审查表与证据边界声明）。
  - 随包提供只读可复现基准脚本 [基准脚本](scripts/benchmark.py)。

## 上游来源与许可

- **上游作者与仓库**：R3ze959，`https://github.com/R3ze959/gsas-ii-rietveld-refinement-skill`
- **固定提交 SHA**：`6638e54e5161173ddb3a4bedc8854827b7c8ab67`（严格锁定 **v2.1.0**）
- **上游文件**：`gsas-ii-rietveld-refinement/SKILL.md`（SHA-256: `021b6d10216b51a44dce2ac8d5fa61893146dc685771f88e3908cb6d2ff5e590`）
- **许可证**：`MIT`（详见随包 [原版许可](references/LICENSE.upstream.txt) 与 [上游原文](references/upstream.md)）
- **合规版本冻结说明**：上游自 v2.2.0 起切换为 PolyForm Noncommercial，本技能严格锁定在 MIT 许可的 v2.1.0 提交 `6638e54e5161173ddb3a4bedc8854827b7c8ab67`，禁止无审升级到非商版本。
- **AllRice 适配修改说明**：将描述压缩至 500 字符以内以符合 DSH/AllRice 合同；在保留上游保守分阶段精修与辩证止损核心方法的基础上，整合 AllRice 原创 MAT17 粉末物相初筛规范、`/opt/science/materials-characterization-env` 与 `/opt/refdata/materials-powder-xrd` 路径、4G/8G 档位及 `research-characterization-bundle` 交付与叠图渲染规范。
