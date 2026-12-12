---
name: mat-pymatgen-analysis
description: "用 pymatgen 完成晶体结构校验、对称性容差扫描、原胞/常规胞标准化、StructureMatcher 对齐与局域配位/相图分析，交付可追溯计算包。"
metadata:
  displayName: "pymatgen 晶体结构与性质分析"
  version: "1.0.0"
  matId: "MAT11"
  packId: "materials-science-phase1"
  deliverableType: "research-computation-bundle"
  memoryTierMiB: 4096
---

# pymatgen 晶体结构与性质分析（MAT11）

本技能基于 `pymatgen` 提供严谨、可追溯的晶体结构解析、对称性分析、原胞/常规胞标准化、结构等价性对齐（`StructureMatcher`）、配位环境分析和局域相图计算。所有对称性、匹配与热力学结果一律显式绑定容差与方法参数。

## 科学工作流与关键守则

1. **安全解析与双通道告警捕获。** 解析 CIF 必须同时捕获 `CifParser.warnings` 与 Python `warnings` 通道（`CifParser(path, check_cif=True).parse_structures(primitive=False, check_occu=True, on_error="raise")`），绝不静默接受位点合并或化学计量比修正；禁止使用 `pickle` 或反序列化不可信 MSON 对象图。
2. **显式区分对象与坐标口径。** 明确记录对象是周期 `Structure` 还是非周期 `Molecule`，单位遵循 Å、度、eV、eV/atom、g/cm³；`Structure` 默认分数坐标，改变前使用 `IStructure` 或 `.copy()` 保护原始来源；报告是否存在部分占位（disorder）及是否已装饰氧化态（禁止无依据隐式推断氧化态）。
3. **对称性容差敏感度扫描。** 调用 `SpacegroupAnalyzer(structure, symprec=..., angle_tolerance=...)` 时必须报告 `symprec`（Å）与 `angle_tolerance`（°），推荐至少扫描 `symprec ∈ {0.001, 0.01, 0.1}` Å 以确认空间群编号、Hermann-Mauguin 符号及 Wyckoff 位置是否对容差敏感。
4. **结构对齐与标准化。** 比较同一材料的不同晶胞表达（例如原胞 vs 常规胞、不同基矢取向）时，使用 `StructureMatcher(ltol=0.2, stol=0.3, angle_tol=5.0)` 显式记录容差、RMS 位移与晶格映射矩阵，并输出 `get_primitive_standard_structure()` 与 `get_conventional_standard_structure()` 两份标准化 CIF 及其 SHA-256。
5. **相图方法一致性与离线默认。** 构造 `PhaseDiagram` 仅允许混用同一 DFT 泛函、赝势与能量修正方案（如统一 MP2020Compatibility）的条目，明确凸包结果以所给条目集合为条件。外部 Materials Project API 默认关闭；如确需在线查询，必须走 AllRice 宿主代理且密钥绝不进入 Guest 或交付产物。

## AllRice 运行环境与资源适配

- **环境激活路径（`role: 'env'`，`ro,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/science/materials-crystal/crystal/bin/python`（预装 `pymatgen`、`spglib`、`ase`、`numpy`、`scipy`、`matplotlib`）。
  - 兼容当前只读测试盘前缀：`/opt/allrice/science/envs/materials/test-crystal-20261130/crystal/bin/python`。
  - 仅使用预装只读栈，禁止在 VM 内执行 `uv pip install` / `pip install`。
- **参考数据路径（`role: 'data'`，`ro,noexec,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/refdata/materials-reference`（标准结构夹具）、`/opt/refdata/materials-cod`（离线实验 CIF 参考）。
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
  - 必须产出 `manifest.json`、`environment/lock.json`、`checks/receipt.json`、`results/metrics.json`、`results/symmetry_sweep.csv`、`results/standardized_conventional.cif`、`results/standardized_primitive.cif`、`results/symmetry_comparison.svg` 及 `results/report.md`。
  - 随包提供只读可复现基准脚本 [基准脚本](scripts/benchmark.py)。

## 上游来源与许可

- **上游作者与仓库**：K-Dense Inc.，`https://github.com/K-Dense-AI/scientific-agent-skills`
- **固定提交 SHA**：`c21d13b3cc2894680229ba9959a53281acb9200e`
- **上游文件**：`skills/pymatgen/SKILL.md`（SHA-256: `4a106d7682cd9881765700d534cb419458ba407935a59168547da1ae6ea4b6b1`）
- **许可证**：`MIT`（详见随包 [原版许可](references/LICENSE.upstream.txt) 与 [上游原文](references/upstream.md)）
- **AllRice 适配修改说明**：精简描述至 500 字符内、移除 Claude `allowed-tools` 与在线 `uv` 安装命令；明确离线优先与宿主代理密钥隔离边界；补充 `/opt/science/`、`/opt/refdata/` 路径、4G/8G 内存线程档位及标准化 `research-computation-bundle` 交付契约。
