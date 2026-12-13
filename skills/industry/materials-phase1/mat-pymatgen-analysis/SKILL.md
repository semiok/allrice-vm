---
name: mat-pymatgen-analysis
description: "用 pymatgen 完成晶体结构校验、对称性容差扫描、原胞/常规胞标准化、StructureMatcher 对齐与局域配位/相图分析，交付可追溯计算包。通用计算与中文绘图首选 /opt/science/materials-crystal/crystal/bin/python。"
metadata:
  displayName: "pymatgen 晶体结构与性质分析"
  version: "1.1.0"
  matId: "MAT11"
  packId: "materials-science-phase1"
  deliverableType: "research-computation-bundle"
  memoryTierMiB: 4096
---

# pymatgen 晶体结构与性质分析（MAT11）

本技能基于 `pymatgen` 提供严谨、可追溯的晶体结构解析、对称性分析、原胞/常规胞标准化、结构等价性对齐（`StructureMatcher`）、配位环境分析和局域相图计算。所有对称性、匹配与热力学结果一律显式绑定容差与方法参数。

通用计算与中文绘图首选 `/opt/science/materials-crystal/crystal/bin/python`。对 Si 用晶胞体积与原子数反算晶格常数，比较前统一原胞口径。卤化物带隙分列实验与理论，注明温度、物相与泛函，查库值不得称作本轮 DFT。

## 科学工作流与关键守则

1. **安全解析与双通道告警捕获。** 解析 CIF 必须同时捕获 `CifParser.warnings` 与 Python `warnings` 通道（`CifParser(path, check_cif=True).parse_structures(primitive=False, check_occu=True, on_error="raise")`），绝不静默接受位点合并或化学计量比修正；禁止使用 `pickle` 或反序列化不可信 MSON 对象图。
2. **显式区分对象与坐标口径。** 明确记录对象是周期 `Structure` 还是非周期 `Molecule`，单位遵循 Å、度、eV、eV/atom、g/cm³；`Structure` 默认分数坐标，改变前使用 `IStructure` 或 `.copy()` 保护原始来源；报告是否存在部分占位（disorder）及是否已装饰氧化态（禁止无依据隐式推断氧化态）。
3. **对称性容差敏感度扫描。** 调用 `SpacegroupAnalyzer(structure, symprec=..., angle_tolerance=...)` 时必须报告 `symprec`（Å）与 `angle_tolerance`（°），推荐至少扫描 `symprec ∈ {0.001, 0.01, 0.1}` Å 以确认空间群编号、Hermann-Mauguin 符号及 Wyckoff 位置是否对容差敏感。
4. **结构对齐与标准化。** 比较同一材料的不同晶胞表达（例如原胞 vs 常规胞、不同基矢取向）时，使用 `StructureMatcher(ltol=0.2, stol=0.3, angle_tol=5.0)` 显式记录容差、RMS 位移与晶格映射矩阵，并输出 `get_primitive_standard_structure()` 与 `get_conventional_standard_structure()` 两份标准化 CIF 及其 SHA-256。
5. **相图方法一致性与离线默认。** 构造 `PhaseDiagram` 仅允许混用同一 DFT 泛函、赝势与能量修正方案（如统一 MP2020Compatibility）的条目，明确凸包结果以所给条目集合为条件。外部 Materials Project API 默认关闭；如确需在线查询，必须走 AllRice 宿主代理且密钥绝不进入 Guest 或交付产物。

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

**交稿前 30 秒物理直觉自检。** 核对实验晶格常数及误差，检查单相组成区间的 Vegard 趋势，记录温压、应变和对称性容差。几何匹配与热力学稳定性分开判定，凸包结论注明能量修正和参考相集合。 检查符号、单位、量级与残差。偏离典型区间先核对数据和模型假设，保留不确定性与适用边界，勿仅凭拟合优度增加参数或推断机理。

正式数据分析、实验表征、计算模拟或文献综述默认按 [交付契约](references/delivery-contract.md) 交学术四件套。原生工作区用脚本产出真实嵌图的中文 DOCX、PNG 与矢量图、独立 CSV 和复现 ZIP。首版首件为主图，结构化引用按批进入 L1，配套 ZIP 最后一批。修订单沿用原成果类型。日常问答、概念查询、普通办公和用户限定的单件任务按原要求交付。

正式交付后用原生 Markdown 写 10 秒学术摘要。给结论及误差或置信区间、3–5 行核心指标对比表、1–2 句方法边界或物理提醒，以及一个可追问的下一步或评审板框选修订建议。误差无法估计时注明。完整推导留在报告。

中文图使用已注册字体渲染。单独运行数值夹具时 SVG 文字可能依赖阅读端字体，正式验收脚本使用可跨机显示的字形路径。SVG 可用 `rcParams["svg.fonttype"]="path"` 保存字形，回读确认。非正式任务按用户要求交付；依赖文献的非正式首版默认同批附极简 `sources.md`，按 `题名 — https://doi.org/<DOI>` 记真实 DOI，无 DOI 据实列出处。用户明确只要单张纯图就只交图。

## AllRice 运行环境与资源适配

- **专用环境路径（`role: 'env'`，`ro,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/science/materials-crystal/crystal/bin/python`（预装 `pymatgen`、`spglib`、`ase`、`numpy`、`scipy`、`matplotlib`）。
  - 仅使用预装只读栈，禁止在 VM 内执行 `uv pip install` / `pip install`。
- **参考数据路径（`role: 'data'`，`ro,noexec,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/refdata/materials-reference`（SSSP 赝势与 GPAW 数据，无标准 CIF 夹具）、`/opt/refdata/materials-cod`（离线实验 CIF 参考）。
  - 严禁在代码、日志、清单或交付 JSON 中出现任何 `MP_API_KEY` 明文凭据。
- **推荐线程数与内存档位（4 GiB vs 8 GiB）**：

| 档位 | 适用规模 | 推荐环境变量 | 进程/内存护栏 |
| --- | --- | --- | --- |
| **4 GiB（默认轻中档）** | 单结构/小批量结构（$\le 500$ 结构）对称性、标准化、配位分析与 2–4 元局域相图 | `OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1` | 2 GiB–4 GiB 预算即可平稳运行，禁用多进程 fork 拷贝大结构列表 |
| **8 GiB（扩容中档）** | 大批量结构去重（$1{,}000\text{–}10{,}000$ 条 `group_structures`）、复杂多元（$\ge 5$ 元）相图或大超胞 Voronoi/CrystalNN | `OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=2 MKL_NUM_THREADS=2 PYTHONDONTWRITEBYTECODE=1` | 分批序列化为确定性 JSON，避免常驻内存膨胀触发 cgroup 限流 |

- **长计算提示与算力接力**：
  - 常规分析毫秒至数秒完成；万级结构两两匹配或高维化学空间凸包若耗时超过 20 分钟，按化学体系分片并在受管执行 fence 下落盘中间 JSON，防止单次 OOM。
  - 若需后续高通量 DFT 校核，请切换 8 GiB 临时档或经用户授权的 SSH/HPC 算力接力，并将输入结构 SHA-256、兼容修正方案与回执一并归档。
- **标准化交付包与渲染规范**：
  - 交付对象类型为 `research-computation-bundle`，完整契约见 [交付契约](references/delivery-contract.md)。
  - 完整复现包须产出 `manifest.json`、`environment/lock.json`、`checks/receipt.json`、`results/metrics.json`、`results/symmetry_sweep.csv`、`results/standardized_conventional.cif`、`results/standardized_primitive.cif`、`results/symmetry_comparison.svg` 及 `results/report.md`。
  - 随包提供只读可复现基准脚本 [基准脚本](scripts/benchmark.py)。

## 上游来源与许可

- **上游作者与仓库**：K-Dense Inc.，`https://github.com/K-Dense-AI/scientific-agent-skills`
- **固定提交 SHA**：`c21d13b3cc2894680229ba9959a53281acb9200e`
- **上游文件**：`skills/pymatgen/SKILL.md`（SHA-256: `4a106d7682cd9881765700d534cb419458ba407935a59168547da1ae6ea4b6b1`）
- **许可证**：`MIT`（详见随包 [原版许可](references/LICENSE.upstream.txt) 与 [上游原文](references/upstream.md)）
- **AllRice 适配修改说明**：精简描述至 500 字符内、移除 Claude `allowed-tools` 与在线 `uv` 安装命令；明确离线优先与宿主代理密钥隔离边界；补充 `/opt/science/`、`/opt/refdata/` 路径、4G/8G 内存线程档位及标准化 `research-computation-bundle` 交付契约。
