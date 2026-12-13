---
name: mat-qe-dft-convergence
description: "用 Quantum ESPRESSO (pw.x) 执行平面波 DFT 截断能与 k 点网格独立收敛测试及基础 SCF/弛豫计算，固定赝势摘要并交付标准计算包。通用计算与中文绘图首选 /opt/science/materials-crystal/crystal/bin/python。专用 chem 卷待挂载，不承诺求解。"
metadata:
  displayName: "Quantum ESPRESSO DFT 收敛与基础算例"
  version: "1.1.0"
  matId: "MAT01"
  packId: "materials-science-phase1"
  deliverableType: "research-computation-bundle"
  memoryTierMiB: 4096
---

# Quantum ESPRESSO DFT 收敛与基础算例（MAT01）

**当前能力**　chem-qe 待挂载。示例、@ 提及和按名读取都不启动求解器。可读指引、准备输入。用 ASE 准备硅晶胞、核对 SSSP 赝势摘要、写出并读回 SCF 输入。不得报告能量或收敛阈值已达标。 对本地求解请求先说明缺少的卷和未执行的步骤，不执行待挂载求解器或其基准，不用系统程序、模拟数值或其他方法冒充结果。下文求解步骤仅供相应环境正式挂载后使用。

本技能基于 Quantum ESPRESSO（`pw.x`）执行可审计、可复现的平面波第一性原理（DFT）截断能（`ecutwfc` / `ecutrho`）与 k 点网格独立收敛扫描，以及基础单点 SCF 与结构弛豫（`relax` / `vc-relax`）。

通用计算与中文绘图首选 `/opt/science/materials-crystal/crystal/bin/python`。专用 chem 卷待挂载，不承诺求解。

## 科学工作流与关键守则

1. **赝势显式锁定与单位自检。** 必须在清单中记录每个元素 UPF 文件的精确文件名、泛函（如 PBE/PBEsol）、系列版本（如 SSSP 1.3 Efficiency/Precision 或 PseudoDojo）及 SHA-256。严禁混淆单位：QE 内部能量与截断用 **Ry**（$1\text{ Ry} = 13.605693122994\text{ eV}$），`degauss` 展宽用 **Ry**（例如 `0.005 Ry ≈ 0.068 eV`，误填 eV 数值会导致展宽放大 ~14 倍），长度默认 bohr（卡片声明 `{angstrom}` 或 `{alat}` 时以声明为准）。
2. **USPP/PAW 必须显式设置 `ecutrho`。** 模守恒赝势（NC）默认 `ecutrho = 4 × ecutwfc`；超软赝势（USPP）或 PAW **必须**显式设定 `ecutrho = 8–12 × ecutwfc`，否则会出现无报错的静默能量与受力错误。
3. **截断能与 k 点独立单变量扫描。**
   - 先固定较密 k 网格（如 Si 原胞 `4×4×4`，FCC 立方半导体使用 Monkhorst-Pack 偏移 `1 1 1` 以加速布里渊区收敛；六方/三角晶系如石墨烯须坚持 `0 0 0` $\Gamma$ 居中），逐步提高 `ecutwfc`（如 `24, 30, 36, 40, 48, 50 Ry`），计算相邻档位每原子总能差 $|\Delta E / N_{\text{atom}}|$（eV/atom）及受力/应力差；
   - 再固定已收敛截断能，独立加密 k 网格（如 `2×2×2, 4×4×4, 6×6×6, 8×8×8`）；
   - 以明确阈值（默认每原子 `5 meV`，声子/高精度力学收紧至 `1 meV`）给出逐点判定；若区间内未达标必须如实标注 `converged: false`，严禁虚报收敛。
4. **独立 `prefix` 与终止核验。** 每次扫描必须使用独立 `prefix`（或 `disk_io='none'`）避免覆盖 `.save/` 波函数目录；仅当输出同时包含 `convergence has been achieved`、`!` 总能行与 `JOB DONE.` 且进程退出码为 0 时记为成功。`vc-relax` 完成后必须追加一次固定晶胞 `scf` 重算能量与应力。
5. **非收敛排错边界。** 若 SCF 震荡，可适度降低 `mixing_beta`（`0.5 → 0.2`）、调大 `electron_maxstep` 或金属体系改用 Methfessel-Paxton (`mp`) 展宽；禁止通过放宽 `conv_thr` 掩盖不收敛。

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

**交稿前 30 秒物理直觉自检。** 核对每原子能量变化、弛豫力和晶格量级，比较同泛函、赝势及条件下的参考值。区分截断能与 k 点数值收敛、结构几何合理性及相稳定性。 检查符号、单位、量级与残差。偏离典型区间先核对数据和模型假设，保留不确定性与适用边界，勿仅凭拟合优度增加参数或推断机理。

正式数据分析、实验表征、计算模拟或文献综述默认按 [交付契约](references/delivery-contract.md) 交学术四件套。原生工作区用脚本产出真实嵌图的中文 DOCX、PNG 与矢量图、独立 CSV 和复现 ZIP。首版首件为主图，结构化引用按批进入 L1，配套 ZIP 最后一批。修订单沿用原成果类型。日常问答、概念查询、普通办公和用户限定的单件任务按原要求交付。

正式交付后用原生 Markdown 写 10 秒学术摘要。给结论及误差或置信区间、3–5 行核心指标对比表、1–2 句方法边界或物理提醒，以及一个可追问的下一步或评审板框选修订建议。误差无法估计时注明。完整推导留在报告。

中文图使用已注册字体渲染。单独运行数值夹具时 SVG 文字可能依赖阅读端字体，正式验收脚本使用可跨机显示的字形路径。SVG 可用 `rcParams["svg.fonttype"]="path"` 保存字形，回读确认。非正式任务按用户要求交付；依赖文献的非正式首版默认同批附极简 `sources.md`，按 `题名 — https://doi.org/<DOI>` 记真实 DOI，无 DOI 据实列出处。用户明确只要单张纯图就只交图。

## AllRice 运行环境与资源适配

- **专用环境路径（`role: 'env'`，`ro,nosuid,nodev`）**：
  - 待挂载，当前不可用，封盘后路径为 `/opt/science/chem-qe/bin/pw.x`（预装 `conda-forge` Quantum ESPRESSO `7.5+`、Wannier90 及配套 Python 后处理环境；注意 Ubuntu 24.04 系统源 `quantum-espresso 6.7` 在 ARM64 上因 `_FORTIFY_SOURCE=3` 存在 `__snprintf_chk` 读赝势崩溃，必须使用 `conda-forge` 7.5+ 封盘构建）。
  - 禁止在运行时下载或编译赝势/求解器。
- **参考数据路径（`role: 'data'`，`ro,noexec,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/refdata/materials-reference`（已验封 `sssp/efficiency/Si.pbe-n-rrkjus_psl.1.0.0.UPF` 等 SSSP UPF 赝势库与 `gpaw/` 数据）与 `/opt/refdata/materials-cod`（若未挂载 `/opt/science/chem-qe`，须向用户说明待传输 `chem-qe` 环境盘）。
  - 计算 `outdir` 仅指向当前任务可写目录，绝不写入 `/opt/refdata/`。
- **推荐线程数与内存档位（4 GiB vs 8 GiB）**：

| 档位 | 适用规模 | 推荐环境变量与并行参数 | 进程/内存护栏 |
| --- | --- | --- | --- |
| **4 GiB（标准单胞/小收敛档）** | 2–12 原子原胞/小常规胞、`ecutwfc ≤ 60 Ry`、单步 SCF 与独立收敛扫描 | `OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1`（单进程 `pw.x` 或 `mpirun -np 2` 且 `OMP_NUM_THREADS=1`） | 严禁同时设置高 MPI 进程数与高 `OMP_NUM_THREADS` 导致线程超订与内存倍增 |
| **8 GiB（中重档）** | 12–48 原子超胞、中等 k 网格、`vc-relax`、金属体系高展宽/自旋极化（`nspin=2`） | `OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=1`，必要时启用 k 点池并行 `mpirun -np 2 pw.x -npool 2` | cgroup `memory.high` 触发前优先设 `disk_io='none'`（仅 SCF）或收敛后清理大 `wfc*.dat` |

- **长计算提示与算力接力**：
  - 小原胞收敛扫描在 ARM64 CPU 通常耗时 10–120 秒；若超胞弛豫、密 k 网格 DOS/能带或 `ph.x` DFPT 声子预计超过 20 分钟，受管任务具备 A3 闲置停机豁免，但须逐点独立落盘 JSON/CSV 以便中断续跑。
  - 超过 48 原子超胞、HSE06 杂化泛函或生产级声子/NEB 任务，必须提示用户切换 8 GiB 临时档或通过已授权 SSH/HPC 算力接力运行，远端回传完整 `.in`/`.out`/UPF SHA-256 校验后再封装入包。
- **标准化交付包与渲染规范**：
  - 交付对象类型为 `research-computation-bundle`，完整契约见 [交付契约](references/delivery-contract.md)。
  - 完整复现包须产出 `manifest.json`、`environment/lock.json`、`checks/receipt.json`、`results/metrics.json`、`results/convergence.csv`、`results/convergence_curves.svg`（双联图：截断能收敛曲线 + k 点收敛曲线，标注阈值线与单位 eV/atom）及 `results/report.md`。
  - 随包提供只读可复现基准脚本 [基准脚本](scripts/benchmark.py)。

## 上游来源与许可

- **上游作者与仓库**：Seifallah Elfetni / `deep-matter-chem-skills` contributors，`https://github.com/SFETNI/Deep-Matter-Chem-Skills`
- **固定提交 SHA**：`0a3ad100a791b8e34facb423e4514a1ba4bd027f`
- **上游文件**：`skills/electronic-structure/quantum-espresso/SKILL.md`（SHA-256: `20326cf47c9808bdd671ea8fad1f4e0d3458c3612099c835bfa71f2db8495ce9`）
- **许可证**：`MIT`（详见随包 [原版许可](references/LICENSE.upstream.txt) 与 [上游原文](references/upstream.md)）
- **AllRice 适配修改说明**：重构 frontmatter 以符合 DSH `FileSystemSkillProvider` 合同（补齐 `description` 与 `metadata`）；绑定 AllRice Linux ARM64 `/opt/science/chem-qe` 与 `/opt/refdata/materials-reference` 只读盘、4G/8G 线程内存档位、A3 长任务与 SSH 算力接力边界及 `research-computation-bundle` 交付契约。
