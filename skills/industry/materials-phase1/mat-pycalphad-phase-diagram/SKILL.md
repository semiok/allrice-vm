---
name: mat-pycalphad-phase-diagram
description: "用 pycalphad 基于热力学 TDB 数据库计算有限温度 CALPHAD 相平衡、相分数、系联线与杠杆规则验证，区分评估版本并交付计算包。通用计算与中文绘图首选 /opt/science/materials-crystal/crystal/bin/python。"
metadata:
  displayName: "pycalphad 相平衡与相图计算"
  version: "1.1.0"
  matId: "MAT25"
  packId: "materials-science-phase1"
  deliverableType: "research-computation-bundle"
  memoryTierMiB: 4096
---

# pycalphad 相平衡与相图计算（MAT25）

本技能基于 `pycalphad`（Linux ARM64 SymEngine LLVM 后端）从已审核热力学数据库（`.tdb`）计算合金相平衡、摩尔相分数、相成分、系联线（tie-line）与二元/等温截面相图，并对质量守恒、杠杆规则与采样密度收敛性执行强制自检。

通用计算与中文绘图首选 `/opt/science/materials-crystal/crystal/bin/python`。

## 科学工作流与关键守则

1. **TDB 来源、评估范围与哈希强制锁定。** 必须记录每个 `.tdb` 文件的来源、作者/评估年份、许可、适用温度/压力/成分区间以及 SHA-256。对比不同评估版本（例如 Al–Zn 的 Mathon 2000 `AlZn-00Mat.tdb` 与 Dinsdale 2020 `AlZn-20Din-3g.tdb`）时必须保持条件完全一致，并严格区分**文献实验值**与**软件重算值**。
2. **显式声明组元、空位 `VA` 与候选相列表。**
   - 亚点阵模型含空位时必须在组元列表中包含 `VA`（但 `VA` 不作为独立体相摩尔分数条件）；
   - 显式记录任何被排除的相（排除相会把计算变为亚稳态约束平衡）；
   - 对有序/无序耦合模型，遵循 pycalphad 相兼容性规则，不重复选择已被有序模型包含的无序相；
   - 输入必须为**摩尔分数**（K 与 Pa），若是质量百分比（wt%）须显式换算后再调用，绝不静默归一化。
3. **质量守恒、杠杆规则与 `pdens` 加倍收敛检查。**
   - 检查所有活跃顶点（忽略名称为空/NaN 的占位顶点；保留同一相名的多个成分集合以正确表达混溶隙 miscibility gap）的摩尔相分数之和 $\sum f_\phi = 1$（容差 $\le 10^{-6}$）；
   - 重建总成分 $\sum f_\phi x_{i,\phi}$ 对照请求总成分，在两相区独立核验杠杆规则 $f_\beta = (x_{\text{bulk}} - x_\alpha)/(x_\beta - x_\alpha)$；
   - 在临界相变点附近将采样密度 `pdens` 加倍重算（注意：在 `pycalphad 0.12+` 中需通过 `calc_opts={"pdens": ...}` 传入，顶层 `pdens=` 会被忽略并发出告警），检查系统总摩尔 Gibbs 能 `GM`（注意：`GM` 是全系统值而非单相能量）与相分数漂移；
   - 注意 pycalphad 对独立摩尔分数的内部截断（如 `[1e-10, 1 - 1e-10]`），不据此宣称超痕量纯组元精确解。
4. **物理适用边界。** CALPHAD 平衡仅刻画所选数据库在热力学平衡下的稳态相组合，不预测析出动力学、亚稳相滞留或数据库缺失相的性质；数值校验通过不代表该 TDB 对特定实验合金具有实验准确性。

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

**交稿前 30 秒物理直觉自检。** 在一致温压、成分和 TDB 评估域内对照相界与相分数，核对质量守恒和相组成。热力学平衡、动力学能否到达和几何可行性分别说明。 检查符号、单位、量级与残差。偏离典型区间先核对数据和模型假设，保留不确定性与适用边界，勿仅凭拟合优度增加参数或推断机理。

正式数据分析、实验表征、计算模拟或文献综述默认按 [交付契约](references/delivery-contract.md) 交学术四件套。原生工作区用脚本产出真实嵌图的中文 DOCX、PNG 与矢量图、独立 CSV 和复现 ZIP。首版首件为主图，结构化引用按批进入 L1，配套 ZIP 最后一批。修订单沿用原成果类型。日常问答、概念查询、普通办公和用户限定的单件任务按原要求交付。

正式交付后用原生 Markdown 写 10 秒学术摘要。给结论及误差或置信区间、3–5 行核心指标对比表、1–2 句方法边界或物理提醒，以及一个可追问的下一步或评审板框选修订建议。误差无法估计时注明。完整推导留在报告。

中文图使用已注册字体渲染。单独运行数值夹具时 SVG 文字可能依赖阅读端字体，正式验收脚本使用可跨机显示的字形路径。SVG 可用 `rcParams["svg.fonttype"]="path"` 保存字形，回读确认。非正式任务按用户要求交付；依赖文献的非正式首版默认同批附极简 `sources.md`，按 `题名 — https://doi.org/<DOI>` 记真实 DOI，无 DOI 据实列出处。用户明确只要单张纯图就只交图。

## AllRice 运行环境与资源适配

- **专用环境路径（`role: 'env'`，`ro,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/science/materials-phase-equilibrium/phase-equilibrium-portable/bin/python`（预装 `pycalphad >= 0.11.2`、Linux ARM64 `symengine` LLVM 后端、`numpy`、`xarray`、`matplotlib`）。
- **参考数据路径（`role: 'data'`，`ro,noexec,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/refdata/materials-tdb`（已封签 Al–Zn SGTE TDB：`AlZn-00Mat.tdb`、`AlZn-20Din-3g.tdb`）。
  - 禁止从未经审核的远程 URL 直接拉取商业 TDB；用户私有评估 TDB 仅放当前受权项目目录。
- **推荐线程数与内存档位（4 GiB vs 8 GiB）**：

| 档位 | 适用规模 | 推荐环境变量 | 进程/内存护栏 |
| --- | --- | --- | --- |
| **4 GiB（默认中档）** | 2–3 元体系单点/系联线平衡、温度扫描（$\le 200$ 网格点）、二元小区间相图（`pdens ≤ 2000`） | `OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1` | 单线程 LLVM 编译最稳；对复杂体系避免一次对上千温度×成分点做全局三维网格 |
| **8 GiB（扩容中重档）** | 4–6 元高熵/多组元合金等温截面、高密度相图步进扫描（`pdens = 4000–8000`）或批量 Scheil 凝固模拟 | `OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1` | 分温度段计算并落盘 CSV/NetCDF，防止 `xarray` 巨型高维数组触发 cgroup OOM |

- **长计算提示与算力接力**：
  - 二元平衡与小区间相图通常耗时 2–30 秒；多组元（$\ge 5$ 元）高密度相图网格或大范围 `pdens` 收敛扫描可能耗时超过 20 分钟，由 A3 受管执行 fence 保护并分批落盘中间平衡表。
  - 若需 8 组元以上高通量网格扫图，建议切换 8 GiB 临时档或经用户授权的 SSH/HPC 算力接力，回传完整 TDB SHA-256、条件 JSON 与平衡表归档。
- **标准化交付包与渲染规范**：
  - 交付对象类型为 `research-computation-bundle`，完整契约见 [交付契约](references/delivery-contract.md)。
  - 完整复现包须产出 `manifest.json`、`environment/lock.json`、`checks/receipt.json`、`results/metrics.json`、`results/phase_equilibria.csv`、`results/phase_diagram.svg`（带相区标签、系联线端点标注与温度/摩尔分数轴单位的相图或相分数-温度曲线图）及 `results/report.md`。
  - 随包提供只读可复现基准脚本 [基准脚本](scripts/benchmark.py)。

## 上游来源与许可

- **上游作者与仓库**：K-Dense Inc.，`https://github.com/K-Dense-AI/scientific-agent-skills`
- **固定提交 SHA**：`c21d13b3cc2894680229ba9959a53281acb9200e`
- **上游文件**：`skills/pycalphad/SKILL.md`（SHA-256: `7748a9413e22566316893d882596b5c2a321e9e03de93e6097c59a003e899a24`）
- **许可证**：`MIT`（详见随包 [原版许可](references/LICENSE.upstream.txt) 与 [上游原文](references/upstream.md)）
- **AllRice 适配修改说明**：保留上游 Mass Balance、`pdens` 加倍验证、`VA` 空位与混溶隙多顶点规则；移除 `uv run` 在线装包命令，适配 AllRice Linux ARM64 `/opt/science/materials-phase-equilibrium`（SymEngine LLVM）与 `/opt/refdata/materials-tdb`（Al–Zn 双 TDB 对照）、4G/8G 档位及 `research-computation-bundle` 交付契约。
