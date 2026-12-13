---
name: mat-mlip-mace-chgnet
description: "在 Linux ARM64 CPU 上用 MACE-MP-0 与 CHGNet 执行通用机器学习原子势能量/受力/应力推断、微调规范检查及受限步数晶体结构松弛，交付标准计算包。通用计算与中文绘图首选 /opt/science/materials-crystal/crystal/bin/python。专用 chem 卷待挂载，不承诺求解。"
metadata:
  displayName: "机器学习原子势推断与松弛（MACE / CHGNet）"
  version: "1.1.0"
  matId: "MAT08/MAT10"
  packId: "materials-science-phase1"
  deliverableType: "research-computation-bundle"
  memoryTierMiB: 8192
---

# 机器学习原子势推断与松弛（MACE / CHGNet，MAT08 & MAT10）

**当前能力**　chem-mlip-cpu 待挂载。示例、@ 提及和按名读取都不启动求解器。可读指引、准备输入。用 ASE 准备并读回扩展 XYZ，核对元素、晶胞、周期性与模型要求。权重盘不能证明 MACE 或 CHGNet 已安装，也不能据此声称 CHGNet 检查点可用。 对本地求解请求先说明缺少的卷和未执行的步骤，不执行待挂载求解器或其基准，不用系统程序、模拟数值或其他方法冒充结果。下文求解步骤仅供相应环境正式挂载后使用。

**独立 MatterSim 路径**　用户选择 MatterSim 时，可用 `/opt/science/materials-mattersim/mattersim-cpu/bin/python` 与本地 1M 权重单独计算，如实标注模型、输入和单位。不得用它替代指定的 MACE 或 CHGNet。在当前只读 1.2.2 环境中，启动前另设 `KMP_AFFINITY=disabled OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1`。在导入计算器前用本进程同步日志，避免沙箱中不可用的多进程队列。保留诊断，失败时报告实际错误。

```python
import sys
from mattersim.utils import logger_utils as log

log.handlers["console"] = log.logger.add(sys.stdout, filter=log.log_filter, enqueue=False)
from mattersim.forcefield import MatterSimCalculator

calc = MatterSimCalculator(
    load_path="/opt/refdata/materials-phase1-models/mattersim-v1.0.0-1M.pth", device="cpu"
)
```

本技能整合 **MACE**（MAT08：多体等变通用势推断与微调规范）与 **CHGNet**（MAT10：含磁矩与电荷信息的通用晶体图神经网络势推断与结构松弛），全部面向 Linux ARM64 PyTorch CPU 只读封签权重运行，严禁隐式联网下载未审核权重。

通用计算与中文绘图首选 `/opt/science/materials-crystal/crystal/bin/python`。专用 chem 卷待挂载，不承诺求解。

## 科学工作流与关键守则

1. **权重许可与哈希强制锁定。**
   - **MACE**：商用共享盘仅允许加载 MIT 许可的已封签权重（`MACE-MP-0 small / medium / large`，SHA-256 见数据盘 `source.json`）。`MACE-OFF23` 采用 Academic Software Licence（B 档非商），严禁写入商用共享盘或对外产品交付。
   - **CHGNet**：采用官方 PyTorch CPU 接口（`CHGNet.load(use_device="cpu")` 或本地固定 `.pth.tar` 权重路径），**彻底剥离**上游 MindSpore/Ascend NPU (`npu-smi`/`torch_npu`) 依赖；记录 CHGNet 代码许可（Modified BSD-3）与权重训练数据源（MPtrj）适用域。
2. **单点推断物理不变量校验。** 对形变/未弛豫晶胞执行能量（eV/atom）、原子力（eV/Å）、应力张量（eV/Å³ 或 GPa，明确换算 $1\text{ eV}/\text{Å}^3 = 160.21766208\text{ GPa}$）及 CHGNet 原子磁矩（$\mu_B$）预测后，必须校验：(a) 所有张量有限无 NaN/Inf；(b) 净合力近零 $\|\sum_i \mathbf{F}_i\| < 10^{-3}\text{ eV/Å}$；(c) 刚体平移不变性。
3. **结构松弛步数上限与终止记录。** 使用 `ase.optimize.BFGS/FIRE`（配合 `FrechetCellFilter`）或 `chgnet.model.StructOptimizer` 时，显式设置 `fmax`（如 `0.02–0.05 eV/Å`）与 `steps` 上限（小样默认 `50` 步），逐帧记录每步能量、最大力 $F_{\max}$、体积及最终终止原因（`converged` / `max_steps_reached`）；未达力阈值时绝不伪装成已收敛。
4. **微调数据防泄漏与单位陷阱（MACE）。**
   - 按**母结构/原型分组**划分训练/验证/留出测试集，严禁将同一轨迹相邻帧同时放入训练集与留出集；无新标签时仅执行基线推断并明确标注 `finetuned: false`；
   - VASP 原始应力单位为 kB，导入 MACE 前必须乘以 $-1/160.21766208$ 转为 eV/Å³；小数据集（$< 500$ 结构）优先冻结主干（`freeze_backbone=True`）并沿用基础模型原子参考能 `E0s`；注意学习率敏感性（MACE-MP-0 默认 `lr=0.01`，而 MACE-OMAT 需 `lr=1e-4`）。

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

**交稿前 30 秒物理直觉自检。** 核对键长、应变、单位原子能量和力的量级，注明训练适用域及参考方法。小残余力只支持弛豫停止判定；稳定性需在一致能量基准下比较结构或物相。 检查符号、单位、量级与残差。偏离典型区间先核对数据和模型假设，保留不确定性与适用边界，勿仅凭拟合优度增加参数或推断机理。

正式数据分析、实验表征、计算模拟或文献综述默认按 [交付契约](references/delivery-contract.md) 交学术四件套。原生工作区用脚本产出真实嵌图的中文 DOCX、PNG 与矢量图、独立 CSV 和复现 ZIP。首版首件为主图，结构化引用按批进入 L1，配套 ZIP 最后一批。修订单沿用原成果类型。日常问答、概念查询、普通办公和用户限定的单件任务按原要求交付。

正式交付后用原生 Markdown 写 10 秒学术摘要。给结论及误差或置信区间、3–5 行核心指标对比表、1–2 句方法边界或物理提醒，以及一个可追问的下一步或评审板框选修订建议。误差无法估计时注明。完整推导留在报告。

中文图使用已注册字体渲染。单独运行数值夹具时 SVG 文字可能依赖阅读端字体，正式验收脚本使用可跨机显示的字形路径。SVG 可用 `rcParams["svg.fonttype"]="path"` 保存字形，回读确认。非正式任务按用户要求交付；依赖文献的非正式首版默认同批附极简 `sources.md`，按 `题名 — https://doi.org/<DOI>` 记真实 DOI，无 DOI 据实列出处。用户明确只要单张纯图就只交图。

## AllRice 运行环境与资源适配

- **专用环境路径（`role: 'env'`，`ro,nosuid,nodev`）**：
  - 待挂载，当前不可用，封盘后路径为 `/opt/science/chem-mlip-cpu/bin/python`（预装 PyTorch CPU ARM64、`mace-torch`、`e3nn==0.4.4`、`chgnet`、`ase`、`pymatgen`；注意 `e3nn>=0.5` 反序列化 MACE-MP-0 旧权重会触发 `ValueError: too many values to unpack`，且 PyTorch $\ge 2.6$ 加载 MACE-MP-0 权重需显式设 `TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD=1`）。
  - 已挂载 M1 只读 ARM64 MLIP 替代/补充环境：`/opt/science/materials-mattersim/mattersim-cpu/bin/python`（预装 `mattersim 1.2.2`、`phonopy 4.12.0`、`ase`、`pymatgen`，对应权重 `/opt/refdata/materials-phase1-models/mattersim-v1.0.0-{1M,5M}.pth`）与 `/opt/science/materials-phase1-native/deepmd-cpu/bin/python`（`deepmd 3.1.3`）；MACE/CHGNet 需待 `chem-mlip-cpu` 镜像挂载，禁止退化或用 MatterSim 冒充 MACE/CHGNet 报错时无声明替代。
- **参考数据路径（`role: 'data'`，`ro,noexec,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/refdata/materials-phase1-models`（MIT 权重：`2023-12-10-mace-128-L0_energy_epoch-249.model` 等 6 份模型及 `source.json` 校验和）与 `/opt/refdata/materials-reference`。
  - 用户私有 DFT 微调标签仅存放在当前项目受权工作目录，禁止写入共享只读盘。
- **推荐线程数与内存档位（4 GiB vs 8 GiB）**：

| 档位 | 适用规模 | 推荐环境变量 | 进程/内存护栏 |
| --- | --- | --- | --- |
| **4 GiB（轻量单点推断档）** | 2–32 原子小晶胞单点推断、MACE-MP-0 small 或 CHGNet `float32` 短松弛（$\le 30$ 步） | `OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 TORCH_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1` | 单模型串行加载，切模型前显式 `del calc; gc.collect()` 防双权重叠加爆内存 |
| **8 GiB（推荐标准/中重档）** | 32–256 原子超胞松弛（$\le 100$ 步）、MACE-MP-0 medium/large 批量推断、双势（MACE vs CHGNet）交叉对照、极小批量 CPU 微调验证 | `OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=1 TORCH_NUM_THREADS=2 PYTHONDONTWRITEBYTECODE=1` | 必须使用 `default_dtype="float32"` 或小批次控制峰值 RSS；超过 8 GiB 预算禁止强启大微调 |

- **长计算提示与算力接力**：
  - CPU 上 MACE-MP-0 small / CHGNet 单结构推断约 0.5–5 秒，50 步松弛约 10–120 秒；大超胞松弛或超过 20 分钟的批量筛选由 A3 受管执行 fence 保护，每步写入轨迹以便断点续跑。
  - 正式多 epoch 微调（$> 100$ 结构）或大体系 MLIP-MD 必须提示用户切换至经授权的 GPU/HPC SSH 算力接力，并将母结构拆分清单、基础权重 SHA-256、留出集 MAE 与最终 checkpoint 摘要归档回计算包。
- **标准化交付包与渲染规范**：
  - 交付对象类型为 `research-computation-bundle`，完整契约见 [交付契约](references/delivery-contract.md)。
  - 完整复现包须产出 `manifest.json`、`environment/lock.json`、`checks/receipt.json`、`results/metrics.json`、`results/relaxation_trace.csv`、`results/mlip_relaxation.svg`（能量与最大力 $F_{\max}$ 随松弛步数双轴收敛图 + 对照阈值线）及 `results/report.md`。
  - 随包提供只读可复现基准脚本 [基准脚本](scripts/benchmark.py)。

## 上游来源与许可

- **上游 1（MAT08 MACE）**：Bowen Deng / MIT Learning Matter Lab，`https://github.com/learningmatter-mit/AtomisticSkills`，commit `0aee5ec716616344a5420af74a6c43cf92fdc9ce`，文件 `skills/ml-mace-finetune/SKILL.md`（SHA-256: `a3ba3fb46441744ae7ca5412f3d2fbeb326837e293990e04d872c9bea65af441`），许可 `MIT`（详见 [MACE 原版许可](references/LICENSE.mace.txt) 与 [MACE 上游原文](references/upstream-mace.md)）。
- **上游 2（MAT10 CHGNet）**：MindSpore Science Team，`https://github.com/mindspore-ai/mindscience`，commit `f6ab11f24b2bea6d98626c20ca240857b31c9dad`，文件 `MindScienceSkills/chemistry_and_materials/molecular_dynamics/chgnet/SKILL.md`（SHA-256: `b1d7fc174553b5eec1e2f1fe5ce9f99c39274214b397608c87e0a81fd29c076a`），许可 `Apache-2.0`（仓库许可）/ `MIT`（技能声明）（详见 [CHGNet 原版许可](references/LICENSE.chgnet.txt) 与 [CHGNet 上游原文](references/upstream-chgnet.md)）。
- **AllRice 适配修改说明（含 Apache-2.0 §4(b) 变更声明）**：移除 `CLAUDE_SKILL_DIR` 路径与 MindSpore/Ascend NPU（`npu-smi`/`torch_npu`）绑定，改写为 Linux ARM64 官方 PyTorch CPU `mace_mp` 与 `CHGNet`/`StructOptimizer` 推断松弛流程；新增 MIT 权重白名单、MACE-OFF23 商用隔离规则、4G/8G 档位及 `research-computation-bundle` 交付契约。
