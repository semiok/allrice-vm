# AllRice 4.2.5 材料科研一期行业技能包（`materials-science-phase1`）

本目录交付 AllRice 4.2.5 材料科研行业包一期的 **10 条核心精品技能**、固定上游原件与许可证、标准化计算/表征交付契约及可复现 Linux ARM64 基准脚本。

包 1.1.0 的所有绘图任务共用只读 `/opt/refdata/materials-fonts/NotoSansCJKsc-Regular.otf`。通用计算和绘图用 crystal，EIS 用 electrochemical-impedance。diffraction 与 spectra 分别负责精修和光谱处理，传表回 crystal 绘图。表内仅另列学科数据盘。

正式挂盘验收在隔离 Linux ARM64 中运行 `INSIDE_LINUX_ARM64=1 bash scripts/run-materials-phase1-arm64-benchmarks.sh "$OUTPUT"`。`$OUTPUT` 必须指向全新目录，已有路径拒绝写入。只使用本版正式路径，缺少必需输入直接失败，不回退旧测试目录、系统求解器或合成数据。ASE 和 pymatgen 使用解析晶体夹具，其余基准须同时验证正式输入。脚本用 crystal 将各求解器输出的单行标签转为 Noto 字形路径，EIS 直接导出字形路径。回读每包 `checks/receipt.json` 的 `chartFont` 字体摘要与 `manifest.json` 文件校验值。仅在明确允许跳过待挂载求解器时设置 `SKIP_UNMOUNTED_SOLVERS=1`，分列 PASS 与 SKIP。单独执行数值夹具不等同于整包中文图验收。

## 技能矩阵（10 条覆盖高频材料科研闭环）

| # | MAT 编号 | 技能名 | 环境挂载点 (`/opt/science/...`) | 数据挂载点 (`/opt/refdata/...`) | 推荐内存档 | 交付对象 | 上游许可 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | `MAT12` | `mat-ase-structures` | `/opt/science/materials-crystal/crystal` | `/opt/refdata/materials-reference`, `/opt/refdata/materials-cod` | 4 GiB | `research-computation-bundle` | MIT (`jkitchin/skillz`) |
| 2 | `MAT11` | `mat-pymatgen-analysis` | `/opt/science/materials-crystal/crystal` | `/opt/refdata/materials-reference`, `/opt/refdata/materials-cod` | 4 GiB | `research-computation-bundle` | MIT (`K-Dense-AI`) |
| 3 | `MAT01` | `mat-qe-dft-convergence` | `/opt/science/chem-qe` (待传盘) | `/opt/refdata/materials-reference/sssp` | 4 GiB / 8 GiB | `research-computation-bundle` | MIT (`SFETNI`) |
| 4 | `MAT05` | `mat-lammps-elastic-md` | `/opt/science/chem-lammps` (待传盘) | `/opt/refdata/chem-eam` (待传盘) | 4 GiB / 8 GiB | `research-computation-bundle` | MIT (`SFETNI`; 排除 JCLiu CC-BY-NC-4.0) |
| 5 | `MAT08/10` | `mat-mlip-mace-chgnet` | `/opt/science/chem-mlip-cpu` (待传盘) / `/opt/science/materials-mattersim/mattersim-cpu` | `/opt/refdata/materials-phase1-models` | 8 GiB (4 GiB 小单点) | `research-computation-bundle` | MIT (`learningmatter-mit`) + Apache-2.0 (`mindspore-ai`, 已适配 CPU) |
| 6 | `MAT17/18` | `mat-xrd-phase-rietveld` | `/opt/science/materials-characterization-env/diffraction` | `/opt/refdata/materials-powder-xrd` | 4 GiB | `research-characterization-bundle` | MIT (`R3ze959` 严格锁定 v2.1.0) |
| 7 | `MAT25` | `mat-pycalphad-phase-diagram` | `/opt/science/materials-phase-equilibrium/phase-equilibrium-portable` | `/opt/refdata/materials-tdb` | 4 GiB | `research-computation-bundle` | MIT (`K-Dense-AI`) |
| 8 | `MAT14–16` | `mat-offline-refdb-verify` | `/opt/science/materials-cod-query/cod-query` | `/opt/refdata/materials-{cod,oqmd,characterization,alexandria}` | 4 GiB | `research-computation-bundle` | MIT (`K-Dense-AI` + `axscience`) |
| 9 | `MAT20` | `mat-raman-spectroscopy` | `/opt/science/materials-characterization-env/spectra` | `/opt/refdata/materials-raman-sers` | 4 GiB (2 GiB 可跑) | `research-characterization-bundle` | MIT (`axscience`) |
| 10 | `MAT26` | `mat-eis-impedance-fit` | `/opt/science/materials-phase1-native/electrochemical-impedance` | `/opt/refdata/materials-eis-example` | 4 GiB (2 GiB 可跑) | `research-characterization-bundle` | MIT (`charlesxjyang`) |

## 合规与来源追溯

- 所有技能严格遵循 MET-301 §§5–6：禁止抄袭 ClawsGO 改写版，仅从公开可核验的 MIT / Apache-2.0 上游固定提交适配；
- `MAT05` 明确排除南开 `JCLiuGroup/AI-Computational-Chemist`（经核原仓 `LICENSE` 为 `CC BY-NC 4.0` 非商用许可），零抄录其文本，改用 MIT 许可的 `SFETNI/Deep-Matter-Chem-Skills`；
- `MAT17/18` 严格锁定 `R3ze959` MIT v2.1.0（`6638e54e5161173ddb3a4bedc8854827b7c8ab67`），隔离 v2.2.0+ PolyForm Noncommercial；
- 完整出处、40 位 commit SHA、原件 SHA-256 与许可映射见 [SOURCES-LICENSES.tsv](SOURCES-LICENSES.tsv) 与 [pack-manifest.json](pack-manifest.json)。

## 集成与验证

- `packages/skill-import/src/materials-phase1-skills.test.ts` 经真实 DSH 导入器校验十项技能。Worker 以清单原始字节摘要校验正文和资源。`m5TestEnvPrefix` 仅作基准测试记录。
- 按 [独立发布附录](../../../docs/runbooks/4.1-cutover.md) 对齐公开合同、私有 Host 策略与组织版本。只挂 sealed 卷，pending 项不可作为已安装环境。
