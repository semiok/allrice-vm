---
name: mat-lammps-elastic-md
description: "用 LAMMPS 执行经典分子动力学与准静态弹性/体积模量模拟，核对单位制、力场摘要、应力-应变与能量曲率交叉验证，交付标准计算包。"
metadata:
  displayName: "LAMMPS 分子动力学与弹性模拟"
  version: "1.0.0"
  matId: "MAT05"
  packId: "materials-science-phase1"
  deliverableType: "research-computation-bundle"
  memoryTierMiB: 4096
---

# LAMMPS 分子动力学与弹性模拟（MAT05）

本技能基于 LAMMPS 执行经典分子动力学（NVE/NVT/NPT）与固体弹性常数/体积模量计算，强调单位制一致性、力场文件 SHA-256 锁定、平衡态诊断及压力斜率与能量曲率双重物理交叉核对。

## 科学工作流与关键守则

1. **单位制与力场严格匹配。** `units` 必须是脚本首条物理命令：金属 EAM/MEAM 及多数机器学习势采用 `units metal`（Å、eV、ps、K、bar）；有机/生物分子力场常用 `units real`（Å、kcal/mol、fs、K、atm）。`pair_style`（如 `eam` vs `eam/alloy`）与 `pair_coeff` 元素次序必须与势文件格式及原子类型严格一致，并将力场文件 SHA-256 与出处写入清单。
2. **时间步与控温/控压阻尼防呆。** 金属 EAM 步长通常 `0.001–0.002 ps`（1–2 fs）；共价 Tersoff 用 `0.0005–0.001 ps`；含 H 键或 ReaxFF 用 `0.0001–0.0005 ps`。在 `units metal` 下 Nosé-Hoover `Tdamp` 约为 $100\Delta t$（`0.1 ps`），切忌照搬 `real` 单位的 `100`（会变成 100 ps 导致控温失效）。
3. **弹性模量与应力-应变双口径复核。**
   - 施加体应变前**必须**先通过 `fix box/relax iso 0.0` + `minimize` 求得所选力场自身的零压平衡晶格常数 $a_0$（例如 `Al_mm.eam.fs` 平衡 $a_0 = 4.0453\text{ Å}$、`P ≈ 0 GPa`，若直接套用实验值会导致残余拉压应力扭曲弹性斜率）；再围绕 $a_0$ 施加线性弹性区小应变（如 $\pm 1\%$ 至 $\pm 2\%$）；
   - 体积模量同时按**压力-体积斜率** $B_P = -V_0 \frac{\Delta P}{\Delta V}$ 与**能量-体积二阶曲率** $B_E = V_0 \frac{\partial^2 E}{\partial V^2}$（$1\text{ eV}/\text{Å}^3 = 160.21766208\text{ GPa}$，$1\text{ bar} = 10^{-4}\text{ GPa}$）独立计算并核对偏差（要求 $< 5\%$）；
   - 计算全弹性张量 $C_{ij}$ 时按晶系对称性核验（例如立方晶系 $C_{11}, C_{12}, C_{44}$ 与 Born 稳定性判据 $C_{11} > |C_{12}|$, $C_{11}+2C_{12}>0$, $C_{44}>0$）。
4. **MD 平衡与重启规范。** 跑生产轨迹前必须先 `minimize` 消除原子重叠再重新 `velocity create`（固定随机种子且 `mom yes rot yes`）；输出 `thermo_style custom step temp press vol etotal ke pe` 核查总能无漂移；长轨迹通过 `restart` 二进制文件续算而非仅靠 `write_data`。

## AllRice 运行环境与资源适配

- **环境激活路径（`role: 'env'`，`ro,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/science/chem-lammps/bin/lmp`（预装 LAMMPS `stable_22Jul2025` 及 Python 驱动接口）。
  - 兼容当前只读测试盘前缀：`/opt/allrice/science/envs/chem/test-native-20261130/lammps/bin/lmp`（或同名 `lammps`）。
- **参考数据路径（`role: 'data'`，`ro,noexec,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/refdata/chem-eam`（已封签 EAM/EAM-FS/EAM-alloy 金属势文件，如 `Al99.eam.alloy`、`Al_mm.eam.fs`、`Al_jnp.eam`）与 `/opt/refdata/materials-reference`（若未挂载 `/opt/science/chem-lammps` 或 `/opt/refdata/chem-eam`，须向用户说明待传输对应环境/数据盘，严禁捏造模拟结果）。
  - 所有轨迹 `dump`、日志与 `restart` 文件均写入任务可写目录，绝不写入 `/opt/refdata/`。
- **推荐线程数与内存档位（4 GiB vs 8 GiB）**：

| 档位 | 适用规模 | 推荐环境变量与并行参数 | 进程/内存护栏 |
| --- | --- | --- | --- |
| **4 GiB（默认中档）** | 100–10,000 原子弹性张量/体模量扫描、短时 NVT/NPT 平衡（$\le 50\text{ ps}$） | `OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=1`（`lmp -in script.in -log none`） | 开启 `neigh_modify every 1 delay 0 check yes`，控制 `dump` 采样间隔防磁盘爆满 |
| **8 GiB（扩容中重档）** | 10,000–200,000 原子大超胞力学拉伸、长时扩散/热导率计算（$0.5\text{–}5\text{ ns}$）或 MLIP-LAMMPS 耦合 | `OMP_NUM_THREADS=2` 或 `mpirun -np 4 lmp`（配合 `OMP_NUM_THREADS=1`） | 控制每 50,000 步写 `restart`，避免未控体积的 ASCII `dump` 撑爆工作盘 |

- **长计算提示与算力接力**：
  - 百原子级弹性常数与体积模量扫描在 ARM64 CPU 上通常 `< 5 s`；纳米尺度长时间拉伸、位错演化或纳秒级 MLIP MD 超过 20 分钟时，受管执行受 A3 闲置豁免保护，需按阶段写 `restart` 与 `thermo` 摘要。
  - 超出 8 GiB 或需 GPU 加速（如 Kokkos/MLIP 百万原子模拟）的任务，须提示用户切换 8 GiB 临时档或经授权的 SSH/HPC 节点接力，并带回势文件 SHA-256、输入脚本、日志与弹性/轨迹摘要入包。
- **标准化交付包与渲染规范**：
  - 交付对象类型为 `research-computation-bundle`，完整契约见 [交付契约](references/delivery-contract.md)。
  - 必须产出 `manifest.json`、`environment/lock.json`、`checks/receipt.json`、`results/metrics.json`、`results/eos_strain.csv`、`results/eos_bulk_modulus.svg`（能量-体积抛物线与压力-应变线性拟合双联图，标注 $B_P$、$B_E$ 及单位 GPa）与 `results/report.md`。
  - 随包提供只读可复现基准脚本 [基准脚本](scripts/benchmark.py)。

## 上游来源与许可

- **上游作者与仓库**：Seifallah Elfetni / `deep-matter-chem-skills` contributors，`https://github.com/SFETNI/Deep-Matter-Chem-Skills`
- **固定提交 SHA**：`0a3ad100a791b8e34facb423e4514a1ba4bd027f`
- **上游文件**：`skills/atomistic-md/lammps-workflow/SKILL.md`（SHA-256: `4e37dd96f66730fbe0be7fef352d2d03ec5daa31736801a63eae9f6bc8b471b0`）
- **许可证**：`MIT`（详见随包 [原版许可](references/LICENSE.upstream.txt) 与 [上游原文](references/upstream.md)）
- **合规排除说明**：MET-301 调研清单另列有南开大学 `JCLiuGroup/AI-Computational-Chemist`（commit `e27b555ecfee3a7b66472c19c93b01ad0a1ccae1`），经核查其 `LICENSE` 原件为 `CC BY-NC 4.0`（禁止商业使用），不满足 AllRice 一期商用许可准入条件（仅 MIT/Apache/LGPL），故本技能**未引用或抄录任何 JCLiu 原文**，完全采用 MIT 许可的 `SFETNI/Deep-Matter-Chem-Skills` 上游进行适配。
- **AllRice 适配修改说明**：重构 frontmatter 为 DSH 规范格式；增加压力斜率与能量曲率双重体模量交叉检验、`/opt/science/chem-lammps` 与 `/opt/refdata/chem-eam` 路径、4G/8G 资源表与 `research-computation-bundle` 交付契约。
