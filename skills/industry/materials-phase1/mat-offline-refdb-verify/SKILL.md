---
name: mat-offline-refdb-verify
description: "从离线只读参考盘复核 COD、OQMD、JARVIS-DFT 与 Alexandria 材料记录，校验 CIF 摘要、空间群、形成能参考态与带隙缺失策略，交付计算包。通用计算与中文绘图首选 /opt/science/materials-crystal/crystal/bin/python。"
metadata:
  displayName: "离线材料参考库复核（COD / OQMD / JARVIS / Alexandria）"
  version: "1.1.0"
  matId: "MAT14/MAT15/MAT16"
  packId: "materials-science-phase1"
  deliverableType: "research-computation-bundle"
  memoryTierMiB: 4096
---

# 离线材料参考库复核（COD / OQMD / JARVIS / Alexandria，MAT14–16）

本技能提供**离线优先、零密钥、可全量复算**的材料参考数据库取证流程，统一覆盖四类已封签公开参考库：**COD**（实验晶体结构，CC0）、**OQMD**（DFT 形成能与距凸包能，CC BY 4.0）、**JARVIS-DFT**（NIST 结构与多泛函带隙，CC BY 4.0）以及 **Alexandria PBE 3D**（高通量 PBE 几何与凸包归档，CC BY 4.0）。

通用计算与中文绘图首选 `/opt/science/materials-crystal/crystal/bin/python`。

## 科学工作流与关键守则

1. **离线只读快照优先，严禁隐式联网下载。** 验收与常规检索一律读取 `/opt/refdata/` 下固定版本的只读 Parquet、SQLite（`?mode=ro&immutable=1`）、ZIP 与 `.json.bz2` 分片，禁用 DuckDB 自动扩展下载（`autoload_known_extensions=False, autoinstall_known_extensions=False`）及 `jarvis.db.figshare` 隐式缓存下载。仅当用户显式发起且宿主代理授权时才允许外网补充查询。
2. **分库精确核验规则**：
   - **COD（MAT14，实验结构）**：通过 DuckDB 查询 `cod_full.parquet` 并过滤重复项（`coalesce(duplicateof, 0) = 0`）与勘误/撤回条目（`status NOT IN ('errors','retracted')`）；用 `gemmi` 重新解析原始 `cif_text` 核对空间群号与晶格常数（容差 $\le 10^{-4}\text{ Å}$），输出 `cod_id`、`svn_revision`、CIF SHA-256、测量温压与 DOI/文献出处；缺失温压保留 `null`，绝不默认填常温常压。
   - **OQMD（MAT15，形成能）**：通过只读 SQLite 读取 `formation-energy.sqlite`（表 `formation_energy`，列 `entry_id, calculation_id, composition, fit, delta_e, stability`），分列记录 `delta_e`（形成能，eV/atom）、`stability`（距凸包能，eV/atom）与 `fit`（如 `'standard'`、`'nothing'`、`'everything'`），保留缺测 `stability=null`；注明 CC BY 4.0 署名与版本号（如 `v1.8`）。
   - **JARVIS-DFT（MAT16，多泛函性质）**：流式读取 `jdft_3d-*.json.zip`（与 2D 归档），校验 `jid`、空间群、分数坐标与单原子体积；严格分列泛函口径（如 `optb88vdw_bandgap` vs `mbj_bandgap`），将原档 `"na"` / 非有限值规范化为 `null`，明确标注为理论 DFT 计算值而非实验值。
   - **Alexandria PBE 3D**：使用 `bz2` 与标准库 JSON 增量解码器流式解析分片（见随包基准，`ijson` 仅为可选实现） `alexandria_00000.json.bz2` 与 `convex_hull.json.bz2`，**严禁整包解压落盘**；校验 `mat_id`（`agm...`）、`nsites`、`energy` 与晶格非退化体积。
3. **跨库严禁混拼同一热力学凸包。** 不同数据库采用不同 DFT 泛函、赝势、截断能与参考态修正（PBE vs optB88-vdW vs OQMD standard fit），跨库只可用于定性稳健性交叉检查，绝不可将不同库的总能或形成能直接混入同一张相图或凸包计算。
4. **许可与署名完整随包。** COD（CC0 附原著文献署名）、OQMD（CC BY 4.0）、JARVIS（NIST CC BY 4.0）与 Alexandria（CC BY 4.0）的数据集版本、分片摘要与引用必须完整写入交付包的 `notices/` 与 `checks/receipt.json`。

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

**交稿前 30 秒物理直觉自检。** 核对同温压和成分的晶胞参数、能量基准及其不确定性，标明参考库版本。几何配对的容差与热力学形成能或凸包数据各自说明。 检查符号、单位、量级与残差。偏离典型区间先核对数据和模型假设，保留不确定性与适用边界，勿仅凭拟合优度增加参数或推断机理。

正式数据分析、实验表征、计算模拟或文献综述默认按 [交付契约](references/delivery-contract.md) 交学术四件套。原生工作区用脚本产出真实嵌图的中文 DOCX、PNG 与矢量图、独立 CSV 和复现 ZIP。首版首件为主图，结构化引用按批进入 L1，配套 ZIP 最后一批。修订单沿用原成果类型。日常问答、概念查询、普通办公和用户限定的单件任务按原要求交付。

正式交付后用原生 Markdown 写 10 秒学术摘要。给结论及误差或置信区间、3–5 行核心指标对比表、1–2 句方法边界或物理提醒，以及一个可追问的下一步或评审板框选修订建议。误差无法估计时注明。完整推导留在报告。

中文图使用已注册字体渲染。单独运行数值夹具时 SVG 文字可能依赖阅读端字体，正式验收脚本使用可跨机显示的字形路径。SVG 可用 `rcParams["svg.fonttype"]="path"` 保存字形，回读确认。非正式任务按用户要求交付；依赖文献的非正式首版默认同批附极简 `sources.md`，按 `题名 — https://doi.org/<DOI>` 记真实 DOI，无 DOI 据实列出处。用户明确只要单张纯图就只交图。

## AllRice 运行环境与资源适配

- **专用环境路径（`role: 'env'`，`ro,nosuid,nodev`）**：
  - 4.2 正式挂载点：`/opt/science/materials-cod-query/cod-query/bin/python`（DuckDB + Gemmi + Python 标准库流式 ZIP/BZ2/SQLite 解析，若需 ijson，先在 `/opt/science/materials-characterization-env/jarvis-db/bin/python` 中确认可用性）。
- **参考数据路径（`role: 'data'`，`ro,noexec,nosuid,nodev`）**：
  - `/opt/refdata/materials-cod/cod_full.parquet`（约 37 GiB 只读块设备，533,486 条实验晶体）
  - `/opt/refdata/materials-oqmd/formation-energy.sqlite`（约 242 MiB，2,256,458 条形成能记录）
  - `/opt/refdata/materials-characterization/`（JARVIS-DFT 3D/2D 原始 ZIP 归档：`jdft_3d-9-24-2025.json.zip`、`d2-12-12-2022.json.zip`）
  - `/opt/refdata/materials-alexandria/`（58 分片 + `convex_hull.json.bz2`）
- **推荐线程数与内存档位（4 GiB vs 8 GiB）**：

| 档位 | 适用规模 | 推荐环境变量与查询限制 | 进程/内存护栏 |
| --- | --- | --- | --- |
| **4 GiB（默认轻中档）** | 化学式/元素/空间群精确筛选（每库返回 $\le 100$ 条）、单条目 CIF SHA-256 核对、Alexandria 分片流式抽检 | `OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1`；DuckDB 设 `threads=1`、`memory_limit='600MB'`，取 CIF 前设 `disable_parquet_prefetching=true` | 严禁对 37 GiB `cod_full.parquet` 执行无 `WHERE` 过滤的全表 `SELECT cif_text`；Alexandria 必须流式读，可用标准库增量解码 |
| **8 GiB（扩容中档）** | 全化学空间大批量统计聚合（如上万条 COD 晶胞分布或跨库多体系批量对账） | `OMP_NUM_THREADS=2`；DuckDB 设 `threads=2`、`memory_limit='2300MiB'` | 聚合结果直接按列投影输出 Parquet/CSV，不把全量 CIF 文本滞留 Python 内存 |

- **长计算提示与算力接力**：
  - 常规索引过滤查询（SQLite/Parquet 投影）耗时 0.1–15 秒；全量扫描 Alexandria 58 个 `.json.bz2` 分片（约 4.6 GiB 压缩态）可能超过 20 分钟，受管执行受 A3 20 分钟闲置豁免保护，需逐分片写入检查点 JSON 避免中断重扫。
  - 超出离线快照覆盖且确需大规模在线检索（如 Materials Project 全量更新）或全库批量重算时，可走 AllRice 宿主代理限流通道（密钥严禁进 Guest）或经用户授权的 SSH 算力接力。
- **标准化交付包与渲染规范**：
  - 交付对象类型为 `research-computation-bundle`，完整契约见 [交付契约](references/delivery-contract.md)。
  - 完整复现包须产出 `manifest.json`、`environment/lock.json`、`checks/receipt.json`、`results/metrics.json`、`results/refdb_records.csv`、`results/refdb_cross_check.svg`（跨库形成能/晶格参数对照图，清晰标注不同库的方法口径分隔）及 `results/report.md`。
  - 随包提供只读可复现基准脚本 [基准脚本](scripts/benchmark.py)。

## 上游来源与许可

- **上游 1（MAT14 COD 专条）**：K-Dense Inc.，`https://github.com/K-Dense-AI/scientific-agent-skills`，commit `c21d13b3cc2894680229ba9959a53281acb9200e`，文件 `skills/database-lookup/references/cod.md`（SHA-256: `45569fbad65309ddff67bba27f2b7f231bc6e10d715e6ccd60ae8263fb509ed1`），许可 `MIT`（详见 [K-Dense 原版许可](references/LICENSE.k-dense.txt) 与 [COD 上游原文](references/upstream-cod.md)）。
- **上游 2（MAT15/16 OQMD & JARVIS 专条）**：`matsci-skills` contributors，`https://github.com/axscience/matsci-skills`，commit `ac652c4de983c8fe74c8e6f191e492ad6acf53d9`，文件 `materials-databases/SKILL.md`（SHA-256: `da95f059e61fdb5e9482c3a57d9523bb7778594579cf3db39fc3dba3b3d72a9c`），许可 `MIT`（详见 [AxScience 原版许可](references/LICENSE.axscience.txt) 与 [材料库上游原文](references/upstream-matsci-db.md)）。
- **AllRice 适配修改说明**：移除 Claude `allowed-tools` 声明；将上游在线 REST/Figshare 下载流程改写为 AllRice 离线只读块盘取证流程（DuckDB 禁用自动扩展、SQLite 只读不可变模式、Alexandria `bz2` 流式解压与增量解码），补充 COD/OQMD/JARVIS/Alexandria 路径映射、4G/8G 内存限制及 `research-computation-bundle` 交付契约。
