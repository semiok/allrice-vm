---
name: mat-eis-impedance-fit
description: "用 impedance.py 执行电化学阻抗谱（EIS）预处理、Lin-KK 因果/线性检验、等效电路非线性复数拟合与留出验证，交付 Nyquist/Bode 表征包。"
metadata:
  displayName: "电化学阻抗谱等效电路拟合（EIS）"
  version: "1.0.0"
  matId: "MAT26"
  packId: "materials-science-phase1"
  deliverableType: "research-characterization-bundle"
  memoryTierMiB: 4096
---

# 电化学阻抗谱等效电路拟合（EIS，MAT26）

本技能基于 `impedance.py` 完成电化学阻抗谱（Electrochemical Impedance Spectroscopy, EIS）的数据清洗、虚部符号确认、线性 Kramers-Kronig（Lin-KK）有效性检验、等效电路复数联合拟合以及独立留出频点验证，适用于电池、电催化、燃料电池与腐蚀电化学分析。

## 科学工作流与关键守则

1. **频段、单位与虚部符号显式确认。** 确认频率单位为 Hz（正值且严格单调）、实部 $Z'$ 与虚部 $Z''$ 单位为 $\Omega$（或标明归一化面积 $\Omega\cdot\text{cm}^2$）。在 Nyquist 图与结果表中**显式声明虚部符号约定**（电化学惯例纵轴为 $-Z''$，容性半圆位于第一象限，$Z'' < 0$）。调用 `preprocessing.ignoreBelowX()` 剔除高频感性尾迹前必须先人工/脚本检查原始符号，并记录被剔除的点数与频段。
2. **先做 Lin-KK 有效性检验再谈等效电路。** EIS 模型成立的前提是体系满足线性、因果性与时不变稳态。拟合前必须运行 `impedance.validation.linKK(f, Z, c=0.85, max_M=50, fit_type="complex")`（注意：若在部分 Python 3.12 构建中遇到上游已知的 `NameError: name 'np' is not defined` 缺陷，需记录版本号并采用等价的复数 RC 测量模型残差检验），常规有效谱实/虚部相对残差应落在 $\pm 1\%\text{–}2\%$ 之内。
3. **复数联合拟合与物理初值。**
   - 严禁只对实部或虚部单独用通用 `curve_fit` 拟合；必须使用 `CustomCircuit` 对复阻抗同时拟合实部与虚部，并说明是否采用模量加权（`weight_by_modulus=True`）；
   - 电路字符串用 `-` 表示串联、`p(X,Y)` 表示并联（例如 `R0-p(R1,C1)` 或 `R0-p(R1,CPE1)-p(R2-Wo1,C2)`），同名元件带数字编号并严格对齐 `get_param_names()` 与 `initial_guess` 顺序；
   - 同时检查 `circuit.parameters_`、`circuit.conf_`（参数置信误差）与 CPE 指数 $\alpha \in (0, 1]$ 物理边界；复杂电路必须用至少两组不同物理初猜复拟并保留留出频点（holdout）的复数相对残差。
4. **避免过度参数化。** 绝不堆叠任意多层 RC 支路去“刷低残差”而无电化学物理解释；多个候选等效电路（如 Randles `R0-p(R1,C1)` vs `R0-p(R1,CPE1)-Wo1`）须按残差结构、参数不确定度与物理解释并列对照。

## AllRice 运行环境与资源适配

- **环境激活路径（`role: 'env'`，`ro,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/science/materials-phase1-native/electrochemical-impedance/bin/python`（预装 `impedance.py 1.7.1`、`scipy`、`numpy`、`pandas`、`matplotlib`）。
  - 兼容当前只读测试盘前缀：`/opt/allrice/science/envs/materials/test-phase1-native-verified-arm64-20261201/electrochemical-impedance/bin/python`。
- **参考数据路径（`role: 'data'`，`ro,noexec,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/refdata/materials-eis-example`（`impedance.py` 固定 66 点公开验收谱 `exampleData.csv`）及用户受权上传的实验 CSV/BioLogic/Gamry 导出表（Excel 导出先经 `pandas/openpyxl` 清洗为标准三列 CSV）。
- **推荐线程数与内存档位（4 GiB vs 8 GiB）**：

| 档位 | 适用规模 | 推荐环境变量 | 进程/内存护栏 |
| --- | --- | --- | --- |
| **4 GiB（默认轻中档，2 GiB 可跑）** | 单谱与常规多 SOC / 多温度 EIS 批次（$\le 200$ 条谱）、Lin-KK 与多电路对比拟合 | `OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 MKL_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1` | 单线程优化器最稳定；`maxfev` 设有界上限（如 `100000`）防止不收敛死循环 |
| **8 GiB（扩容中档）** | 上千条原位电池循环 EIS 批量拟合、开启 `global_opt=True` 全局差分进化搜索或联合弛豫时间分布（DRT）反演 | `OMP_NUM_THREADS=2 OPENBLAS_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1` | 按循环号流式输出参数表与残差摘要，控制单任务并发进程数 |

- **长计算提示与算力接力**：
  - 单条谱拟合耗时通常 `< 1 s`；若开启 `global_opt=True` 批量拟合数百条电芯循环谱超过 20 分钟，由 A3 受管执行 fence 保护并按谱号落盘结果表。
  - 超大规模多电芯 DRT/贝叶斯不确定度采样可切入 8 GiB 临时档或经用户授权的 SSH 计算节点接力并归档完整回执。
- **标准化交付包与渲染规范**：
  - 交付对象类型为 `research-characterization-bundle`，完整契约见 [交付契约](references/delivery-contract.md)。
  - 必须产出 `manifest.json`、`environment/lock.json`、`checks/receipt.json`、`results/metrics.json`、`results/parameters.csv`、`results/fit.csv`、`results/residual.csv`、`results/nyquist_bode.svg`（Nyquist 图 $-Z''$ vs $Z'$、Bode 幅相图与逐频点归一化残差三联图）及 `results/report.md`。
  - 随包提供只读可复现基准脚本 [基准脚本](scripts/benchmark.py)。

## 上游来源与许可

- **上游作者与仓库**：Charles X. J. Yang，`https://github.com/charlesxjyang/science-software-skills`
- **固定提交 SHA**：`d4fd2abe8e9a990847d168e73794633f0ad65aeb`
- **上游文件**：`src/materials_skills/skills/impedance/SKILL.md`（SHA-256: `22dddb3fd7aa3b46be4c4118c749399361de02bdb4243354541813d6430bc42f`）
- **许可证**：`MIT`（上游 `pyproject.toml` 声明 `license = "MIT"`，详见随包 [原版许可与声明](references/LICENSE.upstream.txt) 与 [上游原文](references/upstream.md)）
- **AllRice 适配修改说明**：将描述压缩至 500 字符以内以符合 DSH/AllRice 合同，清理非标准 frontmatter 字段；保留 Lin-KK 检验、复数联合拟合、模量加权、`ignoreBelowX` 符号审查与 Python 3.12 `linKK` 已知缺陷排错说明；补充 `/opt/science/materials-phase1-native`、`/opt/refdata/materials-eis-example` 路径、4G/8G 档位及 `research-characterization-bundle` 交付契约。
