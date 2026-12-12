---
name: mat-ase-structures
description: "用 ASE 构建、转换与校验晶体/超胞/表面原子结构，核对 CIF 与扩展 XYZ 往返一致性、晶格矩阵、周期边界条件与丢失字段，交付可复现计算包。"
metadata:
  displayName: "ASE 结构格式与超胞变换"
  version: "1.0.0"
  matId: "MAT12"
  packId: "materials-science-phase1"
  deliverableType: "research-computation-bundle"
  memoryTierMiB: 4096
---

# ASE 结构格式与超胞变换（MAT12）

本技能面向原子尺度晶体建模与结构预处理：使用 ASE（Atomic Simulation Environment）完成体相/超胞/表面切面构建、CIF ↔ 扩展 XYZ（`extxyz`）↔ POSCAR ↔ LAMMPS data 往返格式转换、变换矩阵审计以及周期边界条件（PBC）与最小原子间距校验。

## 科学工作流与关键守则

1. **显式记录结构元信息。** 读入或构建任意 `Atoms` 对象后，立即核对并输出：化学式、原子数、晶格矩阵 `cell.array`（Å）、晶胞体积（Å³）、三轴周期性 `pbc`（`[True, True, True]` 或表面 `[True, True, False]`）、分数/笛卡尔坐标模式以及选择性动力学约束（`FixAtoms`）。
2. **变换矩阵可追溯。** 构建超胞优先使用 `ase.build.make_supercell(atoms, P)` 显式记录 $3\times 3$ 整数矩阵 $P$（例如 `[[2,0,0],[0,2,0],[0,0,1]]`），校验 $\det(P) = N_{\text{super}} / N_{\text{prim}}$ 且体积严格放大 $|\det(P)|$ 倍；表面切面必须记录 Miller 指数、层数与真空层厚度（Å）。
3. **往返转换与丢失字段审计。** 格式转换一律写入新文件、绝不覆盖原件；转换后立即反向读回并逐项比对晶格长度/夹角、原子数、元素次序与最小近邻距离。明确列出格式间必然丢失的字段（例如 CIF 转基础 XYZ 丢失晶胞与空间群对称操作；转 `extxyz` 保留 `Lattice` 与 `pbc` 但丢失 CIF 的 `_symmetry_equiv_pos_as_xyz`、占位度与 Debye-Waller 因子；POSCAR 丢失初始磁矩与非标准键信息）。
4. **物理合理性前置拦截。** 交付前必须检查最小原子间距（常规无机晶体禁止 `< 0.8 Å` 重叠）、晶胞右手系（$\det(\text{cell}) > 0$）及原子质量非负。禁止隐式调用未授权外置 DFT 计算器或静默修改坐标精度。

## AllRice 运行环境与资源适配

- **环境激活路径（`role: 'env'`，`ro,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/science/materials-crystal/crystal/bin/python`（预装 ASE `>= 3.26`、NumPy、SciPy、Matplotlib）。
  - 兼容当前只读测试盘前缀：`/opt/allrice/science/envs/materials/test-crystal-20261130/crystal/bin/python` 或 `/opt/allrice/science/envs/chem/test-native-20261130/gpaw/bin/python`。
  - 仅使用只读环境盘内置解释器，严禁在任务内执行 `pip install` / `conda install`。
- **参考数据路径（`role: 'data'`，`ro,noexec,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/refdata/materials-reference`（示例标准 CIF/晶体夹具）与 `/opt/refdata/materials-cod`（只读实验晶体源）。
  - 可写输出、中间轨迹与临时文件一律写入当前任务工作目录（`/work/...` 或临时 scratch），不得向只读盘写入。
- **推荐线程数与内存档位（4 GiB vs 8 GiB）**：

| 档位 | 适用规模 | 推荐环境变量 | 进程/内存护栏 |
| --- | --- | --- | --- |
| **4 GiB（默认轻中档）** | 单胞与常规超胞（$\le 5{,}000$ 原子）、批量 CIF/extxyz 转换、常规表面/缺陷建模 | `OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1` | 优先 2 GiB–4 GiB cgroup 预算，单进程完成 I/O 与矩阵校验 |
| **8 GiB（扩容中档）** | 大超胞（$5{,}000\text{–}100{,}000$ 原子，如多晶/界面/位错构型）或长 MD 轨迹逐帧转换 | `OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=2 MKL_NUM_THREADS=2 PYTHONDONTWRITEBYTECODE=1` | 大轨迹按帧流式迭代（`iread`），禁止一次性将万帧读入列表 |

- **长计算提示与算力接力**：
  - 常规结构构建与格式转换通常在秒级完成；若涉及数万帧轨迹批处理或联合 DFT/MLIP 几何优化超过 20 分钟，任务由受管执行 fence 保护不受 A3 闲置停机中断，应按批次落盘检查点。
  - 若后续需要大规模 DFT 弛豫或数万原子 MD，切入 8 GiB 临时档或经用户显式授权的 SSH/HPC 算力接力，并将输入结构 SHA-256、变换矩阵与远端回执一并归档。
- **标准化交付包与渲染规范**：
  - 交付对象类型为 `research-computation-bundle`，完整 JSON 契约、字段清单与质检门禁见 [交付契约](references/delivery-contract.md)。
  - 必须产出 `manifest.json`、`environment/lock.json`、`checks/receipt.json`、`results/metrics.json`、`results/roundtrip_diff.csv`、`results/structure_projection.svg`（晶胞投影与近邻分布图）与 `results/report.md`，对接科研评审板版本链与数值复算检查。
  - 随包提供只读可复现基准脚本 [基准脚本](scripts/benchmark.py)（仅存档校验，导入时不自动执行）。

## 上游来源与许可

- **上游作者与仓库**：John Kitchin，`https://github.com/jkitchin/skillz`
- **固定提交 SHA**：`4775feec8c945ab6337103ff1606e46c533de14c`
- **上游文件**：`skills/programming/python-ase/SKILL.md`（SHA-256: `7c42a3880348ea2625322c053e1418260db1584cc9148927ccbc5ef6896a7b47`）
- **许可证**：`MIT`（详见随包 [原版许可](references/LICENSE.upstream.txt) 与 [上游原文](references/upstream.md)）
- **AllRice 适配修改说明**：移除上游 frontmatter 中的通配 `allowed-tools: ["*"]` 声明；补充 CIF/扩展 XYZ 往返字段丢失审计、显式超胞变换矩阵校验、Linux ARM64 `/opt/science/` 与 `/opt/refdata/` 挂载规范、4G/8G 档位及 `research-computation-bundle` 交付契约。
