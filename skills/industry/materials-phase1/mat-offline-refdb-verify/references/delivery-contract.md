# 离线材料参考库复核（COD / OQMD / JARVIS / Alexandria）（MAT14/MAT15/MAT16）交付契约

本技能遵循 AllRice 科研工作对象契约，默认交付对象类型为 **`research-computation-bundle`**。

## 1. 标准交付包目录结构

```text
<series-id>/<version-id>/
  manifest.json            # 确定性 JSON 清单（所有入包文件大小、SHA-256、版本链与输入来源）
  inputs/                  # 原始结构、谱图、参数或外置只读盘制品引用与校验和
  environment/lock.json    # Guest 架构 (linux/arm64)、环境路径/摘要、求解器版本、线程与内存档位
  results/                 # 机器可读 JSON/CSV、可安全预览的 SVG/PNG 图与 Markdown/PDF 报告
  checks/receipt.json      # 复算指标、文献对照偏差、运行时长、峰值 RSS 与质检状态
  notices/                 # 软件、上游技能、参考数据与模型权重的完整许可及署名
```

## 2. 本技能必交付产物

- `results/metrics.json` — 各离线库版本号、只读快照路径与 SHA-256、查询条件、返回记录数、CIF 复验一致率与缺失字段审计
- `results/refdb_records.csv` — 规范化跨库条目表 `database, record_id, formula, space_group, lattice_a_Ang, formation_energy_eV_per_atom, e_above_hull_eV_per_atom, bandgap_eV, functional_or_method, citation_or_doi`
- `results/refdb_cross_check.svg` — 跨库晶格常数/形成能对照图（显式按库分色分隔，标明不同 DFT 参考态不可直接合并计算凸包）
- `results/report.md` — 逐库来源与许可署名（COD CC0、OQMD/JARVIS/Alexandria CC BY 4.0）及跨库差异说明

## 3. 核心 `results/metrics.json` 字段示例

```json
{
  "skill": "mat-offline-refdb-verify",
  "matId": "MAT14/MAT15/MAT16",
  "offlineOnly": true,
  "databasesChecked": ["COD", "OQMD", "JARVIS-DFT", "Alexandria"],
  "crossDbMixingForbidden": true,
  "recordsVerified": 4,
  "missingValuesPreservedAsNull": true,
  "referenceComparison": {
    "observable": "COD NaCl Fm-3m a~5.640 A; JARVIS JVASP-1002 Si optB88-vdW gap 0.731 eV / mBJ 1.277 eV; OQMD SiC delta_e -0.2082 eV/atom",
    "verified": true
  }
}
```

## 4. 质检门禁与科研评审板对接规则

- 硬阻断：将不同 DFT 参考态数据库（如 OQMD 与 JARVIS/Alexandria）混入同一相图凸包，或将缺失带隙/温压静默填 0。
- 硬阻断：离线验收流程触发隐式外网下载或漏记数据库版本与许可署名。
- 评审板锚点：按 `database + record_id` 对应行及跨库对照子图锚定批注。
- **版本只增不改**：评审板批注回流并重新计算后产生新 `versionId` 与 `parentVersionId`，严禁覆盖旧版图谱、参数或收据。
- **L1 引用与数值核验**：报告中的文献基准值须带 DOI/出处标识，供后端宿主代理 L1 引用核验；图表数值与 `metrics.json`/CSV 同源可复算。
